import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

type Args = Record<string, unknown>;
export type World = { worldId: string; systemId?: string; gm?: boolean; available?: boolean };
type ToolError = { code: string; message: string };
type Envelope = { result?: any; error?: ToolError };

export class FoundryToolError extends Error {
  code: string;
  constructor(error: ToolError) {
    super(`${error.code}: ${error.message}`);
    this.code = error.code;
  }
}

export function requireWorld(world: World, expected: string) {
  if (world.worldId !== expected) throw new Error(`Expected world ${expected}, received ${world.worldId}.`);
  if (world.available === false) throw new Error(`World ${expected} is unavailable.`);
  if (world.systemId !== "pf2e" || world.gm !== true) throw new Error("A PF2e world and GM connection are required.");
}

export function connectionConfig() {
  const token = process.env.FOUNDRY_MCP_TOKEN;
  if (!token) throw new Error("Set FOUNDRY_MCP_TOKEN using the disposable world's managed GM.");
  const endpoint = new URL(process.env.FOUNDRY_MCP_ENDPOINT ?? "https://127.0.0.1:18443/mcp");
  if (!["http:", "https:"].includes(endpoint.protocol) || endpoint.pathname !== "/mcp" || endpoint.username ||
      endpoint.password || endpoint.search || endpoint.hash) throw new Error("Use a Foundry HTTP or HTTPS /mcp URL.");
  if (endpoint.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname)) {
    throw new Error("Use HTTPS when the MCP endpoint is off-host.");
  }
  return { token, endpoint, worldId: process.env.FOUNDRY_MCP_WORLD ?? "mcp-disposable" };
}

export function report(summary: Record<string, unknown>, error?: unknown) {
  const verbose = process.argv.includes("--verbose");
  const secrets = [process.env.FOUNDRY_MCP_TOKEN, process.env.FOUNDRY_TEST_REVIEW_KEY].filter((secret): secret is string => !!secret);
  const scrub = (_key: string, value: unknown) => typeof value === "string"
    ? secrets.reduce((text, secret) => text.replaceAll(secret, "[redacted]"), value)
      .replace(/Bearer\s+[A-Za-z0-9_-]+/gi, "Bearer [redacted]") : value;
  if (error === undefined) console.log(JSON.stringify({ ok: true, ...summary }, scrub));
  else {
    const message = error instanceof Error ? (verbose ? error.stack ?? error.message : error.message) : String(error);
    console.error(JSON.stringify({ ok: false, ...summary, error: verbose ? message : message.replace(/\s+/g, " ").slice(0, 650) }, scrub));
    process.exitCode = 1;
  }
}

export async function waitFor<T>(probe: (remainingMs: number) => Promise<T | undefined>, deadline: number, label: string) {
  while (Date.now() < deadline) {
    const value = await probe(deadline - Date.now());
    if (value !== undefined && Date.now() <= deadline) return value;
    if (Date.now() < deadline) await delay(Math.min(500, Math.max(0, deadline - Date.now())));
  }
  throw new Error(`Timed out waiting for ${label}.`);
}

export function toolCalls(call: (name: string, args?: Args, timeout?: number) => Promise<Envelope>) {
  async function result(name: string, args: Args = {}, timeout?: number) {
    const response = await call(name, args, timeout);
    if (response.error) throw new FoundryToolError(response.error);
    if (response.result === undefined || response.result === null) throw new Error(`${name} returned no result.`);
    return response.result;
  }

  async function write(name: string, args: Args, requestId = randomUUID() as string) {
    try {
      let outcome;
      try {
        outcome = await result(name, { ...args, requestId });
      } catch (error) {
        if (error instanceof FoundryToolError) throw error;
        outcome = undefined;
      }
      if (!outcome || outcome.steps?.[0]?.state === "unknown") {
        outcome = await result("request_status", { requestId });
      }
      const step = outcome.steps?.[0];
      if (outcome.requestId !== requestId || step?.state !== "confirmed") {
        throw new Error(`Write state ${step?.state ?? "missing"}${step?.error?.code ? ` (${step.error.code})` : ""}.`);
      }
      return step;
    } catch (error) {
      throw new Error(`${name} request ${requestId}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }
  return { call, result, write, read: (uuid: string) => result("read_record", { uuid }) };
}

export async function connectFoundry(config = connectionConfig(), timeout = 30000) {
  const client = new Client({ name: "foundry-live-check", version: "0.1.0" });
  try {
    await client.connect(new StreamableHTTPClientTransport(config.endpoint, {
      requestInit: { headers: { Authorization: `Bearer ${config.token}` } }
    }), { timeout });
  } catch (error) {
    await client.close();
    throw error;
  }
  return {
    ...toolCalls(async (name, args = {}, timeout = 60000) => {
      const reply = await client.callTool({ name, arguments: args }, undefined, { timeout });
      if (!reply.structuredContent) {
        const message = Array.isArray(reply.content) ? reply.content.find(item => item?.type === "text") : undefined;
        throw new Error(`${name}: ${message?.text ?? "missing structured result"}`);
      }
      return reply.structuredContent as Envelope;
    }),
    listTools: () => client.listTools(),
    close: () => client.close(),
    expectedWorld: config.worldId
  };
}
