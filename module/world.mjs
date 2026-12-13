import { assetAuthority, assetReferences, browseAssets, searchAssets, viewAsset } from "./assets.mjs";

const MODULE = "foundry-mcp";
const JOURNAL_FOLDER_ID = "FoundryMCPJrnl01";
const NONE = 0;
const OWNER = 3;
const PLACEABLES = ["AmbientLight", "AmbientSound", "Drawing", "Level", "Note", "Region", "Tile", "Wall"];
const TYPES = {
  journal: "JournalEntry", journal_page: "JournalEntryPage", folder: "Folder", actor: "Actor",
  item: "Item", spell: "Item", macro: "Macro", scene: "Scene", token: "Token"
};
const WORLD_COLLECTIONS = {
  journal: "journal", folder: "folders", actor: "actors", item: "items", spell: "items",
  macro: "macros", scene: "scenes"
};
const FIELDS = {
  JournalEntry: ["name", "folder", "sort"],
  JournalEntryPage: ["name", "sort", "title", "text", "src", "image", "video", "type"],
  Folder: ["name", "folder", "sorting", "color", "sort", "type"],
  Actor: ["name", "img", "type", "folder", "sort", "system"],
  Item: ["name", "img", "type", "folder", "sort", "system"],
  Macro: ["name", "img", "type", "scope", "command", "folder", "sort"],
  Scene: ["name", "folder", "sort", "width", "height", "grid", "padding", "backgroundColor", "navigation", "navName", "navOrder", "environment", "initial", "initialLevel", "tokenVision"],
  Token: ["name", "actorId", "actorLink", "x", "y", "width", "height", "elevation", "rotation", "texture", "hidden", "alpha", "disposition", "displayName", "displayBars", "bar1", "bar2", "sight", "light", "level"],
};

export function status() {
  return {
    worldId: game.world.id, worldName: game.world.title, userId: game.user.id, userName: game.user.name,
    gm: game.user.isGM, fullGm: game.user.role === CONST.USER_ROLES.GAMEMASTER,
    coreVersion: game.version, systemId: game.system.id, systemVersion: game.system.version
  };
}

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

function ordered(value) {
  if (Array.isArray(value)) return value.map(ordered);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, ordered(value[key])]));
  }
  return value;
}

function revision(doc) {
  const serialized = JSON.stringify(ordered(doc.toObject()));
  let hash = 0xcbf29ce484222325n;
  for (let index = 0; index < serialized.length; index++) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(serialized.charCodeAt(index))) * 0x100000001b3n);
  }
  return hash.toString(16).padStart(16, "0");
}

function meta(doc) {
  return {
    worldId: game.world.id, uuid: doc.uuid, id: doc.id, name: doc.name ?? doc.documentName,
    parentUuid: doc.parent?.uuid ?? null, documentName: doc.documentName, type: doc.type ?? null, revision: revision(doc)
  };
}

function reserved(doc) {
  return Boolean(doc?.getFlag?.(MODULE, "internal") || (doc?.parent && reserved(doc.parent)));
}

function visible(doc) {
  if (!doc?.documentName || reserved(doc)) return false;
  if (doc.pack && !game.packs.get(doc.pack)?.visible) return false;
  if (doc.parent && !visible(doc.parent)) return false;
  if (game.user.isGM || doc.pack) return true;
  if (doc.documentName === "Folder") return Boolean(doc.displayed ?? doc.visible);
  if (doc.documentName === "Token") return !doc.hidden && !doc.isSecret && (doc.isOwner || doc.object?.isVisible === true);
  if (doc.hidden === true || doc.visible === false) return false;
  if (PLACEABLES.includes(doc.documentName)) return doc.parent?.isOwner === true;
  return doc.testUserPermission?.(game.user, "LIMITED") === true;
}

async function target(uuid, missingOkay = false) {
  let document;
  try { document = await foundry.utils.fromUuid(uuid); } catch { document = null; }
  if (visible(document)) return document;
  if (missingOkay) return null;
  fail("NOT_FOUND", "The record is unavailable to this Foundry user.");
}

function familyOf(doc, family) {
  if (family === "placeable") return PLACEABLES.includes(doc.documentName);
  if (doc.documentName !== TYPES[family]) return false;
  return family !== "spell" || doc.type === "spell";
}

function authorized(doc, action) {
  if (doc.pack || !doc.canUserModify?.(game.user, action)) {
    fail("FORBIDDEN", "This Foundry user cannot modify that record.");
  }
}

function sourceOf(doc) {
  const source = doc.toObject();
  const allowed = fields(doc.documentName);
  return Object.fromEntries(Object.entries(source).filter(([key]) => allowed.has(key)));
}

function readableData(doc) {
  if (!game.user.isGM && !doc.pack && !PLACEABLES.includes(doc.documentName) &&
      !["Folder", "Token"].includes(doc.documentName) && !doc.testUserPermission?.(game.user, "OBSERVER")) return {};
  const data = sourceOf(doc);
  if (game.user.isGM) return data;
  if (doc.documentName === "Item") {
    if (doc.isIdentified === false) return { type: doc.type };
    if (data.system?.description) delete data.system.description.gm;
    if (data.system) delete data.system.identification;
  }
  if (doc.documentName === "Actor" && data.system?.details) {
    delete data.system.details.privateNotes;
    delete data.system.details.gmNotes;
    delete data.system.details.gm;
  }
  if (doc.documentName === "Macro" && !doc.isOwner) delete data.command;
  if (doc.documentName === "JournalEntryPage" && !doc.isOwner && data.text) {
    const content = document.createElement("template");
    content.innerHTML = data.text.content ?? "";
    for (const secret of content.content.querySelectorAll(".secret:not(.revealed)")) secret.remove();
    data.text.content = content.innerHTML;
    delete data.text.markdown;
  }
  if (doc.documentName === "Token" && !visible(doc.baseActor)) delete data.actorId;
  return data;
}

function fields(documentName) {
  return new Set(FIELDS[documentName] ?? Object.keys(CONFIG[documentName]?.documentClass?.schema?.fields ?? {})
    .filter(key => !["_id", "_stats", "flags", "ownership", "behaviors", "level"].includes(key)));
}

function children(doc) {
  if (doc.documentName === "Folder") {
    return [...game.folders.filter(folder => folder.folder?.id === doc.id), ...(doc.contents ?? [])];
  }
  const out = [];
  for (const embeddedName of Object.keys(doc.constructor.hierarchy ?? {})) {
    const collection = doc.getEmbeddedCollection?.(embeddedName);
    if (collection?.values) out.push(...collection.values());
  }
  return [...new Map(out.map(child => [child.uuid, child])).values()];
}

function tree(doc) { return [doc, ...children(doc).flatMap(tree)]; }

async function search({ family, parentUuid, query = "", offset = 0, limit = 25, compendium = false }) {
  let docs = [];
  const needle = query.trim().toLocaleLowerCase();
  if (parentUuid) {
    const parent = await target(parentUuid);
    if (family === "placeable") {
      for (const name of PLACEABLES) {
        if (parent.constructor.getCollectionName(name)) docs.push(...parent.getEmbeddedCollection(name).values());
      }
    } else if (TYPES[family] && parent.constructor.getCollectionName(TYPES[family])) {
      docs = Array.from(parent.getEmbeddedCollection(TYPES[family]).values());
    }
  } else if (WORLD_COLLECTIONS[family]) {
    docs = Array.from(game[WORLD_COLLECTIONS[family]].values());
  } else if (family === "journal_page") {
    docs = game.journal.filter(visible).flatMap(children);
  } else if (family === "token" || family === "placeable") {
    docs = game.scenes.filter(visible).flatMap(children);
  }
  const candidates = docs.filter(doc => familyOf(doc, family) && visible(doc) && (doc.name ?? "").toLocaleLowerCase().includes(needle));
  if (compendium && !parentUuid && ["item", "spell", "actor", "journal", "macro", "scene"].includes(family)) {
    for (const pack of game.packs.filter(pack => pack.visible && pack.documentName === TYPES[family])) {
      const index = await pack.getIndex({ fields: ["name", "type"] });
      for (const row of index) {
        if ((family !== "spell" || row.type === "spell") && row.name?.toLocaleLowerCase().includes(needle)) {
          candidates.push({ indexEntry: true, uuid: row.uuid ?? `Compendium.${pack.collection}.${pack.documentName}.${row._id}`, id: row._id, name: row.name, documentName: pack.documentName, type: row.type, pack: pack.collection });
        }
      }
    }
  }
  candidates.sort((a, b) => (a.name ?? "").localeCompare(b.name ?? "") || a.uuid.localeCompare(b.uuid));
  return {
    worldId: game.world.id,
    records: candidates.slice(offset, offset + limit).map(doc => doc.indexEntry ? {
      worldId: game.world.id, uuid: doc.uuid, id: doc.id, name: doc.name, documentName: doc.documentName,
      type: doc.type ?? null, parentUuid: null, compendium: doc.pack
    } : meta(doc)),
    nextOffset: candidates.length > offset + limit ? offset + limit : null
  };
}

async function read({ uuid, tokenActor = false }) {
  const doc = await select(uuid, tokenActor);
  return { ...meta(doc), data: readableData(doc), children: children(doc).filter(visible).map(meta),
    ...(doc.documentName === "Scene" ? { active: doc.active } : {}),
    ...(doc.documentName === "Token" ? { sourceActorUuid: visible(doc.baseActor) ? doc.baseActor.uuid : null, linked: doc.isLinked } : {}) };
}

async function select(uuid, tokenActor) {
  const doc = await target(uuid);
  if (!tokenActor) return doc;
  if (doc.documentName !== "Token" || doc.isLinked || !doc.actor) {
    fail("INVALID_ARGUMENT", "An unlinked token is required for a token-specific actor edit. Select the base actor directly for linked tokens.");
  }
  if (!game.user.isGM && !doc.actor.testUserPermission(game.user, "OWNER")) fail("FORBIDDEN", "This token actor is unavailable.");
  return doc.actor;
}

function flatten(data, prefix = "", entries = {}) {
  for (const [key, value] of Object.entries(data)) {
    const segments = key.split(".");
    if (segments.some(segment => !/^[a-zA-Z0-9_-]+$/.test(segment) || ["__proto__", "prototype", "constructor"].includes(segment) || segment.startsWith("-="))) {
      fail("INVALID_ARGUMENT", "A field name is invalid.");
    }
    const path = prefix ? `${prefix}.${key}` : key;
    if (value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length) {
      flatten(value, path, entries);
    } else {
      if (Object.hasOwn(entries, path)) fail("INVALID_ARGUMENT", "A field is given more than once.");
      if (Array.isArray(value)) for (const part of value) {
        if (part && typeof part === "object") flatten(part);
      }
      entries[path] = value;
    }
  }
  return entries;
}

function validateFields(documentName, data, action) {
  const values = flatten(data);
  const allowed = fields(documentName);
  for (const path of Object.keys(values)) {
    const root = path.split(".")[0];
    if (!allowed.has(root) || (action === "update" && root === "type") ||
      (action === "update" && documentName === "Token" && ["actorId", "actorLink"].includes(root)) ||
      (documentName === "Item" && /^system\.location(\.|$)/.test(path))) {
      fail("INVALID_ARGUMENT", `Field ${path} is unavailable for this operation.`);
    }
  }
  if (documentName === "Folder" && values.type && !["Actor", "Item", "JournalEntry", "Macro", "Scene"].includes(values.type)) {
    fail("INVALID_ARGUMENT", "This folder type is unavailable.");
  }
  return values;
}

function prepareChanges(doc, patch) {
  const source = doc?.toObject() ?? {};
  return Object.entries(patch).filter(([path, value]) => JSON.stringify(ordered(foundry.utils.getProperty(source, path))) !== JSON.stringify(ordered(value)))
    .map(([field, after]) => ({ field, before: foundry.utils.getProperty(source, field) ?? null, after }));
}

async function mapArt(path) {
  if (typeof path !== "string" || !/^[^:/\\]+(?:\/[^:/\\]+)*\.(webp|png|jpg|jpeg|avif|webm)$/i.test(path) ||
      path.split("/").some(segment => segment === "." || segment === "..") || !game.user.hasPermission("FILES_BROWSE")) {
    fail("INVALID_ARGUMENT", "Select an existing Foundry data image or video by its relative path.");
  }
  const folder = path.split("/").slice(0, -1).join("/");
  const listing = await foundry.applications.apps.FilePicker.browse("data", folder);
  if (!listing.files.some(file => file === path || decodeURI(file) === path)) fail("NOT_FOUND", "That map artwork is unavailable.");
  return path;
}

function matchesRevision(doc, expected) {
  if (revision(doc) !== expected) fail("STALE", "This record changed. Read it again before writing.");
}

function work(action, documentName, documentOrId, parent, data, changes, affected = []) {
  const doc = typeof documentOrId === "string" ? null : documentOrId;
  const id = doc?.id ?? documentOrId;
  const uuid = doc?.uuid ?? `${parent ? `${parent.uuid}.` : ""}${documentName}.${id}`;
  return {
    action, documentName, id, uuid, parentUuid: parent?.uuid ?? null, data, changes, affected,
    target: doc ? meta(doc) : { worldId: game.world.id, parentUuid: parent?.uuid ?? null, id, uuid, documentName, name: data.name ?? documentName }
  };
}

function addChecks(...documents) {
  return [...new Map(documents.filter(Boolean).map(doc => [doc.uuid, { uuid: doc.uuid, revision: revision(doc) }])).values()];
}

async function edit({ uuid, tokenActor, expectedRevision, patch, artwork }) {
  const doc = await select(uuid, tokenActor);
  authorized(doc, "update");
  matchesRevision(doc, expectedRevision);
  const data = validateFields(doc.documentName, patch, "update");
  if (doc.documentName === "Level" && Object.hasOwn(data, "background.src") && data["background.src"] !== null) {
    data["background.src"] = await mapArt(data["background.src"]);
  }
  if (data.folder) {
    const folder = await target(`Folder.${data.folder}`);
    const documentType = doc.documentName === "Folder" ? doc.type : doc.documentName;
    if (folder.type !== documentType) fail("INVALID_ARGUMENT", "The destination folder has a different document type.");
  }
  if (artwork !== undefined) {
    const level = doc.initialLevel;
    if (doc.documentName !== "Scene" || !level) fail("INVALID_ARGUMENT", "This scene has no initial level.");
    const levelPatch = { "background.src": await mapArt(artwork) };
    return { checks: addChecks(doc, level), steps: [
      ...(Object.keys(data).length ? [work("update", doc.documentName, doc, doc.parent, data, prepareChanges(doc, data))] : []),
      work("update", "Level", level, doc, levelPatch, prepareChanges(level, levelPatch))
    ] };
  }
  return { checks: addChecks(doc), steps: [work("update", doc.documentName, doc, doc.parent, data, prepareChanges(doc, data))] };
}

async function create({ family, placeableType, parentUuid, data, sourceUuid, artwork, mcpJournalFolder, id, levelId }) {
  const documentName = family === "placeable" ? placeableType : TYPES[family];
  if (!documentName || (family === "placeable" && !PLACEABLES.includes(documentName))) fail("INVALID_ARGUMENT", "Select a supported document type.");
  const parent = parentUuid ? await target(parentUuid) : null;
  const embedded = ["Token", "JournalEntryPage", ...PLACEABLES].includes(documentName);
  if ((embedded && !parent) || (parent && !parent.constructor.getCollectionName(documentName))) {
    fail("INVALID_ARGUMENT", "Select a compatible parent document.");
  }
  const Class = CONFIG[documentName]?.documentClass;
  if (parent) authorized(parent, "update");
  if (!parent && !Class?.canUserCreate(game.user)) fail("FORBIDDEN", "This Foundry user cannot create that document type.");
  const source = sourceUuid ? await target(sourceUuid) : null;
  if (source && !familyOf(source, family)) fail("INVALID_ARGUMENT", "The source has a different record type.");
  if (source && !["Actor", "Item", "Macro", "JournalEntry"].includes(documentName)) fail("INVALID_ARGUMENT", "This record type cannot be copied by this tool.");
  if (source && (source.isIdentified === false || !Object.keys(readableData(source)).length)) fail("FORBIDDEN", "This user cannot copy the source data.");
  const overrides = validateFields(documentName, data, "create");
  if (documentName === "Level" && Object.hasOwn(overrides, "background.src") && overrides["background.src"] !== null) {
    overrides["background.src"] = await mapArt(overrides["background.src"]);
  }
  const payload = source ? foundry.utils.mergeObject(readableData(source), foundry.utils.expandObject(overrides)) : foundry.utils.expandObject(overrides);
  if (source?.pack) {
    delete payload.folder;
    foundry.utils.mergeObject(payload, { _stats: { compendiumSource: source.uuid } });
  }
  if (parent?.documentName === "Actor") delete payload.folder;
  if (mcpJournalFolder) {
    if (documentName !== "JournalEntry" || Object.hasOwn(overrides, "folder")) {
      fail("INVALID_ARGUMENT", "Choose the Foundry MCP folder only when creating a journal without a separate folder.");
    }
    if (!game.user.isGM) fail("FORBIDDEN", "Only a GM can file journals in the Foundry MCP folder.");
    const folder = managedJournalFolder();
    if (!folder) fail("AUDIT_UNAVAILABLE", "The Foundry MCP journal folder is unavailable.");
    payload.folder = folder.id;
  }
  if (documentName === "Actor" && source) payload.items = source.items.filter(visible).map(item => ({ ...readableData(item), _id: item.id }));
  if (documentName === "JournalEntry" && source) payload.pages = source.pages.filter(visible).map(page => readableData(page));
  if (family === "spell") payload.type = "spell";
  if (payload.type === "spell" && parent) fail("INVALID_ARGUMENT", "Use assign_spell to give an actor a spell.");
  if (documentName === "Actor" && !["character", "npc"].includes(payload.type)) fail("INVALID_ARGUMENT", "Select character or npc.");
  if (payload.folder) {
    const folder = await target(`Folder.${payload.folder}`);
    if (folder.type !== (documentName === "Folder" ? payload.type : documentName)) fail("INVALID_ARGUMENT", "The folder has a different document type.");
  }
  if (documentName === "Token") {
    const actor = await target(`Actor.${payload.actorId}`);
    const prototype = actor.prototypeToken.toObject();
    delete prototype._id;
    Object.assign(payload, foundry.utils.mergeObject(prototype, payload));
    payload.actorLink ??= Boolean(actor.prototypeToken.actorLink);
    payload.level ??= parent.initialLevel?.id;
  }
  if (artwork !== undefined) {
    if (documentName !== "Scene") fail("INVALID_ARGUMENT", "Artwork is a scene field.");
    payload.levels = [{ _id: levelId, name: "Ground", background: { src: await mapArt(artwork) } }];
    payload.initialLevel = levelId;
  }
  return { checks: addChecks(parent, source), steps: [work("create", documentName, id, parent, payload, prepareChanges(null, flatten(payload)))] };
}

async function removal({ uuid, expectedRevision }) {
  const doc = await target(uuid);
  authorized(doc, "delete");
  if (expectedRevision) matchesRevision(doc, expectedRevision);
  const all = tree(doc);
  if (doc.documentName === "Actor") all.push(...(doc.getDependentTokens?.({ concreteOnly: true }) ?? []).flatMap(tree));
  if (doc.documentName === "Item") all.push(...(doc.getLinkedItems?.() ?? []).flatMap(tree));
  for (const part of [...all]) if (part.documentName === "Token" && part.combatant) all.push(part.combatant);
  const unique = [...new Map(all.map(part => [part.uuid, part])).values()];
  if (unique.some(part => !visible(part))) fail("FORBIDDEN", "The full impact of this deletion is unavailable.");
  if (doc.documentName === "Folder" && unique.length > 1) fail("INVALID_ARGUMENT", "Move the folder contents out before deleting the folder.");
  return {
    checks: addChecks(...unique),
    steps: [work("delete", doc.documentName, doc, doc.parent, null, [], unique.map(meta))]
  };
}

async function reorder({ uuid, expectedRevision, pages }) {
  const journal = await target(uuid);
  if (journal.documentName !== "JournalEntry") fail("INVALID_ARGUMENT", "Select a journal entry.");
  authorized(journal, "update");
  matchesRevision(journal, expectedRevision);
  const current = journal.pages.contents;
  if (current.length !== pages.length || new Set(pages).size !== pages.length) fail("INVALID_ARGUMENT", "Supply every journal page in the desired order.");
  const orderedPages = pages.map(uuid => current.find(page => page.uuid === uuid));
  if (orderedPages.some(page => !visible(page))) fail("NOT_FOUND", "A journal page is unavailable.");
  const steps = orderedPages.map((page, index) => {
    authorized(page, "update");
    const data = { sort: (index + 1) * CONST.SORT_INTEGER_DENSITY };
    return work("update", "JournalEntryPage", page, journal, data, prepareChanges(page, data));
  });
  return { checks: addChecks(journal, ...current), steps };
}

async function assignSpell({ actorUuid, tokenActor, entryUuid, expectedRevision, sourceUuid, id, rank }) {
  const actor = await select(actorUuid, tokenActor);
  const entry = await target(entryUuid);
  const spell = await target(sourceUuid);
  if (actor.documentName !== "Actor" || entry.parent?.uuid !== actor.uuid || entry.type !== "spellcastingEntry" ||
    spell.type !== "spell" || !entry.spells || entry.category === "items" || spell.isRitual || (spell.isFocusSpell && !entry.isFocusPool) ||
    (entry.isFocusPool && !spell.isFocusSpell)) fail("INVALID_ARGUMENT", "Select a compatible spellcasting entry on the receiving actor.");
  authorized(actor, "update");
  authorized(entry, "update");
  matchesRevision(entry, expectedRevision);
  const usesRank = !spell.isCantrip && !spell.isFocusSpell && (entry.isInnate || entry.isSpontaneous);
  if (rank !== undefined && !usesRank) fail("INVALID_ARGUMENT", "Rank overrides apply to ranked innate and spontaneous spells.");
  const heightenedRank = rank ?? spell.rank;
  if (rank !== undefined && rank < spell.baseRank) fail("INVALID_ARGUMENT", "The rank is lower than the spell's base rank.");
  const location = { value: entry.id };
  if (heightenedRank != null && usesRank) {
    location.heightenedLevel = heightenedRank;
  }
  if (spell.parent?.uuid === actor.uuid) {
    authorized(spell, "update");
    const patch = Object.fromEntries(Object.entries(location).map(([key, value]) => [`system.location.${key}`, value]));
    return { checks: addChecks(actor, entry, spell), steps: [work("update", "Item", spell, actor, patch, prepareChanges(spell, patch))] };
  }
  const data = readableData(spell);
  if (!data.system) fail("FORBIDDEN", "This user cannot copy the spell data.");
  delete data.folder;
  data.system.location = location;
  if (spell.pack) data._stats = { compendiumSource: spell.uuid };
  return { checks: addChecks(actor, entry, spell), steps: [work("create", "Item", id, actor, data, prepareChanges(null, flatten(data)))] };
}

async function prepareSlot({ entryUuid, spellUuid, expectedRevision, rank, slot }) {
  const entry = await target(entryUuid);
  const spell = await target(spellUuid);
  if (entry.type !== "spellcastingEntry" || !entry.isPrepared || (entry.isFlexible && rank !== 0) ||
    spell.type !== "spell" || spell.parent?.uuid !== entry.parent?.uuid || spell.system.location.value !== entry.id ||
    (rank === 0 ? !spell.isCantrip : spell.isCantrip || rank < spell.baseRank)) {
    fail("INVALID_ARGUMENT", "Select a spell assigned to this compatible prepared entry.");
  }
  authorized(entry, "update");
  matchesRevision(entry, expectedRevision);
  const group = entry.system.slots?.[`slot${rank}`];
  if (!group || slot >= group.max) fail("INVALID_ARGUMENT", "The selected slot does not exist.");
  const prepared = Array.from({ length: group.max }, (_, index) => group.prepared[index] ?? { id: null, expended: false });
  prepared[slot] = { id: spell.id, expended: Boolean(prepared[slot].expended) };
  const patch = { [`system.slots.slot${rank}.prepared`]: prepared };
  return { checks: addChecks(entry, spell), steps: [work("update", "Item", entry, entry.parent, patch, prepareChanges(entry, patch))] };
}

const plans = { create, patch: edit, delete: removal, reorder, assign_spell: assignSpell, prepare_spell: prepareSlot };

async function plan({ operation, input }) {
  if (!Object.hasOwn(plans, operation)) fail("INVALID_ARGUMENT", "Unknown mutation.");
  return plans[operation](input);
}

function isArchive(journal, kind, userId = null) {
  const flag = journal.getFlag(MODULE, "internal");
  if (flag?.kind !== kind) return false;
  const ownership = journal.toObject().ownership ?? {};
  if (kind === "macro-approvals") return Object.values(ownership).every(level => level === NONE);
  if (Object.entries(ownership).some(([id, level]) => id !== userId && level > NONE && !game.users.get(id)?.isGM)) return false;
  return kind === "log" || (flag.userId === userId && ownership[userId] === OWNER);
}

function archives(kind, userId = null) {
  return game.journal.filter(journal => isArchive(journal, kind, userId))
    .sort((first, second) => first.id.localeCompare(second.id));
}

function archive(kind, userId = null) { return archives(kind, userId)[0]; }

function managedJournalFolder() {
  return game.folders.find(folder => folder.type === "JournalEntry" && folder.getFlag(MODULE, "journalFolder") === true);
}

async function ensureManagedJournalFolder() {
  const existing = managedJournalFolder();
  if (existing) return existing;
  const id = game.folders.has(JOURNAL_FOLDER_ID) ? foundry.utils.randomID() : JOURNAL_FOLDER_ID;
  try {
    return await CONFIG.Folder.documentClass.create({
      _id: id, name: "Foundry MCP", type: "JournalEntry", flags: { [MODULE]: { journalFolder: true } }
    }, { keepId: true });
  } catch (error) {
    const createdByAnotherSession = managedJournalFolder();
    if (createdByAnotherSession) return createdByAnotherSession;
    throw error;
  }
}

async function provision({ userIds }) {
  if (!game.user.isGM) fail("FORBIDDEN", "A GM must provision the audit records.");
  for (const userId of userIds) {
    if (!game.users.has(userId)) fail("INVALID_ARGUMENT", "A configured user does not exist in this world.");
  }
  const folder = await ensureManagedJournalFolder();
  if (!folder) fail("AUDIT_UNAVAILABLE", "The Foundry MCP journal folder could not be created.");
  const Class = CONFIG.JournalEntry.documentClass;
  if (!archive("log")) await Class.create({
    name: "MCP Change Log", folder: folder.id,
    ownership: { default: NONE }, flags: { [MODULE]: { internal: { kind: "log" } } }
  });
  for (const userId of userIds) {
    if (!archive("receipts", userId)) await Class.create({
      name: `MCP receipts for ${game.users.get(userId).name}`, folder: folder.id, ownership: { default: NONE, [userId]: OWNER },
      flags: { [MODULE]: { internal: { kind: "receipts", userId } } }
    });
  }
  const moves = game.journal.contents.filter(journal => {
    if (journal.folder?.id === folder.id) return false;
    const flag = journal.getFlag(MODULE, "internal");
    return isArchive(journal, "log") || (flag?.userId && isArchive(journal, "receipts", flag.userId));
  }).map(journal => ({ _id: journal.id, folder: folder.id }));
  if (moves.length) await Class.updateDocuments(moves);
  return { folderId: folder.id };
}

function receipt({ receiptId }) {
  const ledgers = archives("receipts", game.user.id).filter(ledger => ledger.canUserModify(game.user, "update"));
  if (!ledgers.length) fail("AUDIT_UNAVAILABLE", "The GM must provision this user's receipt journal.");
  return ledgers.map(ledger => ledger.pages.get(receiptId)?.getFlag(MODULE, "receipt")).find(Boolean) ?? null;
}

function requireMacroGm() {
  if (game.user.role !== CONST.USER_ROLES.GAMEMASTER) fail("FORBIDDEN", "A full Gamemaster account is required for MCP macro execution.");
}

function worldScript(uuid) {
  const id = /^Macro\.([a-z0-9]{16})$/i.exec(uuid)?.[1];
  const macro = id && game.macros.get(id);
  if (!visible(macro) || macro.type !== "script") fail("NOT_FOUND", "Select a world script macro by its exact UUID.");
  return macro;
}

function macroSource(macro) {
  return JSON.stringify([macro.type, macro.scope, macro.author?.id ?? null, macro.command]);
}

function macroApproval(macro) {
  return archive("macro-approvals")?.pages.get(macro.id)?.getFlag(MODULE, "macroApproval");
}

export function reviewMacros() {
  requireMacroGm();
  return game.macros.contents.filter(macro => macro.type === "script" && visible(macro)).map(macro => {
    const approval = macroApproval(macro);
    const source = macroSource(macro);
    return { uuid: macro.uuid, name: macro.name, command: macro.command, source,
      approval: approval?.source === source ? "approved" : approval ? "edited" : "unapproved" };
  });
}

export async function setMacroApproval(uuid, reviewedSource, approved) {
  requireMacroGm();
  const macro = worldScript(uuid);
  let ledger = archive("macro-approvals");
  if (!approved) {
    await ledger?.pages.get(macro.id)?.delete();
    return;
  }
  if (macroSource(macro) !== reviewedSource) fail("STALE", "The macro changed. Review its current script before approving.");
  if (!ledger) {
    const folder = await ensureManagedJournalFolder();
    const id = "FoundryMcpMacro1";
    try {
      ledger = await CONFIG.JournalEntry.documentClass.create({
        _id: game.journal.has(id) ? foundry.utils.randomID() : id,
        name: "MCP Macro Approvals", folder: folder.id, ownership: { default: NONE, [game.user.id]: NONE },
        flags: { [MODULE]: { internal: { kind: "macro-approvals" } } }
      }, { keepId: true });
    } catch (error) {
      ledger = archive("macro-approvals");
      if (!ledger) throw error;
    }
  }
  if (macroSource(worldScript(uuid)) !== reviewedSource) fail("STALE", "The macro changed. Review its current script before approving.");
  const approval = { id: foundry.utils.randomID(), source: reviewedSource };
  const existing = ledger.pages.get(macro.id);
  if (existing) await existing.setFlag(MODULE, "macroApproval", approval);
  else await ledger.createEmbeddedDocuments("JournalEntryPage", [{
    _id: macro.id, name: macro.name, type: "text", flags: { [MODULE]: { macroApproval: approval } }
  }], { keepId: true });
}

function approvedMacro(uuid, expectedApproval) {
  requireMacroGm();
  const macro = worldScript(uuid);
  const approval = macroApproval(macro);
  if (!approval || approval.source !== macroSource(macro) || (expectedApproval && expectedApproval !== approval.id)) {
    fail("MACRO_APPROVAL_REQUIRED", "A full GM must approve this version in Foundry’s MCP Macro Approvals panel.");
  }
  if (!macro.canExecute) fail("FORBIDDEN", "Foundry does not allow this account to execute the macro. Check its native approval and permissions.");
  return { macro, approval };
}

const reservedMacroArgs = new Set((
  "actor token speaker character scope event arguments eval __proto__ constructor prototype " +
  "await break case catch class const continue debugger default delete do else enum export extends false finally for function " +
  "if implements import in instanceof interface let new null package private protected public return static super switch this throw " +
  "true try typeof var void while with yield"
).split(" "));

function validateMacroArgs(args) {
  if (!foundry.utils.isPlainObject(args) || Object.keys(args).some(name =>
    !/^[a-z_$][a-z0-9_$]{0,63}$/i.test(name) || reservedMacroArgs.has(name)) ||
    new TextEncoder().encode(JSON.stringify(args)).length > 16384) {
    fail("INVALID_ARGUMENT", "Use custom JavaScript identifier names and JSON arguments totaling at most 16 KiB.");
  }
}

function macroOutput(value) {
  if (value === undefined) return {};
  let remaining = 16384;
  function valid(item) {
    remaining--;
    if (remaining < 0) return false;
    if (typeof item === "string") {
      remaining -= item.length;
      return remaining >= 0;
    }
    if (item === null || typeof item === "boolean" || Number.isFinite(item)) return true;
    if (Array.isArray(item)) return item.length <= remaining && item.every(valid);
    return foundry.utils.isPlainObject(item) && Object.entries(item).every(([key, entry]) => valid(key) && valid(entry));
  }
  try {
    if (valid(value)) {
      const json = JSON.stringify(value);
      if (new TextEncoder().encode(json).length <= 16384) return { value: JSON.parse(json) };
    }
  } catch { /* Keep the successful run even if its output cannot be returned. */ }
  return { outputOmitted: true };
}

function macroPlan({ macroUuid, args }) {
  const { macro, approval } = approvedMacro(macroUuid);
  validateMacroArgs(args);
  return { target: meta(macro), approvalId: approval.id };
}

function macroReceipt({ receiptId }) {
  requireMacroGm();
  return archive("receipts", game.user.id)?.pages.get(receiptId)?.getFlag(MODULE, "macroReceipt") ?? null;
}

async function macroRun({ macroUuid, args, approvalId, receiptId, seal }) {
  const { macro } = approvedMacro(macroUuid, approvalId);
  validateMacroArgs(args);
  const ledger = archive("receipts", game.user.id);
  if (!ledger?.canUserModify(game.user, "update")) fail("AUDIT_UNAVAILABLE", "The GM must provision this user's receipt journal.");
  if (ledger.pages.has(receiptId)) fail("DUPLICATE", "A receipt already exists for this request.");
  try {
    const running = macro.execute(args);
    if (!running || typeof running.then !== "function") fail("UNKNOWN", "Foundry did not report macro execution.");
    const outcome = macroOutput(await running);
    await ledger.createEmbeddedDocuments("JournalEntryPage", [{
      _id: receiptId, name: receiptId, type: "text", flags: { [MODULE]: { macroReceipt: { seal, outcome } } }
    }], { keepId: true });
    if (macroReceipt({ receiptId })?.seal !== seal) fail("UNKNOWN", "Foundry did not acknowledge macro completion.");
    return outcome;
  } catch {
    fail("UNKNOWN", "The macro may have made changes before completion could be verified. Check the world before requesting another run.");
  }
}

async function resultFor(steps) {
  const results = [];
  for (const step of steps) {
    const doc = await target(step.uuid, true);
    const changes = step.changes.map(change => ({
      ...change, after: doc ? foundry.utils.getProperty(doc.toObject(), change.field) ?? null : change.after
    }));
    results.push({
      action: step.action, target: doc ? meta(doc) : step.target,
      changes, affected: step.affected
    });
  }
  return results;
}

async function commit({ operation, input, expectedPlan, receiptId, seal }) {
  const ledger = archive("receipts", game.user.id);
  if (!ledger || !ledger.canUserModify(game.user, "update")) fail("AUDIT_UNAVAILABLE", "The GM must provision this user's receipt journal.");
  if (receipt({ receiptId })) fail("DUPLICATE", "A receipt already exists for this write.");
  const fresh = await plan({ operation, input });
  if (JSON.stringify(ordered(fresh)) !== JSON.stringify(ordered(expectedPlan))) fail("STALE", "The mutation changed after it was planned.");
  const ops = [];
  for (const step of fresh.steps) {
    if (step.action === "update" && !step.changes.length) continue;
    const parent = step.parentUuid ? await target(step.parentUuid) : null;
    const base = { documentName: step.documentName, parent };
    if (step.action === "create") {
      ops.push({ ...base, action: "create", data: [{ ...step.data, _id: step.id }], keepId: true });
    } else if (step.action === "update") {
      ops.push({ ...base, action: "update", updates: [{ _id: step.id, ...step.data }] });
    } else {
      ops.push({ ...base, action: "delete", ids: [step.id] });
    }
  }
  for (const check of fresh.checks) matchesRevision(await target(check.uuid), check.revision);
  const createReceipt = { action: "create", documentName: "JournalEntryPage", parent: ledger, keepId: true,
    data: [{ _id: receiptId, name: receiptId, type: "text", flags: { [MODULE]: { receipt: seal } } }] };
  const committed = await foundry.documents.modifyBatch([...ops, createReceipt]);
  if (committed.length !== ops.length + 1 || committed.some(documents => documents.length !== 1)) {
    fail("UNKNOWN", "Foundry did not acknowledge every document in the write.");
  }
  if (receipt({ receiptId }) !== seal) fail("UNKNOWN", "Foundry did not acknowledge the write receipt.");
  return resultFor(fresh.steps.filter(step => step.action !== "update" || step.changes.length));
}

async function recover({ expectedPlan }) {
  for (const step of expectedPlan.steps) {
    if (step.action === "update" && !step.changes.length) continue;
    const doc = await target(step.uuid, true);
    if (step.action === "delete") {
      if (doc) fail("UNKNOWN", "A deleted record is still present.");
      for (const affected of step.affected) {
        if (await target(affected.uuid, true)) fail("UNKNOWN", "An affected deleted record is still present.");
      }
      continue;
    }
    if (!doc) fail("UNKNOWN", "A changed record is unavailable.");
    const source = doc.toObject();
    if (step.changes.some(change => JSON.stringify(ordered(foundry.utils.getProperty(source, change.field))) !== JSON.stringify(ordered(change.after)))) {
      fail("UNKNOWN", "Current record values differ from the receipt. The saved change needs review.");
    }
  }
  return resultFor(expectedPlan.steps.filter(step => step.action !== "update" || step.changes.length));
}

async function auditPublish({ rows }) {
  if (!game.user.isGM) fail("FORBIDDEN", "A GM must publish the Change Log.");
  const logs = archives("log");
  const log = logs[0];
  if (!log) fail("AUDIT_UNAVAILABLE", "The Change Log has not been provisioned.");
  const included = row => logs.some(journal => journal.pages.get(row.id)?.getFlag(MODULE, "audit")?.id === row.id);
  const pages = rows.filter(row => !included(row)).map(row => ({
    _id: row.id, name: row.target?.name ?? row.id, type: "text", flags: { [MODULE]: { audit: row } }
  }));
  if (pages.length) await log.createEmbeddedDocuments("JournalEntryPage", pages, { keepId: true });
  return rows.filter(included).map(row => row.id);
}

async function auditList() {
  if (!game.user.isGM) fail("FORBIDDEN", "The Change Log is available to GMs.");
  const rows = archives("log").flatMap(journal => journal.pages.contents).map(page => page.getFlag(MODULE, "audit")).filter(Boolean);
  return [...new Map(rows.map(row => [row.id, row])).values()]
    .sort((first, second) => second.at.localeCompare(first.at));
}

export const worldMethods = { status, search, read, viewAsset, browseAssets, searchAssets, assetAuthority, assetReferences,
  plan, commit, receipt, recover, provision, auditPublish, auditList, macroPlan, macroRun, macroReceipt };
