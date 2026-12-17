import { test } from "node:test";
import { strict as assert } from "node:assert";
import { registerManagedAccess } from "../module/managed-access.mjs";

test("GM can revoke another player's grant; player cannot see it", async () => {
  class Node {
    children = [];
    style = {};
    textContent = "";
    append(...children) { this.children.push(...children); }
    replaceChildren(...children) { this.children = children; }
    setAttribute() {}
    addEventListener(_name, callback) { this.click = callback; }
    querySelectorAll() { return []; }
  }
  let Access;
  const actions = [];
  const grant = { id: "grant", access: "player", state: "active", playerId: "alice", worldId: "world", expiresAt: Date.now(), clientLabel: "client" };
  const executor = { id: "executor", role: 4, active: true, query: async (_name, request) => {
    actions.push(request.action);
    return request.action === "list" ? { grants: [grant] } : {};
  } };
  globalThis.document = { createElement: () => new Node() };
  globalThis.CONST = { USER_ROLES: { GAMEMASTER: 4 } };
  globalThis.CONFIG = { queries: {} };
  globalThis.Hooks = { once() {} };
  globalThis.foundry = { applications: { api: { ApplicationV2: class {} } } };
  globalThis.game = {
    user: { id: "gm", role: 4, name: "GM" },
    users: new Map([["executor", executor]]),
    settings: { register() {}, get: () => "executor", registerMenu: (_m, _n, options) => { Access = options.type; } }
  };
  registerManagedAccess();
  const root = await new Access()._renderHTML();
  await new Promise(setImmediate);
  root.children[4].children[0].children.at(-1).click();
  await new Promise(setImmediate);
  assert.deepEqual(actions, ["list", "revoke", "list"]);
  game.user = { id: "bob", role: 1, name: "Bob" };
  const playerRoot = await new Access()._renderHTML();
  await new Promise(setImmediate);
  assert.equal(playerRoot.children[4].children.length, 0);
});
