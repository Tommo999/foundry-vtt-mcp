# Foundry VTT MCP

MCP bridge between an MCP client and a Foundry VTT Pathfinder 2e world. A TypeScript
service exposes tools; a Foundry module executes them inside the connected account's
permissions. Destructive operations have previews, and request tracking recovers
interrupted writes.

- Repository: https://github.com/Tommo999/foundry-vtt-mcp (public)
- Release: v2.0.0 is prepared on `v2/capability-registry` for `main`. Baseline Foundry
  14.371, PF2e 8.7.2. `package.json` and `module/module.json` report 2.0.0.
- Status (17 Dec 2026): `node --test` passes 124 tests and `pnpm check` succeeds. Optional
  disposable suites (managed authority, OAuth, player delegation, receipt loss,
  shared-volume artwork, macros) passed at `efab431` on Foundry 14.371 with PF2e 8.7.2.
  Live-world core acceptance and read-only post-restart reconnection pass on Foundry
  14.371 with PF2e 8.7.0. Glimmerkeep runs the `glimmerkeep-mcp` Compose stack, separate
  from its Foundry service in `my-vtt`, with managed OAuth, player delegation, and shared artwork
  still disabled. See `ACCEPTANCE.md` for the covered scopes and remaining checks.

## Layout

- `service/` — TypeScript MCP service (server, admin, tool handlers, tests)
- `module/` — Foundry add-on (`.mjs` files: foundry-mcp, world, command-contract, generic-adapter, pf2e-adapter, assets, managed-access, player-link)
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
pnpm test     # node --test (124 tests)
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

- Publish v2.0.0. The version metadata and quick-start image tag are set on
  `v2/capability-registry`. Merge it to `main`, then run the Quick-start release workflow
  from `main` with version `v2.0.0` and publish the verified draft as **latest**. Until
  that publishes, v0.4.0 remains the latest published release. See
  `docs/maintainer-testing.md`.
- Managed OAuth ships in v0.4.0 but is still off in the live deployment. Enabling it
  needs a public HTTPS endpoint, a dedicated executor account and a separate approver;
  verify it against the connected world and account before relying on it. The same
  enablement and live verification are needed for player delegation and shared artwork.
  `MCP_TOOL_POLICY` needs live verification before relying on it.
- Player delegation is implemented behind the managed listener: the player approves in
  their own session and each call executes in that browser tab, so Foundry's own
  permissions are the enforcement. The tab must stay open, and macros and asset tools
  are withheld. Verified against the disposable world; not yet enabled live.
- Restart and autolaunch are configured in durable Compose sources with
  `restart: unless-stopped` and `FOUNDRY_WORLD`. Controlled restarts passed in the
  disposable world and Glimmerkeep, including MCP reconnection and saved requests.
  Full host reboot remains unverified; Docker Desktop starts in the user session.
- Release acceptance across every content and permission variant remains open
  (`ACCEPTANCE.md`). Remaining items include the physical second-computer MCP Inspector
  run, limited-account write denials beyond the verified cases, broader record lifecycle
  checks after reload, and PF2e calculated sheet statistics. Start deployment or
  permission changes in the disposable world, then verify the affected tool against the
  connected world and account.
