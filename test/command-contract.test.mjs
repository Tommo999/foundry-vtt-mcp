import { test } from "node:test";
import assert from "node:assert/strict";
import { MANAGED_METHODS, WORLD_METHODS, playerRoute } from "../module/command-contract.mjs";
import { managedBridge } from "../module/managed-access.mjs";
import { worldMethods } from "../module/world.mjs";

const routes = {
  status: "player",
  search: "player",
  read: "player",
  plan: "player",
  commit: "player",
  receipt: "player",
  recover: "player",
  provision: "executor",
  viewAsset: "deny",
  browseAssets: "deny",
  searchAssets: "deny",
  assetAuthority: "deny",
  assetReferences: "deny",
  auditPublish: "deny",
  auditList: "deny",
  macroPlan: "deny",
  macroRun: "deny",
  macroReceipt: "deny"
};

test("contract world methods cover every Foundry world method and route", () => {
  assert.deepEqual(Object.keys(routes).sort(), [...WORLD_METHODS].sort());
  assert.deepEqual(Object.keys(worldMethods).sort(), [...WORLD_METHODS].sort());
  assert.equal(new Set(WORLD_METHODS).size, WORLD_METHODS.length);
  for (const [method, route] of Object.entries(routes)) assert.equal(playerRoute(method), route, method);
  for (const method of ["auditGm", "unknown", "managed:authority", "toString", "__proto__", "", null, undefined]) {
    assert.equal(playerRoute(method), "deny", String(method));
  }
});

test("contract managed methods cover every Foundry managed bridge method", () => {
  assert.deepEqual([...MANAGED_METHODS].sort(), Object.keys(managedBridge).map(action => `managed:${action}`).sort());
  for (const method of MANAGED_METHODS) assert.equal(playerRoute(method), "deny", method);
});

test("Foundry dispatch accepts exactly the contract world methods", async () => {
  const globals = globalThis;
  const saved = { Hooks: globals.Hooks, foundry: globals.foundry };
  const hooks = {};
  globals.Hooks = { once(event, callback) { hooks[event] = callback; } };
  globals.foundry = { applications: { api: { ApplicationV2: class {} } } };
  try {
    await import("../module/foundry-mcp.mjs");
    hooks.ready();
    assert.deepEqual(Object.keys(globals.FoundryMcpManaged).map(action => `managed:${action}`).sort(), [...MANAGED_METHODS].sort());
    for (const method of WORLD_METHODS) {
      const response = await globals.FoundryMcp.call(method, {});
      assert.ok(response.error, `${method} must reach its handler and fail without Foundry`);
      assert.notEqual(response.error.message, "Unknown world operation.", method);
    }
    assert.deepEqual(await globals.FoundryMcp.call("unknownWorldMethod", {}), {
      error: { code: "INVALID_ARGUMENT", message: "Unknown world operation." }
    });
  } finally {
    Object.assign(globals, saved);
  }
});
