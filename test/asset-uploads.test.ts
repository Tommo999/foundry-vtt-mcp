import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Assets } from "../service/assets.ts";
import { Engine } from "../service/engine.ts";
import type { World } from "../service/foundry.ts";
import { Store } from "../service/storage.ts";

test("an upload link is claimed once and its request is private, durable and expires", async ({ mock }) => {
  const root = mkdtempSync(join(tmpdir(), "foundry-upload-test-"));
  const gm = { worldId: "disposable", userId: "gm" };
  const other = { ...gm, userId: "other" };
  const folder = "assets/mcp-managed";
  const world: World = {
    auditGm: () => gm, worlds: () => [gm.worldId], identities: () => [gm.userId],
    async call<T>(_identity: unknown, method: string): Promise<T> {
      assert.ok(["assetAuthority", "provision"].includes(method));
      return { userName: "GM" } as T;
    }
  };
  mock.timers.enable({ apis: ["Date"], now: 1_700_000_000_000 });
  let store = new Store(root);
  try {
    let assets = new Assets(new Engine(store, world), root);
    const origin = "https://foundry.test";
    await assert.rejects(assets.startUpload(gm, "assets/legacy", "upload-001", origin), { code: "INVALID_ARGUMENT" });
    await assert.rejects(assets.startUpload(gm, folder, "upload-001", "http://foundry.test"), { code: "ASSETS_UNAVAILABLE" });
    const request = await assets.startUpload(gm, folder, "upload-001", origin);
    const ticket = new URL(request.uploadUrl!).hash.slice(1);
    assert.equal((await assets.startUpload(gm, folder, "upload-001", origin)).uploadUrl, request.uploadUrl);
    assert.equal(await assets.status(other, "upload-001"), undefined);
    await assert.rejects(assets.claim(ticket, [{ name: "too-big.png", size: 41 * 1024 * 1024 }]), { code: "BATCH_LIMIT" });
    const files = [{ name: "map.png", size: 128 }, { name: "bad.svg", size: 32 }];
    const outcomes = await Promise.allSettled([assets.claim(ticket, files), assets.claim(ticket, files)]);
    assert.deepEqual(outcomes.map(outcome => outcome.status), ["fulfilled", "rejected"]);
    assert.equal(outcomes[1].status === "rejected" && outcomes[1].reason.code, "UPLOAD_USED");
    assert.equal((await assets.startUpload(gm, folder, "upload-001", origin)).uploadUrl, undefined);
    const unclaimed = await assets.startUpload(gm, folder, "upload-002", origin);
    const unclaimedTicket = new URL(unclaimed.uploadUrl!).hash.slice(1);
    store.close();
    store = new Store(root);
    assets = new Assets(new Engine(store, world), root);
    assert.deepEqual((await assets.status(gm, "upload-001"))?.steps.map(step => step.state), ["not_run", "rejected"]);
    mock.timers.tick(10 * 60 * 1000);
    assert.equal((await assets.status(gm, "upload-002"))?.assetState, "expired");
    await assert.rejects(assets.claim(unclaimedTicket, files), { code: "UPLOAD_EXPIRED" });
    const expired = await assets.status(gm, "upload-001");
    assert.equal(expired?.steps[0].error?.code, "UPLOAD_EXPIRED");
    assert.equal(expired?.steps[1].error?.code, "INVALID_ASSET");
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});
