import assert from "node:assert/strict";
import { test } from "node:test";
import { requireWorld, toolCalls, waitFor } from "../scripts/foundry-client.ts";
import { removeFixture, requirePublishedEndpoint } from "../scripts/verify-journal-filing.ts";

test("deployment verification targets the test stack's published MCP endpoint", () => {
  const ports = [{ target: 8443, published: "18443", host_ip: "127.0.0.1" }];
  assert.doesNotThrow(() => requirePublishedEndpoint(new URL("https://localhost:18443/mcp"), ports));
  assert.throws(() => requirePublishedEndpoint(new URL("https://other.example:18443/mcp"), ports), /local test stack/);
});

test("live checks reject the wrong world and a non-GM", () => {
  const world = { worldId: "mcp-disposable", systemId: "pf2e", available: true, gm: true };
  assert.doesNotThrow(() => requireWorld(world, "mcp-disposable"));
  assert.throws(() => requireWorld({ ...world, worldId: "production" }, "mcp-disposable"), /Expected world/);
  assert.throws(() => requireWorld({ ...world, gm: false }, "mcp-disposable"), /GM connection/);
});

test("readiness rejects an expired deadline", async () => {
  await assert.rejects(waitFor(async () => undefined, Date.now() + 20, "the expected world"), /Timed out.*expected world/);
});

test("an uncertain write looks up its original request without resending it", async () => {
  const trace: string[] = [];
  const requestId = "known-request";
  let state = "confirmed";
  const tools = toolCalls(async (name, args) => {
    trace.push(name);
    assert.equal(args?.requestId, requestId);
    if (name === "create_record") throw new Error("Connection lost");
    return { result: { requestId, steps: [{ state }] } };
  });
  assert.equal((await tools.write("create_record", {}, requestId)).state, "confirmed");
  assert.deepEqual(trace, ["create_record", "request_status"]);
  state = "unknown";
  await assert.rejects(tools.write("create_record", {}, requestId), /known-request.*unknown/);
  assert.deepEqual(trace.slice(2), ["create_record", "request_status"]);
});

test("fixture cleanup deletes only the exact journal with a matching preview", async () => {
  const fixture = { uuid: "JournalEntry.created", name: "Verification journal" };
  let targetName = "Existing user journal";
  let deleteCalls = 0;
  let affected = [fixture, { uuid: "JournalEntry.other" }];
  const tools = toolCalls(async (name, args) => {
    assert.equal(args?.uuid, fixture.uuid);
    if (name === "read_record") return deleteCalls
      ? { error: { code: "NOT_FOUND", message: "Gone" } }
      : { result: { ...fixture, name: targetName, documentName: "JournalEntry", children: [] } };
    if (name === "preview_delete") return { result: { target: fixture, affected, confirmation: "proof" } };
    assert.equal(name, "delete_record");
    assert.equal(args?.confirmation, "proof");
    deleteCalls++;
    return { result: { requestId: args?.requestId, steps: [{ state: "confirmed" }] } };
  });
  await assert.rejects(removeFixture(tools, fixture, "delete-ours"), /changed/);
  targetName = fixture.name;
  await assert.rejects(removeFixture(tools, fixture, "delete-ours"), /unexpected records/);
  assert.equal(deleteCalls, 0);
  affected = [fixture];
  await removeFixture(tools, fixture, "delete-ours");
  assert.equal(deleteCalls, 1);
});
