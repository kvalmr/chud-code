# Chud Code plugin compatibility API

Chud Code preserves the `@opencode/plugin` namespace, Effect/promise contracts and terminal plugin interfaces. Browser/GUI contracts are retained for API compatibility; the terminal product does not include an upstream desktop or web application host.


Authoring interfaces and runtime loader support for Chud Code V2 plugins:

- `@opencode/plugin` — [Promise plugin API](./src/README.md)
- `@opencode/plugin/effect` — [Effect plugin API](./src/effect/README.md)
- `@opencode/plugin/rpc` — portable RPC contract definitions
- `@opencode/plugin/tui` - terminal UI plugin API
- `@opencode/plugin/gui/browser` - desktop pane contract, including experimental scoped tab handles

## Packaging And Runtime `effect`

When the Chud Code CLI loads server or TUI plugins, it resolves imports of `effect`, exported `effect/*` subpaths, and `@opencode/plugin` entrypoints (including imports from dependencies inside a plugin's `node_modules`) to the host's runtime module instances so fibers, loggers, and `Schema` parsers share one copy.

- Declare `"effect": "^4.0.0"` as a `peerDependency` (and `devDependency` for local type-checking and testing) rather than a bundled runtime dependency.
- Do not bundle `effect` into published plugin files; if you build with a bundler, keep `effect` and `effect/*` external. Two copies of `effect` do not share fiber, logger, or `Schema` internals.
- Plugins and their `node_modules` dependencies always receive Chud Code's host `effect` instance. Use `effect` APIs and module paths compatible with the Chud Code release you target; dependencies built on another `effect` major (such as Effect 3) are not supported.
- Only public `effect` subpaths are provided. A plugin that imports one of Effect's private `internal` modules fails to load with an error naming the path.
- The compiled Chud Code binary does not include the Scalar and Swagger UI assets used by Effect's HTTP API docs pages; serving those pages from a plugin shows a notice instead.
