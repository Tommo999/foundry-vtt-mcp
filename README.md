# Foundry VTT MCP

Prepare your Pathfinder 2e game in **Foundry Virtual Tabletop** from an AI chat. Ask your assistant to write an NPC’s backstory, equip them from a compendium, or place them on a scene. The assistant can check its work in Foundry, and the GM can review confirmed changes afterward.

[What you can do](#what-you-can-do) · [Set up a test world](#set-up-a-test-world) · [Try your first request](#try-your-first-request) · [Extend the MCP](#extend-the-mcp)

> **Tested with Foundry 14.371 and Pathfinder 2e 8.7.2.** The setup below creates a separate Foundry instance and test world.

## What you can do

| I want to… | What the MCP can do |
| --- | --- |
| Prepare NPCs and equipment | Find or create actors, write backstories on their sheets, and add equipment from the world or a visible compendium. |
| Prepare spells | Assign a spell to a compatible PF2e spellcasting entry and prepare it in a specific slot. |
| Organize campaign notes | Create and edit journals and pages, reorder pages, and organize records in Foundry folders. |
| Set up an encounter | Create or edit scenes, place or move tokens, and manage scene objects such as walls, lights, tiles, and notes. |
| Manage artwork | Browse, search, and preview images. Upload a batch from your browser over HTTPS. GMs can preview and confirm moves within the managed image folder. |
| Review changes | Preview deletions, check whether a request succeeded after an interruption, and see confirmed changes in the GM Change Log. |

An **MCP client** is an AI app or testing tool that can connect to services through the Model Context Protocol. This project provides the service that gives the client specific Foundry tools, such as searching for an actor or editing a journal. Foundry permissions are checked using the account you connect. [About MCP](https://modelcontextprotocol.io/docs/getting-started/intro)

```mermaid
flowchart LR
    Client["AI app or MCP Inspector"] -->|Tool requests| Service["Foundry MCP service"]
    Service -->|Dedicated Foundry account| World["Your Foundry world"]
```

**Docker** runs Foundry and the MCP service in containers, which are isolated environments for the two apps. **Docker Compose** reads the included `compose.yaml` and starts them together. Your data is kept separately so you can stop and restart the apps. [Docker Compose overview](https://docs.docker.com/compose/install/)

## Set up a test world

### 1. Get the project and check Docker

- Install and open **Docker Desktop**, which includes Compose. On Linux you can also use Docker Engine with the Compose plugin. [Install Docker Compose](https://docs.docker.com/compose/install/)
- Download the project from GitHub using **Code → Download ZIP** and extract it, or clone the repository with Git. Open a terminal in the project folder, where you can see `compose.yaml`.
- Have your Foundry license and the **Node.js ZIP for Foundry 14.371** ready. Download it from **Purchased Licenses** in your Foundry account. If a live server already uses this license, keep the test instance accessible only to the license owner. [Foundry installation guide](https://foundryvtt.com/article/installation/) · [Foundry licensing FAQ](https://foundryvtt.com/article/faq/#license-questions)

```console
docker compose version
```

### 2. Choose a folder for test data

Create a new folder outside the project, separate from any existing Foundry data. Add the following folders using your file manager. Put the downloaded ZIP in `container_cache` and keep it zipped.

```text
foundry-mcp-data/
├── foundry/
│   ├── container_cache/
│   │   └── foundryvtt-14.371.zip
│   └── Data/
│       └── modules/
├── mcp/
└── profiles/
```

In the project folder, create a plain text file named `.env` beside `compose.yaml`. Replace the example path with the full path of your new data folder. On Windows, use forward slashes in this file. The second setting enables a same-computer connection for your first test.

```dotenv
TEST_DATA_ROOT="C:/Users/you/foundry-mcp-data"
MCP_LOCAL_HTTP=1
```

### 3. Start Foundry and create the accounts

```console
docker compose up -d foundry
```

1. Open [Foundry Setup on your computer](http://127.0.0.1:18000), activate your license, and set a Setup admin password.
2. In **Game Systems → Install System**, paste the address of the [Pathfinder 2e 8.7.2 manifest](https://github.com/foundryvtt/pf2e/releases/download/pf2e-8.7.2/system.json) into the **Manifest URL** field and install it.
3. Under **Game Worlds → Create World**, select Pathfinder 2e and set the World ID to `mcp-disposable`. Launch the world and enable **Foundry MCP** under **Game Settings → Manage Modules**. Compose makes the module available from this repository.
4. Under **Game Settings → User Management**, add a dedicated GM user for the MCP and give it a unique Foundry access key. Use a separate GM account for your regular browser so the two sessions can stay connected.
5. While signed in to the world as your regular GM, open your browser’s developer tools and switch to the **Console** tab. Run the command below, find the managed GM by name, and copy its `id`.

```js
game.users.map(({ id, name }) => ({ id, name }))
```

### 4. Connect an MCP client

Save the following as `mcp/identities.json` under your **data folder**. Replace the two placeholder values with the managed GM’s user ID and Foundry access key. If you picked a different world ID, replace `mcp-disposable` here and in the next command.

```json
{
  "identities": [
    {
      "worldId": "mcp-disposable",
      "userId": "REPLACE_WITH_GM_USER_ID",
      "accessKey": "REPLACE_WITH_GM_ACCESS_KEY",
      "auditGm": true
    }
  ]
}
```

In the terminal, run these commands from the project folder. Replace `REPLACE_WITH_GM_USER_ID` with the same ID you entered in the file.

```console
docker compose --profile mcp up -d --build
docker compose exec mcp node service/admin.ts issue mcp-disposable REPLACE_WITH_GM_USER_ID
```

The second command prints an **MCP token**, the credential your client uses to connect. Keep it in the client’s private settings. Your Foundry access key stays in `identities.json`.

Set up the connection in an MCP client that accepts custom authorization headers over **Streamable HTTP**. For a quick test, you can use **MCP Inspector** on the same computer. With a supported version of Node.js installed, run `npx @modelcontextprotocol/inspector` and open the local page printed in the terminal. [MCP Inspector setup](https://github.com/modelcontextprotocol/inspector#readme)

| Connection setting | Value |
| --- | --- |
| Transport | Streamable HTTP |
| Server URL | `http://127.0.0.1:18443/mcp` |
| HTTP header | `Authorization` |
| Header value | `Bearer YOUR_MCP_TOKEN` |

Keep the world open and run `world_status` in the client. A successful connection reports `available: true`, your world ID, and `systemId: pf2e`. This local connection works for record changes and image browsing. For browser uploads or a client on another machine, follow the [HTTPS setup](docs/operations.md#switch-to-https).

## Try your first request

Start with a read-only prompt in your connected AI app.

> Which Foundry world am I connected to? List the journal entries I can see.

Then try a write in the test world.

> Create a journal called “Gatehouse Watch” with one page describing who is on duty tonight. Read it back so I can check it.

In MCP Inspector you can call the same underlying tools directly. Start with `world_status` and `search_records`. For more examples, see the [tool guide](docs/operations.md#tool-guide).

To review confirmed changes, open **Game Settings → Configure Settings → Module Settings → Foundry MCP → Open Change Log** as a GM. The **Foundry MCP** folder in the Journal tab also holds the project’s change records.

### When something doesn’t connect

| What you see | What to check |
| --- | --- |
| Docker says it cannot connect to the engine | Open Docker Desktop or start Docker Engine, then run `docker compose version` and `docker compose ps`. |
| Foundry Setup does not open | Run `docker compose logs --tail=40 foundry`. Check the ZIP’s name and location and verify that port `18000` is free. |
| The MCP client returns `401` | Use the token printed by the `issue` command. The header value starts with `Bearer` and a space. |
| `world_status` reports the world is unavailable | Launch the test world, confirm the module is enabled, and verify that the saved user ID and access key match the dedicated account. |
| The browser upload link is unavailable | Use the [HTTPS setup](docs/operations.md#switch-to-https) and make sure the account has Foundry’s **Browse Files** and **Upload New Files** permissions. |

To turn off the test stack while keeping its data, run `docker compose --profile mcp stop` from the project folder.

## Extend the MCP

- **For a one-off request**, combine existing tools. An assistant can find a guard in a compendium, create an NPC with a backstory, and place a token on a scene in the same workflow.
- **For a new Foundry action**, add a focused operation to the in-world module and expose it through the MCP service. A PF2e action that needs specialized linked Strike handling is one example. The new operation can use the existing managed browser session and Foundry APIs.
- **For repeated prep**, turn the workflow into a dedicated tool. An encounter builder could take a scene, a list of NPCs, and their placements in one call while using the existing permission checks, request tracking, and Change Log.

[Operations and tool guide](docs/operations.md) · [Live verification checklist](ACCEPTANCE.md)
