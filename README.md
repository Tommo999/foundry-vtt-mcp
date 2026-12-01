# Foundry VTT MCP

A self-hosted MCP service for managing a Pathfinder Second Edition world in Foundry VTT. The service uses the official MCP TypeScript SDK and a host-managed Chromium session for each configured Foundry user. The in-world Foundry MCP module applies document changes and provides the GM's Change Log.

## Test stack

The Compose project is named `foundry-mcp-test`. Its default Windows data root is `E:\Volumes\foundry-mcp-test`. The Foundry UI is bound to `http://127.0.0.1:18000`. Pin Foundry to 14.371 and PF2e to 8.7.2 for acceptance.

1. Create the `foundry`, `foundry\Data\modules`, `mcp`, and `profiles` subfolders under the test root. On another host set `TEST_DATA_ROOT` to its own fresh directory.
2. Put the official Foundry Node.js installer ZIP at `foundry/container_cache/foundryvtt-14.371.zip`. Start Foundry with `docker compose up -d foundry`. Activate the test instance as the license owner and set a Setup admin password. If it shares a license with a live Foundry server, keep the test instance accessible only to the license owner.
3. Install [PF2e 8.7.2](https://github.com/foundryvtt/pf2e/releases/tag/pf2e-8.7.2). Create a disposable world, launch it, and enable **Foundry MCP** under **Manage Modules**. Compose mounts the module source in the test instance. For other deployments copy the contents of `module/` into the Foundry data directory at `Data/modules/foundry-mcp`.
4. In Foundry create a managed GM user and a separate limited user, each with a unique access key. Use a separate GM account for reviewing the world in a regular browser because Foundry permits one active session per user. The world ID is its setup identifier. Find user IDs in the console of the disposable GM world with `game.users.map(({id, name}) => ({id, name}))`.
5. Create `mcp/identities.json` under the test root using the example below. Restrict access to the directory to the host operator. The file contains Foundry access keys and the browser state directory contains active session credentials.

```json
{
  "identities": [
    {
      "worldId": "mcp-disposable",
      "userId": "REPLACE_WITH_ID1",
      "accessKey": "REPLACE_WITH_GM_KEY",
      "auditGm": true
    },
    {
      "worldId": "mcp-disposable",
      "userId": "REPLACE_WITH_ID2",
      "accessKey": "REPLACE_WITH_PLAYER_KEY"
    }
  ]
}
```

The Windows `E:` drive on the test host uses exFAT. The dedicated Docker volumes `test-config`, `test-worlds`, and `test-systems` hold Foundry files that require Linux file-lock semantics, including the installed PF2e compendiums. The host mount holds the installer cache, regular Foundry data, and the sidecar's state and profiles. Stop the stack using `docker compose --profile mcp stop` to preserve its data.

Set the disposable world as Foundry's default world if it should open automatically when the test container starts.

## Connect a client

For use from a second computer, put a trusted TLS certificate and its private key at `mcp/tls.crt` and `mcp/tls.key` under the test root. Set `MCP_BIND_IP` to the host's LAN or VPN address and `MCP_ALLOWED_HOSTS` to the exact client-facing name and port, for example `foundry-test.example.internal:18443`. If your client sends an Origin header, include it explicitly in `MCP_ALLOWED_ORIGINS`. Run `docker compose --profile mcp up -d --build` to install the shared asset mount and start both services.

For a loopback-only check, set `MCP_LOCAL_HTTP=1` and retain `MCP_BIND_IP=127.0.0.1`. Set the corresponding host environment variables before running Compose. The client endpoint is `http://127.0.0.1:18443/mcp` for loopback HTTP, or `https://<host>:18443/mcp` for the private HTTPS endpoint.

Managed browsers use Foundry's client-only No Canvas setting so they can run on a headless host. GMs can manage scene documents without an active canvas. For limited accounts, token discovery requires ownership when the managed client cannot evaluate canvas visibility.

Issue a bearer credential with `docker compose exec mcp node service/admin.ts issue WORLD_ID USER_ID`. Store the printed value in the client's private configuration and send it as the Bearer value in the Authorization header. Revoke a user's MCP credentials with `docker compose exec mcp node service/admin.ts revoke WORLD_ID USER_ID`. Restart the sidecar after changing managed identities.

In [MCP Inspector](https://github.com/modelcontextprotocol/inspector/blob/main/clients/cli/README.md), select **Streamable HTTP**, enter the endpoint, and configure the bearer credential. Connect, list tools, run `world_status`, then search for a journal entry with `search_records`. Return to Foundry to open **Game Settings → Configure Settings → Module Settings → Foundry MCP → Open Change Log**.

The **Foundry MCP** folder in the Journal tab holds the Change Logs, receipt journals, and journals created by the acceptance and recovery scripts. The service files existing Change Logs and receipts there when it provisions the world. To file another new journal there explicitly, use `mcpJournalFolder: true` as a GM. Regular journal creation accepts the usual Foundry folder choice.

## Assets

- `browse_assets` lists folders and supported images for a Foundry Data folder. Continue with `nextOffset`. `search_assets` searches image filenames recursively, ignoring case. Keep the same folder and query when passing back `nextCursor`. A page can have zero matches and still have a cursor.
- `view_asset` opens an image by its relative Data path, such as `assets/town-map.webp`. The tool returns image content for clients that support MCP images. All three tools require Foundry’s **Browse Files** permission and use the Foundry File Picker. Supported formats are PNG, JPEG, GIF, and WebP. Images opened with `view_asset` can be up to 4 MiB.
- `start_asset_upload` takes a destination folder under `assets/mcp-managed` and a new `requestId`. Give the returned HTTPS link to the uploader. It expires after ten minutes and accepts one selection of up to 20 files, with 4 MiB per image and 40 MiB combined. The browser sends file bytes directly to the sidecar. The page and `request_status` report results per file, including duplicate names and unsupported formats. Confirmed files are retained if another file fails. Uploads require Foundry’s **Browse Files** and **Upload New Files** permissions.
- To move a managed image, call `preview_asset_move` with its source path and a destination folder. A GM can then pass the preview’s `confirmation` to `move_asset` with the same paths and a new `requestId`. Both tools check for collisions and references in the active world, including embedded document fields, HTML and wildcard token paths. Compendiums and other worlds aren't scanned. Reserve managed files for the configured world.

Confirmed uploads and moves go to the GM Change Log in the **Foundry MCP** Journal folder. The Linux Docker volume `test-assets` stores the files. The sidecar mounts the full volume at `ASSET_STORE_ROOT` and Foundry mounts only its `files` subdirectory at `Data/assets/mcp-managed`, read-only. The `stage` subdirectory holds private, temporary uploads. Back up the volume alongside Foundry and MCP state. If you already use the `assets/mcp-managed` path, choose a fresh deployment Data directory or migrate those files before mounting.

## Writes and recovery

- Use exact UUIDs from search results and the revision returned by `read_record`. A journal page edit can patch `text.content` while preserving its other fields.
- Give every write a new `requestId`. After a timeout use `request_status` or repeat the original call with the same ID and input. A confirmed step has a saved result. An unknown step needs reconciliation. A rejected or not-run step did not reach a confirmed mutation. Batch processing stops after the first failed or unresolved step.
- If a durable receipt confirms a write but later changes prevent direct readback of its original values, the Change Log identifies the sealed field values as planned. Replay returns outcome and currently visible target identifiers.
- Before deleting a record, present `preview_delete` to the operator and use its confirmation in `delete_record` after the operator approves. Re-preview if the impact changes. Confirmed deletions remain in the Change Log.
- If `world_status` says unavailable, open the configured PF2e world, confirm the module is enabled, and verify that the dedicated account can join. The service reopens a lost managed session when a later tool call needs it.
- A linked token's actor is the underlying world Actor. Use `tokenActor: true` with an unlinked token UUID for token-specific actor edits. Select an owned spellcasting entry when assigning a spell, then prepare a slot separately. A macro write stores its command.

## Development

Use Node 24 and pnpm 11.25.0. Run `pnpm install --frozen-lockfile`, `pnpm check`, and `pnpm test`. The tests exercise the SQLite ledger, authenticated HTTP tool discovery, and request recovery. The [acceptance checklist](ACCEPTANCE.md) records the live Foundry cases and how to repeat them.
