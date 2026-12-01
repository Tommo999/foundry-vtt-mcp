import { MAX_IMAGE_BYTES, dataPath, imageMime, matchesImage } from "./image-format.mjs";

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

function requireBrowse() {
  if (!game.user.hasPermission("FILES_BROWSE")) fail("FORBIDDEN", "This Foundry user cannot browse files.");
}

async function directory(folder) {
  const listing = await foundry.applications.apps.FilePicker.browse("data", folder);
  const limited = !game.user.isGM;
  if (listing.private && limited) return { folders: [], files: [], hidden: true };
  const parent = folder ? folder.split("/").map(decodeURIComponent).join("/") + "/" : "";
  const paths = entries => [...new Set((entries ?? []).map(path => dataPath(path)?.join("/"))
    .filter(path => path?.startsWith(parent) && !path.slice(parent.length).includes("/")))].sort();
  const privateDirs = new Set(limited ? paths(listing.privateDirs) : []);
  return { folders: paths(listing.dirs).filter(path => !privateDirs.has(path)), files: paths(listing.files), hidden: false };
}

export async function browseAssets({ folder = "", offset = 0, limit = 50 }) {
  requireBrowse();
  const path = folder === "" ? [] : dataPath(folder);
  if (!path) fail("INVALID_ARGUMENT", "Use a relative Foundry Data folder.");
  const encoded = path.map(encodeURIComponent).join("/");
  await requireVisibleFolder(encoded);
  const { folders, files } = await directory(encoded);
  const entries = [...folders.map(path => ({ path, kind: "folder" })),
    ...files.filter(imageMime).map(path => ({ path, kind: "image", mimeType: imageMime(path) }))];
  return { entries: entries.slice(offset, offset + limit), nextOffset: offset + limit < entries.length ? offset + limit : null };
}

export async function searchAssets({ folder = "", query, cursor, limit = 50 }) {
  requireBrowse();
  const root = folder === "" ? [] : dataPath(folder);
  if (!root) fail("INVALID_ARGUMENT", "Use a relative Foundry Data folder.");
  await requireVisibleFolder(root.map(encodeURIComponent).join("/"));
  const position = cursor?.folder ? dataPath(cursor.folder) : [];
  if (!position || (cursor && root.some((segment, i) => segment !== position[i]))) fail("INVALID_ARGUMENT", "Use the search cursor returned for this folder.");
  const stack = [root];
  const results = [];
  const term = query.toLowerCase();
  let visited = 0;
  while (stack.length) {
    const current = stack.pop();
    const diverges = current.findIndex((segment, i) => segment !== position[i]);
    if (cursor && diverges >= 0 && position[diverges] !== undefined && current[diverges] < position[diverges]) continue;
    const ancestor = cursor && diverges === -1 && current.length < position.length;
    const path = current.join("/");
    if (!ancestor && visited >= 100) return { entries: results, nextCursor: { folder: path, offset: 0 } };
    const { folders, files } = await directory(current.map(encodeURIComponent).join("/"));
    // Reverse the stack insertion order so sibling folders are searched in lexical order.
    for (const child of folders.reverse()) stack.push(child.split("/"));
    if (ancestor) continue;
    visited++;
    for (let i = cursor && cursor.folder === path ? cursor.offset : 0; i < files.length; i++) {
      const path = files[i];
      const mimeType = imageMime(path);
      if (mimeType && path.split("/").at(-1).toLowerCase().includes(term)) {
        if (results.length === limit) return { entries: results, nextCursor: { folder: current.join("/"), offset: i } };
        results.push({ path, mimeType });
      }
    }
  }
  return { entries: results, nextCursor: null };
}

async function requireVisibleFolder(folder) {
  if (game.user.isGM || !folder) return;
  // Verify each parent listing. Foundry can return an empty listing for a private leaf.
  const segments = folder.split("/");
  for (let i = 0; i < segments.length; i++) {
    const prefix = segments.slice(0, i + 1);
    const { folders } = await directory(prefix.slice(0, -1).join("/"));
    if (!folders.includes(prefix.map(decodeURIComponent).join("/"))) fail("NOT_FOUND", "The folder is unavailable in Foundry Data.");
  }
}

export async function assetAuthority({ move = false, folder } = {}) {
  requireBrowse();
  if (!game.user.hasPermission("FILES_UPLOAD") || (move && game.user.role !== CONST.USER_ROLES.GAMEMASTER)) {
    fail("FORBIDDEN", move ? "Only a GM can move managed assets." : "This Foundry user cannot upload files.");
  }
  if (folder && !game.user.isGM) {
    const encoded = dataPath(folder).map(encodeURIComponent).join("/");
    try {
      await requireVisibleFolder(encoded);
      if ((await directory(encoded)).hidden) fail("NOT_FOUND", "The folder is unavailable.");
    } catch (error) {
      if (error.code !== "NOT_FOUND") throw error;
      fail("FORBIDDEN", "This Foundry user cannot upload to that folder.");
    }
  }
  return { userName: game.user.name };
}

export async function assetReferences({ path }) {
  await assetAuthority({ move: true });
  function references(value) {
    if (typeof value === "string") {
      let decoded = value;
      try { decoded = decodeURIComponent(value); } catch { /* Keep the original string. */ }
      const quoted = [...value.matchAll(/=(?:"([^"]*)"|'([^']*)')/g)]
        .map(match => (match[1] ?? match[2]).replace(/&(?:amp|apos|quot|#39|#34);/g, entity =>
          ({ "&amp;": "&", "&apos;": "'", "&quot;": '"', "&#39;": "'", "&#34;": '"' })[entity]))
        .map(candidate => { try { return decodeURIComponent(candidate); } catch { return candidate; } });
      const candidates = [decoded, ...quoted, ...decoded.split(/[\s"'<>()[\]]+/)].map(candidate => {
        const prefix = candidate.indexOf("assets/mcp-managed/");
        return prefix >= 0 && (prefix === 0 || candidate[prefix - 1] === "/") ? candidate.slice(prefix) : candidate;
      });
      return candidates.some(candidate => {
        if (candidate === path || candidate.startsWith(path + "?") || candidate.startsWith(path + "#")) return true;
        if (!candidate.startsWith("assets/mcp-managed/")) return false;
        // A static prefix is sufficient to rule out a wildcard reference, including brace or bracket patterns.
        const wildcard = candidate.search(/[?*{\[]/);
        return wildcard >= 0 && path.startsWith(candidate.slice(0, wildcard));
      });
    }
    return Boolean(value && typeof value === "object" && Object.values(value).some(references));
  }
  const matches = [];
  for (const collection of game.collections.values()) {
    for (const doc of collection?.contents ?? []) {
      if (!doc.toObject || doc.getFlag?.("foundry-mcp", "internal") || !references(doc.toObject())) continue;
      matches.push({ uuid: doc.uuid, name: doc.name, documentName: doc.documentName });
      if (matches.length === 50) return matches;
    }
  }
  return matches;
}

export async function viewAsset({ path }) {
  requireBrowse();
  const segments = dataPath(path);
  if (!segments) fail("INVALID_ARGUMENT", "Use a relative Foundry Data image path.");
  const mimeType = imageMime(segments.at(-1));
  if (!mimeType) {
    fail("INVALID_ARGUMENT", "Use a PNG, JPEG, GIF, or WebP image.");
  }
  const canonical = segments.join("/");
  const encoded = segments.map(encodeURIComponent);
  const folder = encoded.slice(0, -1).join("/");
  await requireVisibleFolder(folder);
  const { files } = await directory(folder);
  if (!files.includes(canonical)) {
    fail("NOT_FOUND", "The image is unavailable in Foundry Data.");
  }

  const url = new URL(encoded.join("/"), location.href);
  const response = await fetch(url, {
    mode: "same-origin", credentials: "same-origin", redirect: "error", signal: AbortSignal.timeout(15000)
  });
  if (!response.ok || !response.body) fail("NOT_FOUND", "The image could not be opened in Foundry.");
  if (Number(response.headers.get("content-length")) > MAX_IMAGE_BYTES) {
    await response.body.cancel();
    fail("ASSET_TOO_LARGE", "Images must be 4 MiB or smaller.");
  }

  let size = 0;
  const chunks = [];
  const reader = response.body.getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_IMAGE_BYTES) {
        await reader.cancel();
        fail("ASSET_TOO_LARGE", "Images must be 4 MiB or smaller.");
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }

  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  if (!matchesImage(bytes, mimeType)) fail("INVALID_ASSET", "The file does not match its image format.");
  const blocks = [];
  for (let start = 0; start < size; start += 16384) {
    blocks.push(String.fromCharCode(...bytes.subarray(start, start + 16384)));
  }
  return { path: canonical, mimeType, size, data: btoa(blocks.join("")) };
}
