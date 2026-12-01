import { createHash } from "node:crypto";
import { constants, createWriteStream } from "node:fs";
import { lstat, mkdir, open, realpath, unlink } from "node:fs/promises";
import { join } from "node:path";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { dataPath, imageMime, matchesImage, MAX_IMAGE_BYTES } from "../module/image-format.mjs";
import { WorldError } from "./foundry.ts";

export const MANAGED = "assets/mcp-managed";
export const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT";
export const collision = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "EEXIST";

export function managedPath(path: string) {
  const segments = dataPath(path);
  if (!segments || segments[0] !== "assets" || segments[1] !== "mcp-managed" ||
      segments.join("/").length > 1024 || segments.length > 12 || segments.some(segment => Buffer.byteLength(segment) > 255)) {
    throw new WorldError("INVALID_ARGUMENT", `Use a path inside ${MANAGED}.`);
  }
  return segments.join("/");
}

export function assetFilename(name: string) {
  const segments = dataPath(name);
  if (segments?.length !== 1 || segments[0] !== name || !imageMime(name) || Buffer.byteLength(name) > 255) {
    throw new WorldError("INVALID_ASSET", "Use a PNG, JPEG, GIF, or WebP filename.");
  }
  return segments[0];
}

export type Fingerprint = { dev: string; ino: string; size: number; sha256: string };
export const sameFile = (expected: Fingerprint, actual?: Fingerprint) => !!actual &&
  expected.dev === actual.dev && expected.ino === actual.ino && expected.size === actual.size && expected.sha256 === actual.sha256;

export class AssetFiles {
  #root: string;
  constructor(root: string) { this.#root = root; }

  async #directory(segments: string[], create = false) {
    let current = this.#root;
    if (await realpath(current) !== current) throw new WorldError("INVALID_ASSET_PATH", "The asset root must be a real directory.");
    for (const segment of segments) {
      current = join(current, segment);
      if (create) await mkdir(current).catch(error => { if (!collision(error)) throw error; });
      if (!(await lstat(current)).isDirectory()) throw new WorldError("INVALID_ASSET_PATH", "The asset path must contain real directories.");
    }
    return current;
  }

  async destination(path: string, create = false) {
    const segments = managedPath(path).split("/").slice(2);
    const name = segments.pop();
    if (!name) throw new WorldError("INVALID_ARGUMENT", "Select an image, not the managed directory.");
    return join(await this.#directory(["files", ...segments], create), name);
  }

  async existingFolder(path: string) {
    const segments = managedPath(path).split("/");
    while (segments.length > 2) {
      try {
        await this.#directory(["files", ...segments.slice(2)]);
        break;
      } catch (error) {
        if (!missing(error)) throw error;
        segments.pop();
      }
    }
    return segments.join("/");
  }

  async staging(key: string) {
    if (!/^[a-f0-9]{32}$/.test(key)) throw new Error("Invalid staging ID");
    return join(await this.#directory(["stage"]), key);
  }

  async stage(body: Readable, path: string, name: string, expectedSize: number) {
    let size = 0;
    const guard = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        size += chunk.length;
        if (size > expectedSize || size > MAX_IMAGE_BYTES) callback(new WorldError("ASSET_TOO_LARGE", "The image exceeds its declared size or 4 MiB."));
        else callback(null, chunk);
      }
    });
    await pipeline(body, guard, createWriteStream(path, { flags: "wx", mode: 0o644 }), { signal: AbortSignal.timeout(45000) });
    if (size !== expectedSize) throw new WorldError("INVALID_ASSET", "The upload size does not match the selected file.");
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const bytes = await file.readFile();
      if (!matchesImage(bytes, imageMime(name)!)) throw new WorldError("INVALID_ASSET", "The file does not match its image format.");
      await file.sync();
      const stat = await file.stat({ bigint: true });
      return { dev: String(stat.dev), ino: String(stat.ino), size, sha256: createHash("sha256").update(bytes).digest("hex") };
    } finally { await file.close(); }
  }

  async fingerprint(path: string): Promise<Fingerprint | undefined> {
    try {
      const pathStat = await lstat(path);
      if (!pathStat.isFile() || pathStat.size > MAX_IMAGE_BYTES) throw new WorldError("INVALID_ASSET_PATH", "Expected a regular managed image.");
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const stat = await file.stat({ bigint: true });
        if (!stat.isFile() || stat.size > MAX_IMAGE_BYTES) throw new WorldError("INVALID_ASSET_PATH", "Expected a regular managed image.");
        const bytes = await file.readFile();
        return { dev: String(stat.dev), ino: String(stat.ino), size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
      } finally { await file.close(); }
    } catch (error) { if (missing(error)) return undefined; throw error; }
  }

  async absent(path: string) {
    try {
      await lstat(await this.destination(path));
      return false;
    } catch (error) { if (missing(error)) return true; throw error; }
  }

  async discard(path: string) { await unlink(path).catch(error => { if (!missing(error)) throw error; }); }
}
