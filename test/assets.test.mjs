import assert from "node:assert/strict";
import { test } from "node:test";
import { viewAsset } from "../module/assets.mjs";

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
