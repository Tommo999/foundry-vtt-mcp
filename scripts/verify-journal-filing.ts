import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { connectFoundry, connectionConfig, report, requireWorld, waitFor } from "./foundry-client.ts";

type Tools = Pick<Awaited<ReturnType<typeof connectFoundry>>, "call" | "read" | "result" | "write">;
type Fixture = { uuid: string; name: string };
type PublishedPort = { target: number; published: string | number; host_ip?: string };

export function requirePublishedEndpoint(endpoint: URL, ports: PublishedPort[]) {
  const port = endpoint.port || (endpoint.protocol === "https:" ? "443" : "80");
  const host = endpoint.hostname.replace(/^\[|\]$/g, "");
  const local = ["localhost", "127.0.0.1", "::1"];
  const matches = ports.some(binding => {
    const boundHost = binding.host_ip ?? "0.0.0.0";
    return binding.target === 8443 && String(binding.published) === port &&
      (host === boundHost || (host === "localhost" && local.includes(boundHost)) ||
        (["0.0.0.0", "::"].includes(boundHost) && local.includes(host)));
  });
  if (!matches) throw new Error("FOUNDRY_MCP_ENDPOINT must use a published MCP address of the local test stack.");
}

export async function removeFixture(tools: Tools, fixture: Fixture, requestId: string) {
  const target = await tools.read(fixture.uuid);
  if (target.uuid !== fixture.uuid || target.documentName !== "JournalEntry" || target.name !== fixture.name ||
      !Array.isArray(target.children) || target.children.length) throw new Error(`Fixture ${fixture.uuid} changed. Review it before deleting.`);
  const preview = await tools.result("preview_delete", { uuid: fixture.uuid });
  if (preview.target.uuid !== fixture.uuid || preview.target.name !== fixture.name ||
      preview.affected.length !== 1 || preview.affected[0].uuid !== fixture.uuid) {
    throw new Error(`Deletion preview for ${fixture.uuid} includes unexpected records.`);
  }
  await tools.write("delete_record", { uuid: fixture.uuid, confirmation: preview.confirmation }, requestId);
  if ((await tools.call("read_record", { uuid: fixture.uuid })).error?.code !== "NOT_FOUND") {
    throw new Error(`Fixture ${fixture.uuid} still resolves after deletion.`);
  }
}

function compose(args: string[], diagnostics?: string[]) {
  const result = spawnSync("docker", ["compose", "-p", "foundry-mcp-test", "--profile", "mcp", "--progress",
    process.argv.includes("--verbose") ? "plain" : "quiet", ...args], {
    cwd: fileURLToPath(new URL("../", import.meta.url)), encoding: "utf8", timeout: 300000, maxBuffer: 4 * 1024 * 1024
  });
  const output = [diagnostics && result.stdout, result.stderr].filter(Boolean).join("\n").trim();
  if (process.argv.includes("--verbose") && output) diagnostics?.push(output);
  if (result.status !== 0) throw new Error(result.error?.message ?? (output.slice(-650) || `Docker exited with status ${result.status}.`));
  return result.stdout;
}

async function main() {
  const summary: Record<string, unknown> = { check: "journal filing" };
  const checks: string[] = [];
  const requestIds: string[] = [];
  const fixtures: Fixture[] = [];
  const diagnostics: string[] = [];
  const cleanupErrors: string[] = [];
  const started = Date.now();
  let tools: Awaited<ReturnType<typeof connectFoundry>> | undefined;
  let stage = "configuration";
  let failure: unknown;
  const id = () => { const requestId = randomUUID(); requestIds.push(requestId); return requestId; };
  try {
    const config = connectionConfig();
    summary.world = config.worldId;
    const resolved = JSON.parse(compose(["config", "--format", "json"]));
    requirePublishedEndpoint(config.endpoint, resolved.services?.mcp?.ports ?? []);
    stage = "deployment";
    compose(["up", "-d", "--build", "--no-deps", "mcp"], diagnostics);
    checks.push("sidecar deployed");

    stage = "readiness";
    const deadline = Date.now() + 90000;
    await waitFor(async remaining => {
      let response;
      try {
        response = await fetch(new URL("/health", config.endpoint), { redirect: "error", signal: AbortSignal.timeout(Math.min(remaining, 4000)) });
      } catch { return undefined; }
      await response.body?.cancel();
      if (response.status >= 400 && response.status < 500) throw new Error(`MCP health returned HTTP ${response.status}.`);
      return response.ok ? true : undefined;
    }, deadline, "MCP health");
    // Use the same client for world readiness, fixture creation, and cleanup.
    tools = await connectFoundry(config, Math.max(1, deadline - Date.now()));
    const ready = tools;
    const world = await waitFor(async remaining => {
      const status = await ready.result("world_status", {}, remaining);
      if (status.worldId !== config.worldId || status.available === true) return status;
      return undefined;
    }, deadline, "the expected Foundry world");
    requireWorld(world, config.worldId);
    checks.push("world and GM verified");

    stage = "filing";
    const run = randomUUID();
    for (const managed of [true, false]) {
      const name = `Journal filing verification ${run} ${managed ? "managed" : "ordinary"}`;
      const step = await tools.write("create_record", { family: "journal", data: { name }, mcpJournalFolder: managed }, id());
      const uuid = step.changes[0]?.target?.uuid;
      if (typeof uuid !== "string") throw new Error(`No fixture UUID returned for request ${requestIds.at(-1)}.`);
      fixtures.push({ uuid, name });
    }
    const [managed, ordinary] = await Promise.all(fixtures.map(fixture => ready.read(fixture.uuid)));
    if (!managed.data.folder || ordinary.data.folder != null) throw new Error("Journal placement differs from the expected folders.");
    const folder = await tools.read(`Folder.${managed.data.folder}`);
    if (folder.name !== "Foundry MCP" || folder.data.type !== "JournalEntry") throw new Error("Managed fixture is in the wrong folder.");
    checks.push("managed and ordinary placement verified");
    stage = "cleanup";
  } catch (error) {
    failure = error;
  } finally {
    if (tools) {
      for (const fixture of fixtures) {
        try {
          await removeFixture(tools, fixture, id());
        } catch (error) {
          cleanupErrors.push(`${fixture.uuid}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      await tools.close().catch(() => cleanupErrors.push("Could not close the MCP client."));
    }
  }
  if (!failure && !cleanupErrors.length) checks.push("fixtures removed");
  report({ ...summary, stage, checks, requestIds, elapsedMs: Date.now() - started,
    ...(cleanupErrors.length ? { cleanupErrors } : {}), ...(diagnostics.length ? { diagnostics } : {}) },
    failure ?? (cleanupErrors.length ? new Error("Fixture cleanup failed.") : undefined));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
