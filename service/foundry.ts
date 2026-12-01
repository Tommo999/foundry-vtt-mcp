import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import * as z from "zod";
import { stateDirectory, type Identity } from "./storage.ts";

export const identitySchema = z.object({
  worldId: z.string().regex(/^[a-z0-9_-]+$/i), userId: z.string().regex(/^[a-z0-9]{16}$/i),
  accessKey: z.string(), auditGm: z.boolean().optional()
});
export const configSchema = z.object({ identities: z.array(identitySchema) }).refine(
  ({ identities }) => new Set(identities.map(identity => identityKey(identity))).size === identities.length,
  { message: "Duplicate Foundry identity." }
).refine(({ identities }) => new Set(identities.filter(identity => identity.auditGm).map(identity => identity.worldId)).size ===
  identities.filter(identity => identity.auditGm).length, { message: "Configure one audit GM per world." });
export type Config = z.infer<typeof configSchema>;
type ConfiguredIdentity = z.infer<typeof identitySchema>;
export type WorldStatus = Identity & {
  worldName: string; userName: string; gm: boolean; coreVersion: string; systemId: string; systemVersion: string;
};
export class WorldError extends Error {
  code: string;
  constructor(code: string, message: string) { super(message); this.code = code; }
}

const endpoint = new URL(process.env.FOUNDRY_URL ?? "http://127.0.0.1:18000");
const profileDir = process.env.BROWSER_DIRECTORY ?? join(stateDirectory, "profiles");
export const configPath = join(stateDirectory, "identities.json");
const worldReady = "globalThis.FoundryMcp !== undefined";

function identityKey(identity: Identity) { return `${identity.worldId}:${identity.userId}`; }

export async function loadConfig(): Promise<Config> {
  try {
    return configSchema.parse(JSON.parse(await readFile(configPath, "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { identities: [] };
    throw error;
  }
}

class Session {
  #context?: BrowserContext;
  #page?: Page;
  #identity: ConfiguredIdentity;
  #opening?: Promise<Page>;

  constructor(identity: ConfiguredIdentity) { this.#identity = identity; }

  async call<T>(browser: Browser, method: string, args: unknown): Promise<T> {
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
    const sessionFile = join(profileDir, `${id.worldId}-${id.userId}.json`);
    await mkdir(profileDir, { recursive: true, mode: 0o700 });
    let storageState;
    try { storageState = JSON.parse(await readFile(sessionFile, "utf8")); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    this.#context = await browser.newContext({ storageState, viewport: { width: 1440, height: 900 } });
    await this.#context.addInitScript(origin => {
      if (location.origin === origin) localStorage.setItem("core.noCanvas", "true");
    }, endpoint.origin);
    const page = await this.#context.newPage();
    try {
      const origin = endpoint.origin;
      await page.route("**/*", route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
      await page.goto(new URL("game", endpoint.href.replace(/\/?$/, "/")).href, { waitUntil: "commit", timeout: 15000 });
      if (new URL(page.url()).pathname.endsWith("/join")) {
        await page.locator('select[name="userId"]').selectOption(id.userId, { timeout: 12000 });
        const password = page.locator('input[name="password"]');
        if (await password.count()) await password.fill(id.accessKey);
        await page.locator('button[name="join"], button[type="submit"]').first().click({ timeout: 8000 });
      }
      await page.waitForFunction(worldReady, undefined, { timeout: 30000 });
      const state = await this.#context.storageState();
      await writeFile(sessionFile, JSON.stringify(state), { mode: 0o600 });
      this.#page = page;
      return page;
    } catch {
      await this.close();
      throw new WorldError("WORLD_UNAVAILABLE", "The world must be running with the Foundry MCP module enabled and the managed user able to join.");
    }
  }

  async close() {
    const context = this.#context;
    this.#context = undefined;
    this.#page = undefined;
    await context?.close().catch(() => {});
  }
}

export interface World {
  call<T>(identity: Identity, method: string, args?: unknown): Promise<T>;
  auditGm(worldId: string): Identity | undefined;
  worlds(): string[];
  identities(worldId: string): string[];
}

export class Foundry implements World {
  #config: Config;
  #sessions = new Map<string, Session>();
  #browser?: Promise<Browser>;

  constructor(config: Config) { this.#config = config; }

  auditGm(worldId: string) {
    return this.#config.identities.find(identity => identity.worldId === worldId && identity.auditGm);
  }

  worlds() { return [...new Set(this.#config.identities.map(identity => identity.worldId))]; }
  identities(worldId: string) { return this.#config.identities.filter(identity => identity.worldId === worldId).map(identity => identity.userId); }

  async call<T>(identity: Identity, method: string, args: unknown = {}): Promise<T> {
    const key = identityKey(identity);
    const configured = this.#config.identities.find(profile => identityKey(profile) === key);
    if (!configured) throw new WorldError("WORLD_UNAVAILABLE", "This Foundry identity has no managed session.");
    let session = this.#sessions.get(key);
    if (!session) {
      session = new Session(configured);
      this.#sessions.set(key, session);
    }
    this.#browser ??= chromium.launch({ headless: true, args: ["--disable-dev-shm-usage"] }).then(browser => {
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

  async close() { await (await this.#browser)?.close(); }
}
