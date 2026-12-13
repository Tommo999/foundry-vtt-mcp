import { createHash, randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { errors, type Adapter, type AdapterPayload } from "oidc-provider";

const day = 24 * 60 * 60 * 1000;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const identifier = () => randomBytes(24).toString("base64url");

type State = "pending" | "active" | "denied" | "expired" | "revoked";
export type Grant = {
  id: string; transaction: string; worldId: string; clientId: string; clientLabel: string;
  pairing: string; approverId: string | null; executorId: string; state: State;
  access: "full-gm" | "player"; playerId?: string; linkHash?: string; createdAt: number; expiresAt: number;
  approvedAt: number | null; lastUsedAt: number | null; endedAt: number | null;
};

type NewGrant = Pick<Grant, "transaction" | "worldId" | "clientId" | "clientLabel" | "executorId"> & { access?: Grant["access"] };

export function playerRoleEligible(exists: boolean, role: number | null) {
  return exists && (role === 1 || role === 2);
}

export function approvalAllowed(grant: Grant, approver: { id: string; fullGm: boolean; exists: boolean; role: number | null }) {
  return approver.exists && (grant.access === "player" ? playerRoleEligible(approver.exists, approver.role) : approver.fullGm);
}

export function bindPlayer(grant: Grant, approverId: string): Grant {
  return { ...grant, playerId: approverId };
}

export class ManagedStore {
  #db: DatabaseSync;

  constructor(directory: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.#db = new DatabaseSync(join(directory, "managed-access.sqlite"));
    this.#db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;");
    const { user_version: version } = this.#db.prepare("PRAGMA user_version").get()!;
    if (version === 0) {
      this.#db.exec(`
        BEGIN IMMEDIATE;
        CREATE TABLE managed_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE managed_grants (
          id TEXT PRIMARY KEY, transactionId TEXT NOT NULL UNIQUE, document TEXT NOT NULL
        );
        CREATE TABLE managed_events (
          id INTEGER PRIMARY KEY, grantId TEXT NOT NULL, at INTEGER NOT NULL,
          event TEXT NOT NULL, approverId TEXT, actorId TEXT, executorId TEXT NOT NULL
        );
        CREATE TABLE oauth_state (
          kind TEXT NOT NULL, id TEXT NOT NULL, payload TEXT NOT NULL, expires INTEGER,
          grantId TEXT, uid TEXT, userCode TEXT, PRIMARY KEY (kind, id)
        );
        CREATE INDEX oauth_by_grant ON oauth_state (grantId);
        PRAGMA user_version = 1;
        COMMIT;
      `);
    } else if (version !== 1) {
      this.#db.close();
      throw new Error("Unsupported managed-access database version.");
    }
  }

  close() { this.#db.close(); }

  secret(key: string) { return this.setting(key, identifier); }

  setting(key: string, initialValue: () => string) {
    const existing = this.#db.prepare("SELECT value FROM managed_settings WHERE key = ?").get(key);
    if (existing) return existing.value as string;
    this.#db.prepare("INSERT OR IGNORE INTO managed_settings VALUES (?, ?)").run(key, initialValue());
    return this.#db.prepare("SELECT value FROM managed_settings WHERE key = ?").get(key)!.value as string;
  }

  bind(value: string, key = "binding") {
    this.#db.prepare("INSERT OR IGNORE INTO managed_settings VALUES (?, ?)").run(key, value);
    if (this.#db.prepare("SELECT value FROM managed_settings WHERE key = ?").get(key)!.value !== value) {
      throw new Error("Use a fresh managed state directory when changing the world, executor, or MCP resource.");
    }
  }

  #get(where: "id" | "transactionId", value: string) {
    if (!value) return undefined;
    const row = this.#db.prepare(`SELECT document FROM managed_grants WHERE ${where} = ?`).get(value);
    return row ? this.#expire(JSON.parse(row.document as string) as Grant) : undefined;
  }

  get(id: string) { return this.#get("id", id); }
  transaction(id: string) { return this.#get("transactionId", id); }

  setLink(id: string, hash: string) {
    const grant = this.get(id);
    if (!grant) return false;
    grant.linkHash = hash;
    this.#db.prepare("UPDATE managed_grants SET document = ? WHERE id = ?").run(JSON.stringify(grant), id);
    return true;
  }

  byLink(hash: string) {
    const row = this.#db.prepare("SELECT document FROM managed_grants WHERE json_extract(document, '$.linkHash') = ?").get(hash);
    return row ? this.#expire(JSON.parse(row.document as string) as Grant) : undefined;
  }

  list() {
    return this.#db.prepare("SELECT document FROM managed_grants ORDER BY rowid DESC")
      .all().map(row => this.#expire(JSON.parse(row.document as string) as Grant));
  }

  active() {
    return this.#db.prepare("SELECT document FROM managed_grants WHERE json_extract(document, '$.state') = 'active'")
      .all().map(row => this.#expire(JSON.parse(row.document as string) as Grant));
  }

  revokeIneligible(grant: Grant) {
    if (this.get(grant.id)?.state !== "active") return;
    this.#save({ ...grant, state: "revoked", endedAt: Date.now() }, "role-loss", null);
  }

  request(input: NewGrant) {
    const existing = this.transaction(input.transaction);
    if (existing) return existing;
    const createdAt = Date.now();
    const grant: Grant = {
      ...input, id: identifier(), pairing: randomBytes(4).toString("hex").toUpperCase(),
      approverId: null, state: "pending", access: input.access ?? "full-gm", createdAt, expiresAt: createdAt + 10 * 60 * 1000,
      approvedAt: null, lastUsedAt: null, endedAt: null
    };
    this.#db.prepare("INSERT INTO managed_grants VALUES (?, ?, ?)").run(grant.id, grant.transaction, JSON.stringify(grant));
    return grant;
  }

  decide(id: string, action: "approve" | "deny" | "revoke", actorId: string) {
    const grant = this.get(id);
    if (!grant || (action === "revoke" ? grant.state !== "active" : grant.state !== "pending")) return undefined;
    const at = Date.now();
    if (action === "approve") {
      Object.assign(grant, { state: "active", approverId: actorId, approvedAt: at, expiresAt: at + 30 * day });
      if (grant.access === "player") Object.assign(grant, bindPlayer(grant, actorId));
    } else {
      Object.assign(grant, { state: action === "deny" ? "denied" : "revoked", endedAt: at });
    }
    this.#save(grant, action, actorId);
    return grant;
  }

  use(grant: Grant) {
    const current = this.get(grant.id);
    if (current?.state !== "active") return false;
    current.lastUsedAt = Date.now();
    this.#save(current, "use", null);
    return true;
  }

  #expire(grant: Grant) {
    grant.access ??= "full-gm";
    if ((grant.state === "pending" || grant.state === "active") && grant.expiresAt <= Date.now()) {
      grant.state = "expired";
      grant.endedAt = grant.expiresAt;
      this.#save(grant, "expire", null);
    }
    return grant;
  }

  #save(grant: Grant, event: string, actorId: string | null) {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      this.#db.prepare("UPDATE managed_grants SET document = ? WHERE id = ?").run(JSON.stringify(grant), grant.id);
      this.#db.prepare("INSERT INTO managed_events (grantId, at, event, approverId, actorId, executorId) VALUES (?, ?, ?, ?, ?, ?)")
        .run(grant.id, Date.now(), event, grant.approverId, actorId, grant.executorId);
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  adapter(kind: string): Adapter {
    const find = (column: "id" | "uid" | "userCode", value: string) => {
      const row = this.#db.prepare(`SELECT payload FROM oauth_state WHERE kind = ? AND ${column} = ? AND (expires IS NULL OR expires > ?)`)
        .get(kind, hash(value), Date.now());
      return row ? JSON.parse(row.payload as string) as AdapterPayload : undefined;
    };
    return {
      upsert: async (id, payload, expiresIn) => {
        this.#db.prepare(`INSERT OR REPLACE INTO oauth_state VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
          kind, hash(id), JSON.stringify(payload), expiresIn ? Date.now() + expiresIn * 1000 : null,
          payload.grantId ? hash(payload.grantId) : null, payload.uid ? hash(payload.uid) : null,
          payload.userCode ? hash(payload.userCode) : null
        );
      },
      find: async id => find("id", id),
      findByUid: async uid => find("uid", uid),
      findByUserCode: async code => find("userCode", code),
      consume: async id => {
        const updated = this.#db.prepare(`UPDATE oauth_state SET payload = json_set(payload, '$.consumed', ?)
          WHERE kind = ? AND id = ? AND json_extract(payload, '$.consumed') IS NULL`)
          .run(Math.floor(Date.now() / 1000), kind, hash(id));
        if (updated.changes !== 1) throw new errors.InvalidGrant("The credential has already been used.");
      },
      destroy: async id => { this.#db.prepare("DELETE FROM oauth_state WHERE kind = ? AND id = ?").run(kind, hash(id)); },
      revokeByGrantId: async id => { this.#db.prepare("DELETE FROM oauth_state WHERE grantId = ?").run(hash(id)); }
    };
  }
}
