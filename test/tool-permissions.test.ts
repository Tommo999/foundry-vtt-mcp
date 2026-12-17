import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Engine } from "../service/engine.ts";
import type { World } from "../service/foundry.ts";
import { Store, type Identity, type Plan, type Result } from "../service/storage.ts";
import { buildTools } from "../service/tools.ts";
import { loadToolPolicy, parseToolPolicy, ToolPolicyConfigError, type ToolPolicy } from "../service/tool-policy.ts";

const identity: Identity = { worldId: "world", userId: "user" };
const allTools = [
  "world_status", "search_records", "read_record", "search_campaign",
  "view_asset", "browse_assets", "search_assets", "start_asset_upload", "preview_asset_move", "move_asset",
  "preview_delete", "preview_undo", "request_status", "run_macro",
  "create_record", "patch_record", "delete_record", "reorder_journal_pages", "assign_spell", "prepare_spell", "write_batch",
  "undo_change_set"
];
const assetTools = ["view_asset", "browse_assets", "search_assets", "start_asset_upload", "preview_asset_move", "move_asset"];
const readOnlyTools = ["world_status", "search_records", "read_record", "search_campaign", "view_asset", "browse_assets", "search_assets", "preview_asset_move", "preview_delete", "preview_undo", "request_status"];
const commonTools = allTools.filter(name => name !== "run_macro" && !assetTools.includes(name));
const managedTools = allTools.filter(name => name !== "run_macro");

type ToolProfile = NonNullable<Parameters<typeof buildTools>[4]>;

class FixtureWorld implements World {
  methods: string[] = [];
  #result?: Result;

  auditGm() { return { worldId: "world", userId: "audit" }; }
  worlds() { return ["world"]; }
  identities() { return []; }

  async call<T>(caller: Identity, method: string, args: any = {}): Promise<T> {
    this.methods.push(method);
    let output: unknown;
    switch (method) {
      case "status":
        output = {
          worldId: caller.worldId, userId: caller.userId, systemId: "pf2e", worldName: "Test World",
          userName: "Test User", gm: true, fullGm: true, coreVersion: "14.371", systemVersion: "8.7.2"
        };
        break;
      case "provision": output = true; break;
      case "plan": {
        const target = {
          uuid: "JournalEntry.created1", id: "created1", name: "New journal", parentUuid: null,
          documentName: "JournalEntry", worldId: caller.worldId, revision: "0123456789abcdef"
        };
        const action = args.operation === "delete" ? "delete" : args.operation === "patch" ? "update" : "create";
        this.#result = { action, target, changes: [], affected: [] };
        output = { checks: [], steps: [{ ...this.#result, uuid: target.uuid, data: {} }] } satisfies Plan;
        break;
      }
      case "commit": output = [this.#result]; break;
      case "auditPublish": output = args.rows.map((row: { id: string }) => row.id); break;
      case "viewAsset": output = { data: "aGVsbG8=", path: "a.png", mimeType: "image/png", size: 5 }; break;
      default: throw new Error(`Unexpected world method ${method}`);
    }
    return output as T;
  }
}

function rulePolicy(entries: unknown[]): ToolPolicy {
  return parseToolPolicy(JSON.stringify({ identities: entries }));
}

function spyProfile(access: { assets: boolean; player?: boolean }) {
  const authorized: unknown[] = [];
  const profile: ToolProfile = { ...access, authorize: async args => { authorized.push(args); } };
  return { profile, authorized };
}

async function openTools(options: { identity?: Identity; profile?: ToolProfile; policy?: ToolPolicy | "environment" } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "foundry-tool-permissions-"));
  const store = new Store(directory);
  const world = new FixtureWorld();
  const policy = options.policy === "environment" ? undefined : options.policy ?? loadToolPolicy({});
  const server = buildTools(new Engine(store, world), options.identity ?? identity, undefined, "https://mcp.example", options.profile, policy);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "tool-permissions-test", version: "1.0.0" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return {
    client, world,
    close: async () => {
      await client.close();
      await server.close();
      store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  };
}

const notFound = (name: string) => ({
  content: [{ type: "text", text: `MCP error -32602: Tool ${name} not found` }], isError: true
});

async function assertNoTools(client: Client) {
  await assert.rejects(client.listTools(), { code: -32601 });
  await assert.rejects(client.callTool({ name: "world_status", arguments: {} }), { code: -32601 });
}

test("unset or blank policy configuration leaves every tool available", async () => {
  assert.equal(loadToolPolicy({}).kind, "unrestricted");
  assert.equal(loadToolPolicy({ MCP_TOOL_POLICY: "  " }).kind, "unrestricted");
  const connected = await openTools({ policy: loadToolPolicy({}) });
  try {
    const { tools } = await connected.client.listTools();
    assert.deepEqual(tools.map(tool => tool.name), allTools);
  } finally { await connected.close(); }
});

test("read-only preset restricts only the named world and user", async () => {
  const policy = rulePolicy([{ worldId: "world", userId: "alice", preset: "read-only" }]);
  const alice = await openTools({ identity: { worldId: "world", userId: "alice" }, policy });
  try {
    const { tools } = await alice.client.listTools();
    assert.deepEqual(tools.map(tool => tool.name), readOnlyTools);
    for (const name of ["create_record", "patch_record", "delete_record", "write_batch", "undo_change_set", "run_macro", "start_asset_upload", "move_asset"]) {
      assert.deepEqual(await alice.client.callTool({ name, arguments: {} }), notFound(name), name);
    }
    const status = await alice.client.callTool({ name: "world_status", arguments: {} });
    assert.equal(status.structuredContent?.result.available, true);
    assert.equal(status.structuredContent?.result.userId, "alice");
  } finally { await alice.close(); }

  for (const other of [{ worldId: "world", userId: "bob" }, { worldId: "other", userId: "alice" }]) {
    const connected = await openTools({ identity: other, policy });
    try {
      const { tools } = await connected.client.listTools();
      assert.deepEqual(tools.map(tool => tool.name), allTools, JSON.stringify(other));
    } finally { await connected.close(); }
  }
});

test("explicit allowlists control discovery and reject denied invocations before authorization", async () => {
  const policy = rulePolicy([
    { worldId: "world", userId: "alice", tools: ["world_status", "search_records", "read_record", "write_batch"] },
    { worldId: "world", userId: "bob", tools: [] }
  ]);
  const alice = await openTools({ identity: { worldId: "world", userId: "alice" }, policy });
  try {
    const { tools } = await alice.client.listTools();
    assert.deepEqual(tools.map(tool => tool.name), ["world_status", "search_records", "read_record", "write_batch"]);
    for (const name of ["create_record", "patch_record", "run_macro"]) {
      assert.deepEqual(await alice.client.callTool({ name, arguments: {} }), notFound(name), name);
    }
  } finally { await alice.close(); }

  const { profile, authorized } = spyProfile({ assets: true, player: false });
  const bob = await openTools({ identity: { worldId: "world", userId: "bob" }, profile, policy });
  try {
    await assertNoTools(bob.client);
    assert.deepEqual(authorized, []);
  } finally { await bob.close(); }

  const macroPolicy = rulePolicy([{ worldId: "world", userId: "alice", tools: ["world_status", "run_macro"] }]);
  const macroAllowed = await openTools({ identity: { worldId: "world", userId: "alice" }, policy: macroPolicy });
  try {
    assert.deepEqual((await macroAllowed.client.listTools()).tools.map(tool => tool.name), ["world_status", "run_macro"]);
  } finally { await macroAllowed.close(); }
});

test("search_campaign is available only when search_records and read_record are also permitted", async () => {
  const scenarios = [
    { tools: ["world_status", "search_campaign"], expected: ["world_status"] },
    { tools: ["world_status", "search_campaign", "search_records"], expected: ["world_status", "search_records"] },
    { tools: ["world_status", "search_campaign", "read_record"], expected: ["world_status", "read_record"] },
    { tools: ["world_status", "search_records", "read_record"], expected: ["world_status", "search_records", "read_record"] },
    { tools: ["world_status", "search_campaign", "search_records", "read_record"], expected: ["world_status", "search_records", "read_record", "search_campaign"] }
  ];
  for (const scenario of scenarios) {
    const policy = rulePolicy([{ worldId: "world", userId: "alice", tools: scenario.tools }]);
    const { profile, authorized } = spyProfile({ assets: false, player: false });
    const connected = await openTools({ identity: { worldId: "world", userId: "alice" }, profile, policy });
    try {
      const names = (await connected.client.listTools()).tools.map(tool => tool.name);
      assert.deepEqual(names, scenario.expected, JSON.stringify(scenario.tools));
      if (!scenario.expected.includes("search_campaign")) {
        assert.deepEqual(await connected.client.callTool({ name: "search_campaign", arguments: { query: "dragon" } }), notFound("search_campaign"));
      }
      assert.deepEqual(connected.world.methods, []);
      assert.deepEqual(authorized, []);
    } finally { await connected.close(); }
  }
});

test("write_batch requires permission for every nested operation before writing", async () => {
  const policy = rulePolicy([{ worldId: "world", userId: "alice", tools: ["world_status", "write_batch", "create_record"] }]);
  const { profile, authorized } = spyProfile({ assets: false, player: false });
  const connected = await openTools({ identity: { worldId: "world", userId: "alice" }, profile, policy });
  try {
    const mixed = await connected.client.callTool({
      name: "write_batch",
      arguments: {
        requestId: "batch-mixed-1",
        steps: [
          { operation: "create", input: { family: "journal", data: { name: "New journal" } } },
          { operation: "delete", input: { uuid: "JournalEntry.target", confirmation: "a".repeat(64) } }
        ]
      }
    });
    assert.equal(mixed.isError, true);
    assert.equal(mixed.structuredContent?.error?.code, "FORBIDDEN");
    assert.match(mixed.structuredContent?.error?.message ?? "", /delete_record/);
    assert.deepEqual(connected.world.methods, []);
    assert.deepEqual(authorized, []);

    const allowed = await connected.client.callTool({
      name: "write_batch",
      arguments: {
        requestId: "batch-allowed-1",
        steps: [{ operation: "create", input: { family: "journal", data: { name: "New journal" } } }]
      }
    });
    assert.equal(allowed.isError, undefined);
    assert.equal(allowed.structuredContent?.result.steps[0].state, "confirmed");
    assert.ok(connected.world.methods.includes("plan"));
    assert.ok(connected.world.methods.includes("commit"));
    assert.equal(authorized.length, 1);
  } finally { await connected.close(); }

  const noBatchPolicy = rulePolicy([{ worldId: "world", userId: "alice", tools: ["world_status", "create_record"] }]);
  const noBatch = await openTools({ identity: { worldId: "world", userId: "alice" }, profile, policy: noBatchPolicy });
  try {
    assert.deepEqual(await noBatch.client.callTool({
      name: "write_batch",
      arguments: { requestId: "batch-denied-1", steps: [{ operation: "create", input: { family: "journal", data: {} } }] }
    }), notFound("write_batch"));
    assert.deepEqual(noBatch.world.methods, []);
  } finally { await noBatch.close(); }
});

test("write_batch rejects macro execution even when all mutation tools are allowed", async () => {
  const policy = rulePolicy([{ worldId: "world", userId: "alice", tools: allTools.filter(name => name !== "run_macro") }]);
  const connected = await openTools({ identity: { worldId: "world", userId: "alice" }, policy });
  try {
    assert.ok(!(await connected.client.listTools()).tools.some(tool => tool.name === "run_macro"));
    assert.deepEqual(await connected.client.callTool({ name: "run_macro", arguments: {} }), notFound("run_macro"));
    const smuggled = await connected.client.callTool({
      name: "write_batch",
      arguments: {
        requestId: "batch-macro-1",
        steps: [{ operation: "run_macro", input: { macroUuid: "Macro.FoundryMacro0001" } }]
      }
    });
    assert.equal(smuggled.isError, true);
    assert.deepEqual(connected.world.methods, []);
    assert.deepEqual(await connected.client.callTool({
      name: "write_batch",
      arguments: { requestId: "batch-unknown-1", steps: [{ operation: "toString", input: {} }] }
    }).then(result => result.isError), true);
    assert.deepEqual(connected.world.methods, []);
  } finally { await connected.close(); }
});

test("managed profiles keep their restrictions when policy allows more tools", async () => {
  const allPolicy = rulePolicy([{ worldId: "world", userId: "grant", tools: allTools }]);
  const scenarios = [
    { label: "GM with assets", access: { assets: true, player: false }, expected: managedTools },
    { label: "GM without assets", access: { assets: false, player: false }, expected: commonTools },
    { label: "player with assets flag", access: { assets: true, player: true }, expected: commonTools }
  ];
  for (const scenario of scenarios) {
    const { profile, authorized } = spyProfile(scenario.access);
    const connected = await openTools({ identity: { worldId: "world", userId: "grant" }, profile, policy: allPolicy });
    try {
      assert.deepEqual((await connected.client.listTools()).tools.map(tool => tool.name), scenario.expected, scenario.label);
      for (const name of ["run_macro", "view_asset", "move_asset"].filter(name => !scenario.expected.includes(name))) {
        assert.deepEqual(await connected.client.callTool({ name, arguments: {} }), notFound(name), `${scenario.label} ${name}`);
      }
      assert.deepEqual(authorized, [], scenario.label);
    } finally { await connected.close(); }
  }

  const readOnly = rulePolicy([{ worldId: "world", userId: "player-grant", preset: "read-only" }]);
  const { profile } = spyProfile({ assets: false, player: true });
  const player = await openTools({ identity: { worldId: "world", userId: "player-grant" }, profile, policy: readOnly });
  try {
    assert.deepEqual((await player.client.listTools()).tools.map(tool => tool.name), ["world_status", "search_records", "read_record", "search_campaign", "preview_delete", "preview_undo", "request_status"]);
  } finally { await player.close(); }
});

test("policy rules match the exact world and grant identity without crossing grants", async () => {
  const policy = rulePolicy([{ worldId: "world", userId: "grant-alpha", preset: "read-only" }]);
  const { profile } = spyProfile({ assets: true, player: false });
  const alpha = await openTools({ identity: { worldId: "world", userId: "grant-alpha" }, profile, policy });
  try {
    assert.deepEqual((await alpha.client.listTools()).tools.map(tool => tool.name), readOnlyTools);
  } finally { await alpha.close(); }
  for (const other of [{ worldId: "world", userId: "grant-beta" }, { worldId: "other", userId: "grant-alpha" }]) {
    const connected = await openTools({ identity: other, profile, policy });
    try {
      assert.deepEqual((await connected.client.listTools()).tools.map(tool => tool.name), managedTools, JSON.stringify(other));
    } finally { await connected.close(); }
  }
});

test("invalid policy configuration fails closed and disables every tool", async () => {
  const invalid = [
    "{",
    JSON.stringify({}),
    JSON.stringify({ identities: [], extra: true }),
    JSON.stringify({ identities: [{ worldId: "world", userId: "user", preset: "full" }] }),
    JSON.stringify({ identities: [{ worldId: "world", userId: "user", preset: "read-only", tools: ["world_status"] }] }),
    JSON.stringify({ identities: [{ worldId: "world", userId: "user", tools: ["world_status", "unknown_tool"] }] }),
    JSON.stringify({ identities: [{ worldId: "world", userId: "user", tools: ["world_status", "world_status"] }] }),
    JSON.stringify({ identities: [{ worldId: " world", userId: "user", preset: "read-only" }] }),
    JSON.stringify({ identities: [
      { worldId: "world", userId: "user", preset: "read-only" },
      { worldId: "world", userId: "user", tools: ["world_status"] }
    ] })
  ];
  for (const raw of invalid) {
    assert.throws(() => parseToolPolicy(raw), ToolPolicyConfigError, raw);
  }
  const messages: string[] = [];
  const denied = loadToolPolicy({ MCP_TOOL_POLICY: invalid[5] }, message => { messages.push(message); });
  assert.equal(denied.kind, "deny-all");
  assert.equal(messages.length, 1);
  assert.match(messages[0], /MCP_TOOL_POLICY is invalid/);

  const { profile, authorized } = spyProfile({ assets: true, player: false });
  const connected = await openTools({ profile, policy: denied });
  try {
    await assertNoTools(connected.client);
    assert.deepEqual(authorized, []);
  } finally { await connected.close(); }
});

test("buildTools loads the environment configuration by default for local and managed sessions", async () => {
  const original = process.env.MCP_TOOL_POLICY;
  const originalError = console.error;
  const reports: unknown[][] = [];
  try {
    process.env.MCP_TOOL_POLICY = JSON.stringify({
      identities: [{ worldId: "world", userId: "user", preset: "read-only" }]
    });
    const local = await openTools({ identity, policy: "environment" });
    try {
      assert.deepEqual((await local.client.listTools()).tools.map(tool => tool.name), readOnlyTools);
    } finally { await local.close(); }

    console.error = (...args: unknown[]) => { reports.push(args); };
    process.env.MCP_TOOL_POLICY = "{";
    const { profile, authorized } = spyProfile({ assets: true, player: false });
    const managed = await openTools({ identity, profile, policy: "environment" });
    try {
      await assertNoTools(managed.client);
      assert.deepEqual(authorized, []);
    } finally { await managed.close(); }
    assert.ok(reports.some(args => String(args[0]).includes("MCP_TOOL_POLICY is invalid")));
  } finally {
    console.error = originalError;
    if (original === undefined) delete process.env.MCP_TOOL_POLICY;
    else process.env.MCP_TOOL_POLICY = original;
  }
});
