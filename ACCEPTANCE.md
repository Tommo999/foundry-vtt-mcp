# Foundry MCP acceptance

Deployment target is Foundry core 14.371, PF2e 8.7.2, and an external MCP Inspector on a second computer. Record the Inspector version and note whether its connection used the LAN or VPN. Run content tests in a disposable world because the checks deliberately delete the test content.

| Check | Expected result |
| --- | --- |
| Journal milestone | Discover the tools remotely, identify the world, select a page by UUID, patch its text, and reopen Foundry. The edited text and one corresponding Change Log entry persist. |
| Encounter preparation | Search for an NPC, add an owned item from a world or compendium source, and create a new map with two tokens. The NPC sheet shows the item, both tokens use the right actor, and the original scene remains active. |
| Same-name actors | Search returns two UUIDs for the same name. Patch the selected actor and verify the other actor's editable values. |
| Scene deletion | Preview a removable scene with multiple kinds of placeables. Deny the limited user, then confirm as GM. The shared asset and source actors remain usable. The deleted scene and affected placeables remain identifiable in the log. |
| CRUD | Search, read, create, patch, and delete journal entries and pages, actors, world items and spells, owned items and spells, macros, scenes, tokens, and placeables. Check folders and page reordering. Verify the data again after reload. |
| PF2e | Assign a spell to an actor's compatible casting entry, then prepare one slot separately. Equip an item or change an effect and compare calculated sheet statistics. Edit an unlinked token's actor and inspect the unchanged base actor. |
| Permissions | Exercise a player-visible record and a hidden record through search and UUID lookup. Deny an unauthorized write by the limited user. Confirm the limited user cannot open the Change Log. |
| Stale update | Read a record, change it directly in Foundry, then send a patch using the old revision. Verify the later native edit still appears in Foundry. |
| Replay and interruption | Retry an acknowledged request and retry after losing a response just after commit. Interrupt a batch after one committed step. Check the persisted results against the Change Log and verify one audit entry per change after restart. |
| Side effects | Confirm a macro edit does not execute its command. Copy from a live compendium and re-read both the original and the copy. |
| Macro execution | Approve the Link NPC Strike example, select one of two weapons on the same NPC, and verify the exact link and one Change Log entry. Edit and revoke the approval and check that each blocks a new run. Deny Assistant GM and player requests. Replay with the same request ID and test loss before and after the completion receipt. |
| Receipt loss | Run `node scripts/verify-receipt-loss.ts` against the disposable world: matching state confirms once; a later edit remains unknown. |

## Verification to date

- Foundry 14.371 and PF2e 8.7.2 are running in the licensed `mcp-disposable` world on Docker Compose project `foundry-mcp-test`.
- MCP Inspector 2.17.0 identified the live world over loopback HTTPS. The independent MCP SDK client discovered the tools and confirmed a journal page edit with its sibling unchanged, replay of the same request ID, and rejection of a stale revision.
- MCP Inspector 2.17.0 connected from the host to the private Ethernet HTTPS endpoint and identified the same disposable world. A physical second-computer run is pending.
- The MCP endpoint reported the configured world unavailable while the test Foundry container was stopped. It reconnected after the container started with the disposable world configured as the default.
- The SDK client verified page reordering, select-by-UUID with duplicate actor names, owned equipment and compendium copies, assignment before slot preparation, macro edit behavior, inactive scene artwork, token movement and synthetic actor scope, and scene deletion with child IDs while preserving source actors and the original active scene.
- A native limited user authenticated successfully. Searches and UUID reads withheld hidden journal records, Foundry denied a journal creation, and the credentials could not read another user's request outcome.
- A real Foundry batch committed while the test harness discarded its success response. A later native edit changed the first page, and the next batch step stayed untouched. After reopening the SQLite ledger, the service confirmed the write from its sealed receipt and published exactly one audit entry. The registered GM Change Log rendered both that entry and the original journal edit after a Foundry browser reload.
- Unit coverage exercises the ledger, a simulated interrupted transaction, and actual HTTP tool discovery and authentication. Release acceptance across every content and permission variant remains open.
- The disposable asset workflow uploaded a mixed batch through the HTTPS browser page, rejected reuse of the link, and verified that a limited user could neither upload nor preview a move. The GM browsed and searched the mounted files with pagination, opened an image with a space in its name, and moved it only after removing the journal reference. The old path stopped resolving, the new path opened in Foundry, and replay returned the original confirmed move.
- The documented macro linked the chosen weapon among two NPC items. A full GM approved it through the Foundry panel, and the MCP denied Player and Assistant GM runs. A lost response after the completion receipt recovered through `request_status`. A script that wrote a change and then threw stayed unknown and ran only once. Editing and revoking approval each blocked new runs.
- The live receipt-loss check (`scripts/verify-receipt-loss.ts`) deleted a committed receipt page and confirmed the sealed plan from matching state with one Change Log entry and idempotent replay; a deliberately divergent document stayed `unknown` with `RECEIPT_MISSING`.
- The live player check (`scripts/verify-player-access.mjs`) paired an `mcp:player` client, approved it in the limited user's own Foundry session, and executed through that browser tab: an observer journal was readable, a none-owned journal was absent from search and `NOT_FOUND` on read, an unowned write was rejected without changing the record, GM and asset tools were not registered, and revocation returned 401. The managed GM flow was re-run after fixing an undefined SQLite bind in the grant polling loop.

MCP writes are serialized. Stale updates are checked when a write is planned and re-checked inside the module immediately before the write, so a native change made before dispatch or during planning is rejected. The module's atomic `modifyBatch` has no compare-and-set argument, so a native edit landing between that final re-check and Foundry's commit can still be overwritten; closing that interval needs a server-side conditional write that Foundry does not expose. Each in-world receipt journal grants its configured writer native ownership; if a receipt is missing or its journal is unreachable or unprovisioned, matching current state can confirm the sealed plan, but divergent state remains unresolved. Recovery checks each step's target and changed fields, plus all affected records for deletes, not unrelated siblings or children.

## Repeat the live checks

Set up the [maintainer test stack](docs/maintainer-testing.md) before running the disposable-world checks below.

Run `pnpm verify:journal-filing` on the Docker host to deploy only the disposable stack’s MCP sidecar and verify both managed and ordinary journal placement. Use the stack’s published endpoint, an existing GM token, and the usual TLS environment. The command checks readiness, deletes its own empty fixtures after previewing them, and emits one JSON summary with elapsed time and request IDs. Use `pnpm --silent verify:journal-filing` to omit pnpm’s command banner, or add `--verbose` for deployment and failure details.

Look up PF2e templates in the installed compendium first. Consult the primary rules or API source when the live records leave a question open.

Set `FOUNDRY_MCP_TOKEN` from the disposable world's managed GM and `NODE_EXTRA_CA_CERTS` if the test endpoint uses a private certificate. Run `node scripts/acceptance.ts` against `FOUNDRY_MCP_ENDPOINT`, which defaults to loopback HTTPS. Set `FOUNDRY_MCP_TEST_ARTWORK` to an existing Data path to check artwork persistence. Set `FOUNDRY_MCP_ACCEPTANCE_MODE=journal` to exercise just the journal milestone.

Run `node scripts/verify-foundry.ts` to inject a lost acknowledgement after a real Foundry commit. The script reopens its SQLite ledger, reconciles the receipt, and renders the Foundry Change Log after a browser reload. It uses a separate reviewing GM session on the disposable world. Set `FOUNDRY_TEST_BROWSER` to an installed Chromium executable if Playwright's bundled browser is unavailable. You can also set `FOUNDRY_TEST_JOURNAL_REQUEST` and `FOUNDRY_TEST_JOURNAL_UUID` to the matching values emitted by the journal acceptance run.

Run `node scripts/verify-assets.ts` against the disposable HTTPS endpoint with the same GM token, TLS settings and Chromium executable. Set `FOUNDRY_TEST_PLAYER_TOKEN` to include permission checks. For a self-signed test certificate, set `FOUNDRY_TEST_SELF_SIGNED=1` for the test browser. The script removes its journal fixture and reports the path of its small verification images.

Run `node scripts/verify-macros.ts` against the disposable world with the same GM token, TLS settings, reviewing GM and Chromium executable used above. Use `FOUNDRY_TEST_PLAYER_TOKEN` for the dedicated limited account. The script briefly changes that test account from Player to Assistant GM and restores the original role. It reads the Strike macro from the operations guide, runs it through the approval panel and MCP, simulates a dropped response, and removes its fixtures.
