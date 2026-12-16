import { digest, type Identity, type Plan, type Request } from "./storage.ts";

export type UndoReason = { code: string; message: string };
export type UndoTarget = {
  worldId: string; uuid: string; id: string; name: string; documentName: string; parentUuid: string | null;
};
export type UndoChange = { field: string; before: unknown; after: unknown };
export type UndoOperationSummary = {
  operation: "patch" | "delete";
  sourceAction: "update" | "create";
  targetUuid: string;
  target: UndoTarget;
  fields: string[];
};
export type UndoOperation = UndoOperationSummary & {
  expectedRevision: string;
  input: { uuid: string; expectedRevision: string; patch?: Record<string, unknown> };
  changes: UndoChange[];
};
export type UndoAnalysis = {
  ok: boolean;
  sourceRequestId: string;
  sourceHash: string;
  targets: UndoTarget[];
  operations: UndoOperation[];
  reasons: UndoReason[];
};
export type UndoPreview = {
  worldId: string;
  sourceRequestId: string;
  undoable: boolean;
  targets: UndoTarget[];
  operations: UndoOperationSummary[];
  reasons: UndoReason[];
  confirmation?: string;
};
export type UndoAuthorizer = (operations: readonly UndoOperationSummary[]) => void | Promise<void>;
export type UndoRequest = Request & { undo: { sourceRequestId: string; sourceHash: string } };

const INCOMPLETE = "Only a fully confirmed request with recorded results can be undone.";
const NO_CHANGES = "This request recorded no changes that can be undone.";
const UNDO_OF_UNDO = "An undo request cannot itself be undone.";
const MACRO = "Macro runs cannot be undone because their effects are not recorded as changes.";
const DELETION = "Deletion cannot be undone because the deleted records cannot be restored from this change set.";
const EXECUTION = "Executed operations cannot be undone because their effects are not recorded as changes.";
const UNKNOWN_ACTION = "This recorded change type cannot be undone.";
const RECEIPT_ONLY = "This request was confirmed from a receipt without matching current record state.";
const MISSING_RESULTS = "This request is missing its recorded results.";
const RESULTS_MISMATCH = "The recorded results do not match the sealed plan for this request.";
const MISSING_TARGET = "This request is missing the target record or its verified revision.";
const CROSS_WORLD = "This request contains a change outside this world and cannot be undone.";
const MISSING_CHANGES = "An updated record is missing its recorded field changes.";
const MISSING_REVISION = "A changed record is missing the verified revision left by this request.";
const AMBIGUOUS_TARGET = "This request changes the same record more than once, so undo order is ambiguous.";
const UNEXPECTED_AFFECTED = "A changed record reports additional affected records that cannot be inverted safely.";
const DUPLICATE_FIELD = "A recorded change names the same field more than once.";
const UNSUPPORTED_FIELD = "A recorded field cannot be restored by this Foundry operation.";
const MISSING_PLAN = "The inverse plan is missing the checks needed to verify the current records.";
const MISSING_CHECKS = "The inverse plan does not pin the recorded record revision.";
const AMBIGUOUS_PLAN = "The inverse plan does not match the recorded change.";
const DIVERGENT = "A record no longer matches the values or revision left by this request.";
const DEPENDENCIES = "The created record now has child records or dependencies that cannot be undone safely.";

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function sameValue(left: unknown, right: unknown) {
  if (left === undefined || right === undefined) return left === right;
  return digest(left) === digest(right);
}

function reason(code: string, message: string): UndoReason {
  return { code, message };
}

function revisionOf(target: Record<string, unknown>) {
  return typeof target.revision === "string" && /^[0-9a-f]{16}$/.test(target.revision) ? target.revision : undefined;
}

function projectTarget(target: unknown, worldId: string): UndoTarget | null {
  if (!isRecord(target) || target.worldId !== worldId) return null;
  if (typeof target.uuid !== "string" || !target.uuid || typeof target.id !== "string" || !target.id ||
      typeof target.documentName !== "string" || !target.documentName || typeof target.name !== "string") return null;
  if (target.parentUuid !== null && typeof target.parentUuid !== "string") return null;
  return {
    worldId, uuid: target.uuid, id: target.id, name: target.name,
    documentName: target.documentName, parentUuid: target.parentUuid
  };
}

function changesOf(value: unknown): UndoChange[] | null {
  if (!Array.isArray(value)) return null;
  const changes: UndoChange[] = [];
  for (const change of value) {
    if (!isRecord(change) || typeof change.field !== "string" || !change.field ||
        !("before" in change) || !("after" in change)) return null;
    changes.push({ field: change.field, before: change.before, after: change.after });
  }
  return changes;
}

export function isUndoRequest(request: Request): request is UndoRequest {
  const undo = (request as Partial<UndoRequest> | undefined)?.undo;
  return isRecord(undo) && typeof undo.sourceRequestId === "string" && typeof undo.sourceHash === "string";
}

export function summarizeUndoOperation(operation: UndoOperation): UndoOperationSummary {
  return {
    operation: operation.operation, sourceAction: operation.sourceAction, targetUuid: operation.targetUuid,
    target: { ...operation.target }, fields: [...operation.fields]
  };
}

/**
 * Reads only the persisted evidence for one request. It never contacts the
 * world. Results are ordered in reverse execution order so callers can plan
 * and apply them from last recorded change to first.
 */
export function analyzeChangeSet(identity: Identity, source: Request): UndoAnalysis {
  const reasons: UndoReason[] = [];
  const targets: UndoTarget[] = [];
  const candidates: UndoOperation[] = [];
  const seenTargets = new Set<string>();
  const sourceRequestId = typeof source.requestId === "string" ? source.requestId : "";
  const sourceHash = typeof source.hash === "string" ? source.hash : "";

  const addReason = (code: string, message: string) => {
    if (!reasons.some(item => item.code === code && item.message === message)) reasons.push(reason(code, message));
  };

  if (source.worldId !== identity.worldId || source.userId !== identity.userId) {
    return {
      ok: false, sourceRequestId, sourceHash, targets: [], operations: [],
      reasons: [reason("NOT_FOUND", "This request ID was not found for the current user and world.")]
    };
  }
  if (isUndoRequest(source)) addReason("UNDO_UNSUPPORTED", UNDO_OF_UNDO);
  if (!Array.isArray(source.steps) || source.steps.length === 0) addReason("UNDO_INCOMPLETE", INCOMPLETE);

  for (const step of Array.isArray(source.steps) ? source.steps : []) {
    if (!isRecord(step) || step.state !== "confirmed" || step.error !== undefined) {
      addReason("UNDO_INCOMPLETE", INCOMPLETE);
      continue;
    }
    if (step.operation === "run_macro") {
      addReason("UNDO_UNSUPPORTED", MACRO);
      continue;
    }
    if (!Array.isArray(step.results)) {
      addReason("UNDO_INCOMPLETE", MISSING_RESULTS);
      continue;
    }
    const results = step.results as unknown[];
    const planSteps = isRecord(step.plan) && Array.isArray(step.plan.steps) ? step.plan.steps : undefined;
    if (planSteps) {
      const planned = planSteps.filter(item => isRecord(item) &&
        (item.action !== "update" || (Array.isArray(item.changes) && item.changes.length > 0)));
      const consistent = planned.length === results.length && results.every((result, index) => {
        const plannedStep = planned[index];
        return isRecord(result) && isRecord(plannedStep) && result.action === plannedStep.action &&
          isRecord(result.target) && isRecord(plannedStep.target) && result.target.uuid === plannedStep.target.uuid;
      });
      if (!consistent) addReason("UNDO_VERIFICATION_MISSING", RESULTS_MISMATCH);
    } else if (results.length === 0) {
      addReason("UNDO_INCOMPLETE", MISSING_RESULTS);
      continue;
    }
    if (results.length === 0) {
      const noOp = planSteps && planSteps.every(item => isRecord(item) && item.action === "update" &&
        (!Array.isArray(item.changes) || item.changes.length === 0));
      if (!noOp) addReason("UNDO_INCOMPLETE", MISSING_RESULTS);
      continue;
    }

    for (const raw of results) {
      if (!isRecord(raw)) {
        addReason("UNDO_VERIFICATION_MISSING", MISSING_TARGET);
        continue;
      }
      const rawTarget = raw.target;
      let target: UndoTarget | null = null;
      if (!isRecord(rawTarget) || typeof rawTarget.worldId !== "string") {
        addReason("UNDO_VERIFICATION_MISSING", MISSING_TARGET);
      } else if (rawTarget.worldId !== identity.worldId) {
        addReason("UNDO_UNSUPPORTED", CROSS_WORLD);
      } else {
        target = projectTarget(rawTarget, identity.worldId);
        if (!target) addReason("UNDO_VERIFICATION_MISSING", MISSING_TARGET);
        else if (!targets.some(item => item.uuid === target!.uuid)) targets.push(target);
      }

      const action = raw.action;
      if (action === "delete") {
        addReason("UNDO_UNSUPPORTED", DELETION);
        continue;
      }
      if (action === "execute") {
        addReason("UNDO_UNSUPPORTED", EXECUTION);
        continue;
      }
      if (action !== "update" && action !== "create") {
        addReason("UNDO_UNSUPPORTED", UNKNOWN_ACTION);
        continue;
      }
      const changes = changesOf(raw.changes);
      const affected = raw.affected;
      if (!changes || !Array.isArray(affected)) {
        addReason("UNDO_VERIFICATION_MISSING", MISSING_TARGET);
        continue;
      }
      if (!target || !isRecord(rawTarget)) continue;

      if (raw.verification !== undefined && raw.verification !== "state") {
        addReason("UNDO_VERIFICATION_MISSING", RECEIPT_ONLY);
        continue;
      }
      if ((raw.receiptMissing === true || raw.receiptUnavailable === true) && raw.verification !== "state") {
        addReason("UNDO_VERIFICATION_MISSING", RECEIPT_ONLY);
        continue;
      }
      if (seenTargets.has(target.uuid)) addReason("UNDO_AMBIGUOUS", AMBIGUOUS_TARGET);
      seenTargets.add(target.uuid);
      if (affected.length !== 0) {
        addReason("UNDO_AMBIGUOUS", UNEXPECTED_AFFECTED);
        continue;
      }
      const revision = revisionOf(rawTarget);
      if (!revision) {
        addReason("UNDO_VERIFICATION_MISSING", MISSING_REVISION);
        continue;
      }

      if (action === "update") {
        if (changes.length === 0) {
          addReason("UNDO_VERIFICATION_MISSING", MISSING_CHANGES);
          continue;
        }
        const fields: string[] = [];
        const entries: [string, unknown][] = [];
        let valid = true;
        for (const change of changes) {
          if (fields.includes(change.field)) {
            addReason("UNDO_AMBIGUOUS", DUPLICATE_FIELD);
            valid = false;
            break;
          }
          const segments = change.field.split(".");
          if (change.field.length > 1024 || segments.some(segment => !segment ||
              ["__proto__", "prototype", "constructor"].includes(segment))) {
            addReason("UNDO_UNSUPPORTED", UNSUPPORTED_FIELD);
            valid = false;
            break;
          }
          fields.push(change.field);
          entries.push([change.field, change.before]);
        }
        if (!valid) continue;
        const patch = Object.fromEntries(entries);
        candidates.push({
          operation: "patch", sourceAction: "update", targetUuid: target.uuid, target,
          fields, expectedRevision: revision, input: { uuid: target.uuid, expectedRevision: revision, patch },
          changes
        });
      } else {
        candidates.push({
          operation: "delete", sourceAction: "create", targetUuid: target.uuid, target,
          fields: [], expectedRevision: revision, input: { uuid: target.uuid, expectedRevision: revision }, changes: []
        });
      }
    }
  }

  const operations = candidates.reverse();
  if (reasons.length === 0 && operations.length === 0) addReason("UNDO_UNSUPPORTED", NO_CHANGES);
  return {
    ok: reasons.length === 0 && operations.length > 0,
    sourceRequestId, sourceHash, targets, operations, reasons
  };
}

/**
 * Checks the plan returned by the world for one inverse operation. It rejects
 * plans that do not pin the recorded revision, that change another record, or
 * whose before/after values are not the exact inverse of the recorded change.
 */
export function validateInversePlan(operation: UndoOperation, plan: Plan): UndoReason | null {
  const candidate: unknown = plan;
  if (!isRecord(candidate) || !Array.isArray(candidate.steps) || !Array.isArray(candidate.checks)) {
    return reason("UNDO_VERIFICATION_MISSING", MISSING_PLAN);
  }
  const checks = candidate.checks as unknown[];
  if (checks.some(check => !isRecord(check) || typeof check.uuid !== "string" || typeof check.revision !== "string")) {
    return reason("UNDO_VERIFICATION_MISSING", MISSING_PLAN);
  }
  const targetCheck = checks.find(check => isRecord(check) && check.uuid === operation.targetUuid) as
    { uuid: string; revision: string } | undefined;
  if (!targetCheck || targetCheck.revision !== operation.expectedRevision) {
    return reason("UNDO_VERIFICATION_MISSING", MISSING_CHECKS);
  }
  const steps = candidate.steps as unknown[];
  if (steps.length !== 1) return reason("UNDO_AMBIGUOUS", AMBIGUOUS_PLAN);
  const step = steps[0];
  if (!isRecord(step)) return reason("UNDO_AMBIGUOUS", AMBIGUOUS_PLAN);
  const stepTarget = step.target;
  if (!isRecord(stepTarget) || stepTarget.uuid !== operation.targetUuid || step.uuid !== operation.targetUuid) {
    return operation.operation === "delete" ? reason("UNDO_DIVERGENT", DIVERGENT) : reason("UNDO_AMBIGUOUS", AMBIGUOUS_PLAN);
  }
  if (typeof stepTarget.revision !== "string") return reason("UNDO_VERIFICATION_MISSING", MISSING_CHECKS);
  if (stepTarget.revision !== operation.expectedRevision) return reason("UNDO_DIVERGENT", DIVERGENT);

  if (operation.operation === "patch") {
    if (step.action !== "update") return reason("UNDO_AMBIGUOUS", AMBIGUOUS_PLAN);
    if (checks.length !== 1) return reason("UNDO_AMBIGUOUS", AMBIGUOUS_PLAN);
    if (!Array.isArray(step.affected)) return reason("UNDO_VERIFICATION_MISSING", MISSING_PLAN);
    if (step.affected.length !== 0) return reason("UNDO_AMBIGUOUS", AMBIGUOUS_PLAN);
    if (!Array.isArray(step.changes) || step.changes.length !== operation.changes.length) {
      return reason("UNDO_DIVERGENT", DIVERGENT);
    }
    const plannedFields = new Set<string>();
    for (const change of operation.changes) {
      const planned = step.changes.find(item => isRecord(item) && item.field === change.field) as
        Record<string, unknown> | undefined;
      if (!planned || plannedFields.has(change.field) || !("before" in planned) || !("after" in planned)) {
        return reason("UNDO_DIVERGENT", DIVERGENT);
      }
      if (!sameValue(planned.before, change.after) || !sameValue(planned.after, change.before)) {
        return reason("UNDO_DIVERGENT", DIVERGENT);
      }
      plannedFields.add(change.field);
    }
    return null;
  }

  if (step.action !== "delete") return reason("UNDO_DIVERGENT", DIVERGENT);
  if (checks.some(check => isRecord(check) && check.uuid !== operation.targetUuid)) {
    return reason("UNDO_DEPENDENCIES", DEPENDENCIES);
  }
  if (checks.length !== 1) return reason("UNDO_AMBIGUOUS", AMBIGUOUS_PLAN);
  if (!Array.isArray(step.affected) || step.affected.some(item => !isRecord(item) || typeof item.uuid !== "string")) {
    return reason("UNDO_VERIFICATION_MISSING", MISSING_PLAN);
  }
  if (step.affected.some(item => isRecord(item) && item.uuid !== operation.targetUuid)) {
    return reason("UNDO_DEPENDENCIES", DEPENDENCIES);
  }
  if (step.affected.length !== 1) return reason("UNDO_AMBIGUOUS", AMBIGUOUS_PLAN);
  return null;
}
