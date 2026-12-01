import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const token = process.env.FOUNDRY_MCP_TOKEN;
if (!token) throw new Error("Set FOUNDRY_MCP_TOKEN using the disposable world's managed GM.");
const endpoint = new URL(process.env.FOUNDRY_MCP_ENDPOINT ?? "https://127.0.0.1:18443/mcp");
const client = new Client({ name: "foundry-test-acceptance", version: "0.1.0" });
const run = randomUUID().slice(0, 8);
await client.connect(new StreamableHTTPClientTransport(endpoint, { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));

async function call(name: string, args: Record<string, unknown> = {}) {
  const response = await client.callTool({ name, arguments: args });
  if (!response.structuredContent) throw new Error(`${name}: ${JSON.stringify(response.content)}`);
  return response.structuredContent as any;
}

async function result(name: string, args: Record<string, unknown> = {}) {
  const response = await call(name, args);
  if (!response?.result || response.error) throw new Error(`${name}: ${JSON.stringify(response?.error ?? response)}`);
  return response.result;
}

async function write(name: string, args: Record<string, unknown>, requestId = randomUUID()) {
  const response = await result(name, { ...args, requestId });
  assert.equal(response.steps[0]?.state, "confirmed", JSON.stringify(response.steps));
  return response.steps[0];
}

async function create(family: string, data: Record<string, unknown>, options: Record<string, unknown> = {}) {
  return (await write("create_record", { family, data, ...options })).changes[0].target;
}
async function read(uuid: string) { return result("read_record", { uuid }); }
async function patch(uuid: string, data: Record<string, unknown>) {
  return write("patch_record", { uuid, expectedRevision: (await read(uuid)).revision, patch: data });
}
async function remove(uuid: string) {
  const preview = await result("preview_delete", { uuid });
  await write("delete_record", { uuid, confirmation: preview.confirmation });
  assert.equal((await call("read_record", { uuid })).error?.code, "NOT_FOUND");
  return preview;
}

try {
  const { tools } = await client.listTools();
  assert.ok(tools.some(tool => tool.name === "patch_record"));
  const world = await result("world_status");
  assert.equal(world.available, true, JSON.stringify(world));
  assert.equal(world.systemId, "pf2e");
  assert.equal(world.worldId, process.env.FOUNDRY_MCP_WORLD ?? "mcp-disposable");
  console.log(`Connected to ${world.worldName}, Foundry ${world.coreVersion}, PF2e ${world.systemVersion}.`);

  const journal = await create("journal", { name: `MCP acceptance ${run}` }, { mcpJournalFolder: true });
  const filed = await read(journal.uuid);
  assert.ok(filed.data.folder, "The acceptance journal was filed");
  assert.equal((await read(`Folder.${filed.data.folder}`)).data.type, "JournalEntry");
  const page = await create("journal_page", { name: "First page", type: "text", text: { content: "<p>Original</p>", format: 1 } }, { parentUuid: journal.uuid });
  const second = await create("journal_page", { name: "Second page", type: "text", text: { content: "<p>Keep this</p>", format: 1 } }, { parentUuid: journal.uuid });
  const pages = await result("search_records", { family: "journal_page", parentUuid: journal.uuid });
  assert.equal(pages.records.length, 2);
  const revision = (await read(page.uuid)).revision;
  const journalRequest = `journal-edit-${run}`;
  const journalPatch = { uuid: page.uuid, expectedRevision: revision, patch: { "text.content": "<p>Edited through MCP</p>" } };
  await write("patch_record", journalPatch, journalRequest);
  await write("patch_record", journalPatch, journalRequest);
  const stale = await result("patch_record", { ...journalPatch, requestId: randomUUID() });
  assert.equal(stale.steps[0].error?.code, "STALE");
  assert.equal((await read(page.uuid)).data.text.content, "<p>Edited through MCP</p>");
  assert.equal((await read(second.uuid)).data.text.content, "<p>Keep this</p>");
  console.log(JSON.stringify({ check: "journal", requestId: journalRequest, journalUuid: journal.uuid, pageUuid: page.uuid, result: "saved; retry and stale guard passed" }));

  if (process.env.FOUNDRY_MCP_ACCEPTANCE_MODE !== "journal") {
    await write("reorder_journal_pages", { uuid: journal.uuid, expectedRevision: (await read(journal.uuid)).revision, pages: [second.uuid, page.uuid] });
    assert.ok((await read(second.uuid)).data.sort < (await read(page.uuid)).data.sort);
    await remove(second.uuid);

    const firstActor = await create("actor", { name: `MCP Guard ${run}`, type: "npc" });
    const secondActor = await create("actor", { name: firstActor.name, type: "npc" });
    const found = await result("search_records", { family: "actor", query: firstActor.name });
    assert.equal(found.records.length, 2);
    await patch(firstActor.uuid, { name: `${firstActor.name} changed` });
    assert.equal((await read(secondActor.uuid)).name, secondActor.name);
    const held = await create("item", { name: "Test equipment", type: "equipment" }, { parentUuid: firstActor.uuid });
    assert.equal((await read(held.uuid)).parentUuid, firstActor.uuid);
    await patch(held.uuid, { name: "Revised equipment" });
    await remove(held.uuid);
    const dagger = (await result("search_records", { family: "item", query: "Dagger", compendium: true, limit: 100 })).records.find(
      (record: any) => record.compendium && record.name === "Dagger"
    );
    assert.ok(dagger, "the PF2e compendium contains Dagger");
    const copy = await create("item", {}, { parentUuid: firstActor.uuid, sourceUuid: dagger.uuid });
    assert.equal(copy.name, dagger.name);
    assert.equal((await read(dagger.uuid)).name, dagger.name);

    const casting = await create("item", { name: "Arcane spells", type: "spellcastingEntry", system: {
      prepared: { value: "prepared" }, tradition: { value: "arcane" }, slots: { slot1: { max: 1, value: 1 } }
    } }, { parentUuid: firstActor.uuid });
    const spell = await create("spell", { name: `MCP spell ${run}`, system: { level: { value: 1 } } });
    await patch(spell.uuid, { name: `Revised MCP spell ${run}` });
    const assignment = await write("assign_spell", { actorUuid: firstActor.uuid, entryUuid: casting.uuid, sourceUuid: spell.uuid,
      expectedRevision: (await read(casting.uuid)).revision });
    const ownedSpell = assignment.changes[0].target;
    assert.equal((await read(ownedSpell.uuid)).data.system.location.value, casting.id);
    assert.ok(!(await read(casting.uuid)).data.system.slots.slot1.prepared?.some((slot: any) => slot?.id === ownedSpell.id));
    await write("prepare_spell", { entryUuid: casting.uuid, spellUuid: ownedSpell.uuid, expectedRevision: (await read(casting.uuid)).revision, rank: 1, slot: 0 });
    assert.equal((await read(casting.uuid)).data.system.slots.slot1.prepared[0].id, ownedSpell.id);
    await remove(ownedSpell.uuid);
    await remove(spell.uuid);

    const executionMarker = `Unexpected macro execution ${run}`;
    const command = `await foundry.documents.JournalEntry.create({name: ${JSON.stringify(executionMarker)}});`;
    const macro = await create("macro", { name: `MCP macro ${run}`, type: "script", command: "// Initial version" });
    await patch(macro.uuid, { command });
    assert.equal((await read(macro.uuid)).data.command, command);
    assert.equal((await result("search_records", { family: "journal", query: executionMarker })).records.length, 0);
    await remove(macro.uuid);

    const artwork = process.env.FOUNDRY_MCP_TEST_ARTWORK;
    const originalScene = (await result("search_records", { family: "scene", query: "Original active scene" })).records[0];
    assert.equal((await read(originalScene.uuid)).active, true);
    const scene = await create("scene", { name: `MCP encounter ${run}`, width: 800, height: 600, grid: { size: 100 } },
      artwork ? { artwork } : {});
    assert.equal((await read(scene.uuid)).active, false);
    const level = (await read(scene.uuid)).children.find((record: any) => record.documentName === "Level");
    if (artwork) assert.equal((await read(level.uuid)).data.background.src, artwork);
    const tokenOne = await create("token", { actorId: firstActor.id, actorLink: false, x: 100, y: 100 }, { parentUuid: scene.uuid });
    const tokenTwo = await create("token", { actorId: firstActor.id, actorLink: false, x: 200, y: 200 }, { parentUuid: scene.uuid });
    assert.equal((await read(tokenOne.uuid)).sourceActorUuid, firstActor.uuid);
    assert.equal((await read(tokenTwo.uuid)).data.level, level.id);
    const synthetic = await result("read_record", { uuid: tokenOne.uuid, tokenActor: true });
    await write("patch_record", { uuid: tokenOne.uuid, tokenActor: true, expectedRevision: synthetic.revision, patch: { name: "Token-specific guard" } });
    assert.equal((await result("read_record", { uuid: tokenOne.uuid, tokenActor: true })).name, "Token-specific guard");
    assert.notEqual((await result("read_record", { uuid: tokenTwo.uuid, tokenActor: true })).name, "Token-specific guard");
    assert.notEqual((await read(firstActor.uuid)).name, "Token-specific guard");
    const wall = await create("placeable", { c: [100, 100, 200, 100] }, { placeableType: "Wall", parentUuid: scene.uuid });
    await patch(tokenOne.uuid, { x: 121, hidden: true });
    assert.equal((await result("search_records", { family: "token", parentUuid: scene.uuid })).records.length, 2);
    const deletion = await remove(scene.uuid);
    const impacted = deletion.affected.map((item: any) => item.uuid);
    for (const uuid of [scene.uuid, tokenOne.uuid, tokenTwo.uuid, wall.uuid, level.uuid]) assert.ok(impacted.includes(uuid));
    assert.equal((await read(originalScene.uuid)).active, true);
    assert.equal((await read(firstActor.uuid)).uuid, firstActor.uuid);
    await remove(firstActor.uuid);
    await remove(secondActor.uuid);
    console.log("Content checks passed for journal ordering; duplicate actors; gear and compendium copies; spells; macros; scenes and tokens.");
  }
} finally {
  await client.close();
}
