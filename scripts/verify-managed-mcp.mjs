import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";

const worldId = "mcp-disposable";
const foundryUrl = new URL(process.env.FOUNDRY_TEST_URL ?? "http://127.0.0.1:18000");
const endpoint = new URL(process.env.FOUNDRY_TEST_MANAGED_URL ?? "https://127.0.0.1:18444/mcp");
for (const url of [foundryUrl, endpoint]) assert.equal(url.hostname, "127.0.0.1", "This live verification uses the local disposable stack.");
assert(process.env.FOUNDRY_TEST_IDENTITIES && process.env.FOUNDRY_TEST_TLS_CERT && process.env.FOUNDRY_TEST_TLS_KEY,
  "Set the paths to the disposable identities and TLS fixtures.");
const { identities } = JSON.parse(await readFile(process.env.FOUNDRY_TEST_IDENTITIES, "utf8"));
const executor = identities.find(identity => identity.worldId === worldId && identity.auditGm);
assert(executor, "Set up the disposable audit GM first.");

const directory = await mkdtemp(join(tmpdir(), "foundry-mcp-managed-live-"));
const browser = await chromium.launch({ executablePath: process.env.FOUNDRY_TEST_BROWSER });
const fixtureId = randomUUID();
const fixture = `MCP managed smoke test ${fixtureId}`;
const image = process.env.FOUNDRY_TEST_MANAGED_IMAGE;
const docker = promisify(execFile);
const container = `foundry-mcp-managed-verify-${fixtureId.slice(0, 8)}`;
const assetVolume = "foundry-mcp-test_test-assets";
const assetName = `${fixtureId}.png`;
const assetFolder = `assets/mcp-managed/${worldId}`;
const state = randomUUID();
let redirectServer;
let actor;
let serviceExecutor;
let fixtureJournal;
let beforeExecutor;
let reviewer;
let observer;
let service;
let client;
let stage = "prepare disposable fixtures";

async function login(identity) {
  const context = await browser.newContext();
  const page = await context.newPage();
  try {
    await page.route("**/*", route => new URL(route.request().url()).origin === foundryUrl.origin ? route.continue() : route.abort());
    await page.addInitScript(() => localStorage.setItem("core.noCanvas", "true"));
    await page.goto(new URL("/join", foundryUrl).href, { waitUntil: "commit" });
    await page.locator('select[name="userId"]').selectOption(identity.userId);
    await page.locator('input[name="password"]').fill(identity.accessKey);
    await page.locator('button[name="join"], button[type="submit"]').first().click();
    await page.waitForFunction(({ id, worldId }) =>
      globalThis.game?.ready && game.world.id === worldId && game.user.id === id &&
      game.user.role === CONST.USER_ROLES.GAMEMASTER,
      { id: identity.userId, worldId }, { timeout: 150000 });
    return page;
  } catch (error) {
    await context.close();
    throw error;
  }
}

try {
  observer = await login(executor);
  beforeExecutor = await observer.evaluate(() => game.settings.get("foundry-mcp", "managedExecutor"));
  const servicePassword = randomUUID();
  const serviceUserId = await observer.evaluate(async ({ name, password }) => (await CONFIG.User.documentClass.create({
    name, password, role: CONST.USER_ROLES.GAMEMASTER
  })).id, { name: fixture + " executor", password: servicePassword });
  serviceExecutor = { userId: serviceUserId, accessKey: servicePassword };
  await observer.evaluate(id => game.settings.set("foundry-mcp", "managedExecutor", id), serviceExecutor.userId);
  fixtureJournal = await observer.evaluate(async name => (await CONFIG.JournalEntry.documentClass.create({
    name, ownership: { default: CONST.DOCUMENT_OWNERSHIP_LEVELS.NONE }, pages: [{ name: "GM notes", type: "text" }]
  })).uuid, fixture);
  const accessKey = randomUUID();
  const userId = await observer.evaluate(async ({ name, password }) => (await CONFIG.User.documentClass.create({
    name, password, role: CONST.USER_ROLES.GAMEMASTER
  })).id, { name: fixture, password: accessKey });
  actor = { accessKey, userId };

  stage = "start test managed listener";
  const env = { STATE_DIRECTORY: join(directory, "legacy"), MCP_LOCAL_HTTP: "1", MCP_LISTEN_ADDRESS: "127.0.0.1", MCP_PORT: "18543",
    MCP_MANAGED_ENABLED: "1", MCP_MANAGED_URL: endpoint.href, MCP_MANAGED_PORT: endpoint.port,
    MCP_MANAGED_STATE_DIRECTORY: join(directory, "managed"), MCP_MANAGED_FOUNDRY_URL: foundryUrl.href,
    MCP_MANAGED_WORLD_ID: worldId, MCP_MANAGED_FOUNDRY_USER_ID: serviceExecutor.userId, MCP_MANAGED_FOUNDRY_PASSWORD: serviceExecutor.accessKey,
    MCP_MANAGED_DYNAMIC_REGISTRATION: "1", MCP_MANAGED_TLS_CERT: process.env.FOUNDRY_TEST_TLS_CERT,
    MCP_MANAGED_TLS_KEY: process.env.FOUNDRY_TEST_TLS_KEY };
  if (image) {
    const { stdout: volumeProject } = await docker("docker", [
      "volume", "inspect", assetVolume, "--format", '{{index .Labels "com.docker.compose.project"}}'
    ]);
    assert.equal(volumeProject.trim(), "foundry-mcp-test");
    const cert = env.MCP_MANAGED_TLS_CERT;
    const key = env.MCP_MANAGED_TLS_KEY;
    Object.assign(env, { STATE_DIRECTORY: "/verify/legacy", MCP_MANAGED_STATE_DIRECTORY: "/verify/managed",
      MCP_MANAGED_FOUNDRY_URL: "http://foundry:30000", MCP_MANAGED_TLS_CERT: "/verify/tls.crt", MCP_MANAGED_TLS_KEY: "/verify/tls.key",
      MCP_MANAGED_LISTEN_ADDRESS: "0.0.0.0", MCP_MANAGED_ASSET_STORE_ROOT: "/asset-store" });
    service = spawn("docker", ["run", "--rm", "--name", container, "--network", "foundry-mcp-test_default", "--shm-size", "512m",
      "--publish", `127.0.0.1:${endpoint.port}:${endpoint.port}`, "--volume", `${assetVolume}:/asset-store`,
      "--mount", `type=bind,source=${cert},target=/verify/tls.crt,readonly`,
      "--mount", `type=bind,source=${key},target=/verify/tls.key,readonly`,
      ...Object.keys(env).flatMap(name => ["--env", name]), image],
    { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  } else {
    service = spawn(process.execPath, ["service/server.ts"], {
      env: { ...process.env, ...env, FOUNDRY_BROWSER_EXECUTABLE: process.env.FOUNDRY_TEST_BROWSER },
      stdio: ["ignore", "pipe", "pipe"]
    });
  }
  service.stderr.setEncoding("utf8").on("data", chunk => console.error(chunk.replaceAll(serviceExecutor.accessKey, "[redacted]")));
  await new Promise((resolve, reject) => {
    const deadline = setTimeout(() => reject(new Error("Managed listener did not start.")), 30000);
    deadline.unref();
    service.stdout.setEncoding("utf8").on("data", chunk => {
      if (chunk.includes("Managed MCP listener started.")) {
        clearTimeout(deadline);
        resolve();
      }
    });
    service.once("error", reject);
    service.once("exit", code => reject(new Error(`Managed listener exited with code ${code}.`)));
  });
  reviewer = await login(actor);
  console.log("Disposable reviewer signed in.");

  stage = "browser authorization and Foundry approval";
  const web = await browser.newContext({ ignoreHTTPSErrors: true });
  const consent = await web.newPage();
  let authorizationUrl;
  let verifier;
  let registration;
  let tokens;
  let finishRedirect;
  const redirected = new Promise(resolve => { finishRedirect = resolve; });
  redirectServer = createServer((request, response) => {
    const requested = new URL(request.url, "http://127.0.0.1");
    if (requested.pathname !== "/managed-test") { response.writeHead(404).end(); return; }
    response.writeHead(200, { "Content-Type": "text/plain", "Cache-Control": "no-store" }).end("Verification received the OAuth callback.");
    finishRedirect(requested);
  });
  redirectServer.listen(0, "127.0.0.1");
  await once(redirectServer, "listening");
  const callback = `http://127.0.0.1:${redirectServer.address().port}/managed-test`;
  const authProvider = {
    redirectUrl: callback,
    clientMetadata: { client_name: "Disposable MCP OAuth verification", redirect_uris: [callback],
      application_type: "native", grant_types: ["authorization_code", "refresh_token"], token_endpoint_auth_method: "none" },
    state: () => state, clientInformation: () => registration, saveClientInformation: value => { registration = value; },
    tokens: () => tokens, saveTokens: value => { tokens = value; },
    saveCodeVerifier: value => { verifier = value; }, codeVerifier: () => verifier,
    redirectToAuthorization: value => { authorizationUrl = value; }
  };
  const transport = new StreamableHTTPClientTransport(endpoint, { authProvider });
  client = new Client({ name: "foundry-managed-live-check", version: "0.1.0" });
  await assert.rejects(client.connect(transport), UnauthorizedError);
  assert(authorizationUrl, "The MCP SDK did not discover browser authorization.");
  await consent.goto(authorizationUrl.href, { waitUntil: "domcontentloaded" });
  console.log("MCP SDK opened the browser authorization page.");
  const pairing = await consent.locator("p strong").last().textContent();
  assert.match(pairing, /^[0-9A-F]{8}$/);
  await reviewer.evaluate(async () => {
    const menu = game.settings.menus.get("foundry-mcp.managedAccess");
    globalThis.managedSmokePanel = new menu.type();
    await managedSmokePanel.render({ force: true });
  });
  const panel = reviewer.locator("#foundry-mcp-access");
  const pairingText = panel.getByText(pairing, { exact: false });
  const pairingDeadline = Date.now() + 120000;
  while (!await pairingText.isVisible() && Date.now() < pairingDeadline) {
    try { await panel.getByRole("button", { name: "Refresh", exact: true }).click({ timeout: 10000 }); } catch { /* Wait for the first request to finish. */ }
    await pairingText.waitFor({ timeout: 3000 }).catch(() => {});
  }
  assert(await pairingText.isVisible(), await panel.innerText());
  await panel.getByRole("button", { name: "Approve as this GM", exact: true }).click();
  console.log("Pairing code matched and approval submitted through Foundry.");
  const complete = await Promise.race([
    redirected, consent.waitForURL(url => url.pathname === "/managed-test", { timeout: 35000 }).then(() => new URL(consent.url()))
  ]);
  assert.equal(complete.searchParams.get("state"), state);
  const code = complete.searchParams.get("code");
  assert(code, "OAuth did not return an authorization code.");
  await transport.finishAuth(code);
  await client.connect(new StreamableHTTPClientTransport(endpoint, { authProvider }));

  stage = "managed tool discovery";
  const { tools } = await client.listTools();
  assert(tools.some(tool => tool.name === "read_record"));
  assert(!tools.some(tool => tool.name === "run_macro"));
  async function result(name, args = {}) {
    stage = name;
    const reply = await client.callTool({ name, arguments: args });
    assert(!reply.isError, reply.structuredContent?.error?.message ?? `Tool ${name} failed.`);
    return reply.structuredContent.result;
  }
  const read = await result("read_record", { uuid: fixtureJournal });
  assert.equal(read.name, fixture);
  const created = await result("create_record", { family: "journal", data: { name: fixture + " created" }, requestId: randomUUID() });
  assert.equal(created.steps[0].state, "confirmed");
  const record = created.steps[0].changes[0].target;
  const patch = await result("patch_record", { uuid: record.uuid, expectedRevision: (await result("read_record", { uuid: record.uuid })).revision,
    patch: { name: fixture + " updated" }, requestId: randomUUID() });
  assert.equal(patch.steps[0].state, "confirmed");
  const preview = await result("preview_delete", { uuid: record.uuid });
  const removed = await result("delete_record", { uuid: record.uuid, confirmation: preview.confirmation, requestId: randomUUID() });
  assert.equal(removed.steps[0].state, "confirmed");

  if (image) {
    stage = "scoped asset upload and view";
    await docker("docker", ["exec", container, "mkdir", "-p", `/asset-store/files/${worldId}`]);
    const assetPath = `${assetFolder}/${assetName}`;
    const uploadId = randomUUID();
    const upload = await result("start_asset_upload", { destinationFolder: assetFolder, requestId: uploadId });
    const uploadPage = await web.newPage();
    await uploadPage.goto(upload.uploadUrl, { waitUntil: "domcontentloaded" });
    await uploadPage.locator("#files").setInputFiles({ name: assetName, mimeType: "image/png",
      buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==", "base64") });
    await uploadPage.getByRole("button", { name: "Upload images" }).click();
    await uploadPage.locator('[data-state="confirmed"]').waitFor({ timeout: 30000 });
    assert.equal((await result("request_status", { requestId: uploadId })).steps[0].state, "confirmed");
    assert.equal((await result("view_asset", { path: assetPath })).path, assetPath);
    assert((await result("search_assets", { query: assetName })).entries.some(item => item.path === assetPath));
    const blocked = await client.callTool({ name: "browse_assets", arguments: { folder: "assets/mcp-managed/other-world" } });
    assert.equal(blocked.structuredContent?.error?.code, "FORBIDDEN");
  }

  stage = "revoke in Foundry";
  await panel.getByRole("button", { name: "Revoke", exact: true }).click();
  await panel.getByText("revoked", { exact: false }).waitFor();
  const denied = await fetch(endpoint, { headers: { Authorization: `Bearer ${tokens.access_token}`, Accept: "application/json" } });
  assert.equal(denied.status, 401);
  console.log(JSON.stringify({ ok: true, worldId, foundry: await reviewer.evaluate(() => game.version),
    authorizedClient: "TypeScript MCP SDK", tools: tools.length, tested: ["pairing", "GM-only read", "create", "patch", "delete", ...(image ? ["upload", "asset view", "asset search", "out-of-scope asset denied"] : []), "revoke"] }));
} catch (error) {
  process.exitCode = 1;
  console.error(`Managed connection verification failed during ${stage}.`, error?.message);
  throw error;
} finally {
  await client?.close().catch(() => {});
  redirectServer?.close();
  if (service?.exitCode === null) {
    const stopped = once(service, "exit");
    if (image) {
      await docker("docker", ["exec", container, "rm", "-f", `/asset-store/files/${worldId}/${assetName}`]).catch(() => {});
      await docker("docker", ["stop", container]).catch(() => {});
    } else service.kill();
    await stopped.catch(() => {});
  }
  if (reviewer) {
    await reviewer.evaluate(() => game.logOut()).catch(() => {});
    await reviewer.waitForURL(url => url.pathname === "/join", { timeout: 5000, waitUntil: "commit" }).catch(() => {});
    await reviewer.context().close();
  }
  try {
    if (beforeExecutor !== undefined) {
      observer ??= await login(executor);
      await observer.evaluate(async ({ name, original, actorId, serviceId }) => {
        for (const entry of game.journal.filter(doc => {
          const internal = doc.getFlag("foundry-mcp", "internal");
          return [name, name + " created", name + " updated"].includes(doc.name) ||
            (serviceId && internal?.kind === "receipts" && internal.userId === serviceId);
        })) {
          await entry.delete();
        }
        if (actorId) await game.users.get(actorId)?.delete();
        if (serviceId) await game.users.get(serviceId)?.delete();
        await game.settings.set("foundry-mcp", "managedExecutor", original);
      }, { name: fixture, original: beforeExecutor, actorId: actor?.userId, serviceId: serviceExecutor?.userId });
    }
  } finally {
    await browser.close();
    await rm(directory, { recursive: true, force: true });
  }
}
