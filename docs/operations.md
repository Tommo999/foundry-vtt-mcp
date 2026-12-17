# Operations and tool guide

[Back to the README](../README.md) · [Troubleshooting](#troubleshooting) · [HTTPS](#switch-to-https) · [Tool guide](#tool-guide) · [Script macros](#script-macros) · [Tool permissions](#tool-permissions) · [Storage and maintenance](#storage-and-maintenance) · [Development](#development)

## Troubleshooting

| What you see | What to check |
| --- | --- |
| Docker cannot reach the engine | Start Docker Desktop or Docker Engine and run `docker compose ps`. |
| Docker cannot pull the image | Check that Docker can reach `ghcr.io` and that your quick-start bundle is from a published release. |
| The MCP service cannot reach Foundry | Use the URL the container can reach, including Foundry's port and any path prefix. Check the [platform examples](../quickstart/README.md#2-fill-in-env). |
| Foundry rejects the sign-in | Recopy the world and user IDs. Verify the dedicated account’s access key in `.env`, then rerun `docker compose up -d`. |
| The MCP service reports `WORLD_UNAVAILABLE` after Foundry restarts | Confirm the expected world is active and the Foundry MCP module is enabled. For the felddy Docker image, set `FOUNDRY_WORLD` to the world ID and `restart: unless-stopped` in the durable Compose configuration. If `CONTAINER_PRESERVE_CONFIG=true`, also verify the preserved Foundry configuration selects that world. After startup, a read-only `world_status` call may clear a disconnected browser session; call it again to verify reconnection. Do not replay uncertain writes; use their original `request_status`. Docker must itself start after a host reboot. |
| Foundry login is slower than the ready timeout | Set `FOUNDRY_READY_TIMEOUT_MS` in the service environment to a whole number of milliseconds from `1` to `300000`, then restart the service. It defaults to `30000` and applies to the join account selector, the redirect to `/game`, and the wait for the world and MCP module. A missing account selector reports different guidance from an account missing from the selector. A timed-out sign-in is not retried automatically. |
| The MCP client returns `401` | In the client’s HTTP header settings, enter `Authorization` with the value `Bearer YOUR_MCP_TOKEN` from the setup command. |

## Switch to HTTPS

Run the [quick-start](../quickstart/README.md) first and keep the issued token. Use HTTPS for browser uploads or to connect over a private network. The MCP service reads the certificate and key from its state directory. Use a certificate trusted by the browser and MCP client, issued for the hostname or IP address in the connection URL.

### On the same computer

Put `tls.crt` and `tls.key` beside the quick-start `compose.yaml`. For a local development certificate, install `mkcert` and run these commands in that folder. [mkcert installation and usage](https://github.com/FiloSottile/mkcert#readme)

```console
mkcert -install
mkcert -cert-file tls.crt -key-file tls.key localhost 127.0.0.1
```

Save this override as `compose.https.yaml`.

```yaml
services:
  mcp:
    environment:
      MCP_LOCAL_HTTP: "0"
    volumes:
      - ./tls.crt:/state/tls.crt:ro
      - ./tls.key:/state/tls.key:ro
```

Apply the settings and use the same file arguments for subsequent Compose commands. If you already use the Linux loopback override, include `-f compose.linux-local.yaml` before the HTTPS override.

```console
docker compose -f compose.yaml -f compose.https.yaml up -d
```

Connect to `https://localhost:18443/mcp` using your existing MCP token. If a Node-based client such as MCP Inspector does not trust your private certificate authority, set `NODE_EXTRA_CA_CERTS` to the path to that authority’s PEM certificate before launching the client. For mkcert, the certificate is `rootCA.pem` in the folder reported by `mkcert -CAROOT`. [MCP Inspector’s Node.js settings](https://github.com/modelcontextprotocol/inspector/blob/main/docs/environment-variables.md#nodejs-variables)

### From another computer

Use a trusted certificate for the server’s LAN or VPN hostname. In the HTTPS override, set `MCP_BIND_IP` to the LAN or VPN address and `MCP_ALLOWED_HOSTS` to the exact client-facing host and port. With bridge networking, override the port publication as shown below. Replace the example IP and hostname with your own.

```yaml
services:
  mcp:
    environment:
      MCP_LOCAL_HTTP: "0"
      MCP_BIND_IP: 192.168.1.20
      MCP_ALLOWED_HOSTS: "foundry.example.internal:18443"
    ports: !override
      - "192.168.1.20:18443:18443"
    volumes:
      - ./tls.crt:/state/tls.crt:ro
      - ./tls.key:/state/tls.key:ro
```

With Linux host networking, omit the `ports` block and set `MCP_LISTEN_ADDRESS` to the LAN or VPN IP. If your client sends an Origin header, add its exact origin to `MCP_ALLOWED_ORIGINS`. Apply the override and connect to `https://foundry.example.internal:18443/mcp` with the same token. If you changed `MCP_CONNECT_PORT`, use that port throughout.

## Tool guide

### World records

| Task | Tools |
| --- | --- |
| Confirm the connected world and account | `world_status` |
| Find and inspect visible world records | `search_records`, `read_record` |
| Search visible journal pages for campaign knowledge | `search_campaign` |
| Create or make targeted edits | `create_record`, `patch_record` |
| Preview and confirm a deletion | `preview_delete`, `delete_record` |
| Reorder a journal’s pages | `reorder_journal_pages` |
| Assign and prepare PF2e spells | `assign_spell`, `prepare_spell` |
| Run a reviewed Foundry script | `run_macro` |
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
- Choose an owned, compatible spellcasting entry first, then prepare a slot in a separate call. Use [Macro Approvals](#script-macros) before running a script through MCP.

### Campaign search

`search_campaign` builds a fresh in-memory full-text index of journal pages visible to the connected Foundry account, runs one search, and discards the index. Nothing is cached or saved between calls.

- **Sources.** It indexes world journal pages that the account can see and read, using the same visibility as `search_records` and `read_record`. Pages or sections the account cannot read are skipped, including unrevealed secret sections for players. Script, style, comment, and template text is not indexed. It does not search compendiums, actors, items, scenes, or other record types. Each hit includes a plain-text snippet and explicit journal-page UUID links only to other pages in the same visible index.
- **Query and result limits.** The query is trimmed, must contain at least one letter or number, and can be up to 200 characters. Empty, blank, or punctuation-only searches are rejected before indexing or authorization. `limit` defaults to 20 and accepts 1 to 100; `offset` is a non-negative result offset. Snippets are up to 240 characters.
- **Indexing limits and partial coverage.** Each call performs at most 20 search calls and 500 page reads, indexes at most 20,000 characters per page and 1,000,000 characters total, and keeps at most 32 relationships per page and 2,000 total. A delegated player session lowers the read budget to 25 pages so the browser link receives bounded sequential work. When any limit, truncation, unreadable page, or stalled pagination stops indexing, the response still returns available matches and sets `coverage.complete` to `false` with one or more reasons. Each hit also sets `truncated` when its indexed text was cut.

### Script macros

In Foundry, sign in as a full Gamemaster and open **Game Settings → Configure Settings → Module Settings → Foundry MCP → Open Macro Approvals**. Select a world script macro, review its code, and click **Approve this version**. The connected MCP account must also be a full Gamemaster. Foundry's native macro permissions still apply. Review and approve the current version after a script edit. Use **Revoke approval** to withdraw MCP access.

Call `run_macro` with the macro's exact `macroUuid` and a new `requestId`. The optional `args` object supplies named JSON arguments, just like a Foundry script reads `scope.weaponUuid`. Use custom JavaScript identifier names. Foundry supplies reserved names such as `actor` and `token`. Arguments can total up to 16 KiB. Use explicit record UUIDs for workflows that run with No Canvas.

The result reports whether Foundry completed the macro. A JSON return value up to 16 KiB appears as `macroOutcome.value`. For unsupported or larger return values the tool reports `outputOmitted`. The GM Change Log records the macro UUID, approved version, connected account, and request ID. Read affected records when you need to validate the script's changes. If a script fails after invocation or the connection drops, use `request_status` with its original ID. A run without a completion receipt can remain `unknown`. Check the world for partial changes before starting a new request.

#### Example macro for linking an NPC Strike

Create a world script macro named **Link NPC Strike** and paste the following example. Pass the NPC's UUID and the UUIDs of the Strike and weapon already on that actor. If the Strike already points to a different weapon, review that link in Foundry before changing it.

```js
const { actorUuid, strikeUuid, weaponUuid } = scope;
if (![actorUuid, strikeUuid, weaponUuid].every(id => typeof id === "string")) {
  throw new Error("Supply the NPC, Strike, and inventory weapon UUIDs.");
}
const [npc, strike, weapon] = await Promise.all([actorUuid, strikeUuid, weaponUuid].map(id => fromUuid(id)));
if (npc?.documentName !== "Actor" || npc.type !== "npc" ||
    strike?.type !== "melee" || strike.system.action !== "strike" || strike.parent?.uuid !== npc.uuid ||
    weapon?.type !== "weapon" || weapon.parent?.uuid !== npc.uuid) {
  throw new Error("The Strike and inventory weapon must belong to the specified NPC.");
}
const existing = strike.getFlag("pf2e", "linkedWeapon");
if (existing && existing !== weapon.id) throw new Error("The Strike already points to a different weapon.");
if (existing !== weapon.id) await strike.setFlag("pf2e", "linkedWeapon", weapon.id);
if (npc.items.get(strike.id)?.linkedWeapon?.uuid !== weapon.uuid) {
  throw new Error("PF2e did not resolve the Strike to the selected weapon.");
}
return { actorUuid: npc.uuid, strikeUuid: strike.uuid, weaponUuid: weapon.uuid };
```

After approval, try “Link Donny’s sword Strike to the sword in his inventory with the approved Link NPC Strike macro, and show me which weapon it linked.”
- Use `mcpJournalFolder: true` when a GM wants to put a new journal in the **Foundry MCP** folder. Project change logs, write receipts, and managed verification journals are filed there.

### Artwork

- **Find and preview.** Use `browse_assets` to list a folder and `search_assets` to find filenames, including in subfolders. Pass back `nextOffset` for browsing or `nextCursor` for searching. A page of search results can be empty and still have a cursor. Use `view_asset` to open an image up to 4 MiB. All three tools require Foundry’s **Browse Files** permission.
- **Upload.** Use `start_asset_upload` with a destination under `assets/mcp-managed` and a new `requestId`. Open its single-use HTTPS link within ten minutes and select up to 20 PNG, JPEG, GIF, or WebP files, with limits of 4 MiB per file and 40 MiB total. Successful uploads are retained when other files in the batch fail. Check the browser results or call `request_status`. Uploading requires **Browse Files** and **Upload New Files**.
- **Move.** A GM uses `preview_asset_move` to check a managed image and its destination, then uses the returned confirmation with `move_asset`. The tools check for existing destination files and references in the active world, including embedded fields, HTML, and wildcard token paths. Keep managed files dedicated to that world because the scan covers its active documents and excludes compendiums and other worlds.

### Review and recover writes

- Give each new write a unique `requestId`. If the connection drops, call `request_status` with the original ID or repeat the exact original request with that ID.
- A `confirmed` result has a saved outcome. An `unknown` result is still being reconciled. A `rejected` or `not_run` result has no confirmed mutation. Record batches stop at the first failed or unresolved step. Image batches report each file separately.
- If a saved record receipt confirms a write and a later edit prevents readback of the original values, the Change Log identifies those values as planned. A replay returns the saved outcome and any currently visible target identifiers.
- If a record receipt is missing or its journal is unreachable or unprovisioned, reconciliation can confirm a write from current state; otherwise it remains `unknown` with `RECEIPT_MISSING` (or a transport error). It checks each step's target and changed fields, and for deletes that all affected records are gone—not unrelated siblings or children. Matching state cannot prove who made the change.
- For a deletion, review the records listed by `preview_delete` before confirming with `delete_record`. Preview again if the affected records have changed.
- Undo uses a read-only preview (`preview_undo`) and a separate write (`undo_change_set`). Both tools must be permitted for the connection. For explicit allowlists, also permit each inverse operation the undo may need: `patch_record` for restoring recorded field values and `delete_record` for removing a created record. The service checks tool policy and current managed authorization for every inverse operation before committing.
- A partial undo cannot be resumed. If an undo stops after some steps, reusing its request ID recovers only that request's recorded outcome and leaves unrun steps unrun. Review the affected records before making further changes, and use a fresh preview for any remaining changes that are still eligible.

## Tool permissions

Set `MCP_TOOL_POLICY` in the service environment when a deployment needs narrower MCP connections. When the variable is unset or empty, every connection keeps the existing tool set and capabilities. When it is set, the service reads it for each authenticated MCP request and applies the matching rule to that connection.

A policy entry can only remove tools. It never adds a tool that the connection profile lacks. Asset tools stay unavailable on a managed connection without `MCP_MANAGED_ASSET_STORE_ROOT` or to a player grant. `run_macro` stays unavailable on every managed connection.

The JSON object contains an `identities` array. Each entry names one exact `worldId` and `userId`, then sets either the `read-only` preset or an allowlist of tool names. A connection that no entry names keeps its existing tools. An entry with an empty `tools` array removes every tool for that identity.

```json
{
  "identities": [
    { "worldId": "my-world", "userId": "FoundryGMUser001", "preset": "read-only" },
    { "worldId": "my-world", "userId": "Assistant00000001", "tools": ["world_status", "search_records", "read_record"] }
  ]
}
```

- **Local connections.** `worldId` and `userId` come from the identity in `identities.json` or the `FOUNDRY_WORLD_ID` and `FOUNDRY_USER_ID` variables. Each bearer token maps to that pair.
- **Managed connections.** `worldId` is the managed Foundry world ID. `userId` is the grant ID stored in `managed-access.sqlite` in the managed state directory, not the approving Foundry user ID. Each grant matches its own entry, so a rule for one grant never applies to another grant. Managed grants still follow the [managed access](managed-access.md) profile rules.
- **Independent grants.** Every managed grant is a separate identity with its own policy entry, even when the same Foundry user approved multiple grants or several grants belong to one client. A rule for one grant never restricts another grant. Local identities are keyed separately by world and configured user.
- **Read-only preset.** The `read-only` preset allows `world_status`, `search_records`, `read_record`, `search_campaign`, `preview_delete`, `preview_undo`, `request_status`, and the asset read tools `view_asset`, `browse_assets`, `search_assets`, and `preview_asset_move` when the connection profile allows assets. `search_campaign` also requires `search_records` and `read_record` to be permitted. The preset excludes every write tool, including `undo_change_set`.
- **Explicit allowlists.** The `tools` list accepts only tool names that this service release provides. `search_campaign` is exposed only when `search_records` and `read_record` are also permitted. List the tool for each write operation that you want to allow. To use `write_batch`, list `write_batch` and every operation tool that its steps may use, such as `create_record` or `patch_record`. The service rejects the whole batch before any write when a step uses a denied operation. To undo, list `preview_undo`, `undo_change_set`, and each inverse operation tool it may need: `patch_record` for restored fields and `delete_record` for removing a created record. The service rejects a denied tool before authorization, and `undo_change_set` checks every inverse operation before committing.
- **Macros.** Omitting `run_macro` removes macro execution for a local connection. Managed connections never expose `run_macro`, and `write_batch` cannot carry `run_macro` or an unknown operation.
- **Invalid configuration.** A value that is not valid JSON, has unknown keys or tool names, repeats an identity or tool name, or combines `preset` with `tools` disables every MCP tool for every connection and logs an error. Fix `MCP_TOOL_POLICY` and restart the service to apply the change.

## Storage and maintenance

- **MCP state.** The quick-start stores tokens, request results, and change records in its named Docker volume at `/state`. Back up the volume and keep `.env` private. Use `docker compose stop` to stop the service and preserve its state.
- **Managed artwork.** For a Linux deployment where both services can share a volume, create `files` and a private `stage` directory on the same filesystem. Mount the volume into the MCP service, set `ASSET_STORE_ROOT` to its mount path, and mount only the `files` subdirectory into Foundry as read-only `Data/assets/mcp-managed`. Migrate any existing files at that Foundry path before attaching the volume. Uploading also requires HTTPS. Use Foundry’s native File Picker to manage files on a server whose storage you cannot share.
- **Account maintenance.** Set a new password in `.env` and recreate the quick-start container with `docker compose up -d`. Revoke a user's MCP tokens with `docker compose exec mcp node service/admin.ts revoke WORLD_ID USER_ID`. You can still configure more than one managed account with `identities.json` in an advanced deployment. See the [maintainer configuration example](maintainer-testing.md).

## Development

The MCP service is in [`service/`](../service), and the module that runs inside Foundry is in [`module/`](../module). Use Node 24 and pnpm 11.25.0 for work outside Docker.

```console
pnpm install --frozen-lockfile
pnpm check
pnpm test
```

The [acceptance checklist](../ACCEPTANCE.md) records live Foundry checks and how to repeat them.
