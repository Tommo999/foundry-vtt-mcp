import { createServer as http, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as https } from "node:https";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { TLSSocket } from "node:tls";
import { handleUpload, isUploadPath } from "./asset-upload.ts";
import { Assets } from "./assets.ts";
import { Engine } from "./engine.ts";
import { Foundry, loadConfig } from "./foundry.ts";
import { stateDirectory, Store } from "./storage.ts";
import { buildTools } from "./tools.ts";

const store = new Store();
const config = await loadConfig();
const world = new Foundry(config);
const engine = new Engine(store, world);
const assets = new Assets(engine, process.env.ASSET_STORE_ROOT);
const hosts = new Set((process.env.MCP_ALLOWED_HOSTS ?? "127.0.0.1:18443,localhost:18443").split(",").map(value => value.trim().toLowerCase()));
const origins = new Set((process.env.MCP_ALLOWED_ORIGINS ?? "").split(",").filter(Boolean).map(value => value.trim()));

function reply(response: ServerResponse, status: number, message: string) {
  response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  response.end(JSON.stringify({ error: message }));
}

async function handle(request: IncomingMessage, response: ServerResponse) {
  const upload = isUploadPath(request.url);
  const secureOrigin = request.socket instanceof TLSSocket ? `https://${request.headers.host}` : undefined;
  if (!request.headers.host || !hosts.has(request.headers.host.toLowerCase()) ||
      (request.headers.origin && (upload ? request.headers.origin !== secureOrigin : !origins.has(request.headers.origin)))) {
    reply(response, 403, "Disallowed HTTP host or origin.");
    return;
  }
  if (upload) { await handleUpload(assets, request, response); return; }
  if (request.url === "/health" && request.method === "GET") {
    response.writeHead(200).end("ok");
    return;
  }
  if (request.url !== "/mcp") { reply(response, 404, "Unknown endpoint."); return; }
  const bearer = request.headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]+)$/i)?.[1];
  const identity = store.authenticate(bearer);
  if (!identity) {
    response.setHeader("WWW-Authenticate", "Bearer");
    reply(response, 401, "A valid MCP credential is required.");
    return;
  }
  response.setHeader("Cache-Control", "no-store");
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  const server = buildTools(engine, identity, assets, secureOrigin);
  response.once("close", () => { void server.close(); });
  try {
    await server.connect(transport);
    await transport.handleRequest(request, response);
  } catch {
    if (!response.headersSent) reply(response, 500, "MCP transport error.");
  }
}

const localHttp = process.env.MCP_LOCAL_HTTP === "1";
const bindIp = process.env.MCP_BIND_IP ?? "127.0.0.1";
if (localHttp && !["127.0.0.1", "::1"].includes(bindIp)) throw new Error("Remote MCP requires TLS.");
const server = localHttp ? http(handle) : https({
  cert: readFileSync(join(stateDirectory, "tls.crt")), key: readFileSync(join(stateDirectory, "tls.key"))
}, handle);
server.listen(Number(process.env.MCP_PORT ?? 18443), process.env.MCP_LISTEN_ADDRESS ?? "0.0.0.0", () => {
  const address = server.address();
  if (typeof address === "object" && address) console.log(`Foundry MCP listening on port ${address.port}.`);
});
let stopManaged: (() => Promise<void>) | undefined;
if (process.env.MCP_MANAGED_ENABLED === "1") {
  try {
    const { startManaged } = await import("./managed.ts");
    stopManaged = startManaged(config, engine);
  } catch {
    console.error("Managed MCP could not start. Verify its URL, credentials, state directory, and TLS configuration.");
  }
}
let reconciling = false;
const timer = setInterval(() => {
  if (reconciling) return;
  reconciling = true;
  void Promise.allSettled([engine.reconcile(), assets.reconcile()]).then(results => {
    if (results.some(result => result.status === "rejected")) console.error("Request reconciliation is pending.");
  }).finally(() => { reconciling = false; });
}, 12000);
function shutdown() {
  clearInterval(timer);
  server.close(() => {
    void Promise.allSettled([world.close(), stopManaged?.()]).finally(() => store.close());
  });
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
