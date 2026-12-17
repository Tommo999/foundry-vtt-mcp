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
let fixtureId: string | undefined;
const requestIds: string[] = [];
let page: Awaited<ReturnType<Awaited<ReturnType<typeof chromium.launch>>["newPage"]>> | undefined;
let failure: unknown;
try {
  directory = await mkdtemp(join(tmpdir(), "foundry-receipt-loss-"));
  browser = await chromium.launch({ executablePath: process.env.FOUNDRY_TEST_BROWSER, headless: true,
    args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"] });
  page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const endpoint = process.env.FOUNDRY_TEST_URL ?? "http://127.0.0.1:18000";
  await page.addInitScript(origin => { if (location.origin === origin) localStorage.setItem("core.noCanvas", "true"); }, new URL(endpoint).origin);
  await page.goto(new URL("/game", endpoint).href, { waitUntil: "commit", timeout: 35000 });
  await page.locator('select[name="userId"]').selectOption({ label: process.env.FOUNDRY_TEST_REVIEW_USER ?? "Gamemaster" }, { timeout: 20000 });
  if (process.env.FOUNDRY_TEST_REVIEW_KEY) await page.locator('input[name="password"]').fill(process.env.FOUNDRY_TEST_REVIEW_KEY);
  await page.locator('button[name="join"]').click();
  await page.waitForFunction("typeof globalThis.FoundryMcp?.call === 'function'", undefined, { timeout: 50000 });
  const evaluate = <T>(fn: (arg: any) => T | Promise<T>, arg?: unknown) => page!.evaluate(fn, arg);
  async function raw<T = any>(method: string, args: unknown = {}): Promise<T> {
    const outcome = await evaluate(({ method, args }) => globalThis.FoundryMcp.call(method, args), { method, args });
    if (outcome.error) throw new WorldError(outcome.error.code, outcome.error.message);
    return outcome.value;
  }
  const status = await raw("status");
  requireWorld(status, process.env.FOUNDRY_MCP_WORLD ?? "mcp-disposable");
  const identity = { worldId: status.worldId, userId: status.userId };
  const { folderId } = await raw("provision", { userIds: [identity.userId] });
  const fixture = await evaluate(async folder => {
    const journal = await globalThis.foundry.documents.JournalEntry.create({ name: "Receipt loss verification fixture", folder });
    const pages = await journal.createEmbeddedDocuments("JournalEntryPage", [
      { name: "Matching", type: "text", text: { content: "<p>Before</p>", format: 1 } },
      { name: "Divergent", type: "text", text: { content: "<p>Before</p>", format: 1 } }
    ]);
    return { id: journal.id, pages: pages.map((p: any) => p.uuid) };
  }, folderId);
  fixtureId = fixture.id;
  let commits = 0;
  const world: World = {
    async call<T>(_identity, method, args) {
      const value = await raw<T>(method, args);
      if (method === "commit") { commits++; throw new WorldError("SESSION_LOST", "Dropped successful acknowledgement."); }
      return value;
    },
    auditGm: () => identity, worlds: () => [identity.worldId], identities: () => [identity.userId]
  };
  store = new Store(directory);
  for (const [index, uuid] of fixture.pages.entries()) {
    stage = index ? "divergent state" : "matching state";
    const requestId = `receipt-loss-${Date.now()}-${index}`;
    requestIds.push(requestId);
    const engine = new Engine(store, world);
    const mutation = { operation: "patch", input: { uuid, expectedRevision: (await raw("read", { uuid })).revision,
      patch: { "text.content": "<p>Committed</p>" } } };
    assert.equal((await engine.mutate(identity, requestId, [mutation])).steps[0].state, "unknown");
    const receiptId = store.get(identity, requestId)!.steps[0].receiptId;
    if (index) await evaluate(async uuid => (await globalThis.foundry.utils.fromUuid(uuid)).update({ "text.content": "<p>Later edit</p>" }), uuid);
    await evaluate(async receiptId => {
      const pages = globalThis.game.journal.contents.flatMap((j: any) => j.pages.contents)
        .filter((p: any) => p.id === receiptId && p.getFlag("foundry-mcp", "receipt"));
      if (pages.length !== 1) throw new Error("Expected exactly one receipt page.");
      await pages[0].delete();
    }, receiptId);
    const recovered = await engine.requestStatus(identity, requestId);
    assert.equal(recovered.steps[0].state, index ? "unknown" : "confirmed");
    if (index) assert.equal(recovered.steps[0].error?.code, "RECEIPT_MISSING");
    else {
      assert.equal(recovered.steps[0].changes[0].verification, "state");
      assert.equal(store.get(identity, requestId)?.steps[0].results?.[0].verification, "state");
      const rows = (await raw("auditList")).filter((row: any) => row.requestId === requestId);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].verification, "state");
    }
  }
  assert.equal(commits, 2);
} catch (error) { failure = error; }
finally {
  if (page && fixtureId) {
    try {
      await page.evaluate(async ({ fixtureId, requestIds }) => {
        const journal = globalThis.game.journal.get(fixtureId);
        if (journal) await journal.delete();
        for (const log of globalThis.game.journal.contents) {
          const ids = log.pages.contents.filter((p: any) => requestIds.includes(p.getFlag("foundry-mcp", "audit")?.requestId)).map((p: any) => p.id);
          if (ids.length) await log.deleteEmbeddedDocuments("JournalEntryPage", ids);
        }
      }, { fixtureId, requestIds });
    } catch (error) { failure ??= error; }
  }
  store?.close();
  await browser?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
}
report({ check: "receipt-loss", stage, requestIds }, failure);
