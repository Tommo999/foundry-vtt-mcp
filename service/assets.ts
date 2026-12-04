import { randomBytes, timingSafeEqual } from "node:crypto";
import { link, open } from "node:fs/promises";
import { dirname } from "node:path";
import type { Readable } from "node:stream";
import { MAX_IMAGE_BYTES } from "../module/image-format.mjs";
import { AssetFiles, assetFilename, collision, managedPath, missing, sameFile, type Fingerprint } from "./asset-files.ts";
import { Engine } from "./engine.ts";
import { WorldError } from "./foundry.ts";
import { digest, type Audit, type Identity, type Result } from "./storage.ts";

export const MAX_FILES = 20;
export const MAX_BATCH_BYTES = 40 * 1024 * 1024;
const LINK_LIFETIME = 10 * 60 * 1000;
const createId = () => randomBytes(16).toString("hex");

type Phase = "queued" | "receiving" | "ready" | "rollback" | "confirmed" | "rejected";
type Problem = { code: string; message: string };
type AssetFile = { name: string; path: string; phase: Phase; size?: number; stage?: string; fingerprint?: Fingerprint; error?: Problem };
type Reference = { uuid: string; name: string; documentName: string };
export type AssetJob = Identity & {
  id: string; requestId: string; hash: string; operation: "upload_asset" | "move_asset";
  userName: string; folder?: string; source?: string; expires: number; claimed?: boolean;
  files: AssetFile[]; checkedAt?: number;
};

const issue = (error: unknown): Problem => error instanceof WorldError ? { code: error.code, message: error.message } :
  { code: "UNKNOWN", message: "The asset operation could not be verified. Check the original request ID." };
const fail = (code: string, message: string): never => { throw new WorldError(code, message); };

function match(expected: string, supplied: string) {
  return /^[a-f0-9]{64}$/.test(supplied) && timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(supplied, "hex"));
}

async function syncDirectory(path: string) {
  const dir = await open(dirname(path), "r");
  try { await dir.sync(); } finally { await dir.close(); }
}

export class Assets {
  #engine: Engine;
  #files?: AssetFiles;
  constructor(engine: Engine, root?: string) {
    this.#engine = engine;
    if (root) this.#files = new AssetFiles(root);
  }
  get #store() { return this.#engine.store; }
  get #disk() { return this.#files ?? fail("ASSETS_UNAVAILABLE", "The managed asset storage is not configured."); }

  async #authority(identity: Identity, move = false, folder?: string) {
    const existing = folder ? await this.#disk.existingFolder(folder) : undefined;
    return this.#engine.world.call<{ userName: string }>(identity, "assetAuthority", { move, folder: existing });
  }
  #referenceCheck(identity: Identity, source: string) {
    return this.#engine.world.call<Reference[]>(identity, "assetReferences", { path: source });
  }
  #ticket(job: AssetJob, claimed = false) {
    return `${job.id}.${this.#store.seal([claimed ? "upload-session" : "upload-link", job.id, job.expires])}`;
  }
  #jobFromTicket(token: string, claimed: boolean) {
    const [id, signature, extra] = token.split(".");
    if (extra !== undefined || !/^[a-f0-9]{32}$/.test(id) || !signature) return fail("FORBIDDEN", "Invalid upload link.");
    const job = this.#store.assetById(id);
    if (!job || job.operation !== "upload_asset" || !match(this.#ticket(job, claimed).split(".")[1], signature)) {
      return fail("FORBIDDEN", "Invalid upload link.");
    }
    return job;
  }

  #existing(identity: Identity, requestId: string, hash: string) {
    const job = this.#store.getAsset(identity, requestId);
    if (this.#store.get(identity, requestId) || (job && job.hash !== hash)) {
      fail("REQUEST_ID_REUSED", "Use a new request ID for different input.");
    }
    return job;
  }

  #response(job: AssetJob) {
    const steps = job.files.map((file, index) => ({
      index, operation: job.operation, path: file.path, name: file.name,
      state: file.phase === "queued" ? "not_run" : ["confirmed", "rejected"].includes(file.phase) ? file.phase : "unknown",
      changes: file.phase === "confirmed" ? [this.#result(job, file)] : [],
      ...(file.error ? { error: file.error } : {})
    }));
    const state = job.operation === "upload_asset" && !job.claimed
      ? Date.now() >= job.expires ? "expired" : "awaiting_files"
      : steps.some(step => step.state === "unknown" || step.state === "not_run") ? "in_progress" : "complete";
    return { worldId: job.worldId, requestId: job.requestId, assetState: state, steps };
  }

  #result(job: AssetJob, file: AssetFile): Result {
    return {
      action: job.source ? "update" : "create",
      target: { id: file.path, uuid: file.path, worldId: job.worldId, name: file.name, documentName: "Asset", parentUuid: null },
      changes: [{ field: "path", before: job.source ?? null, after: file.path }], affected: []
    };
  }

  #reject(job: AssetJob, file: AssetFile, error: Problem) {
    Object.assign(file, { phase: "rejected", error });
    this.#store.saveAsset(job);
  }

  async #discardStage(job: AssetJob, file: AssetFile) {
    if (!file.stage) return;
    const stage = await this.#disk.staging(file.stage);
    await this.#disk.discard(stage);
    await syncDirectory(stage);
    delete file.stage;
    this.#store.saveAsset(job);
  }

  #confirm(job: AssetJob, file: AssetFile) {
    Object.assign(file, { phase: "confirmed", error: undefined });
    delete file.stage;
    const audit: Audit = {
      ...this.#result(job, file), id: this.#store.seal(["asset-audit", job.id, job.files.indexOf(file)]).slice(0, 16),
      worldId: job.worldId, userId: job.userId, userName: job.userName, requestId: job.requestId, at: new Date().toISOString()
    };
    this.#store.saveAsset(job, audit);
  }

  startUpload(identity: Identity, folder: string, requestId: string, origin?: string) {
    return this.#engine.runSerialized(identity.worldId, async () => {
      void this.#disk;
      if (!origin?.startsWith("https://")) fail("ASSETS_UNAVAILABLE", "Browser uploads require an HTTPS MCP endpoint.");
      folder = managedPath(folder);
      const hash = digest(["upload_asset", folder]);
      let job = this.#existing(identity, requestId, hash);
      if (!job) {
        const { userName } = await this.#authority(identity, false, folder);
        await this.#engine.ensureAssetAudit(identity.worldId);
        job = { ...identity, id: createId(), requestId, hash, userName, folder, operation: "upload_asset", expires: Date.now() + LINK_LIFETIME, files: [] };
        this.#store.saveAsset(job);
      }
      const active = !job.claimed && job.expires > Date.now();
      return { ...this.#response(job), ...(active ? { uploadUrl: `${origin}/asset-upload#${this.#ticket(job)}`, expiresAt: new Date(job.expires).toISOString() } : {}) };
    });
  }

  claim(token: string, selected: { name: string; size: number }[]) {
    const supplied = this.#jobFromTicket(token, false);
    return this.#engine.runSerialized(supplied.worldId, async () => {
      const job = this.#jobFromTicket(token, false);
      if (job.expires <= Date.now()) fail("UPLOAD_EXPIRED", "This upload link expired.");
      if (job.claimed) fail("UPLOAD_USED", "This upload link was already used.");
      if (selected.length < 1 || selected.length > MAX_FILES || selected.reduce((total, file) => total + file.size, 0) > MAX_BATCH_BYTES) {
        fail("BATCH_LIMIT", "Select 1–20 files totaling no more than 40 MiB.");
      }
      await this.#authority(job, false, job.folder);
      job.claimed = true;
      job.files = selected.map(({ name, size }) => {
        try {
          name = assetFilename(name);
          if (size < 1 || size > MAX_IMAGE_BYTES) fail("ASSET_TOO_LARGE", "Images must be nonempty and at most 4 MiB.");
          return { name, path: managedPath(`${job.folder}/${name}`), size, phase: "queued" };
        } catch (error) {
          return { name, path: "", size, phase: "rejected", error: issue(error) };
        }
      });
      this.#store.saveAsset(job);
      return { ...this.#response(job), session: this.#ticket(job, true) };
    });
  }

  uploadFile(token: string, index: number, body: Readable) {
    const supplied = this.#jobFromTicket(token, true);
    return this.#engine.runSerialized(supplied.worldId, async () => {
      const job = this.#jobFromTicket(token, true);
      const file = job.files[index];
      if (!job.claimed || !file) return fail("INVALID_ARGUMENT", "Select a file from the upload batch.");
      if (file.phase !== "queued") {
        if (file.phase === "ready") await this.#recoverFile(job, file);
        return this.#response(job);
      }
      if (job.expires <= Date.now()) {
        this.#reject(job, file, { code: "UPLOAD_EXPIRED", message: "This upload link expired." });
        return this.#response(job);
      }
      try {
        await this.#authority(job, false, job.folder);
        if (!await this.#disk.absent(file.path)) fail("ASSET_EXISTS", "The destination already exists.");
        file.stage = createId();
        file.phase = "receiving";
        this.#store.saveAsset(job);
        const staged = await this.#disk.staging(file.stage);
        file.fingerprint = await this.#disk.stage(body, staged, file.name, file.size!);
        await syncDirectory(staged);
        file.phase = "ready";
        this.#store.saveAsset(job);
        await this.#recoverFile(job, file);
      } catch (error) {
        if (file.phase !== "receiving" && file.phase !== "queued") throw error;
        this.#reject(job, file, issue(error));
        await this.#discardStage(job, file);
      }
      await this.#engine.publishAssetAudit(job.worldId);
      return this.#response(job);
    });
  }

  async previewMove(identity: Identity, sourcePath: string, destinationFolder: string) {
    await this.#authority(identity, true);
    const source = managedPath(sourcePath);
    const name = assetFilename(source.split("/").at(-1)!);
    const path = managedPath(`${managedPath(destinationFolder)}/${name}`);
    if (path === source) fail("INVALID_ARGUMENT", "Choose a different destination folder.");
    let fingerprint: Fingerprint | undefined;
    try { fingerprint = await this.#disk.fingerprint(await this.#disk.destination(source)); }
    catch (error) { if (!missing(error)) throw error; }
    if (!fingerprint) return fail("NOT_FOUND", "The managed image is missing.");
    const [references, absent] = await Promise.all([this.#referenceCheck(identity, source), this.#disk.absent(path)]);
    const blocked = references.length > 0 || !absent;
    const expires = Date.now() + LINK_LIFETIME;
    return { source, destination: path, references, destinationExists: !absent, blocked,
      ...(blocked ? {} : { confirmation: `${expires}.${this.#store.seal(["asset-move", identity, source, path, fingerprint, expires])}` }),
      fingerprint };
  }

  move(identity: Identity, source: string, folder: string, confirmation: string, requestId: string) {
    return this.#engine.runSerialized(identity.worldId, async () => {
      const hash = digest(["move_asset", managedPath(source), managedPath(folder), confirmation]);
      let job = this.#existing(identity, requestId, hash);
      if (!job) {
        const { userName } = await this.#authority(identity, true);
        const plan = await this.previewMove(identity, source, folder);
        const [expiry, seal] = confirmation.split(".");
        const expires = Number(expiry);
        if (plan.blocked) fail("ASSET_MOVE_BLOCKED", "The asset has references or its destination exists. Run a fresh move preview.");
        if (expires <= Date.now() || !match(this.#store.seal(["asset-move", identity, plan.source, plan.destination, plan.fingerprint, expires]), seal ?? "")) {
          fail("STALE", "The source or preview changed. Run a fresh move preview.");
        }
        await this.#engine.ensureAssetAudit(identity.worldId);
        job = { ...identity, requestId, hash, id: createId(), userName, operation: "move_asset", source: plan.source, expires,
          files: [{ name: plan.destination.split("/").at(-1)!, path: plan.destination, phase: "ready", fingerprint: plan.fingerprint }] };
        this.#store.saveAsset(job);
      }
      return this.#recover(job);
    });
  }

  async #recoverFile(job: AssetJob, file: AssetFile) {
    if (file.phase !== "ready" && file.phase !== "rollback") return;
    const expected = file.fingerprint!;
    const source = job.source ? await this.#disk.destination(job.source) : await this.#disk.staging(file.stage!);
    const original = await this.#disk.fingerprint(source);
    let target: string | undefined;
    try { target = await this.#disk.destination(file.path); }
    catch (error) { if (!missing(error)) throw error; }
    const existing = target && await this.#disk.fingerprint(target) || undefined;
    if (file.phase === "rollback") {
      if (existing && !sameFile(expected, existing)) fail("UNKNOWN", "The rollback destination has changed.");
      if (existing && !sameFile(expected, original)) fail("UNKNOWN", "The original now needs manual review.");
      if (existing && target) { await this.#disk.discard(target); await syncDirectory(target); }
      this.#reject(job, file, file.error!);
      await this.#discardStage(job, file);
      return;
    }
    if (existing && !sameFile(expected, existing)) {
      this.#reject(job, file, { code: "ASSET_EXISTS", message: "The destination already exists." });
      await this.#discardStage(job, file);
      return;
    }
    if (!original && existing) {
      await syncDirectory(source);
      this.#confirm(job, file);
      return;
    }
    if (!sameFile(expected, original)) fail("UNKNOWN", "The source file changed during the operation.");

    try {
      await this.#authority(job, !!job.source, job.folder);
      if (job.source && (await this.#referenceCheck(job, job.source)).length) fail("ASSET_IN_USE", "The source is referenced by a Foundry record.");
    } catch (error) {
      if (error instanceof WorldError && ["FORBIDDEN", "ASSET_IN_USE"].includes(error.code)) {
        if (existing) {
          file.phase = "rollback";
          file.error = issue(error);
          this.#store.saveAsset(job);
          await this.#recoverFile(job, file);
        } else {
          this.#reject(job, file, issue(error));
          await this.#discardStage(job, file);
        }
        return;
      }
      throw error;
    }

    target ??= await this.#disk.destination(file.path, true);
    if (!existing) {
      try { await link(source, target); }
      catch (error) {
        if (collision(error)) {
          this.#reject(job, file, { code: "ASSET_EXISTS", message: "The destination already exists." });
          await this.#discardStage(job, file);
          return;
        }
        throw error;
      }
    }
    await syncDirectory(target);
    if (job.source && (await this.#referenceCheck(job, job.source)).length) {
      file.phase = "rollback";
      file.error = { code: "ASSET_IN_USE", message: "A Foundry record referenced the image after the preview." };
      this.#store.saveAsset(job);
      await this.#recoverFile(job, file);
      return;
    }
    await this.#disk.discard(source);
    await syncDirectory(source);
    this.#confirm(job, file);
  }

  async #recover(job: AssetJob) {
    job.checkedAt = Date.now();
    this.#store.saveAsset(job);
    for (const file of job.files) {
      try {
        if (file.phase === "queued" && job.expires <= Date.now()) {
          this.#reject(job, file, { code: "UPLOAD_EXPIRED", message: "The image was not received before the link expired." });
        } else if (file.phase === "receiving") {
          this.#reject(job, file, { code: "UPLOAD_INTERRUPTED", message: "The image transfer was interrupted. Start a new batch to retry this file." });
          await this.#discardStage(job, file);
        } else if (file.phase === "rejected" && file.stage) {
          await this.#discardStage(job, file);
        } else if (file.phase === "ready" || file.phase === "rollback") {
          await this.#recoverFile(job, file);
        }
      } catch (error) {
        if (file.phase !== "rejected") file.error = issue(error);
        this.#store.saveAsset(job);
      }
    }
    await this.#engine.publishAssetAudit(job.worldId);
    return this.#response(job);
  }

  status(identity: Identity, requestId: string) {
    return this.#engine.runSerialized(identity.worldId, async () => {
      const job = this.#store.getAsset(identity, requestId);
      if (job) return this.#recover(job);
      return undefined;
    });
  }

  uploadIdentity(token: string, claimed: boolean): Identity {
    const { worldId, userId } = this.#jobFromTicket(token, claimed);
    return { worldId, userId };
  }

  uploadStatus(token: string) {
    const job = this.#jobFromTicket(token, true);
    if (!job.claimed || job.expires <= Date.now()) fail("UPLOAD_EXPIRED", "Check the request ID in Foundry MCP for final results.");
    return this.status(job, job.requestId);
  }

  async reconcile() {
    if (!this.#files) return;
    const jobs = this.#store.pendingAssets(Date.now());
    for (const { worldId, userId, requestId } of jobs) await this.status({ worldId, userId }, requestId);
  }
}
