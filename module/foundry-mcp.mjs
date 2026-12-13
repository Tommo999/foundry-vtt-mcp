import { managedBridge, registerManagedAccess } from "./managed-access.mjs";
import { reviewMacros, setMacroApproval, worldMethods } from "./world.mjs";

const MODULE = "foundry-mcp";
const methods = new Map(Object.entries(worldMethods));

export class ChangeLog extends foundry.applications.api.ApplicationV2 {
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
          evidence: row.action === "execute" ? "A receipt confirms macro completion." :
            "A receipt confirms the batch. These are the planned field values. The original saved values could not be read."
        } : {}),
        ...(row.verification === "state" ? {
          evidence: `Confirmed by matching current state because the receipt was ${row.receiptMissing ? "missing" : "unavailable"}.`
        } : {}),
        ...(row.approvalId ? { approvalId: row.approvalId } : {}),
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

class MacroApprovals extends foundry.applications.api.ApplicationV2 {
  static DEFAULT_OPTIONS = {
    id: "foundry-mcp-macro-approvals", window: { title: "MCP Macro Approvals" },
    position: { width: 650, height: "auto" }
  };

  async _renderHTML() {
    const root = document.createElement("section");
    if (game.user.role !== CONST.USER_ROLES.GAMEMASTER) return root;
    const intro = document.createElement("p");
    intro.textContent = "Review the script before approving it to run with the connected Gamemaster account’s permissions.";
    const select = document.createElement("select");
    select.setAttribute("aria-label", "World script macro");
    const script = document.createElement("textarea");
    script.setAttribute("aria-label", "Script to review");
    script.readOnly = true;
    script.rows = 12;
    const state = document.createElement("p");
    const feedback = document.createElement("p");
    feedback.setAttribute("role", "status");
    const approve = document.createElement("button");
    approve.type = "button";
    approve.textContent = "Approve this version";
    const revoke = document.createElement("button");
    revoke.type = "button";
    revoke.textContent = "Revoke approval";
    const controls = document.createElement("div");
    controls.style.cssText = "display:flex;gap:.5rem;flex-wrap:wrap";
    controls.append(approve, revoke);
    let macros;
    const selection = () => macros.find(macro => macro.uuid === select.value);
    const renderSelection = () => {
      const macro = selection();
      script.value = macro?.command ?? "";
      state.textContent = macro ? {
        approved: "Approved for MCP execution",
        edited: "Script changed. Review and approve the current version.",
        unapproved: "Awaiting approval"
      }[macro.approval] : "Create a world script macro to get started.";
      approve.disabled = !macro || macro.approval === "approved";
      revoke.disabled = !macro || macro.approval === "unapproved";
    };
    const reload = () => {
      const selected = select.value;
      macros = reviewMacros();
      select.replaceChildren(...macros.map(macro => new Option(`${macro.name} (${macro.uuid})`, macro.uuid)));
      if (macros.some(macro => macro.uuid === selected)) select.value = selected;
      renderSelection();
    };
    const changeApproval = async approved => {
      const macro = selection();
      if (!macro) return;
      approve.disabled = revoke.disabled = select.disabled = true;
      try {
        await setMacroApproval(macro.uuid, macro.source, approved);
        feedback.textContent = approved ? "Approval saved." : "Approval revoked.";
      } catch (error) {
        feedback.textContent = error?.code === "STALE" ? error.message : "Could not save the approval. Try again.";
      } finally {
        select.disabled = false;
        reload();
      }
    };
    select.addEventListener("change", renderSelection);
    approve.addEventListener("click", () => changeApproval(true));
    revoke.addEventListener("click", () => changeApproval(false));
    reload();
    root.append(intro, select, script, state, controls, feedback);
    return root;
  }

  _replaceHTML(result, content) { content.replaceChildren(result); }
}

Hooks.once("init", () => {
  registerManagedAccess();
  game.settings.registerMenu(MODULE, "changeLog", {
    name: "Change Log", label: "Open Change Log", hint: "Review changes written through Foundry MCP.",
    icon: "fa-solid fa-list", restricted: true, type: ChangeLog
  });
  game.settings.registerMenu(MODULE, "connectionDetails", {
    name: "MCP connection details", label: "Copy MCP connection details",
    hint: "Get the world and user settings for the MCP service.",
    icon: "fa-solid fa-link", restricted: true, type: ConnectionDetails
  });
  game.settings.registerMenu(MODULE, "macroApprovals", {
    name: "Macro Approvals", label: "Open Macro Approvals",
    hint: "Review which world scripts may run through the MCP.",
    icon: "fa-solid fa-scroll", restricted: true, type: MacroApprovals
  });
});

Hooks.once("ready", () => {
  Object.defineProperty(globalThis, "FoundryMcpManaged", { value: managedBridge });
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
