// @ts-check

/** @typedef {"player" | "executor" | "deny"} PlayerRoute */

const routes = /** @satisfies {Record<string, PlayerRoute>} */ (Object.freeze({
  status: "player",
  search: "player",
  read: "player",
  viewAsset: "deny",
  browseAssets: "deny",
  searchAssets: "deny",
  assetAuthority: "deny",
  assetReferences: "deny",
  plan: "player",
  commit: "player",
  receipt: "player",
  recover: "player",
  provision: "executor",
  auditPublish: "deny",
  auditList: "deny",
  macroPlan: "deny",
  macroRun: "deny",
  macroReceipt: "deny"
}));
/** @typedef {keyof typeof routes} WorldRoute */

export const MANAGED_METHODS = Object.freeze(/** @type {const} */ ([
  "managed:authority", "managed:take", "managed:membership", "managed:complete"
]));
/** @typedef {(typeof MANAGED_METHODS)[number]} ManagedMethod */
/** @typedef {WorldRoute | ManagedMethod} WorldMethod */

/** @type {readonly WorldRoute[]} */
export const WORLD_METHODS = Object.freeze(/** @type {WorldRoute[]} */ (Object.keys(routes)));

/**
 * @param {unknown} method
 * @returns {method is WorldRoute}
 */
function isWorldMethod(method) {
  return typeof method === "string" && Object.hasOwn(routes, method);
}

/**
 * @param {unknown} method
 * @returns {PlayerRoute}
 */
export function playerRoute(method) {
  return isWorldMethod(method) ? routes[method] : "deny";
}
