# Architecture

Chud Code is an OpenCode 2.4.4 derivative. It keeps OpenCode's package-oriented Effect/Bun architecture and execution loop, and adds its runtime profiles, inference onboarding and security boundaries at existing seams. The diagrams here are conceptual: they show responsibilities and boundaries, not literal call graphs. File references point to where each boundary is implemented.

## Components and trust boundaries

```mermaid
flowchart TB
  subgraph Clients["Clients"]
    TUI["TUI<br/>chud"]
    RUN["Headless<br/>chud run"]
    EXT["chud serve, ACP, SDK"]
  end

  subgraph Server["Chud server: standalone process or background service"]
    AUTH["HTTP and WebSocket API<br/>random password, loopback default,<br/>origin checks, operator header"]
    TRUST["Workspace Trust<br/>restricted, session or trusted<br/>SHA-256 fingerprint"]
    CONFIG["Configuration<br/>system, then user, then workspace"]
    subgraph Runtime["Session runtime: inherited OpenCode"]
      RUNNER["Session runner<br/>durable inbox, claims, retries"]
      COMPACT["Compaction"]
      PREP["Model request preparation"]
      HOOK["session.context hook chain<br/>chud.runtime runs last"]
      EXEC["Tool executor"]
    end
    PERM["Permission service<br/>ask, allow, deny"]
    CRED["Credential service"]
    JOURNAL["Runtime journal<br/>content-free, local"]
  end

  subgraph Outside["Outside the server process"]
    SHELL["Shell commands<br/>provider keys scrubbed from env"]
    SANDBOX["OS sandbox, opt-in<br/>Bubblewrap or Seatbelt"]
    MCP["Local MCP servers"]
    VAULT["Native vault: Keychain, Secret Service, DPAPI<br/>fallback: owner-only chud.db"]
    MODELS["Local and hosted model endpoints"]
  end

  Clients --> AUTH
  AUTH --> RUNNER
  TRUST --> CONFIG
  CONFIG --> RUNNER
  RUNNER --> PREP
  RUNNER --> COMPACT
  PREP --> HOOK
  HOOK --> MODELS
  HOOK --> JOURNAL
  RUNNER --> EXEC
  EXEC --> PERM
  PERM --> SHELL
  SHELL --> SANDBOX
  PERM --> MCP
  CRED --> VAULT
  CRED -->|"origin-bound keys"| MODELS
```

How to read it:

- **Workspace Trust** decides which repository configuration is loaded at all: plugins, MCP servers, LSP commands, provider overrides, variable substitutions and permission escalations. It runs before the session runtime sees that configuration (`packages/core/src/workspace-trust.ts`, `packages/server/src/workspace-trust.ts`, `packages/server/src/handlers/chud-workspace-trust.ts`).
- **Permissions** are checked inside each tool body, after any `tool.execute.before` hook rewrites the call. The tool executor also rejects calls to tools a request did not offer (`packages/core/src/tool.ts`).
- **The OS sandbox** wraps shell child processes only (`packages/core/src/shell/sandbox.ts`). Writes are confined to the workspace, a temporary directory (private on Linux, shared on macOS) and the project's shell-output directory. Chud Code's configuration, data and state directories are hidden, except that output directory and a workspace located inside them. The server process, in-process plugins, built-in file tools and MCP servers are outside the sandbox; permissions and Workspace Trust govern those.
- **The credential service** stores secrets in the native vault (Keychain, Secret Service or DPAPI) and leaves only a pointer in `chud.db`. If no vault is available, the default `auto` mode falls back to storing them in the owner-only `chud.db`; `CHUD_CREDENTIAL_STORE=native` refuses to fall back (`packages/core/src/credential.ts`, `credential/vault.ts`).

## Packages

| Workspaces | Responsibility |
| --- | --- |
| `cli`, `tui` | CLI commands, standalone/service lifecycle, terminal rendering and Chud identity |
| `core`, `ai` | Session runner, tools, provider integrations, persistence, trust, credentials, Chud Runtime |
| `schema`, `protocol`, `client` | Shared domain schemas (including `ChudRuntime`), HTTP contracts and generated clients |
| `server` | Authenticated API, Workspace Trust, provider-probe and runtime-report endpoints |
| `plugin`, `plugin-browser` | Plugin API, runtime module discovery, browser protocol helpers |
| `codemode`, `simulation` | Code Mode execution and terminal simulation/control bridges |
| `latex`, `merman`, `theme` | Terminal mathematics, diagrams and theme definitions |
| `ui` | Terminal attention sounds and the preserved plugin icon-name catalog |
| `util` | Shared runtime, filesystem, file-security, logging and configuration utilities |
| `http-recorder`, `httpapi-codegen`, `script` | Provider test recordings, client generation and build metadata |

Dependencies flow from schemas to Core and Protocol, then Server. Client code consumes Schema and Protocol rather than Core or Server. The CLI build is terminal-only: it embeds an empty web-asset archive and needs no browser application, desktop product or npm publishing pipeline.

## Why the execution loop is kept

OpenCode's runner already provides crash-safe write-ahead claims, restart continuation, stale tool-call settlement, single-shot overflow recovery and background compaction. It also exposes typed, ordered, mutating hooks at the request boundary. Pi and DeepSeek Harness both make their loops swappable. Chud Code does not, because none of its policies need a different loop. Its behaviour is expressed as one built-in plugin on the existing `session.context` hook, plus pure strategy functions ([CHUD_RUNTIME.md](architecture/CHUD_RUNTIME.md), ADR-001):

- Upstream merges touch one plugin registration, not runner code.
- The inherited runner, compaction, retry, tool and permission suites keep passing unchanged.
- Removing `ChudRuntimePlugin.Plugin` from `packages/core/src/plugin/internal.ts` restores the pre-runtime request path.

## Request construction by profile

```mermaid
flowchart TD
  DB[("Session history in SQLite<br/>complete, never rewritten by profiles")] --> BASE["Inherited transcript build<br/>system prompt, instructions, history"]
  BASE --> DRAFT["Request draft after inherited hooks<br/>tools already filtered by permission policy"]
  DRAFT --> PROFILE{"Session profile"}
  PROFILE -->|"classic"| CLASSIC["No change<br/>Chud's own chud_tools removed"]
  PROFILE -->|"lean"| LT["Offer core tools plus activated tools"]
  LT --> LI["Drop catalogs for deferred tools<br/>append deferred-tool list"]
  PROFILE -->|"experimental"| ET["Lean tool selection<br/>chud_tools gains recall"]
  ET --> EI["Lean instruction selection"]
  EI --> EE["Elide oldest large tool outputs<br/>trigger 96k chars, cut back to 48k"]
  LI --> CHECK{"Every strategy succeeded?"}
  EE --> CHECK
  CHECK -->|"yes"| SHAPED["Send shaped request"]
  CHECK -->|"no"| FALLBACK["Send the Classic request<br/>record sanitized reason"]
  CLASSIC --> SEND["Provider adapter"]
  SHAPED --> SEND
  FALLBACK --> SEND
  SEND --> MEASURE["Journal: baseline and sent composition<br/>chars/4 estimate, tool names, counts"]
```

| Step | Classic | Lean | Experimental |
| --- | --- | --- | --- |
| Tool schemas | All permitted tools | Core set plus activated tools | Same as Lean; `chud_tools` adds `recall` |
| Tool catalogs in instructions | Kept | Dropped while their tool is deferred, including mid-session `<system-update>` deltas | Same as Lean |
| Project, agent and safety instructions | Kept | Kept | Kept |
| Historical tool outputs | Kept | Kept | Oldest large (≥ 2,000 chars), non-error outputs replaced by a marker once the total passes 96,000 chars. The newest eligible output and `question`/`skill` outputs are never elided. |
| Compaction requests | Inherited | Inherited, unmodified | Inherited, unmodified |

## Activation and recall

```mermaid
sequenceDiagram
  participant M as Model
  participant T as chud_tools
  participant S as Session store
  participant P as Permission service
  M->>T: enable webfetch
  T->>S: record activation in session metadata, bound to this session ID
  Note over M,S: Next request offers webfetch if the agent policy still offers it. Restored after compaction. Not inherited by child or forked sessions.
  M->>T: recall call_123, offset or query
  T->>S: load the complete stored output
  T->>P: re-check the original action and resources against current deny rules
  alt denied now
    T-->>M: refusal
  else allowed
    T-->>M: excerpt, 6,000 chars by default, 12,000 max
  end
```

Recall re-derives the resources the original call touched before returning anything. It canonicalizes file paths and checks `external_directory`, parses the hunks of `patch` calls, and re-validates Code Mode calls recursively. A recall is refused when current rules deny the original action, even if that action was allowed when it ran (`packages/core/src/plugin/chud-runtime.ts`).

## Observability and privacy

- **Runtime journal.** `$XDG_STATE_HOME/chud-code/runtime/<session>.jsonl`, directory mode `0700`, file mode `0600`. It keeps identifiers, tool names, model references, token counts, timings, error types and composition estimates. It never keeps prompts, tool inputs or outputs, file contents or credentials (`ChudRuntime.lifecycleRecord`). `CHUD_RUNTIME_JOURNAL=0` disables it.
- **Strategy errors.** These are reduced to one bounded line with URLs, paths, tokens, keys and email addresses redacted (`ChudRuntime.sanitizeReason`).
- **Reports.** `chud runtime report` and `/chudmeter` read the journal and session events through the authenticated server. Provider-reported usage and local estimates are labelled separately.
- **No remote telemetry.** Chud Code adds no telemetry or session upload. OpenCode's OTLP trace export remains opt-in through `OTEL_EXPORTER_OTLP_ENDPOINT`; when enabled, Chud adds span attributes for profile, estimated tokens and tool counts. Model requests still send their context to whichever provider you configure.

See [runtime profiles](architecture/RUNTIME_PROFILES.md), [context engineering](architecture/CONTEXT_ENGINEERING.md), [agent lifecycle](architecture/AGENT_LIFECYCLE.md), [Chud Runtime design record](architecture/CHUD_RUNTIME.md), [workspace trust](security/WORKSPACE_TRUST.md), [credentials](security/CREDENTIALS.md) and [sandboxing](security/SANDBOXING.md).
