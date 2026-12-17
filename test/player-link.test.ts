import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ManagedStore } from "../service/managed-storage.ts";
import { PlayerLink } from "../service/player-link.ts";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "player-link-"));
  const store = new ManagedStore(dir);
  const link = new PlayerLink(store);
  let sequence = 0;
  function grant(player = true) {
    const id = String(++sequence);
    const created = store.request({ transaction: id, worldId: "world", clientId: id, clientLabel: id, executorId: "executor" });
    store.decide(created.id, "approve", "gm");
    if (player) {
      const db = new DatabaseSync(join(dir, "managed-access.sqlite"));
      db.prepare("UPDATE managed_grants SET document = json_set(document, '$.access', 'player', '$.playerId', ?) WHERE id = ?")
        .run(id, created.id);
      db.close();
    }
    return store.get(created.id)!;
  }
  return { store, link, grant, cleanup: () => { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test("issue and authenticate player links", () => {
  const s = setup();
  try {
    const player = s.grant();
    const token = s.link.issue(player.id);
    assert.equal(s.link.authenticate(token)?.id, player.id);
    assert.notEqual(s.store.get(player.id)?.linkHash, token);
    assert.equal(s.link.authenticate("wrong"), undefined);
    const gm = s.grant(false);
    assert.equal(s.link.authenticate(s.link.issue(gm.id)), undefined);
    s.store.decide(player.id, "revoke", "gm");
    assert.equal(s.link.authenticate(token), undefined);
  } finally { s.cleanup(); }
});

test("one job round trip and exactly-once result", async () => {
  const s = setup();
  try {
    const grant = s.grant();
    const poll = s.link.next(grant);
    const call = s.link.call(grant, "test", { value: 1 });
    const job = (await poll)!;
    assert.equal(job.method, "test");
    assert.equal(job.playerId, grant.playerId);
    assert.deepEqual(job.args, { value: 1 });
    assert.equal(s.link.result(grant, "unknown", { result: 0 }), false);
    assert.equal(s.link.result(grant, job.id, { result: 42 }), true);
    assert.equal(s.link.result(grant, job.id, { result: 43 }), false);
    assert.equal(await call, 42);
  } finally { s.cleanup(); }
});

test("aborted parked poll and undelivered job preserve work", async () => {
  const s = setup();
  try {
    const grant = s.grant(), controller = new AbortController();
    const parked = s.link.next(grant, 25000, controller.signal);
    controller.abort();
    assert.equal(await parked, null);
    const call = s.link.call(grant, "read", {});
    const job = (await s.link.next(grant))!;
    s.link.requeue(grant, job);
    assert.deepEqual(await s.link.next(grant), job);
    s.link.result(grant, job.id, { result: "ok" });
    assert.equal(await call, "ok");
  } finally { s.cleanup(); }
});

test("closeAll resolves parked polls and rejects pending calls", async () => {
  const s = setup();
  try {
    const a = s.grant(), b = s.grant();
    const poll = s.link.next(a);
    const call = s.link.call(b, "read", {});
    const rejected = assert.rejects(call, { code: "WORLD_UNAVAILABLE" });
    s.link.closeAll();
    assert.equal(await poll, null);
    await rejected;
  } finally { s.cleanup(); }
});

test("close resolves two parked polls for one grant", async () => {
  const s = setup();
  try {
    const grant = s.grant();
    const polls = [s.link.next(grant), s.link.next(grant)];
    s.link.close(grant.id);
    assert.deepEqual(await Promise.all(polls), [null, null]);
  } finally { s.cleanup(); }
});

test("two concurrent polls receive distinct jobs in order", async () => {
  const s = setup();
  try {
    const grant = s.grant();
    const p1 = s.link.next(grant), p2 = s.link.next(grant);
    const c1 = s.link.call(grant, "first", null), c2 = s.link.call(grant, "second", null);
    const [a, b] = await Promise.all([p1, p2]);
    assert.equal(a!.method, "first"); assert.equal(b!.method, "second");
    assert.notEqual(a!.id, b!.id);
    s.link.result(grant, a!.id, { result: 1 }); s.link.result(grant, b!.id, { result: 2 });
    assert.deepEqual(await Promise.all([c1, c2]), [1, 2]);
  } finally { s.cleanup(); }
});

test("call times out without a poller", async () => {
  const s = setup();
  try {
    const grant = s.grant();
    await assert.rejects(s.link.call(grant, "test", null, 60), { code: "WORLD_UNAVAILABLE" });
    assert.equal(await s.link.next(grant, 5), null);
  } finally { s.cleanup(); }
});

test("close rejects pending calls and empties the queue", async () => {
  const s = setup();
  try {
    const grant = s.grant();
    const call = s.link.call(grant, "test", null);
    const rejection = assert.rejects(call, { code: "WORLD_UNAVAILABLE" });
    s.link.close(grant.id);
    await rejection;
    assert.equal(await s.link.next(grant, 5), null);
  } finally { s.cleanup(); }
});

test("multiple grants isolate results", async () => {
  const s = setup();
  try {
    const a = s.grant(), b = s.grant();
    const call = s.link.call(b, "test", null);
    const job = (await s.link.next(b))!;
    assert.equal(s.link.result(a, job.id, { result: "wrong" }), false);
    assert.equal(s.link.result(b, job.id, { result: "right" }), true);
    assert.equal(await call, "right");
  } finally { s.cleanup(); }
});

test("revocation rejects a pending call", async () => {
  const s = setup();
  try {
    const grant = s.grant();
    const call = s.link.call(grant, "test", null, 1000);
    const rejection = assert.rejects(call, { code: "WORLD_UNAVAILABLE" });
    s.store.decide(grant.id, "revoke", "gm");
    await rejection;
  } finally { s.cleanup(); }
});
