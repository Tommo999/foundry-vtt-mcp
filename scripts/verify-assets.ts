import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chromium, type Browser } from "playwright";
import { connectFoundry, connectionConfig, report, requireWorld, waitFor } from "./foundry-client.ts";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO++l9sAAAAASUVORK5CYII=", "base64");
const checks: string[] = [];
const root = `assets/mcp-managed/verification/${randomUUID()}`;
const requestId = randomUUID();
const filename = "Guard Portrait.png";
let gm: Awaited<ReturnType<typeof connectFoundry>> | undefined;
let player: typeof gm;
let browser: Browser | undefined;
let journal: string | undefined;
let journalName: string | undefined;
let failure: unknown;
let stage = "connect";
try {
  const config = connectionConfig();
  assert.equal(config.endpoint.protocol, "https:");
  assert.equal(config.worldId, "mcp-disposable", "Use the disposable world for this write test.");
  gm = await connectFoundry(config);
  const tools = gm;
  requireWorld(await waitFor(async remaining => {
    const world = await tools.result("world_status", {}, remaining);
    return world.available ? world : undefined;
  }, Date.now() + 90000, "disposable Foundry world"), config.worldId);
  if (process.env.FOUNDRY_TEST_PLAYER_TOKEN) {
    player = await connectFoundry({ ...config, token: process.env.FOUNDRY_TEST_PLAYER_TOKEN });
    assert.equal((await player.result("world_status")).gm, false);
    const attempt = await player.call("start_asset_upload", { destinationFolder: root, requestId: randomUUID() });
    assert.equal(attempt.error?.code, "FORBIDDEN");
    checks.push("limited upload denied");
  }
  stage = "browser upload";
  const { uploadUrl } = await gm.result("start_asset_upload", { destinationFolder: root, requestId });
  assert.equal(new URL(uploadUrl).origin, config.endpoint.origin);
  assert.equal((await gm.result("request_status", { requestId })).assetState, "awaiting_files");
  browser = await chromium.launch({ executablePath: process.env.FOUNDRY_TEST_BROWSER });
  const page = await browser.newPage({ ignoreHTTPSErrors: process.env.FOUNDRY_TEST_SELF_SIGNED === "1" });
  await page.goto(uploadUrl);
  await page.locator("#files").setInputFiles([
    { name: filename, mimeType: "image/png", buffer: png },
    { name: "bad.png", mimeType: "image/png", buffer: Buffer.from("invalid image") },
    { name: "second.png", mimeType: "image/png", buffer: png },
    { name: filename, mimeType: "image/png", buffer: png }
  ]);
  await page.getByRole("button", { name: "Upload images" }).click();
  await page.getByText("Upload finished", { exact: false }).waitFor({ timeout: 60000 });
  const status = await gm.result("request_status", { requestId });
  assert.deepEqual(status.steps.map((step: { state: string }) => step.state), ["confirmed", "rejected", "confirmed", "rejected"]);
  assert.equal(status.steps[1].error.code, "INVALID_ASSET");
  assert.equal(status.steps[3].error.code, "ASSET_EXISTS");
  const linkUsed = await page.evaluate(async url => {
    const response = await fetch("/asset-upload/claim", { method: "POST", headers: { Authorization: "Upload " + new URL(url).hash.slice(1) },
      body: JSON.stringify([{ name: "again.png", size: 1 }]) });
    return response.status;
  }, uploadUrl);
  assert.equal(linkUsed, 409);
  checks.push("single-use browser link", "two uploads, invalid image and duplicate reported individually");

  stage = "browse, search and inspect";
  const scoped = await gm.result("browse_assets", { folder: root, limit: 1 });
  assert.equal(scoped.entries[0].path, `${root}/${filename}`);
  assert.equal(scoped.nextOffset, 1);
  const next = await gm.result("browse_assets", { folder: root, offset: scoped.nextOffset });
  assert.equal(next.entries[0].path, `${root}/second.png`);
  const found = await gm.result("search_assets", { folder: "assets/mcp-managed/verification", query: root.split("/").at(-1) ?? "" });
  assert.equal(found.entries.length, 0);
  const first = await gm.result("search_assets", { folder: root, query: ".PnG", limit: 1 });
  assert.equal(first.entries[0].path, `${root}/${filename}`);
  const second = await gm.result("search_assets", { folder: root, query: ".PnG", cursor: first.nextCursor, limit: 1 });
  assert.equal(second.entries[0].path, `${root}/second.png`);
  assert.equal((await gm.result("view_asset", { path: `${root}/${filename}` })).mimeType, "image/png");
  checks.push("Foundry can browse, search and view the mounted image");

  stage = "move guards and audit";
  const move = { sourcePath: `${root}/${filename}`, destinationFolder: `${root}/moved` };
  if (player) assert.equal((await player.call("preview_asset_move", move)).error?.code, "FORBIDDEN");
  const preview = await gm.result("preview_asset_move", move);
  assert.equal(preview.blocked, false);
  const wrong = await gm.call("move_asset", { ...move, destinationFolder: `${root}/other`, confirmation: preview.confirmation, requestId: randomUUID() });
  assert.equal(wrong.error?.code, "STALE");
  journalName = `Asset reference verification ${randomUUID()}`;
  journal = (await gm.write("create_record", { family: "journal", data: { name: journalName }, mcpJournalFolder: true })).changes[0].target.uuid;
  const fixture = await gm.write("create_record", { family: "journal_page", parentUuid: journal, data: {
    name: "Image reference", type: "text", text: { format: 1, content: `<img src="${move.sourcePath}">` }
  } });
  const blocked = await gm.result("preview_asset_move", move);
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.references[0].uuid, journal);
  const blockedWrite = await gm.call("move_asset", { ...move, confirmation: preview.confirmation, requestId: randomUUID() });
  assert.equal(blockedWrite.error?.code, "ASSET_MOVE_BLOCKED");
  const pageUuid = fixture.changes[0].target.uuid;
  const record = await gm.read(pageUuid);
  await gm.write("patch_record", { uuid: pageUuid, expectedRevision: record.revision, patch: { "text.content": "<p>Reference removed.</p>" } });
  const confirmed = await gm.result("preview_asset_move", move);
  const moveId = randomUUID();
  await gm.write("move_asset", { ...move, confirmation: confirmed.confirmation }, moveId);
  const replay = await gm.result("move_asset", { ...move, confirmation: confirmed.confirmation, requestId: moveId });
  assert.equal(replay.steps[0].state, "confirmed");
  assert.equal((await gm.call("view_asset", { path: move.sourcePath })).error?.code, "NOT_FOUND");
  assert.equal((await gm.result("view_asset", { path: confirmed.destination })).mimeType, "image/png");
  checks.push("stale confirmation denied", "journal image reference blocked move", "move replay and Foundry readback verified");
} catch (error) {
  failure = error;
} finally {
  if (gm && journal) {
    try {
      const preview = await gm.result("preview_delete", { uuid: journal });
      assert.equal(preview.target.uuid, journal);
      assert.equal(preview.target.name, journalName);
      assert.ok(preview.affected.every((item: { uuid: string, parentUuid: string }) => item.uuid === journal || item.parentUuid === journal));
      await gm.write("delete_record", { uuid: journal, confirmation: preview.confirmation });
    } catch (error) { failure ??= error; }
  }
  await Promise.all([gm?.close(), player?.close(), browser?.close()]);
}
const safeError = failure instanceof Error ? new Error(failure.message.replace(/#[a-f0-9]{32}\.[a-f0-9]{64}/g, "#[redacted]")) : failure;
report({ check: "disposable asset workflow", stage, root, requestId, checks }, safeError);
