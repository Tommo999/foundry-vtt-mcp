import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  analyzeChangeSet, isUndoRequest, summarizeUndoOperation, validateInversePlan,
  type UndoAnalysis, type UndoAuthorizer, type UndoOperation, type UndoPreview, type UndoReason, type UndoRequest
} from "./change-set.ts";
import { digest, type Audit, type Identity, type MacroOutcome, type Plan, type RecordRef, type Request, type Result, type Step, type Store } from "./storage.ts";
import { WorldError, type World, type WorldStatus } from "./foundry.ts";

export type Mutation = { operation: string; input: Record<string, unknown> };
type Ask = Identity & { requestId: string };
const randomId = () => randomBytes(8).toString("hex");
const offline = new Set(["WORLD_UNAVAILABLE", "SESSION_LOST", "FOUNDRY_ERROR", "UNKNOWN", "DUPLICATE"]);
const transientUndo = new Set(["WORLD_UNAVAILABLE", "SESSION_LOST", "AUDIT_UNAVAILABLE", "FOUNDRY_ERROR", "UNKNOWN", "DUPLICATE"]);

function problem(error: unknown) {
  return error instanceof WorldError ? { code: error.code, message: error.message } :
    { code: "UNKNOWN", message: "The outcome could not be verified." };
}

function undoReason(error: WorldError): UndoReason {
  if (error.code === "STALE" || error.code === "NOT_FOUND") {
    return { code: "UNDO_DIVERGENT", message: "A record does not match the state left by this request." };
  }
  if (error.code === "FORBIDDEN") {
    return { code: "FORBIDDEN", message: "This Foundry user cannot apply the required inverse change." };
  }
  if (error.code === "INVALID_ARGUMENT" || error.code === "UNSUPPORTED_SYSTEM") {
    return { code: "UNDO_UNSUPPORTED", message: "A recorded change cannot be restored by this Foundry operation." };
  }
  return { code: error.code, message: error.message };
}

function matchesSeal(expected: string, supplied: string) {
  return typeof supplied === "string" && /^[0-9a-f]{64}$/.test(supplied) &&
    timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(supplied, "hex"));
}

export class Engine {
  store: Store;
  world: World;
  #queue = new Map<string, Promise<unknown>>();
  #provisioned = new Set<string>();

  #schedule?: Engine["runSerialized"];

  constructor(store: Store, world: World, schedule?: Engine["runSerialized"]) {
    this.#schedule = schedule;
    this.store = store;
    this.world = world;
  }

  runSerialized<T>(worldId: string, fn: () => Promise<T>): Promise<T> {
    if (this.#schedule) return this.#schedule(worldId, fn);
    const previous = this.#queue.get(worldId) ?? Promise.resolve();
    const run = previous.then(fn);
    const tail = run.catch(() => {});
    this.#queue.set(worldId, tail);
    void tail.then(() => { if (this.#queue.get(worldId) === tail) this.#queue.delete(worldId); });
    return run;
  }

  async worldStatus(identity: Identity) {
    try {
      const status = await this.world.call<WorldStatus>(identity, "status");
      return { available: true, ...status };
    } catch (error) {
      return { available: false, ...identity, error: problem(error) };
    }
  }

  async preview(identity: Identity, uuid: string) {
    const plan = await this.world.call<Plan>(identity, "plan", { operation: "delete", input: { uuid } });
    return {
      worldId: identity.worldId, target: plan.steps[0].target, affected: plan.steps[0].affected,
      confirmation: this.store.seal({ purpose: "delete", identity, plan })
    };
  }

  async #provision(worldId: string) {
    if (this.#provisioned.has(worldId)) return;
    const gm = this.world.auditGm(worldId);
    if (!gm) throw new WorldError("AUDIT_UNAVAILABLE", "Configure a managed GM session for the Change Log.");
    await this.world.call(gm, "provision", { userIds: this.world.identities(worldId) });
    this.#provisioned.add(worldId);
  }

  async #publish(worldId: string) {
    const gm = this.world.auditGm(worldId);
    const rows = this.store.unpublished(worldId);
    if (!gm || !rows.length) return;
    try {
      this.store.published(await this.world.call<string[]>(gm, "auditPublish", { rows }));
    } catch {
      this.#provisioned.delete(worldId);
      console.error(`Change Log publication pending for world ${worldId}.`);
    }
  }

  async ensureAssetAudit(worldId: string) { await this.#provision(worldId); }

  async publishAssetAudit(worldId: string) { await this.#publish(worldId); }

  #finish(request: Request, step: Step, results: Result[]) {
    step.state = "confirmed";
    step.results = results;
    step.error = undefined;
    const rows = results.map((result, index) => ({
      ...result, id: this.store.seal({ receiptId: step.receiptId, index }).slice(0, 16),
      worldId: request.worldId, userId: request.userId, requestId: request.requestId,
      at: step.at!, userName: step.userName!
    })) satisfies Audit[];
    this.store.save(request, rows);
  }

  async #macroAuthority(identity: Identity) {
    const status = await this.world.call<WorldStatus>(identity, "status");
    if (!status.fullGm) throw new WorldError("FORBIDDEN", "A full Gamemaster account is required for MCP macro execution.");
    return status;
  }

  #finishMacro(request: Request, step: Step, outcome: MacroOutcome, recovered = false) {
    const macro = step.macro!;
    macro.outcome = outcome;
    try {
      this.#finish(request, step, [{ action: "execute", target: macro.target, approvalId: macro.approvalId,
        changes: [], affected: [], ...(recovered ? { verification: "receipt" } : {}) }]);
    } catch (error) {
      step.state = "submitted";
      delete step.results;
      delete macro.outcome;
      throw error;
    }
  }

  async #dispatchMacro(request: Request, step: Step, status: WorldStatus) {
    const { input } = step;
    const macro = await this.world.call<{ target: RecordRef; approvalId: string }>(request, "macroPlan", input);
    const receiptId = this.store.seal({ worldId: request.worldId, userId: request.userId, requestId: request.requestId, purpose: "macro" }).slice(0, 16);
    const seal = this.store.seal({ receiptId, hash: request.hash, macro });
    Object.assign(step, { state: "submitted", macro, receiptId, seal, userName: status.userName, at: new Date().toISOString() });
    this.store.save(request);
    const outcome = await this.world.call<MacroOutcome>(request, "macroRun", { ...input, approvalId: macro.approvalId, receiptId, seal });
    this.#finishMacro(request, step, outcome);
  }

  async #recover(request: Request) {
    const submitted = request.steps.filter(step => step.state === "submitted");
    if (submitted.length) request.checkedAt = new Date().toISOString();
    for (const step of submitted) {
      try {
        if (step.macro) {
          const receipt = await this.world.call<{ seal: string; outcome: MacroOutcome } | null>(request, "macroReceipt", { receiptId: step.receiptId });
          if (receipt?.seal === step.seal && receipt?.outcome) this.#finishMacro(request, step, receipt.outcome, true);
          continue;
        }
        let receipt: string | null;
        let unavailable = false;
        try {
          receipt = await this.world.call<string | null>(request, "receipt", { receiptId: step.receiptId });
        } catch (error) {
          if (!(error instanceof WorldError) || error.code !== "AUDIT_UNAVAILABLE") throw error;
          unavailable = true;
          receipt = null;
        }
        if (receipt == null) {
          let results: Result[];
          try {
            results = await this.world.call<Result[]>(request, "recover", { expectedPlan: step.plan });
          } catch (error) {
            if (error instanceof WorldError && (["WORLD_UNAVAILABLE", "SESSION_LOST", "FORBIDDEN"].includes(error.code))) throw error;
            step.error = { code: "RECEIPT_MISSING", message: "The receipt is missing or unavailable and the current world state could not verify the sealed plan." };
            this.store.save(request);
            continue;
          }
          this.#finish(request, step, results.map(result => ({
            ...result, verification: "state", ...(unavailable ? { receiptUnavailable: true } : { receiptMissing: true })
          })));
          continue;
        }
        if (receipt !== step.seal) continue;
        let results: Result[];
        try {
          results = await this.world.call<Result[]>(request, "recover", { expectedPlan: step.plan });
        } catch {
          // The sealed in-world batch receipt survives later edits. The original
          // normalized values are unavailable, so retain the planned fields as such.
          results = (step.plan?.steps ?? []).filter(item => item.action !== "update" || item.changes.length)
            .map(({ action, target, changes, affected }) => ({ action, target, changes, affected, verification: "receipt" }));
        }
        this.#finish(request, step, results);
      } catch (error) {
        step.error = problem(error);
        this.store.save(request);
      }
    }
    if (submitted.length) this.store.save(request);
  }

  async #response(request: Request, fresh = false) {
    const steps = [];
    for (const [index, step] of request.steps.entries()) {
      const changes = [];
      for (const result of step.results ?? []) {
        if (fresh) {
          changes.push(result);
        } else if (result.action === "delete" || result.action === "execute") {
          changes.push({ action: result.action, target: { worldId: request.worldId, uuid: result.target.uuid },
            ...(result.approvalId ? { approvalId: result.approvalId } : {}),
            ...(result.verification ? { verification: result.verification } : {}),
            ...(result.receiptMissing ? { receiptMissing: true } : {}),
            ...(result.receiptUnavailable ? { receiptUnavailable: true } : {}) });
        } else {
          try {
            const { uuid, worldId, id, name, documentName, parentUuid, revision } = await this.world.call<Result["target"]>(
              request, "read", { uuid: result.target.uuid }
            );
            changes.push({ action: result.action, target: { uuid, worldId, id, name, documentName, parentUuid, revision },
              ...(result.verification ? { verification: result.verification } : {}),
              ...(result.receiptMissing ? { receiptMissing: true } : {}),
              ...(result.receiptUnavailable ? { receiptUnavailable: true } : {}) });
          } catch { /* A replay must honor current visibility. */ }
        }
      }
      steps.push({ index, operation: step.operation, state: step.state === "submitted" ? "unknown" : step.state,
        changes, ...(step.error ? { error: step.error } : {}),
        ...(step.macro?.outcome ? { macroOutcome: step.macro.outcome } : {}) });
    }
    return { worldId: request.worldId, requestId: request.requestId, steps };
  }

  requestStatus(identity: Identity, requestId: string) {
    return this.runSerialized(identity.worldId, async () => {
      const request = this.store.get(identity, requestId);
      if (!request) throw new WorldError("NOT_FOUND", "This request ID was not found for the current user and world.");
      if (request.steps[0]?.operation === "run_macro") await this.#macroAuthority(identity);
      await this.#recover(request);
      await this.#publish(identity.worldId);
      return this.#response(request);
    });
  }

  runMacro(identity: Identity, requestId: string, macroUuid: string, args: Record<string, unknown>) {
    return this.mutate(identity, requestId, [{ operation: "run_macro", input: { macroUuid, args } }]);
  }

  mutate(identity: Identity, requestId: string, mutations: Mutation[]) {
    return this.runSerialized(identity.worldId, async () => {
      const key: Ask = { ...identity, requestId };
      if (this.store.getAsset(identity, requestId)) throw new WorldError("REQUEST_ID_REUSED", "Use a new request ID for different input.");
      const hash = digest(mutations);
      const existing = this.store.get(identity, requestId);
      const macroStatus = mutations[0]?.operation === "run_macro" ? await this.#macroAuthority(identity) : undefined;
      if (existing) {
        if (existing.hash !== hash) throw new WorldError("REQUEST_ID_REUSED", "Use a new request ID for different input.");
        await this.#recover(existing);
        await this.#publish(identity.worldId);
        return this.#response(existing);
      }
      const status = macroStatus ?? await this.world.call<WorldStatus>(identity, "status");
      if (status.systemId !== "pf2e") throw new WorldError("UNSUPPORTED_SYSTEM", "Open the configured PF2e world.");
      await this.#provision(identity.worldId);
      const request: Request = { ...key, hash, steps: mutations.map(mutation => ({
        state: "not_run", operation: mutation.operation, input: mutation.input
      })) };
      this.store.add(request);
      for (const [index, step] of request.steps.entries()) {
        try {
          if (step.operation === "run_macro") {
            await this.#dispatchMacro(request, step, status);
            continue;
          }
          const input = { ...step.input, id: randomId(), levelId: randomId() };
          const expectedPlan = await this.world.call<Plan>(identity, "plan", { operation: step.operation, input });
          if (step.operation === "delete") {
            const expected = this.store.seal({ purpose: "delete", identity, plan: expectedPlan });
            const supplied = String(step.input.confirmation);
            if (!/^[0-9a-f]{64}$/.test(supplied) || !timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(supplied, "hex"))) {
              throw new WorldError("STALE", "The deletion preview changed. Get a new preview before confirming.");
            }
          }
          const receiptId = this.store.seal({ key, index }).slice(0, 16);
          const seal = this.store.seal({ receiptId, expectedPlan });
          Object.assign(step, { state: "submitted", plan: expectedPlan, receiptId, seal, userName: status.userName,
            at: new Date().toISOString() });
          this.store.save(request);
          const results = await this.world.call<Result[]>(identity, "commit", { operation: step.operation, input, expectedPlan, receiptId, seal });
          this.#finish(request, step, results);
        } catch (error) {
          step.error = problem(error);
          if (step.state !== "submitted" || !offline.has(step.error.code)) step.state = "rejected";
          if (step.error.code === "AUDIT_UNAVAILABLE") this.#provisioned.delete(identity.worldId);
          this.store.save(request);
          break;
        }
      }
      await this.#publish(identity.worldId);
      return this.#response(request, status.gm);
    });
  }

  async #undoPlans(identity: Identity, analysis: UndoAnalysis) {
    const plans: Plan[] = [];
    const reasons: UndoReason[] = [];
    for (const operation of analysis.operations) {
      let plan: Plan;
      try {
        plan = await this.world.call<Plan>(identity, "plan", { operation: operation.operation, input: operation.input });
      } catch (error) {
        if (!(error instanceof WorldError)) throw error;
        if (transientUndo.has(error.code)) throw error;
        reasons.push(undoReason(error));
        continue;
      }
      const invalid = validateInversePlan(operation, plan);
      if (invalid) reasons.push(invalid);
      else plans.push(plan);
    }
    return reasons.length ? { ok: false as const, reasons } : { ok: true as const, plans };
  }

  #undoConfirmation(identity: Identity, analysis: UndoAnalysis, plans: Plan[]) {
    return this.store.seal({
      purpose: "undo",
      identity: { worldId: identity.worldId, userId: identity.userId },
      sourceRequestId: analysis.sourceRequestId,
      sourceHash: analysis.sourceHash,
      operations: analysis.operations.map((operation: UndoOperation, index) => ({
        operation: operation.operation, targetUuid: operation.targetUuid,
        input: operation.input, expectedPlan: plans[index]
      }))
    });
  }

  previewUndo(identity: Identity, sourceRequestId: string): Promise<UndoPreview> {
    return this.runSerialized(identity.worldId, async () => {
      const source = this.store.get(identity, sourceRequestId);
      if (!source) throw new WorldError("NOT_FOUND", "This request ID was not found for the current user and world.");
      const analysis = analyzeChangeSet(identity, source);
      const base: UndoPreview = {
        worldId: identity.worldId, sourceRequestId, undoable: false,
        targets: analysis.targets, operations: analysis.operations.map(summarizeUndoOperation),
        reasons: [...analysis.reasons]
      };
      if (!analysis.ok || analysis.operations.length === 0) return base;
      const checked = await this.#undoPlans(identity, analysis);
      if (!checked.ok) return { ...base, reasons: checked.reasons };
      return {
        ...base, undoable: true, reasons: [],
        confirmation: this.#undoConfirmation(identity, analysis, checked.plans)
      };
    });
  }

  undo(identity: Identity, sourceRequestId: string, requestId: string, confirmation: string, authorize?: UndoAuthorizer) {
    return this.runSerialized(identity.worldId, async () => {
      if (this.store.getAsset(identity, requestId)) {
        throw new WorldError("REQUEST_ID_REUSED", "Use a new request ID for different input.");
      }
      const hash = digest(["undo", sourceRequestId, confirmation]);
      const existing = this.store.get(identity, requestId);
      if (existing) {
        if (existing.hash !== hash || !isUndoRequest(existing) || existing.undo.sourceRequestId !== sourceRequestId) {
          throw new WorldError("REQUEST_ID_REUSED", "Use a new request ID for different input.");
        }
        if (authorize) {
          const source = this.store.get(identity, sourceRequestId);
          if (!source) throw new WorldError("NOT_FOUND", "This request ID was not found for the current user and world.");
          const analysis = analyzeChangeSet(identity, source);
          if (!analysis.ok) throw new WorldError(analysis.reasons[0].code, analysis.reasons[0].message);
          await authorize(analysis.operations.map(summarizeUndoOperation));
        }
        await this.#recover(existing);
        await this.#publish(identity.worldId);
        return this.#response(existing);
      }

      const source = this.store.get(identity, sourceRequestId);
      if (!source) throw new WorldError("NOT_FOUND", "This request ID was not found for the current user and world.");
      const analysis = analyzeChangeSet(identity, source);
      if (!analysis.ok || analysis.operations.length === 0) {
        const first = analysis.reasons[0] ?? { code: "UNDO_UNSUPPORTED", message: "This request cannot be undone." };
        throw new WorldError(first.code, first.message);
      }
      const checked = await this.#undoPlans(identity, analysis);
      if (!checked.ok) {
        const first = checked.reasons[0];
        throw new WorldError(first.code, first.message);
      }
      if (!matchesSeal(this.#undoConfirmation(identity, analysis, checked.plans), confirmation)) {
        throw new WorldError("STALE", "The undo preview changed. Get a new preview before confirming.");
      }
      const summaries = analysis.operations.map(summarizeUndoOperation);
      if (authorize) await authorize(summaries);

      const status = await this.world.call<WorldStatus>(identity, "status");
      if (status.systemId !== "pf2e") throw new WorldError("UNSUPPORTED_SYSTEM", "Open the configured PF2e world.");
      await this.#provision(identity.worldId);

      const undoRequest: UndoRequest = {
        ...identity, requestId, hash,
        undo: { sourceRequestId, sourceHash: analysis.sourceHash },
        steps: analysis.operations.map(operation => ({
          state: "not_run", operation: operation.operation, input: operation.input
        }))
      };
      this.store.add(undoRequest);
      for (const [index, step] of undoRequest.steps.entries()) {
        try {
          const fresh = await this.world.call<Plan>(identity, "plan", { operation: step.operation, input: step.input });
          const invalid = validateInversePlan(analysis.operations[index], fresh);
          if (invalid) throw new WorldError(invalid.code, invalid.message);
          if (digest(fresh) !== digest(checked.plans[index])) {
            throw new WorldError("STALE", "The undo preview changed. Get a new preview before confirming.");
          }
          const receiptId = this.store.seal({ ...identity, requestId, index }).slice(0, 16);
          const seal = this.store.seal({ receiptId, expectedPlan: fresh });
          Object.assign(step, {
            state: "submitted", plan: fresh, receiptId, seal,
            userName: status.userName, at: new Date().toISOString()
          });
          this.store.save(undoRequest);
          const results = await this.world.call<Result[]>(identity, "commit", {
            operation: step.operation, input: step.input, expectedPlan: fresh, receiptId, seal
          });
          this.#finish(undoRequest, step, results);
        } catch (error) {
          step.error = problem(error);
          if (step.state !== "submitted" || !offline.has(step.error.code)) step.state = "rejected";
          if (step.error.code === "AUDIT_UNAVAILABLE") this.#provisioned.delete(identity.worldId);
          this.store.save(undoRequest);
          break;
        }
      }
      await this.#publish(identity.worldId);
      return this.#response(undoRequest, status.gm);
    });
  }

  async reconcile() {
    await Promise.all(this.world.worlds().map(worldId => this.runSerialized(worldId, async () => {
      for (const request of this.store.pending(worldId)) await this.#recover(request);
      await this.#publish(worldId);
    })));
  }
}
