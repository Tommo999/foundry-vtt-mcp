import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright";

const endpoint = new URL(process.env.FOUNDRY_TEST_URL ?? "http://127.0.0.1:18000");
const worldId = "mcp-disposable";
const identitiesFile = process.env.FOUNDRY_TEST_IDENTITIES;
assert(identitiesFile, "Set FOUNDRY_TEST_IDENTITIES to the disposable stack's identities.json.");
assert(["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname), "Use the isolated Foundry stack on loopback.");
assert(!endpoint.username && !endpoint.password, "Keep credentials out of the Foundry URL.");

const { identities } = JSON.parse(await readFile(identitiesFile, "utf8"));
const executor = identities.find(identity => identity.worldId === worldId && identity.auditGm);
const player = identities.find(identity => identity.worldId === worldId && identity !== executor);
assert(executor && player, "Configure a disposable audit GM and Player.");

const browser = await chromium.launch({ executablePath: process.env.FOUNDRY_TEST_BROWSER });
const label = `MCP authority probe ${randomUUID()}`;
let observer;
let reviewer;
let reviewerId;
let journalId;

async function signIn(identity, role) {
  const page = await browser.newPage();
  try {
    await page.route("**/*", route => new URL(route.request().url()).origin === endpoint.origin ? route.continue() : route.abort());
    await page.addInitScript(() => localStorage.setItem("core.noCanvas", "true"));
    await page.goto(new URL("/join", endpoint).href, { waitUntil: "commit", timeout: 30000 });
    await page.locator('select[name="userId"]').selectOption(identity.userId, { timeout: 45000 });
    await page.locator('input[name="password"]').fill(identity.accessKey);
    await page.locator('button[name="join"], button[type="submit"]').first().click();
    await page.waitForFunction(({ userId, worldId, role }) =>
      globalThis.game?.ready && game.world.id === worldId &&
      game.user.id === userId && game.user.role === CONST.USER_ROLES[role],
      { userId: identity.userId, worldId, role }, { timeout: 150000 });
    return page;
  } catch {
    await page.context().close();
    throw new Error(`Could not open the disposable Foundry world as ${role}.`);
  }
}

try {
  observer = await signIn(executor, "GAMEMASTER");
  const foundry = await observer.evaluate(() => game.version);
  assert.equal(foundry, "14.371", "Run this probe on the Foundry version verified by the module.");
  journalId = await observer.evaluate(async name => (await CONFIG.JournalEntry.documentClass.create({
    name, ownership: { default: CONST.DOCUMENT_OWNERSHIP_LEVELS.NONE },
    pages: [{ name: "Pending", type: "text" }]
  })).id, label);

  const playerPage = await signIn(player, "PLAYER");
  try {
    const query = "foundry-mcp.authorityProbe";
    await observer.evaluate(name => {
      CONFIG.queries[name] = (input, context) => ({
        actualSender: context.user.id,
        fullGm: game.users.get(context.user.id)?.role === CONST.USER_ROLES.GAMEMASTER,
        claimedSenderIgnored: context.user.id !== input.claimedSender
      });
    }, query);
    const receipt = await playerPage.evaluate(({ name, receiver }) => {
      CONFIG.queries[name] = () => undefined;
      return game.users.get(receiver).query(name, { claimedSender: receiver }, { timeout: 10000 });
    }, { name: query, receiver: executor.userId });
    assert.equal(receipt.actualSender, player.userId);
    assert.equal(receipt.fullGm, false);
    assert.equal(receipt.claimedSenderIgnored, true);
    console.log("The User query identifies the authenticated Player independently of their request data.");
  } finally {
    await playerPage.context().close();
  }

  const accessKey = randomUUID();
  reviewerId = await observer.evaluate(async ({ name, accessKey }) => (await CONFIG.User.documentClass.create({
    name, role: CONST.USER_ROLES.GAMEMASTER, password: accessKey
  })).id, { name: label, accessKey });
  reviewer = await signIn({ userId: reviewerId, accessKey }, "GAMEMASTER");

  await observer.evaluate(id => {
    Hooks.on("updateJournalEntryPage", (page, _changed, _options, userId) => {
      if (page.parent.id !== id) return;
      globalThis.authorityProbeEvent = { userId, lastModifiedBy: page._stats?.lastModifiedBy ?? null };
    });
  }, journalId);
  await reviewer.evaluate(async ({ journalId, claimedUserId }) => {
    const page = game.journal.get(journalId).pages.contents[0];
    await page.update({ name: "Approved", "_stats.lastModifiedBy": claimedUserId }, { userId: claimedUserId });
  }, { journalId, claimedUserId: player.userId });

  const observedEvent = await observer.waitForFunction(() => globalThis.authorityProbeEvent, undefined, { timeout: 15000 });
  const { userId, lastModifiedBy } = await observedEvent.jsonValue();
  const observed = { foundry, eventAttributedToReviewer: userId === reviewerId, statsAttributedToReviewer: lastModifiedBy === reviewerId };
  console.log(JSON.stringify(observed));
  assert(observed.eventAttributedToReviewer, "The supported document hook did not attribute the write to the authenticated reviewer.");

  await reviewer.context().close();
  reviewer = undefined;
  for (const role of ["ASSISTANT", "NONE"]) {
    await observer.evaluate(async ({ userId, role }) => game.users.get(userId).update({ role: CONST.USER_ROLES[role] }),
      { userId: reviewerId, role });
    assert(await observer.evaluate(({ userId, role }) => game.users.get(userId)?.role === CONST.USER_ROLES[role],
      { userId: reviewerId, role }), `The observer did not see the change to ${role}.`);
  }
  console.log("The executor observed both Assistant GM and disabled roles.");
} finally {
  try {
    await reviewer?.context().close();
    if (journalId) await observer.evaluate(id => game.journal.get(id)?.delete(), journalId);
  } finally {
    try {
      if (reviewerId) await observer.evaluate(id => game.users.get(id)?.delete(), reviewerId);
    } finally {
      await browser.close();
    }
  }
}
