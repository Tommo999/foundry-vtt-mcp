import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const worldId = "mcp-disposable";
const foundryUrl = new URL(process.env.FOUNDRY_TEST_URL ?? "http://127.0.0.1:18000");
const endpoint = new URL(process.env.FOUNDRY_TEST_MANAGED_URL ?? "https://127.0.0.1:18444/mcp");
for (const url of [foundryUrl, endpoint]) assert.equal(url.hostname, "127.0.0.1", "This live verification uses the local disposable stack.");
assert(process.env.FOUNDRY_TEST_IDENTITIES && process.env.FOUNDRY_TEST_TLS_CERT && process.env.FOUNDRY_TEST_TLS_KEY,
  "Set the paths to the disposable identities and TLS fixtures.");
const { identities } = JSON.parse(await readFile(process.env.FOUNDRY_TEST_IDENTITIES, "utf8"));
const auditGm = identities.find(identity => identity.worldId === worldId && identity.auditGm);
assert(auditGm, "Set up the disposable audit GM first.");
const foundryOrigin = foundryUrl.origin;

const directory = await mkdtemp(join(tmpdir(), "foundry-mcp-player-live-"));
const browser = await chromium.launch({ executablePath: process.env.FOUNDRY_TEST_BROWSER });
const fixtureId = randomUUID();
const fixture = `MCP player smoke ${fixtureId}`;
const state = randomUUID();
let redirectServer;
let service;
let client;
let token;
let authorizationUrl;
let verifier;
let registration;
let tokens;
let finishRedirect;
let auditor;
let player;
let playerIdentity;
let serviceExecutor;
let beforeExecutor;
let beforeEndpoint;
let sharedJournal;
let hiddenJournal;
let stage = "prepare disposable fixtures";

async function login(identity, { requireGm = false, ignoreHTTPSErrors = false } = {}) {
  const context = await browser.newContext({ ignoreHTTPSErrors });
  const page = await context.newPage();
  try {
    const allowed = new Set([foundryOrigin, endpoint.origin]);
    await page.route("**/*", route => {
      let requestOrigin;
      try { requestOrigin = new URL(route.request().url()).origin; } catch { requestOrigin = ""; }
      return allowed.has(requestOrigin) ? route.continue() : route.abort();
    });
    await page.addInitScript(() => localStorage.setItem("core.noCanvas", "true"));
    await page.goto(new URL("/join", foundryUrl).href, { waitUntil: "commit" });
    await page.locator('select[name="userId"]').selectOption(identity.userId);
    await page.locator('input[name="password"]').fill(identity.accessKey);
    await page.locator('button[name="join"], button[type="submit"]').first().click();
    await page.waitForFunction(({ id, worldId, requireGm }) => globalThis.game?.ready && game.world.id === worldId &&
      game.user.id === id && (!requireGm || game.user.role === CONST.USER_ROLES.GAMEMASTER),
      { id: identity.userId, worldId, requireGm }, { timeout: 150000 });
    return page;
  } catch (error) {
    await context.close();
    throw error;
  }
}

try {
  auditor = await login(auditGm, { requireGm: true });
  beforeExecutor = await auditor.evaluate(() => game.settings.get("foundry-mcp", "managedExecutor"));
  beforeEndpoint = await auditor.evaluate(() => game.settings.get("foundry-mcp", "managedEndpoint"));

  const executorPassword = randomUUID();
  const executorId = await auditor.evaluate(async ({ name, password }) => (await CONFIG.User.documentClass.create({
    name, password, role: CONST.USER_ROLES.GAMEMASTER
  })).id, { name: `${fixture} executor`, password: executorPassword });
  serviceExecutor = { userId: executorId, accessKey: executorPassword };
  await auditor.evaluate(async ({ executor, endpointUrl }) => {
    await game.settings.set("foundry-mcp", "managedExecutor", executor);
    await game.settings.set("foundry-mcp", "managedEndpoint", endpointUrl);
  }, { executor: executorId, endpointUrl: endpoint.href });

  const playerPassword = randomUUID();
  playerIdentity = await auditor.evaluate(async ({ name, password }) => (await CONFIG.User.documentClass.create({
    name, password, role: CONST.USER_ROLES.PLAYER
  })).id, { name: `${fixture} player`, password: playerPassword });
  player = { userId: playerIdentity, accessKey: playerPassword };

  const journals = await auditor.evaluate(async name => {
    const shared = await CONFIG.JournalEntry.documentClass.create({
      name: `${name} shared`, ownership: { default: CONST.DOCUMENT_OWNERSHIP_LEVELS.OBSERVER },
      pages: [{ name: "Shared page", type: "text", text: { content: "<p>Shared player text</p>" } }]
    });
    const hidden = await CONFIG.JournalEntry.documentClass.create({
      name: `${name} hidden`, ownership: { default: CONST.DOCUMENT_OWNERSHIP_LEVELS.NONE },
      pages: [{ name: "Hidden page", type: "text", text: { content: "<p>GM only text</p>" } }]
    });
    return { shared: shared.uuid, hidden: hidden.uuid };
  }, fixture);
  sharedJournal = { uuid: journals.shared };
  hiddenJournal = { uuid: journals.hidden };

  stage = "start test managed listener";
  const env = {
    STATE_DIRECTORY: join(directory, "legacy"), MCP_LOCAL_HTTP: "1", MCP_LISTEN_ADDRESS: "127.0.0.1", MCP_PORT: "18543",
    MCP_MANAGED_ENABLED: "1", MCP_MANAGED_URL: endpoint.href, MCP_MANAGED_PORT: endpoint.port,
    MCP_MANAGED_STATE_DIRECTORY: join(directory, "managed"), MCP_MANAGED_FOUNDRY_URL: foundryUrl.href,
    MCP_MANAGED_WORLD_ID: worldId, MCP_MANAGED_FOUNDRY_USER_ID: serviceExecutor.userId,
    MCP_MANAGED_FOUNDRY_PASSWORD: serviceExecutor.accessKey, MCP_MANAGED_DYNAMIC_REGISTRATION: "1",
    MCP_MANAGED_PLAYER_ORIGINS: foundryOrigin, MCP_MANAGED_TLS_CERT: process.env.FOUNDRY_TEST_TLS_CERT,
    MCP_MANAGED_TLS_KEY: process.env.FOUNDRY_TEST_TLS_KEY
  };
  service = spawn(process.execPath, ["service/server.ts"], {
    env: { ...process.env, ...env, FOUNDRY_BROWSER_EXECUTABLE: process.env.FOUNDRY_TEST_BROWSER },
    stdio: ["ignore", "pipe", "pipe"]
  });
  service.stderr.setEncoding("utf8").on("data", chunk => console.error(chunk.replaceAll(serviceExecutor.accessKey, "[redacted]")));
  await new Promise((resolve, reject) => {
    const deadline = setTimeout(() => reject(new Error("Managed listener did not start.")), 30000);
    deadline.unref();
    service.stdout.setEncoding("utf8").on("data", chunk => {
      if (chunk.includes("Managed MCP listener started.")) { clearTimeout(deadline); resolve(); }
    });
    service.once("error", reject);
    service.once("exit", code => reject(new Error(`Managed listener exited with code ${code}.`)));
  });

  stage = "player authorization and Foundry approval";
  player = await login(player, { requireGm: false, ignoreHTTPSErrors: true });
  const web = await browser.newContext({ ignoreHTTPSErrors: true });
  const consent = await web.newPage();
  const redirected = new Promise(resolve => { finishRedirect = resolve; });
  redirectServer = createServer((request, response) => {
    const requested = new URL(request.url, "http://127.0.0.1");
    if (requested.pathname !== "/player-test") { response.writeHead(404).end(); return; }
    response.writeHead(200, { "Content-Type": "text/plain", "Cache-Control": "no-store" }).end("Verification received the OAuth callback.");
    finishRedirect(requested);
  });
  redirectServer.listen(0, "127.0.0.1");
  await once(redirectServer, "listening");
  const callback = `http://127.0.0.1:${redirectServer.address().port}/player-test`;
  const registrationResponse = await fetch(new URL("/register", endpoint), {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "Disposable MCP player verification", redirect_uris: [callback],
      application_type: "native", grant_types: ["authorization_code", "refresh_token"],
      token_endpoint_auth_method: "none", scope: "openid offline_access mcp mcp:player" })
  });
  assert(registrationResponse.ok, `Dynamic registration failed with ${registrationResponse.status}.`);
  registration = await registrationResponse.json();
  assert.equal(registration.scope, "openid offline_access mcp mcp:player");
  const authProvider = {
    redirectUrl: callback,
    clientMetadata: { client_name: "Disposable MCP player verification", redirect_uris: [callback],
      application_type: "native", grant_types: ["authorization_code", "refresh_token"], token_endpoint_auth_method: "none",
      scope: "openid offline_access mcp mcp:player" },
    state: () => state, clientInformation: () => registration, saveClientInformation: value => { registration = value; },
    tokens: () => tokens, saveTokens: value => { tokens = value; },
    saveCodeVerifier: value => { verifier = value; }, codeVerifier: () => verifier,
    redirectToAuthorization: value => { authorizationUrl = value; }
  };
  const transport = new StreamableHTTPClientTransport(endpoint, { authProvider });
  client = new Client({ name: "foundry-player-live-check", version: "0.1.0" });
  const unauthorized = await client.connect(transport).then(() => null, error => error);
  assert(unauthorized, "A fresh client must not connect without authorization.");
  assert(authorizationUrl, "The MCP SDK did not discover browser authorization.");
  authorizationUrl.searchParams.set("scope", "mcp:player");
  await consent.goto(authorizationUrl.href, { waitUntil: "domcontentloaded" });
  try {
    await consent.getByText("approved by the player", { exact: false }).waitFor({ timeout: 20000 });
  } catch (error) {
    console.error("Consent page:", consent.url(), (await consent.innerText().catch(() => "")).slice(0, 700));
    throw error;
  }
  const pairing = await consent.locator("p strong").last().textContent();
  assert.match(pairing, /^[0-9A-F]{8}$/);

  await player.evaluate(async () => {
    const menu = game.settings.menus.get("foundry-mcp.managedAccess");
    globalThis.playerManagedPanel = new menu.type();
    await playerManagedPanel.render({ force: true });
  });
  const panel = player.locator("#foundry-mcp-access");
  const pairingText = panel.getByText(pairing, { exact: false });
  const pairingDeadline = Date.now() + 120000;
  while (!await pairingText.isVisible() && Date.now() < pairingDeadline) {
    try { await panel.getByRole("button", { name: "Refresh", exact: true }).click({ timeout: 10000 }); } catch { /* Wait for the first request to finish. */ }
    await pairingText.waitFor({ timeout: 3000 }).catch(() => {});
  }
  assert(await pairingText.isVisible(), await panel.innerText());
  assert.equal(await panel.getByText("Full Gamemaster", { exact: false }).count(), 0, "A player must not see GM grants.");
  await panel.getByRole("button", { name: "Approve as this player", exact: true }).click();
  await panel.getByText("This browser now answers MCP requests", { exact: false }).waitFor({ timeout: 20000 });

  const complete = await Promise.race([
    redirected, consent.waitForURL(url => url.pathname === "/player-test", { timeout: 35000 }).then(() => new URL(consent.url()))
  ]);
  assert.equal(complete.searchParams.get("state"), state);
  const code = complete.searchParams.get("code");
  assert(code, "OAuth did not return an authorization code.");
  await transport.finishAuth(code);
  await client.connect(new StreamableHTTPClientTransport(endpoint, { authProvider }));

  stage = "player tool scope and permission enforcement";
  const { tools } = await client.listTools();
  const names = tools.map(tool => tool.name);
  for (const forbiddenTool of ["run_macro", "view_asset", "browse_assets", "search_assets", "start_asset_upload"]) {
    assert(!names.includes(forbiddenTool), `Player grants must not expose ${forbiddenTool}.`);
  }
  assert(names.includes("read_record") && names.includes("search_records") && names.includes("write_batch"));
  async function result(name, args = {}) {
    stage = name;
    const reply = await client.callTool({ name, arguments: args });
    assert(!reply.isError, reply.structuredContent?.error?.message ?? `${name} failed.`);
    return reply.structuredContent.result;
  }
  const status = await result("world_status");
  assert.equal(status.userId, playerIdentity);
  assert.equal(status.gm, false);
  assert.equal(status.fullGm, false);

  const shared = await result("read_record", { uuid: sharedJournal.uuid });
  assert.equal(shared.name, `${fixture} shared`);
  const search = await result("search_records", { family: "journal", query: fixture, limit: 20 });
  assert(search.records.some(record => record.uuid === sharedJournal.uuid), JSON.stringify(search.records));
  assert(!search.records.some(record => record.uuid === hiddenJournal.uuid), "The hidden journal leaked into player search.");

  stage = "hidden journal denied";
  const denied = await client.callTool({ name: "read_record", arguments: { uuid: hiddenJournal.uuid } });
  assert(denied.isError, "A player must not read a none-owned journal.");
  assert.equal(denied.structuredContent?.error?.code, "NOT_FOUND");

  stage = "unowned write denied";
  const write = await result("patch_record", {
    uuid: hiddenJournal.uuid, expectedRevision: "0000000000000000", patch: { name: "should not apply" }, requestId: randomUUID()
  });
  assert.equal(write.steps[0].state, "rejected", JSON.stringify(write));
  assert(["NOT_FOUND", "FORBIDDEN"].includes(write.steps[0].error?.code), JSON.stringify(write.steps[0]));
  const untouched = await auditor.evaluate(async uuid => (await foundry.utils.fromUuid(uuid))?.name ?? null, hiddenJournal.uuid);
  assert.equal(untouched, `${fixture} hidden`, "A player write must not change a hidden journal.");

  stage = "revoke in Foundry";
  await panel.getByRole("button", { name: "Revoke", exact: true }).click();
  await panel.getByText("No managed connections", { exact: false }).waitFor({ timeout: 20000 });
  const afterRevoke = await fetch(endpoint, { headers: { Authorization: `Bearer ${tokens.access_token}`, Accept: "application/json" } });
  assert.equal(afterRevoke.status, 401);

  const remaining = await auditor.evaluate(async ({ shared, hidden }) => {
    const sharedDoc = await foundry.utils.fromUuid(shared);
    const hiddenDoc = await foundry.utils.fromUuid(hidden);
    return { shared: sharedDoc?.name ?? null, hidden: hiddenDoc?.name ?? null };
  }, { shared: sharedJournal.uuid, hidden: hiddenJournal.uuid });
  assert.equal(remaining.shared, `${fixture} shared`, "The player-facing journal must survive revocation.");
  console.log(JSON.stringify({ ok: true, worldId, foundry: await auditor.evaluate(() => game.version),
    authorizedClient: "TypeScript MCP SDK (player)", player: playerIdentity, tools: names.length,
    tested: ["player pairing", "player approval", "tab-stays-open link", "shared read", "hidden read denied",
      "hidden search withheld", "unowned write denied", "GM/asset tools withheld", "revoke"] }));
} catch (error) {
  process.exitCode = 1;
  console.error(`Player connection verification failed during ${stage}.`, error?.message);
  throw error;
} finally {
  await client?.close().catch(() => {});
  redirectServer?.close();
  if (service?.exitCode === null) {
    const stopped = once(service, "exit");
    service.kill();
    await stopped.catch(() => {});
  }
  for (const page of [player, auditor]) {
    if (!page) continue;
    await page.evaluate(() => game.logOut()).catch(() => {});
    await page.waitForURL(url => url.pathname === "/join", { timeout: 5000, waitUntil: "commit" }).catch(() => {});
    await page.context().close().catch(() => {});
  }
  try {
    if (auditor && beforeExecutor !== undefined) {
      auditor = await login(auditGm, { requireGm: true });
      await auditor.evaluate(async ({ name, originalExecutor, originalEndpoint, executorId, playerId, shared, hidden }) => {
        for (const uuid of [shared, hidden]) {
          const doc = await foundry.utils.fromUuid(uuid);
          await doc?.delete().catch(() => {});
        }
        for (const id of [playerId, executorId]) await game.users.get(id)?.delete().catch(() => {});
        await game.settings.set("foundry-mcp", "managedExecutor", originalExecutor);
        await game.settings.set("foundry-mcp", "managedEndpoint", originalEndpoint ?? "");
        void name;
      }, { name: fixture, originalExecutor: beforeExecutor, originalEndpoint: beforeEndpoint,
        executorId: serviceExecutor?.userId, playerId: playerIdentity, shared: sharedJournal?.uuid, hidden: hiddenJournal?.uuid });
    }
  } finally {
    await browser.close();
    await rm(directory, { recursive: true, force: true });
  }
}
