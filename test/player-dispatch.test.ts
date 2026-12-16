import { test } from "node:test";
import { strict as assert } from "node:assert";
import { createServer } from "node:http";
import { EventEmitter, once } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { playerLinkRoute, playerIdentities, playerProvisionArgs, visibleGrants, decisionAllowed, playerOrigins, completeBeforeProvision } from "../service/managed.ts";
import { playerRoute } from "../module/command-contract.mjs";
import { profileToolAllowed } from "../service/tools.ts";
import { Store } from "../service/storage.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Grant } from "../service/managed-storage.ts";
import type { PlayerLink } from "../service/player-link.ts";

const grant = (id: string, access: Grant["access"], playerId?: string, state: Grant["state"] = "active"): Grant => ({
  id, access, playerId, state, transaction: id, worldId: "world", clientId: id, clientLabel: id,
  pairing: "", approverId: playerId ?? null, executorId: "gm", createdAt: 0, expiresAt: Date.now() + 100000,
  approvedAt: null, lastUsedAt: null, endedAt: null
});

test("player dispatch and tool profile fail closed for privileged methods", () => {
  for (const method of ["run_macro", "macroPlan", "macroRun", "macroReceipt", "browseAssets", "searchAssets", "viewAsset", "assetAuthority", "assetReferences", "auditList"]) assert.equal(playerRoute(method), "deny");
  assert.equal(playerRoute("provision"), "executor");
  for (const method of ["auditPublish", "auditGm", "managed:authority", "managed:take", "managed:membership", "managed:complete", "managed:unknown", "unknown", "toString", "__proto__", "", null, undefined, { method: "read" }]) assert.equal(playerRoute(method), "deny");
  for (const method of ["status", "search", "read", "plan", "commit", "receipt", "recover"]) assert.equal(playerRoute(method), "player");
  assert.equal(profileToolAllowed("run_macro", { assets: true, player: true }), false);
  assert.equal(profileToolAllowed("view_asset", { assets: true, player: true }), false);
  assert.equal(profileToolAllowed("read_record", { assets: true, player: true }), true);
});

test("player grant visibility, decisions and provision identities", () => {
  const grants = [grant("a", "player", "alice"), grant("b", "player", "bob"), grant("p", "player", undefined, "pending"), grant("g", "full-gm")];
  assert.deepEqual(visibleGrants(grants, { id: "alice", fullGm: false }).map(g => g.id), ["a", "p"]);
  assert.equal(visibleGrants(grants, { id: "gm", fullGm: true }).length, 4);
  for (const action of ["approve", "deny"] as const) assert.equal(decisionAllowed(grants[1], action, { id: "alice", fullGm: false, exists: true, role: 1 }), false);
  assert.equal(decisionAllowed(grants[2], "deny", { id: "alice", fullGm: false, exists: true, role: 1 }), false);
  assert.deepEqual(playerIdentities("world", { worldId: "world", userId: "gm" }, grants), ["gm", "alice", "bob"]);
  assert.deepEqual(playerProvisionArgs({}, { worldId: "world", userId: "gm" }, grants), { userIds: ["gm", "alice", "bob"] });
});

test("request ledger isolates player identities", () => {
  const dir = mkdtempSync(join(tmpdir(), "player-ledger-"));
  const store = new Store(dir);
  try {
    for (const userId of ["alice", "bob"]) store.add({ worldId: "world", userId, requestId: "same-id", hash: userId, steps: [] });
    assert.equal(store.get({ worldId: "world", userId: "alice" }, "same-id")?.hash, "alice");
    assert.equal(store.get({ worldId: "world", userId: "bob" }, "same-id")?.hash, "bob");
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("player link HTTP origin, authentication, polling and results", async () => {
  const g = grant("a", "player", "alice");
  let job: { id: string; method: string; args: unknown; playerId: string } | null = null;
  let received: unknown;
  const link = {
    authenticate: (token: string) => token === "good" ? g : undefined,
    next: async () => job,
    result: (_g: Grant, id: string, body: unknown) => { received = body; return id === "job"; },
    requeue: () => {}
  } as Pick<PlayerLink, "authenticate" | "next" | "result" | "requeue">;
  const server = createServer((req, res) => { void playerLinkRoute(req, res, link, new Set(["https://foundry.example"]), 1); });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); if (!address || typeof address === "string") throw Error("address");
  const base = `http://127.0.0.1:${address.port}/player-link/`;
  const headers = { Origin: "https://foundry.example", Authorization: "Bearer good" };
  try {
    const preflight = await fetch(base + "next", { method: "OPTIONS", headers });
    assert.equal(preflight.status, 204); assert.equal(preflight.headers.get("access-control-allow-origin"), headers.Origin);
    assert.equal((await fetch(base + "next", { headers: { ...headers, Origin: "https://evil.example" } })).status, 403);
    assert.equal((await fetch(base + "next", { headers: { ...headers, Authorization: "Bearer bad" } })).status, 401);
    assert.equal((await fetch(base + "next")).status, 401);
    assert.equal((await fetch(base + "next", { headers: { Authorization: "Bearer good" } })).status, 204);
    assert.equal((await fetch(base + "next", { headers })).status, 204);
    job = { id: "job", method: "read", args: {}, playerId: "alice" };
    assert.deepEqual(await (await fetch(base + "next", { headers })).json(), job);
    assert.equal((await fetch(base + "result", { method: "POST", headers, body: JSON.stringify({ id: "job", result: 42 }) })).status, 200);
    assert.deepEqual(received, { id: "job", result: 42 });
    assert.equal((await fetch(base + "result", { method: "POST", headers, body: "{" })).status, 400);
  } finally { server.close(); await once(server, "close"); }
});

test("write exception followed by close requeues only once", async () => {
  const g = grant("a", "player", "alice");
  const job = { id: "job", method: "read", args: {}, playerId: "alice" };
  let requeues = 0;
  const link = { authenticate: () => g, next: async () => job, result: () => true, requeue: () => { requeues++; } };
  const response = Object.assign(new EventEmitter(), {
    setHeader() {}, destroyed: false,
    writeHead() { return this; },
    end() { throw new Error("write failed"); }
  }) as unknown as ServerResponse;
  const request = { url: "/player-link/next", method: "GET", headers: { authorization: "Bearer token" } } as IncomingMessage;
  await playerLinkRoute(request, response, link, new Set());
  response.emit("close");
  assert.equal(requeues, 1);
});

test("completion precedes and does not await provisioning", async () => {
  const steps: string[] = [];
  await completeBeforeProvision(async () => { steps.push("complete"); }, async () => { steps.push("provision"); await new Promise(() => {}); });
  assert.deepEqual(steps, ["complete", "provision"]);
});

test("player origins normalize and validate", () => {
  assert.deepEqual([...playerOrigins(" HTTPS://EXAMPLE.COM:443/, http://LOCALHOST:3000/ ,")], ["https://example.com", "http://localhost:3000"]);
  assert.equal(playerOrigins("").has("https://example.com"), false);
  assert.throws(() => playerOrigins("https://example.com/path"));
});

test("response close aborts parked poll and requeues a raced delivery", async () => {
  const g = grant("a", "player", "alice");
  const job = { id: "job", method: "read", args: {}, playerId: "alice" };
  let signal: AbortSignal | undefined, resolve!: (value: typeof job | null) => void, requeued = false;
  const link = {
    authenticate: () => g,
    next: (_grant: Grant, _wait: number, s?: AbortSignal) => { signal = s; return new Promise<typeof job | null>(r => { resolve = r; }); },
    result: () => true,
    requeue: (_grant: Grant, value: typeof job) => { assert.deepEqual(value, job); requeued = true; }
  };
  const response = Object.assign(new EventEmitter(), { setHeader() {}, destroyed: false }) as unknown as ServerResponse;
  const request = { url: "/player-link/next", method: "GET", headers: { origin: "https://foundry.example", authorization: "Bearer token" } } as IncomingMessage;
  const route = playerLinkRoute(request, response, link, new Set(["https://foundry.example"]));
  response.emit("close");
  assert.equal(signal?.aborted, true);
  resolve(job);
  await route;
  assert.equal(requeued, true);
});
