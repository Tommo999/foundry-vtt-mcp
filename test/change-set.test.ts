import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { Engine } from "../service/engine.ts";
import { WorldError, type World } from "../service/foundry.ts";
import { digest, Store, type Identity, type Plan, type RecordRef, type Request, type Result, type Step } from "../service/storage.ts";

const key: Identity = { worldId: "world", userId: "FoundryGMUser001" };
const other: Identity = { worldId: "world", userId: "FoundryGMUser002" };
const cleanups: (() => void)[] = [];
const FAMILY_DOCUMENTS: Record<string, string> = {
  journal: "JournalEntry", journal_page: "JournalEntryPage", folder: "Folder", actor: "Actor",
  item: "Item", spell: "Item", macro: "Macro", scene: "Scene", token: "Token"
};

type Doc = {
  worldId: string; uuid: string; id: string; documentName: string; parentUuid: string | null;
  data: Record<string, unknown>;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function sameJson(left: unknown, right: unknown) {
  if (left === undefined || right === undefined) return left === right;
  return digest(left) === digest(right);
}

class ChangeWorld implements World {
  docs = new Map<string, Doc>();
  hidden = new Set<string>();
  deniedUpdate = new Set<string>();
  deniedDelete = new Set<string>();
  provisioned = new Set<string>();
  receipts = new Map<string, string>();
  receiptUnavailable = false;
  published: any[] = [];
  publishedIds = new Set<string>();
  commits: { operation: string; input: any }[] = [];
  planCalls: { operation: string; input: any }[] = [];
  recoveries = 0;
  loseCommitResponse = false;

  auditGm(worldId: string) { return worldId === key.worldId ? key : undefined; }
  worlds() { return [key.worldId]; }
  identities() { return [key.userId, other.userId]; }

  addDoc(documentName: string, id: string, data: Record<string, unknown>, parentUuid: string | null = null) {
    const parent = parentUuid ? this.docs.get(parentUuid) : undefined;
    const uuid = parent ? `${parent.uuid}.${documentName}.${id}` : `${documentName}.${id}`;
    const doc: Doc = { worldId: key.worldId, uuid, id, documentName, parentUuid: parent?.uuid ?? null, data: { ...data } };
    this.docs.set(uuid, doc);
    return doc;
  }

  editDoc(uuid: string, field: string, value: unknown) {
    const doc = this.docs.get(uuid);
    if (!doc) throw new Error(`Missing doc ${uuid}`);
    doc.data[field] = value;
  }

  removeDoc(uuid: string) {
    const doc = this.docs.get(uuid);
    if (!doc) return;
    for (const part of this.tree(doc)) this.docs.delete(part.uuid);
  }

  tree(doc: Doc): Doc[] {
    const out = [doc];
    for (const child of [...this.docs.values()].filter(item => item.parentUuid === doc.uuid)) out.push(...this.tree(child));
    return out;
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
    for (const [key, value] of Object.entries(data)) {
      const path = prefix ? `${prefix}.${key}` : key;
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

  targetDoc(uuid: unknown, missingOkay = false): Doc | null {
    const doc = typeof uuid === "string" ? this.docs.get(uuid) : undefined;
    if (doc && !this.hidden.has(doc.uuid)) return doc;
    if (missingOkay) return null;
    throw new WorldError("NOT_FOUND", "The record is unavailable to this Foundry user.");
  }

  changesFor(doc: Doc | null, flat: Record<string, unknown>) {
    return Object.entries(flat).map(([field, after]) => ({
      field, before: doc ? this.getField(doc, field) : null, after
    })).filter(change => !doc || !sameJson(change.before, change.after));
  }

  planPatch(input: any): Plan {
    const doc = this.targetDoc(input.uuid)!;
    if (this.deniedUpdate.has(doc.uuid)) throw new WorldError("FORBIDDEN", "This Foundry user cannot modify that record.");
    if (typeof input.expectedRevision !== "string" || this.revision(doc) !== input.expectedRevision) {
      throw new WorldError("STALE", "This record changed. Read it again before writing.");
    }
    if (!isRecord(input.patch)) throw new WorldError("INVALID_ARGUMENT", "Patch is invalid.");
    const flat = this.flatten(input.patch);
    for (const field of Object.keys(flat)) {
      const root = field.split(".")[0];
      if (!field || field.split(".").some(segment => !segment || ["__proto__", "prototype", "constructor"].includes(segment)) ||
          root === "type" || (doc.documentName === "Item" && /^system\.location(\.|$)/.test(field))) {
        throw new WorldError("INVALID_ARGUMENT", `Field ${field} is unavailable for this operation.`);
      }
    }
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
    const doc = this.targetDoc(input.uuid)!;
    if (this.deniedDelete.has(doc.uuid)) throw new WorldError("FORBIDDEN", "This Foundry user cannot delete that record.");
    if (typeof input.expectedRevision === "string" && this.revision(doc) !== input.expectedRevision) {
      throw new WorldError("STALE", "This record changed. Read it again before writing.");
    }
    const all = this.tree(doc);
    if (all.some(part => this.hidden.has(part.uuid))) {
      throw new WorldError("FORBIDDEN", "The full impact of this deletion is unavailable.");
    }
    if (doc.documentName === "Folder" && all.length > 1) {
      throw new WorldError("INVALID_ARGUMENT", "Move the folder contents out before deleting the folder.");
    }
    return {
      checks: all.map(part => ({ uuid: part.uuid, revision: this.revision(part) })),
      steps: [{
        action: "delete", documentName: doc.documentName, id: doc.id, uuid: doc.uuid, parentUuid: doc.parentUuid,
        data: null, changes: [], affected: all.map(part => this.meta(part)), target: this.meta(doc)
      }]
    };
  }

  planCreate(input: any): Plan {
    const documentName = FAMILY_DOCUMENTS[String(input.family)];
    if (!documentName) throw new WorldError("INVALID_ARGUMENT", "Select a supported document type.");
    const parent = input.parentUuid ? this.targetDoc(input.parentUuid) : null;
    if (parent && this.deniedUpdate.has(parent.uuid)) throw new WorldError("FORBIDDEN", "This Foundry user cannot modify that record.");
    const id = String(input.id ?? "generated");
    const uuid = parent ? `${parent.uuid}.${documentName}.${id}` : `${documentName}.${id}`;
    const data = this.flatten(input.data);
    const target: RecordRef = {
      worldId: key.worldId, uuid, id, documentName,
      name: typeof data.name === "string" ? data.name : documentName, parentUuid: parent?.uuid ?? null
    };
    return {
      checks: parent ? [{ uuid: parent.uuid, revision: this.revision(parent) }] : [],
      steps: [{
        action: "create", documentName, id, uuid, parentUuid: parent?.uuid ?? null, data,
        changes: this.changesFor(null, data), affected: [], target
      }]
    };
  }

  async plan(operation: string, input: any): Promise<Plan> {
    this.planCalls.push({ operation, input });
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
    for (const check of fresh.checks) {
      const doc = this.targetDoc(check.uuid);
      if (this.revision(doc) !== check.revision) throw new WorldError("STALE", "This record changed. Read it again before writing.");
    }
    const results: Result[] = [];
    for (const step of fresh.steps.filter(item => item.action !== "update" || item.changes.length)) {
      if (step.action === "update") {
        const doc = this.targetDoc(step.uuid)!;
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
        const doc = this.targetDoc(step.uuid)!;
        const affected = Array.isArray(step.affected) ? step.affected : [];
        for (const part of this.tree(doc)) this.docs.delete(part.uuid);
        results.push({ action: "delete", target: step.target, changes: [], affected });
      }
    }
    this.receipts.set(receiptId, seal);
    if (this.loseCommitResponse) {
      this.loseCommitResponse = false;
      throw new WorldError("SESSION_LOST", "Disconnected after saving.");
    }
    return results;
  }

  async recover(expectedPlan: Plan): Promise<Result[]> {
    this.recoveries++;
    for (const step of expectedPlan.steps) {
      if (step.action === "update" && !step.changes.length) continue;
      const doc = this.targetDoc(step.uuid, true);
      if (step.action === "delete") {
        if (doc) throw new WorldError("UNKNOWN", "A deleted record is still present.");
        for (const affected of step.affected ?? []) {
          if (this.targetDoc(affected.uuid, true)) throw new WorldError("UNKNOWN", "An affected deleted record is still present.");
        }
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
      const doc = this.targetDoc(step.uuid, true);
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
          worldId: key.worldId, userId: identity.userId, worldName: "Test World",
          userName: identity.userId === key.userId ? "GM One" : "GM Two", gm: true, fullGm: true,
          systemId: "pf2e", systemVersion: "8.7.2", coreVersion: "14.371"
        };
        break;
      case "plan": output = await this.plan(args.operation, args.input); break;
      case "commit": output = await this.commit(args); break;
      case "receipt":
        if (this.receiptUnavailable) throw new WorldError("AUDIT_UNAVAILABLE", "Receipt journal missing.");
        output = this.receipts.get(args.receiptId) ?? null;
        break;
      case "recover": output = await this.recover(args.expectedPlan); break;
      case "read": {
        const doc = this.targetDoc(args.uuid)!;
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

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "foundry-change-set-"));
  let store = new Store(directory);
  const world = new ChangeWorld();
  const make = () => new Engine(store, world);
  cleanups.push(() => {
    try { store.close(); } finally { rmSync(directory, { recursive: true, force: true }); }
  });
  return { world, make, reopen: () => { store.close(); store = new Store(directory); }, get store() { return store; } };
}

afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

const patchMutation = (uuid: string, expectedRevision: string, patch: Record<string, unknown>) => ({
  operation: "patch", input: { uuid, expectedRevision, patch }
});

async function rejectsCode(promise: Promise<unknown>, code: string) {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof WorldError);
    assert.equal(error.code, code);
    return true;
  });
}

test("preview reports reversed inverse operations and undo restores updates once with audit", async () => {
  const state = fixture();
  const engine = state.make();
  const world = state.world;
  const alpha = world.addDoc("JournalEntry", "journalA", { name: "Alpha", "text.content": "old A" });
  const beta = world.addDoc("JournalEntry", "journalB", { name: "Beta", "text.content": "old B" });
  const outcome = await engine.mutate(key, "source-update", [
    patchMutation(alpha.uuid, world.revision(alpha), { name: "Alpha 2", "text.content": "SECRET-ALPHA" }),
    patchMutation(beta.uuid, world.revision(beta), { name: "Beta 2", "text.content": "SECRET-BETA" })
  ]);
  assert.deepEqual(outcome.steps.map(step => step.state), ["confirmed", "confirmed"]);

  const preview = await engine.previewUndo(key, "source-update");
  assert.equal(preview.undoable, true);
  assert.deepEqual(preview.reasons, []);
  assert.match(preview.confirmation ?? "", /^[0-9a-f]{64}$/);
  assert.deepEqual(preview.targets.map(target => target.uuid), [alpha.uuid, beta.uuid]);
  assert.deepEqual(preview.operations.map(operation => operation.targetUuid), [beta.uuid, alpha.uuid]);
  assert.deepEqual(preview.operations.map(operation => operation.operation), ["patch", "patch"]);
  assert.deepEqual(preview.operations[0].fields.sort(), ["name", "text.content"]);
  const previewText = JSON.stringify(preview);
  assert.equal(previewText.includes("SECRET-ALPHA"), false);
  assert.equal(previewText.includes("SECRET-BETA"), false);
  assert.equal(previewText.includes("old A"), false);
  assert.equal("changes" in (preview.operations[0] as any), false);

  const commitsBefore = world.commits.length;
  await rejectsCode(engine.undo(key, "source-update", "undo-stale", "a".repeat(64)), "STALE");
  assert.equal(world.commits.length, commitsBefore);
  assert.equal(state.store.get(key, "undo-stale"), undefined);
  const undoOutcome = await engine.undo(key, "source-update", "undo-update", preview.confirmation!);
  assert.deepEqual(undoOutcome.steps.map(step => step.state), ["confirmed", "confirmed"]);
  assert.equal(world.commits.length, commitsBefore + 2);
  assert.deepEqual(world.commits.slice(commitsBefore).map(commit => commit.input.uuid), [beta.uuid, alpha.uuid]);
  assert.equal(world.getField(alpha, "name"), "Alpha");
  assert.equal(world.getField(alpha, "text.content"), "old A");
  assert.equal(world.getField(beta, "name"), "Beta");
  assert.equal(world.getField(beta, "text.content"), "old B");
  const undoRows = world.published.filter(row => row.requestId === "undo-update");
  assert.equal(undoRows.length, 2);
  assert.ok(undoRows.every(row => row.action === "update"));

  const afterUndo = await engine.previewUndo(key, "source-update");
  assert.equal(afterUndo.undoable, false);
  assert.equal(afterUndo.confirmation, undefined);
  assert.ok(afterUndo.reasons.some(item => item.code === "UNDO_DIVERGENT"));

  const replay = await engine.undo(key, "source-update", "undo-update", preview.confirmation!);
  assert.deepEqual(replay.steps.map(step => step.state), ["confirmed", "confirmed"]);
  assert.equal(world.commits.length, commitsBefore + 2);
  assert.equal(world.published.filter(row => row.requestId === "undo-update").length, 2);
  assert.equal((await engine.requestStatus(key, "undo-update")).steps[0].state, "confirmed");
});

test("undo creation deletes a childless unchanged record and fails closed on dependencies", async () => {
  const state = fixture();
  const engine = state.make();
  const world = state.world;
  const created = await engine.mutate(key, "create-one", [{ operation: "create", input: { family: "journal", data: { name: "Created Journal" } } }]);
  assert.equal(created.steps[0].state, "confirmed");
  const journal = [...world.docs.values()].find(doc => doc.documentName === "JournalEntry")!;
  assert.ok(journal);
  const createdRevision = world.revision(journal);

  const preview = await engine.previewUndo(key, "create-one");
  assert.equal(preview.undoable, true);
  assert.deepEqual(preview.operations.map(operation => ({
    operation: operation.operation, sourceAction: operation.sourceAction, targetUuid: operation.targetUuid, fields: operation.fields
  })), [{ operation: "delete", sourceAction: "create", targetUuid: journal.uuid, fields: [] }]);
  const commitsBefore = world.commits.length;
  const undone = await engine.undo(key, "create-one", "undo-create-one", preview.confirmation!);
  assert.equal(undone.steps[0].state, "confirmed");
  assert.equal(world.docs.has(journal.uuid), false);
  assert.equal(world.commits.length, commitsBefore + 1);
  assert.equal(world.commits.at(-1)!.input.expectedRevision, createdRevision);
  assert.ok(world.published.some(row => row.requestId === "undo-create-one" && row.action === "delete"));
  const again = await engine.previewUndo(key, "create-one");
  assert.equal(again.undoable, false);
  assert.equal(again.confirmation, undefined);
  assert.ok(again.reasons.some(item => item.code === "UNDO_DIVERGENT"));

  const second = await engine.mutate(key, "create-two", [{ operation: "create", input: { family: "journal", data: { name: "Parent Journal" } } }]);
  assert.equal(second.steps[0].state, "confirmed");
  const parent = [...world.docs.values()].find(doc => doc.data.name === "Parent Journal")!;
  const beforeChild = await engine.previewUndo(key, "create-two");
  assert.equal(beforeChild.undoable, true);
  const child = world.addDoc("JournalEntryPage", "page1", { name: "Child Secret", "text.content": "CHILD-CONTENT" }, parent.uuid);
  const commitsAtConflict = world.commits.length;
  await rejectsCode(engine.undo(key, "create-two", "undo-create-two", beforeChild.confirmation!), "UNDO_DEPENDENCIES");
  assert.equal(world.commits.length, commitsAtConflict);
  assert.equal(state.store.get(key, "undo-create-two"), undefined);
  assert.ok(world.docs.has(parent.uuid));
  assert.ok(world.docs.has(child.uuid));

  const blocked = await engine.previewUndo(key, "create-two");
  assert.equal(blocked.undoable, false);
  assert.equal(blocked.confirmation, undefined);
  assert.ok(blocked.reasons.some(item => item.code === "UNDO_DEPENDENCIES"));
  const blockedText = JSON.stringify(blocked);
  assert.equal(blockedText.includes("Child Secret"), false);
  assert.equal(blockedText.includes("CHILD-CONTENT"), false);
  assert.equal(blockedText.includes(child.uuid), false);

  world.hidden.add(child.uuid);
  const hiddenPart = await engine.previewUndo(key, "create-two");
  assert.equal(hiddenPart.undoable, false);
  assert.equal(hiddenPart.confirmation, undefined);
  assert.ok(hiddenPart.reasons.some(item => item.code === "FORBIDDEN"));
  const hiddenText = JSON.stringify(hiddenPart);
  assert.equal(hiddenText.includes("Child Secret"), false);
  assert.equal(hiddenText.includes(child.uuid), false);

  world.hidden.delete(child.uuid);
  world.removeDoc(child.uuid);
  const cleared = await engine.previewUndo(key, "create-two");
  assert.equal(cleared.undoable, true);
  const finalUndo = await engine.undo(key, "create-two", "undo-create-two-fresh", cleared.confirmation!);
  assert.equal(finalUndo.steps[0].state, "confirmed");
  assert.equal(world.docs.has(parent.uuid), false);
});

test("a native edit after preview blocks undo at execution and at the next preview", async () => {
  const state = fixture();
  const engine = state.make();
  const world = state.world;
  const doc = world.addDoc("JournalEntry", "conflict", { name: "Before" });
  await engine.mutate(key, "source-conflict", [patchMutation(doc.uuid, world.revision(doc), { name: "After" })]);
  const preview = await engine.previewUndo(key, "source-conflict");
  assert.equal(preview.undoable, true);

  world.editDoc(doc.uuid, "name", "Native Edit");
  const commitsBefore = world.commits.length;
  await rejectsCode(engine.undo(key, "source-conflict", "undo-conflict", preview.confirmation!), "UNDO_DIVERGENT");
  assert.equal(world.commits.length, commitsBefore);
  assert.equal(state.store.get(key, "undo-conflict"), undefined);
  assert.equal(world.getField(doc, "name"), "Native Edit");

  const next = await engine.previewUndo(key, "source-conflict");
  assert.equal(next.undoable, false);
  assert.equal(next.confirmation, undefined);
  assert.ok(next.reasons.some(item => item.code === "UNDO_DIVERGENT"));
});

test("receipt-only recovery fails closed while state-verified receipt loss stays undoable", async () => {
  const state = fixture();
  const engine = state.make();
  const world = state.world;
  const doc = world.addDoc("JournalEntry", "receipt-only", { name: "Before" });
  world.loseCommitResponse = true;
  const initial = await engine.mutate(key, "source-receipt-only", [patchMutation(doc.uuid, world.revision(doc), { name: "After" })]);
  assert.equal(initial.steps[0].state, "unknown");
  world.editDoc(doc.uuid, "name", "Diverged");
  const status = await engine.requestStatus(key, "source-receipt-only");
  assert.equal(status.steps[0].state, "confirmed");
  assert.equal(status.steps[0].changes[0].verification, "receipt");
  assert.equal(state.store.get(key, "source-receipt-only")?.steps[0].results?.[0].verification, "receipt");
  const preview = await engine.previewUndo(key, "source-receipt-only");
  assert.equal(preview.undoable, false);
  assert.ok(preview.reasons.some(item => item.code === "UNDO_VERIFICATION_MISSING"));
  const commitsBefore = world.commits.length;
  await rejectsCode(engine.undo(key, "source-receipt-only", "undo-receipt-only", "a".repeat(64)), "UNDO_VERIFICATION_MISSING");
  assert.equal(world.commits.length, commitsBefore);

  const second = world.addDoc("JournalEntry", "state-verified", { name: "Before" });
  world.loseCommitResponse = true;
  await engine.mutate(key, "source-state-verified", [patchMutation(second.uuid, world.revision(second), { name: "After" })]);
  for (const receiptId of [...world.receipts.keys()]) {
    const source = state.store.get(key, "source-state-verified");
    if (source?.steps[0].receiptId === receiptId) world.receipts.delete(receiptId);
  }
  const recovered = await engine.requestStatus(key, "source-state-verified");
  assert.equal(recovered.steps[0].state, "confirmed");
  assert.equal(recovered.steps[0].changes[0].verification, "state");
  const verifiedPreview = await engine.previewUndo(key, "source-state-verified");
  assert.equal(verifiedPreview.undoable, true);
  const undone = await engine.undo(key, "source-state-verified", "undo-state-verified", verifiedPreview.confirmation!);
  assert.equal(undone.steps[0].state, "confirmed");
  assert.equal(world.getField(second, "name"), "Before");
});

test("undo fails closed for unsupported, incomplete, ambiguous, and revoked permissions", async () => {
  const state = fixture();
  const engine = state.make();
  const world = state.world;

  const doomed = world.addDoc("JournalEntry", "doomed", { name: "Delete Me" });
  const deletionPreview = await engine.preview(key, doomed.uuid);
  const deleted = await engine.mutate(key, "source-delete", [{
    operation: "delete", input: { uuid: doomed.uuid, confirmation: deletionPreview.confirmation }
  }]);
  assert.equal(deleted.steps[0].state, "confirmed");
  const deleteUndo = await engine.previewUndo(key, "source-delete");
  assert.equal(deleteUndo.undoable, false);
  assert.ok(deleteUndo.reasons.some(item => item.code === "UNDO_UNSUPPORTED"));
  await rejectsCode(engine.undo(key, "source-delete", "undo-delete", "a".repeat(64)), "UNDO_UNSUPPORTED");
  assert.equal(world.docs.has(doomed.uuid), false);

  const first = world.addDoc("JournalEntry", "partial-one", { name: "One" });
  const denied = world.addDoc("JournalEntry", "partial-two", { name: "Two" });
  world.deniedUpdate.add(denied.uuid);
  const partial = await engine.mutate(key, "source-partial", [
    patchMutation(first.uuid, world.revision(first), { name: "One changed" }),
    patchMutation(denied.uuid, world.revision(denied), { name: "Two changed" })
  ]);
  assert.deepEqual(partial.steps.map(step => step.state), ["confirmed", "rejected"]);
  const incompletePreview = await engine.previewUndo(key, "source-partial");
  assert.equal(incompletePreview.undoable, false);
  assert.ok(incompletePreview.reasons.some(item => item.code === "UNDO_INCOMPLETE"));
  await rejectsCode(engine.undo(key, "source-partial", "undo-partial", "a".repeat(64)), "UNDO_INCOMPLETE");

  const ambiguousDoc = world.addDoc("JournalEntry", "ambiguous", { name: "Third" });
  const target = {
    worldId: key.worldId, uuid: ambiguousDoc.uuid, id: ambiguousDoc.id,
    name: "Third", parentUuid: null, documentName: "JournalEntry"
  };
  state.store.add({
    ...key, requestId: "source-ambiguous", hash: "seeded",
    steps: [
      {
        state: "confirmed", operation: "patch", input: { uuid: ambiguousDoc.uuid },
        results: [{
          action: "update", target: { ...target, revision: "1111111111111111" },
          changes: [{ field: "name", before: "First", after: "Second" }], affected: []
        }]
      },
      {
        state: "confirmed", operation: "patch", input: { uuid: ambiguousDoc.uuid },
        results: [{
          action: "update", target: { ...target, revision: "2222222222222222" },
          changes: [{ field: "name", before: "Second", after: "Third" }], affected: []
        }]
      }
    ]
  });
  const ambiguousPreview = await engine.previewUndo(key, "source-ambiguous");
  assert.equal(ambiguousPreview.undoable, false);
  assert.ok(ambiguousPreview.reasons.some(item => item.code === "UNDO_AMBIGUOUS"));
  await rejectsCode(engine.undo(key, "source-ambiguous", "undo-ambiguous", "a".repeat(64)), "UNDO_AMBIGUOUS");

  const secured = world.addDoc("JournalEntry", "secured", { name: "Guarded" });
  await engine.mutate(key, "source-permission", [patchMutation(secured.uuid, world.revision(secured), { name: "Guarded changed" })]);
  const permissionPreview = await engine.previewUndo(key, "source-permission");
  assert.equal(permissionPreview.undoable, true);
  world.deniedUpdate.add(secured.uuid);
  const commitsBefore = world.commits.length;
  await rejectsCode(engine.undo(key, "source-permission", "undo-permission", permissionPreview.confirmation!), "FORBIDDEN");
  assert.equal(world.commits.length, commitsBefore);
  assert.equal(state.store.get(key, "undo-permission"), undefined);
  assert.equal(world.getField(secured, "name"), "Guarded changed");
});

test("the MCP authorizer sees execution-time inverse operations before any write", async () => {
  const state = fixture();
  const engine = state.make();
  const world = state.world;
  const doc = world.addDoc("JournalEntry", "guarded", { name: "Public", "text.content": "Old" });
  await engine.mutate(key, "source-guard", [patchMutation(doc.uuid, world.revision(doc), { "text.content": "SECRET-GUARD" })]);
  const preview = await engine.previewUndo(key, "source-guard");
  assert.equal(preview.undoable, true);
  assert.equal(JSON.stringify(preview).includes("SECRET-GUARD"), false);
  assert.equal(JSON.stringify(preview).includes("Old"), false);

  const seen: any[] = [];
  let commitsAtGuard = -1;
  const commitsBefore = world.commits.length;
  await rejectsCode(engine.undo(key, "source-guard", "undo-guard-denied", preview.confirmation!, async operations => {
    commitsAtGuard = world.commits.length;
    seen.push(...operations);
    throw new WorldError("FORBIDDEN", "This connection cannot run patch_record.");
  }), "FORBIDDEN");
  assert.equal(commitsAtGuard, commitsBefore);
  assert.equal(world.commits.length, commitsBefore);
  assert.equal(state.store.get(key, "undo-guard-denied"), undefined);
  assert.deepEqual(seen.map(operation => ({ operation: operation.operation, targetUuid: operation.targetUuid, fields: operation.fields })),
    [{ operation: "patch", targetUuid: doc.uuid, fields: ["text.content"] }]);
  assert.equal(JSON.stringify(seen).includes("SECRET-GUARD"), false);
  assert.equal(JSON.stringify(seen).includes("Old"), false);

  const accepted: any[] = [];
  const undone = await engine.undo(key, "source-guard", "undo-guard-allowed", preview.confirmation!, async operations => {
    accepted.push(...operations);
  });
  assert.equal(undone.steps[0].state, "confirmed");
  assert.deepEqual(accepted.map(operation => operation.operation), ["patch"]);
  assert.equal(world.commits.length, commitsBefore + 1);
  assert.equal(world.getField(doc, "text.content"), "Old");
  assert.equal(JSON.stringify(accepted).includes("SECRET-GUARD"), false);
});

test("concurrent retries and lost undo responses never duplicate a write or audit row", async () => {
  const state = fixture();
  const engine = state.make();
  const world = state.world;
  const doc = world.addDoc("JournalEntry", "concurrent", { name: "Before" });
  await engine.mutate(key, "source-concurrent", [patchMutation(doc.uuid, world.revision(doc), { name: "After" })]);
  const preview = await engine.previewUndo(key, "source-concurrent");
  const commitsBefore = world.commits.length;
  const [first, second] = await Promise.all([
    engine.undo(key, "source-concurrent", "undo-concurrent", preview.confirmation!),
    engine.undo(key, "source-concurrent", "undo-concurrent", preview.confirmation!)
  ]);
  assert.equal(first.steps[0].state, "confirmed");
  assert.equal(second.steps[0].state, "confirmed");
  assert.equal(world.commits.length, commitsBefore + 1);
  assert.equal(world.published.filter(row => row.requestId === "undo-concurrent").length, 1);
  assert.equal((await engine.requestStatus(key, "undo-concurrent")).steps[0].state, "confirmed");
  assert.equal(world.commits.length, commitsBefore + 1);
  await rejectsCode(engine.undo(key, "source-concurrent", "undo-concurrent", "b".repeat(64)), "REQUEST_ID_REUSED");
  await rejectsCode(engine.mutate(key, "undo-concurrent", [
    patchMutation(doc.uuid, world.revision(doc), { name: "Reused" })
  ]), "REQUEST_ID_REUSED");

  const lostDoc = world.addDoc("JournalEntry", "lost-target", { name: "Before Lost" });
  await engine.mutate(key, "source-lost", [patchMutation(lostDoc.uuid, world.revision(lostDoc), { name: "After Lost" })]);
  const lostPreview = await engine.previewUndo(key, "source-lost");
  world.loseCommitResponse = true;
  const uncertain = await engine.undo(key, "source-lost", "undo-lost", lostPreview.confirmation!);
  assert.equal(uncertain.steps[0].state, "unknown");
  assert.equal(world.getField(lostDoc, "name"), "Before Lost");
  const commitsAfterLost = world.commits.length;
  state.reopen();
  const restarted = state.make();
  const recovered = await restarted.undo(key, "source-lost", "undo-lost", lostPreview.confirmation!);
  assert.equal(recovered.steps[0].state, "confirmed");
  assert.equal(world.commits.length, commitsAfterLost);
  assert.equal(world.published.filter(row => row.requestId === "undo-lost").length, 1);
  assert.equal(world.getField(lostDoc, "name"), "Before Lost");
});

test("source requests and confirmations are isolated by identity and world", async () => {
  const state = fixture();
  const engine = state.make();
  const world = state.world;
  const doc = world.addDoc("JournalEntry", "isolated", { name: "Start" });
  await engine.mutate(key, "shared-id", [patchMutation(doc.uuid, world.revision(doc), { name: "Middle" })]);
  const previewA = await engine.previewUndo(key, "shared-id");
  assert.equal(previewA.undoable, true);

  await rejectsCode(engine.previewUndo(other, "shared-id"), "NOT_FOUND");
  await rejectsCode(engine.previewUndo({ worldId: "elsewhere", userId: key.userId }, "shared-id"), "NOT_FOUND");
  await rejectsCode(engine.undo(other, "shared-id", "undo-other", previewA.confirmation!), "NOT_FOUND");

  const sourceB = await engine.mutate(other, "shared-id", [patchMutation(doc.uuid, world.revision(doc), { name: "End" })]);
  assert.equal(sourceB.steps[0].state, "confirmed");
  const previewB = await engine.previewUndo(other, "shared-id");
  assert.equal(previewB.undoable, true);
  assert.notEqual(previewA.confirmation, previewB.confirmation);
  await rejectsCode(engine.undo(other, "shared-id", "undo-cross", previewA.confirmation!), "STALE");
  assert.equal(world.getField(doc, "name"), "End");
  const undoneB = await engine.undo(other, "shared-id", "undo-own", previewB.confirmation!);
  assert.equal(undoneB.steps[0].state, "confirmed");
  assert.equal(world.getField(doc, "name"), "Middle");
  assert.equal(state.store.get(key, "shared-id")?.userId, key.userId);
  assert.equal(state.store.get(other, "shared-id")?.userId, other.userId);
});
