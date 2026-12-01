# Operations and tool guide

[Back to the README](../README.md) · [HTTPS](#switch-to-https) · [Tool guide](#tool-guide) · [Storage and maintenance](#storage-and-maintenance) · [Development](#development)

## Switch to HTTPS

Use HTTPS for browser uploads or to connect over a private network. The MCP service reads the certificate and private key from `mcp/tls.crt` and `mcp/tls.key` under your test data folder. Use a certificate trusted by the browser and the MCP client, issued for the hostname or IP address you will use in the connection URL.

### On the same computer

If you already have a trusted certificate for `localhost`, place the two files in the `mcp` folder. For a local development certificate, install `mkcert`, open a terminal in that folder, and run these commands. [mkcert installation and usage](https://github.com/FiloSottile/mkcert#readme)

```console
mkcert -install
mkcert -cert-file tls.crt -key-file tls.key localhost 127.0.0.1
```

Change `MCP_LOCAL_HTTP=1` to `MCP_LOCAL_HTTP=0` in the project’s `.env`. Keep the MCP service bound to `127.0.0.1`. From the project folder, apply the settings.

```console
docker compose --profile mcp up -d --build
```

Connect to `https://localhost:18443/mcp` using your existing MCP token. If a Node-based client such as MCP Inspector does not trust your private certificate authority, set `NODE_EXTRA_CA_CERTS` to the path to that authority’s PEM certificate before launching the client. For mkcert, the certificate is `rootCA.pem` in the folder reported by `mkcert -CAROOT`. [MCP Inspector’s Node.js settings](https://github.com/modelcontextprotocol/inspector/blob/main/docs/environment-variables.md#nodejs-variables)

### From another computer

Use the server’s LAN or VPN hostname or IP, make sure the connection address matches the certificate, and keep the endpoint on the private network. In the project’s `.env`, set the following values to match your network.

```dotenv
MCP_LOCAL_HTTP=0
MCP_BIND_IP=192.168.1.20
MCP_ALLOWED_HOSTS=foundry-test.example.internal:18443
```

In this example, the hostname resolves to `192.168.1.20` and clients connect to `https://foundry-test.example.internal:18443/mcp`. If your client sends an Origin header, add the exact origin to `MCP_ALLOWED_ORIGINS`. Apply the configuration with the Compose command above and connect with the same token.

## Tool guide

### World records

| Task | Tools |
| --- | --- |
| Confirm the connected world and account | `world_status` |
| Find and inspect visible world records | `search_records`, `read_record` |
| Create or make targeted edits | `create_record`, `patch_record` |
| Preview and confirm a deletion | `preview_delete`, `delete_record` |
| Reorder a journal’s pages | `reorder_journal_pages` |
| Assign and prepare PF2e spells | `assign_spell`, `prepare_spell` |
| Submit related record changes and check outcomes | `write_batch`, `request_status` |

For a first tool call in MCP Inspector, use `search_records` with this input to list up to ten visible journal entries.

```json
{
  "family": "journal",
  "limit": 10
}
```

- Use the record’s exact Foundry identifier (`uuid`) from search results and a fresh `revision` from `read_record` when editing. For example, patch `text.content` to edit a journal page without replacing its other fields.
- A linked token uses its base actor. Pass an unlinked token’s UUID with `tokenActor: true` to edit that token’s individual actor. Limited accounts may need ownership to discover a token because the managed browser runs with Foundry’s **No Canvas** setting.
- Choose an owned, compatible spellcasting entry first, then prepare a slot in a separate call. Macro tools store the macro’s command for use in Foundry.
- Use `mcpJournalFolder: true` when a GM wants to put a new journal in the **Foundry MCP** folder. Project change logs, write receipts, and managed verification journals are filed there.

### Artwork

- **Find and preview.** Use `browse_assets` to list a folder and `search_assets` to find filenames, including in subfolders. Pass back `nextOffset` for browsing or `nextCursor` for searching. A page of search results can be empty and still have a cursor. Use `view_asset` to open an image up to 4 MiB. All three tools require Foundry’s **Browse Files** permission.
- **Upload.** Use `start_asset_upload` with a destination under `assets/mcp-managed` and a new `requestId`. Open its single-use HTTPS link within ten minutes and select up to 20 PNG, JPEG, GIF, or WebP files, with limits of 4 MiB per file and 40 MiB total. Successful uploads are retained when other files in the batch fail. Check the browser results or call `request_status`. Uploading requires **Browse Files** and **Upload New Files**.
- **Move.** A GM uses `preview_asset_move` to check a managed image and its destination, then uses the returned confirmation with `move_asset`. The tools check for existing destination files and references in the active world, including embedded fields, HTML, and wildcard token paths. Keep managed files dedicated to that world because the scan covers its active documents and excludes compendiums and other worlds.

### Review and recover writes

- Give each new write a unique `requestId`. If the connection drops, call `request_status` with the original ID or repeat the exact original request with that ID.
- A `confirmed` result has a saved outcome. An `unknown` result is still being reconciled. A `rejected` or `not_run` result has no confirmed mutation. Record batches stop at the first failed or unresolved step. Image batches report each file separately.
- If a saved record receipt confirms a write and a later edit prevents readback of the original values, the Change Log identifies those values as planned. A replay returns the saved outcome and any currently visible target identifiers.
- For a deletion, review the records listed by `preview_delete` before confirming with `delete_record`. Preview again if the affected records have changed.

## Storage and maintenance

- **Host data folder.** `TEST_DATA_ROOT` points to the folder you created. It holds the Foundry installer cache, regular Foundry data, MCP service state, and managed browser sessions. Keep it private. The MCP state and browser data contain credentials.
- **Docker volumes.** Docker manages persistent volumes for configuration, worlds, PF2e system data, and managed artwork. This also lets Foundry use Linux file locking on hosts where the data drive uses exFAT. Back up the volumes alongside the host data folder.
- **Managed artwork.** The sidecar mounts `test-assets` at `ASSET_STORE_ROOT`. Foundry sees its `files` subdirectory as the read-only `Data/assets/mcp-managed` folder. Temporary uploads stay in the separate `stage` directory. If an existing deployment already has files at that Foundry path, migrate them before attaching the managed volume.
- **Account maintenance.** Add one entry in `identities.json` per dedicated Foundry account. Use a limited account when you want to test its permissions. Set `auditGm: true` on the designated managed GM for that world. Restart the MCP service after editing identities. Revoke a user’s MCP tokens with `docker compose exec mcp node service/admin.ts revoke WORLD_ID USER_ID`.
- **Other deployments.** To install the in-world module manually, copy the contents of `module/` into `Data/modules/foundry-mcp` under the Foundry user data directory. The MCP service and its storage still need to be configured.

## Development

The MCP service is in [`service/`](../service), and the module that runs inside Foundry is in [`module/`](../module). Use Node 24 and pnpm 11.25.0 for work outside Docker.

```console
pnpm install --frozen-lockfile
pnpm check
pnpm test
```

The [acceptance checklist](../ACCEPTANCE.md) records live Foundry checks and how to repeat them.
