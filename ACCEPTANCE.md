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

## Verification to date

- Foundry 14.371 starts on the isolated local Docker project and reaches its license screen.
- Unit coverage uses a simulated Foundry backend for transaction results and disconnects. Live world coverage requires activation and completion of the checklist above.
