import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { Engine } from "../service/engine.ts";
import { WorldError, type World } from "../service/foundry.ts";
import { Store, type Identity } from "../service/storage.ts";
import { connectFoundry, connectionConfig, report, requireWorld, waitFor } from "./foundry-client.ts";

const config = connectionConfig();
const checks: string[] = [];
let stage = "connect";
let browser: Browser | undefined;
let page: Page | undefined;
let gm: Awaited<ReturnType<typeof connectFoundry>> | undefined;
let limited: typeof gm;
let roleToRestore: { id: string; role: number } | undefined;
let actorUuid: string | undefined;
const macros: string[] = [];
let temp: string | undefined;
let ledger: Store | undefined;
let failure: unknown;

async function raw(method: string, args = {}) {
  const result = await page!.evaluate(({ method, args }) => (globalThis as any).FoundryMcp.call(method, args), { method, args });
  if (result.error) throw new WorldError(result.error.code, result.error.message);
  return result.value;
}

async function approval(macroUuid: string, approve: boolean) {
  await page!.evaluate(async () => {
    const client = globalThis as any;
    await client.macroVerificationPanel?.close();
    const menu = client.game.settings.menus.get("foundry-mcp.macroApprovals");
    client.macroVerificationPanel = new menu.type();
    await client.macroVerificationPanel.render({ force: true });
  });
  const panel = page!.locator("#foundry-mcp-macro-approvals");
  await panel.getByRole("combobox", { name: "World script macro" }).selectOption(macroUuid);
  await panel.getByRole("button", { name: approve ? "Approve this version" : "Revoke approval" }).click();
  await panel.getByText(approve ? "Approval saved." : "Approval revoked.", { exact: true }).waitFor();
  await panel.getByText(approve ? "Approved for MCP execution" : "Awaiting approval", { exact: true }).waitFor();
}

async function createMacro(command: string, label: string) {
  const uuid = await page!.evaluate(async ({ command, label }) => {
    const { CONFIG } = globalThis as any;
    return (await CONFIG.Macro.documentClass.create({ name: label, type: "script", command })).uuid;
  }, { command, label });
  macros.push(uuid);
  return uuid;
}

try {
  assert.equal(config.worldId, "mcp-disposable", "Use the disposable world for this write verification.");
  gm = await connectFoundry(config);
  requireWorld(await gm.result("world_status"), config.worldId);
  const playerToken = process.env.FOUNDRY_TEST_PLAYER_TOKEN;
  if (playerToken) limited = await connectFoundry({ ...config, token: playerToken });
  browser = await chromium.launch({ executablePath: process.env.FOUNDRY_TEST_BROWSER });
  page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const endpoint = new URL(process.env.FOUNDRY_TEST_URL ?? "http://127.0.0.1:18000");
  await page.addInitScript(origin => {
    if (location.origin === origin) localStorage.setItem("core.noCanvas", "true");
  }, endpoint.origin);
  await page.goto(new URL("/game", endpoint).href, { waitUntil: "commit" });
  await page.locator('select[name="userId"]').selectOption({ label: process.env.FOUNDRY_TEST_REVIEW_USER ?? "Gamemaster" });
  if (process.env.FOUNDRY_TEST_REVIEW_KEY) await page.locator('input[name="password"]').fill(process.env.FOUNDRY_TEST_REVIEW_KEY);
  await page.locator('button[name="join"]').click();
  await page.waitForFunction(() => typeof (globalThis as any).FoundryMcp?.call === "function", undefined, { timeout: 45000 });
  const reviewer = await raw("status");
  requireWorld(reviewer, config.worldId);
  assert.equal(reviewer.fullGm, true);
  assert.notEqual(reviewer.userId, (await gm.result("world_status")).userId);

  stage = "linked Strike and approval";
  const guide = await readFile(new URL("../docs/operations.md", import.meta.url), "utf8");
  const command = guide.match(/#### Example macro for linking an NPC Strike[\s\S]*?```js\r?\n([\s\S]*?)```/)?.[1];
  assert.ok(command, "The documented macro example must be included in the guide.");
  const label = "MCP macro verification " + randomUUID();
  actorUuid = await page.evaluate(async label => {
    const { CONFIG } = globalThis as any;
    return (await CONFIG.Actor.documentClass.create({ name: label, type: "npc" })).uuid;
  }, label);
  const arg = await page.evaluate(async actorUuid => {
    const { foundry } = globalThis as any;
    const npc = await foundry.utils.fromUuid(actorUuid);
    const [other, weapon, strike] = await npc.createEmbeddedDocuments("Item", [
      { name: "Fixture axe", type: "weapon" },
      { name: "Fixture sword", type: "weapon" },
      { name: "Fixture Strike", type: "melee", system: { action: "strike", bonus: { value: 7 } } }
    ]);
    return { actorUuid, weaponUuid: weapon.uuid, strikeUuid: strike.uuid, otherUuid: other.uuid };
  }, actorUuid);
  assert.notEqual(arg.weaponUuid, arg.otherUuid);
  const { otherUuid: _other, ...args } = arg;
  const uuid = await createMacro(command, label + " Link Strike");
  const rejected = async (code: string) => {
    const result = await gm!.result("run_macro", { macroUuid: uuid, requestId: randomUUID(), args });
    assert.equal(result.steps[0].state, "rejected");
    assert.equal(result.steps[0].error?.code, code);
  };
  await rejected("MACRO_APPROVAL_REQUIRED");
  await approval(uuid, true);
  const requestId = randomUUID();
  const call = () => gm!.result("run_macro", { macroUuid: uuid, requestId, args });
  const [confirmed, replay] = await Promise.all([call(), call()]);
  assert.equal(confirmed.steps[0].state, "confirmed", JSON.stringify(confirmed.steps[0].error));
  assert.deepEqual(confirmed.steps[0].macroOutcome.value, args);
  assert.deepEqual(replay.steps[0].macroOutcome.value, args);
  assert.equal(await page.evaluate(async uuid => (await (globalThis as any).foundry.utils.fromUuid(uuid)).linkedWeapon?.uuid, args.strikeUuid), args.weaponUuid);
  assert.equal((await raw("auditList")).filter((row: any) => row.requestId === requestId && row.action === "execute").length, 1);
  checks.push("documented macro linked the chosen weapon and replay logged one execution");

  if (limited) {
    stage = "player and Assistant GM";
    const denied = async () => assert.equal((await limited!.call("run_macro", { macroUuid: uuid, requestId: randomUUID(), args })).error?.code, "FORBIDDEN");
    const player = await limited.result("world_status");
    assert.equal(player.gm, false);
    await denied();
    const priorRole = await page.evaluate(id => (globalThis as any).game.users.get(id).role, player.userId);
    roleToRestore = { id: player.userId, role: priorRole };
    await page.evaluate(async id => {
      const { game, CONST } = globalThis as any;
      await game.users.get(id).update({ role: CONST.USER_ROLES.ASSISTANT });
    }, player.userId);
    await waitFor(async timeout => {
      const status = await limited!.result("world_status", {}, timeout);
      return status.gm && status.fullGm === false ? true : undefined;
    }, Date.now() + 20000, "Assistant GM role propagation");
    await denied();
    await page.evaluate(async ({ id, role }) => (globalThis as any).game.users.get(id).update({ role }), roleToRestore);
    roleToRestore = undefined;
    checks.push("Player and Assistant GM denied through MCP");
  }

  stage = "receipt recovery and interrupted execution";
  temp = await mkdtemp(join(tmpdir(), "foundry-live-macro-"));
  ledger = new Store(temp);
  const identity = { worldId: reviewer.worldId, userId: reviewer.userId };
  let lost = false;
  const world: World = {
    auditGm: () => identity, worlds: () => [identity.worldId], identities: () => [identity.userId],
    async call<T>(_identity: Identity, method: string, args?: unknown) {
      const result = await raw(method, args as {});
      if (method === "macroRun" && !lost) {
        lost = true;
        throw new WorldError("SESSION_LOST", "Discarded the response after saving the live completion receipt.");
      }
      return result as T;
    }
  };
  const recoveryId = randomUUID();
  assert.equal((await new Engine(ledger, world).runMacro(identity, recoveryId, uuid, args)).steps[0].state, "unknown");
  ledger.close();
  ledger = new Store(temp);
  const runner = new Engine(ledger, world);
  const recovered = await runner.requestStatus(identity, recoveryId);
  assert.equal(recovered.steps[0].state, "confirmed");
  assert.deepEqual(recovered.steps[0].macroOutcome?.value, args);
  assert.equal((await raw("auditList")).filter((row: any) => row.requestId === recoveryId).length, 1);

  const partial = await createMacro(
    'const npc = await fromUuid(scope.actorUuid); await npc.update({name: npc.name + " once"}); throw new Error("Fixture interruption");',
    label + " Interrupted");
  await approval(partial, true);
  const partialId = randomUUID();
  const runPartial = () => gm!.result("run_macro", { macroUuid: partial, requestId: partialId, args: { actorUuid } });
  assert.equal((await runPartial()).steps[0].state, "unknown");
  assert.equal((await gm.result("request_status", { requestId: partialId })).steps[0].state, "unknown");
  assert.equal((await runPartial()).steps[0].state, "unknown");
  assert.equal((await gm.read(actorUuid!)).name, label + " once");
  checks.push("live completion receipt recovered after dropped response and uncertain execution was not repeated");

  stage = "edit and revoke";
  await page.evaluate(async uuid => {
    const macro = await (globalThis as any).foundry.utils.fromUuid(uuid);
    await macro.update({ command: macro.command + "\n// Edited by the verification script." });
  }, uuid);
  await rejected("MACRO_APPROVAL_REQUIRED");
  await approval(uuid, true);
  await approval(uuid, false);
  await rejected("MACRO_APPROVAL_REQUIRED");
  checks.push("editing and revocation both prevented execution");
} catch (error) {
  failure = error;
} finally {
  if (page) {
    try {
      if (roleToRestore) await page.evaluate(async ({ id, role }) => (globalThis as any).game.users.get(id).update({ role }), roleToRestore);
      for (const uuid of macros) {
        await page.evaluate(async uuid => {
          const client = globalThis as any;
          const moduleUrl = "/modules/foundry-mcp/world.mjs";
          const { setMacroApproval } = await import(moduleUrl);
          if (await client.foundry.utils.fromUuid(uuid)) await setMacroApproval(uuid, "", false);
          await (await client.foundry.utils.fromUuid(uuid))?.delete();
        }, uuid);
      }
      if (actorUuid) await page.evaluate(async uuid => (await (globalThis as any).foundry.utils.fromUuid(uuid))?.delete(), actorUuid);
    } catch (error) { failure ??= error; }
  }
  ledger?.close();
  if (temp) await rm(temp, { recursive: true, force: true });
  await Promise.all([gm?.close(), limited?.close(), browser?.close()]);
}
report({ check: "disposable macro workflow", stage, checks }, failure);
