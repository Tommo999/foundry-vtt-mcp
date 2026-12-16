import assert from "node:assert/strict";
import { test } from "node:test";
import { worldMethods } from "../module/world.mjs";

function collection(entries = []) {
  const items = [...entries];
  return {
    contents: items,
    values: () => items.values(),
    get: id => items.find(entry => entry.id === id),
    has: id => items.some(entry => entry.id === id),
    find: predicate => items.find(predicate),
    filter: predicate => items.filter(predicate),
    [Symbol.iterator]: () => items.values()
  };
}

function makeDoc({
  uuid, id, documentName, name, type = null, parent = null, source = {},
  getCollectionName = () => "items", hierarchy = {}, ...rest
}) {
  const docId = id ?? uuid.split(".").at(-1);
  const docName = name ?? docId;
  const doc = {
    id: docId, uuid, documentName, name: docName, type, parent, pack: null,
    ...rest,
    toObject() { return structuredClone({ _id: docId, name: docName, type, ...source }); },
    getFlag() { return undefined; },
    canUserModify() { return true; },
    testUserPermission() { return true; }
  };
  Object.defineProperty(doc, "constructor", {
    configurable: true,
    value: { hierarchy, getCollectionName }
  });
  return doc;
}

function install({ systemId = "pf2e", gm = true, docs = [], gameOverrides = {} } = {}) {
  const keys = ["game", "foundry", "CONFIG", "CONST"];
  const saved = Object.fromEntries(keys.map(key => [key, Object.hasOwn(globalThis, key)
    ? { present: true, value: globalThis[key] } : { present: false }]));
  const byUuid = new Map(docs.map(doc => [doc.uuid, doc]));
  const expandObject = object => {
    const result = {};
    for (const [key, value] of Object.entries(object)) {
      const parts = key.split(".");
      let target = result;
      for (const part of parts.slice(0, -1)) target = target[part] ??= {};
      target[parts.at(-1)] = value;
    }
    return result;
  };
  const mergeObject = (target, source) => {
    for (const [key, value] of Object.entries(source ?? {})) {
      if (value && typeof value === "object" && !Array.isArray(value) &&
          target[key] && typeof target[key] === "object" && !Array.isArray(target[key])) mergeObject(target[key], value);
      else target[key] = value;
    }
    return target;
  };
  const documentClass = { canUserCreate: () => true };
  globalThis.game = {
    world: { id: "test-world", title: "Test World" },
    version: "14.371",
    user: { id: "user00000000001", name: "Tester", isGM: gm, role: 4, hasPermission: () => true },
    system: { id: systemId, version: "1.0.0" },
    collections: new Map(),
    users: new Map(),
    journal: collection(),
    folders: collection(),
    actors: collection(),
    items: collection(),
    macros: collection(),
    scenes: collection(),
    packs: collection(),
    ...gameOverrides
  };
  globalThis.CONFIG = {
    Item: { documentClass },
    Actor: { documentClass }
  };
  globalThis.CONST = { USER_ROLES: { GAMEMASTER: 4 }, SORT_INTEGER_DENSITY: 100000 };
  globalThis.foundry = {
    utils: {
      fromUuid: async uuid => byUuid.get(uuid) ?? null,
      getProperty: (source, path) => path.split(".").reduce((value, key) => value == null ? undefined : value[key], source),
      expandObject,
      mergeObject,
      randomID: () => "randomid"
    }
  };
  return {
    restore() {
      for (const key of keys) {
        if (saved[key].present) globalThis[key] = saved[key].value;
        else delete globalThis[key];
      }
    }
  };
}

test("PF2e adapter owns spell families, compendium filtering, and create restrictions", async () => {
  const heal = makeDoc({
    uuid: "Item.heal00000000001", documentName: "Item", name: "Heal", type: "spell",
    source: { name: "Heal", type: "spell", system: { level: { value: 1 } } }
  });
  const blade = makeDoc({
    uuid: "Item.blade0000000001", documentName: "Item", name: "Blade", type: "weapon",
    source: { name: "Blade", type: "weapon" }
  });
  const pack = {
    id: "pf2e.spells", collection: "pf2e.spells", documentName: "Item", visible: true,
    getIndex: async () => [{ _id: "fireball", name: "Fireball", type: "spell" }, { _id: "firesword", name: "Fire Sword", type: "weapon" }]
  };
  const actor = makeDoc({
    uuid: "Actor.actor00000000001", documentName: "Actor", name: "Mira", type: "character",
    source: { name: "Mira", type: "character" }
  });
  const world = install({
    systemId: "pf2e", docs: [heal, blade, actor],
    gameOverrides: { items: collection([heal, blade]), packs: collection([pack]) }
  });
  try {
    assert.deepEqual((await worldMethods.search({ family: "spell" })).records.map(record => record.name), ["Heal"]);
    const compendium = await worldMethods.search({ family: "spell", query: "fire", compendium: true });
    assert.deepEqual(compendium.records.map(record => [record.name, record.compendium]), [["Fireball", "pf2e.spells"]]);

    const createdSpell = await worldMethods.plan({ operation: "create", input: {
      family: "spell", data: { name: "Light" }, id: "light00000000001", levelId: "level00000000001"
    } });
    assert.equal(createdSpell.steps[0].documentName, "Item");
    assert.equal(createdSpell.steps[0].data.type, "spell");

    await assert.rejects(worldMethods.plan({ operation: "create", input: {
      family: "actor", data: { name: "Cart", type: "vehicle" }, id: "cart000000000001", levelId: "level00000000001"
    } }), { code: "INVALID_ARGUMENT" });
    const createdActor = await worldMethods.plan({ operation: "create", input: {
      family: "actor", data: { name: "Guard", type: "npc" }, id: "guard00000000001", levelId: "level00000000001"
    } });
    assert.equal(createdActor.steps[0].data.type, "npc");

    await assert.rejects(worldMethods.plan({ operation: "create", input: {
      family: "item", parentUuid: actor.uuid, data: { name: "Heal", type: "spell" },
      id: "owned00000000001", levelId: "level00000000001"
    } }), { code: "INVALID_ARGUMENT" });
    await assert.rejects(worldMethods.plan({ operation: "create", input: {
      family: "item", data: { name: "Heal", system: { location: { value: "entry" } } },
      id: "located000000001", levelId: "level00000000001"
    } }), { code: "INVALID_ARGUMENT" });
  } finally { world.restore(); }
});

test("generic Foundry worlds keep generic behavior and fail closed for PF2e operations", async () => {
  const actor = makeDoc({
    uuid: "Actor.actor00000000001", documentName: "Actor", name: "Cart", type: "vehicle",
    source: { name: "Cart", type: "vehicle" }
  });
  const world = install({
    systemId: "dnd5e", docs: [actor], gameOverrides: { actors: collection([actor]) }
  });
  try {
    const createdActor = await worldMethods.plan({ operation: "create", input: {
      family: "actor", data: { name: "Wagon", type: "vehicle" }, id: "wagon00000000001", levelId: "level00000000001"
    } });
    assert.equal(createdActor.steps[0].data.type, "vehicle");

    const createdItem = await worldMethods.plan({ operation: "create", input: {
      family: "item", parentUuid: actor.uuid,
      data: { name: "Blade", type: "spell", system: { location: { value: "slot" } } },
      id: "blade00000000001", levelId: "level00000000001"
    } });
    assert.equal(createdItem.steps[0].documentName, "Item");
    assert.equal(createdItem.steps[0].data.type, "spell");
    assert.deepEqual(createdItem.steps[0].data.system.location, { value: "slot" });

    assert.deepEqual((await worldMethods.search({ family: "actor", query: "cart" })).records.map(record => record.name), ["Cart"]);
    for (const pending of [
      worldMethods.search({ family: "spell" }),
      worldMethods.plan({ operation: "create", input: {
        family: "spell", data: { name: "Heal" }, id: "heal00000000001", levelId: "level00000000001"
      } }),
      worldMethods.plan({ operation: "assign_spell", input: {} }),
      worldMethods.plan({ operation: "prepare_spell", input: {} })
    ]) await assert.rejects(pending, { code: "UNSUPPORTED_SYSTEM" });
    await assert.rejects(worldMethods.plan({ operation: "teleport", input: {} }), { code: "INVALID_ARGUMENT" });
  } finally { world.restore(); }
});

test("only the PF2e adapter applies PF2e field redaction and copy restrictions", async () => {
  const itemSource = {
    name: "Dagger", type: "weapon",
    system: { description: { value: "Public", gm: "Secret" }, identification: { status: "identified" }, location: { value: "entry" } }
  };
  const actorSource = {
    name: "Mira", type: "character",
    system: { details: { privateNotes: "Private", gmNotes: "GM", gm: "Secret", publicText: "Public" } }
  };
  for (const systemId of ["pf2e", "dnd5e"]) {
    const item = makeDoc({ uuid: "Item.item000000000001", documentName: "Item", name: "Dagger", type: "weapon", source: itemSource });
    const actor = makeDoc({ uuid: "Actor.actor00000000001", documentName: "Actor", name: "Mira", type: "character", source: actorSource });
    const world = install({ systemId, gm: false, docs: [item, actor] });
    try {
      const itemRead = await worldMethods.read({ uuid: item.uuid });
      const actorRead = await worldMethods.read({ uuid: actor.uuid });
      if (systemId === "pf2e") {
        assert.equal(itemRead.data.system.description.value, "Public");
        assert.equal(itemRead.data.system.description.gm, undefined);
        assert.equal(itemRead.data.system.identification, undefined);
        assert.equal(actorRead.data.system.details.publicText, "Public");
        assert.equal(actorRead.data.system.details.privateNotes, undefined);
        assert.equal(actorRead.data.system.details.gmNotes, undefined);
        assert.equal(actorRead.data.system.details.gm, undefined);
      } else {
        assert.equal(itemRead.data.system.description.gm, "Secret");
        assert.deepEqual(itemRead.data.system.identification, { status: "identified" });
        assert.equal(actorRead.data.system.details.privateNotes, "Private");
        assert.equal(actorRead.data.system.details.gmNotes, "GM");
        assert.deepEqual(actorRead.data.system.details.gm, "Secret");
      }
    } finally { world.restore(); }
  }
  for (const systemId of ["pf2e", "dnd5e"]) {
    const source = makeDoc({
      uuid: "Item.source0000000001", documentName: "Item", name: "Mystery", type: "weapon", isIdentified: false,
      source: { name: "Mystery", type: "weapon", system: { description: { value: "?" } } }
    });
    const world = install({ systemId, gm: true, docs: [source] });
    try {
      const plan = worldMethods.plan({ operation: "create", input: {
        family: "item", sourceUuid: source.uuid, data: {}, id: "copy000000000001", levelId: "level00000000001"
      } });
      if (systemId === "pf2e") await assert.rejects(plan, { code: "FORBIDDEN" });
      else assert.equal((await plan).steps[0].data.name, "Mystery");
    } finally { world.restore(); }
  }
});

test("token search and embedded token creation work in PF2e and generic worlds", async () => {
  for (const systemId of ["pf2e", "dnd5e"]) {
    const scene = makeDoc({
      uuid: "Scene.scene00000000001", documentName: "Scene", name: "Crypt", type: "Scene",
      source: { name: "Crypt", type: "Scene" },
      hierarchy: { Token: {} },
      getCollectionName: name => (name === "Token" ? "tokens" : null)
    });
    const token = makeDoc({
      uuid: "Scene.scene00000000001.Token.token00000000001", documentName: "Token", name: "Goblin",
      parent: scene, source: { name: "Goblin", actorId: "actor00000000001", x: 100, y: 200 }
    });
    scene.getEmbeddedCollection = name => collection(name === "Token" ? [token] : []);
    const actor = makeDoc({
      uuid: "Actor.actor00000000001", documentName: "Actor", name: "Goblin", type: "npc",
      source: { name: "Goblin", type: "npc" },
      prototypeToken: {
        actorLink: false,
        toObject: () => ({ actorLink: false, alpha: 1, texture: { src: "goblin.webp" } })
      }
    });
    const world = install({
      systemId, docs: [scene, token, actor],
      gameOverrides: { scenes: collection([scene]), actors: collection([actor]) }
    });
    try {
      const byWorld = await worldMethods.search({ family: "token", query: "gob" });
      assert.deepEqual(byWorld.records.map(record => [record.name, record.parentUuid]), [["Goblin", scene.uuid]]);
      const byParent = await worldMethods.search({ family: "token", parentUuid: scene.uuid });
      assert.deepEqual(byParent.records.map(record => record.name), ["Goblin"]);

      const created = await worldMethods.plan({ operation: "create", input: {
        family: "token", parentUuid: scene.uuid,
        data: { name: "Hobgoblin", actorId: actor.id, x: 100, y: 200 },
        id: "token00000000002", levelId: "level00000000001"
      } });
      assert.equal(created.steps[0].documentName, "Token");
      assert.equal(created.steps[0].parentUuid, scene.uuid);
      assert.equal(created.steps[0].data.name, "Hobgoblin");
      assert.equal(created.steps[0].data.actorLink, false);
      assert.deepEqual(created.steps[0].data.texture, { src: "goblin.webp" });
    } finally { world.restore(); }
  }
});

test("PF2e spell planning keeps assign and prepare behavior through the PF2e adapter", async () => {
  const actor = makeDoc({
    uuid: "Actor.actor00000000001", documentName: "Actor", name: "Mira", type: "character",
    source: { name: "Mira", type: "character" }
  });
  const slots = { slot1: { max: 2, value: 2, prepared: [] } };
  const entry = makeDoc({
    uuid: "Actor.actor00000000001.Item.entry00000000001", documentName: "Item", name: "Arcane spells",
    type: "spellcastingEntry", parent: actor,
    source: { name: "Arcane spells", type: "spellcastingEntry", system: { slots } },
    system: { slots }, spells: {}, category: "prepared", isPrepared: true, isFlexible: false,
    isInnate: false, isSpontaneous: false, isFocusPool: false
  });
  const spell = makeDoc({
    uuid: "Item.spell00000000001", documentName: "Item", name: "Heal", type: "spell",
    source: { name: "Heal", type: "spell", system: { description: { value: "Restore" } } },
    system: { description: { value: "Restore" } }, rank: 1, baseRank: 1,
    isCantrip: false, isFocusSpell: false, isRitual: false
  });
  const ownedSpell = makeDoc({
    uuid: "Actor.actor00000000001.Item.spell00000000002", documentName: "Item", name: "Heal", type: "spell",
    parent: actor,
    source: { name: "Heal", type: "spell", system: { location: { value: entry.id } } },
    system: { location: { value: entry.id } }, rank: 1, baseRank: 1,
    isCantrip: false, isFocusSpell: false, isRitual: false
  });
  const world = install({ systemId: "pf2e", docs: [actor, entry, spell, ownedSpell] });
  try {
    const entryRevision = (await worldMethods.read({ uuid: entry.uuid })).revision;
    const assignment = await worldMethods.plan({ operation: "assign_spell", input: {
      actorUuid: actor.uuid, entryUuid: entry.uuid, sourceUuid: spell.uuid,
      expectedRevision: entryRevision, id: "spellnew0000000001"
    } });
    assert.equal(assignment.steps[0].action, "create");
    assert.equal(assignment.steps[0].parentUuid, actor.uuid);
    assert.equal(assignment.steps[0].data.type, "spell");
    assert.deepEqual(assignment.steps[0].data.system.location, { value: entry.id });

    await assert.rejects(worldMethods.plan({ operation: "assign_spell", input: {
      actorUuid: actor.uuid, entryUuid: entry.uuid, sourceUuid: spell.uuid,
      expectedRevision: entryRevision, id: "spellbad0000000001", rank: 2
    } }), { code: "INVALID_ARGUMENT" });

    const preparation = await worldMethods.plan({ operation: "prepare_spell", input: {
      entryUuid: entry.uuid, spellUuid: ownedSpell.uuid, expectedRevision: entryRevision, rank: 1, slot: 1
    } });
    assert.equal(preparation.steps[0].action, "update");
    assert.deepEqual(preparation.steps[0].data["system.slots.slot1.prepared"], [
      { id: null, expended: false },
      { id: ownedSpell.id, expended: false }
    ]);
  } finally { world.restore(); }
});
