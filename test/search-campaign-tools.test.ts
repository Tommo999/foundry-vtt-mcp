import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Engine } from "../service/engine.ts";
import { WorldError, type World } from "../service/foundry.ts";
import { Store, type Identity } from "../service/storage.ts";
import { loadToolPolicy, parseToolPolicy, type ToolPolicy } from "../service/tool-policy.ts";
import { buildTools } from "../service/tools.ts";

type ToolProfile = NonNullable<Parameters<typeof buildTools>[4]>;
type Page = { id: string; journalId?: string; name: string; text: string };
type Call = { identity: Identity; method: string; args: Record<string, unknown> };

const DEFAULT_IDENTITY: Identity = { worldId: "world", userId: "grant-alpha" };

class CampaignWorld implements World {
  calls: Call[] = [];
  #pages: Map<string, Page & { uuid: string; journalId: string }>;

  constructor(pages: Page[]) {
    this.#pages = new Map(pages.map(page => {
      const journalId = page.journalId ?? "j1";
      const uuid = `JournalEntry.${journalId}.JournalEntryPage.${page.id}`;
      return [uuid, { ...page, uuid, journalId }];
    }));
  }

  auditGm() { return DEFAULT_IDENTITY; }
  worlds() { return [DEFAULT_IDENTITY.worldId]; }
  identities() { return []; }

  async call<T>(caller: Identity, method: string, args: any = {}): Promise<T> {
    this.calls.push({ identity: caller, method, args });
    let output: unknown;
    if (method === "search") {
      if (args.family !== "journal_page") throw new Error(`Unexpected family ${args.family}`);
      const offset = typeof args.offset === "number" ? args.offset : 0;
      const limit = Math.min(typeof args.limit === "number" ? args.limit : 100, 100);
      const all = [...this.#pages.values()];
      const records = all.slice(offset, offset + limit).map(page => ({
        worldId: caller.worldId, uuid: page.uuid, id: page.id, name: page.name, parentUuid: `JournalEntry.${page.journalId}`,
        documentName: "JournalEntryPage", type: "text"
      }));
      output = { worldId: caller.worldId, records, nextOffset: offset + records.length < all.length ? offset + records.length : null };
    } else if (method === "read") {
      const page = this.#pages.get(args.uuid);
      if (!page) throw new WorldError("NOT_FOUND", "The record is unavailable to this Foundry user.");
      output = {
        worldId: caller.worldId, uuid: page.uuid, id: page.id, name: page.name, parentUuid: `JournalEntry.${page.journalId}`,
        documentName: "JournalEntryPage", type: "text", data: { text: { content: page.text, format: "html" } }, children: []
      };
    } else {
      throw new Error(`Unexpected world method ${method}`);
    }
    return output as T;
  }
}

const cleanups: (() => void)[] = [];

function fixture(pages: Page[] = [
  { id: "p1", name: "Ancient Red Dragon", text: `<p>The <strong>red dragon</strong> guards &amp; treasure. See JournalEntry.j1.JournalEntryPage.p2.</p>` },
  { id: "p2", name: "Caves", text: "<p>Water drips in the cave beneath the mountain.</p>" }
]) {
  const directory = mkdtempSync(join(tmpdir(), "foundry-search-campaign-"));
  const store = new Store(directory);
  const world = new CampaignWorld(pages);
  let cleaned = false;
  cleanups.push(() => {
    if (cleaned) return;
    cleaned = true;
    try { store.close(); } finally { rmSync(directory, { recursive: true, force: true }); }
  });
  return { store, world };
}

function spyProfile(access: { assets: boolean; player?: boolean }, reject?: () => WorldError | undefined) {
  const authorized: unknown[] = [];
  const profile: ToolProfile = {
    ...access,
    async authorize(args) {
      authorized.push(args);
      const error = reject?.();
      if (error) throw error;
    }
  };
  return { profile, authorized };
}

function rulePolicy(tools: string[]): ToolPolicy {
  return parseToolPolicy(JSON.stringify({ identities: [{ worldId: "world", userId: "grant-alpha", tools }] }));
}

async function openTools(state: ReturnType<typeof fixture>, options: {
  identity?: Identity; profile?: ToolProfile; policy?: ToolPolicy;
} = {}) {
  const server = buildTools(new Engine(state.store, state.world), options.identity ?? DEFAULT_IDENTITY, undefined,
    "https://mcp.example", options.profile, options.policy ?? loadToolPolicy({}));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "search-campaign-tools-test", version: "1.0.0" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return {
    client,
    close: async () => { await client.close(); await server.close(); }
  };
}

test.afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

test("MCP exposes typed read-only search_campaign and binds authorization and identity", async () => {
  const state = fixture();
  const { profile, authorized } = spyProfile({ assets: false, player: false });
  const session = await openTools(state, { profile, policy: rulePolicy(["search_records", "read_record", "search_campaign"]) });
  try {
    const { tools } = await session.client.listTools();
    const tool = tools.find(item => item.name === "search_campaign");
    assert.ok(tool);
    assert.equal(tool.annotations?.readOnlyHint, true);
    assert.deepEqual(tool.inputSchema.required, ["query"]);
    assert.ok(tool.outputSchema);
    const outputSchema = JSON.stringify(tool.outputSchema);
    for (const field of ["worldId", "query", "results", "totalMatches", "nextOffset", "coverage", "journalUuid", "pageUuid", "snippet", "relationships", "uuid-link", "complete", "indexedPages", "read-limit"]) {
      assert.match(outputSchema, new RegExp(field), field);
    }

    const response = await session.client.callTool({ name: "search_campaign", arguments: { query: "dragon" } });
    assert.equal(response.isError, undefined);
    const result = response.structuredContent?.result as any;
    assert.equal(result.worldId, "world");
    assert.equal(result.query, "dragon");
    assert.equal(result.totalMatches, 1);
    assert.equal(result.nextOffset, null);
    assert.equal(result.results.length, 1);
    assert.deepEqual({
      journalUuid: result.results[0].journalUuid, pageUuid: result.results[0].pageUuid,
      name: result.results[0].name, type: result.results[0].type, truncated: result.results[0].truncated
    }, {
      journalUuid: "JournalEntry.j1", pageUuid: "JournalEntry.j1.JournalEntryPage.p1",
      name: "Ancient Red Dragon", type: "text", truncated: false
    });
    assert.match(result.results[0].snippet, /red dragon guards & treasure/);
    assert.ok(!result.results[0].snippet.includes("<"));
    assert.deepEqual(result.results[0].relationships, [{
      kind: "uuid-link", journalUuid: "JournalEntry.j1", pageUuid: "JournalEntry.j1.JournalEntryPage.p2", name: "Caves"
    }]);
    assert.equal(result.coverage.complete, true);
    assert.deepEqual(result.coverage.reasons, []);
    assert.equal(result.coverage.indexedPages, 2);
    assert.equal(result.coverage.visiblePagesSeen, 2);
    assert.equal(result.coverage.searchCalls, 1);
    assert.equal(result.coverage.readCalls, 2);

    assert.deepEqual(authorized, [{ query: "dragon" }]);
    assert.deepEqual(state.world.calls.map(call => call.method), ["search", "read", "read"]);
    assert.ok(state.world.calls.every(call => call.identity === DEFAULT_IDENTITY));
    assert.deepEqual(state.world.calls[0].args, { family: "journal_page", offset: 0, limit: 100 });
    assert.deepEqual(state.world.calls.slice(1).map(call => call.args.uuid), [
      "JournalEntry.j1.JournalEntryPage.p1", "JournalEntry.j1.JournalEntryPage.p2"
    ]);
  } finally {
    await session.close();
  }
});

test("search_campaign rejects empty, blank, punctuation-only and oversized queries before authorization", async () => {
  const state = fixture();
  const { profile, authorized } = spyProfile({ assets: false, player: false });
  const session = await openTools(state, { profile });
  try {
    for (const query of ["", "   ", "\t\n", "!!! ??? ---", "*", "-", "^", "()", "\"", "x".repeat(201), null, 42]) {
      const response = await session.client.callTool({ name: "search_campaign", arguments: { query } as any });
      assert.equal(response.isError, true, JSON.stringify(query));
    }
    const missing = await session.client.callTool({ name: "search_campaign", arguments: {} as any });
    assert.equal(missing.isError, true);
    assert.deepEqual(state.world.calls, []);
    assert.deepEqual(authorized, []);
  } finally {
    await session.close();
  }
});

test("search_campaign stops before touching the world when the connection authorization fails", async () => {
  const state = fixture();
  const { profile, authorized } = spyProfile({ assets: false, player: false },
    () => new WorldError("FORBIDDEN", "The managed connection is no longer authorized."));
  const session = await openTools(state, { profile });
  try {
    const response = await session.client.callTool({ name: "search_campaign", arguments: { query: "dragon", limit: 5 } });
    assert.equal(response.isError, true);
    assert.equal(response.structuredContent?.error?.code, "FORBIDDEN");
    assert.deepEqual(authorized, [{ query: "dragon", limit: 5 }]);
    assert.deepEqual(state.world.calls, []);
  } finally {
    await session.close();
  }
});

test("delegated player sessions use a lower read budget and return partial coverage", async () => {
  const pages = Array.from({ length: 30 }, (_, index) => ({
    id: `p${index + 1}`, name: `Chronicle ${index + 1}`, text: `<p>chronicle entry ${index + 1}</p>`
  }));
  const state = fixture(pages);

  const local = await openTools(state);
  try {
    const response = await local.client.callTool({ name: "search_campaign", arguments: { query: "chronicle", limit: 10 } });
    assert.equal(response.isError, undefined);
    const result = response.structuredContent?.result as any;
    assert.equal(result.results.length, 10);
    assert.equal(result.totalMatches, 30);
    assert.equal(result.nextOffset, 10);
    assert.equal(result.coverage.complete, true);
    assert.equal(result.coverage.indexedPages, 30);
    assert.equal(result.coverage.searchCalls, 1);
    assert.equal(result.coverage.readCalls, 30);
    assert.equal(state.world.calls.length, 31);
    assert.deepEqual(state.world.calls[0].args, { family: "journal_page", offset: 0, limit: 100 });
  } finally {
    await local.close();
  }

  state.world.calls = [];
  const { profile, authorized } = spyProfile({ assets: false, player: true });
  const playerIdentity: Identity = { worldId: "world", userId: "grant-player" };
  const player = await openTools(state, {
    identity: playerIdentity, profile,
    policy: parseToolPolicy(JSON.stringify({ identities: [{ worldId: "world", userId: "grant-player", preset: "read-only" }] }))
  });
  try {
    const response = await player.client.callTool({ name: "search_campaign", arguments: { query: "chronicle", limit: 10 } });
    assert.equal(response.isError, undefined);
    const result = response.structuredContent?.result as any;
    assert.equal(result.results.length, 10);
    assert.equal(result.totalMatches, 25);
    assert.equal(result.nextOffset, 10);
    assert.equal(result.coverage.complete, false);
    assert.deepEqual(result.coverage.reasons, ["read-limit"]);
    assert.equal(result.coverage.indexedPages, 25);
    assert.equal(result.coverage.visiblePagesSeen, 25);
    assert.equal(result.coverage.searchCalls, 1);
    assert.equal(result.coverage.readCalls, 25);
    assert.equal(state.world.calls.length, 26);
    assert.equal(state.world.calls.filter(call => call.method === "read").length, 25);
    assert.deepEqual(state.world.calls[0].args, { family: "journal_page", offset: 0, limit: 25 });
    assert.ok(state.world.calls.every(call => call.identity === playerIdentity));
    assert.deepEqual(authorized, [{ query: "chronicle", limit: 10 }]);
  } finally {
    await player.close();
  }
});
