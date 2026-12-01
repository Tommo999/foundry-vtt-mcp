import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { setTimeout as delay } from "node:timers/promises";
import * as z from "zod";
import { loadConfig } from "./foundry.ts";
import { Store, type Identity } from "./storage.ts";

const verificationResult = z.object({
  result: z.object({
    available: z.boolean(), worldId: z.string(), userId: z.string(), fullGm: z.boolean().optional(),
    systemId: z.string().optional(), error: z.object({ message: z.string() }).optional()
  })
});

class AdminError extends Error {}

async function waitForService(endpoint: URL) {
  const health = new URL("/health", endpoint);
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(health, { redirect: "error", signal: AbortSignal.timeout(1000) });
      await response.body?.cancel();
      if (response.ok) return;
      if (response.status < 500) break;
    } catch { /* The listener may still be starting. */ }
    await delay(250);
  }
  throw new AdminError("Could not reach the running MCP service. Run docker compose ps and docker compose logs mcp.");
}

async function setup(store: Store, identity: Identity) {
  if (process.env.MCP_LOCAL_HTTP !== "1") throw new AdminError("Run setup on the local HTTP quick-start before enabling HTTPS.");
  const port = Number(process.env.MCP_PORT ?? 18443);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new AdminError("Choose a valid MCP port.");
  const endpoint = new URL(`http://127.0.0.1:${port}/mcp`);
  await waitForService(endpoint);
  const token = store.issue(identity);
  const client = new Client({ name: "foundry-mcp-setup", version: "1.0.0" });
  try {
    let reply;
    try {
      await client.connect(new StreamableHTTPClientTransport(endpoint, {
        requestInit: { headers: { Authorization: `Bearer ${token}` } }
      }), { timeout: 5000 });
      reply = await client.callTool({ name: "world_status", arguments: {} }, undefined, { timeout: 90000 });
    } catch {
      throw new AdminError("Could not verify the running MCP service. Run docker compose ps and docker compose logs mcp.");
    }
    const parsed = verificationResult.safeParse(reply.structuredContent);
    if (!parsed.success) throw new AdminError("The MCP service returned an unexpected status. Use the image from this release bundle.");
    const status = parsed.data.result;
    if (!status.available) throw new AdminError(status.error?.message ?? "Launch the Foundry world and try again.");
    if (status.worldId !== identity.worldId || status.userId !== identity.userId) {
      throw new AdminError("The connected world or user did not match. Copy the connection details from the intended world.");
    }
    if (status.systemId !== "pf2e") throw new AdminError("Open a Pathfinder 2e world in Foundry.");
    if (status.fullGm === undefined) throw new AdminError("Install and enable the matching Foundry MCP module ZIP from this release.");
    if (!status.fullGm) throw new AdminError("Select a dedicated account with Foundry’s Gamemaster role.");
  } catch (error) {
    store.revokeToken(token);
    throw error;
  } finally {
    await client.close().catch(() => {});
  }
  console.log(`MCP URL: ${endpoint.href}\nAuthorization: Bearer ${token}`);
}

async function configuredIdentity(worldId?: string, userId?: string) {
  try {
    const config = await loadConfig();
    const identity = config.identities.find(item => (worldId === undefined || item.worldId === worldId) &&
      (userId === undefined || item.userId === userId));
    if (identity && (worldId !== undefined || config.environmentIdentity)) return { worldId: identity.worldId, userId: identity.userId };
  } catch (error) {
    throw new AdminError(error instanceof Error ? error.message : "Check the Foundry identity configuration.");
  }
  throw new AdminError("This Foundry identity has not been configured. For setup, fill in the four Foundry environment variables.");
}

const [, , command, worldId, userId, extra] = process.argv;
try {
  const firstRun = command === "setup" && worldId === undefined;
  if (!firstRun && (!worldId || !userId || extra || !["issue", "revoke"].includes(command))) {
    throw new AdminError("Usage: node service/admin.ts setup | issue WORLD_ID USER_ID | revoke WORLD_ID USER_ID");
  }
  const identity = command === "revoke" ? { worldId: worldId!, userId: userId! } : await configuredIdentity(worldId, userId);
  const store = new Store();
  try {
    if (firstRun) await setup(store, identity);
    else if (command === "issue") process.stdout.write(store.issue(identity) + "\n");
    else console.log(`Revoked ${store.revoke(identity)} credential(s).`);
  } finally {
    store.close();
  }
} catch (error) {
  console.error(error instanceof AdminError ? error.message : "Could not complete MCP administration. Check the container and its state volume.");
  process.exitCode = 2;
}
