import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { once } from "node:events";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { managedOAuth } from "../service/managed-oauth.ts";
import { ManagedStore } from "../service/managed-storage.ts";

test("managed OAuth requires an approved PKCE transaction and honors role loss, rotation and revocation", { timeout: 20000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "managed-oauth-"));
  let store = new ManagedStore(directory);
  let oauth: ReturnType<typeof managedOAuth>;
  let fullGm = true;
  const server = createServer((req, res) => {
    void oauth.route(new URL(req.url ?? "/", endpoint).pathname, req, res).catch(() =>
      res.writeHead(500).end()).then(found => {
        if (found === false) res.writeHead(404).end();
      });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address === "object");
  const endpoint = new URL(`https://127.0.0.1:${address.port}/mcp`);
  const start = () => managedOAuth({
    endpoint, worldId: "test-world", executorId: "executor", store,
    eligible: async grant => grant.state === "active" && fullGm,
    metadataHosts: new Set(), allowRegistration: true
  });
  oauth = start();

  const verifier = "a-valid-s256-code-verifier-for-tests-abcd-efgh";
  const redirect = "http://127.0.0.1:55555/callback";
  const request = async (path: string, options?: RequestInit) => {
    const url = new URL(path, endpoint);
    assert.equal(url.host, endpoint.host);
    url.protocol = "http:";
    return fetch(url, { ...options, redirect: "manual" });
  };
  const token = (parameters: Record<string, string>) => request("/token", { method: "POST", body: new URLSearchParams(parameters) });

  try {
    const discovery = await request("/.well-known/oauth-protected-resource/mcp");
    assert.equal((await discovery.json()).resource, endpoint.href);
    const metadata = await (await request("/.well-known/oauth-authorization-server")).json();
    assert(metadata.code_challenge_methods_supported.includes("S256"));
    const registration = await request("/register", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "A test MCP client", application_type: "native", token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"], scope: "mcp", redirect_uris: [redirect] })
    });
    assert.equal(registration.status, 201, await registration.clone().text());
    const { client_id } = await registration.json();
    const params = new URLSearchParams({
      client_id, redirect_uri: redirect, response_type: "code", scope: "mcp", resource: endpoint.href,
      code_challenge_method: "S256", code_challenge: createHash("sha256").update(verifier).digest("base64url"), state: "csrf-state"
    });
    const authorize = await request(`/authorize?${params}`);
    const cookie = authorize.headers.getSetCookie().map(value => value.split(";")[0]).join("; ");
    assert.equal(authorize.status, 303, await authorize.clone().text());
    const approval = await request(authorize.headers.get("location")!, { headers: { cookie } });
    assert.equal(approval.status, 200, await approval.clone().text());
    const [pending] = store.list();
    assert.equal(pending.state, "pending");
    assert.match(await approval.text(), new RegExp(pending.pairing));
    assert.equal(await oauth.authenticate("legacy-token"), undefined);

    store.decide(pending.id, "approve", "real-reviewer");
    const approved = await request(authorize.headers.get("location")!, { headers: { cookie } });
    assert.equal(approved.status, 303, await approved.clone().text());
    const resumeCookie = [cookie, ...approved.headers.getSetCookie().map(value => value.split(";")[0]).filter(value => !value.endsWith("="))].join("; ");
    const resume = await request(approved.headers.get("location")!, { headers: { cookie: resumeCookie } });
    const callback = new URL(resume.headers.get("location") ?? endpoint);
    assert.equal(callback.origin, new URL(redirect).origin, await resume.clone().text());
    assert.equal(callback.searchParams.get("state"), "csrf-state");
    const code = callback.searchParams.get("code");
    assert(code, `${callback.pathname} has no code (${callback.searchParams.get("error")})`);
    const exchange = { grant_type: "authorization_code", client_id, code, redirect_uri: redirect,
      code_verifier: verifier, resource: endpoint.href };
    const issued = await token(exchange);
    assert.equal(issued.status, 200, await issued.clone().text());
    const tokens = await issued.json();
    assert.equal(tokens.expires_in, 300);
    assert.equal((await oauth.authenticate(tokens.access_token))?.id, pending.id);

    const refresh = { grant_type: "refresh_token", client_id, refresh_token: tokens.refresh_token, resource: endpoint.href };
    fullGm = false;
    assert.equal(await oauth.authenticate(tokens.access_token), undefined);
    assert.equal((await token(refresh)).status, 400);
    fullGm = true;
    const rotated = await token(refresh);
    assert.equal(rotated.status, 200, await rotated.clone().text());
    const next = await rotated.json();
    assert.notEqual(next.refresh_token, tokens.refresh_token);
    store.decide(pending.id, "revoke", "real-reviewer");

    store.close();
    store = new ManagedStore(directory);
    oauth = start();
    assert.equal(store.get(pending.id)?.state, "revoked");
    assert.equal(await oauth.authenticate(next.access_token), undefined);
    assert.equal((await token({ ...refresh, refresh_token: next.refresh_token })).status, 400);
    assert.equal((await token(exchange)).status, 400);
  } finally {
    store.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});


test("managed grants expire, record denial and keep another connection active", async t => {
  const directory = await mkdtemp(join(tmpdir(), "managed-grants-"));
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  let store = new ManagedStore(directory);
  const grant = (transaction: string) => store.request({
    transaction, worldId: "test-world", clientId: "client", clientLabel: "Client", executorId: "executor"
  });
  try {
    const first = grant("one");
    const second = grant("two");
    const denied = grant("denied");
    const pending = grant("pending");
    assert.equal(store.decide(first.id, "approve", "reviewer")?.state, "active");
    assert.equal(store.decide(second.id, "approve", "reviewer")?.state, "active");
    assert.equal(store.decide(denied.id, "deny", "reviewer")?.state, "denied");
    assert.equal(store.decide(denied.id, "approve", "reviewer"), undefined);
    assert.equal(store.decide(first.id, "revoke", "other-gm")?.state, "revoked");
    assert.equal(store.get(second.id)?.state, "active");
    now += 11 * 60 * 1000;
    assert.equal(store.get(pending.id)?.state, "expired");
    assert.equal(store.decide(pending.id, "approve", "reviewer"), undefined);
    store.close();
    store = new ManagedStore(directory);
    assert.equal(store.get(first.id)?.state, "revoked");
    assert.equal(store.get(denied.id)?.state, "denied");
    assert.equal(store.get(second.id)?.state, "active");
    store.revokeIneligible(store.get(second.id)!);
    assert.equal(store.get(second.id)?.state, "revoked");
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
