const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MIME_TYPES = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp"
};

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

function dataPath(path) {
  if (typeof path !== "string") return null;
  try {
    const segments = path.split("/").map(segment => decodeURIComponent(segment));
    if (segments.some(segment => !segment || segment.startsWith(".") || /[\x00-\x1f\x7f%/\\:#?]/.test(segment))) return null;
    return segments;
  } catch { return null; }
}

function matchesImage(bytes, mimeType) {
  const startsWith = (signature, offset = 0) => signature.every((byte, index) => bytes[offset + index] === byte);
  switch (mimeType) {
    case "image/png": return startsWith([137, 80, 78, 71, 13, 10, 26, 10]);
    case "image/jpeg": return startsWith([255, 216, 255]);
    case "image/gif": return startsWith([71, 73, 70, 56]) && [55, 57].includes(bytes[4]) && bytes[5] === 97;
    case "image/webp": return startsWith([82, 73, 70, 70]) && startsWith([87, 69, 66, 80], 8);
    default: return false;
  }
}

export async function viewAsset({ path }) {
  if (!game.user.hasPermission("FILES_BROWSE")) fail("FORBIDDEN", "This Foundry user cannot browse files.");
  const segments = dataPath(path);
  if (!segments) fail("INVALID_ARGUMENT", "Use a relative Foundry Data image path.");
  const extension = segments.at(-1).split(".").at(-1).toLowerCase();
  if (!Object.hasOwn(MIME_TYPES, extension) || !segments.at(-1).includes(".")) {
    fail("INVALID_ARGUMENT", "Use a PNG, JPEG, GIF, or WebP image.");
  }
  const mimeType = MIME_TYPES[extension];
  const canonical = segments.join("/");
  const encoded = segments.map(encodeURIComponent);
  const folder = encoded.slice(0, -1).join("/");
  const listing = await foundry.applications.apps.FilePicker.browse("data", folder);
  if (!listing.files.some(file => dataPath(file)?.join("/") === canonical)) {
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
