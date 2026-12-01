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

class ConnectionDetails extends foundry.applications.api.ApplicationV2 {
  static DEFAULT_OPTIONS = {
    id: "foundry-mcp-connection-details", window: { title: "MCP connection details" },
    position: { width: 500, height: "auto" }
  };

  async _renderHTML() {
    const root = document.createElement("section");
    if (game.user.role !== CONST.USER_ROLES.GAMEMASTER) return root;
    const label = document.createElement("label");
    label.textContent = "Dedicated Gamemaster account";
    const select = document.createElement("select");
    select.id = "foundry-mcp-dedicated-account";
    label.htmlFor = select.id;
    const reminder = document.createElement("p");
    const accounts = game.users.contents.filter(user => user.id !== game.user.id && user.role === CONST.USER_ROLES.GAMEMASTER);
    if (!accounts.length) {
      reminder.textContent = "Create a separate Gamemaster account in User Management, then reopen this panel.";
      root.append(reminder);
      return root;
    }
    for (const account of accounts) select.add(new Option(account.name, account.id));
    const output = document.createElement("textarea");
    output.setAttribute("aria-label", "Environment settings");
    output.readOnly = true;
    output.rows = 3;
    const update = () => {
      const url = new URL(".", location.href).href.replaceAll("'", "%27");
      output.value = `FOUNDRY_URL='${url}'\nFOUNDRY_WORLD_ID=${game.world.id}\nFOUNDRY_USER_ID=${select.value}`;
    };
    select.addEventListener("change", update);
    update();
    const copy = document.createElement("button");
    copy.type = "button";
    copy.textContent = "Copy settings";
    const feedback = document.createElement("p");
    feedback.setAttribute("role", "status");
    copy.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(output.value);
        feedback.textContent = "Settings copied.";
      } catch {
        output.focus();
        output.select();
        feedback.textContent = "Press Ctrl+C or Cmd+C to copy the selected settings.";
      }
    });
    reminder.textContent = "Paste these settings into your .env file and enter the account password there.";
    root.append(label, select, output, copy, feedback, reminder);
    return root;
  }

  _replaceHTML(result, content) { content.replaceChildren(result); }
}

Hooks.once("init", () => {
  game.settings.registerMenu(MODULE, "changeLog", {
    name: "Change Log", label: "Open Change Log", hint: "Review changes written through Foundry MCP.",
    icon: "fa-solid fa-list", restricted: true, type: ChangeLog
  });
  game.settings.registerMenu(MODULE, "connectionDetails", {
    name: "MCP connection details", label: "Copy MCP connection details",
    hint: "Get the world and user settings for the MCP service.",
    icon: "fa-solid fa-link", restricted: true, type: ConnectionDetails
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
