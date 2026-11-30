import { loadConfig } from "./foundry.ts";
import { Store } from "./storage.ts";

const [, , command, worldId, userId] = process.argv;
if (!worldId || !userId || !["issue", "revoke"].includes(command)) {
  console.error("Usage: node service/admin.ts issue|revoke WORLD_ID USER_ID");
  process.exit(2);
}
const identity = { worldId, userId };
const config = await loadConfig();
if (command === "issue" && !config.identities.some(item => item.worldId === worldId && item.userId === userId)) {
  console.error("This Foundry identity has not been configured.");
  process.exit(2);
}
const store = new Store();
try {
  if (command === "issue") process.stdout.write(store.issue(identity) + "\n");
  else console.log(`Revoked ${store.revoke(identity)} credential(s).`);
} finally {
  store.close();
}
