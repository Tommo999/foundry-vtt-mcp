# Contributing to Foundry VTT MCP

If you have access to the repository, you can file an issue or open a pull request. Bug reports, clearer examples, and improvements to commands or tools are all useful contributions.

## Report a bug or propose a feature

For a bug report, include the Foundry and PF2e versions, the MCP release or commit, and the client you used. List the prompt or tool call, the steps to reproduce it, what you expected, and what happened. Include the error code or request ID when it helps identify the failure. Use sample records and remove access keys, MCP tokens, `.env` values, and private campaign data from anything you share.

For a feature proposal, describe a Foundry task someone wants to do and give an example prompt. If it would change permissions or how the service writes to Foundry, describe the expected behavior for a GM and a limited account.

## Set up the project

1. Clone the repository from GitHub and create a branch for your change.
2. Install Node.js 24 and pnpm 11.25.0. Run the following commands from the repository root.

```console
pnpm install --frozen-lockfile
pnpm check
pnpm test
```

The [MCP service](service/) defines the tools, validates requests, and tracks writes. The [Foundry module](module/) runs inside Foundry and applies world operations using the connected account. The [quick-start files](quickstart/) configure the service for an existing installation.

## Verify your change

- Run `pnpm check` and `pnpm test` for code changes. Use or extend the existing tests when a regression needs coverage.
- For changes to Foundry behavior, use an isolated world and exercise the affected tool through an MCP client. Record the Foundry and PF2e versions and the result. If permissions changed, exercise both a GM and a limited account. If recovery changed, verify that replaying a request uses the original request ID and does not repeat a confirmed write. [Maintainer test stack](docs/maintainer-testing.md) · [Acceptance checks](ACCEPTANCE.md)
- When a change affects a tool name, capability, limit, or installation step, update the relevant examples or guides. For documentation changes, check the links and compare examples with the current tool or command.

## Open a pull request

Keep the change focused and describe the user problem it solves. Link any relevant issue, summarize the behavior change, and list the checks you ran and their results. Include an example prompt or a screenshot when it helps reviewers try the change. Call out any changes to configuration, permissions, or existing client behavior.
