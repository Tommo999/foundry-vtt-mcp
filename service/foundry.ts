import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import * as z from "zod";
import type { WorldMethod } from "../module/command-contract.mjs";
import { stateDirectory, type Identity } from "./storage.ts";

export type { WorldMethod };

export const identitySchema = z.object({
  worldId: z.string().regex(/^[a-z0-9_-]+$/i), userId: z.string().regex(/^[a-z0-9]{16}$/i),
  accessKey: z.string(), auditGm: z.boolean().optional()
});
export const configSchema = z.object({ identities: z.array(identitySchema) }).refine(
  ({ identities }) => new Set(identities.map(identity => identityKey(identity))).size === identities.length,
  { message: "Duplicate Foundry identity." }
).refine(({ identities }) => new Set(identities.filter(identity => identity.auditGm).map(identity => identity.worldId)).size ===
  identities.filter(identity => identity.auditGm).length, { message: "Configure one audit GM per world." });
export type Config = z.infer<typeof configSchema> & { environmentIdentity?: boolean };
type ConfiguredIdentity = z.infer<typeof identitySchema>;
export type WorldStatus = Identity & {
  worldName: string; userName: string; gm: boolean; fullGm?: boolean; coreVersion: string; systemId: string; systemVersion: string;
};
export class WorldError extends Error {
  code: string;
  constructor(code: string, message: string) { super(message); this.code = code; }
}

const profileDir = process.env.BROWSER_DIRECTORY ?? join(stateDirectory, "profiles");
export const configPath = join(stateDirectory, "identities.json");
const worldReady = "globalThis.FoundryMcp !== undefined";
const identityVariables = ["FOUNDRY_WORLD_ID", "FOUNDRY_USER_ID", "FOUNDRY_PASSWORD"] as const;

function identityKey(identity: Identity) { return `${identity.worldId}:${identity.userId}`; }

function foundryEndpoint(value: string) {
  try {
    const url = new URL(value);
    if (["http:", "https:"].includes(url.protocol) && !url.search && !url.hash && !url.username && !url.password) return url;
  } catch { /* Report the invalid setting without including its value. */ }
  throw new Error("Set FOUNDRY_URL to the base HTTP or HTTPS address of the running Foundry server, without credentials or a query.");
}

export async function loadConfig(env = process.env, file = configPath): Promise<Config> {
  let existing: Config;
  try {
    existing = configSchema.parse(JSON.parse(await readFile(file, "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("Could not read identities.json. Check its format and permissions.");
    existing = { identities: [] };
  }
  if (!identityVariables.some(key => env[key] !== undefined)) return existing;
  const missing = ["FOUNDRY_URL", ...identityVariables].filter(key => !env[key]?.trim());
  if (missing.length) throw new Error(`Set these missing Foundry variables: ${missing.join(", ")}.`);
  if (existing.identities.length) throw new Error("Foundry identity settings conflict. Choose environment variables or identities.json.");
  foundryEndpoint(env.FOUNDRY_URL!);
  const parsed = identitySchema.safeParse({
    worldId: env.FOUNDRY_WORLD_ID, userId: env.FOUNDRY_USER_ID, accessKey: env.FOUNDRY_PASSWORD, auditGm: true
  });
  if (!parsed.success) throw new Error("Copy valid FOUNDRY_WORLD_ID and FOUNDRY_USER_ID values from the Foundry MCP module.");
  return { identities: [parsed.data], environmentIdentity: true };
}

class Session {
  #context?: BrowserContext;
  #page?: Page;
  #identity: ConfiguredIdentity;
  #endpoint: URL;
  #environmentIdentity: boolean;
  #worldReadyTimeout: number;
  #opening?: Promise<Page>;

  constructor(identity: ConfiguredIdentity, endpoint: URL, environmentIdentity: boolean, worldReadyTimeout: number) {
    this.#identity = identity;
    this.#endpoint = endpoint;
    this.#environmentIdentity = environmentIdentity;
    this.#worldReadyTimeout = worldReadyTimeout;
  }

  async call<T>(browser: Browser, method: WorldMethod, args: unknown): Promise<T> {
    const page = await this.#open(browser);
    let deadline: NodeJS.Timeout | undefined;
    try {
      const evaluation = page.evaluate(async ({ method, args, identity }) => {
        const bridge = (globalThis as any).FoundryMcp;
        const session = (globalThis as any).game;
        if (typeof bridge?.call !== "function" || session?.socket?.connected === false) {
          return { error: { code: "WORLD_UNAVAILABLE", message: "The Foundry session is disconnected." } };
        }
        const current = await bridge.call("status", {});
        if (current.value?.worldId !== identity.worldId || current.value?.userId !== identity.userId) {
          return { error: { code: "WORLD_UNAVAILABLE", message: "The running world or signed-in user does not match this credential." } };
        }
        const managed = (globalThis as any).FoundryMcpManaged;
        if (method.startsWith("managed:")) {
          if (!managed || !current.value?.fullGm) {
            return { error: { code: "WORLD_UNAVAILABLE", message: "Managed access is unavailable." } };
          }
          if (method === "managed:authority") return { value: await managed.authority(args) };
          if (method === "managed:take") return { value: managed.take() };
          if (method === "managed:membership") return { value: managed.membership() };
          if (method === "managed:complete") {
            const response = args as { key: string; result: unknown };
            managed.complete(response.key, response.result);
            return { value: null };
          }
        }
        return method === "status" ? current : bridge.call(method, args);
      }, { method, args, identity: { worldId: this.#identity.worldId, userId: this.#identity.userId } });
      const timeout = new Promise<never>((_, reject) => {
        deadline = setTimeout(() => reject(new Error("Foundry operation timed out.")), 30000);
      });
      const operation = await Promise.race([evaluation, timeout]);
      if (operation.error) {
        if (operation.error.code === "WORLD_UNAVAILABLE") await this.close();
        throw new WorldError(operation.error.code, operation.error.message);
      }
      return operation.value as T;
    } catch (error) {
      if (error instanceof WorldError) throw error;
      await this.close();
      throw new WorldError("SESSION_LOST", "The managed Foundry session disconnected.");
    } finally {
      if (deadline) clearTimeout(deadline);
    }
  }

  async #open(browser: Browser) {
    if (this.#page && !this.#page.isClosed()) return this.#page;
    this.#opening ??= this.#login(browser).finally(() => { this.#opening = undefined; });
    return this.#opening;
  }

  async #login(browser: Browser) {
    const id = this.#identity;
    const endpoint = this.#endpoint;
    const sessionFile = join(profileDir, `${id.worldId}-${id.userId}.json`);
    let storageState;
    // A fresh process in the Compose quick-start verifies its current password against Foundry.
    if (!this.#environmentIdentity) {
      await mkdir(profileDir, { recursive: true, mode: 0o700 });
      try { storageState = JSON.parse(await readFile(sessionFile, "utf8")); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    this.#context = await browser.newContext({ storageState, viewport: { width: 1440, height: 900 } });
    await this.#context.addInitScript(origin => {
      if (location.origin === origin) localStorage.setItem("core.noCanvas", "true");
    }, endpoint.origin);
    const page = await this.#context.newPage();
    let guidance = "Check FOUNDRY_URL and make sure the Foundry server is reachable from the MCP container.";
    try {
      const origin = endpoint.origin;
      await page.route("**/*", route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
      await page.goto(new URL("game", endpoint.href.replace(/\/?$/, "/")).href, { waitUntil: "commit", timeout: 15000 });
      if (/\/join\/?$/.test(new URL(page.url()).pathname)) {
        guidance = "Check that FOUNDRY_USER_ID identifies the dedicated account in the running world.";
        await page.locator('select[name="userId"]').selectOption(id.userId, { timeout: 12000 });
        guidance = "Could not sign in. Check FOUNDRY_PASSWORD and make sure the dedicated account is available.";
        const password = page.locator('input[name="password"]');
        if (await password.count()) await password.fill(id.accessKey);
        await page.locator('button[name="join"], button[type="submit"]').first().click({ timeout: 8000 });
        await page.waitForURL(url => /\/game\/?$/.test(url.pathname), { timeout: 12000, waitUntil: "commit" });
      }
      guidance = "Launch the expected world and enable the Foundry MCP module in Manage Modules.";
      await page.waitForFunction(worldReady, undefined, { timeout: this.#worldReadyTimeout });
      if (!this.#environmentIdentity) {
        const state = await this.#context.storageState();
        await writeFile(sessionFile, JSON.stringify(state), { mode: 0o600 });
      }
      this.#page = page;
      return page;
    } catch {
      await this.close();
      throw new WorldError("WORLD_UNAVAILABLE", guidance);
    }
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
}

export interface World {
  call<T>(identity: Identity, method: WorldMethod, args?: unknown): Promise<T>;
  auditGm(worldId: string): Identity | undefined;
  worlds(): string[];
  identities(worldId: string): string[];
}

export class Foundry implements World {
  #config: Config;
  #endpoint: URL;
  #sessions = new Map<string, Session>();
  #browser?: Promise<Browser>;
  #worldReadyTimeout: number;

  constructor(config: Config, foundryUrl = process.env.FOUNDRY_URL ?? "http://127.0.0.1:18000", worldReadyTimeout = 30000) {
    this.#config = config;
    this.#worldReadyTimeout = worldReadyTimeout;
    this.#endpoint = foundryEndpoint(foundryUrl);
  }

  auditGm(worldId: string) {
    return this.#config.identities.find(identity => identity.worldId === worldId && identity.auditGm);
  }

  worlds() { return [...new Set(this.#config.identities.map(identity => identity.worldId))]; }
  identities(worldId: string) { return this.#config.identities.filter(identity => identity.worldId === worldId).map(identity => identity.userId); }

  async call<T>(identity: Identity, method: WorldMethod, args: unknown = {}): Promise<T> {
    const key = identityKey(identity);
    const configured = this.#config.identities.find(profile => identityKey(profile) === key);
    if (!configured) throw new WorldError("WORLD_UNAVAILABLE", "This Foundry identity has no managed session.");
    let session = this.#sessions.get(key);
    if (!session) {
      session = new Session(configured, this.#endpoint, this.#config.environmentIdentity === true, this.#worldReadyTimeout);
      this.#sessions.set(key, session);
    }
    this.#browser ??= chromium.launch({ headless: true, executablePath: process.env.FOUNDRY_BROWSER_EXECUTABLE, args: ["--disable-dev-shm-usage"] }).then(browser => {
      browser.on("disconnected", () => {
        this.#browser = undefined;
        this.#sessions.clear();
      });
      return browser;
    }).catch(() => {
      this.#browser = undefined;
      throw new WorldError("WORLD_UNAVAILABLE", "Managed Chromium could not start.");
    });
    return session.call<T>(await this.#browser, method, args);
  }

  async close(logout = false) {
    if (logout) await Promise.allSettled([...this.#sessions.values()].map(session => session.logout()));
    await (await this.#browser)?.close();
  }
}
