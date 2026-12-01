import { worldMethods } from "./world.mjs";

const MODULE = "foundry-mcp";
const methods = new Map(Object.entries(worldMethods));

class ChangeLog extends foundry.applications.api.ApplicationV2 {
  static DEFAULT_OPTIONS = { id: "foundry-mcp-change-log", window: { title: "Change Log" }, position: { width: 730, height: 590 } };

  async _renderHTML() {
    const root = document.createElement("section");
    root.style.cssText = "overflow:auto;padding:.75rem;display:grid;gap:.65rem;align-content:start";
    if (!game.user.isGM) return root;
    const rows = await worldMethods.auditList();
    if (!rows.length) root.textContent = "No recorded MCP changes.";
    for (const row of rows) {
      const entry = document.createElement("details");
      const heading = document.createElement("summary");
      heading.textContent = `${row.at} · ${row.userName} · ${row.action} · ${row.target?.name ?? "Record"}`;
      const metadata = document.createElement("p");
      metadata.textContent = [row.target?.uuid, row.target?.parentUuid, row.requestId].filter(Boolean).join(" · ");
      const changes = document.createElement("pre");
      changes.style.whiteSpace = "pre-wrap";
      changes.textContent = JSON.stringify({
        ...(row.verification === "receipt" ? {
          evidence: "A receipt confirms the batch. These are the planned field values. The original saved values could not be read."
        } : {}),
        changes: row.changes, affected: row.affected
      }, null, 2);
      entry.append(heading, metadata, changes);
      root.append(entry);
    }
    return root;
  }

  _replaceHTML(result, content) { content.replaceChildren(result); }
}

Hooks.once("init", () => {
  game.settings.registerMenu(MODULE, "changeLog", {
    name: "Change Log", label: "Open Change Log", hint: "Review changes written through Foundry MCP.",
    icon: "fa-solid fa-list", restricted: true, type: ChangeLog
  });
});

Hooks.once("ready", () => {
  Object.defineProperty(globalThis, "FoundryMcp", {
    value: Object.freeze({
      async call(method, args) {
        try {
          const handler = methods.get(method);
          if (!handler) return { error: { code: "INVALID_ARGUMENT", message: "Unknown world operation." } };
          return { value: await handler(args ?? {}) };
        } catch (error) {
          return { error: {
            code: error?.code ?? "FOUNDRY_ERROR",
            message: error?.code ? error.message : "Foundry could not complete this operation."
          } };
        }
      }
    })
  });
});
