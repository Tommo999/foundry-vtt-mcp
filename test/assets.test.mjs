import assert from "node:assert/strict";
import { test } from "node:test";
import { assetAuthority, browseAssets, searchAssets, viewAsset } from "../module/assets.mjs";

test("asset viewing only returns approved and bounded Foundry Data images", async ({ mock }) => {
  const png = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
  let allowed = false;
  let calls = 0;
  let listing = ["maps/Old%20Road.PNG"];
  let body = png;
  globalThis.game = { user: { hasPermission: permission => allowed && permission === "FILES_BROWSE" } };
  globalThis.location = new URL("https://foundry.test/table/game");
  globalThis.foundry = { applications: { apps: { FilePicker: { browse(source, folder) {
    assert.equal(source, "data");
    if (folder === "") return { dirs: ["maps"] };
    assert.equal(folder, "maps");
    return { files: listing };
  } } } } };
  mock.method(globalThis, "fetch", async (url, options) => {
    calls++;
    assert.equal(url.href, "https://foundry.test/table/maps/Old%20Road.PNG");
    assert.equal(options.mode, "same-origin");
    assert.equal(options.redirect, "error");
    return new Response(body);
  });

  try {
    await assert.rejects(viewAsset({ path: "maps/Old Road.PNG" }), { code: "FORBIDDEN" });
    allowed = true;
    for (const path of ["https://elsewhere.test/map.png", "maps/%2E%2E/map.png", "maps/%252e%252e.png", "/maps/map.png", "maps/map.svg", "maps%2fmap.png"]) {
      await assert.rejects(viewAsset({ path }), { code: "INVALID_ARGUMENT" });
    }
    await assert.rejects(viewAsset({ path: "maps/missing.png" }), { code: "NOT_FOUND" });
    assert.equal(calls, 0);
    const result = await viewAsset({ path: "maps/Old%20Road.PNG" });
    assert.deepEqual(result, { path: "maps/Old Road.PNG", size: 8, mimeType: "image/png", data: Buffer.from(png).toString("base64") });
    body = new TextEncoder().encode("<svg/>");
    await assert.rejects(viewAsset({ path: "maps/Old Road.PNG" }), { code: "INVALID_ASSET" });
    body = new Uint8Array(4 * 1024 * 1024 + 1);
    await assert.rejects(viewAsset({ path: "maps/Old Road.PNG" }), { code: "ASSET_TOO_LARGE" });
  } finally {
    delete globalThis.game;
    delete globalThis.foundry;
    delete globalThis.location;
  }
});

test("asset listings skip private folders and a bounded search resumes across directories", async () => {
  globalThis.game = { user: { hasPermission: () => true, isGM: false } };
  const folders = Array.from({ length: 110 }, (_, index) => `maps/${String(index).padStart(3, "0")}`);
  globalThis.foundry = { applications: { apps: { FilePicker: { browse(_source, folder) {
    if (!folder) return { dirs: ["maps"] };
    if (folder === "maps") return { dirs: [...folders, "maps/hidden"], privateDirs: ["maps/hidden"] };
    if (folder === "maps/hidden") return { files: ["maps/hidden/target.png"], private: true };
    if (folder === folders.at(-1)) return { files: [`${folder}/target.PNG`] };
    return { files: [] };
  } } } } };
  try {
    assert.equal((await browseAssets({ folder: "maps", offset: 109 })).entries.length, 1);
    await assert.rejects(browseAssets({ folder: "maps/hidden" }), { code: "NOT_FOUND" });
    await assert.rejects(assetAuthority({ folder: "maps/hidden" }), { code: "FORBIDDEN" });
    const first = await searchAssets({ folder: "maps", query: "target" });
    assert.deepEqual(first.entries, []);
    assert.ok(first.nextCursor);
    const last = await searchAssets({ folder: "maps", query: "target", cursor: first.nextCursor });
    assert.deepEqual(last, { entries: [{ path: "maps/109/target.PNG", mimeType: "image/png" }], nextCursor: null });
  } finally {
    delete globalThis.game;
    delete globalThis.foundry;
  }
});
