# Changelog

## 0.1.0

First release.

- Sidebar listing MCP servers from the workspace and user configuration files.
- Validation with editor diagnostics: missing command or url, both at once,
  wrong `args` and `env` types, unknown keys, non-http urls, undeclared
  `${input:...}` references.
- Real connection test: spawns a stdio server or calls an http one, performs
  the `initialize` handshake, follows `tools/list` pagination, reports the tool
  count, server name and version, timing and stderr.
- Searchable tools panel for one server or all of them.
- Import of Claude Desktop / Cursor `mcpServers` blocks, keeping `inputs`.
- Commands to add, duplicate, remove and copy a server block.
