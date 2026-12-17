import { DatabaseSync } from "node:sqlite";
import type { Identity } from "./storage.ts";
import { WorldError } from "./transport.ts";

/** The subset of a Foundry world connection this index uses: only search and read, through the caller's identity. */
export interface CampaignWorld {
  call<T>(identity: Identity, method: "search" | "read", args?: unknown): Promise<T>;
}

export type CampaignIndexLimits = {
  /** Maximum records requested from one journal page search call. Must be 1 to 100. */
  searchPageSize: number;
  /** Maximum world search calls allowed while building one index. */
  maxSearchCalls: number;
  /** Maximum page reads attempted while building one index. */
  maxPageReads: number;
  /** Maximum raw content characters processed from one page. */
  maxRawContentCharsPerPage: number;
  /** Maximum plain text characters indexed from one page. */
  maxContentCharsPerPage: number;
  /** Maximum plain text characters stored across all indexed pages. */
  maxTotalContentChars: number;
  /** Maximum outgoing explicit UUID links kept from one page before relationships are filtered. */
  maxRelationshipsPerPage: number;
  /** Maximum explicit UUID relationships stored in the index. */
  maxRelationships: number;
  /** Maximum query length in characters. */
  maxQueryChars: number;
  /** Result limit used when a request omits limit. */
  defaultResultLimit: number;
  /** Largest result limit a request may ask for. */
  maxResultLimit: number;
  /** Maximum characters in a returned plain text snippet. */
  maxSnippetChars: number;
};

export type CampaignIndexOptions = Partial<CampaignIndexLimits>;

export const DEFAULT_CAMPAIGN_INDEX_LIMITS: CampaignIndexLimits = Object.freeze({
  searchPageSize: 100,
  maxSearchCalls: 20,
  maxPageReads: 500,
  maxRawContentCharsPerPage: 100_000,
  maxContentCharsPerPage: 20_000,
  maxTotalContentChars: 1_000_000,
  maxRelationshipsPerPage: 32,
  maxRelationships: 2_000,
  maxQueryChars: 200,
  defaultResultLimit: 20,
  maxResultLimit: 100,
  maxSnippetChars: 240
});

export type CampaignSearchRequest = {
  query: string;
  offset?: number;
  limit?: number;
};

export type CampaignRelationship = {
  kind: "uuid-link";
  journalUuid: string;
  pageUuid: string;
  name: string;
};

export type CampaignSearchHit = {
  journalUuid: string;
  pageUuid: string;
  name: string;
  type: string | null;
  snippet: string;
  /** True when some of this page's readable text was cut by a content limit before indexing. */
  truncated: boolean;
  /** Explicit UUID links from this page to other visible pages in this index. */
  relationships: CampaignRelationship[];
};

export type CampaignCoverageReason =
  | "search-call-limit"
  | "read-limit"
  | "content-char-limit"
  | "content-truncated"
  | "relationship-limit"
  | "page-unreadable"
  | "pagination-stalled";

export type CampaignIndexCoverage = {
  complete: boolean;
  reasons: CampaignCoverageReason[];
  indexedPages: number;
  visiblePagesSeen: number;
  skippedPages: number;
  searchCalls: number;
  readCalls: number;
  contentChars: number;
  truncatedPages: number;
  relationships: number;
  droppedRelationships: number;
};

export type CampaignSearchResponse = {
  worldId: string;
  query: string;
  results: CampaignSearchHit[];
  totalMatches: number;
  nextOffset: number | null;
  coverage: CampaignIndexCoverage;
};

type CoverageState = {
  reasons: Set<CampaignCoverageReason>;
  indexedPages: number;
  visiblePagesSeen: number;
  skippedPages: number;
  searchCalls: number;
  readCalls: number;
  contentChars: number;
  truncatedPages: number;
  relationships: number;
  droppedRelationships: number;
};

type RawRelationships = { pageUuid: string; targets: string[] };

const PAGE_UUID_PATTERN = /(?<![\w-])JournalEntry\.[A-Za-z0-9_-]+\.JournalEntryPage\.[A-Za-z0-9_-]+(?![\w-])/g;
const QUERY_TOKEN_PATTERN = /[\p{L}\p{N}\p{M}]+/gu;
const NAMED_ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
  ndash: "–", mdash: "—", hellip: "…", lsquo: "‘", rsquo: "’",
  ldquo: "“", rdquo: "”", middot: "·", bull: "•", copy: "©", reg: "®",
  times: "×", divide: "÷"
};

function objectOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function addReason(state: CoverageState, reason: CampaignCoverageReason) {
  state.reasons.add(reason);
}

function resolveLimits(options: CampaignIndexOptions | undefined): CampaignIndexLimits {
  if (options !== undefined && (options === null || typeof options !== "object" || Array.isArray(options))) {
    throw new WorldError("INVALID_ARGUMENT", "Campaign index options must be an object.");
  }
  const limits: CampaignIndexLimits = { ...DEFAULT_CAMPAIGN_INDEX_LIMITS };
  for (const key of Object.keys(DEFAULT_CAMPAIGN_INDEX_LIMITS) as (keyof CampaignIndexLimits)[]) {
    const value = options?.[key];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
      throw new WorldError("INVALID_ARGUMENT", `Campaign index limit ${key} must be a non-negative integer.`);
    }
    limits[key] = value;
  }
  if (limits.searchPageSize < 1 || limits.searchPageSize > 100) {
    throw new WorldError("INVALID_ARGUMENT", "Campaign index limit searchPageSize must be an integer from 1 to 100.");
  }
  if (limits.maxQueryChars < 1 || limits.maxSnippetChars < 1 || limits.maxResultLimit < 1 ||
      limits.defaultResultLimit < 1 || limits.defaultResultLimit > limits.maxResultLimit) {
    throw new WorldError("INVALID_ARGUMENT", "Campaign index limits are invalid.");
  }
  return limits;
}

function normalizeRequest(request: CampaignSearchRequest, limits: CampaignIndexLimits) {
  if (request === null || typeof request !== "object" || Array.isArray(request)) {
    throw new WorldError("INVALID_ARGUMENT", "A campaign search request is required.");
  }
  const { query, offset = 0, limit = limits.defaultResultLimit } = request;
  if (typeof query !== "string") throw new WorldError("INVALID_ARGUMENT", "The search query must be text.");
  if (query.length > limits.maxQueryChars) {
    throw new WorldError("INVALID_ARGUMENT", `The search query must be at most ${limits.maxQueryChars} characters.`);
  }
  if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) {
    throw new WorldError("INVALID_ARGUMENT", "The search offset must be a non-negative integer.");
  }
  if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > limits.maxResultLimit) {
    throw new WorldError("INVALID_ARGUMENT", `The search limit must be an integer from 1 to ${limits.maxResultLimit}.`);
  }
  return { query, offset, limit };
}

function collapseWhitespace(value: string) {
  return value.replace(/[\u0000-\u001f\u007f\s]+/g, " ").trim();
}

function decodeEntities(value: string) {
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]+);/gi, (whole, body: string) => {
    if (body[0] === "#") {
      const hex = body[1] === "x" || body[1] === "X";
      const code = Number.parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)) {
        return String.fromCodePoint(code);
      }
      return whole;
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? whole;
  });
}

function extractPageContent(data: unknown, maxRawChars: number) {
  const payload = objectOf(data);
  const text = payload ? objectOf(payload.text) : null;
  let raw = "";
  if (text && typeof text.content === "string") raw = text.content;
  else if (text && typeof text.markdown === "string") raw = text.markdown;
  let rawTruncated = false;
  if (raw.length > maxRawChars) {
    raw = raw.slice(0, maxRawChars);
    rawTruncated = true;
    raw = raw.replace(/<[^>]*$/, " ").replace(/&[#a-zA-Z0-9]*$/, " ");
  }
  const source = raw
    .replace(/<!--[\s\S]*?(?:-->|$)/g, " ")
    .replace(/<(script|style|template|noscript)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, " ");
  let plain = source.replace(/<\/?[a-zA-Z][^>]*>/g, " ");
  plain = decodeEntities(plain);
  plain = plain.replace(/@UUID\[[^\]]+\]\{([^}]*)\}/gi, "$1");
  return { text: collapseWhitespace(plain), source, rawTruncated };
}

function relationshipTargets(source: string, sourcePageUuid: string, maxTargets: number) {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const match of source.matchAll(PAGE_UUID_PATTERN)) {
    const target = match[0];
    if (target === sourcePageUuid || seen.has(target)) continue;
    seen.add(target);
    unique.push(target);
  }
  if (unique.length <= maxTargets) return { targets: unique, dropped: 0 };
  return { targets: unique.slice(0, maxTargets), dropped: unique.length - maxTargets };
}

function queryExpression(query: string) {
  const tokens: string[] = [];
  const seen = new Set<string>();
  for (const match of query.matchAll(QUERY_TOKEN_PATTERN)) {
    const token = match[0];
    const key = token.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tokens.push(token);
  }
  // FTS5 operators, column filters, and prefixes in user text are never interpreted.
  return tokens.length ? tokens.map(token => `"${token.replaceAll('"', '""')}"`).join(" AND ") : null;
}

function normalizeSnippet(value: string, maxChars: number) {
  const text = collapseWhitespace(value);
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function createSchema(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE pages (
      rowid INTEGER PRIMARY KEY,
      page_uuid TEXT UNIQUE NOT NULL,
      journal_uuid TEXT NOT NULL,
      name TEXT NOT NULL,
      type TEXT,
      truncated INTEGER NOT NULL DEFAULT 0
    );
    CREATE VIRTUAL TABLE pages_fts USING fts5(
      name,
      body,
      tokenize = 'porter unicode61 remove_diacritics 2'
    );
    CREATE TABLE relationships (
      page_uuid TEXT NOT NULL,
      target_page_uuid TEXT NOT NULL,
      PRIMARY KEY (page_uuid, target_page_uuid)
    );
  `);
}

async function buildIndex(
  world: CampaignWorld,
  identity: Identity,
  db: DatabaseSync,
  limits: CampaignIndexLimits
) {
  const state: CoverageState = {
    reasons: new Set(),
    indexedPages: 0,
    visiblePagesSeen: 0,
    skippedPages: 0,
    searchCalls: 0,
    readCalls: 0,
    contentChars: 0,
    truncatedPages: 0,
    relationships: 0,
    droppedRelationships: 0
  };
  const seen = new Set<string>();
  const rawRelationships: RawRelationships[] = [];
  const insertPage = db.prepare(
    "INSERT INTO pages (page_uuid, journal_uuid, name, type, truncated) VALUES (?, ?, ?, ?, ?)"
  );
  const insertFts = db.prepare("INSERT INTO pages_fts (rowid, name, body) VALUES (?, ?, ?)");
  let offset = 0;

  build: while (true) {
    if (state.searchCalls >= limits.maxSearchCalls) {
      addReason(state, "search-call-limit");
      break;
    }
    if (state.readCalls >= limits.maxPageReads) {
      addReason(state, "read-limit");
      break;
    }
    if (state.contentChars >= limits.maxTotalContentChars) {
      addReason(state, "content-char-limit");
      break;
    }
    const limit = Math.min(limits.searchPageSize, limits.maxPageReads - state.readCalls);
    state.searchCalls++;
    const searchResponse = objectOf(await world.call<unknown>(identity, "search", {
      family: "journal_page", offset, limit
    }));
    if (!searchResponse || !Array.isArray(searchResponse.records)) {
      throw new WorldError("FOUNDRY_ERROR", "World search returned an unexpected response.");
    }
    let nextOffset: number | null = null;
    if (searchResponse.nextOffset !== null && searchResponse.nextOffset !== undefined) {
      if (typeof searchResponse.nextOffset !== "number" || !Number.isInteger(searchResponse.nextOffset) ||
          searchResponse.nextOffset < 0) {
        throw new WorldError("FOUNDRY_ERROR", "World search returned an invalid next offset.");
      }
      nextOffset = searchResponse.nextOffset;
    }

    for (const rawRecord of searchResponse.records as unknown[]) {
      const record = objectOf(rawRecord);
      const uuid = record && typeof record.uuid === "string" && record.uuid ? record.uuid : null;
      if (!uuid) {
        state.skippedPages++;
        addReason(state, "page-unreadable");
        continue;
      }
      if (seen.has(uuid)) continue;
      if (state.readCalls >= limits.maxPageReads) {
        addReason(state, "read-limit");
        break build;
      }
      if (state.contentChars >= limits.maxTotalContentChars) {
        addReason(state, "content-char-limit");
        break build;
      }
      seen.add(uuid);
      state.visiblePagesSeen = seen.size;
      state.readCalls++;
      let readResponse: unknown;
      try {
        readResponse = await world.call<unknown>(identity, "read", { uuid });
      } catch (error) {
        if (error instanceof WorldError && error.code === "NOT_FOUND") {
          state.skippedPages++;
          addReason(state, "page-unreadable");
          continue;
        }
        throw error;
      }
      const doc = objectOf(readResponse);
      if (!doc || (typeof doc.documentName === "string" && doc.documentName !== "JournalEntryPage")) {
        state.skippedPages++;
        addReason(state, "page-unreadable");
        continue;
      }
      const pageUuid = typeof doc.uuid === "string" && doc.uuid ? doc.uuid : uuid;
      if (pageUuid !== uuid) {
        state.skippedPages++;
        addReason(state, "page-unreadable");
        continue;
      }
      const journalUuid = typeof doc.parentUuid === "string" && doc.parentUuid
        ? doc.parentUuid
        : typeof record?.parentUuid === "string" && record.parentUuid
          ? record.parentUuid
          : null;
      if (!journalUuid) {
        state.skippedPages++;
        addReason(state, "page-unreadable");
        continue;
      }
      const name = typeof doc.name === "string"
        ? doc.name
        : typeof record?.name === "string" && record.name ? record.name : uuid;
      const type = typeof doc.type === "string"
        ? doc.type
        : typeof record?.type === "string" ? record.type : null;
      const extracted = extractPageContent(doc.data, limits.maxRawContentCharsPerPage);
      const remainingTotal = limits.maxTotalContentChars - state.contentChars;
      const allowed = Math.min(limits.maxContentCharsPerPage, remainingTotal);
      let truncated = extracted.rawTruncated;
      if (extracted.rawTruncated) addReason(state, "content-truncated");
      if (extracted.text.length > limits.maxContentCharsPerPage) {
        truncated = true;
        addReason(state, "content-truncated");
      }
      if (extracted.text.length > remainingTotal) {
        truncated = true;
        addReason(state, "content-char-limit");
      }
      const body = extracted.text.slice(0, Math.max(0, allowed));
      state.contentChars += body.length;
      if (truncated) state.truncatedPages++;
      const inserted = insertPage.run(pageUuid, journalUuid, name, type, truncated ? 1 : 0);
      insertFts.run(inserted.lastInsertRowid, name, body);
      state.indexedPages++;
      const links = relationshipTargets(extracted.source, pageUuid, limits.maxRelationshipsPerPage);
      if (links.dropped > 0) {
        state.droppedRelationships += links.dropped;
        addReason(state, "relationship-limit");
      }
      if (links.targets.length) rawRelationships.push({ pageUuid, targets: links.targets });
    }

    if (nextOffset === null) break;
    if (nextOffset <= offset) {
      addReason(state, "pagination-stalled");
      break;
    }
    offset = nextOffset;
  }

  const indexedRows = db.prepare("SELECT page_uuid AS pageUuid FROM pages").all() as unknown as { pageUuid: string }[];
  const indexed = new Set(indexedRows.map(row => row.pageUuid));
  const insertRelationship = db.prepare(
    "INSERT OR IGNORE INTO relationships (page_uuid, target_page_uuid) VALUES (?, ?)"
  );
  db.exec("BEGIN");
  try {
    for (const group of rawRelationships) {
      for (const target of group.targets) {
        if (!indexed.has(target)) continue;
        if (state.relationships >= limits.maxRelationships) {
          state.droppedRelationships++;
          addReason(state, "relationship-limit");
          continue;
        }
        const inserted = insertRelationship.run(group.pageUuid, target);
        if (inserted.changes > 0) state.relationships++;
      }
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return state;
}

function queryIndex(
  db: DatabaseSync,
  expression: string,
  offset: number,
  limit: number,
  maxSnippetChars: number
) {
  const totalRow = db.prepare("SELECT count(*) AS count FROM pages_fts WHERE pages_fts MATCH ?").get(expression) as
    { count?: unknown } | undefined;
  const totalMatches = Number(totalRow?.count ?? 0);
  const rows = db.prepare(`
    SELECT p.page_uuid AS pageUuid, p.journal_uuid AS journalUuid, p.name AS name,
           p.type AS type, p.truncated AS truncated,
           snippet(pages_fts, 1, '', '', '…', 32) AS snippet
    FROM pages_fts JOIN pages p ON p.rowid = pages_fts.rowid
    WHERE pages_fts MATCH ?
    ORDER BY bm25(pages_fts, 5.0, 1.0), p.page_uuid
    LIMIT ? OFFSET ?
  `).all(expression, limit, offset) as unknown as Array<{
    pageUuid: string; journalUuid: string; name: string; type: string | null; truncated: number; snippet: string;
  }>;
  const relationshipStatement = db.prepare(`
    SELECT target.page_uuid AS pageUuid, target.journal_uuid AS journalUuid, target.name AS name
    FROM relationships r JOIN pages target ON target.page_uuid = r.target_page_uuid
    WHERE r.page_uuid = ?
    ORDER BY target.name, target.page_uuid
  `);
  const results: CampaignSearchHit[] = rows.map(row => {
    const relationships = relationshipStatement.all(row.pageUuid) as unknown as Array<{
      pageUuid: string; journalUuid: string; name: string;
    }>;
    return {
      journalUuid: String(row.journalUuid),
      pageUuid: String(row.pageUuid),
      name: String(row.name),
      type: row.type === null || row.type === undefined ? null : String(row.type),
      snippet: normalizeSnippet(String(row.snippet ?? ""), maxSnippetChars),
      truncated: Number(row.truncated) === 1,
      relationships: relationships.map(relationship => ({
        kind: "uuid-link" as const,
        journalUuid: String(relationship.journalUuid),
        pageUuid: String(relationship.pageUuid),
        name: String(relationship.name)
      }))
    };
  });
  const nextOffset = offset + results.length < totalMatches ? offset + results.length : null;
  return { results, totalMatches, nextOffset };
}

/**
 * Build a fresh in-memory FTS5 index of the visible journal pages reachable by this
 * identity, run one query, and discard the index. Only World.call search and read are
 * used with the supplied identity; Foundry's own visibility and read redaction decide
 * what the index ever sees. Nothing is persisted or cached across calls.
 *
 * Query tokens are literal terms joined with AND, and snippets are plain text.
 * Relationships are explicit journal page UUID references from indexed readable text
 * to other pages in the same index, so hidden or unindexed targets never appear.
 */
export async function searchCampaignKnowledge(
  world: CampaignWorld,
  identity: Identity,
  request: CampaignSearchRequest,
  options?: CampaignIndexOptions
): Promise<CampaignSearchResponse> {
  if (!world || typeof world.call !== "function") {
    throw new WorldError("INVALID_ARGUMENT", "A world connection is required.");
  }
  if (!identity || typeof identity.worldId !== "string" || !identity.worldId ||
      typeof identity.userId !== "string" || !identity.userId) {
    throw new WorldError("INVALID_ARGUMENT", "An authenticated Foundry identity is required.");
  }
  const limits = resolveLimits(options);
  const { query, offset, limit } = normalizeRequest(request, limits);
  const expression = queryExpression(query);
  const db = new DatabaseSync(":memory:");
  try {
    createSchema(db);
    const state = await buildIndex(world, identity, db, limits);
    const found = expression === null
      ? { results: [], totalMatches: 0, nextOffset: null }
      : queryIndex(db, expression, offset, limit, limits.maxSnippetChars);
    const coverage: CampaignIndexCoverage = {
      complete: state.reasons.size === 0,
      reasons: [...state.reasons],
      indexedPages: state.indexedPages,
      visiblePagesSeen: state.visiblePagesSeen,
      skippedPages: state.skippedPages,
      searchCalls: state.searchCalls,
      readCalls: state.readCalls,
      contentChars: state.contentChars,
      truncatedPages: state.truncatedPages,
      relationships: state.relationships,
      droppedRelationships: state.droppedRelationships
    };
    return { worldId: identity.worldId, query, ...found, coverage };
  } finally {
    db.close();
  }
}
