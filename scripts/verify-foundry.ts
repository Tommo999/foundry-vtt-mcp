import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { Engine } from "../service/engine.ts";
import { WorldError, type World } from "../service/foundry.ts";
import { Store } from "../service/storage.ts";
import { report, requireWorld } from "./foundry-client.ts";

let directory: string | undefined;
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
let store: Store | undefined;
let stage = "browser and world readiness";
let recoveryRequestId: string | undefined;

try {
  directory = await mkdtemp(join(tmpdir(), "foundry-live-recovery-"));
  browser = await chromium.launch({
    executablePath: process.env.FOUNDRY_TEST_BROWSER, headless: true,
    args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"]
  });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const endpoint = process.env.FOUNDRY_TEST_URL ?? "http://127.0.0.1:18000";
  await page.addInitScript(origin => {
    if (location.origin === origin) localStorage.setItem("core.noCanvas", "true");
  }, new URL(endpoint).origin);
  const evaluate = <T>(fn: (arg: any) => T | Promise<T>, arg?: unknown) => page.evaluate(fn, arg);
  const waitReady = () => page.waitForFunction("typeof globalThis.FoundryMcp?.call === 'function'", undefined, { timeout: 50000 });
  await page.goto(new URL("/game", endpoint).href, { waitUntil: "commit", timeout: 35000 });
  const user = page.locator('select[name="userId"]');
  await user.selectOption({ label: process.env.FOUNDRY_TEST_REVIEW_USER ?? "Gamemaster" }, { timeout: 20000 });
  const accessKey = process.env.FOUNDRY_TEST_REVIEW_KEY;
  if (accessKey) await page.locator('input[name="password"]').fill(accessKey);
  await page.locator('button[name="join"]').click();
  await waitReady();

  async function raw<T = any>(method: string, args: unknown = {}): Promise<T> {
    const outcome = await evaluate(({ method, args }) => globalThis.FoundryMcp.call(method, args), { method, args });
    if (outcome.error) throw new WorldError(outcome.error.code, outcome.error.message);
    return outcome.value;
  }

  const status = await raw("status");
  requireWorld(status, process.env.FOUNDRY_MCP_WORLD ?? "mcp-disposable");
  stage = "write recovery";
  const identity = { worldId: status.worldId, userId: status.userId };
  const { folderId } = await raw<{ folderId: string }>("provision", { userIds: [identity.userId] });
  assert.ok(folderId, "The Foundry MCP journal folder exists");
  const fixture = await evaluate(async folderId => {
    const journal = await globalThis.foundry.documents.JournalEntry.create({ name: "Live recovery fixture", folder: folderId });
    if (journal.folder?.id !== folderId) throw new Error("The recovery journal was not filed.");
    const pages = await journal.createEmbeddedDocuments("JournalEntryPage", [
      { name: "First live recovery page", type: "text", text: { content: "<p>Before native write</p>", format: 1 } },
      { name: "Untouched second page", type: "text" }
    ]);
    return ["First live recovery page", "Untouched second page"].map(name => pages.find((entry: any) => entry.name === name).uuid);
  }, folderId);
  let commits = 0;
  const world: World = {
    async call<T>(_identity, method, args) {
      const value = await raw<T>(method, args);
      if (method === "commit") {
        commits++;
        throw new WorldError("SESSION_LOST", "Dropped the successful live Foundry response.");
      }
      return value;
    },
    auditGm: () => identity,
    worlds: () => [identity.worldId],
    identities: () => [identity.userId]
  };
  store = new Store(directory);
  const requestId = `live-recovery-${Date.now()}`;
  recoveryRequestId = requestId;
  const state = await new Engine(store, world).mutate(identity, requestId, [
    { operation: "patch", input: { uuid: fixture[0], expectedRevision: (await raw("read", { uuid: fixture[0] })).revision,
      patch: { "text.content": "<p>Committed by MCP</p>" } } },
    { operation: "patch", input: { uuid: fixture[1], expectedRevision: (await raw("read", { uuid: fixture[1] })).revision,
      patch: { name: "Must not run" } } }
  ]);
  assert.deepEqual(state.steps.map(step => step.state), ["unknown", "not_run"]);
  assert.equal((await raw("read", { uuid: fixture[0] })).data.text.content, "<p>Committed by MCP</p>");
  await evaluate(async uuid => (await globalThis.foundry.utils.fromUuid(uuid)).update({ "text.content": "<p>Later native edit</p>" }), fixture[0]);
  store.close();
  store = new Store(directory);
  const engine = new Engine(store, world);
  const replay = await engine.requestStatus(identity, requestId);
  assert.deepEqual(replay.steps.map(step => step.state), ["confirmed", "not_run"]);
  assert.equal(commits, 1);
  assert.equal((await raw("read", { uuid: fixture[0] })).data.text.content, "<p>Later native edit</p>");
  assert.equal((await raw("read", { uuid: fixture[1] })).name, "Untouched second page");
  const remaining = store.unpublished(identity.worldId);
  if (remaining.length) await raw("auditPublish", { rows: remaining });
  const rows = (await raw("auditList")).filter((row: any) => row.requestId === requestId);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].verification, "receipt");
  stage = "Change Log reload";
  await page.reload({ waitUntil: "commit", timeout: 35000 });
  await waitReady();
  const reopened = await evaluate(async ({ requestId, journalRequest, journalUUID }) => {
    const menu = globalThis.game.settings.menus.get("foundry-mcp.changeLog");
    const app = new menu.type();
    await app.render({ force: true });
    const log = [...document.querySelectorAll("#foundry-mcp-change-log details")];
    const journal = journalUUID ? await globalThis.foundry.utils.fromUuid(journalUUID) : null;
    return { restricted: menu.restricted, recoveredRows: log.filter(row => row.textContent?.includes(requestId)).length,
      journalRows: journalRequest ? log.filter(row => row.textContent?.includes(journalRequest)).length : undefined,
      content: journal?.text?.content };
  }, { requestId, journalRequest: process.env.FOUNDRY_TEST_JOURNAL_REQUEST, journalUUID: process.env.FOUNDRY_TEST_JOURNAL_UUID });
  assert.equal(reopened.restricted, true);
  assert.equal(reopened.recoveredRows, 1);
  if (process.env.FOUNDRY_TEST_JOURNAL_REQUEST) assert.equal(reopened.journalRows, 1);
  if (process.env.FOUNDRY_TEST_JOURNAL_UUID) assert.equal(reopened.content, "<p>Edited through MCP</p>");
  report({ check: "recovery", world: status.worldId, requestId, checks: ["lost response recovered exactly once", "later native edit preserved", "Change Log rendered after reload"] });
} catch (error) {
  report({ check: "recovery", stage, requestId: recoveryRequestId }, error);
} finally {
  store?.close();
  await browser?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
}
