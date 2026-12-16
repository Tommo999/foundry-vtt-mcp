import { test } from "node:test";
import assert from "node:assert/strict";
import { searchCampaignKnowledge } from "../service/campaign-index.ts";
import { WorldError } from "../service/transport.ts";
import { worldMethods } from "../module/world.mjs";

const GM_IDENTITY = { worldId: "test-world", userId: "gm00000000000001" };
const PLAYER_IDENTITY = { worldId: "test-world", userId: "player0000000001" };
const LEVELS = { NONE: 0, LIMITED: 1, OBSERVER: 2, OWNER: 3 };

function collection(entries = []) {
  const items = [...entries];
  return {
    contents: items,
    values: () => items.values(),
    get: id => items.find(entry => entry.id === id),
    has: id => items.some(entry => entry.id === id),
    find: predicate => items.find(predicate),
    filter: predicate => items.filter(predicate),
    [Symbol.iterator]: () => items.values()
  };
}

function makeDoc({
  id, uuid, documentName, name, type = null, parent = null, source = {},
  flags = {}, rights = {}, hidden = false, visible = true, hierarchy = {}
}) {
  const doc = {
    id, uuid, documentName, name, type, parent, pack: null, hidden, visible, flags, rights,
    getFlag(scope, key) { return this.flags?.[scope]?.[key]; },
    toObject() { return structuredClone({ _id: id, name, type, ...source }); },
    canUserModify() { return true; },
    testUserPermission(user, level) {
      return user?.isGM === true ||
        (this.rights?.[user?.id] ?? this.rights?.default ?? 0) >= LEVELS[level];
    },
    get isOwner() {
      const user = globalThis.game?.user;
      return user?.isGM === true ||
        (this.rights?.[user?.id] ?? this.rights?.default ?? 0) >= LEVELS.OWNER;
    }
  };
  Object.defineProperty(doc, "constructor", {
    configurable: true,
    value: { hierarchy, getCollectionName: name => (name === "JournalEntryPage" ? "pages" : null) }
  });
  return doc;
}

function makeJournal({ id, name, pages = [], rights = {}, hidden = false, visible = true, flags = {} }) {
  const journal = makeDoc({
    id, uuid: `JournalEntry.${id}`, documentName: "JournalEntry", name,
    source: { name }, rights, hidden, visible, flags, hierarchy: { JournalEntryPage: {} }
  });
  const entries = pages.map(page => {
    const type = page.type ?? "text";
    const source = { name: page.name, type };
    if (page.text !== undefined) source.text = { content: page.text, format: page.format ?? "html" };
    return makeDoc({
      id: page.id, uuid: `${journal.uuid}.JournalEntryPage.${page.id}`,
      documentName: "JournalEntryPage", name: page.name, type, parent: journal, source,
      rights: page.rights ?? rights, hidden: page.hidden ?? false, visible: page.visible ?? true,
      flags: page.flags ?? {}, hierarchy: {}
    });
  });
  journal.getEmbeddedCollection = embedded => collection(embedded === "JournalEntryPage" ? entries : []);
  return { journal, pages: entries };
}

function makeTemplate() {
  let html = "";
  const content = {
    querySelectorAll(selector) {
      if (selector !== ".secret:not(.revealed)") return [];
      const nodes = [];
      const pattern = /<([a-zA-Z][a-zA-Z0-9-]*)\b[^>]*\bclass="([^"]*)"[^>]*>[\s\S]*?<\/\1\s*>/g;
      let match;
      while ((match = pattern.exec(html)) !== null) {
        const classes = match[2].split(/\s+/).filter(Boolean);
        if (classes.includes("secret") && !classes.includes("revealed")) {
          const raw = match[0];
          nodes.push({ remove() { html = html.replace(raw, ""); } });
        }
      }
      return nodes;
    }
  };
  return {
    get innerHTML() { return html; },
    set innerHTML(value) { html = String(value); },
    content
  };
}

function installWorld(journals = []) {
  const keys = ["game", "foundry", "CONFIG", "CONST", "document"];
  const saved = Object.fromEntries(keys.map(key => [key, Object.hasOwn(globalThis, key)
    ? { present: true, value: globalThis[key] }
    : { present: false }]));
  const gmUser = { id: GM_IDENTITY.userId, name: "GM", isGM: true, role: 4, hasPermission: () => true };
  const playerUser = { id: PLAYER_IDENTITY.userId, name: "Player", isGM: false, role: 1, hasPermission: () => false };
  const byUuid = new Map();
  for (const journal of journals) {
    byUuid.set(journal.uuid, journal);
    for (const page of journal.getEmbeddedCollection("JournalEntryPage").contents) byUuid.set(page.uuid, page);
  }
  const game = {
    world: { id: "test-world", title: "Test World" },
    version: "14.371",
    system: { id: "dnd5e", version: "1.0.0" },
    user: playerUser,
    users: collection([gmUser, playerUser]),
    journal: collection(journals),
    folders: collection(), actors: collection(), items: collection(),
    macros: collection(), scenes: collection(), packs: collection()
  };
  globalThis.game = game;
  globalThis.CONFIG = {};
  globalThis.CONST = { USER_ROLES: { GAMEMASTER: 4 }, SORT_INTEGER_DENSITY: 100000 };
  globalThis.foundry = { utils: { fromUuid: async uuid => byUuid.get(uuid) ?? null, randomID: () => "randomid" } };
  globalThis.document = {
    createElement(tag) {
      if (tag !== "template") throw new Error("Unexpected element");
      return makeTemplate();
    }
  };
  return {
    game, gmUser, playerUser,
    restore() {
      for (const key of keys) {
        if (saved[key].present) globalThis[key] = saved[key].value;
        else delete globalThis[key];
      }
    }
  };
}

function makeAdapter(fixture) {
  const calls = [];
  const state = { revoked: new Set(), beforeCall: undefined, mapSearch: undefined };
  const world = {
    async call(identity, method, args = {}) {
      calls.push({ identity, method, args });
      if (state.revoked.has(identity.userId)) {
        throw new WorldError("FORBIDDEN", "This credential has been revoked.");
      }
      if (identity.worldId !== fixture.game.world.id) {
        throw new WorldError("WORLD_UNAVAILABLE", "Wrong world.");
      }
      if (state.beforeCall) await state.beforeCall({ identity, method, args });
      const user = identity.userId === GM_IDENTITY.userId ? fixture.gmUser
        : identity.userId === PLAYER_IDENTITY.userId ? fixture.playerUser : null;
      if (!user) throw new WorldError("WORLD_UNAVAILABLE", "Unknown identity.");
      fixture.game.user = user;
      const handler = worldMethods[method];
      if (typeof handler !== "function") throw new WorldError("INVALID_ARGUMENT", "Unsupported method.");
      let result;
      try {
        result = await handler(args);
      } catch (error) {
        if (error instanceof WorldError) throw error;
        if (error && typeof error === "object" && typeof error.code === "string") {
          throw new WorldError(error.code, error instanceof Error ? error.message : "World error.");
        }
        throw error;
      }
      if (method === "search" && state.mapSearch) result = state.mapSearch(args, result);
      return result;
    }
  };
  return { world, calls, state };
}

const rejectCode = (promise, code) => assert.rejects(
  promise,
  error => error instanceof WorldError && error.code === code
);

test("searches visible pages with attribution, plain text snippets, relationships and pagination", async () => {
  const j1 = makeJournal({
    id: "j1",
    name: "Bestiary",
    rights: { [PLAYER_IDENTITY.userId]: LEVELS.OBSERVER },
    pages: [
      { id: "p1", name: "Ancient Red Dragon", text: `<p>The <strong>red dragon</strong> hoards &amp; guards treasure. See <a class="content-link" data-uuid="JournalEntry.j1.JournalEntryPage.p2">Caves</a> and @UUID[JournalEntry.j1.JournalEntryPage.p3]{Hidden Vault}.</p>` },
      { id: "p2", name: "Caves", text: "<p>Water drips in the cave beneath the mountain.</p>" },
      { id: "p3", name: "Hidden Vault", hidden: true, text: "<p>The vault hides the amulet.</p>" }
    ]
  });
  const j2 = makeJournal({
    id: "j2",
    name: "GM Notes",
    hidden: true,
    pages: [{ id: "p4", name: "Secret Plans", text: "<p>The dragon cult meets at midnight.</p>" }]
  });
  const internal = makeJournal({
    id: "audit",
    name: "MCP Change Log",
    flags: { "foundry-mcp": { internal: { kind: "log" } } },
    pages: [{ id: "a1", name: "Internal audit", text: "<p>Internal dragon audit entry.</p>" }]
  });
  const fixture = installWorld([j1.journal, j2.journal, internal.journal]);
  try {
    const adapter = makeAdapter(fixture);
    const response = await searchCampaignKnowledge(adapter.world, PLAYER_IDENTITY, { query: "dragon" });
    assert.equal(response.worldId, "test-world");
    assert.equal(response.query, "dragon");
    assert.equal(response.totalMatches, 1);
    assert.equal(response.nextOffset, null);
    assert.deepEqual(
      response.results.map(hit => [hit.journalUuid, hit.pageUuid, hit.name, hit.type, hit.truncated]),
      [["JournalEntry.j1", "JournalEntry.j1.JournalEntryPage.p1", "Ancient Red Dragon", "text", false]]
    );
    const hit = response.results[0];
    assert.match(hit.snippet, /red dragon hoards & guards treasure/);
    assert.ok(!hit.snippet.includes("<"));
    assert.ok(!hit.snippet.includes("&amp;"));
    assert.deepEqual(hit.relationships, [
      { kind: "uuid-link", journalUuid: "JournalEntry.j1", pageUuid: "JournalEntry.j1.JournalEntryPage.p2", name: "Caves" }
    ]);
    assert.equal(response.coverage.complete, true);
    assert.deepEqual(response.coverage.reasons, []);
    assert.equal(response.coverage.indexedPages, 2);
    assert.equal(response.coverage.visiblePagesSeen, 2);
    assert.equal(response.coverage.skippedPages, 0);
    assert.equal(response.coverage.searchCalls, 1);
    assert.equal(response.coverage.readCalls, 2);
    assert.equal(response.coverage.truncatedPages, 0);
    assert.equal(response.coverage.relationships, 1);
    assert.equal(response.coverage.droppedRelationships, 0);

    assert.deepEqual(adapter.calls.map(call => call.method), ["search", "read", "read"]);
    assert.ok(adapter.calls.every(call => call.identity === PLAYER_IDENTITY));
    assert.deepEqual(adapter.calls[0].args, { family: "journal_page", offset: 0, limit: 100 });
    assert.deepEqual(adapter.calls.slice(1).map(call => call.args.uuid), [
      "JournalEntry.j1.JournalEntryPage.p1", "JournalEntry.j1.JournalEntryPage.p2"
    ]);

    const first = await searchCampaignKnowledge(adapter.world, PLAYER_IDENTITY, { query: "the", limit: 1, offset: 0 });
    const second = await searchCampaignKnowledge(adapter.world, PLAYER_IDENTITY, { query: "the", limit: 1, offset: 1 });
    const past = await searchCampaignKnowledge(adapter.world, PLAYER_IDENTITY, { query: "the", limit: 1, offset: 2 });
    assert.equal(first.totalMatches, 2);
    assert.equal(first.results.length, 1);
    assert.equal(first.nextOffset, 1);
    assert.equal(second.results.length, 1);
    assert.equal(second.nextOffset, null);
    assert.deepEqual(past.results, []);
    assert.equal(past.nextOffset, null);
    assert.deepEqual(new Set([...first.results, ...second.results].map(item => item.pageUuid)), new Set([
      "JournalEntry.j1.JournalEntryPage.p1", "JournalEntry.j1.JournalEntryPage.p2"
    ]));

    const nameOnly = await searchCampaignKnowledge(adapter.world, PLAYER_IDENTITY, { query: "water" });
    assert.equal(nameOnly.totalMatches, 1);
    assert.equal(nameOnly.results[0].pageUuid, "JournalEntry.j1.JournalEntryPage.p2");

    assert.equal((await searchCampaignKnowledge(adapter.world, PLAYER_IDENTITY, { query: "amulet" })).totalMatches, 0);
    assert.equal((await searchCampaignKnowledge(adapter.world, GM_IDENTITY, { query: "internal" })).totalMatches, 0);
    assert.equal((await searchCampaignKnowledge(adapter.world, PLAYER_IDENTITY, { query: "internal" })).totalMatches, 0);

    const gm = await searchCampaignKnowledge(adapter.world, GM_IDENTITY, { query: "dragon" });
    assert.equal(gm.totalMatches, 2);
    assert.deepEqual(new Set(gm.results.map(item => item.pageUuid)), new Set([
      "JournalEntry.j1.JournalEntryPage.p1", "JournalEntry.j2.JournalEntryPage.p4"
    ]));
    assert.deepEqual(gm.results.find(item => item.pageUuid === "JournalEntry.j1.JournalEntryPage.p1").relationships, [
      { kind: "uuid-link", journalUuid: "JournalEntry.j1", pageUuid: "JournalEntry.j1.JournalEntryPage.p2", name: "Caves" },
      { kind: "uuid-link", journalUuid: "JournalEntry.j1", pageUuid: "JournalEntry.j1.JournalEntryPage.p3", name: "Hidden Vault" }
    ]);
    assert.equal(gm.coverage.indexedPages, 4);
    const gmAmulet = await searchCampaignKnowledge(adapter.world, GM_IDENTITY, { query: "amulet" });
    assert.deepEqual(gmAmulet.results.map(item => item.pageUuid), ["JournalEntry.j1.JournalEntryPage.p3"]);
  } finally {
    fixture.restore();
  }
});

test("player reads never index unrevealed secret sections or links inside them", async () => {
  const journal = makeJournal({
    id: "j1",
    name: "Crypt",
    rights: { [PLAYER_IDENTITY.userId]: LEVELS.OBSERVER },
    pages: [
      {
        id: "p1",
        name: "Entrance",
        text: `<p>Public clue points to <a data-uuid="JournalEntry.j1.JournalEntryPage.p2">Caves</a>.</p>` +
          `<section class="secret"><p>Unrevealed dragon secret points to <a data-uuid="JournalEntry.j1.JournalEntryPage.p3">Vault</a>.</p></section>` +
          `<section class="secret revealed"><p>Revealed phoenix omen.</p></section>`
      },
      { id: "p2", name: "Caves", text: "<p>Quiet caves.</p>" },
      { id: "p3", name: "Vault", text: "<p>Locked vault.</p>" }
    ]
  });
  const fixture = installWorld([journal.journal]);
  try {
    const adapter = makeAdapter(fixture);
    assert.equal((await searchCampaignKnowledge(adapter.world, PLAYER_IDENTITY, { query: "dragon" })).totalMatches, 0);
    assert.equal((await searchCampaignKnowledge(adapter.world, PLAYER_IDENTITY, { query: "secret" })).totalMatches, 0);

    const publicClue = await searchCampaignKnowledge(adapter.world, PLAYER_IDENTITY, { query: "public" });
    assert.equal(publicClue.totalMatches, 1);
    const entrance = publicClue.results[0];
    assert.equal(entrance.pageUuid, "JournalEntry.j1.JournalEntryPage.p1");
    assert.match(entrance.snippet, /Public clue points to Caves/);
    assert.ok(!entrance.snippet.includes("dragon"));
    assert.ok(!entrance.snippet.includes("Unrevealed"));
    assert.deepEqual(entrance.relationships, [
      { kind: "uuid-link", journalUuid: "JournalEntry.j1", pageUuid: "JournalEntry.j1.JournalEntryPage.p2", name: "Caves" }
    ]);
    assert.equal(publicClue.coverage.relationships, 1);
    assert.equal(publicClue.coverage.droppedRelationships, 0);

    const revealed = await searchCampaignKnowledge(adapter.world, PLAYER_IDENTITY, { query: "phoenix" });
    assert.equal(revealed.totalMatches, 1);
    assert.match(revealed.results[0].snippet, /Revealed phoenix omen/);
    assert.ok(!revealed.results[0].snippet.includes("secret"));

    const vault = await searchCampaignKnowledge(adapter.world, PLAYER_IDENTITY, { query: "vault" });
    assert.deepEqual(vault.results.map(item => item.pageUuid), ["JournalEntry.j1.JournalEntryPage.p3"]);
  } finally {
    fixture.restore();
  }
});

test("rebuilds on every request so permission changes and revocation take effect without a cache", async () => {
  const journal = makeJournal({
    id: "j1",
    name: "Journal",
    rights: { [PLAYER_IDENTITY.userId]: LEVELS.OBSERVER },
    pages: [
      { id: "p1", name: "Alpha", text: "<p>alpha waxword</p>" },
      { id: "p2", name: "Beta", text: "<p>beta other</p>" }
    ]
  });
  const fixture = installWorld([journal.journal]);
  try {
    const adapter = makeAdapter(fixture);
    const first = await searchCampaignKnowledge(adapter.world, PLAYER_IDENTITY, { query: "waxword" });
    assert.equal(first.totalMatches, 1);
    assert.equal(first.coverage.indexedPages, 2);
    assert.equal(adapter.calls.length, 3);

    journal.pages[0].hidden = true;
    const hidden = await searchCampaignKnowledge(adapter.world, PLAYER_IDENTITY, { query: "waxword" });
    assert.equal(hidden.totalMatches, 0);
    assert.equal(hidden.coverage.indexedPages, 1);
    assert.equal(hidden.coverage.complete, true);
    assert.ok(adapter.calls.length > 3);
    assert.equal(adapter.calls.filter(call => call.method === "search").length, 2);

    journal.pages[0].hidden = false;
    journal.pages[0].rights = { [PLAYER_IDENTITY.userId]: LEVELS.NONE };
    assert.equal((await searchCampaignKnowledge(adapter.world, PLAYER_IDENTITY, { query: "waxword" })).totalMatches, 0);

    journal.pages[0].rights = { [PLAYER_IDENTITY.userId]: LEVELS.LIMITED };
    const limited = await searchCampaignKnowledge(adapter.world, PLAYER_IDENTITY, { query: "waxword" });
    assert.equal(limited.totalMatches, 0);
    assert.equal(limited.coverage.indexedPages, 2);
    const byName = await searchCampaignKnowledge(adapter.world, PLAYER_IDENTITY, { query: "alpha" });
    assert.equal(byName.totalMatches, 1);
    assert.equal(byName.results[0].snippet, "");

    journal.pages[0].rights = { [PLAYER_IDENTITY.userId]: LEVELS.OBSERVER };
    assert.equal((await searchCampaignKnowledge(adapter.world, PLAYER_IDENTITY, { query: "waxword" })).totalMatches, 1);

    adapter.state.revoked.add(PLAYER_IDENTITY.userId);
    await rejectCode(searchCampaignKnowledge(adapter.world, PLAYER_IDENTITY, { query: "waxword" }), "FORBIDDEN");
    adapter.state.revoked.clear();

    adapter.state.beforeCall = ({ method }) => {
      if (method === "search") adapter.state.revoked.add(PLAYER_IDENTITY.userId);
    };
    await rejectCode(searchCampaignKnowledge(adapter.world, PLAYER_IDENTITY, { query: "waxword" }), "FORBIDDEN");
    adapter.state.beforeCall = undefined;
    adapter.state.revoked.clear();
    assert.equal((await searchCampaignKnowledge(adapter.world, PLAYER_IDENTITY, { query: "waxword" })).totalMatches, 1);
  } finally {
    fixture.restore();
  }
});

test("a page hidden between search and read is skipped with partial coverage", async () => {
  const journal = makeJournal({
    id: "j1",
    name: "Journal",
    rights: { [PLAYER_IDENTITY.userId]: LEVELS.OBSERVER },
    pages: [
      { id: "p1", name: "Alpha", text: "<p>alpha first</p>" },
      { id: "p2", name: "Beta", text: "<p>beta second</p>" }
    ]
  });
  const fixture = installWorld([journal.journal]);
  try {
    const adapter = makeAdapter(fixture);
    adapter.state.beforeCall = ({ method, args }) => {
      if (method === "read" && args.uuid === "JournalEntry.j1.JournalEntryPage.p2") {
        journal.pages[1].hidden = true;
      }
    };
    const response = await searchCampaignKnowledge(adapter.world, PLAYER_IDENTITY, { query: "beta" });
    assert.equal(response.totalMatches, 0);
    assert.deepEqual(response.results, []);
    assert.equal(response.coverage.complete, false);
    assert.deepEqual(response.coverage.reasons, ["page-unreadable"]);
    assert.equal(response.coverage.visiblePagesSeen, 2);
    assert.equal(response.coverage.indexedPages, 1);
    assert.equal(response.coverage.skippedPages, 1);
    assert.equal(response.coverage.readCalls, 2);
  } finally {
    fixture.restore();
  }
});

test("special queries are literal safe terms and invalid input is rejected", async () => {
  const journal = makeJournal({
    id: "j1",
    name: "Terms",
    rights: { [PLAYER_IDENTITY.userId]: LEVELS.OBSERVER },
    pages: [
      { id: "p1", name: "Dragon Lore", text: "<p>dragon or goblin and not near fire; café dragons.</p>" },
      { id: "p2", name: "Goblin Cave", text: "<p>goblin only</p>" },
      { id: "p3", name: "Other", text: "<p>nothing special</p>" }
    ]
  });
  const fixture = installWorld([journal.journal]);
  try {
    const adapter = makeAdapter(fixture);
    for (const query of ["", "   ", "!!! ??? ---", "*", "-", "^", "()", '"']) {
      const response = await searchCampaignKnowledge(adapter.world, PLAYER_IDENTITY, { query });
      assert.equal(response.totalMatches, 0, JSON.stringify(query));
      assert.deepEqual(response.results, [], JSON.stringify(query));
      assert.equal(response.nextOffset, null);
    }

    const operatorWords = await searchCampaignKnowledge(adapter.world, PLAYER_IDENTITY, { query: "dragon OR goblin" });
    assert.deepEqual(operatorWords.results.map(hit => hit.pageUuid), ["JournalEntry.j1.JournalEntryPage.p1"]);
    assert.equal(operatorWords.totalMatches, 1);

    for (const query of ["AND", "OR", "NOT", "NEAR", "NEAR(", '"dragon"', "(dragon)", "dragon*", "col:title", "name:dragon", "100%; DROP TABLE pages; --", "dragon's"]) {
      const response = await searchCampaignKnowledge(adapter.world, PLAYER_IDENTITY, { query });
      assert.ok(Array.isArray(response.results), query);
    }
    assert.equal((await searchCampaignKnowledge(adapter.world, PLAYER_IDENTITY, { query: "dragon" })).results[0].pageUuid,
      "JournalEntry.j1.JournalEntryPage.p1");
    assert.equal((await searchCampaignKnowledge(adapter.world, PLAYER_IDENTITY, { query: "name:dragon" })).totalMatches, 0);
    assert.equal((await searchCampaignKnowledge(adapter.world, PLAYER_IDENTITY, { query: "cafe" })).totalMatches, 1);
    assert.equal((await searchCampaignKnowledge(adapter.world, PLAYER_IDENTITY, { query: "café" })).totalMatches, 1);
    assert.equal((await searchCampaignKnowledge(adapter.world, PLAYER_IDENTITY, { query: "dragons" })).totalMatches, 1);

    await rejectCode(searchCampaignKnowledge(adapter.world, PLAYER_IDENTITY, { query: "x".repeat(201) }), "INVALID_ARGUMENT");
    await rejectCode(searchCampaignKnowledge(adapter.world, PLAYER_IDENTITY, { query: null as any }), "INVALID_ARGUMENT");
    await rejectCode(searchCampaignKnowledge(adapter.world, PLAYER_IDENTITY, { query: "dragon", offset: -1 }), "INVALID_ARGUMENT");
    await rejectCode(searchCampaignKnowledge(adapter.world, PLAYER_IDENTITY, { query: "dragon", offset: 1.5 }), "INVALID_ARGUMENT");
    await rejectCode(searchCampaignKnowledge(adapter.world, PLAYER_IDENTITY, { query: "dragon", limit: 0 }), "INVALID_ARGUMENT");
    await rejectCode(searchCampaignKnowledge(adapter.world, PLAYER_IDENTITY, { query: "dragon", limit: 101 }), "INVALID_ARGUMENT");
    await rejectCode(searchCampaignKnowledge(adapter.world, PLAYER_IDENTITY, { query: "dragon" }, { searchPageSize: 0 }), "INVALID_ARGUMENT");
    await rejectCode(searchCampaignKnowledge(adapter.world, PLAYER_IDENTITY, { query: "dragon" }, { searchPageSize: 101 }), "INVALID_ARGUMENT");
    await rejectCode(searchCampaignKnowledge(adapter.world, PLAYER_IDENTITY, { query: "dragon" }, { defaultResultLimit: 200 }), "INVALID_ARGUMENT");
    assert.ok((await searchCampaignKnowledge(adapter.world, PLAYER_IDENTITY, { query: "a".repeat(200) })).coverage.complete);
  } finally {
    fixture.restore();
  }
});

test("content and snippet limits truncate plainly and report partial coverage", async () => {
  const longText = `<p>alpha ${"filler ".repeat(60)}omega</p>`;
  const journal = makeJournal({
    id: "j1",
    name: "Long",
    rights: { [PLAYER_IDENTITY.userId]: LEVELS.OBSERVER },
    pages: [{ id: "p1", name: "Alpha Page", text: longText }]
  });
  const fixture = installWorld([journal.journal]);
  try {
    const adapter = makeAdapter(fixture);
    const truncated = await searchCampaignKnowledge(adapter.world, PLAYER_IDENTITY, { query: "omega" }, {
      maxContentCharsPerPage: 60, maxSnippetChars: 24
    });
    assert.equal(truncated.totalMatches, 0);

    const alpha = await searchCampaignKnowledge(adapter.world, PLAYER_IDENTITY, { query: "alpha" }, {
      maxContentCharsPerPage: 60, maxSnippetChars: 24
    });
    assert.equal(alpha.totalMatches, 1);
    const hit = alpha.results[0];
    assert.equal(hit.truncated, true);
    assert.ok(hit.snippet.length <= 24);
    assert.match(hit.snippet, /^alpha/);
    assert.ok(!hit.snippet.includes("<"));
    assert.equal(alpha.coverage.complete, false);
    assert.ok(alpha.coverage.reasons.includes("content-truncated"));
    assert.equal(alpha.coverage.truncatedPages, 1);

    const rawCut = await searchCampaignKnowledge(adapter.world, PLAYER_IDENTITY, { query: "omega" }, {
      maxRawContentCharsPerPage: 25
    });
    assert.equal(rawCut.totalMatches, 0);
    const rawAlpha = await searchCampaignKnowledge(adapter.world, PLAYER_IDENTITY, { query: "alpha" }, {
      maxRawContentCharsPerPage: 25, maxSnippetChars: 10
    });
    assert.equal(rawAlpha.totalMatches, 1);
    assert.equal(rawAlpha.results[0].truncated, true);
    assert.ok(rawAlpha.results[0].snippet.length <= 10);
    assert.ok(rawAlpha.coverage.reasons.includes("content-truncated"));
  } finally {
    fixture.restore();
  }
});

test("script, style, comment and template text is never indexed", async () => {
  const journal = makeJournal({
    id: "j1",
    name: "Markup",
    rights: { [PLAYER_IDENTITY.userId]: LEVELS.OBSERVER },
    pages: [{
      id: "p1",
      name: "Visible Page",
      text: `<p>Visible beta</p><script>const hidden = "scriptsecret";</script>` +
        `<style>.csssecret{}</style><!-- commentsecret --><template>templatesecret</template>`
    }]
  });
  const fixture = installWorld([journal.journal]);
  try {
    const adapter = makeAdapter(fixture);
    for (const query of ["scriptsecret", "csssecret", "commentsecret", "templatesecret"]) {
      assert.equal((await searchCampaignKnowledge(adapter.world, PLAYER_IDENTITY, { query })).totalMatches, 0, query);
    }
    const visible = await searchCampaignKnowledge(adapter.world, PLAYER_IDENTITY, { query: "visible" });
    assert.equal(visible.totalMatches, 1);
    assert.match(visible.results[0].snippet, /Visible beta/);
    assert.ok(!visible.results[0].snippet.includes("secret"));
  } finally {
    fixture.restore();
  }
});

test("search, read and total content budgets stop cleanly with partial coverage", async () => {
  const journal = makeJournal({
    id: "j1",
    name: "Chronicle",
    rights: { [PLAYER_IDENTITY.userId]: LEVELS.OBSERVER },
    pages: [
      { id: "p1", name: "Alpha", text: "<p>chronicle alpha</p>" },
      { id: "p2", name: "Beta", text: "<p>chronicle beta</p>" },
      { id: "p3", name: "Gamma", text: "<p>chronicle gamma</p>" }
    ]
  });
  const fixture = installWorld([journal.journal]);
  try {
    const adapter = makeAdapter(fixture);
    const searchLimited = await searchCampaignKnowledge(adapter.world, PLAYER_IDENTITY, { query: "chronicle" }, {
      searchPageSize: 1, maxSearchCalls: 1
    });
    assert.equal(searchLimited.totalMatches, 1);
    assert.equal(searchLimited.coverage.indexedPages, 1);
    assert.equal(searchLimited.coverage.searchCalls, 1);
    assert.equal(searchLimited.coverage.readCalls, 1);
    assert.equal(searchLimited.coverage.complete, false);
    assert.deepEqual(searchLimited.coverage.reasons, ["search-call-limit"]);
    assert.equal(adapter.calls.length, 2);

    const readAdapter = makeAdapter(fixture);
    const readLimited = await searchCampaignKnowledge(readAdapter.world, PLAYER_IDENTITY, { query: "chronicle" }, {
      maxPageReads: 1
    });
    assert.equal(readLimited.totalMatches, 1);
    assert.equal(readLimited.coverage.indexedPages, 1);
    assert.equal(readLimited.coverage.searchCalls, 1);
    assert.equal(readLimited.coverage.readCalls, 1);
    assert.equal(readLimited.coverage.complete, false);
    assert.deepEqual(readLimited.coverage.reasons, ["read-limit"]);

    const contentAdapter = makeAdapter(fixture);
    const contentLimited = await searchCampaignKnowledge(contentAdapter.world, PLAYER_IDENTITY, { query: "chronicle" }, {
      maxTotalContentChars: 18, maxContentCharsPerPage: 100
    });
    assert.equal(contentLimited.totalMatches, 1);
    assert.equal(contentLimited.coverage.indexedPages, 2);
    assert.equal(contentLimited.coverage.visiblePagesSeen, 2);
    assert.equal(contentLimited.coverage.readCalls, 2);
    assert.equal(contentLimited.coverage.contentChars, 18);
    assert.equal(contentLimited.coverage.truncatedPages, 1);
    assert.equal(contentLimited.coverage.complete, false);
    assert.deepEqual(contentLimited.coverage.reasons, ["content-char-limit"]);
  } finally {
    fixture.restore();
  }
});

test("relationship caps keep explicit links bounded and report partial coverage", async () => {
  const journal = makeJournal({
    id: "j1",
    name: "Links",
    rights: { [PLAYER_IDENTITY.userId]: LEVELS.OBSERVER },
    pages: [
      {
        id: "hub",
        name: "Hub",
        text: `<p>See <a data-uuid="JournalEntry.j1.JournalEntryPage.t1">A</a>, ` +
          `@UUID[JournalEntry.j1.JournalEntryPage.t2]{B}, JournalEntry.j1.JournalEntryPage.t3 ` +
          `and <a data-uuid="JournalEntry.j1.JournalEntryPage.t1">A again</a>.</p>`
      },
      { id: "t1", name: "Target A", text: "<p>One.</p>" },
      { id: "t2", name: "Target B", text: "<p>Two.</p>" },
      { id: "t3", name: "Target C", text: "<p>Three.</p>" }
    ]
  });
  const fixture = installWorld([journal.journal]);
  try {
    const adapter = makeAdapter(fixture);
    const full = await searchCampaignKnowledge(adapter.world, PLAYER_IDENTITY, { query: "hub" });
    assert.equal(full.totalMatches, 1);
    assert.deepEqual(full.results[0].relationships.map(rel => [rel.pageUuid, rel.name]), [
      ["JournalEntry.j1.JournalEntryPage.t1", "Target A"],
      ["JournalEntry.j1.JournalEntryPage.t2", "Target B"],
      ["JournalEntry.j1.JournalEntryPage.t3", "Target C"]
    ]);
    assert.equal(full.coverage.relationships, 3);
    assert.equal(full.coverage.droppedRelationships, 0);
    assert.equal(full.coverage.complete, true);

    const perPage = await searchCampaignKnowledge(adapter.world, PLAYER_IDENTITY, { query: "hub" }, {
      maxRelationshipsPerPage: 1
    });
    assert.deepEqual(perPage.results[0].relationships.map(rel => rel.pageUuid), ["JournalEntry.j1.JournalEntryPage.t1"]);
    assert.equal(perPage.coverage.relationships, 1);
    assert.equal(perPage.coverage.droppedRelationships, 2);
    assert.equal(perPage.coverage.complete, false);
    assert.deepEqual(perPage.coverage.reasons, ["relationship-limit"]);

    const totalCap = await searchCampaignKnowledge(adapter.world, PLAYER_IDENTITY, { query: "hub" }, {
      maxRelationships: 1
    });
    assert.deepEqual(totalCap.results[0].relationships.map(rel => rel.pageUuid), ["JournalEntry.j1.JournalEntryPage.t1"]);
    assert.equal(totalCap.coverage.relationships, 1);
    assert.equal(totalCap.coverage.droppedRelationships, 2);
    assert.equal(totalCap.coverage.complete, false);
    assert.deepEqual(totalCap.coverage.reasons, ["relationship-limit"]);
  } finally {
    fixture.restore();
  }
});

test("duplicate search pages are deduplicated and stalled pagination stops bounded", async () => {
  const journal = makeJournal({
    id: "j1",
    name: "Chronicle",
    rights: { [PLAYER_IDENTITY.userId]: LEVELS.OBSERVER },
    pages: [
      { id: "p1", name: "Alpha", text: "<p>chronicle alpha</p>" },
      { id: "p2", name: "Beta", text: "<p>chronicle beta</p>" },
      { id: "p3", name: "Gamma", text: "<p>chronicle gamma</p>" },
      { id: "p4", name: "Delta", text: "<p>chronicle delta</p>" }
    ]
  });
  const fixture = installWorld([journal.journal]);
  try {
    const adapter = makeAdapter(fixture);
    adapter.state.mapSearch = (args, result) => args.offset === 0 ? { ...result, nextOffset: 1 } : result;
    const firstPage = await searchCampaignKnowledge(adapter.world, PLAYER_IDENTITY, {
      query: "chronicle", limit: 2, offset: 0
    }, { searchPageSize: 2 });
    assert.equal(firstPage.totalMatches, 4);
    assert.equal(firstPage.results.length, 2);
    assert.equal(firstPage.nextOffset, 2);
    assert.equal(firstPage.coverage.indexedPages, 4);
    assert.equal(firstPage.coverage.visiblePagesSeen, 4);
    assert.equal(firstPage.coverage.searchCalls, 3);
    assert.equal(firstPage.coverage.readCalls, 4);
    assert.equal(firstPage.coverage.skippedPages, 0);
    assert.equal(firstPage.coverage.complete, true);
    assert.equal(adapter.calls.filter(call => call.method === "read").length, 4);
    assert.equal(new Set(adapter.calls.filter(call => call.method === "read").map(call => call.args.uuid)).size, 4);

    const secondPage = await searchCampaignKnowledge(adapter.world, PLAYER_IDENTITY, {
      query: "chronicle", limit: 2, offset: 2
    }, { searchPageSize: 2 });
    assert.equal(secondPage.results.length, 2);
    assert.equal(secondPage.nextOffset, null);
    assert.equal(new Set([...firstPage.results, ...secondPage.results].map(hit => hit.pageUuid)).size, 4);

    const stalledAdapter = makeAdapter(fixture);
    stalledAdapter.state.mapSearch = (args, result) => ({ ...result, nextOffset: args.offset });
    const stalled = await searchCampaignKnowledge(stalledAdapter.world, PLAYER_IDENTITY, { query: "chronicle" }, {
      searchPageSize: 2, maxSearchCalls: 5
    });
    assert.equal(stalled.totalMatches, 2);
    assert.equal(stalled.coverage.searchCalls, 1);
    assert.equal(stalled.coverage.readCalls, 2);
    assert.equal(stalled.coverage.indexedPages, 2);
    assert.equal(stalled.coverage.complete, false);
    assert.deepEqual(stalled.coverage.reasons, ["pagination-stalled"]);
  } finally {
    fixture.restore();
  }
});
