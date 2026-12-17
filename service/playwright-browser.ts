import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Browser, BrowserContext, Page } from "playwright";
import type { BrowserAdapter, BrowserConnection, BrowserIdentity, BrowserSession, BrowserSessionOptions } from "./browser.ts";
import { WorldError } from "./transport.ts";

const worldReady = "globalThis.FoundryMcp !== undefined";

export async function signIn(page: Page, identity: BrowserIdentity, endpoint: URL, readyTimeout: number) {
  const { userId, accessKey } = identity;
  let guidance = "Check FOUNDRY_URL and make sure the Foundry server is reachable from the MCP container.";
  try {
    const origin = endpoint.origin;
    await page.route("**/*", route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    await page.goto(new URL("game", endpoint.href.replace(/\/?$/, "/")).href, { waitUntil: "commit", timeout: 15000 });
    if (/\/join\/?$/.test(new URL(page.url()).pathname)) {
      const accounts = page.locator('select[name="userId"]');
      guidance = "The Foundry join page did not show the account selector. Check FOUNDRY_URL and make sure Foundry finished loading.";
      await accounts.waitFor({ state: "attached", timeout: readyTimeout });
      guidance = "Check that FOUNDRY_USER_ID identifies the dedicated account in the running world.";
      await accounts.selectOption(userId, { timeout: readyTimeout });
      guidance = "Could not sign in. Check FOUNDRY_PASSWORD and make sure the dedicated account is available.";
      const password = page.locator('input[name="password"]');
      if (await password.count()) await password.fill(accessKey);
      await page.locator('button[name="join"], button[type="submit"]').first().click({ timeout: readyTimeout });
      await page.waitForURL(url => /\/game\/?$/.test(url.pathname), { timeout: readyTimeout, waitUntil: "commit" });
    }
    guidance = "Launch the expected world and enable the Foundry MCP module in Manage Modules.";
    await page.waitForFunction(worldReady, undefined, { timeout: readyTimeout });
  } catch {
    throw new WorldError("WORLD_UNAVAILABLE", guidance);
  }
}

export class PlaywrightBrowserAdapter implements BrowserAdapter {
  async connect(): Promise<BrowserConnection> {
    const { chromium } = await import("playwright");
    const browser = await chromium.launch({
      headless: true,
      executablePath: process.env.FOUNDRY_BROWSER_EXECUTABLE,
      args: ["--disable-dev-shm-usage"]
    });
    return new PlaywrightConnection(browser);
  }
}

class PlaywrightConnection implements BrowserConnection {
  #browser: Browser;

  constructor(browser: Browser) { this.#browser = browser; }

  open(identity: BrowserIdentity, options: BrowserSessionOptions): BrowserSession {
    return new PlaywrightSession(this.#browser, identity, options);
  }

  onDisconnect(listener: () => void) { this.#browser.on("disconnected", listener); }

  async close() { await this.#browser.close(); }
}

class PlaywrightSession implements BrowserSession {
  #browser: Browser;
  #identity: BrowserIdentity;
  #options: BrowserSessionOptions;
  #context?: BrowserContext;
  #page?: Page;
  #opening?: Promise<Page>;

  constructor(browser: Browser, identity: BrowserIdentity, options: BrowserSessionOptions) {
    this.#browser = browser;
    this.#identity = identity;
    this.#options = options;
  }

  async open() { await this.#open(); }

  async evaluate<Input, Output>(script: (input: Input) => Output | Promise<Output>, input: Input): Promise<Output> {
    const page = await this.#open();
    const evaluate = page.evaluate.bind(page) as (script: (input: Input) => Output | Promise<Output>, input: Input) => Promise<Output>;
    return evaluate(script, input);
  }

  async logout() {
    if (!this.#page || this.#page.isClosed()) return;
    await this.#page.evaluate(() => (globalThis as any).game?.logOut());
    await this.#page.waitForURL(url => url.pathname.endsWith("/join"), { timeout: 5000, waitUntil: "commit" });
  }

  async close() {
    const context = this.#context;
    this.#context = undefined;
    this.#page = undefined;
    await context?.close().catch(() => {});
  }

  async #open() {
    if (this.#page && !this.#page.isClosed()) return this.#page;
    this.#opening ??= this.#login().finally(() => { this.#opening = undefined; });
    return this.#opening;
  }

  async #login() {
    const { worldId, userId } = this.#identity;
    const { endpoint, profileDirectory, environmentIdentity, worldReadyTimeout } = this.#options;
    const sessionFile = join(profileDirectory, `${worldId}-${userId}.json`);
    let storageState;
    if (!environmentIdentity) {
      await mkdir(profileDirectory, { recursive: true, mode: 0o700 });
      try { storageState = JSON.parse(await readFile(sessionFile, "utf8")); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    this.#context = await this.#browser.newContext({ storageState, viewport: { width: 1440, height: 900 } });
    await this.#context.addInitScript(origin => {
      if (location.origin === origin) localStorage.setItem("core.noCanvas", "true");
    }, endpoint.origin);
    const page = await this.#context.newPage();
    try {
      await signIn(page, this.#identity, endpoint, worldReadyTimeout);
      if (!environmentIdentity) {
        const state = await this.#context.storageState();
        await writeFile(sessionFile, JSON.stringify(state), { mode: 0o600 });
      }
      this.#page = page;
      return page;
    } catch (error) {
      await this.close();
      if (error instanceof WorldError) throw error;
      throw new WorldError("WORLD_UNAVAILABLE", "Launch the expected world and enable the Foundry MCP module in Manage Modules.");
    }
  }
}
