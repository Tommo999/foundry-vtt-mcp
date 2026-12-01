import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Store } from "../service/storage.ts";

async function reservePort() {
  const socket = createServer();
  socket.listen(0, "127.0.0.1");
  await once(socket, "listening");
  const address = socket.address();
  assert.ok(address && typeof address === "object");
  await new Promise<void>((resolve, reject) => socket.close(error => error ? reject(error) : resolve()));
  return address.port;
}

async function statusCode(url: URL, headers: Record<string, string>) {
  return new Promise((resolve, reject) => {
    const call = request(url, { headers }, response => {
      response.resume();
      resolve(response.statusCode);
    });
    call.on("error", reject);
    call.end();
  });
}

test("an authenticated external MCP client discovers tools and sees an unavailable world", { timeout: 15000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "foundry-mcp-http-"));
  const store = new Store(directory);
  const identity = { worldId: "disposable", userId: "FoundryGMUser001" };
  const token = store.issue(identity);
  store.close();
  const port = await reservePort();
  const service = spawn(process.execPath, ["service/server.ts"], {
    env: { ...process.env, STATE_DIRECTORY: directory, MCP_LOCAL_HTTP: "1", MCP_BIND_IP: "127.0.0.1",
      MCP_LISTEN_ADDRESS: "127.0.0.1", MCP_PORT: String(port), MCP_ALLOWED_HOSTS: `127.0.0.1:${port}`, MCP_ALLOWED_ORIGINS: "" },
    stdio: ["ignore", "pipe", "pipe"]
  });
  try {
    await new Promise<void>((resolve, reject) => {
      let output = "";
      service.stdout.setEncoding("utf8").on("data", chunk => {
        output += chunk;
        if (output.includes(`listening on port ${port}.`)) resolve();
      });
      service.stderr.on("data", chunk => { output += chunk; });
      service.once("error", reject);
      service.once("exit", () => reject(new Error(output)));
    });
    const url = new URL(`http://127.0.0.1:${port}/mcp`);
    assert.equal(await statusCode(url, { Host: "other.test" }), 403);
    assert.equal(await statusCode(url, {}), 401);
    assert.equal(await statusCode(url, { Origin: "http://other.test" }), 403);
    const client = new Client({ name: "integration-test", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { Authorization: `Bearer ${token}` } }
    }));
    try {
      const { tools } = await client.listTools();
      assert.ok(tools.some(item => item.name === "patch_record" && item.outputSchema));
      assert.ok(tools.some(item => item.name === "preview_delete"));
      assert.ok(tools.some(item => item.name === "view_asset" && item.annotations?.readOnlyHint));
      const result = await client.callTool({ name: "world_status", arguments: {} });
      assert.deepEqual(result.structuredContent, { result: {
        available: false, ...identity, error: { code: "WORLD_UNAVAILABLE", message: "This Foundry identity has no managed session." }
      } });
    } finally {
      await client.close();
    }
  } finally {
    if (service.exitCode === null) {
      const exited = once(service, "exit");
      service.kill();
      await exited;
    }
    await rm(directory, { recursive: true, force: true });
  }
});
