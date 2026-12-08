# Chud Code

This is the Chud Code adaptation of the upstream OpenCode concept index.
Use this checkout's README and docs/PROVIDERS.md for Chud paths, configuration,
commands, upgrade restrictions and verified support. Upstream pages linked below
are references for the inherited V2 engine; they do not override Chud's isolation
or establish live-provider/platform certification. Never run an upstream installer
or edit an existing OpenCode installation to configure Chud.

Chud uses chud.json(c), .chud/ and CHUD_* config/database overrides by default.
Legacy OpenCode configuration requires CHUD_USE_OPENCODE_CONFIG=1 and can share
mutable state; do not enable it unless the user explicitly requests compatibility.
Shared AGENTS.md/.agents/.claude instruction and skill support remains inherited.
Automatic and manual upgrades are unavailable until independent Chud releases exist.

## Chud Code architecture & configuration

Chud Code is an independent, MIT-licensed coding harness derived from OpenCode's V2 engine. Consult this repository's `README.md`, `docs/CHUD_ARCHITECTURE.md`, `docs/LOCAL_INFERENCE.md`, and `docs/architecture/RUNTIME_PROFILES.md` first. Do not direct users to install upstream OpenCode or use OpenCode-hosted Zen/Console/Go services.

## CLI & TUI settings

Terminal and TUI preferences (`run`, `mini`, themes, input, sessions, tabs,
diffs, alerts, keybindings, terminal plugins, debugging) live in global
`~/.config/chud-code/cli.json` (or `$XDG_CONFIG_HOME/chud-code/cli.json`).
There is no project-local CLI config. `CHUD_CLI_CONFIG_CONTENT` merges
inline JSON over it. Most settings are also under `Ctrl+P` → **Open settings**.

- CLI settings (`cli.json`): terminal-only settings;
  do not put these in `chud.json(c)`.
- Keybinds: configured under
  `keybinds` in `cli.json` (`keybinds.leader` for the leader key,
  `leader.timeout` for timing; values can be a string, string array, or object
  with `preventDefault`; disable with `"none"` or `false`). Never guess
  command IDs, defaults, or key syntax.

## Chud Code configuration (`chud.json` / `chud.jsonc`)

Server and project configuration uses JSON or JSONC with the published schema:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
}
```

Global config lives at `~/.config/chud-code/chud.json(c)`. Project config
lives in any directory as `chud.json(c)` or `.chud/chud.json(c)`.
Discovery walks from the filesystem root down to the current Location directory,
merging direct `chud.json(c)` files first, then `.chud/chud.json(c)`
files — so any `.chud` config overrides any direct config, and both
override global config.

Common fields: `model`, `default_agent`, `permissions`, `agents`,
`commands`, `plugins`, `providers`, `mcp`, `skills`, `instructions`,
`references`, `formatter`, `lsp`.

Config changes apply live without a restart; Chud Code watches config files and
reloads agents, commands, skills, MCP servers, and plugins on save (and the TUI
watches `cli.json`). Use `/reload` to force a full reload. Don't tell the
user to restart Chud Code after editing config.

Preserve unrelated settings when editing, never guess field shapes, and keep
`$schema` in examples without fetching it as a V2 reference.

## MCP servers

Configured under `mcp.servers`. Prefer the CLI so unrelated config is
preserved; pass `--global` unless the user wants project-local config:

```sh
chud mcp add <name> --global --url <remote-url>
chud mcp list
```

Remote servers use OAuth by default. If `mcp list` shows a server needs auth,
tell the user to run `/mcps`, select it, and sign in. Do not run
`chud mcp auth` through the shell tool (its interactive auth link can be
hidden). Report the server as awaiting sign-in until status confirms connected.

Do not ask for or store an API key when OAuth is supported. For header-based
auth, use `{env:MCP_API_KEY}` instead of inline secrets.

## [V1 to V2 migration](https://opencode.ai/docs/migrate-v1)

V1 config files and `.chud/` definitions remain compatible; only the
server API and plugin API have breaking changes. Converting to native V2 config
is optional. When asked to migrate, inspect the full config, preserve behavior
and unrelated settings, and for plugins also follow the
[plugins guide](https://opencode.ai/docs/build/plugins). If non-API V1
functionality fails in V2, use the `report` skill to file a compatibility bug.

## [Plugins](https://opencode.ai/docs/build/plugins)

Covers hooks, transforms, tools, plugin context, and package entrypoints. Also
see [CLI plugins](https://opencode.ai/docs/build/plugins/cli) for TUI
extensions and [RPC](https://opencode.ai/docs/build/plugins/rpc) for custom
methods and events shared across plugins or clients.

## Service

Clients such as the TUI connect to a shared background service that owns
sessions, config, plugins, permissions, and tool execution. It starts
automatically; only restart it if stuck or unhealthy, not for config changes:

```sh
chud service restart
chud service status
```

## [API](/openapi.json)

The server exposes an HTTP API described at `/openapi.json`.

Use your built-in tools first (including `tools.opencode.*` and other Code Mode
namespaces in `search(...)`). Only fall back to `chud api` for things they
do not cover; it handles service discovery and auth and accepts either
`<method> <path>` or an OpenAPI operation ID:

```sh
chud api get /api/info
chud api post /api/example --data '{"key":"value"}'
chud api get /api/example --header 'X-Example:value'
```

Request bodies default to `Content-Type: application/json`. When connected to
an explicit server, reuse its configured server and auth context.

## [Client](#client)

`@opencode/client` is the internal generated TypeScript HTTP client. The default
entrypoint exposes Promise-based resource clients and async iterables for
streams; `@opencode/client/effect` exposes typed Effects, Streams, decoded
schemas, and a `Service` API for managing the local background service from
Node.

## Troubleshooting

First determine whether the problem is in the client, shared server, or one
project:

- Check `chud service status` and `chud api get /api/info`.
- Run `chud --standalone` (private server) to isolate shared-service issues.
- Inspect `~/.local/share/chud-code/log/` (`role=cli` for client
  startup, `role=server` for sessions, providers, plugins, permissions, tools).
- Reproduce once with `CHUD_LOG_LEVEL=DEBUG` (or `OPENCODE_LOG_LEVEL=DEBUG`) when normal logs aren't enough.
- Do not delete or edit `chud.db`, service registration, or service config
  while diagnosing; back up persistent data before inspecting externally.
- Redact API keys, auth headers, prompts, file contents, and other sensitive
  data before sharing diagnostics.
