import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Engine } from "../service/engine.ts";
import { WorldError, type World } from "../service/foundry.ts";
import { digest, Store, type Identity, type Plan, type RecordRef, type Result } from "../service/storage.ts";
import { loadToolPolicy, parseToolPolicy, type ToolPolicy } from "../service/tool-policy.ts";
import { buildTools } from "../service/tools.ts";

const key: Identity = { worldId: "world", userId: "FoundryGMUser001" };
const FAMILY_DOCUMENTS: Record<string, string> = {
  journal: "JournalEntry", journal_page: "JournalEntryPage", folder: "Folder", actor: "Actor",
  item: "Item", spell: "Item", macro: "Macro", scene: "Scene", token: "Token"
};

type ToolProfile = NonNullable<Parameters<typeof buildTools>[4]>;
type Doc = { worldId: string; uuid: string; id: string; documentName: string; parentUuid: string | null; data: Record<string, unknown> };

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function sameJson(left: unknown, right: unknown) {
  if (left === undefined || right === undefined) return left === right;
  return digest(left) === digest(right);
}

class UndoWorld implements World {
  docs = new Map<string, Doc>();
  provisioned = new Set<string>();
  receipts = new Map<string, string>();
  published: any[] = [];
  publishedIds = new Set<string>();
  commits: { operation: string; input: any }[] = [];

  auditGm(worldId: string) { return worldId === key.worldId ? key : undefined; }
  worlds() { return [key.worldId]; }
  identities() { return [key.userId]; }

  addDoc(documentName: string, id: string, data: Record<string, unknown>) {
    const uuid = `${documentName}.${id}`;
    const doc: Doc = { worldId: key.worldId, uuid, id, documentName, parentUuid: null, data: { ...data } };
    this.docs.set(uuid, doc);
    return doc;
  }

  getField(doc: Doc, path: string): unknown {
    if (Object.hasOwn(doc.data, path)) return doc.data[path] ?? null;
    let value: any = doc.data;
    for (const segment of path.split(".")) {
      if (value && typeof value === "object" && segment in value) value = value[segment];
      else return null;
    }
    return value ?? null;
  }

  flatten(data: unknown, prefix = "", entries: Record<string, unknown> = {}) {
    if (!isRecord(data)) return entries;
    for (const [field, value] of Object.entries(data)) {
      const path = prefix ? `${prefix}.${field}` : field;
      if (isRecord(value) && Object.keys(value).length) this.flatten(value, path, entries);
      else entries[path] = value;
    }
    return entries;
  }

  revision(doc: Doc) {
    return digest({ uuid: doc.uuid, id: doc.id, documentName: doc.documentName, parentUuid: doc.parentUuid, worldId: doc.worldId, data: doc.data }).slice(0, 16);
  }

  meta(doc: Doc): RecordRef {
    return {
      worldId: doc.worldId, uuid: doc.uuid, id: doc.id,
      name: typeof doc.data.name === "string" ? doc.data.name : doc.documentName,
      parentUuid: doc.parentUuid, documentName: doc.documentName, revision: this.revision(doc)
    };
  }

  targetDoc(uuid: unknown): Doc {
    const doc = typeof uuid === "string" ? this.docs.get(uuid) : undefined;
    if (!doc) throw new WorldError("NOT_FOUND", "The record is unavailable to this Foundry user.");
    return doc;
  }

  changesFor(doc: Doc | null, flat: Record<string, unknown>) {
    return Object.entries(flat).map(([field, after]) => ({
      field, before: doc ? this.getField(doc, field) : null, after
    })).filter(change => !doc || !sameJson(change.before, change.after));
  }

  planPatch(input: any): Plan {
    const doc = this.targetDoc(input.uuid);
    if (typeof input.expectedRevision !== "string" || this.revision(doc) !== input.expectedRevision) {
      throw new WorldError("STALE", "This record changed. Read it again before writing.");
    }
    if (!isRecord(input.patch)) throw new WorldError("INVALID_ARGUMENT", "Patch is invalid.");
    const flat = this.flatten(input.patch);
    const meta = this.meta(doc);
    return {
      checks: [{ uuid: doc.uuid, revision: meta.revision! }],
      steps: [{
        action: "update", documentName: doc.documentName, id: doc.id, uuid: doc.uuid, parentUuid: doc.parentUuid,
        data: flat, changes: this.changesFor(doc, flat), affected: [], target: meta
      }]
    };
  }

  planDelete(input: any): Plan {
    const doc = this.targetDoc(input.uuid);
    if (typeof input.expectedRevision === "string" && this.revision(doc) !== input.expectedRevision) {
      throw new WorldError("STALE", "This record changed. Read it again before writing.");
    }
    return {
      checks: [{ uuid: doc.uuid, revision: this.revision(doc) }],
      steps: [{
        action: "delete", documentName: doc.documentName, id: doc.id, uuid: doc.uuid, parentUuid: doc.parentUuid,
        data: null, changes: [], affected: [this.meta(doc)], target: this.meta(doc)
      }]
    };
  }

  planCreate(input: any): Plan {
    const documentName = FAMILY_DOCUMENTS[String(input.family)];
    if (!documentName) throw new WorldError("INVALID_ARGUMENT", "Select a supported document type.");
    const id = String(input.id ?? "generated");
    const uuid = `${documentName}.${id}`;
    const data = this.flatten(input.data);
    const target: RecordRef = {
      worldId: key.worldId, uuid, id, documentName,
      name: typeof data.name === "string" ? data.name : documentName, parentUuid: null
    };
    return {
      checks: [],
      steps: [{ action: "create", documentName, id, uuid, parentUuid: null, data, changes: this.changesFor(null, data), affected: [], target }]
    };
  }

  async plan(operation: string, input: any): Promise<Plan> {
    if (operation === "patch") return this.planPatch(input);
    if (operation === "delete") return this.planDelete(input);
    if (operation === "create") return this.planCreate(input);
    throw new WorldError("INVALID_ARGUMENT", "Unknown mutation.");
  }

  async commit(args: any): Promise<Result[]> {
    this.commits.push({ operation: args.operation, input: args.input });
    const { operation, input, expectedPlan, receiptId, seal } = args;
    if (!this.provisioned.has(key.worldId)) throw new WorldError("AUDIT_UNAVAILABLE", "The GM must provision this user's receipt journal.");
    if (this.receipts.has(receiptId)) throw new WorldError("DUPLICATE", "A receipt already exists for this write.");
    const fresh = await this.plan(operation, input);
    if (digest(fresh) !== digest(expectedPlan)) throw new WorldError("STALE", "The mutation changed after it was planned.");
    const results: Result[] = [];
    for (const step of fresh.steps.filter(item => item.action !== "update" || item.changes.length)) {
      if (step.action === "update") {
        const doc = this.targetDoc(step.uuid);
        for (const [field, value] of Object.entries(step.data as Record<string, unknown>)) doc.data[field] = value;
        results.push({
          action: "update", target: this.meta(doc),
          changes: step.changes.map(change => ({ field: change.field, before: change.before, after: this.getField(doc, change.field) })),
          affected: []
        });
      } else if (step.action === "create") {
        const doc: Doc = {
          worldId: key.worldId, uuid: step.uuid, id: step.id, documentName: step.documentName,
          parentUuid: step.parentUuid ?? null, data: { ...(step.data as Record<string, unknown>) }
        };
        this.docs.set(doc.uuid, doc);
        results.push({
          action: "create", target: this.meta(doc),
          changes: step.changes.map(change => ({ ...change, after: this.getField(doc, change.field) })),
          affected: []
        });
      } else {
        const doc = this.targetDoc(step.uuid);
        const affected = Array.isArray(step.affected) ? step.affected : [];
        this.docs.delete(doc.uuid);
        results.push({ action: "delete", target: step.target, changes: [], affected });
      }
    }
    this.receipts.set(receiptId, seal);
    return results;
  }

  async recover(expectedPlan: Plan): Promise<Result[]> {
    for (const step of expectedPlan.steps) {
      if (step.action === "update" && !step.changes.length) continue;
      const doc = this.docs.get(step.uuid);
      if (step.action === "delete") {
        if (doc) throw new WorldError("UNKNOWN", "A deleted record is still present.");
        continue;
      }
      if (!doc) throw new WorldError("UNKNOWN", "A changed record is unavailable.");
      for (const change of step.changes) {
        if (!sameJson(this.getField(doc, change.field), change.after)) {
          throw new WorldError("UNKNOWN", "Current record values differ from the receipt. The saved change needs review.");
        }
      }
    }
    return expectedPlan.steps.filter(step => step.action !== "update" || step.changes.length).map(step => {
      const doc = this.docs.get(step.uuid);
      return {
        action: step.action, target: doc ? this.meta(doc) : step.target,
        changes: step.changes.map(change => ({
          ...change, after: doc ? this.getField(doc, change.field) : change.after
        })),
        affected: step.affected
      };
    });
  }

  async call<T>(identity: Identity, method: string, args: any = {}): Promise<T> {
    let output: unknown;
    switch (method) {
      case "status":
        output = {
          worldId: key.worldId, userId: identity.userId, worldName: "Test World", userName: "GM One",
          gm: true, fullGm: true, systemId: "pf2e", systemVersion: "8.7.2", coreVersion: "14.371"
        };
        break;
      case "plan": output = await this.plan(args.operation, args.input); break;
      case "commit": output = await this.commit(args); break;
      case "receipt": output = this.receipts.get(args.receiptId) ?? null; break;
      case "recover": output = await this.recover(args.expectedPlan); break;
      case "read": {
        const doc = this.targetDoc(args.uuid);
        output = { ...this.meta(doc), data: doc.data, children: [] };
        break;
      }
      case "provision": this.provisioned.add(key.worldId); output = true; break;
      case "auditPublish":
        for (const row of args.rows) {
          if (!this.publishedIds.has(row.id)) {
            this.publishedIds.add(row.id);
            this.published.push(row);
          }
        }
        output = args.rows.map((row: any) => row.id);
        break;
      default: throw new Error(`Unexpected world method ${method}`);
    }
    return output as T;
  }
}

const cleanups: (() => void)[] = [];

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "foundry-undo-tools-"));
  const store = new Store(directory);
  const world = new UndoWorld();
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    try { store.close(); } finally { rmSync(directory, { recursive: true, force: true }); }
  };
  cleanups.push(cleanup);
  return { store, world, cleanup };
}

function rulePolicy(tools: string[]): ToolPolicy {
  return parseToolPolicy(JSON.stringify({ identities: [{ worldId: key.worldId, userId: key.userId, tools }] }));
}

async function openTools(state: ReturnType<typeof fixture>, options: { profile?: ToolProfile; policy?: ToolPolicy } = {}) {
  const server = buildTools(new Engine(state.store, state.world), key, undefined, "https://mcp.example", options.profile, options.policy ?? loadToolPolicy({}));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "undo-tools-test", version: "1.0.0" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    }
  };
}

test.afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

test("MCP exposes typed undo tools with required sealed confirmation and fresh request ID", async () => {
  const state = fixture();
  const session = await openTools(state);
  try {
    const { tools } = await session.client.listTools();
    const preview = tools.find(tool => tool.name === "preview_undo");
    const undo = tools.find(tool => tool.name === "undo_change_set");
    assert.ok(preview);
    assert.ok(undo);
    assert.equal(preview.annotations?.readOnlyHint, true);
    assert.equal(undo.annotations?.readOnlyHint, false);
    assert.equal(undo.annotations?.destructiveHint, true);
    assert.deepEqual(preview.inputSchema.required, ["sourceRequestId"]);
    assert.deepEqual([...(undo.inputSchema.required ?? [])].sort(), ["confirmation", "requestId", "sourceRequestId"]);
    assert.match(JSON.stringify(undo.inputSchema), /\[0-9a-f\]\{64\}/);
    assert.ok(preview.outputSchema);
    assert.ok(undo.outputSchema);

    const missingConfirmation = await session.client.callTool({
      name: "undo_change_set",
      arguments: { sourceRequestId: "source-id-123", requestId: "undo-id-123" }
    });
    assert.equal(missingConfirmation.isError, true);
    const malformedConfirmation = await session.client.callTool({
      name: "undo_change_set",
      arguments: { sourceRequestId: "source-id-123", confirmation: "not-sealed", requestId: "undo-id-123" }
    });
    assert.equal(malformedConfirmation.isError, true);
    assert.equal(state.world.commits.length, 0);
  } finally {
    await session.close();
    state.cleanup();
  }
});

test("MCP preview_undo and undo_change_set restore a patch, reject stale input, and replay safely", async () => {
  const state = fixture();
  const world = state.world;
  const doc = world.addDoc("JournalEntry", "journalA", { name: "Alpha", "text.content": "old A" });
  const session = await openTools(state);
  try {
    const source = await session.client.callTool({
      name: "patch_record",
      arguments: {
        requestId: "mcp-source-patch-1", uuid: doc.uuid, expectedRevision: world.revision(doc),
        patch: { "text.content": "SECRET-PATCH" }
      }
    });
    assert.equal(source.isError, undefined);
    assert.equal(source.structuredContent?.result.steps[0].state, "confirmed");
    assert.equal(world.getField(doc, "text.content"), "SECRET-PATCH");

    const preview = await session.client.callTool({ name: "preview_undo", arguments: { sourceRequestId: "mcp-source-patch-1" } });
    const result = preview.structuredContent?.result;
    assert.equal(preview.isError, undefined);
    assert.equal(result.undoable, true);
    assert.match(result.confirmation, /^[0-9a-f]{64}$/);
    assert.equal(result.operations.length, 1);
    assert.equal(result.operations[0].operation, "patch");
    assert.equal(result.operations[0].targetUuid, doc.uuid);
    assert.deepEqual(result.operations[0].fields, ["text.content"]);
    const previewText = JSON.stringify(preview);
    assert.equal(previewText.includes("SECRET-PATCH"), false);
    assert.equal(previewText.includes("old A"), false);

    const commitsBefore = world.commits.length;
    const stale = await session.client.callTool({
      name: "undo_change_set",
      arguments: { sourceRequestId: "mcp-source-patch-1", confirmation: "a".repeat(64), requestId: "mcp-undo-stale-1" }
    });
    assert.equal(stale.isError, true);
    assert.equal(stale.structuredContent?.error?.code, "STALE");
    assert.equal(world.commits.length, commitsBefore);
    assert.equal(world.getField(doc, "text.content"), "SECRET-PATCH");

    const reusedSource = await session.client.callTool({
      name: "undo_change_set",
      arguments: { sourceRequestId: "mcp-source-patch-1", confirmation: result.confirmation, requestId: "mcp-source-patch-1" }
    });
    assert.equal(reusedSource.isError, true);
    assert.equal(reusedSource.structuredContent?.error?.code, "REQUEST_ID_REUSED");
    assert.equal(world.commits.length, commitsBefore);

    const undone = await session.client.callTool({
      name: "undo_change_set",
      arguments: { sourceRequestId: "mcp-source-patch-1", confirmation: result.confirmation, requestId: "mcp-undo-ok-1" }
    });
    assert.equal(undone.isError, undefined);
    assert.equal(undone.structuredContent?.result.requestId, "mcp-undo-ok-1");
    assert.equal(undone.structuredContent?.result.steps[0].state, "confirmed");
    assert.equal(undone.structuredContent?.result.steps[0].operation, "patch");
    assert.equal(undone.structuredContent?.result.steps[0].changes[0].action, "update");
    assert.equal(world.getField(doc, "text.content"), "old A");
    assert.equal(world.commits.length, commitsBefore + 1);

    const replay = await session.client.callTool({
      name: "undo_change_set",
      arguments: { sourceRequestId: "mcp-source-patch-1", confirmation: result.confirmation, requestId: "mcp-undo-ok-1" }
    });
    assert.equal(replay.isError, undefined);
    assert.equal(replay.structuredContent?.result.steps[0].state, "confirmed");
    assert.equal(world.commits.length, commitsBefore + 1);
    const status = await session.client.callTool({ name: "request_status", arguments: { requestId: "mcp-undo-ok-1" } });
    assert.equal(status.structuredContent?.result.steps[0].state, "confirmed");
    assert.equal(world.published.filter(row => row.requestId === "mcp-undo-ok-1").length, 1);

    const afterUndo = await session.client.callTool({ name: "preview_undo", arguments: { sourceRequestId: "mcp-source-patch-1" } });
    assert.equal(afterUndo.structuredContent?.result.undoable, false);
    assert.equal(afterUndo.structuredContent?.result.confirmation, undefined);
    assert.ok(afterUndo.structuredContent?.result.reasons.some((item: any) => item.code === "UNDO_DIVERGENT"));
  } finally {
    await session.close();
    state.cleanup();
  }
});

test("MCP undo of a creation requires delete_record permission before committing", async () => {
  const state = fixture();
  const world = state.world;
  const restricted = await openTools(state, {
    policy: rulePolicy(["world_status", "create_record", "preview_undo", "undo_change_set"])
  });
  let confirmation = "";
  let journalUuid = "";
  let commitsBefore = 0;
  try {
    const created = await restricted.client.callTool({
      name: "create_record",
      arguments: { requestId: "mcp-create-source-1", family: "journal", data: { name: "Created Journal" } }
    });
    assert.equal(created.structuredContent?.result.steps[0].state, "confirmed");
    const journal = [...world.docs.values()].find(doc => doc.documentName === "JournalEntry");
    assert.ok(journal);
    journalUuid = journal.uuid;
    const preview = await restricted.client.callTool({ name: "preview_undo", arguments: { sourceRequestId: "mcp-create-source-1" } });
    assert.equal(preview.structuredContent?.result.undoable, true);
    assert.equal(preview.structuredContent?.result.operations[0].operation, "delete");
    assert.deepEqual(preview.structuredContent?.result.operations[0].fields, []);
    confirmation = preview.structuredContent?.result.confirmation;

    commitsBefore = world.commits.length;
    const denied = await restricted.client.callTool({
      name: "undo_change_set",
      arguments: { sourceRequestId: "mcp-create-source-1", confirmation, requestId: "mcp-undo-create-1" }
    });
    assert.equal(denied.isError, true);
    assert.equal(denied.structuredContent?.error?.code, "FORBIDDEN");
    assert.match(denied.structuredContent?.error?.message ?? "", /delete_record/);
    assert.equal(world.commits.length, commitsBefore);
    assert.ok(world.docs.has(journalUuid));
  } finally {
    await restricted.close();
  }

  const allowed = await openTools(state, {
    policy: rulePolicy(["world_status", "create_record", "delete_record", "preview_undo", "undo_change_set"])
  });
  try {
    const undone = await allowed.client.callTool({
      name: "undo_change_set",
      arguments: { sourceRequestId: "mcp-create-source-1", confirmation, requestId: "mcp-undo-create-1" }
    });
    assert.equal(undone.isError, undefined);
    assert.equal(undone.structuredContent?.result.steps[0].state, "confirmed");
    assert.equal(undone.structuredContent?.result.steps[0].operation, "delete");
    assert.equal(world.docs.has(journalUuid), false);
    assert.equal(world.commits.length, commitsBefore + 1);
  } finally {
    await allowed.close();
    state.cleanup();
  }
});

test("MCP undo denies an inverse patch when patch_record is not allowed", async () => {
  const state = fixture();
  const world = state.world;
  const doc = world.addDoc("JournalEntry", "policyTarget", { name: "Before" });
  const full = await openTools(state);
  try {
    const source = await full.client.callTool({
      name: "patch_record",
      arguments: { requestId: "mcp-policy-source", uuid: doc.uuid, expectedRevision: world.revision(doc), patch: { name: "After" } }
    });
    assert.equal(source.structuredContent?.result.steps[0].state, "confirmed");
  } finally {
    await full.close();
  }

  const restricted = await openTools(state, {
    policy: rulePolicy(["world_status", "delete_record", "preview_undo", "undo_change_set"])
  });
  try {
    const preview = await restricted.client.callTool({ name: "preview_undo", arguments: { sourceRequestId: "mcp-policy-source" } });
    assert.equal(preview.structuredContent?.result.undoable, true);
    const commitsBefore = world.commits.length;
    const denied = await restricted.client.callTool({
      name: "undo_change_set",
      arguments: {
        sourceRequestId: "mcp-policy-source",
        confirmation: preview.structuredContent?.result.confirmation,
        requestId: "mcp-policy-undo"
      }
    });
    assert.equal(denied.isError, true);
    assert.equal(denied.structuredContent?.error?.code, "FORBIDDEN");
    assert.match(denied.structuredContent?.error?.message ?? "", /patch_record/);
    assert.equal(world.commits.length, commitsBefore);
    assert.equal(world.getField(doc, "name"), "After");
  } finally {
    await restricted.close();
    state.cleanup();
  }
});

test("MCP undo authorizes the managed connection for each inverse operation on execution and replay", async () => {
  const state = fixture();
  const world = state.world;
  const doc = world.addDoc("JournalEntry", "managedTarget", { name: "Before" });
  const authorized: unknown[] = [];
  let rejectInverse = "";
  const profile: ToolProfile = {
    assets: false, player: false,
    async authorize(args) {
      authorized.push(args);
      if (rejectInverse && isRecord(args) && args.tool === rejectInverse) {
        throw new WorldError("FORBIDDEN", "The managed connection is no longer authorized.");
      }
    }
  };
  const policy = rulePolicy(["world_status", "request_status", "patch_record", "delete_record", "preview_undo", "undo_change_set"]);
  const session = await openTools(state, { profile, policy });
  try {
    const source = await session.client.callTool({
      name: "patch_record",
      arguments: { requestId: "mcp-managed-source", uuid: doc.uuid, expectedRevision: world.revision(doc), patch: { name: "After-MANAGED" } }
    });
    assert.equal(source.isError, undefined);
    authorized.length = 0;
    const preview = await session.client.callTool({ name: "preview_undo", arguments: { sourceRequestId: "mcp-managed-source" } });
    assert.equal(preview.structuredContent?.result.undoable, true);
    assert.equal(authorized.length, 1);

    authorized.length = 0;
    const commitsBefore = world.commits.length;
    rejectInverse = "patch_record";
    const denied = await session.client.callTool({
      name: "undo_change_set",
      arguments: {
        sourceRequestId: "mcp-managed-source",
        confirmation: preview.structuredContent?.result.confirmation,
        requestId: "mcp-managed-undo"
      }
    });
    assert.equal(denied.isError, true);
    assert.equal(denied.structuredContent?.error?.code, "FORBIDDEN");
    assert.equal(world.commits.length, commitsBefore);
    assert.equal(world.getField(doc, "name"), "After-MANAGED");
    const descriptors = authorized.filter(args => isRecord(args) && "tool" in args);
    assert.deepEqual(descriptors, [{
      tool: "patch_record", sourceRequestId: "mcp-managed-source", operation: "patch",
      targetUuid: doc.uuid, fields: ["name"]
    }]);
    assert.equal(JSON.stringify(authorized).includes("After-MANAGED"), false);

    rejectInverse = "";
    authorized.length = 0;
    const undone = await session.client.callTool({
      name: "undo_change_set",
      arguments: {
        sourceRequestId: "mcp-managed-source",
        confirmation: preview.structuredContent?.result.confirmation,
        requestId: "mcp-managed-undo"
      }
    });
    assert.equal(undone.isError, undefined);
    assert.equal(undone.structuredContent?.result.steps[0].state, "confirmed");
    assert.equal(world.getField(doc, "name"), "Before");
    assert.equal(world.commits.length, commitsBefore + 1);
    assert.equal(authorized.filter(args => isRecord(args) && "tool" in args).length, 1);

    authorized.length = 0;
    rejectInverse = "patch_record";
    const replayDenied = await session.client.callTool({
      name: "undo_change_set",
      arguments: {
        sourceRequestId: "mcp-managed-source",
        confirmation: preview.structuredContent?.result.confirmation,
        requestId: "mcp-managed-undo"
      }
    });
    assert.equal(replayDenied.isError, true);
    assert.equal(replayDenied.structuredContent?.error?.code, "FORBIDDEN");
    assert.equal(world.commits.length, commitsBefore + 1);
    assert.equal(authorized.filter(args => isRecord(args) && "tool" in args).length, 1);

    rejectInverse = "";
    authorized.length = 0;
    const replay = await session.client.callTool({
      name: "undo_change_set",
      arguments: {
        sourceRequestId: "mcp-managed-source",
        confirmation: preview.structuredContent?.result.confirmation,
        requestId: "mcp-managed-undo"
      }
    });
    assert.equal(replay.isError, undefined);
    assert.equal(replay.structuredContent?.result.steps[0].state, "confirmed");
    assert.equal(world.commits.length, commitsBefore + 1);
    assert.equal(authorized.filter(args => isRecord(args) && "tool" in args).length, 1);
    const status = await session.client.callTool({ name: "request_status", arguments: { requestId: "mcp-managed-undo" } });
    assert.equal(status.structuredContent?.result?.steps?.[0]?.state, "confirmed", JSON.stringify(status));
  } finally {
    await session.close();
    state.cleanup();
  }
});
