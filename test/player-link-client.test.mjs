import { test } from "node:test";
import assert from "node:assert/strict";
import { createPlayerLink, PLAYER_LINK_KEY } from "../module/player-link.mjs";
import { MANAGED_METHODS, playerRoute, WORLD_METHODS } from "../module/command-contract.mjs";

const response = (status, data) => ({ status, ok: status >= 200 && status < 300, json: async () => data });
const storage = () => {
  const data = new Map();
  return { getItem: k => data.get(k) ?? null, setItem: (k, v) => data.set(k, v), removeItem: k => data.delete(k) };
};
const run = options => createPlayerLink({ baseUrl: "https://example.test/mcp", token: "secret-token",
  storage: storage(), execute: async () => "ok", ...options });

test("player link executes a request and posts its result", async () => {
  const calls = [], executed = [];
  const link = run({ execute: async (...args) => { executed.push(args); return { value: 42 }; },
    fetch: async (url, init) => { calls.push([url, init]); return calls.length === 1 ?
      response(200, { id: "id1", method: "read", args: { a: 1 } }) : response(calls.length === 2 ? 200 : 401); } });
  await link.done;
  assert.deepEqual(executed, [["read", { a: 1 }]]);
  assert.equal(calls[0][0], "https://example.test/player-link/next");
  assert.equal(calls[1][0], "https://example.test/player-link/result");
  assert.deepEqual(JSON.parse(calls[1][1].body), { id: "id1", result: 42 });
  assert.equal(calls[0][1].headers.Authorization, "Bearer secret-token");
});

test("player link executes every player-routed method", async () => {
  const players = ["status", "search", "read", "plan", "commit", "receipt", "recover"];
  assert.deepEqual(WORLD_METHODS.filter(method => playerRoute(method) === "player").sort(), [...players].sort());
  const executed = [];
  let next = 0;
  const link = run({ userId: "alice",
    execute: async (method, args) => { executed.push([method, args]); return { value: method }; },
    fetch: async url => {
      if (url.endsWith("/next")) return next < players.length
        ? response(200, { id: `job-${next}`, method: players[next], args: { index: next }, playerId: "alice" })
        : response(401);
      next++;
      return response(200, { ok: true });
    } });
  await link.done;
  assert.deepEqual(executed, players.map((method, index) => [method, { index }]));
});

test("player link denies every non-player job before execution", async () => {
  const denied = [
    ...WORLD_METHODS.filter(method => playerRoute(method) !== "player"),
    ...MANAGED_METHODS,
    "unknown", "world:test", "toString", "__proto__", "", null, undefined, { method: "read" }
  ];
  const posts = [];
  let next = 0, executed = 0;
  const link = run({ userId: "alice",
    execute: async () => { executed++; return { value: "must not run" }; },
    fetch: async (url, init) => {
      if (url.endsWith("/next")) return next < denied.length
        ? response(200, { id: `job-${next}`, method: denied[next], args: {}, playerId: "alice" })
        : response(401);
      assert.equal(url, "https://example.test/player-link/result");
      posts.push(JSON.parse(init.body));
      next++;
      return response(200, { ok: true });
    } });
  await link.done;
  assert.equal(executed, 0);
  assert.equal(posts.length, denied.length);
  posts.forEach((post, index) => {
    assert.deepEqual(post, {
      id: `job-${index}`,
      error: { code: "FORBIDDEN", message: "This operation is unavailable for player links." }
    });
  });
});

test("execution errors are posted and polling continues", async () => {
  const calls = [];
  const link = run({ execute: async () => { throw Object.assign(new Error("denied"), { code: "DENIED" }); },
    fetch: async (url, init) => { calls.push([url, init]); return calls.length === 1 ?
      response(200, { id: "x", method: "read", args: null }) : response(calls.length === 2 ? 200 : 401); } });
  await link.done;
  assert.deepEqual(JSON.parse(calls[1][1].body), { id: "x", error: { code: "DENIED", message: "denied" } });
  assert.equal(calls.length, 3);
});

test("204 polls again without backoff and 401 clears token", async () => {
  let count = 0, delays = 0;
  const store = storage();
  const link = run({ storage: store, sleep: async () => delays++,
    fetch: async () => response(++count === 1 ? 204 : 401) });
  await link.done;
  assert.equal(count, 2);
  assert.equal(delays, 0);
  assert.equal(store.getItem(PLAYER_LINK_KEY), null);
});

test("network errors back off and later polling resumes", async () => {
  let count = 0;
  const delays = [];
  const link = run({ random: () => 0.5, sleep: async ms => delays.push(ms),
    fetch: async () => { if (++count === 1) throw new Error("network"); return response(401); } });
  await link.done;
  assert.deepEqual(delays, [1000]);
  assert.equal(count, 2);
});

test("starting twice shares the parked poll and never logs the token", async () => {
  let count = 0, resolve;
  const messages = [];
  const original = console.log;
  console.log = (...args) => messages.push(args);
  try {
    const fetch = () => { count++; return new Promise(r => { resolve = r; }); };
    const first = run({ fetch });
    const second = run({ fetch });
    assert.equal(first, second);
    assert.equal(count, 1);
    resolve(response(401));
    await first.done;
    assert.equal(JSON.stringify(messages).includes("secret-token"), false);
  } finally { console.log = original; }
});

test("different token replaces and aborts the old link", async () => {
  const store = storage(), signals = [];
  const fetch = (_url, init) => new Promise(resolve => { signals.push(init.signal); init.signal.addEventListener("abort", () => resolve(response(401))); });
  const first = run({ fetch, storage: store });
  const second = run({ fetch, storage: store, token: "another" });
  assert.notEqual(first, second);
  assert.equal(signals[0].aborted, true);
  assert.equal(store.getItem(PLAYER_LINK_KEY), "another");
  second.stop(); await Promise.all([first.done, second.done]);
});

test("wrong player posts forbidden and stops", async () => {
  const store = storage(), calls = [];
  const link = run({ storage: store, userId: "alice", execute: async () => assert.fail("must not execute"),
    fetch: async (url, init) => { calls.push([url, init]); return calls.length === 1 ? response(200, { id: "x", playerId: "bob" }) : response(200); } });
  await link.done;
  assert.equal(JSON.parse(calls[1][1].body).error.code, "FORBIDDEN");
  assert.equal(store.getItem(PLAYER_LINK_KEY), null);
});

test("undefined execution result is posted as null", async () => {
  const calls = [];
  const link = run({ execute: async () => undefined, fetch: async (url, init) => {
    calls.push([url, init]); return calls.length === 1 ? response(200, { id: "x", method: "read" }) : response(calls.length === 2 ? 200 : 401);
  } });
  await link.done;
  assert.deepEqual(JSON.parse(calls[1][1].body), { id: "x", result: null });
});
