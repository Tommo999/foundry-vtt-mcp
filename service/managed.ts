import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { Assets } from "./assets.ts";
import { handleUpload, isUploadPath } from "./asset-upload.ts";
import { MANAGED, managedPath } from "./asset-files.ts";
import { Engine } from "./engine.ts";
import { Foundry, identitySchema, WorldError, type Config, type World } from "./foundry.ts";
import { managedOAuth } from "./managed-oauth.ts";
import { ManagedStore, type Grant } from "./managed-storage.ts";
import { stateDirectory, Store, type Identity } from "./storage.ts";
import { buildTools } from "./tools.ts";

type Authority = { ready: boolean; worldId: string; executorId: string; worldKey: string; fullGm: boolean };
type Decision = { key: string; action: "list" | "approve" | "deny" | "revoke"; id: string; approverId: string };

const loopback = new Set(["127.0.0.1", "::1"]);
const unavailable = () => new WorldError("WORLD_UNAVAILABLE", "Managed Foundry access is unavailable.");
const forbidden = () => new WorldError("FORBIDDEN", "The managed connection is no longer authorized.");

function configuration(legacy: Config) {
  const env = process.env;
  const endpoint = new URL(env.MCP_MANAGED_URL ?? "");
  if (endpoint.protocol !== "https:" || endpoint.pathname !== "/mcp" || endpoint.username ||
      endpoint.password || endpoint.search || endpoint.hash) throw new Error("Set MCP_MANAGED_URL to the canonical HTTPS /mcp URL.");
  const address = env.MCP_MANAGED_LISTEN_ADDRESS ?? "127.0.0.1";
  const port = Number(env.MCP_MANAGED_PORT ?? 18444);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error("Invalid MCP_MANAGED_PORT.");
  const certFile = env.MCP_MANAGED_TLS_CERT;
  const keyFile = env.MCP_MANAGED_TLS_KEY;
  if (Boolean(certFile) !== Boolean(keyFile) || (!certFile && !loopback.has(address))) {
    throw new Error("A managed listener requires TLS unless it is bound to loopback behind a TLS proxy.");
  }
  const tls = certFile && keyFile ? { cert: readFileSync(certFile), key: readFileSync(keyFile) } : undefined;
  if (!env.MCP_MANAGED_STATE_DIRECTORY) throw new Error("Set MCP_MANAGED_STATE_DIRECTORY to a separate data directory.");
  const directory = resolve(env.MCP_MANAGED_STATE_DIRECTORY);
  if (directory === resolve(stateDirectory)) throw new Error("Use a different directory for managed MCP state.");
  const foundryUrl = new URL(env.MCP_MANAGED_FOUNDRY_URL ?? env.FOUNDRY_URL ?? "");
  const account = identitySchema.parse({
    worldId: env.MCP_MANAGED_WORLD_ID, userId: env.MCP_MANAGED_FOUNDRY_USER_ID,
    accessKey: env.MCP_MANAGED_FOUNDRY_PASSWORD, auditGm: true
  });
  if (!account.accessKey.trim() || legacy.identities.some(identity => identity.worldId === account.worldId && identity.userId === account.userId)) {
    throw new Error("Set credentials for a dedicated managed MCP account distinct from every legacy identity.");
  }
  const assetStore = env.MCP_MANAGED_ASSET_STORE_ROOT;
  const assetFolder = managedPath(`${MANAGED}/${account.worldId}`);
  const metadataHosts = new Set((env.MCP_MANAGED_CLIENT_METADATA_HOSTS ?? "").split(",").map(host => host.trim().toLowerCase()).filter(Boolean));
  return { endpoint, address, port, tls, directory, foundryUrl, account, assetStore, assetFolder, metadataHosts,
    allowRegistration: env.MCP_MANAGED_DYNAMIC_REGISTRATION === "1" };
}

export function startManaged(legacy: Config, legacyEngine: Engine) {
  const cfg = configuration(legacy);
  const store = new ManagedStore(cfg.directory);
  const receipts = new Store(cfg.directory, false);
  const { account, foundryUrl, endpoint } = cfg;
  store.bind(JSON.stringify([foundryUrl.href, account.worldId, account.userId, endpoint.href]));
  const foundry = new Foundry({ identities: [account], environmentIdentity: true }, foundryUrl.href, 90000);
  const open = new Map<string, Set<ServerResponse>>();

  async function authority(userId?: string) {
    const current = await foundry.call<Authority>(account, "managed:authority", userId);
    if (!current.ready || current.worldId !== account.worldId || current.executorId !== account.userId || !current.worldKey) throw unavailable();
    try { store.bind(current.worldKey, "foundry-world"); } catch { throw unavailable(); }
    return current;
  }

  function closeStreams(id: string, unavailable = false) {
    for (const response of open.get(id) ?? []) {
      if (response.writableEnded || response.destroyed) continue;
      if (response.headersSent) response.destroy();
      else reply(response, unavailable ? 503 : 401, unavailable ? "Managed Foundry access is unavailable." : "The managed connection is no longer authorized.");
    }
    open.delete(id);
  }

  async function eligible(grant: Grant) {
    if (!grant.approverId || grant.state !== "active" || grant.worldId !== account.worldId || grant.executorId !== account.userId) return false;
    const state = await authority(grant.approverId);
    if (!state.fullGm) {
      store.revokeIneligible(grant);
      closeStreams(grant.id);
      return false;
    }
    return store.get(grant.id)?.state === "active";
  }

  async function requireGrant(identity: Identity) {
    const grant = store.get(identity.userId);
    if (!grant || grant.worldId !== identity.worldId || !await eligible(grant)) throw forbidden();
    return grant;
  }

  function watch(grantId: string, response: ServerResponse) {
    const streams = open.get(grantId) ?? new Set<ServerResponse>();
    streams.add(response);
    open.set(grantId, streams);
    response.once("close", () => {
      streams.delete(response);
      if (!streams.size && open.get(grantId) === streams) open.delete(grantId);
    });
  }

  const scopedPath = (path: string) => {
    const canonical = managedPath(path);
    if (canonical !== cfg.assetFolder && !canonical.startsWith(cfg.assetFolder + "/")) {
      throw new WorldError("FORBIDDEN", `Use an asset path under ${cfg.assetFolder}.`);
    }
    return canonical;
  };

  const managedWorld: World = {
    auditGm: id => foundry.auditGm(id),
    worlds: () => foundry.worlds(),
    identities: id => foundry.identities(id),
    async call<T>(identity: Identity, method: string, args: unknown = {}) {
      if (identity.userId === account.userId && ["provision", "auditPublish"].includes(method)) {
        await authority();
        return foundry.call<T>(account, method, args);
      }
      if (identity.worldId !== account.worldId) throw forbidden();
      if (method === "recover" || method === "receipt") {
        await authority();
        return foundry.call<T>(account, method, args);
      }
      await requireGrant(identity);
      if (method === "plan" || method === "commit") {
        const { operation, input } = args as { operation: string; input: { family?: string; uuid?: string; sourceUuid?: string; data?: { type?: string } } };
        if (input.family === "macro" || input.uuid?.startsWith("Macro.") ||
            input.sourceUuid?.startsWith("Macro.") || (input.family === "folder" && input.data?.type === "Macro")) {
          throw new WorldError("FORBIDDEN", "Managed connections cannot change world scripts.");
        }
        if (operation === "run_macro") throw forbidden();
      }
      if (method === "browseAssets" || method === "searchAssets") {
        const input = args as { folder?: string; cursor?: { folder: string } };
        args = { ...input, folder: scopedPath(input.folder || cfg.assetFolder) };
        if (input.cursor) scopedPath(input.cursor.folder);
      } else if (method === "viewAsset" || method === "assetReferences") {
        scopedPath((args as { path: string }).path);
      } else if (method === "assetAuthority") {
        const folder = (args as { folder?: string }).folder;
        if (folder) scopedPath(folder);
      }
      return foundry.call<T>(account, method, args);
    }
  };

  const engine = new Engine(receipts, managedWorld, legacyEngine.runSerialized.bind(legacyEngine));
  const assets = new Assets(engine, cfg.assetStore);
  const oauth = managedOAuth({
    endpoint, worldId: account.worldId, executorId: account.userId, store, eligible,
    metadataHosts: cfg.metadataHosts, allowRegistration: cfg.allowRegistration
  });

  function reply(response: ServerResponse, status: number, error: string) {
    if (!response.headersSent && !response.destroyed) {
      response.writeHead(status, { "Cache-Control": "no-store", "Content-Type": "application/json" }).end(JSON.stringify({ error }));
    }
  }

  async function handle(request: IncomingMessage, response: ServerResponse) {
    const url = new URL(request.url ?? "/", endpoint);
    if (request.headers.host?.toLowerCase() !== endpoint.host.toLowerCase() || url.origin !== endpoint.origin) {
      return reply(response, 403, "Disallowed host.");
    }
    if (await oauth.route(url.pathname, request, response)) return;
    if (request.headers.origin && request.headers.origin !== endpoint.origin) return reply(response, 403, "Disallowed origin.");
    if (cfg.assetStore && isUploadPath(url.pathname)) {
      await handleUpload(assets, request, response, true, async (ticket, claimed) => {
        const grant = await requireGrant(assets.uploadIdentity(ticket, claimed));
        watch(grant.id, response);
      });
      return;
    }
    if (url.pathname !== endpoint.pathname || url.search) return reply(response, 404, "Unknown endpoint.");
    const bearer = request.headers.authorization?.match(/^Bearer ([A-Za-z0-9._~-]{1,4096})$/i)?.[1];
    const grant = bearer && await oauth.authenticate(bearer);
    if (!grant) {
      response.setHeader("WWW-Authenticate", `Bearer resource_metadata="${oauth.metadataUrl}", scope="mcp"`);
      return reply(response, 401, "An approved managed MCP credential is required.");
    }
    const identity = { worldId: account.worldId, userId: grant.id };
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    const server = buildTools(engine, identity, assets, endpoint.origin, {
      assets: Boolean(cfg.assetStore),
      async authorize(args) {
        const current = await requireGrant(identity);
        const input = args as { sourcePath?: string; destinationFolder?: string };
        if (input.sourcePath) scopedPath(input.sourcePath);
        if (input.destinationFolder) scopedPath(input.destinationFolder);
        if (!store.use(current)) throw forbidden();
      }
    });
    watch(grant.id, response);
    response.once("close", () => { void server.close(); });
    response.setHeader("Cache-Control", "no-store");
    await server.connect(transport);
    await transport.handleRequest(request, response);
  }

  const listener = (request: IncomingMessage, response: ServerResponse) => {
    void handle(request, response).catch(() => reply(response, 503, "Managed MCP is unavailable."));
  };
  const server = cfg.tls ? createHttpsServer(cfg.tls, listener) : createServer(listener);
  server.keepAliveTimeout = 60000;
  server.on("error", () => console.error("Managed MCP could not bind its listener."));
  server.listen(cfg.port, cfg.address, () => console.log("Managed MCP listener started."));

  let poll: Promise<void> | undefined;
  let closing = false;
  async function pollFoundry() {
    await authority();
    const requests = await foundry.call<Decision[]>(account, "managed:take");
    for (const request of requests) {
      if (closing) return;
      const { key, action, id, approverId } = request;
      let result: unknown = { error: "The connection is no longer available for this action." };
      if ((await authority(approverId)).fullGm) {
        if (action === "list") {
          result = { grants: store.list().map(({ transaction, executorId, pairing, ...grant }) =>
            ({ ...grant, pairing: grant.state === "pending" ? pairing : undefined })) };
        } else if (store.decide(id, action, approverId)) {
          if (action === "revoke") closeStreams(id);
          result = { ok: true };
        }
      }
      await foundry.call(account, "managed:complete", { key, result });
    }
    const members = await foundry.call<string[] | null>(account, "managed:membership");
    if (!members) throw unavailable();
    const active = new Set<string>();
    for (const grant of store.active()) {
      if (grant.state !== "active") continue;
      if (!grant.approverId || !members.includes(grant.approverId)) store.revokeIneligible(grant);
      else active.add(grant.id);
    }
    for (const grantId of open.keys()) {
      if (!active.has(grantId)) closeStreams(grantId);
    }
  }

  const timer = setInterval(() => {
    if (poll) return;
    poll = pollFoundry().catch(error => {
      if (open.size) console.error("Managed authority check failed during a connection", error instanceof WorldError ? error.code : error instanceof Error ? error.name : "Unknown");
      for (const id of open.keys()) closeStreams(id, true);
    }).finally(() => { poll = undefined; });
  }, 750);

  let reconcile: Promise<void> | undefined;
  const recoveryTimer = setInterval(() => {
    if (reconcile) return;
    reconcile = engine.reconcile().then(() => assets.reconcile()).catch(() => {
      console.error("Managed receipt reconciliation is pending.");
    }).finally(() => { reconcile = undefined; });
  }, 12000);

  return async () => {
    closing = true;
    clearInterval(timer);
    clearInterval(recoveryTimer);
    for (const id of open.keys()) closeStreams(id);
    const stopped = new Promise<void>(resolve => server.close(() => resolve()));
    await Promise.allSettled([stopped, poll, reconcile]);
    await foundry.close(true);
    receipts.close();
    store.close();
  };
}
