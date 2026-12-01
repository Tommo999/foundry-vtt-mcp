# Foundry VTT MCP

Prepare your Pathfinder 2e game in **Foundry Virtual Tabletop** from an AI chat. Ask your assistant to write an NPC’s backstory, equip them from a compendium, or place them on a scene. The assistant can check its work in Foundry, and the GM can review confirmed changes afterward.

[What you can do](#what-you-can-do) · [Connect your Foundry world](#connect-your-foundry-world) · [Try your first request](#try-your-first-request) · [Extend the MCP](#extend-the-mcp)

> **Tested with Foundry 14.371 and Pathfinder 2e 8.7.2.** The quick-start connects to a world you already run.

## What you can do

| I want to… | What the MCP can do |
| --- | --- |
| Prepare NPCs and equipment | Find or create actors, write backstories on their sheets, and add equipment from the world or a visible compendium. |
| Prepare spells | Assign a spell to a compatible PF2e spellcasting entry and prepare it in a specific slot. |
| Organize campaign notes | Create and edit journals and pages, reorder pages, and organize records in Foundry folders. |
| Set up an encounter | Create or edit scenes, place or move tokens, and manage scene objects such as walls, lights, tiles, and notes. |
| Manage artwork | Browse, search, and preview images. With the optional HTTPS and shared-storage setup, upload images and preview and confirm moves. |
| Review changes | Preview deletions, check whether a request succeeded after an interruption, and see confirmed changes in the GM Change Log. |

An **MCP client** is an AI app or testing tool that can connect to services through the Model Context Protocol. This project gives the client specific Foundry tools, such as searching for an actor or editing a journal. Foundry permissions come from the account you connect. [About MCP](https://modelcontextprotocol.io/docs/getting-started/intro)

```mermaid
flowchart LR
    Client["AI app or MCP Inspector"] -->|Tool requests| Service["Foundry MCP service"]
    Service -->|Dedicated Foundry account| World["Your existing Foundry world"]
```

## Connect your Foundry world

You need a running Pathfinder 2e world, permission to install a Foundry module, and Docker. **Docker Compose** reads the supplied `compose.yaml` and starts the MCP service. On Windows, Docker Desktop includes Compose. On Linux, use Docker Engine with the Compose plugin. [Install Docker Compose](https://docs.docker.com/compose/install/)

1. Download **foundry-mcp-quickstart.zip** from the [private GitHub releases](https://github.com/Tommo999/foundry-vtt-mcp-dev/releases) and unzip it. Follow the included [quick-start guide](quickstart/README.md) to enable the bundled Foundry module, create a dedicated Gamemaster account, and sign in to the private container registry.
2. Copy `.env.example` to `.env`. In Foundry, open **Game Settings → Configure Settings → Module Settings → Foundry MCP → Copy MCP connection details** to get the URL, world ID, and user ID. Set `FOUNDRY_PASSWORD` to the dedicated user’s access key in `.env`.
3. In a terminal opened in the quick-start folder, start the service and verify the connection.

```console
docker compose up -d
docker compose exec mcp node service/admin.ts setup
```

The setup command prints an MCP URL and an `Authorization` header after it connects to Foundry. Enter those in a client that supports **Streamable HTTP** with custom headers. The default URL is `http://127.0.0.1:18443/mcp`. Keep the token in the client’s private settings. If you want to check the tools before connecting an AI app, try [MCP Inspector](https://github.com/modelcontextprotocol/inspector#readme).

The [quick-start guide](quickstart/README.md) explains which URL to use when Foundry and Docker run on the same computer. For HTTPS, image uploads, and troubleshooting, see the [operations guide](docs/operations.md).

## Try your first request

Start with a read-only prompt in your connected AI app.

> Which Foundry world am I connected to? List the journal entries I can see.

When you’re ready to make a change, try this in the world you connected.

> Create a journal called “Gatehouse Watch” with one page describing who is on duty tonight. Read it back so I can check it.

In MCP Inspector you can call the same underlying tools directly. Start with `world_status` and `search_records`. To review confirmed changes, open **Game Settings → Configure Settings → Module Settings → Foundry MCP → Open Change Log** as a GM. The **Foundry MCP** folder in the Journal tab also holds the project’s change records.

## Extend the MCP

- **For a one-off request**, combine existing tools. An assistant can find a guard in a compendium, create an NPC with a backstory, and place a token on a scene in the same workflow.
- **For a new Foundry action**, add a focused operation to the in-world module and expose it through the MCP service. A PF2e action that needs specialized linked Strike handling is one example. The new operation can use the existing managed browser session and Foundry APIs.
- **For repeated prep**, turn the workflow into a dedicated tool. An encounter builder could take a scene, a list of NPCs, and their placements in one call while using the existing permission checks, request tracking, and Change Log.

[Operations and tool guide](docs/operations.md) · [Maintainer verification](ACCEPTANCE.md)
