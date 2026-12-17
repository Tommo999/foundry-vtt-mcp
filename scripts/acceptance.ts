import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { connectFoundry, report, requireWorld } from "./foundry-client.ts";

async function runAcceptance() {
  const client = await connectFoundry();
  const run = randomUUID().slice(0, 8);
  const { call, result, write, read } = client;

  async function create(family: string, data: Record<string, unknown>, options: Record<string, unknown> = {}) {
    return (await write("create_record", { family, data, ...options })).changes[0].target;
  }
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
    for (const name of ["patch_record", "search_campaign", "preview_undo", "undo_change_set"]) {
      assert.ok(tools.some(tool => tool.name === name), `${name} is available`);
    }
    const world = await result("world_status");
    requireWorld(world, client.expectedWorld);
    assert.equal(world.worldId, "mcp-disposable", "Use the disposable world for this write verification.");

    const journal = await create("journal", { name: `MCP acceptance ${run}` }, { mcpJournalFolder: true });
    const filed = await read(journal.uuid);
    assert.ok(filed.data.folder, "The acceptance journal was filed");
    assert.equal((await read(`Folder.${filed.data.folder}`)).data.type, "JournalEntry");
    const page = await create("journal_page", { name: "First page", type: "text", text: { content: "<p>Original</p>", format: 1 } }, { parentUuid: journal.uuid });
    const second = await create("journal_page", { name: "Second page", type: "text", text: { content: "<p>Keep this</p>", format: 1 } }, { parentUuid: journal.uuid });
    const pages = await result("search_records", { family: "journal_page", parentUuid: journal.uuid });
    assert.equal(pages.records.length, 2);
    const revision = (await read(page.uuid)).revision;
    const editedContent = "<p>Edited through MCP</p>";
    const journalRequest = `journal-edit-${run}`;
    const journalPatch = { uuid: page.uuid, expectedRevision: revision, patch: { "text.content": editedContent } };
    await write("patch_record", journalPatch, journalRequest);
    await write("patch_record", journalPatch, journalRequest);
    const stale = await result("patch_record", { ...journalPatch, requestId: randomUUID() });
    assert.equal(stale.steps[0].error?.code, "STALE");
    assert.equal((await read(page.uuid)).data.text.content, editedContent);
    assert.equal((await read(second.uuid)).data.text.content, "<p>Keep this</p>");

    const searchTerm = `mcpsearch${run}`;
    const searchContent = `<p>Search acceptance ${searchTerm} @UUID[${second.uuid}]{Second page}</p>`;
    const searchRequest = `journal-search-${run}`;
    await write("patch_record", {
      uuid: page.uuid,
      expectedRevision: (await read(page.uuid)).revision,
      patch: { "text.content": searchContent }
    }, searchRequest);
    const searchPage = await read(page.uuid);
    assert.equal(searchPage.data.text.content, searchContent);
    const campaign = await result("search_campaign", { query: searchTerm });
    assert.equal(campaign.worldId, world.worldId);
    assert.equal(campaign.query, searchTerm);
    const hit = campaign.results.find((record: any) => record.pageUuid === page.uuid);
    assert.ok(hit, "search_campaign returns the acceptance journal page");
    assert.equal(hit.journalUuid, journal.uuid);
    assert.equal(hit.name, searchPage.name);
    assert.equal(hit.type, "text");
    assert.ok(hit.snippet.includes(searchTerm));
    assert.ok(!hit.snippet.includes("<"));
    assert.ok(hit.relationships.some((relationship: any) =>
      relationship.kind === "uuid-link" && relationship.journalUuid === journal.uuid &&
      relationship.pageUuid === second.uuid && relationship.name === "Second page"));

    const preview = await result("preview_undo", { sourceRequestId: searchRequest });
    assert.equal(preview.worldId, world.worldId);
    assert.equal(preview.sourceRequestId, searchRequest);
    assert.equal(preview.undoable, true, JSON.stringify(preview.reasons));
    assert.equal(preview.operations.length, 1);
    assert.equal(preview.operations[0].operation, "patch");
    assert.equal(preview.operations[0].sourceAction, "update");
    assert.equal(preview.operations[0].targetUuid, page.uuid);
    assert.deepEqual(preview.operations[0].fields, ["text.content"]);
    assert.match(preview.confirmation, /^[0-9a-f]{64}$/);

    const undoRequest = `journal-undo-${run}`;
    const undoArgs = { sourceRequestId: searchRequest, confirmation: preview.confirmation, requestId: undoRequest };
    const undone = await write("undo_change_set", undoArgs, undoRequest);
    assert.equal(undone.operation, "patch");
    assert.equal(undone.changes[0].action, "update");
    assert.equal(undone.changes[0].target.uuid, page.uuid);
    assert.equal((await read(page.uuid)).data.text.content, editedContent);
    const replayed = await write("undo_change_set", undoArgs, undoRequest);
    assert.equal(replayed.operation, undone.operation);
    assert.equal(replayed.state, "confirmed");
    assert.deepEqual(replayed.changes.map((change: any) => [change.action, change.target.uuid]),
      undone.changes.map((change: any) => [change.action, change.target.uuid]));
    const undoStatus = await result("request_status", { requestId: undoRequest });
    assert.equal(undoStatus.requestId, undoRequest);
    assert.equal(undoStatus.steps[0].state, "confirmed");
    assert.equal((await read(page.uuid)).data.text.content, editedContent);
    const afterUndo = await result("search_campaign", { query: searchTerm });
    assert.equal(afterUndo.results.some((record: any) => record.pageUuid === page.uuid), false);

    const full = process.env.FOUNDRY_MCP_ACCEPTANCE_MODE !== "journal";
    if (full) {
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
    }
    return { check: "acceptance", world: world.worldId, requestId: journalRequest, journalUuid: journal.uuid, pageUuid: page.uuid,
      searchRequestId: searchRequest, undoRequestId: undoRequest,
      checks: ["journal filing", "edit recovery", "stale revision", "campaign search attribution", "undo preview, restore and replay",
        ...(full ? ["journal ordering", "PF2e actors, equipment and spells", "macros", "scenes and tokens"] : [])] };
  } finally {
    await client.close();
  }
}

try { report(await runAcceptance()); }
catch (error) { report({ check: "acceptance", stage: "live checks" }, error); }
