import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { Engine } from "../service/engine.ts";
import { WorldError, type World } from "../service/foundry.ts";
import { Store, type Plan, type Result } from "../service/storage.ts";

const key = { worldId: "disposable", userId: "FoundryGMUser001" };
const target = {
  uuid: "JournalEntry.parent.JournalEntryPage.page",
  id: "page", worldId: key.worldId, documentName: "JournalEntryPage",
  parentUuid: "JournalEntry.parent", name: "Journal page", revision: "eeeeeeeeeeeeeeee"
};
const result: Result = { target, action: "update", changes: [{ field: "name", before: "Previous", after: "Journal page" }], affected: [] };
const mutation = { operation: "patch", input: { uuid: target.uuid, expectedRevision: target.revision, patch: { name: target.name } } };
const cleanups: (() => void)[] = [];

class TestWorld implements World {
  commits = 0;
  recoveries = 0;
  recoveryPlans: unknown[] = [];
  recoveryError?: string;
  receipt?: string;
  receiptUnavailable = false;
  loseResponse = false;
  forbid = false;
  publish = true;
  rows: { id: string }[] = [];
  hidden = false;
  changedAfterCommit = false;
  deletionVersion = "1111111111111111";
  fullGm = true;
  macroExecutions = 0;
  macroCompletion?: { seal: string; outcome: { value: { weaponUuid: string } } };
  macroFailure?: "before-receipt" | "after-receipt" | "not-approved";

  auditGm() { return key; }
  worlds() { return [key.worldId]; }
  identities() { return [key.userId]; }

  async call<T>(_identity: unknown, method: string, args: any = {}): Promise<T> {
    let output: unknown;
    switch (method) {
      case "status": output = { ...key, systemId: "pf2e", userName: "GM", gm: true, fullGm: this.fullGm }; break;
      case "macroPlan":
        if (this.macroFailure === "not-approved") throw new WorldError("MACRO_APPROVAL_REQUIRED", "Review the current script.");
        output = { target: { ...target, uuid: args.macroUuid }, approvalId: "fixture-approval" };
        break;
      case "macroRun":
        this.macroExecutions++;
        if (this.macroFailure === "before-receipt") throw new WorldError("UNKNOWN", "The script may have written.");
        this.macroCompletion = { seal: args.seal, outcome: { value: { weaponUuid: args.args.weaponUuid } } };
        if (this.macroFailure === "after-receipt") throw new WorldError("SESSION_LOST", "Disconnected after recording completion.");
        output = this.macroCompletion.outcome;
        break;
      case "macroReceipt": output = this.macroCompletion; break;
      case "provision": output = true; break;
      case "plan": {
        if (this.forbid || args.input.uuid === "Actor.denied") throw new WorldError("FORBIDDEN", "Denied.");
        const planned = args.operation === "delete" ? { ...result, action: "delete" as const,
          target: { ...target, revision: this.deletionVersion } } : result;
        output = { checks: [], steps: [{ ...planned, uuid: planned.target.uuid, data: {} }] } satisfies Plan;
        break;
      }
      case "commit":
        this.commits++;
        this.receipt = args.seal;
        if (this.loseResponse) throw new WorldError("SESSION_LOST", "Disconnected after saving.");
        output = [result];
        break;
      case "receipt":
        if (this.receiptUnavailable) throw new WorldError("AUDIT_UNAVAILABLE", "Receipt journal missing.");
        output = this.receipt ?? null; break;
      case "recover":
        this.recoveries++;
        this.recoveryPlans.push(args.expectedPlan);
        if (this.recoveryError) throw new WorldError(this.recoveryError, "Recovery unavailable.");
        if (this.changedAfterCommit) throw new WorldError("UNKNOWN", "The record was edited after the original commit.");
        output = [result]; break;
      case "read":
        if (this.hidden) throw new WorldError("NOT_FOUND", "Hidden.");
        output = target;
        break;
      case "auditPublish":
        if (!this.publish) throw new WorldError("SESSION_LOST", "GM disconnected.");
        this.rows.push(...args.rows);
        output = args.rows.map((row: { id: string }) => row.id);
        break;
      default: throw new Error(`Unexpected method ${method}`);
    }
    return output as T;
  }
}

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "foundry-mcp-test-"));
  let store = new Store(directory);
  const world = new TestWorld();
  const engine = () => new Engine(store, world);
  cleanups.push(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  return { world, get store() { return store; }, engine, reopen: () => { store.close(); store = new Store(directory); } };
}

afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

const macroUuid = "Macro.FoundryMacro0001";
const macroArgs = { weaponUuid: "Actor.npc.Item.weapon" };

test("an approved macro runs and logs once under concurrent replay and rejects reused IDs", async () => {
  const { engine, world } = fixture();
  const runner = engine();
  const call = () => runner.runMacro(key, "same-macro-run", macroUuid, macroArgs);
  const [initial, replay] = await Promise.all([call(), call()]);
  for (const result of [initial, replay]) {
    assert.equal(result.steps[0].state, "confirmed");
    assert.deepEqual(result.steps[0].macroOutcome?.value, macroArgs);
  }
  assert.equal(world.macroExecutions, 1);
  assert.equal(world.rows.length, 1);
  assert.equal(initial.steps[0].changes[0].approvalId, "fixture-approval");
  await assert.rejects(runner.runMacro(key, "same-macro-run", macroUuid, {}), { code: "REQUEST_ID_REUSED" });
  await assert.rejects(runner.mutate(key, "same-macro-run", [mutation]), { code: "REQUEST_ID_REUSED" });
  world.fullGm = false;
  await assert.rejects(call(), { code: "FORBIDDEN" });
  await assert.rejects(runner.requestStatus(key, "same-macro-run"), { code: "FORBIDDEN" });
});

test("macro recovery checks receipts after restart and never repeats an uncertain execution", async () => {
  for (const mode of ["before-receipt", "after-receipt"] as const) {
    const state = fixture();
    state.world.macroFailure = mode;
    const original = await state.engine().runMacro(key, "macro-disconnect", macroUuid, macroArgs);
    assert.equal(original.steps[0].state, "unknown");
    state.reopen();
    const runner = state.engine();
    const status = await runner.requestStatus(key, "macro-disconnect");
    const expected = mode === "after-receipt" ? "confirmed" : "unknown";
    assert.equal(status.steps[0].state, expected);
    assert.equal((await runner.runMacro(key, "macro-disconnect", macroUuid, macroArgs)).steps[0].state, expected);
    assert.equal(state.world.macroExecutions, 1);
    assert.equal(state.world.rows.length, mode === "after-receipt" ? 1 : 0);
  }
});

test("unapproved macro scripts are rejected before dispatch", async () => {
  const { engine, world } = fixture();
  world.macroFailure = "not-approved";
  const rejected = await engine().runMacro(key, "macro-needs-approval", macroUuid, {});
  assert.equal(rejected.steps[0].state, "rejected");
  assert.equal(rejected.steps[0].error?.code, "MACRO_APPROVAL_REQUIRED");
  assert.equal(world.macroExecutions, 0);
});

test("tokens bind to the configured world and user, and revocation survives restart", () => {
  const state = fixture();
  const token = state.store.issue(key);
  assert.deepEqual({ ...state.store.authenticate(token) }, key);
  assert.equal(state.store.authenticate("invalid"), undefined);
  assert.equal(state.store.revoke(key), 1);
  state.reopen();
  assert.equal(state.store.authenticate(token), undefined);
});

test("an acknowledged write is executed and logged once when retried concurrently", async () => {
  const { engine, world } = fixture();
  const runner = engine();
  const [first, second] = await Promise.all([
    runner.mutate(key, "journal-edit", [mutation]), runner.mutate(key, "journal-edit", [mutation])
  ]);
  assert.equal(first.steps[0].state, "confirmed");
  assert.equal(second.steps[0].state, "confirmed");
  assert.equal("changes" in second.steps[0].changes[0], false);
  assert.equal(world.commits, 1);
  assert.equal(world.rows.length, 1);
  await assert.rejects(runner.mutate(key, "journal-edit", [{ ...mutation, input: {} }]), { code: "REQUEST_ID_REUSED" });
});

test("after a lost response the same receipt reconciles the saved change after restart", async () => {
  const state = fixture();
  state.world.loseResponse = true;
  const first = await state.engine().mutate(key, "lost-response", [mutation]);
  assert.equal(first.steps[0].state, "unknown");
  state.reopen();
  const again = await state.engine().requestStatus(key, "lost-response");
  assert.equal(again.steps[0].state, "confirmed");
  assert.equal(state.world.commits, 1);
  assert.equal(state.world.rows.length, 1);
});

test("a missing receipt confirms matching state once and replay remains idempotent", async () => {
  for (const unavailable of [false, true]) {
    const state = fixture();
    state.world.loseResponse = true;
    await state.engine().mutate(key, "missing-receipt", [mutation]);
    state.world.receipt = undefined;
    state.world.receiptUnavailable = unavailable;
    state.reopen();
    const runner = state.engine();
    const status = await runner.requestStatus(key, "missing-receipt");
    assert.equal(status.steps[0].state, "confirmed");
    assert.equal(status.steps[0].changes[0].verification, "state");
    assert.equal(status.steps[0].changes[0].receiptMissing, unavailable ? undefined : true);
    assert.equal(status.steps[0].changes[0].receiptUnavailable, unavailable ? true : undefined);
    assert.equal((await runner.mutate(key, "missing-receipt", [mutation])).steps[0].state, "confirmed");
    assert.equal(state.world.commits, 1);
    assert.equal(state.world.recoveries, 1);
    assert.equal(state.world.rows.length, 1);
    assert.equal((state.world.rows[0] as any).verification, "state");
    assert.equal((state.world.rows[0] as any).receiptMissing, unavailable ? undefined : true);
    assert.equal((state.world.rows[0] as any).receiptUnavailable, unavailable ? true : undefined);
    assert.equal(state.store.get(key, "missing-receipt")?.steps[0].results?.[0].verification, "state");
    assert.deepEqual(state.world.recoveryPlans[0], state.store.get(key, "missing-receipt")?.steps[0].plan);
    state.reopen();
    assert.equal((await state.engine().requestStatus(key, "missing-receipt")).steps[0].state, "confirmed");
    assert.equal(state.world.rows.length, 1);
    assert.equal(state.world.recoveries, 1);
  }
});

test("state recovery transport failures retain their actual error", async () => {
  for (const code of ["WORLD_UNAVAILABLE", "SESSION_LOST", "FORBIDDEN"]) {
    const state = fixture();
    state.world.loseResponse = true;
    await state.engine().mutate(key, "recovery-offline", [mutation]);
    state.world.receipt = undefined;
    state.world.recoveryError = code;
    const status = await state.engine().requestStatus(key, "recovery-offline");
    assert.equal(status.steps[0].state, "unknown");
    assert.equal(status.steps[0].error?.code, code);
    assert.equal(state.world.commits, 1);
  }
});

test("missing receipt does not confirm a deletion with a surviving affected child", async () => {
  const state = fixture();
  const runner = state.engine();
  const preview = await runner.preview(key, target.uuid);
  state.world.loseResponse = true;
  await runner.mutate(key, "partial-delete", [{ operation: "delete", input: { uuid: target.uuid, confirmation: preview.confirmation } }]);
  state.world.receipt = undefined;
  state.world.changedAfterCommit = true; // The world reports a surviving affected child.
  const status = await runner.requestStatus(key, "partial-delete");
  assert.equal(status.steps[0].state, "unknown");
  assert.equal(status.steps[0].error?.code, "RECEIPT_MISSING");
  assert.equal(state.world.commits, 1);
  assert.equal(state.world.recoveries, 1);
});

test("Change Log renders missing and unavailable state evidence", async () => {
  const globals = globalThis as any;
  const saved = { foundry: globals.foundry, Hooks: globals.Hooks, game: globals.game, document: globals.document };
  globals.foundry = { applications: { api: { ApplicationV2: class {} } } };
  globals.Hooks = { once() {} };
  const menus: any[] = [];
  globals.game = { user: { isGM: true }, journal: { filter: () => menus } };
  globals.document = { createElement: () => ({ style: {}, children: [] as any[], append(...items: any[]) { this.children.push(...items); } }) };
  try {
    const { worldMethods } = await import("../module/world.mjs");
    const original = worldMethods.auditList;
    worldMethods.auditList = async () => [
      { action: "update", target, changes: [], affected: [], verification: "state", receiptMissing: true },
      { action: "update", target, changes: [], affected: [], verification: "state", receiptUnavailable: true }
    ];
    try {
      const { ChangeLog } = await import("../module/foundry-mcp.mjs");
      const root = await new ChangeLog()._renderHTML();
      assert.match(root.children[0].children[2].textContent, /matching current state because the receipt was missing/);
      assert.match(root.children[1].children[2].textContent, /matching current state because the receipt was unavailable/);
    } finally { worldMethods.auditList = original; }
  } finally { Object.assign(globals, saved); }
});

test("a missing receipt and divergent state remain unknown without redispatch", async () => {
  const state = fixture();
  state.world.loseResponse = true;
  await state.engine().mutate(key, "divergent-state", [mutation]);
  state.world.receipt = undefined;
  state.world.changedAfterCommit = true;
  const runner = state.engine();
  for (const response of [await runner.requestStatus(key, "divergent-state"),
    await runner.mutate(key, "divergent-state", [mutation])]) {
    assert.equal(response.steps[0].state, "unknown");
    assert.equal(response.steps[0].error?.code, "RECEIPT_MISSING");
  }
  assert.equal(state.world.commits, 1);
  assert.equal(state.world.recoveries, 2);
  assert.equal(state.world.rows.length, 0);
});

test("a denied middle step stops the batch and preserves the completed change", async () => {
  const state = fixture();
  const result = await state.engine().mutate(key, "partial-batch", [mutation, {
    operation: "patch", input: { uuid: "Actor.denied" }
  }, mutation]);
  assert.deepEqual(result.steps.map(step => step.state), ["confirmed", "rejected", "not_run"]);
  assert.equal(state.world.rows.length, 1);
  assert.equal(state.world.commits, 1);
});

test("a later native edit does not erase the committed receipt or its audit entry", async () => {
  const state = fixture();
  state.world.loseResponse = true;
  await state.engine().mutate(key, "later-native-edit", [mutation]);
  state.reopen();
  state.world.changedAfterCommit = true;
  const recovered = await state.engine().requestStatus(key, "later-native-edit");
  assert.equal(recovered.steps[0].state, "confirmed");
  assert.equal(state.store.get(key, "later-native-edit")?.steps[0].results?.[0].verification, "receipt");
  assert.equal(state.world.commits, 1);
  assert.equal(state.world.rows.length, 1);
});

test("a changed deletion preview cannot authorize a write", async () => {
  const state = fixture();
  const runner = state.engine();
  const preview = await runner.preview(key, target.uuid);
  state.world.deletionVersion = "2222222222222222";
  const outcome = await runner.mutate(key, "stale-preview", [{
    operation: "delete", input: { uuid: target.uuid, confirmation: preview.confirmation }
  }]);
  assert.equal(outcome.steps[0].error?.code, "STALE");
  assert.equal(state.world.commits, 0);
});

test("audit publication resumes after a restart and replay honors current visibility", async () => {
  const state = fixture();
  state.world.publish = false;
  await state.engine().mutate(key, "audit-replay", [mutation]);
  assert.equal(state.world.rows.length, 0);
  state.world.hidden = true;
  state.world.publish = true;
  state.reopen();
  const result = await state.engine().requestStatus(key, "audit-replay");
  assert.deepEqual(result.steps[0].changes, []);
  assert.equal(state.world.rows.length, 1);
});
