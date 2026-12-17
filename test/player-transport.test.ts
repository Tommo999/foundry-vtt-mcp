import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ManagedStore } from "../service/managed-storage.ts";
import { playerLinkRoute } from "../service/managed.ts";
import { PlayerLink, PlayerSessionTransport } from "../service/player-link.ts";
import { command, WorldError } from "../service/transport.ts";

function setup() {
  const directory = mkdtempSync(join(tmpdir(), "player-transport-"));
  const store = new ManagedStore(directory);
  const link = new PlayerLink(store);
  let sequence = 0;
  function grant() {
    const id = String(++sequence);
    const created = store.request({ transaction: id, worldId: "world", clientId: id, clientLabel: id, executorId: "executor" });
    store.decide(created.id, "approve", "gm");
    const db = new DatabaseSync(join(directory, "managed-access.sqlite"));
    db.prepare("UPDATE managed_grants SET document = json_set(document, '$.access', 'player', '$.playerId', ?) WHERE id = ?")
      .run(id, created.id);
    db.close();
    return store.get(created.id)!;
  }
  return {
    store, link, grant,
    cleanup: () => { store.close(); rmSync(directory, { recursive: true, force: true }); }
  };
}

test("player-session transport executes through the existing player link protocol", async () => {
  const s = setup();
  const origins = new Set(["https://foundry.example"]);
  const server = createServer((request, response) => {
    void playerLinkRoute(request, response, s.link, origins, 2000).catch(() => response.writeHead(500).end());
  });
  try {
    const player = s.grant();
    const token = s.link.issue(player.id);
    const transport = new PlayerSessionTransport(s.link, player);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const base = `http://127.0.0.1:${address.port}/player-link/`;
    const headers = { Origin: "https://foundry.example", Authorization: `Bearer ${token}` };
    const post = (body: unknown) => fetch(base + "result", {
      method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(body)
    });

    const pending = transport.execute<{ ok: boolean }>(command("read", { uuid: "Actor.item" }));
    const job = await (await fetch(base + "next", { headers })).json();
    assert.equal(job.method, "read");
    assert.deepEqual(job.args, { uuid: "Actor.item" });
    assert.equal(job.playerId, player.playerId);
    assert.equal((await post({ id: job.id, result: { ok: true } })).status, 200);
    assert.deepEqual(await pending, { ok: true });

    const failing = transport.execute(command("commit", { operation: "patch", input: {} }));
    const rejected = assert.rejects(failing,
      (error: any) => error instanceof WorldError && error.code === "STALE" && error.message === "The preview changed.");
    const second = await (await fetch(base + "next", { headers })).json();
    assert.equal(second.method, "commit");
    assert.equal((await post({ id: second.id, error: { code: "STALE", message: "The preview changed." } })).status, 200);
    await rejected;
  } finally {
    s.link.closeAll();
    server.close();
    await once(server, "close");
    s.cleanup();
  }
});

test("player-session transport denies non-player routes before enqueuing work", async () => {
  const s = setup();
  try {
    const player = s.grant();
    const transport = new PlayerSessionTransport(s.link, player);
    for (const method of ["provision", "macroRun", "macroPlan", "viewAsset", "auditList", "managed:authority", "managed:take"] as const) {
      await assert.rejects(transport.execute(command(method, {})),
        (error: any) => error instanceof WorldError && error.code === "FORBIDDEN");
    }
    assert.equal(await s.link.next(player, 5), null);

    const pending = transport.execute(command("status", {}));
    const job = await s.link.next(player, 5);
    assert.equal(job?.method, "status");
    assert.equal(s.link.result(player, job!.id, { result: { ok: true } }), true);
    assert.deepEqual(await pending, { ok: true });
  } finally {
    s.link.closeAll();
    s.cleanup();
  }
});

test("player-session transport never replays a delivered command after losing its result", async () => {
  const s = setup();
  try {
    const player = s.grant();
    const transport = new PlayerSessionTransport(s.link, player, 60);
    const pending = transport.execute(command("commit", { operation: "patch", input: { uuid: "Actor.item" } }));
    const delivered = await s.link.next(player, 50);
    assert.equal(delivered?.method, "commit");
    await assert.rejects(pending,
      (error: any) => error instanceof WorldError && error.code === "WORLD_UNAVAILABLE" && /timed out/.test(error.message));
    assert.equal(await s.link.next(player, 20), null, "the delivered job is not queued again");
    assert.equal(s.link.result(player, delivered!.id, { result: "late" }), false);
    assert.equal(s.store.get(player.id)?.state, "active");
  } finally {
    s.link.closeAll();
    s.cleanup();
  }
});

test("interactive transport executes without loading Playwright or Chromium", async () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const script = `
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "playwright" || specifier.startsWith("playwright/")) {
      throw new Error("Playwright must not load for the interactive transport.");
    }
    return nextResolve(specifier, context);
  }
});
const { mkdtempSync, rmSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
const { DatabaseSync } = await import("node:sqlite");
const { Foundry, WorldError } = await import("./service/foundry.ts");
const { ManagedStore } = await import("./service/managed-storage.ts");
const { PlayerLink, PlayerSessionTransport } = await import("./service/player-link.ts");
const { command } = await import("./service/transport.ts");
const identity = { worldId: "world", userId: "FoundryGMUser001" };
const world = new Foundry({ identities: [{ ...identity, accessKey: "secret", auditGm: true }] }, "http://127.0.0.1:18000");
await assert.rejects(world.call(identity, "status"), error =>
  error instanceof WorldError && error.code === "WORLD_UNAVAILABLE" && error.message === "Managed Chromium could not start.");
const directory = mkdtempSync(join(tmpdir(), "player-no-playwright-"));
const store = new ManagedStore(directory);
try {
  const created = store.request({ transaction: "t", worldId: "world", clientId: "c", clientLabel: "C", executorId: "executor" });
  store.decide(created.id, "approve", "gm");
  const db = new DatabaseSync(join(directory, "managed-access.sqlite"));
  db.prepare("UPDATE managed_grants SET document = json_set(document, '$.access', 'player', '$.playerId', ?) WHERE id = ?")
    .run("alice", created.id);
  db.close();
  const grant = store.get(created.id);
  const link = new PlayerLink(store);
  const transport = new PlayerSessionTransport(link, grant);
  const pending = transport.execute(command("read", { uuid: "Actor.item" }));
  const job = await link.next(grant);
  assert.equal(job.method, "read");
  assert.equal(link.result(grant, job.id, { result: { ok: true } }), true);
  assert.deepEqual(await pending, { ok: true });
  link.closeAll();
} finally {
  store.close();
  rmSync(directory, { recursive: true, force: true });
}
console.log("interactive transport ran without Playwright");
`;
  const stdout = await new Promise<string>((resolve, reject) => {
    execFile(process.execPath, ["--input-type=module", "-e", script], { cwd: root, timeout: 30000 }, (error, out, stderr) => {
      if (error) reject(new Error(`${error.message}\n${stderr || out}`));
      else resolve(out);
    });
  });
  assert.match(stdout, /interactive transport ran without Playwright/);
});
