import { createHash, randomBytes } from "node:crypto";
import { WorldError } from "./foundry.ts";
import type { Grant, ManagedStore } from "./managed-storage.ts";

type Job = { id: string; method: string; args: unknown; playerId: string };
type Pending = { grantId: string; resolve: (value: unknown) => void; reject: (error: WorldError) => void; timer: ReturnType<typeof setTimeout>; monitor: ReturnType<typeof setInterval> };
type Poll = { resolve: (job: Job | null) => void; timer: ReturnType<typeof setTimeout>; cleanup: () => void };
const hash = (token: string) => createHash("sha256").update(token).digest("hex");

export class PlayerLink {
  #store: ManagedStore;
  #queues = new Map<string, Job[]>();
  #polls = new Map<string, Poll[]>();
  #pending = new Map<string, Pending>();
  #closed = new Set<string>();
  #shutdown = false;

  constructor(store: ManagedStore) { this.#store = store; }

  issue(grantId: string) {
    const token = randomBytes(32).toString("base64url");
    if (!this.#store.setLink(grantId, hash(token))) throw new Error("Unknown grant.");
    return token;
  }

  authenticate(token: string) {
    const grant = this.#store.byLink(hash(token));
    return grant?.state === "active" && grant.access === "player" && grant.playerId ? grant : undefined;
  }

  next(grant: Grant, waitMs = 25000, signal?: AbortSignal): Promise<Job | null> {
    if (this.#shutdown || signal?.aborted) return Promise.resolve(null);
    if (this.#closed.has(grant.id) || this.#store.get(grant.id)?.state !== "active") return Promise.resolve(null);
    const queue = this.#queues.get(grant.id);
    const job = queue?.shift();
    if (job) return Promise.resolve(job);
    return new Promise(resolve => {
      const polls = this.#polls.get(grant.id) ?? [];
      const finish = (job: Job | null) => {
        const index = polls.indexOf(poll);
        if (index !== -1) polls.splice(index, 1);
        clearTimeout(poll.timer);
        signal?.removeEventListener("abort", abort);
        resolve(job);
      };
      const abort = () => finish(null);
      const poll: Poll = { resolve: finish, cleanup: () => signal?.removeEventListener("abort", abort), timer: setTimeout(() => finish(null), waitMs) };
      polls.push(poll);
      this.#polls.set(grant.id, polls);
      signal?.addEventListener("abort", abort, { once: true });
    });
  }

  requeue(grant: Grant, job: Job) {
    if (!this.#pending.has(job.id) || this.#closed.has(grant.id)) return;
    const poll = this.#polls.get(grant.id)?.shift();
    if (poll) poll.resolve(job);
    else this.#queues.set(grant.id, [job, ...(this.#queues.get(grant.id) ?? [])]);
  }

  closeAll() {
    this.#shutdown = true;
    for (const id of new Set([...this.#polls.keys(), ...this.#queues.keys(), ...[...this.#pending.values()].map(p => p.grantId)])) this.close(id);
  }

  result(grant: Grant, id: string, payload: { result?: unknown; error?: { code: string; message: string } }) {
    const pending = this.#pending.get(id);
    if (!pending || pending.grantId !== grant.id) return false;
    if (this.#store.get(grant.id)?.state !== "active") {
      this.close(grant.id, "Player grant revoked or expired.");
      return false;
    }
    this.#pending.delete(id);
    clearTimeout(pending.timer);
    clearInterval(pending.monitor);
    if (payload.error) pending.reject(new WorldError(payload.error.code, payload.error.message));
    else pending.resolve(payload.result);
    return true;
  }

  call(grant: Grant, method: string, args: unknown, timeoutMs = 30000): Promise<unknown> {
    if (this.#shutdown || this.#closed.has(grant.id) || this.#store.get(grant.id)?.state !== "active") {
      return Promise.reject(new WorldError("WORLD_UNAVAILABLE", "Player link is closed or revoked."));
    }
    const job: Job = { id: randomBytes(24).toString("base64url"), method, args, playerId: grant.playerId! };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(job.id);
        clearInterval(monitor);
        const queue = this.#queues.get(grant.id);
        const index = queue?.findIndex(item => item.id === job.id) ?? -1;
        if (index !== -1) queue!.splice(index, 1);
        reject(new WorldError("WORLD_UNAVAILABLE", "Player link call timed out."));
      }, timeoutMs);
      const monitor = setInterval(() => {
        if (this.#store.get(grant.id)?.state !== "active") this.close(grant.id, "Player grant revoked or expired.");
      }, 100);
      this.#pending.set(job.id, { grantId: grant.id, resolve, reject, timer, monitor });
      const poll = this.#polls.get(grant.id)?.shift();
      if (poll) { clearTimeout(poll.timer); poll.resolve(job); }
      else {
        const queue = this.#queues.get(grant.id) ?? [];
        queue.push(job);
        this.#queues.set(grant.id, queue);
      }
    });
  }

  close(grantId: string, reason = "Player link closed.") {
    this.#closed.add(grantId);
    this.#queues.delete(grantId);
    for (const poll of [...(this.#polls.get(grantId) ?? [])]) { clearTimeout(poll.timer); poll.resolve(null); }
    this.#polls.delete(grantId);
    for (const [id, pending] of this.#pending) {
      if (pending.grantId !== grantId) continue;
      this.#pending.delete(id);
      clearTimeout(pending.timer);
      clearInterval(pending.monitor);
      pending.reject(new WorldError("WORLD_UNAVAILABLE", reason));
    }
  }
}
