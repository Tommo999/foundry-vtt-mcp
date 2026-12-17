# Foundry VTT MCP

## Project introduction

Foundry VTT MCP connects an AI assistant to your existing Pathfinder 2e world in Foundry Virtual Tabletop. MCP stands for Model Context Protocol, the way the assistant discovers and uses the project’s tools. The service uses a dedicated Foundry account, and its permissions determine what the assistant can see and change.

- Find or create NPCs, write their backstories, and equip them from the world or a visible compendium.
- Search readable campaign journal pages for clues, names, and links to other visible pages.
- Organize journals, pages, and folders. Prepare scenes with tokens, lights, and other supported objects.
- Assign PF2e spells to compatible spellcasting entries and prepare them in specific slots.
- Browse, search, and view artwork. With shared storage and HTTPS configured, upload batches of images and move managed files.
- Preview deletions and image moves, undo recent record changes after a confirmed preview, check the outcome of interrupted requests, and review confirmed changes in the GM Change Log.
- Run reviewed Foundry script macros as a full Gamemaster, using the arguments the macro expects.

## Project status

The latest stable release is v0.4.0. The v2 development build adds campaign search, per-connection tool policy, and conflict-aware undo. The [acceptance record](ACCEPTANCE.md) lists the verified checks and the remaining gaps. Package and module metadata still report 0.4.0 until the v2 release is prepared. Optional managed OAuth and shared-storage artwork are verified in the disposable test world.

## Installation

You’ll need a running Pathfinder 2e world, permission to install modules, and Docker with Compose. The project was tested with Foundry 14.371 and Pathfinder 2e 8.7.2 in the disposable acceptance world. Core acceptance and read-only reconnect checks also passed on a live world running Foundry 14.371 and Pathfinder 2e 8.7.0. The quick-start runs the MCP service alongside your existing Foundry installation.

1. Download and extract `foundry-mcp-quickstart.zip` from the [latest GitHub release](https://github.com/Tommo999/foundry-vtt-mcp/releases/latest).
2. In Foundry Setup, open **Add-on Modules → Install Module** and paste the [Foundry MCP manifest URL](https://github.com/Tommo999/foundry-vtt-mcp/releases/latest/download/module.json) into **Manifest URL**. Install the module, enable it in your world, and create a dedicated Gamemaster account for the MCP service.
3. Copy `.env.example` to `.env`. Use the module’s **Copy MCP connection details** menu to get `FOUNDRY_URL`, `FOUNDRY_WORLD_ID`, and `FOUNDRY_USER_ID`. Set `FOUNDRY_PASSWORD` to the dedicated account’s Foundry access key.
4. Open a terminal in the extracted folder and run the two commands below. Docker pulls the public image automatically.

```console
docker compose up -d
docker compose exec mcp node service/admin.ts setup
```

The second command verifies the Foundry connection and prints the URL and authorization header for your MCP client. Select **Streamable HTTP** in the client, add the header, then try “Which Foundry world am I connected to?”

[Full installation instructions](quickstart/README.md) · [Troubleshooting, HTTPS, and shared artwork storage](docs/operations.md)

For optional remote connections approved from inside Foundry, see the [Managed MCP access guide](docs/managed-access.md). Each approved grant is independent and follows its own connection profile and tool policy. To limit a local identity or managed grant to the read-only preset or an allowlist, set `MCP_TOOL_POLICY` as described under [Tool permissions](docs/operations.md#tool-permissions).

## Tools

These are the prompts you can type into a connected AI assistant. For a task that spans several steps, the assistant may look up a record or preview a change before calling the tool shown.

### World, records, and spells

| Tool | What it does | Example prompt |
| --- | --- | --- |
| `world_status` | Checks the connection and identifies the active world, system, and account. | “Which Foundry world and account am I connected to?” |
| `search_records` | Finds visible world records and can search supported compendiums. | “Find a guard NPC in the world or a visible compendium.” |
| `read_record` | Reads a specific record and its visible children, such as an actor’s owned items. | “Open Ralph’s actor sheet and list his equipment.” |
| `search_campaign` | Searches readable journal pages visible to the connected account and returns matching pages with plain-text snippets and links to other visible pages. | “Search the campaign journals for the red dragon.” |
| `create_record` | Creates a record or copies a supported source, such as an item from a compendium. | “Create an NPC named Mara, a gatehouse guard with a short backstory.” |
| `patch_record` | Updates selected fields on an existing record. | “Update Mara’s backstory to mention her years on the river patrol.” |
| `preview_delete` | Shows the record and any children or dependencies affected by deletion. | “Show me what would be removed if I deleted the Old Watch journal.” |
| `delete_record` | Deletes the record after you confirm its preview. | “I’ve reviewed the preview. Delete the Old Watch journal.” |
| `reorder_journal_pages` | Sets the order of all pages in a journal. | “In Gatehouse Watch, put Overview first, Patrol Route second, and Roster last. Those are its three pages.” |
| `assign_spell` | Adds a spell to a compatible PF2e spellcasting entry. | “Assign Heal from the compendium to Mira’s divine spellcasting entry.” |
| `prepare_spell` | Prepares an assigned spell in a specific PF2e slot. | “Prepare Heal in Mira’s first rank-1 spell slot.” |
| `run_macro` | Runs a world script macro approved by a full Gamemaster. | “Run the approved Link NPC Strike macro to link Donny’s sword Strike to the sword in his inventory.” |

`search_campaign` builds a fresh in-memory index of journal pages visible to the connected account, runs one search, and stores nothing between calls. It searches world journal pages only, not compendiums, actors, items, scenes, or other record types. Queries are trimmed, must contain at least one letter or number, and can be up to 200 characters. Results default to 20 per page and accept up to 100. Indexing is bounded: local and managed GM connections read up to 500 pages per call, while delegated player sessions read up to 25. When a limit or truncation stops indexing, results still include available matches and set `coverage.complete` to `false` with the reason. The tool is read-only and included in the read-only preset, and it is available only when the connection also permits `search_records` and `read_record`.

### Artwork

| Tool | What it does | Example prompt |
| --- | --- | --- |
| `browse_assets` | Lists visible folders and supported images in a Foundry Data folder. | “Show me the folders and images under `assets/portraits`.” |
| `search_assets` | Searches visible folders and subfolders for matching image filenames. | “Find image files with ‘gatehouse’ in the filename.” |
| `view_asset` | Opens a PNG, JPEG, GIF, or WebP image up to 4 MiB in a client that supports image results. | “Show me `assets/maps/gatehouse.webp`.” |
| `start_asset_upload` | Creates a single-use HTTPS link for uploading up to 20 images to a managed folder. | “Give me an upload link for new portraits in `assets/mcp-managed/portraits`.” |
| `preview_asset_move` | Checks whether a managed image is referenced in the active world or its destination already exists. | “Can I move `assets/mcp-managed/drafts/gatehouse.webp` to `assets/mcp-managed/maps`? Show me the preview.” |
| `move_asset` | Moves a managed image after a GM confirms an eligible preview. | “Confirm the previewed move of `gatehouse.webp` to the managed maps folder.” |

Image uploads require HTTPS and shared managed storage. Image moves require shared managed storage and a GM account. [Artwork setup and limits](docs/operations.md#artwork)

### Batches and recovery

| Tool | What it does | Example prompt |
| --- | --- | --- |
| `write_batch` | Runs up to 20 supported record changes in order and stops at the first failed or unresolved step. | “Create three separate journals named Rumours, Patrols, and Contacts in one batch.” |
| `preview_undo` | Shows the inverse record changes for an earlier request and returns a sealed confirmation when the undo can run now. | “Preview undoing the edits from request `patch-mara-01`.” |
| `undo_change_set` | Applies a previewed undo after confirmation, using a new request ID. | “I reviewed the undo preview. Restore those records now.” |
| `request_status` | Reports the outcome of each step or file in an earlier request. | “The portrait upload was interrupted. Which files succeeded in request `upload-portraits-01`?” |

Undo restores only the changes recorded by one completed request for the same world and account. It can restore updated field values or delete a record that the request created when the record is still unchanged and has no children or dependencies. Record deletions, macro runs, executed operations, and other undo requests cannot be undone. A record edited outside the request, a missing record, or a changed permission blocks the undo. Both `preview_undo` and `undo_change_set` must be permitted for the connection; `preview_undo` is read-only, so the read-only preset includes it, while `undo_change_set` requires an explicit allowlist. Each inverse patch or delete runs as the connected Foundry account and requires the matching `patch_record` or `delete_record` tool, connection profile, and any current managed authorization. The sealed confirmation comes from a fresh preview, so changes after the preview require a new preview before retrying. Reuse the same undo request ID only to recover that exact undo after a disconnect. A partial undo has no resume: reusing its request ID only recovers the recorded outcome and does not run its remaining steps, so review the affected records before continuing.

## Contributions

Ideas, bug reports, documentation improvements, and code changes are welcome. Start with the [contribution guide](CONTRIBUTING.md) for local setup, testing, and what to include in a pull request.

The project code is available under the [MIT License](LICENSE).
