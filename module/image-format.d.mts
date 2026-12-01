export const MAX_IMAGE_BYTES: number;
export function dataPath(path: unknown): string[] | null;
export function imageMime(name: string): string | null;
export function matchesImage(bytes: Uint8Array, mimeType: string): boolean;
