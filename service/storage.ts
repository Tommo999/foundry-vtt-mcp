import { createHash, createHmac, randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AssetJob } from "./assets.ts";

export type Identity = { worldId: string; userId: string };
export type Change = { field: string; before: unknown; after: unknown };
export type RecordRef = { uuid: string; id: string; name: string; documentName: string; parentUuid: string | null; worldId: string; revision?: string };
export type Result = { target: RecordRef; action: "create" | "update" | "delete" | "execute"; changes: Change[]; affected: RecordRef[]; verification?: "receipt" | "state"; receiptMissing?: true; receiptUnavailable?: true; approvalId?: string };
export type MacroOutcome = { value?: unknown; outputOmitted?: true };
export type Plan = { steps: (Result & { uuid: string; data: unknown })[]; checks: { uuid: string; revision: string }[] };
export type Audit = Result & Identity & { id: string; requestId: string; userName: string; at: string };
export type Step = {
  state: "not_run" | "submitted" | "confirmed" | "rejected";
  operation: string; input: Record<string, unknown>; plan?: Plan; receiptId?: string; seal?: string;
  at?: string; userName?: string; results?: Result[]; error?: { code: string; message: string };
  macro?: { target: RecordRef; approvalId: string; outcome?: MacroOutcome };
};
export type Request = Identity & { requestId: string; hash: string; steps: Step[]; checkedAt?: string };

export const stateDirectory = process.env.STATE_DIRECTORY ?? ".state";

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([key, entry]) => [key, canonical(entry)]));
  }
  return value;
}

export function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex");
}

function tokenHash(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

export class Store {
  #db: DatabaseSync;

  #retainAuditContent: boolean;

  constructor(directory = stateDirectory, retainAuditContent = true) {
    this.#retainAuditContent = retainAuditContent;
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.#db = new DatabaseSync(join(directory, "mcp.sqlite"));
    this.#db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS tokens (hash TEXT PRIMARY KEY, worldId TEXT NOT NULL, userId TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS requests (
        worldId TEXT NOT NULL, userId TEXT NOT NULL, requestId TEXT NOT NULL, body TEXT NOT NULL,
        PRIMARY KEY (worldId, userId, requestId)
      );
      CREATE TABLE IF NOT EXISTS audit (
        id TEXT PRIMARY KEY, worldId TEXT NOT NULL, body TEXT NOT NULL, published INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS asset_jobs (
        worldId TEXT NOT NULL, userId TEXT NOT NULL, requestId TEXT NOT NULL, id TEXT NOT NULL UNIQUE, body TEXT NOT NULL,
        PRIMARY KEY (worldId, userId, requestId)
      );
    `);
    this.#db.prepare("INSERT OR IGNORE INTO config VALUES ('receipt-key', ?)").run(randomBytes(32).toString("hex"));
  }

  issue(identity: Identity) {
    const token = randomBytes(32).toString("base64url");
    this.#db.prepare("INSERT INTO tokens VALUES (?, ?, ?)").run(tokenHash(token), identity.worldId, identity.userId);
    return token;
  }

  revoke(identity: Identity) {
    return this.#db.prepare("DELETE FROM tokens WHERE worldId = ? AND userId = ?").run(identity.worldId, identity.userId).changes;
  }

  revokeToken(token: string) {
    this.#db.prepare("DELETE FROM tokens WHERE hash = ?").run(tokenHash(token));
  }

  authenticate(token?: string): Identity | undefined {
    if (!token || !/^[a-zA-Z0-9_-]{43}$/.test(token)) return undefined;
    return this.#db.prepare("SELECT worldId, userId FROM tokens WHERE hash = ?").get(tokenHash(token)) as Identity | undefined;
  }

  seal(value: unknown) {
    const { value: key } = this.#db.prepare("SELECT value FROM config WHERE key = 'receipt-key'").get() as { value: string };
    return createHmac("sha256", Buffer.from(key, "hex")).update(JSON.stringify(canonical(value))).digest("hex");
  }

  get(identity: Identity, requestId: string): Request | undefined {
    const row = this.#db.prepare("SELECT body FROM requests WHERE worldId = ? AND userId = ? AND requestId = ?")
      .get(identity.worldId, identity.userId, requestId);
    return row ? JSON.parse(String(row.body)) : undefined;
  }

  add(request: Request) {
    this.#db.prepare("INSERT INTO requests VALUES (?, ?, ?, ?)")
      .run(request.worldId, request.userId, request.requestId, JSON.stringify(request));
  }

  save(request: Request, audit: Audit[] = []) {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      this.#db.prepare("UPDATE requests SET body = ? WHERE worldId = ? AND userId = ? AND requestId = ?")
        .run(JSON.stringify(request), request.worldId, request.userId, request.requestId);
      const insert = this.#db.prepare("INSERT OR IGNORE INTO audit (id, worldId, body) VALUES (?, ?, ?)");
      for (const row of this.#retainAuditContent ? audit : []) insert.run(row.id, row.worldId, JSON.stringify(row));
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  getAsset(identity: Identity, requestId: string): AssetJob | undefined {
    const row = this.#db.prepare("SELECT body FROM asset_jobs WHERE worldId = ? AND userId = ? AND requestId = ?")
      .get(identity.worldId, identity.userId, requestId);
    return row && JSON.parse(String(row.body));
  }

  assetById(id: string): AssetJob | undefined {
    const row = this.#db.prepare("SELECT body FROM asset_jobs WHERE id = ?").get(id);
    return row && JSON.parse(String(row.body));
  }

  saveAsset(job: AssetJob, audit?: Audit) {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      this.#db.prepare(`
        INSERT INTO asset_jobs VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(worldId, userId, requestId) DO UPDATE SET body = excluded.body
      `).run(job.worldId, job.userId, job.requestId, job.id, JSON.stringify(job));
      if (audit && this.#retainAuditContent) this.#db.prepare("INSERT OR IGNORE INTO audit (id, worldId, body) VALUES (?, ?, ?)")
        .run(audit.id, audit.worldId, JSON.stringify(audit));
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  pendingAssets(now: number): AssetJob[] {
    return this.#db.prepare(`
      SELECT body FROM asset_jobs WHERE EXISTS (
        SELECT 1 FROM json_each(asset_jobs.body, '$.files')
        WHERE json_extract(value, '$.phase') IN ('receiving', 'ready', 'rollback')
           OR (json_extract(value, '$.phase') = 'queued' AND json_extract(asset_jobs.body, '$.expires') <= ?)
           OR (json_extract(value, '$.phase') = 'rejected' AND json_extract(value, '$.stage') IS NOT NULL)
      ) ORDER BY COALESCE(json_extract(body, '$.checkedAt'), 0), rowid LIMIT 10
    `).all(now).map(row => JSON.parse(String(row.body)));
  }

  pending(worldId: string): Request[] {
    return this.#db.prepare(`
      SELECT body FROM requests WHERE worldId = ? AND EXISTS (
        SELECT 1 FROM json_each(requests.body, '$.steps') WHERE json_extract(value, '$.state') = 'submitted'
      ) ORDER BY COALESCE(json_extract(body, '$.checkedAt'), ''), rowid LIMIT 10
    `).all(worldId).map(row => JSON.parse(String(row.body)));
  }

  unpublished(worldId: string): Audit[] {
    return this.#db.prepare("SELECT body FROM audit WHERE worldId = ? AND published = 0 ORDER BY rowid LIMIT 50")
      .all(worldId).map(row => JSON.parse(String(row.body)));
  }

  published(ids: string[]) {
    const update = this.#db.prepare("UPDATE audit SET published = 1 WHERE id = ?");
    for (const id of ids) update.run(id);
  }

  close() { this.#db.close(); }
}
