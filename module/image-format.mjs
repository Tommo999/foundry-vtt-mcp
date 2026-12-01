export const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MIME_TYPES = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };

export function dataPath(path) {
  if (typeof path !== "string") return null;
  try {
    const segments = path.split("/").map(segment => decodeURIComponent(segment));
    return segments.some(segment => !segment || segment.startsWith(".") || /[\x00-\x1f\x7f%/\\:#?]/.test(segment)) ? null : segments;
  } catch { return null; }
}

export function imageMime(name) {
  const extension = name.split(".").at(-1).toLowerCase();
  return name.includes(".") && Object.hasOwn(MIME_TYPES, extension) ? MIME_TYPES[extension] : null;
}

export function matchesImage(bytes, mimeType) {
  const startsWith = (signature, offset = 0) => signature.every((byte, index) => bytes[offset + index] === byte);
  switch (mimeType) {
    case "image/png": return startsWith([137, 80, 78, 71, 13, 10, 26, 10]);
    case "image/jpeg": return startsWith([255, 216, 255]);
    case "image/gif": return startsWith([71, 73, 70, 56]) && [55, 57].includes(bytes[4]) && bytes[5] === 97;
    case "image/webp": return startsWith([82, 73, 70, 70]) && startsWith([87, 69, 66, 80], 8);
    default: return false;
  }
}
