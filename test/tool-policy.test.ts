import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Engine } from "../service/engine.ts";
import type { World } from "../service/foundry.ts";
import { Store } from "../service/storage.ts";
import { buildTools, profileToolAllowed } from "../service/tools.ts";

const identity = { worldId: "world", userId: "user" };
const localTools = [
  "world_status", "search_records", "read_record", "search_campaign",
  "view_asset", "browse_assets", "search_assets", "start_asset_upload", "preview_asset_move", "move_asset",
  "preview_delete", "preview_undo", "request_status", "run_macro",
  "create_record", "patch_record", "delete_record", "reorder_journal_pages", "assign_spell", "prepare_spell", "write_batch",
  "undo_change_set"
];
const assetTools = ["view_asset", "browse_assets", "search_assets", "start_asset_upload", "preview_asset_move", "move_asset"];
const commonTools = localTools.filter(name => name !== "run_macro" && !assetTools.includes(name));

type ToolProfile = NonNullable<Parameters<typeof buildTools>[4]>;

class FixtureWorld implements World {
  auditGm() { return identity; }
  worlds() { return [identity.worldId]; }
  identities() { return [identity.userId]; }
  async call<T>(_identity: unknown, method: string): Promise<T> {
    if (method === "status") return { worldId: identity.worldId, userId: identity.userId, gm: true, fullGm: true } as T;
    if (method === "viewAsset") return { data: "aGVsbG8=", path: "a.png", mimeType: "image/png", size: 5 } as T;
    throw new Error(`Unexpected world method ${method}`);
  }
}

async function session(profile?: ToolProfile) {
  const directory = mkdtempSync(join(tmpdir(), "foundry-tools-"));
  const store = new Store(directory);
  const server = buildTools(new Engine(store, new FixtureWorld()), identity, undefined, "https://mcp.example", profile);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "tool-policy-test", version: "1.0.0" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
      store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  };
}

async function profile(assets: boolean, player: boolean) {
  const authorized: unknown[] = [];
  const value: ToolProfile = { assets, player, authorize: async args => { authorized.push(args); } };
  return { profile: value, authorized, ...(await session(value)) };
}

test("MCP tool discovery preserves names, order and definitions per profile", async () => {
  const scenarios = [
    { label: "local", factory: () => session(), expected: localTools },
    { label: "managed GM with assets", factory: () => profile(true, false), expected: localTools.filter(name => name !== "run_macro") },
    { label: "managed GM without assets", factory: () => profile(false, false), expected: commonTools },
    { label: "player with assets", factory: () => profile(true, true), expected: commonTools },
    { label: "player without assets", factory: () => profile(false, true), expected: commonTools }
  ];
  let reference: Map<string, unknown> | undefined;
  for (const scenario of scenarios) {
    const connected = await scenario.factory();
    try {
      const { tools } = await connected.client.listTools();
      assert.deepEqual(tools.map(tool => tool.name), scenario.expected, scenario.label);
      if (!reference) reference = new Map(tools.map(tool => [tool.name, tool]));
      else for (const tool of tools) assert.deepEqual(tool, reference.get(tool.name), `${scenario.label} ${tool.name}`);
    } finally {
      await connected.close();
    }
  }
});

test("profile policy matches discovery for every tool name", async () => {
  const access = [
    { label: "local", profile: undefined, expected: new Set(localTools) },
    { label: "managed GM with assets", profile: { assets: true, player: false }, expected: new Set(localTools.filter(name => name !== "run_macro")) },
    { label: "managed GM without assets", profile: { assets: false, player: false }, expected: new Set(commonTools) },
    { label: "player with assets", profile: { assets: true, player: true }, expected: new Set(commonTools) },
    { label: "player without assets", profile: { assets: false, player: true }, expected: new Set(commonTools) }
  ];
  for (const scenario of access) {
    for (const name of localTools) assert.equal(profileToolAllowed(name, scenario.profile), scenario.expected.has(name), `${scenario.label} ${name}`);
    assert.equal(profileToolAllowed("unknown_tool", scenario.profile), !scenario.profile, `${scenario.label} unknown_tool`);
  }
});

test("denied tools fail as not found without invoking authorization", async () => {
  const scenarios = [
    { label: "managed GM with assets", factory: () => profile(true, false), allowed: new Set(localTools.filter(name => name !== "run_macro")) },
    { label: "managed GM without assets", factory: () => profile(false, false), allowed: new Set(commonTools) },
    { label: "player with assets", factory: () => profile(true, true), allowed: new Set(commonTools) },
    { label: "player without assets", factory: () => profile(false, true), allowed: new Set(commonTools) }
  ];
  for (const scenario of scenarios) {
    const connected = await scenario.factory();
    try {
      for (const name of localTools.filter(tool => !scenario.allowed.has(tool))) {
        const denied = await connected.client.callTool({ name, arguments: {} });
        assert.deepEqual(denied, { content: [{ type: "text", text: `MCP error -32602: Tool ${name} not found` }], isError: true }, `${scenario.label} ${name}`);
      }
      assert.deepEqual(connected.authorized, [], scenario.label);
      const status = await connected.client.callTool({ name: "world_status", arguments: {} });
      assert.deepEqual(status.structuredContent, { result: { available: true, worldId: identity.worldId, userId: identity.userId, gm: true, fullGm: true } });
      assert.deepEqual(connected.authorized, [{}], scenario.label);
    } finally {
      await connected.close();
    }
  }
});

test("allowed asset viewing keeps its image response and explicit authorization", async () => {
  const connected = await profile(true, false);
  try {
    const viewed = await connected.client.callTool({ name: "view_asset", arguments: { path: "a.png" } });
    assert.deepEqual(viewed, {
      content: [
        { type: "text", text: "a.png" },
        { type: "image", data: "aGVsbG8=", mimeType: "image/png" }
      ],
      structuredContent: { result: { path: "a.png", mimeType: "image/png", size: 5 } }
    });
    assert.deepEqual(connected.authorized, [{ path: "a.png" }]);
    await connected.client.callTool({ name: "run_macro", arguments: {} });
    assert.deepEqual(connected.authorized, [{ path: "a.png" }]);
  } finally {
    await connected.close();
  }
});

test("local profile exposes every tool and rejects unknown names", async () => {
  const connected = await session();
  try {
    const status = await connected.client.callTool({ name: "world_status", arguments: {} });
    assert.equal(status.isError, undefined);
    assert.deepEqual(await connected.client.callTool({ name: "unknown_tool", arguments: {} }), {
      content: [{ type: "text", text: "MCP error -32602: Tool unknown_tool not found" }], isError: true
    });
  } finally {
    await connected.close();
  }
});
