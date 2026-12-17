import { readFile } from "node:fs/promises";
import { join } from "node:path";
import * as z from "zod";
import type { WorldMethod } from "../module/command-contract.mjs";
import type { BrowserAdapter, BrowserConnection, BrowserSession } from "./browser.ts";
import { PlaywrightBrowserAdapter } from "./playwright-browser.ts";
import { stateDirectory, type Identity } from "./storage.ts";
import { command, settle, WorldError, type Command, type CommandOutcome, type CommandTransport } from "./transport.ts";

export type { WorldMethod };
export { WorldError };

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

const profileDir = process.env.BROWSER_DIRECTORY ?? join(stateDirectory, "profiles");
export const configPath = join(stateDirectory, "identities.json");
const identityVariables = ["FOUNDRY_WORLD_ID", "FOUNDRY_USER_ID", "FOUNDRY_PASSWORD"] as const;
const defaultReadyTimeout = 30000;
const maxReadyTimeout = 300000;

function configuredReadyTimeout(value = process.env.FOUNDRY_READY_TIMEOUT_MS) {
  if (value === undefined || value.trim() === "") return defaultReadyTimeout;
  const timeout = Number(value);
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > maxReadyTimeout) {
    throw new Error(`Set FOUNDRY_READY_TIMEOUT_MS to a whole number of milliseconds from 1 to ${maxReadyTimeout}.`);
  }
  return timeout;
}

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

type BridgeRequest = {
  method: WorldMethod;
  args: unknown;
  identity: { worldId: string; userId: string };
};

// Runs inside the Foundry page. Keep it self-contained: Playwright serializes the function.
async function runWorldCommand({ method, args, identity }: BridgeRequest): Promise<CommandOutcome<any>> {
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
}

class Session implements CommandTransport {
  #identity: ConfiguredIdentity;
  #endpoint: URL;
  #environmentIdentity: boolean;
  #worldReadyTimeout: number;
  #commandTimeout: number;
  #connect: () => Promise<BrowserConnection>;
  #connected?: { connection: BrowserConnection; page: BrowserSession };

  constructor(identity: ConfiguredIdentity, endpoint: URL, environmentIdentity: boolean, worldReadyTimeout: number,
    connect: () => Promise<BrowserConnection>, commandTimeout: number) {
    this.#identity = identity;
    this.#endpoint = endpoint;
    this.#environmentIdentity = environmentIdentity;
    this.#worldReadyTimeout = worldReadyTimeout;
    this.#connect = connect;
    this.#commandTimeout = commandTimeout;
  }

  async execute<T>(request: Command): Promise<T> {
    const page = await this.#page();
    await page.open();
    let deadline: NodeJS.Timeout | undefined;
    try {
      const evaluation = page.evaluate<BridgeRequest, CommandOutcome>(
        runWorldCommand,
        { method: request.method, args: request.args, identity: { worldId: this.#identity.worldId, userId: this.#identity.userId } }
      );
      const timeout = new Promise<never>((_, reject) => {
        deadline = setTimeout(() => reject(new Error("Foundry operation timed out.")), this.#commandTimeout);
      });
      const outcome = await Promise.race([evaluation, timeout]);
      try {
        return settle(outcome as CommandOutcome<T>);
      } catch (error) {
        if (error instanceof WorldError && error.code === "WORLD_UNAVAILABLE") await this.close();
        throw error;
      }
    } catch (error) {
      if (error instanceof WorldError) throw error;
      await this.close();
      throw new WorldError("SESSION_LOST", "The managed Foundry session disconnected.");
    } finally {
      if (deadline) clearTimeout(deadline);
    }
  }

  async #page() {
    const connection = await this.#connect();
    if (this.#connected?.connection === connection) return this.#connected.page;
    const previous = this.#connected;
    const page = connection.open(this.#identity, {
      endpoint: this.#endpoint,
      profileDirectory: profileDir,
      environmentIdentity: this.#environmentIdentity,
      worldReadyTimeout: this.#worldReadyTimeout
    });
    this.#connected = { connection, page };
    if (previous) await previous.page.close().catch(() => {});
    return page;
  }

  async logout() {
    if (this.#connected) await this.#connected.page.logout();
  }

  async close() {
    const connected = this.#connected;
    this.#connected = undefined;
    await connected?.page.close().catch(() => {});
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
  #adapter: BrowserAdapter;
  #connection?: Promise<BrowserConnection>;
  #worldReadyTimeout: number;
  #commandTimeout: number;

  constructor(config: Config, foundryUrl = process.env.FOUNDRY_URL ?? "http://127.0.0.1:18000",
    worldReadyTimeout = configuredReadyTimeout(),
    browser: BrowserAdapter = new PlaywrightBrowserAdapter(), commandTimeout = 30000) {
    this.#config = config;
    this.#worldReadyTimeout = worldReadyTimeout;
    this.#commandTimeout = commandTimeout;
    this.#endpoint = foundryEndpoint(foundryUrl);
    this.#adapter = browser;
  }

  auditGm(worldId: string) {
    return this.#config.identities.find(identity => identity.worldId === worldId && identity.auditGm);
  }

  worlds() { return [...new Set(this.#config.identities.map(identity => identity.worldId))]; }
  identities(worldId: string) { return this.#config.identities.filter(identity => identity.worldId === worldId).map(identity => identity.userId); }

  transport(identity: Identity): CommandTransport {
    return { execute: <T>(request: Command) => this.#execute(identity, request) };
  }

  async call<T>(identity: Identity, method: WorldMethod, args: unknown = {}): Promise<T> {
    return this.#execute(identity, command(method, args));
  }

  async #execute<T>(identity: Identity, request: Command): Promise<T> {
    const key = identityKey(identity);
    const configured = this.#config.identities.find(profile => identityKey(profile) === key);
    if (!configured) throw new WorldError("WORLD_UNAVAILABLE", "This Foundry identity has no managed session.");
    let session = this.#sessions.get(key);
    if (!session) {
      session = new Session(configured, this.#endpoint, this.#config.environmentIdentity === true,
        this.#worldReadyTimeout, () => this.#connect(), this.#commandTimeout);
      this.#sessions.set(key, session);
    }
    return session.execute<T>(request);
  }

  #connect(): Promise<BrowserConnection> {
    if (this.#connection) return this.#connection;
    const connection = Promise.resolve().then(() => this.#adapter.connect()).then(opened => {
      opened.onDisconnect(() => {
        if (this.#connection !== connection) return;
        this.#connection = undefined;
        this.#sessions.clear();
      });
      return opened;
    }, error => {
      if (this.#connection === connection) this.#connection = undefined;
      throw error instanceof WorldError ? error : new WorldError("WORLD_UNAVAILABLE", "Managed Chromium could not start.");
    });
    this.#connection = connection;
    return connection;
  }

  async close(logout = false) {
    if (logout) await Promise.allSettled([...this.#sessions.values()].map(session => session.logout()));
    const connection = this.#connection;
    this.#connection = undefined;
    this.#sessions.clear();
    if (!connection) return;
    const opened = await connection.catch(() => undefined);
    await opened?.close().catch(() => {});
  }
}
