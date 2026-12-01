import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadConfig } from "../service/foundry.ts";

const key = "  hash # dollar $ apostrophe '  ";
const env = {
  FOUNDRY_URL: "https://foundry.example.test/vtt/",
  FOUNDRY_WORLD_ID: "table",
  FOUNDRY_USER_ID: "FoundryGMUser001",
  FOUNDRY_PASSWORD: key
};
const identity = { worldId: "table", userId: "FoundryGMUser001", accessKey: key, auditGm: true };

test("the quick-start loads one GM identity, preserving the password and legacy config", async () => {
  const folder = await mkdtemp(join(tmpdir(), "foundry-mcp-config-"));
  try {
    const file = join(folder, "identities.json");
    assert.deepEqual(await loadConfig(env, file), { environmentIdentity: true, identities: [identity] });
    await assert.rejects(loadConfig({ ...env, FOUNDRY_PASSWORD: "" }, file), /missing Foundry variables: FOUNDRY_PASSWORD/);
    await assert.rejects(loadConfig({ ...env, FOUNDRY_URL: "file:///tmp/foundry" }, file), /FOUNDRY_URL/);
    await assert.rejects(loadConfig({ ...env, FOUNDRY_USER_ID: "wrong" }, file), /FOUNDRY_USER_ID/);
    await writeFile(file, JSON.stringify({ identities: [identity] }));
    assert.deepEqual(await loadConfig({ FOUNDRY_URL: env.FOUNDRY_URL }, file), { identities: [identity] });
    await assert.rejects(loadConfig(env, file), /identity settings conflict/);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
