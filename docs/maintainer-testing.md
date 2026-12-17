# Maintainer test stack

The root `compose.yaml` defines the disposable `foundry-mcp-test` stack. Use a fresh data directory and keep the stack isolated from a live campaign. The supported client installation is the [existing-world quick-start](../quickstart/README.md).

1. Use `E:/Volumes/foundry-mcp-test` on the development Windows host, or set `TEST_DATA_ROOT` to an isolated directory. Create `foundry/container_cache`, `foundry/Data/modules`, `mcp`, and `profiles` under it. Put the Foundry 14.371 Node.js ZIP at `foundry/container_cache/foundryvtt-14.371.zip`.
2. Run `docker compose up -d foundry`. Open `http://127.0.0.1:18000`, activate Foundry as the license owner, and set a Setup admin password. If the test instance shares a license with a live server, keep the test instance accessible only to the license owner. [Foundry licensing FAQ](https://foundryvtt.com/article/faq/#license-questions)
3. Install [PF2e 8.7.2](https://github.com/foundryvtt/pf2e/releases/download/pf2e-8.7.2/system.json). Create and launch the `mcp-disposable` world, enable the mounted **Foundry MCP** module, and set the test world as the default for restarts.
4. Create a dedicated managed GM and a limited account with separate access keys. Keep a separate GM for the review browser. Find user IDs with the module's **Copy MCP connection details** menu or run `game.users.map(({id, name}) => ({id, name}))` in the Foundry GM browser console.
5. Add both identities to the private `mcp/identities.json` file. Mark the managed GM with `auditGm: true`.

```json
{
  "identities": [
    {
      "worldId": "mcp-disposable",
      "userId": "REPLACE_WITH_GM_USER_ID",
      "accessKey": "REPLACE_WITH_GM_KEY",
      "auditGm": true
    },
    {
      "worldId": "mcp-disposable",
      "userId": "REPLACE_WITH_LIMITED_USER_ID",
      "accessKey": "REPLACE_WITH_LIMITED_USER_KEY"
    }
  ]
}
```

For a same-computer HTTP test, set `MCP_LOCAL_HTTP=1` and retain `MCP_BIND_IP=127.0.0.1`. For HTTPS tests, provide `mcp/tls.crt` and `mcp/tls.key`, set the allowed host to the exact endpoint, and keep the endpoint on a private network. Start both services with `docker compose --profile mcp up -d --build`. Issue a private test token with `docker compose exec mcp node service/admin.ts issue WORLD_ID USER_ID`.

The Windows data drive on the development host uses exFAT. The test stack stores Foundry's configuration, worlds, systems, and managed artwork in Linux Docker volumes. Stop it with `docker compose --profile mcp stop` to preserve the test data. See the [acceptance checklist](../ACCEPTANCE.md) for live checks.

To package a release from `main`, run the **Quick-start release** GitHub Actions workflow with the tag matching the module and Node package versions, for example `gh workflow run quickstart-release.yml --ref main -f version=v2.0.0`. The workflow runs only from `main` and rejects a tag that does not match both `module/module.json` and `package.json`. It also rejects an already published release and refreshes an existing draft. It runs the checks and tests, builds and pushes `ghcr.io/tommo999/foundry-vtt-mcp-dev:<tag>` for `linux/amd64`, and creates or updates a draft at the dispatched commit with `module.json`, `foundry-mcp-module.zip`, and the digest-pinned `foundry-mcp-quickstart.zip`. Verify that the ZIP includes the same manifest as the standalone asset and that its download URL points at that release. Publish verified stable drafts as **latest** (`gh release edit <tag> --draft=false --latest`) so Foundry’s manifest URL resolves to the current stable version.

## Managed MCP verification

Use the disposable world on Foundry 14.371. Run `node --test test/managed-oauth.test.ts` for OAuth discovery, PKCE, token rotation, and revocation persistence. It uses a temporary state directory and a loopback listener.

For the Foundry authority and HTTPS smoke tests, set `FOUNDRY_TEST_IDENTITIES` to the isolated stack's `identities.json` and optionally set `FOUNDRY_TEST_BROWSER` to a local Chromium executable. Stop the disposable sidecar before the smoke test if it is using the test GM or managed listener port. Run `node scripts/verify-managed-authority.mjs` to check sender attribution and role changes.

Set `FOUNDRY_TEST_TLS_CERT` and `FOUNDRY_TEST_TLS_KEY` to the private test fixtures for the loopback HTTPS endpoint. If the certificate is a local development certificate, set `NODE_EXTRA_CA_CERTS` to the trusted test CA. Run `node scripts/verify-managed-mcp.mjs` for the TypeScript MCP SDK flow. The script starts its own listener, signs in to the disposable Foundry world, pairs through the actual module UI, verifies a private GM read and document writes, and checks revocation. It removes its temporary reviewer and journals.

Run `node scripts/verify-player-access.mjs` with the same environment to verify player delegation. It creates a limited user and two journals, pairs an `mcp:player` client, approves it in the limited user's own browser session, and checks that an observer journal is readable while a none-owned journal is absent from search, unreadable and unwritable. It also confirms GM and asset tools are absent and that revocation returns 401. The client must register the `mcp:player` scope; the script registers its own client for that reason. It removes its fixtures.

Run `node scripts/verify-receipt-loss.ts` without a managed listener. It signs in to the disposable world as the review GM, commits a write while discarding the acknowledgement, deletes the receipt page, and confirms the sealed plan from matching state with one Change Log entry. A divergent document must stay `unknown`. It removes its fixtures.

For shared-volume asset verification, build the current test image with `docker build -t foundry-mcp-managed:verify .`. Set `FOUNDRY_TEST_MANAGED_IMAGE` to that tag and rerun the HTTPS smoke test. It attaches to the disposable Docker network and asset volume, then checks an image upload, image view and search, and refusal to browse outside the test world's asset folder.

At `efab431`, the authority, OAuth, player-delegation, receipt-loss, shared-volume asset, and macro suites passed against the disposable world on Foundry 14.371 with PF2e 8.7.2. The v2.0.0 release commit changes version metadata, release docs, the quick-start image tag, and the module syntax check list; it does not change runtime code. See [ACCEPTANCE.md](../ACCEPTANCE.md) for the verified flows and remaining checks.
