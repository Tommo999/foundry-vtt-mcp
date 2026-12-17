const family = (documentName, options = {}) => Object.freeze({ documentName, ...options });

export const genericFamilies = Object.freeze({
  journal: family("JournalEntry", { collection: "journal", compendium: true }),
  journal_page: family("JournalEntryPage"),
  folder: family("Folder", { collection: "folders" }),
  actor: family("Actor", { collection: "actors", compendium: true }),
  item: family("Item", { collection: "items", compendium: true }),
  macro: family("Macro", { collection: "macros", compendium: true }),
  scene: family("Scene", { collection: "scenes", compendium: true }),
  token: family("Token")
});

export const genericAdapter = Object.freeze({
  id: "generic",
  families: genericFamilies,
  plans: Object.freeze({}),
  canCopySource() { return true; },
  isRestrictedField() { return false; },
  prepareCreate() {},
  redact(doc, data) { return data; }
});
