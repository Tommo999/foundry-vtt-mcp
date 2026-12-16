import { playerRoute } from "./command-contract.mjs";

export const PLAYER_LINK_KEY = "foundry-mcp.player-link-token";

// A page owns at most one link, including while a long poll is outstanding.
let current;

export function createPlayerLink({ baseUrl, token, fetch, execute, storage, signal, sleep, random = Math.random, userId }) {
  if (current?.token === token) return current;
  if (current) current.stop();
  const controller = new AbortController();
  const abort = () => { controller.abort(); if (storage.getItem(PLAYER_LINK_KEY) === token) storage.removeItem(PLAYER_LINK_KEY); };
  if (signal?.aborted) abort();
  else signal?.addEventListener("abort", abort, { once: true });
  const delay = sleep ?? (ms => new Promise(resolve => {
    if (controller.signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() { clearTimeout(timer); controller.signal.removeEventListener("abort", done); resolve(); }
    controller.signal.addEventListener("abort", done, { once: true });
  }));
  const origin = new URL(baseUrl).origin;
  storage.setItem(PLAYER_LINK_KEY, token);
  const options = { headers: { Authorization: `Bearer ${token}` }, signal: controller.signal };
  const link = { stop: abort, done: null, token };
  current = link;
  link.done = (async () => {
    let backoff = 1000;
    try {
      while (!controller.signal.aborted) {
        try {
          const response = await fetch(`${origin}/player-link/next`, options);
          if (controller.signal.aborted) break;
          if (response.status === 401) { abort(); break; }
          if (response.status === 204) { backoff = 1000; continue; }
          if (!response.ok) throw new Error("Player link poll failed.");
          const { id, method, args, playerId } = await response.json();
          if (controller.signal.aborted) break;
          let payload;
          const mismatch = playerId !== (typeof userId === "function" ? userId() : userId);
          try {
            if (mismatch) payload = { id, error: { code: "FORBIDDEN", message: "Player link belongs to a different Foundry user." } };
            else if (playerRoute(method) !== "player") payload = { id, error: { code: "FORBIDDEN", message: "This operation is unavailable for player links." } };
            else {
              const result = await execute(method, args);
              payload = result?.error ? { id, error: result.error } :
                { id, result: (result && Object.hasOwn(result, "value") ? result.value : result) ?? null };
            }
          } catch (error) {
            payload = { id, error: { code: typeof error?.code === "string" ? error.code : "FOUNDRY_ERROR",
              message: typeof error?.message === "string" ? error.message : "Foundry could not complete this operation." } };
          }
          let posted;
          try { posted = await fetch(`${origin}/player-link/result`, {
            ...options, method: "POST", headers: { ...options.headers, "Content-Type": "application/json" },
            body: JSON.stringify(payload)
          }); } finally { if (mismatch) abort(); }
          if (posted.status === 401) { abort(); break; }
          if (!posted.ok) throw new Error("Player link result failed.");
          backoff = 1000;
        } catch {
          if (controller.signal.aborted) break;
          await delay(Math.min(30000, Math.round(backoff * (0.75 + random() * 0.5))));
          backoff = Math.min(30000, backoff * 2);
        }
      }
    } finally {
      signal?.removeEventListener("abort", abort);
      if (current === link) current = undefined;
    }
  })();
  return link;
}
