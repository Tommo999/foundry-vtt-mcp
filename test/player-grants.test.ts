import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { accessForScopes, managedOAuth } from "../service/managed-oauth.ts";
import { approvalAllowed, bindPlayer, ManagedStore } from "../service/managed-storage.ts";
import { PlayerLink } from "../service/player-link.ts";
import { revokeIneligiblePlayer } from "../service/managed.ts";

test("player scopes and approval rules", async () => {
  assert.equal(accessForScopes(["mcp"]), "full-gm");
  assert.equal(accessForScopes(["mcp:player"]), "player");
  assert.equal(accessForScopes(["mcp", "mcp:player"]), "player");
  assert.equal(accessForScopes([]), "full-gm");
  const directory = await mkdtemp(join(tmpdir(), "player-grants-"));
  const store = new ManagedStore(directory);
  try {
    const gm = store.request({ transaction: "gm", worldId: "world", clientId: "client", clientLabel: "Client", executorId: "executor" });
    const player = store.request({ transaction: "player", worldId: "world", clientId: "client", clientLabel: "Client", executorId: "executor", access: "player" });
    for (const [grant, fullGm, exists, expected] of [
      [gm, true, true, true], [gm, false, true, false], [player, true, true, false],
      [player, false, true, true], [gm, true, false, false], [player, false, false, false]
    ] as const) assert.equal(approvalAllowed(grant, { id: "user", fullGm, exists, role: fullGm ? 4 : 1 }), expected);
    assert.equal(approvalAllowed(player, { id: "assistant", fullGm: false, exists: true, role: 3 }), false);
    assert.equal(bindPlayer(player, "user").playerId, "user");
    assert.equal(store.decide(player.id, "approve", "user")?.playerId, "user");
    assert.equal(store.get(player.id)?.playerId, "user");
    assert.equal(store.get(undefined as unknown as string), undefined, "a list action has no grant id");
    assert.equal(store.get(""), undefined);
    const link = new PlayerLink(store);
    const first = link.issue(player.id);
    assert.equal(link.authenticate(first)?.id, player.id);
    const second = link.issue(player.id);
    assert.equal(link.authenticate(first), undefined);
    assert.equal(link.authenticate(second)?.id, player.id);
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("assistant role revokes an active player grant", async () => {
  const directory = await mkdtemp(join(tmpdir(), "player-role-"));
  const store = new ManagedStore(directory);
  try {
    const pending = store.request({ transaction: "x", worldId: "world", clientId: "client", clientLabel: "Client", executorId: "executor", access: "player" });
    const grant = store.decide(pending.id, "approve", "alice")!;
    assert.equal(revokeIneligiblePlayer(store, grant, { exists: true, role: 2 }), false);
    assert.equal(revokeIneligiblePlayer(store, grant, { exists: true, role: 3 }), true);
    assert.equal(store.get(grant.id)?.state, "revoked");
  } finally { store.close(); await rm(directory, { recursive: true, force: true }); }
});

test("OAuth player and GM tokens remain isolated by grant scope", { timeout: 20000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "player-oauth-"));
  const store = new ManagedStore(directory);
  let oauth: ReturnType<typeof managedOAuth>;
  const server = createServer((req, res) => {
    void oauth.route(new URL(req.url ?? "/", endpoint).pathname, req, res).catch(() => res.writeHead(500).end());
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address === "object");
  const endpoint = new URL(`https://127.0.0.1:${address.port}/mcp`);
  oauth = managedOAuth({ endpoint, worldId: "world", executorId: "executor", store,
    eligible: async grant => grant.state === "active", metadataHosts: new Set(), allowRegistration: true });
  const request = (path: string, options?: RequestInit) => {
    const url = new URL(path, endpoint); url.protocol = "http:";
    return fetch(url, { ...options, redirect: "manual" });
  };
  const redirect = "http://127.0.0.1:55555/callback";
  const verifier = "a-valid-s256-code-verifier-for-tests-abcd-efgh";
  try {
    const registration = await request("/register", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "Client", application_type: "native", token_endpoint_auth_method: "none",
        grant_types: ["authorization_code"], scope: "mcp mcp:player", redirect_uris: [redirect] }) });
    assert.equal(registration.status, 201, await registration.clone().text());
    const { client_id } = await registration.json();
    for (const scope of ["mcp", "mcp:player"]) {
      const params = new URLSearchParams({ client_id, redirect_uri: redirect, response_type: "code", scope, resource: endpoint.href,
        code_challenge_method: "S256", code_challenge: createHash("sha256").update(verifier).digest("base64url") });
      const authorize = await request(`/authorize?${params}`);
      const cookie = authorize.headers.getSetCookie().map(value => value.split(";")[0]).join("; ");
      const location = authorize.headers.get("location")!;
      const page = await request(location, { headers: { cookie } });
      assert.equal(page.status, 200);
      if (scope === "mcp:player") assert.match(await page.text(), /player.*own Foundry session/);
      const grant = store.list()[0];
      assert.equal(grant.access, scope === "mcp" ? "full-gm" : "player");
      store.decide(grant.id, "approve", "reviewer");
      const approved = await request(location, { headers: { cookie } });
      const resumeCookie = [cookie, ...approved.headers.getSetCookie().map(value => value.split(";")[0]).filter(value => !value.endsWith("="))].join("; ");
      const resume = await request(approved.headers.get("location")!, { headers: { cookie: resumeCookie } });
      const code = new URL(resume.headers.get("location")!).searchParams.get("code");
      assert(code);
      const issued = await request("/token", { method: "POST", body: new URLSearchParams({
        grant_type: "authorization_code", client_id, code, redirect_uri: redirect, code_verifier: verifier, resource: endpoint.href
      }) });
      assert.equal(issued.status, 200, await issued.clone().text());
      const { access_token } = await issued.json();
      assert.equal((await oauth.authenticate(access_token))?.id, grant.id);
      const db = new DatabaseSync(join(directory, "managed-access.sqlite"));
      try {
        db.prepare("UPDATE managed_grants SET document = json_set(document, '$.access', ?) WHERE id = ?")
          .run(scope === "mcp" ? "player" : "full-gm", grant.id);
        assert.equal(await oauth.authenticate(access_token), undefined);
      } finally { db.close(); }
    }
  } finally {
    store.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});
