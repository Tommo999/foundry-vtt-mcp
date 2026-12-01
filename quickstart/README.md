# Connect an existing Foundry world

Use this bundle with a running Foundry 14 Pathfinder 2e world and Docker Desktop on Windows or Docker Engine with the Compose plugin on Linux. The bundle starts the MCP service and stores its state in a Docker volume. Your existing Foundry installation continues to host the world.

## 1. Enable the Foundry module

Unzip `foundry-mcp-module.zip` into the `Data/modules` directory in your Foundry user data folder. Check that the resulting path is `Data/modules/foundry-mcp/module.json`. Restart Foundry, launch your world, and enable **Foundry MCP** under **Game Settings → Manage Modules**.

In **User Management**, create a dedicated **Gamemaster** account with its own access key. Keep using your regular account to play or manage the world. Open **Game Settings → Configure Settings → Module Settings → Foundry MCP → Copy MCP connection details**, choose the dedicated account, and copy its settings. [Foundry module installation guide](https://foundryvtt.com/article/modules/)

## 2. Fill in .env

In this bundle’s folder, copy `.env.example` to `.env`. Paste the three lines copied from Foundry and set `FOUNDRY_PASSWORD` to the dedicated Foundry account’s access key.

```dotenv
FOUNDRY_URL='http://host.docker.internal:30000'
FOUNDRY_WORLD_ID=your-world-id
FOUNDRY_USER_ID=your-foundry-user-id
FOUNDRY_PASSWORD='your-access-key'
```

Use single quotes for the password so Compose passes literal characters such as `$` and `#`. Escape a literal single quote as `\'`. Keep `.env` private and out of version control. Anyone with Docker administration access can inspect container environment variables. [Compose environment file syntax](https://docs.docker.com/compose/how-tos/environment-variables/variable-interpolation/#env-file-syntax)

Choose the Foundry address the MCP container can reach.

| Where Foundry runs | Address to use |
| --- | --- |
| Another computer or a reachable HTTPS server | Use the existing URL, including any path prefix. |
| The same Windows computer, reached at `http://localhost` or `http://127.0.0.1` | Replace the host with `host.docker.internal` and keep Foundry’s port and path. |
| The same Linux computer with a reachable LAN address | Use that LAN address. |
| The same Linux computer with Foundry listening only on loopback | Keep the loopback address and follow the Linux instructions below. |

For HTTPS, use the hostname covered by the Foundry certificate. [Docker Desktop networking](https://docs.docker.com/desktop/features/networking/networking-how-tos/) · [Docker host networking](https://docs.docker.com/engine/network/drivers/host/)

## 3. Start and connect

Sign in to the private registry once with your GitHub username and a classic personal access token with `read:packages`. Enter the token when Docker prompts for the password. [GitHub Container Registry authentication](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry#authenticating-to-the-container-registry)

```console
docker login ghcr.io --username YOUR_GITHUB_USERNAME
docker compose up -d
docker compose exec mcp node service/admin.ts setup
```

On a Linux Docker Engine host where Foundry listens only on loopback, use the bundled override for each Compose command. The override uses host networking and binds the MCP listener to `127.0.0.1`.

```console
docker compose -f compose.yaml -f compose.linux-local.yaml up -d
docker compose -f compose.yaml -f compose.linux-local.yaml exec mcp node service/admin.ts setup
```

After Foundry verification succeeds, the last command prints the URL and an `Authorization` header. Use them in an MCP client that supports **Streamable HTTP** with custom headers. Keep the token in the client’s private settings. Try `world_status`, followed by `search_records` with `{"family":"journal","limit":10}`.

If the port is busy, set `MCP_CONNECT_PORT` in `.env` and run the same commands again. After changing a Foundry setting in `.env`, rerun `up -d` before running `setup`. Use `docker compose ps` to check the container and `docker compose logs --tail=40 mcp` to diagnose startup errors. Use the same `-f` options when managing a Linux installation that uses the override.

This setup binds the MCP endpoint to the current computer. See the [operations guide](https://github.com/Tommo999/foundry-vtt-mcp-dev/blob/main/docs/operations.md) for HTTPS, optional shared artwork storage, and token revocation.
