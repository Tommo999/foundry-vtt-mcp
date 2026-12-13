import { generateKeyPairSync } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import Provider, { errors, interactionPolicy, type Configuration } from "oidc-provider";
import type { Grant, ManagedStore } from "./managed-storage.ts";

const scope = "mcp";
const playerScope = "mcp:player";
export const accessForScopes = (scopes: string[]): Grant["access"] => scopes.includes(playerScope) ? "player" : "full-gm";
const approvalPage = "/authorize/approval";
const resourceMetadata = "/.well-known/oauth-protected-resource/mcp";
const oauthPaths = new Set([
  "/.well-known/oauth-authorization-server", "/.well-known/openid-configuration", "/authorize",
  "/token", "/register", "/jwks", approvalPage
]);

type Options = {
  endpoint: URL; worldId: string; executorId: string; store: ManagedStore;
  eligible: (grant: Grant) => Promise<boolean>; metadataHosts: Set<string>; allowRegistration: boolean;
};

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, character =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]!);

function send(response: ServerResponse, status: number, body: string, contentType = "application/json") {
  response.writeHead(status, {
    "Content-Type": contentType,
    "Cache-Control": "no-store",
    "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff"
  });
  response.end(body);
}

export function managedOAuth({ endpoint, worldId, executorId, store, eligible, metadataHosts, allowRegistration }: Options) {
  const resource = endpoint.href;
  const origin = endpoint.origin;
  const policy = interactionPolicy.base();
  policy.get("login")?.checks.add(new interactionPolicy.Check(
    "foundry_approval", "This connection requires Foundry approval",
    ctx => ctx.oidc.result?.login ? interactionPolicy.Check.NO_NEED_TO_PROMPT : interactionPolicy.Check.REQUEST_PROMPT
  ));

  const configuration: Configuration = {
    adapter: name => store.adapter(name),
    cookies: { keys: [store.secret("oauth-cookies")] },
    jwks: { keys: [JSON.parse(store.setting("oauth-signing-key", () =>
      JSON.stringify(generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ format: "jwk" }))
    ))] },
    routes: { authorization: "/authorize", token: "/token", registration: "/register", jwks: "/jwks" },
    features: {
      devInteractions: { enabled: false },
      userinfo: { enabled: false },
      registration: { enabled: allowRegistration, initialAccessToken: false },
      clientIdMetadataDocument: {
        enabled: metadataHosts.size > 0,
        ack: "individual-draft-01",
        allowFetch: (_ctx, address) => {
          const url = new URL(address);
          return url.protocol === "https:" && !url.username && !url.password && !url.port && metadataHosts.has(url.hostname);
        }
      },
      resourceIndicators: {
        enabled: true,
        defaultResource: () => resource,
        useGrantedResource: () => true,
        getResourceServerInfo: (_ctx, indicator) => {
          if (indicator !== resource) throw new errors.InvalidTarget("Invalid MCP resource.");
          return { scope: `${scope} ${playerScope}`, audience: resource, accessTokenFormat: "opaque", accessTokenTTL: 300 };
        }
      }
    },
    scopes: [scope, playerScope, "openid", "offline_access"],
    clientDefaults: { scope: `${scope} ${playerScope} openid offline_access` },
    responseTypes: ["code"],
    pkce: { required: () => true },
    ttl: { AccessToken: 300, AuthorizationCode: 60, Interaction: 600, Session: 600, Grant: 30 * 86400, RefreshToken: 30 * 86400 },
    rotateRefreshToken: true,
    issueRefreshToken: (_ctx, client) => client.grantTypeAllowed("refresh_token"),
    interactions: { policy, url: () => approvalPage },
    findAccount: async (ctx, accountId) => {
      const grant = store.get(accountId);
      if (!grant || grant.clientId !== ctx.oidc.client?.clientId) return undefined;
      try { if (!await eligible(grant)) return undefined; }
      catch { return undefined; }
      return { accountId, claims: () => ({ sub: accountId }) };
    }
  };
  const provider = new Provider(origin, configuration);
  provider.proxy = true;
  const callback = provider.callback();

  async function interaction(request: IncomingMessage, response: ServerResponse) {
    const details = await provider.interactionDetails(request, response);
    const clientId = details.params.client_id;
    if (typeof clientId !== "string") return send(response, 400, "Invalid authorization request.", "text/plain");
    const client = await provider.Client.find(clientId);
    const transaction = store.transaction(details.uid);
    const grant = transaction ?? store.request({
      transaction: details.uid, clientId, worldId, executorId,
      clientLabel: (client?.clientName || "MCP client").slice(0, 100),
      access: accessForScopes(typeof details.params.scope === "string" ? details.params.scope.split(" ") : [])
    });
    if (grant.clientId !== clientId) return send(response, 400, "Invalid authorization request.", "text/plain");
    if (grant.state === "pending") {
      return send(response, 200, `<!doctype html><html lang="en"><meta charset="utf-8">
        <meta http-equiv="refresh" content="3"><title>Foundry MCP Access</title>
        <h1>Approve in Foundry</h1><p>Open MCP Access in the Foundry world <strong>${escapeHtml(worldId)}</strong>
        and match this code before approving.</p><p><strong>${escapeHtml(grant.pairing)}</strong></p>
        <p>${grant.access === "player" ? "This connection must be approved by the player in their own Foundry session and can only use that player's permissions." : "Requested access is Full Gamemaster."}</p></html>`, "text/html; charset=utf-8");
    }
    if (!await eligible(grant)) {
      await provider.interactionFinished(request, response, { error: "access_denied" }, { mergeWithLastSubmission: false });
      return;
    }
    const consent = new provider.Grant({ accountId: grant.id, clientId });
    consent.addOIDCScope("openid offline_access mcp mcp:player");
    consent.addResourceScope(resource, grant.access === "player" ? playerScope : scope);
    const grantId = await consent.save();
    await provider.interactionFinished(request, response, {
      login: { accountId: grant.id, remember: false }, consent: { grantId }
    }, { mergeWithLastSubmission: false });
  }

  return {
    metadataUrl: origin + resourceMetadata,
    async route(path: string, request: IncomingMessage, response: ServerResponse) {
      if (path === resourceMetadata || path === "/.well-known/oauth-protected-resource") {
        if (request.method !== "GET") send(response, 405, "{}");
        else send(response, 200, JSON.stringify({ resource, authorization_servers: [origin], scopes_supported: [scope, playerScope], bearer_methods_supported: ["header"] }));
        return true;
      }
      const resuming = /^\/authorize\/[A-Za-z0-9_-]{20,80}$/.test(path);
      if ((!oauthPaths.has(path) && !resuming) || (path === "/register" && !allowRegistration)) return false;
      if (path === approvalPage) {
        if (request.method !== "GET") send(response, 405, "{}");
        else {
          try { await interaction(request, response); }
          catch { if (!response.headersSent) send(response, 400, "Authorization expired or unavailable.", "text/plain"); }
        }
        return true;
      }
      if (path === "/.well-known/oauth-authorization-server") {
        request.url = "/.well-known/openid-configuration";
      }
      if (path === "/authorize" && request.headers.cookie) {
        // A new grant needs its own Foundry approval, even in the same browser.
        const session = provider.cookieName("session");
        request.headers.cookie = request.headers.cookie.split(";").filter(cookie => {
          const name = cookie.trim().split("=", 1)[0];
          return name !== session && name !== session + ".sig";
        }).join(";");
      }
      // Use the configured issuer. Only a trusted TLS proxy reaches the managed listener.
      request.headers.host = endpoint.host;
      request.headers["x-forwarded-host"] = endpoint.host;
      request.headers["x-forwarded-proto"] = "https";
      delete request.headers.forwarded;
      await callback(request, response);
      return true;
    },
    async authenticate(token: string) {
      const access = await provider.AccessToken.find(token);
      if (!access?.accountId || access.aud !== resource) return undefined;
      const grant = store.get(access.accountId);
      const scopes = access.scope?.split(" ") ?? [];
      return grant && scopes.includes(grant.access === "player" ? playerScope : scope) &&
        accessForScopes(scopes) === grant.access && grant.clientId === access.clientId && await eligible(grant) ? grant : undefined;
    }
  };
}
