import assert from "node:assert/strict";
import { test } from "node:test";
import type { BrowserAdapter, BrowserSession } from "../service/browser.ts";
import { Foundry, WorldError } from "../service/foundry.ts";
import { command } from "../service/transport.ts";

const identity = { worldId: "world", userId: "FoundryGMUser001" };
const profile = { ...identity, accessKey: "secret", auditGm: true };

type BridgeInput = { method: string; args: unknown; identity: { worldId: string; userId: string } };

type FakeState = {
  connectCount: number;
  connectionCount: number;
  connectFailures: number;
  contextOpens: number;
  evaluateCount: number;
  evaluated: { method: string; args: unknown }[];
  sessionCloses: number;
  logouts: number;
  connectionCloses: number;
  disconnectListeners: (() => void)[];
  bridgeCalls: { method: string; args: unknown }[];
  worldId: string;
  userId: string;
  fullGm: boolean;
  managed: any;
  moduleError?: { code: string; message: string };
  game: { socket: { connected: boolean } };
  bridge: { call(method: string, args: unknown): Promise<any> };
  evaluateHook?: (input: BridgeInput, state: FakeState) => Promise<any> | any;
  disconnect(): void;
};

async function runInPage(script: (input: any) => any, input: any, state: FakeState) {
  const globals = globalThis as any;
  const keys = ["game", "FoundryMcp", "FoundryMcpManaged"] as const;
  const saved = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globals, key)]));
  globals.game = state.game;
  globals.FoundryMcp = state.bridge;
  globals.FoundryMcpManaged = state.managed;
  try {
    return await script(input);
  } finally {
    for (const key of keys) {
      const descriptor = saved.get(key);
      if (descriptor) Object.defineProperty(globals, key, descriptor);
      else delete globals[key];
    }
  }
}

function fakeBrowser() {
  const state: FakeState = {
    connectCount: 0, connectionCount: 0, connectFailures: 0, contextOpens: 0, evaluateCount: 0, evaluated: [],
    sessionCloses: 0, logouts: 0, connectionCloses: 0, disconnectListeners: [], bridgeCalls: [],
    worldId: identity.worldId, userId: identity.userId, fullGm: true, managed: undefined,
    game: { socket: { connected: true } },
    bridge: {
      async call(method, args) {
        state.bridgeCalls.push({ method, args });
        if (method === "status") {
          return { value: { worldId: state.worldId, userId: state.userId, gm: true, fullGm: state.fullGm } };
        }
        if (state.moduleError) return { error: state.moduleError };
        return { value: { ok: true, method, args } };
      }
    },
    disconnect() { for (const listener of [...state.disconnectListeners]) listener(); }
  };
  const adapter: BrowserAdapter = {
    async connect() {
      state.connectCount++;
      if (state.connectFailures > 0) {
        state.connectFailures--;
        throw new Error("launch failed");
      }
      state.connectionCount++;
      return {
        open() {
          state.contextOpens++;
          const session: BrowserSession = {
            async open() {},
            async evaluate(script: (input: any) => any, input: any) {
              state.evaluateCount++;
              state.evaluated.push({ method: input.method, args: input.args });
              if (state.evaluateHook) return await state.evaluateHook(input, state);
              return await runInPage(script, input, state);
            },
            async logout() { state.logouts++; },
            async close() { state.sessionCloses++; }
          };
          return session;
        },
        onDisconnect(listener: () => void) { state.disconnectListeners.push(listener); },
        async close() { state.connectionCloses++; }
      };
    }
  };
  return { state, adapter };
}

test("Playwright path executes typed commands after binding world and identity", async () => {
  const { state, adapter } = fakeBrowser();
  const world = new Foundry({ identities: [profile] }, "http://127.0.0.1:18000", 50, adapter);
  const transport = world.transport(identity);
  const result = await transport.execute(command("read", { uuid: "Actor.item" }));
  assert.deepEqual(result, { ok: true, method: "read", args: { uuid: "Actor.item" } });
  assert.deepEqual(state.evaluated, [{ method: "read", args: { uuid: "Actor.item" } }]);
  assert.deepEqual(state.bridgeCalls.map(call => call.method), ["status", "read"]);

  state.worldId = "another-world";
  await assert.rejects(transport.execute(command("read", { uuid: "Actor.denied" })),
    (error: any) => error instanceof WorldError && error.code === "WORLD_UNAVAILABLE");
  assert.equal(state.bridgeCalls.some(call => call.method === "read" && (call.args as any).uuid === "Actor.denied"), false);
  assert.equal(state.sessionCloses, 1);

  state.worldId = identity.worldId;
  const status = await transport.execute<{ worldId: string; userId: string }>(command("status", {}));
  assert.equal(status.worldId, identity.worldId);
  assert.equal(status.userId, identity.userId);
  assert.equal(state.contextOpens, 2, "a rejected session is reopened only by the next call");
});

test("Playwright path preserves module errors without closing the session", async () => {
  const { state, adapter } = fakeBrowser();
  const world = new Foundry({ identities: [profile] }, "http://127.0.0.1:18000", 50, adapter);
  const transport = world.transport(identity);
  state.moduleError = { code: "STALE", message: "The preview changed." };
  await assert.rejects(transport.execute(command("commit", { operation: "patch", input: {} })),
    (error: any) => error instanceof WorldError && error.code === "STALE" && error.message === "The preview changed.");
  assert.equal(state.sessionCloses, 0);
  state.moduleError = undefined;
  assert.deepEqual(await transport.execute(command("read", { uuid: "Actor.item" })),
    { ok: true, method: "read", args: { uuid: "Actor.item" } });
  assert.equal(state.contextOpens, 1);
});

test("a disconnected Foundry page fails closed before running the command", async () => {
  const { state, adapter } = fakeBrowser();
  const world = new Foundry({ identities: [profile] }, "http://127.0.0.1:18000", 50, adapter);
  const transport = world.transport(identity);
  state.game.socket.connected = false;
  await assert.rejects(transport.execute(command("commit", { operation: "patch", input: {} })),
    (error: any) => error instanceof WorldError && error.code === "WORLD_UNAVAILABLE" && /disconnected/.test(error.message));
  assert.deepEqual(state.bridgeCalls, []);
  assert.equal(state.evaluateCount, 1);
  assert.equal(state.sessionCloses, 1);
  state.game.socket.connected = true;
  assert.deepEqual(await transport.execute(command("status", {})),
    { worldId: identity.worldId, userId: identity.userId, gm: true, fullGm: true });
});

test("a lost connection rejects once as SESSION_LOST and later calls start fresh", async () => {
  const { state, adapter } = fakeBrowser();
  const world = new Foundry({ identities: [profile] }, "http://127.0.0.1:18000", 50, adapter);
  const transport = world.transport(identity);
  state.evaluateHook = () => Promise.reject(new Error("Target page, context or browser has been closed"));
  await assert.rejects(transport.execute(command("commit", { operation: "patch", input: { uuid: "Actor.one" } })),
    (error: any) => error instanceof WorldError && error.code === "SESSION_LOST");
  assert.equal(state.evaluateCount, 1);
  assert.equal(state.sessionCloses, 1);
  assert.equal(state.bridgeCalls.length, 0);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(state.evaluateCount, 1, "the lost command is not replayed in the background");
  state.evaluateHook = undefined;
  assert.deepEqual(await transport.execute(command("read", { uuid: "Actor.two" })),
    { ok: true, method: "read", args: { uuid: "Actor.two" } });
  assert.equal(state.evaluateCount, 2);
  assert.equal(state.contextOpens, 2);
});

test("browser disconnect rejects an in-flight command without replaying it", async () => {
  const { state, adapter } = fakeBrowser();
  const world = new Foundry({ identities: [profile] }, "http://127.0.0.1:18000", 50, adapter);
  const transport = world.transport(identity);
  let rejectInflight!: (error: Error) => void;
  state.evaluateHook = () => new Promise((_, reject) => { rejectInflight = reject; });
  const pending = transport.execute(command("commit", { operation: "patch", input: { uuid: "Actor.one" } }));
  while (state.evaluateCount === 0) await new Promise(resolve => setImmediate(resolve));
  state.disconnect();
  rejectInflight(new Error("browser disconnected"));
  await assert.rejects(pending, (error: any) => error instanceof WorldError && error.code === "SESSION_LOST");
  assert.equal(state.evaluateCount, 1);
  assert.equal(state.sessionCloses, 1);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(state.evaluateCount, 1, "the disconnected command is never replayed");
  state.evaluateHook = undefined;
  assert.deepEqual(await transport.execute(command("read", { uuid: "Actor.two" })),
    { ok: true, method: "read", args: { uuid: "Actor.two" } });
  assert.equal(state.connectCount, 2);
  assert.equal(state.connectionCount, 2);
  assert.equal(state.contextOpens, 2);
});

test("managed bridge methods still require a full GM session", async () => {
  const { state, adapter } = fakeBrowser();
  const world = new Foundry({ identities: [profile] }, "http://127.0.0.1:18000", 50, adapter);
  const transport = world.transport(identity);
  let completed: unknown;
  state.managed = {
    async authority(args: unknown) { return { ready: true, worldId: state.worldId, executorId: identity.userId, worldKey: "key", fullGm: true, args }; },
    take: () => [{ key: "k1", action: "list", id: "grant", approverId: "approver" }],
    membership: () => ["gm-1"],
    complete: (key: string, result: unknown) => { completed = { key, result }; }
  };
  const authority = await transport.execute<any>(command("managed:authority", "approver"));
  assert.deepEqual({ ready: authority.ready, executorId: authority.executorId, args: authority.args }, { ready: true, executorId: identity.userId, args: "approver" });
  assert.deepEqual(await transport.execute(command("managed:take", {})), [{ key: "k1", action: "list", id: "grant", approverId: "approver" }]);
  assert.deepEqual(await transport.execute(command("managed:membership", {})), ["gm-1"]);
  assert.equal(await transport.execute(command("managed:complete", { key: "k1", result: { ok: true } })), null);
  assert.deepEqual(completed, { key: "k1", result: { ok: true } });
  state.fullGm = false;
  await assert.rejects(transport.execute(command("managed:take", {})),
    (error: any) => error instanceof WorldError && error.code === "WORLD_UNAVAILABLE" && /Managed access is unavailable/.test(error.message));
});

test("a browser launch failure surfaces WORLD_UNAVAILABLE and a later call may retry", async () => {
  const { state, adapter } = fakeBrowser();
  const world = new Foundry({ identities: [profile] }, "http://127.0.0.1:18000", 50, adapter);
  const transport = world.transport(identity);
  state.connectFailures = 1;
  await assert.rejects(transport.execute(command("status", {})),
    (error: any) => error instanceof WorldError && error.code === "WORLD_UNAVAILABLE" && /Managed Chromium could not start/.test(error.message));
  assert.equal(state.connectCount, 1);
  assert.deepEqual(await transport.execute(command("status", {})),
    { worldId: identity.worldId, userId: identity.userId, gm: true, fullGm: true });
  assert.equal(state.connectCount, 2);
});

test("a command timeout closes the session as SESSION_LOST without replay", async () => {
  const { state, adapter } = fakeBrowser();
  const world = new Foundry({ identities: [profile] }, "http://127.0.0.1:18000", 50, adapter, 30);
  const transport = world.transport(identity);
  state.evaluateHook = () => new Promise(() => {});
  await assert.rejects(transport.execute(command("read", { uuid: "Actor.slow" })),
    (error: any) => error instanceof WorldError && error.code === "SESSION_LOST");
  assert.equal(state.evaluateCount, 1);
  assert.equal(state.sessionCloses, 1);
  state.evaluateHook = undefined;
  assert.deepEqual(await transport.execute(command("read", { uuid: "Actor.next" })),
    { ok: true, method: "read", args: { uuid: "Actor.next" } });
  assert.equal(state.evaluateCount, 2);
});
