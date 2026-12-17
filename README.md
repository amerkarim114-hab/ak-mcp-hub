# AK MCP Hub

**Validate, run and inspect the MCP servers your editor depends on.**

An MCP configuration file is plain JSON. Nothing checks it, nothing tells you
whether the server behind it starts, and nothing shows you the tools it claims
to offer until something else goes wrong. This extension does those three
things inside VS Code.

By [Eng. Amer Karim](https://eng-amer-karim.vercel.app/).

![The tools panel after testing a server](docs/tools-panel.png)

## What it does

- **A real sidebar** listing every MCP server in the workspace file and the
  user file, grouped by where each one is configured.
- **Validation with diagnostics.** Missing `command`, a server with both a
  `command` and a `url`, `args` that are not strings, `env` values that are not
  strings, unknown keys, a `url` that is not http(s), a `${input:...}` that no
  `inputs` entry declares: each one lands in the Problems panel on the right
  line, with the extension named as the source.
- **A real connection test.** Press play on a server and the extension starts
  it exactly as configured, sends `initialize`, then `notifications/initialized`,
  then `tools/list`, follows pagination, and kills the process afterwards. You
  get the tool count, the round trip time, the server's own name and version,
  and its stderr when it fails.
- **A tools panel** with every tool from every server, searchable, with the
  required parameters of each one. This is the fastest way to see what an
  assistant will actually be able to call.
- **Import** a Claude Desktop or Cursor `mcpServers` block into the VS Code
  `servers` format, keeping `inputs`.
- Both root keys are understood (`servers` and `mcpServers`), and both stdio
  and streamable-HTTP servers are supported, including `Mcp-Session-Id`
  sessions and SSE answers.

![A server that cannot start is reported with its error](docs/tools-panel-failure.png)

## Commands

| Command | What it does |
| --- | --- |
| `AK MCP Hub: Add Server` | Adds a stdio or http server, then offers to test it |
| `AK MCP Hub: Test Server and List Tools` | Runs one server and reports what it offers |
| `AK MCP Hub: Show All Tools` | Tests every server and opens the searchable panel |
| `AK MCP Hub: Validate Configuration` | Counts the problems in the open configuration |
| `AK MCP Hub: Import Claude/Cursor Config` | Converts `mcpServers` into `servers` |
| `AK MCP Hub: Copy Server JSON` | Copies one server block, ready to paste elsewhere |
| `AK MCP Hub: Duplicate Server` / `Remove Server` | Housekeeping in the right file |
| `AK MCP Hub: Open mcp.json` | Opens the workspace configuration, creating it if needed |
| `AK MCP Hub: Refresh` | Re-reads both files |

## Settings

| Setting | Default | Meaning |
| --- | --- | --- |
| `akMcp.workspaceConfigPath` | `.vscode/mcp.json` | Where the workspace configuration lives |
| `akMcp.userConfigPath` | empty | Absolute path of a user-level configuration to read as well |
| `akMcp.timeoutMs` | `15000` | How long to wait for `initialize` and `tools/list` |
| `akMcp.protocolVersion` | `2024-11-05` | Protocol version sent in `initialize` |

## What the test really runs

Testing a server runs the command that is written in your configuration, with
the environment and working directory from that same block. Treat an MCP
configuration with the same care as a `package.json` script: if you would not
run the command in a terminal, do not press play on it. Nothing is sent to any
network service by this extension, and no configuration is uploaded anywhere.

## Tests

- **39 unit tests** (`npm run test:unit`) over the parser, the validator, the
  merge rules, the argument splitter, both JSON-RPC framings, the SSE reader,
  and a real spawned server: a normal server, one that answers with
  `Content-Length` frames, a paginated one, one that exits early, one that
  never answers (timeout), one that refuses `initialize`, a missing command,
  and a local HTTP server that checks the `Mcp-Session-Id` handshake.
- **5 integration tests** (`npm run test:integration`) inside a real VS Code
  instance: activation and every command registered, the sidebar, diagnostics on a broken
  file, a full test-and-panel run against a spawned server, and the failure
  path.

## Notes and limits

- Read-only towards other people's tools: this extension manages configuration
  files and tests servers, it does not proxy or modify their traffic.
- A server that needs an interactive `${input:...}` prompt can be validated and
  listed, but not tested from here, because only the editor can resolve that
  prompt. The panel says so instead of failing silently.
- A server that writes a lot to stdout is fine; a server that writes anything
  that is not JSON-RPC to stdout is reported as a protocol failure, which is
  usually the bug worth knowing about.

## License

MIT. Copyright (c) 2026 Eng. Amer Karim.
