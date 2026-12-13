# Foundry-managed MCP access

Managed access lets a full Gamemaster approve an HTTPS MCP connection inside Foundry. A client opens a browser to request access, and the GM matches a pairing code in **MCP Access**. The client receives short-lived OAuth credentials. Keep existing local bearer-token connections on the legacy listener.

## Set up the managed listener

1. Use Foundry 14.371 with this version of the module. Create a dedicated full Gamemaster in the one world the listener will serve. Use a separate full GM account to approve connections. Set the dedicated account's ID under **Game Settings → Configure Settings → Module Settings → Foundry MCP → Managed MCP account ID**.
2. Give the service a separate writable directory for managed grants, OAuth state, and operation receipts. Supply the dedicated account password through your private service environment. In Docker, mount the directory and pass the variables through to the service.
3. Configure the public HTTPS URL and TLS. A same-host TLS reverse proxy can reach a loopback-bound HTTP listener. A listener reachable outside loopback must serve TLS itself. In Docker, this can use a separate port with a certificate and key mounted into the container.

| Variable | Purpose |
| --- | --- |
| `MCP_MANAGED_ENABLED` | Set to `1`. Managed mode defaults to off. |
| `MCP_MANAGED_URL` | Canonical public endpoint, such as `https://mcp.example.com/mcp`. |
| `MCP_MANAGED_WORLD_ID` | ID of the running Foundry world. |
| `MCP_MANAGED_FOUNDRY_URL` | Foundry URL as seen by the bridge. Defaults to `FOUNDRY_URL`. |
| `MCP_MANAGED_FOUNDRY_USER_ID`, `MCP_MANAGED_FOUNDRY_PASSWORD` | Dedicated execution account. Use an account separate from any legacy identities. |
| `MCP_MANAGED_STATE_DIRECTORY` | Separate persistent directory, such as `/managed-state`. |
| `MCP_MANAGED_LISTEN_ADDRESS`, `MCP_MANAGED_PORT` | Defaults are `127.0.0.1` and `18444`. |
| `MCP_MANAGED_TLS_CERT`, `MCP_MANAGED_TLS_KEY` | Certificate and private-key files for direct TLS. Required for non-loopback binding. |
| `MCP_MANAGED_CLIENT_METADATA_HOSTS` | Comma-separated HTTPS hosts from which the provider may fetch client ID metadata. Set this when the chosen client provides a Client ID Metadata Document. |
| `MCP_MANAGED_DYNAMIC_REGISTRATION` | Set to `1` for clients that use OAuth Dynamic Client Registration. This enables the public registration endpoint. |
| `MCP_MANAGED_ASSET_STORE_ROOT` | Optional existing sidecar asset store. Managed tools are limited to `assets/mcp-managed/<world-id>` within Foundry Data. Create that world folder before use. |

The managed service pins the Foundry endpoint, world, dedicated account, and canonical MCP URL to its state directory. A persistent marker inside the Foundry world detects a different world at the same address. Use a new state directory after deliberately rebinding to another world or endpoint.

## Connect and revoke

1. Add the canonical MCP URL in a client that supports Streamable HTTP and MCP OAuth. Enable the matching registration mechanism in the server configuration. The verified client is TypeScript MCP SDK 1.32.2 with Dynamic Client Registration and a loopback redirect on Foundry 14.371.
2. Start the connection to open the authorization page. In Foundry, use a full GM account to open **MCP Access** and match the displayed code. The displayed client name comes from the client.
3. Approve **Full Gamemaster** access only for a connection you recognize. It can read private GM content and create, change, or delete world data. The authorization page completes the connection after approval.
4. Use **MCP Access** to check expiry and last use, deny pending requests, or revoke an individual grant. Revocation closes active responses and blocks further calls, refreshes, and use of outstanding upload links. Committed work stays in Foundry.

A pending request expires after ten minutes. An approved grant lasts 30 days. Access tokens last five minutes and refresh tokens rotate. Foundry supplies the reviewer’s authenticated identity through a User query. The managed bridge signs in separately as the configured executor. Grant audit records carry both identities, while Foundry attributes native document writes to the executor. Losing the full GM role or being removed or disabled revokes access when the service observes the change.

## Tool coverage

Managed full GM access includes world status, searches and record reads, supported record mutations and batches, deletion previews, journal page ordering, and spell operations supported by the game system. The asset configuration adds image viewing, browsing, search, uploads, and moves under the world-specific asset folder.

Player-delegated coverage is restricted to supported operations permitted to that player; macros, assets and GM-only operations are unavailable.

The managed listener excludes `run_macro` because the existing tool executes JavaScript in a GM browser. It also blocks direct creation and mutation of world script macros. World setup, account administration, package installation, unrestricted filesystem access, and other actions available through the native GM interface are outside the toolset. Legacy script macro approvals continue to work through the legacy listener.

## Player delegation

Request the `mcp:player` scope from the managed OAuth client. A dynamically registered client must include that scope in its registration, or the authorization server rejects the request with `invalid_scope`. The player signs into their own Foundry session, opens **MCP Access**, matches the pairing code and approves the request there. A GM must first set **Managed MCP endpoint** in the module settings to the public managed MCP URL, and configure `MCP_MANAGED_PLAYER_ORIGINS` as an allowlist of the Foundry browser origins permitted to access the player-link routes.

Requests execute in that player's browser session, so Foundry's own document permissions apply. Keep the Foundry tab open; closing it disconnects the player link. The session token is kept only in that tab's session storage, and the link resumes when that session reloads. Players can deny pending requests or revoke their own active grants in **MCP Access**. Revocation or expiry ends the link and blocks subsequent calls; it does not undo completed changes.

Player delegation does not permit macros, assets, or GM-only operations. The managed server still enforces its own access restrictions in addition to Foundry's permissions.

## Reverse proxy and maintenance

- Forward `/mcp`, `/.well-known/oauth-protected-resource/mcp`, `/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server`, `/.well-known/openid-configuration`, `/jwks`, `/authorize` and its continuations, and `/token` to the managed listener. For player delegation also forward `/player-link/next` and `/player-link/result`, allow long polls of at least 25 seconds, and configure `MCP_MANAGED_PLAYER_ORIGINS` with the allowed Foundry origins. Forward `/register` only with Dynamic Client Registration enabled. Forward `/asset-upload` and its subroutes only when uploads are configured.
- Use the canonical HTTPS hostname as the upstream Host. Preserve authorization headers, streaming responses, and cookies. Use the listener on loopback or configure direct upstream TLS. Keep legacy ports and administration off the public proxy. Approval traffic stays inside the Foundry world via its authenticated User query.
- Avoid recording Authorization headers, cookies, OAuth query strings, or upload tickets in access logs. Keep the state directory private. The grant database stores redacted access events. Request receipts are separate operational state and may include world data needed for recovery.
- Set `MCP_MANAGED_ENABLED` to `0` and restart the service to close the listener. Revoke grants first if they should stay revoked when managed mode is enabled again. Back up the managed state separately before upgrading. Existing legacy tokens are never converted to managed grants.

For test-stack instructions, see [Maintainer testing](maintainer-testing.md).
