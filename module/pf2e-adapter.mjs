import { genericAdapter } from "./generic-adapter.mjs";

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

const families = Object.freeze({
  ...genericAdapter.families,
  spell: Object.freeze({ documentName: "Item", collection: "items", compendium: true, type: "spell" })
});

async function assignSpell(input, world) {
  const { actorUuid, tokenActor, entryUuid, expectedRevision, sourceUuid, id, rank } = input;
  const { select, target, authorized, matchesRevision, readableData, addChecks, work, prepareChanges, flatten } = world;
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

async function prepareSlot(input, world) {
  const { entryUuid, spellUuid, expectedRevision, rank, slot } = input;
  const { target, authorized, matchesRevision, addChecks, work, prepareChanges } = world;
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

export const pf2eAdapter = Object.freeze({
  id: "pf2e",
  families,
  plans: Object.freeze({ assign_spell: assignSpell, prepare_spell: prepareSlot }),
  canCopySource(source) { return source.isIdentified !== false; },
  isRestrictedField(documentName, path) {
    return documentName === "Item" && /^system\.location(\.|$)/.test(path);
  },
  prepareCreate({ documentName, family, parent, payload }) {
    if (family === "spell") payload.type = "spell";
    if (payload.type === "spell" && parent) fail("INVALID_ARGUMENT", "Use assign_spell to give an actor a spell.");
    if (documentName === "Actor" && !["character", "npc"].includes(payload.type)) fail("INVALID_ARGUMENT", "Select character or npc.");
  },
  redact(doc, data) {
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
    return data;
  }
});
