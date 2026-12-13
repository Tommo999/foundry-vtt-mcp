import { createPlayerLink, PLAYER_LINK_KEY } from "./player-link.mjs";

const MODULE = "foundry-mcp";
const QUERY = `${MODULE}.managedAccess`;
const requestId = /^[A-Za-z0-9_-]{20,64}$/;
const maxQueued = 32;
const pending = new Map();

const executorId = () => game.settings.get(MODULE, "managedExecutor");
const isFullGm = user => user?.role === CONST.USER_ROLES.GAMEMASTER;
const executorReady = () => !!game.socket?.connected && game.version === "14.371" &&
  isFullGm(game.user) && game.user.id === executorId();

export function authority(approverId) {
  return {
    ready: executorReady(),
    worldId: game.world.id,
    worldKey: game.settings.get(MODULE, "managedWorldKey"),
    executorId: game.user.id,
    exists: !!game.users.get(approverId),
    role: game.users.get(approverId)?.role ?? null,
    fullGm: isFullGm(game.users.get(approverId)) && approverId !== game.user.id
  };
}

function handleQuery(input, context) {
  if (!executorReady() || !authority(context?.user?.id).exists || context.user.id === game.user.id) return { error: "Access management is unavailable." };
  const { action, id } = input ?? {};
  if (action !== "list" && (!["approve", "deny", "revoke"].includes(action) || !requestId.test(id ?? ""))) {
    return { error: "Invalid access management request." };
  }
  if (pending.size >= maxQueued) return { error: "Access management is busy. Please try again." };
  const key = foundry.utils.randomID(24);
  return new Promise(resolve => {
    const finish = value => {
      clearTimeout(deadline);
      pending.delete(key);
      resolve(value);
    };
    const deadline = setTimeout(() => finish({ error: "The managed MCP service did not respond." }), 8000);
    pending.set(key, { action, id, approverId: context.user.id, finish, taken: false });
  });
}

export const managedBridge = Object.freeze({
  async authority(approverId) {
    const current = authority(approverId);
    if (current.ready && !current.worldKey) {
      await game.settings.set(MODULE, "managedWorldKey", foundry.utils.randomID(32));
      return authority(approverId);
    }
    return current;
  },
  membership() {
    return executorReady() ? game.users.filter(user => isFullGm(user) && user.id !== game.user.id).map(user => user.id) : null;
  },
  take() {
    if (!executorReady()) return [];
    const requests = [];
    for (const [key, entry] of pending) {
      const { action, id, approverId, taken } = entry;
      if (!taken && authority(approverId).exists && approverId !== game.user.id) {
        entry.taken = true;
        requests.push({ key, action, id, approverId });
      }
    }
    return requests;
  },
  complete(key, result) {
    const entry = pending.get(key);
    if (!entry?.taken) return;
    entry.finish(executorReady() && authority(entry.approverId).exists && entry.approverId !== game.user.id
      ? result : { error: "Access management is unavailable." });
  }
});

async function query(action, id) {
  const executor = game.users.get(executorId());
  if (!isFullGm(executor) || executor === game.user || !executor.active) {
    throw new Error("The configured managed MCP account is unavailable. Sign in with a separate full GM to manage access.");
  }
  let result;
  try {
    result = await executor.query(QUERY, { action, id }, { timeout: 10000 });
  } catch {
    throw new Error("Could not reach the managed MCP service.");
  }
  if (!result || result.error) throw new Error(result?.error ?? "Could not reach the managed MCP service.");
  return result;
}

function playerEndpoint() {
  const baseUrl = game.settings.get(MODULE, "managedEndpoint");
  if (!baseUrl) throw new Error("A GM must configure the managed MCP endpoint before approving player access.");
  let url;
  try { url = new URL(baseUrl); } catch { throw new Error("The managed MCP endpoint must be a valid HTTPS URL."); }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname))) {
    throw new Error("The managed MCP endpoint must use HTTPS.");
  }
  return baseUrl;
}

function startPlayerLink(token) {
  const baseUrl = playerEndpoint();
  sessionStorage.setItem(`${PLAYER_LINK_KEY}.user`, game.user.id);
  return createPlayerLink({ baseUrl, token, fetch: globalThis.fetch.bind(globalThis),
    execute: (method, args) => globalThis.FoundryMcp.call(method, args), storage: sessionStorage, userId: () => game.user.id });
}

function element(tag, text) {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}

export function registerManagedAccess() {
  game.settings.register(MODULE, "managedExecutor", {
    name: "Managed MCP account ID",
    hint: "The full Gamemaster account dedicated to the optional managed MCP listener. Leave blank when managed access is off.",
    scope: "world", config: true, type: String, default: ""
  });
  game.settings.register(MODULE, "managedWorldKey", {
    scope: "world", config: false, type: String, default: ""
  });
  game.settings.register(MODULE, "managedEndpoint", {
    name: "Managed MCP endpoint",
    hint: "Public HTTPS managed MCP URL, used by player browser sessions.",
    scope: "world", config: true, type: String, default: ""
  });
  Hooks.once("ready", () => {
    const token = sessionStorage.getItem(PLAYER_LINK_KEY);
    if (token && sessionStorage.getItem(`${PLAYER_LINK_KEY}.user`) === game.user.id) {
      try { startPlayerLink(token); } catch { /* Configuration can be corrected by a GM. */ }
    } else if (token) {
      sessionStorage.removeItem(PLAYER_LINK_KEY);
      sessionStorage.removeItem(`${PLAYER_LINK_KEY}.user`);
    }
  });
  CONFIG.queries[QUERY] = handleQuery;

  class Access extends foundry.applications.api.ApplicationV2 {
    static DEFAULT_OPTIONS = { id: "foundry-mcp-access", window: { title: "MCP Access" }, position: { width: 690, height: 525 } };

    async _renderHTML() {
      const root = document.createElement("section");
      root.style.cssText = "overflow:auto;padding:.75rem;display:grid;gap:.75rem;align-content:start";
      const gm = isFullGm(game.user);
      root.append(element("p", gm ? "Full Gamemaster access lets a client read private GM content and create, change, or delete world data. Revoking access does not undo committed changes." : "Player access uses your Foundry account and its permissions."));
      const feedback = element("p", "");
      feedback.setAttribute("role", "status");
      const live = element("p", "");
      live.setAttribute("role", "status");
      const list = document.createElement("div");
      const refresh = element("button", "Refresh");
      refresh.type = "button";
      root.append(refresh, feedback, live, list);

      let visibleGrants = [];

      const update = async (action, id) => {
        refresh.disabled = true;
        for (const button of list.querySelectorAll("button")) button.disabled = true;
        feedback.textContent = "Checking managed connections…";
        try {
          if (action !== "list") {
            const grant = visibleGrants.find(item => item.id === id);
            if (!grant || (!gm && ((grant.playerId && grant.playerId !== game.user.id) || grant.access !== "player"))) {
              throw new Error("This connection cannot be managed by your account.");
            }
            if (grant.access === "player" && action === "approve") playerEndpoint();
            const result = await query(action, id);
            if (result.linkToken) {
              startPlayerLink(result.linkToken);
              live.textContent = `This browser now answers MCP requests as ${game.user.name}. Keep Foundry open.`;
            }
          }
          const response = await query("list");
          const grants = gm ? response.grants : response.grants.filter(grant => grant.access === "player" &&
            (grant.state === "pending" || (grant.state === "active" && grant.playerId === game.user.id)) &&
            (!grant.playerId || grant.playerId === game.user.id));
          visibleGrants = grants;
          list.replaceChildren();
          feedback.textContent = grants.length ? "" : "No managed connections.";
          for (const grant of grants) {
            const item = document.createElement("article");
            item.append(element("h3", grant.clientLabel), element("p", `${grant.worldId} · ${grant.access === "player" ? "Player" : "Full Gamemaster"} · ${grant.state}`));
            if (grant.pairing) item.append(element("p", `Match this code with the client's authorization page: ${grant.pairing}`));
            const approver = game.users.get(grant.approverId)?.name ?? (grant.approverId || game.user.name);
            item.append(element("p", `${grant.access === "player" ? "Player" : "GM"} account: ${approver}. Expires ${new Date(grant.expiresAt).toLocaleString()}.`));
            if (grant.approvedAt) item.append(element("p", `Approved ${new Date(grant.approvedAt).toLocaleString()}.`));
            if (grant.lastUsedAt) item.append(element("p", `Last used ${new Date(grant.lastUsedAt).toLocaleString()}.`));
            if (grant.state === "pending" && gm && grant.access === "player") item.append(element("p", "The player must approve this request in their own session."));
            const choices = grant.state === "pending" ? (gm && grant.access === "player" ? [["deny", "Deny"]] :
              [["approve", gm ? "Approve as this GM" : "Approve as this player"], ...(gm || grant.playerId === game.user.id ? [["deny", "Deny"]] : [])]) :
              grant.state === "active" ? [["revoke", "Revoke"]] : [];
            for (const [operation, label] of choices) {
              const button = element("button", label);
              button.type = "button";
              button.addEventListener("click", () => void update(operation, grant.id));
              item.append(button);
            }
            list.append(item);
          }
        } catch (error) {
          list.replaceChildren();
          feedback.textContent = error.message;
        } finally {
          refresh.disabled = false;
        }
      };

      refresh.addEventListener("click", () => void update("list"));
      void update("list");
      return root;
    }

    _replaceHTML(result, content) { content.replaceChildren(result); }
  }

  game.settings.registerMenu(MODULE, "managedAccess", {
    name: "MCP Access", label: "Open MCP Access", hint: "Approve and revoke managed MCP connections.",
    icon: "fa-solid fa-key", restricted: false, type: Access
  });
}
