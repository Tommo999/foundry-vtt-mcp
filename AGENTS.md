# Foundry VTT MCP

MCP bridge between an MCP client and a Foundry VTT Pathfinder 2e world. A TypeScript
service exposes tools; a Foundry module executes them inside the connected account's
permissions. Destructive operations have previews, and request tracking recovers
interrupted writes.

- Repository: https://github.com/Tommo999/foundry-vtt-mcp (public)
- Release: v0.4.0 — baseline Foundry 14.371, PF2e 8.7.2
- Status (14 Dec 2026): 45 tests passing, receipt-loss recovery and player-delegated
  managed access verified against the disposable world. Live deployment runs as the
  `foundry-mcp` Compose stack, separate from the `foundry` stack, with managed OAuth
  still disabled.

## Layout

- `service/` — TypeScript MCP service (server, admin, tool handlers, tests)
- `module/` — Foundry add-on (`.mjs` files: foundry-mcp, world, assets, managed-access, player-link)
- `quickstart/` — published distribution files for users
- `docs/` — operations, managed-access, maintainer-testing
- `test/`, `scripts/` — harnesses and verification scripts
- `ACCEPTANCE.md`, `CONTRIBUTING.md`, `compose.yaml`, `Dockerfile`

## Commands

Node 24+ required. pnpm 11.25.0 is the documented package manager, but pnpm and
corepack are not on PATH on this machine — run `npx pnpm@11.25.0 <cmd>` or install
pnpm globally. A local Node 24 toolchain works too; on Windows call `pnpm.cmd`, since
the PowerShell execution policy blocks `pnpm.ps1`.

```sh
pnpm install --frozen-lockfile
pnpm check    # tsc --noEmit + node --check on module/*.mjs
pnpm test     # node --test (45 tests, ~7s)
pnpm start    # service/server.ts
```

## Rules

- `.env` holds live credentials and is gitignored. Never print, copy, or commit it.
- Treat the live world as production: read-only unless the user asks for a change.
  Exercise changes in the disposable world (port 18000) first.
- Deployment files live on the Docker host at `%LOCALAPPDATA%\FoundryMcp\compose.yaml`;
  `docs/operations.md` describes the stack.
- Use `world_status` as the first connection check after any deployment change.

## Open work

- Managed OAuth ships in v0.4.0 but is still off in the live deployment. Enabling it
  needs a public HTTPS endpoint, a dedicated executor account and a separate approver;
  verify it against the connected world and account before relying on it.
- Player delegation is implemented behind the managed listener: the player approves in
  their own session and each call executes in that browser tab, so Foundry's own
  permissions are the enforcement. The tab must stay open, and macros and asset tools
  are withheld. Verified against the disposable world; not yet enabled live.
- Release acceptance across every content and permission variant remains open
  (`ACCEPTANCE.md`). Start deployment or permission changes in the disposable world,
  then verify the affected tool against the connected world and account.
