# Runtime profiles

Profiles change what a primary model request
contains. They never relax permissions, never change compaction, title or `generate` requests,
and never touch providers, MCP connections or session storage.

| Profile        | Default    | What changes in the request                                                                                                                                                                                                                                                                                                                   | Intended use                                |
| -------------- | ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| `classic`      | yes        | Nothing. Chud only removes its own `chud_tools` tool and measures the request.                                                                                                                                                                                                                                                                | Existing behavior; upstream parity.         |
| `lean`         | no         | Core tools only (`read`, `edit`/`write` or `patch` per model policy, `glob`, `grep`, `shell`, `chud_tools`). Other tools are deferred and listed in a trailing `# Chud Lean runtime` system part. Code Mode, Code Mode agents and MCP guidance catalogs are dropped while `execute` is deferred; the skill catalog while `skill` is deferred. | Smaller or local models; cheaper requests.  |
| `experimental` | no, opt-in | Lean, plus ratcheted elision of large stale tool outputs from the model-facing context, with bounded, permission-checked `recall` through `chud_tools`.                                                                                                                                                                                     | Research. No formal real-model evaluation.  |

Always kept under every profile: the base/provider system prompt (including its safety rules such
as treating unfamiliar files as user work), project instructions (`AGENTS.md`, `core/instructions`),
cwd instructions, session API instruction entries, environment and date, model identity, and the
agent's own instructions (for example Plan mode's read-only rules).

## Selecting a profile

Resolution order (`ChudRuntime.resolve`, `packages/schema/src/chud-runtime.ts`):

1. Session metadata `chud.profile` — durable; children and forks inherit it.
2. The server process's `CHUD_PROFILE`.
3. `classic`.

An invalid value at either level falls back to `classic`; the journal records
`invalidProfile` and the server logs a warning.

```sh
chud run --profile lean "fix the failing test"            # stored on the session
chud run --profile experimental --continue "keep going"   # updates the session's profile
chud --profile lean                                        # TUI (managed, standalone, or --server)
CHUD_PROFILE=lean chud service restart                     # background service default
chud runtime profiles                                      # list profiles and the shell's default
chud runtime report ses_… [--server URL] [--json]          # local or remote session telemetry
```

In the TUI, `chud --profile <id>` and the interactive `/profile` selector (`Ctrl+P` → `Switch runtime profile`) set `metadata: { "chud.profile": "<id>" }` directly on new and active sessions, so profile selection works identically across `--standalone`, the managed background service, and remote `--server` endpoints.

`/chud` and `/chudmeter` display the session's effective profile, deferred/enabled/restored tools, elided outputs, and any strategy fallbacks.

## Deferred tools and activation

Under Lean the model sees, for example:

```
# Chud Lean runtime
This session runs Chud Code's `lean` profile: only a core tool set is offered. These tools exist but are deferred:
- execute: Run Code Mode JavaScript …
- subagent: …
- webfetch: …
To use one, call `chud_tools` with {"enable": ["<name>"]}; it is offered from the next request and stays enabled in this session. Never call a deferred tool before enabling it. Permission checks apply to every tool as usual.
```

`chud_tools` validates names against the tool registry and records successful activations in the
session's metadata (`chud.tools`, bound to that session's ID), so activations survive compaction and
continuation. Child and forked sessions do not inherit them. The next request offers every tool named
by a successful `chud_tools` call in the transcript or persisted for the session, **if** the agent's
permission policy offered it in the first place; this is re-checked on every request, and
`/chudmeter` and `chud runtime report` list restored and rejected activations. Calls to deferred tools are rejected by the
inherited executor with "Tool is not available for this request". If the agent's policy denies
`chud_tools`, the Lean section says deferred tools cannot be enabled.

## Removing the runtime

`chud.runtime` is an ordinary built-in plugin. Removing `ChudRuntimePlugin.Plugin` from
`packages/core/src/plugin/internal.ts` restores the exact pre-runtime request path; the CLI
`--profile` flag then only writes metadata that nothing reads.

## Evidence

- Classic byte-parity with the pre-runtime binary: 4/4 tasks identical
  ([../BENCHMARKING.md](../BENCHMARKING.md)).
- Lean first request in `v0.2.0-rc7`: 2,713 vs 6,700 estimated tokens (−59%); 7 vs 12 tool schemas.
- How each profile builds a request: [../ARCHITECTURE.md](../ARCHITECTURE.md#request-construction-by-profile).
- All 10 compiled-runtime flows pass under `lean` and `experimental`
  (`CHUD_VERIFY_PROFILE=… python3 script/verify-chud-runtime.py`).
- Unit/integration: `packages/core/test/chud-runtime.test.ts`,
  `packages/core/test/plugin/chud-runtime.test.ts`.

![Chud Code — dialog profile](../screenshots/tui-dialog-profile.png)
