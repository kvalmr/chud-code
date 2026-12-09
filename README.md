# Chud Code

Chud Code is a terminal coding harness built on [OpenCode](https://github.com/anomalyco/opencode), with runtime profile ideas adapted from [Pi](https://github.com/earendil-works/pi) and [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness). It works with local OpenAI-compatible servers and hosted providers, lets you control upfront prompt and tool overhead via runtime profiles, and keeps its binary (`chud`), config, database, credentials, and service ports separate from OpenCode.

![Chud Code first run](docs/screenshots/tui-first-run-onboarding.png)

## Install

Linux x86-64 and macOS Apple Silicon:

```bash
curl -fsSLO https://github.com/kvalmr/chud-code/releases/download/v0.2.0-rc7/install.sh
less install.sh
bash install.sh --version v0.2.0-rc7
chud
```

Run `/local` inside the TUI for a local inference server, or `/connect` for a hosted provider.

Release builds are standalone executables needing no Node.js, Python, or administrator access; `install.sh` verifies archives against `SHA256SUMS` before installing to `~/.local/bin/chud`. See [docs/INSTALLATION.md](docs/INSTALLATION.md) for verifying the installer checksum, Windows (`install.ps1`), offline installs, and uninstalling.

## Runtime profiles

Self-hosted models often run with smaller context windows bounded by KV-cache VRAM, where harness tool schemas and catalogs compete with your code. Profiles control what a primary model request contains without altering permission rules, stored history, compaction, or providers.

| Profile | Offered to the model | Intended use |
| --- | --- | --- |
| **Classic** (default) | Everything the inherited OpenCode runtime builds. Chud Code only measures it. | Compatibility, large-context models |
| **Lean** | Core tools (`read`, `edit`/`write` or `patch`, `glob`, `grep`, `shell`, `chud_tools`). Other permitted tools are listed by name and enabled on demand. | Local models, smaller context windows |
| **Experimental** | Lean, plus ratcheted elision of large stale tool outputs with bounded historical recall. | Opt-in testing |

```bash
chud --profile lean                                   # TUI; or /profile inside a session
chud run --profile experimental "fix the failing test"
chud runtime report "$SESSION_ID"                     # per-session composition and events
```

Under `lean`, optional tool schemas and catalogs tied only to deferred tools (such as Code Mode and skills) stay out of the prompt. The model sees deferred tool names and calls `chud_tools` (`{"enable": ["webfetch"]}`) to offer one from the next request onward. Activated tools persist across compaction in session metadata, re-check current permissions on every request, and are not inherited by child or forked sessions.

Under `experimental`, large stale tool outputs are replaced in outgoing requests with markers naming the call ID and size while SQLite keeps the full history; `chud_tools` `recall` fetches a bounded excerpt if current permission rules still allow the original action and paths. Profile transforms are pure and fall back to `classic` on any error. See [RUNTIME_PROFILES.md](docs/architecture/RUNTIME_PROFILES.md) and [CONTEXT_ENGINEERING.md](docs/architecture/CONTEXT_ENGINEERING.md) for thresholds, protected tools, and prefix ordering.

![Runtime profile selector](docs/screenshots/tui-dialog-profile.png)

## Context overhead and Chudmeter

The `v0.2.0-rc7` Linux x86-64 binary was measured against a scripted OpenAI-compatible mock model in [`script/chud-bench.py`](script/chud-bench.py), running real tools in a fresh repository ([raw data](docs/benchmarks/2026-12-08-rc7-mock-profiles.json)):

| Estimated tokens (`chars / 4`) | Classic | Lean | Experimental |
| --- | ---: | ---: | ---: |
| First request (`explore` task) | 6,700 | 2,713 (−59%) | 2,838 (−58%) |
| Tool schemas offered initially | 12 | 7 | 7 |
| Last request after four 30,000-char reads (`long` task) | 38,774 | 34,788 (−10%) | 19,051 (−51%) |
| Sum of all requests (`long` task) | 113,678 | 93,748 (−18%) | 62,649 (−45%) |

These are `characters / 4` estimates of outgoing payload size rather than provider tokenizer counts, inference speed, KV-cache memory, or cached billing totals; enabling a deferred tool under `lean` adds one request. Because the mock model follows a script, the runs verify harness mechanics rather than task quality. Real-model checks so far are a `v0.2.0-rc6` macOS smoke test against an authenticated self-hosted server (RC7 changed only the macOS sandbox policy); comparative real-model evaluations have not been run yet.

`/chudmeter` displays live provider-reported context usage, active profile, deferred and enabled tools, and elided outputs; `chud runtime report <session-id>` exports the same report as text or JSON. See [docs/BENCHMARKING.md](docs/BENCHMARKING.md) for all tasks and earlier builds.

![Chudmeter](docs/screenshots/tui-dialog-chudmeter.png)

## Architecture

Chud Code retains OpenCode 2.4.4's execution loop (session runner, write-ahead claims, compaction, retries, tool executor, and permissions) and implements runtime profiles as one built-in plugin (`chud.runtime`) at the end of the `session.context` hook chain.

```mermaid
flowchart LR
  subgraph Clients
    TUI["TUI"]
    RUN["chud run<br/>headless and scripted"]
    SRVC["chud serve, ACP"]
  end
  Clients --> SERVER["Authenticated local server<br/>loopback by default"]
  SERVER --> LOOP["Session runner<br/>inherited OpenCode loop"]
  LOOP --> HOOK["Request hook: chud.runtime<br/>Classic, Lean or Experimental"]
  HOOK --> ADAPT["Provider adapters"]
  ADAPT --> SELF["Local and self-hosted<br/>OpenAI-compatible servers"]
  ADAPT --> CLOUD["Hosted providers"]
  LOOP --> TOOLS["Tool executor<br/>rejects unoffered tools"]
  TOOLS --> PERM["Permission rules<br/>ask, allow, deny"]
  PERM --> SH["Shell commands<br/>provider keys scrubbed from env"]
  SH --> OSB["Optional OS sandbox<br/>Bubblewrap or Seatbelt"]
  TRUST["Workspace Trust"] -.->|"gates repository config"| LOOP
  VAULT["Native credential vault"] -.->|"origin-bound keys"| ADAPT
```

*Conceptual boundary view, not a call graph.* See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and [docs/architecture/](docs/architecture/) for package layout and lifecycle details.

## Security

Chud Code assumes a single local operator and never treats prompt instructions as a security boundary:

- **Workspace Trust:** Repositories open in `restricted` mode, blocking project plugins, MCP servers, LSP commands, provider overrides, variable expansions, and permission escalations until approved for the session or pinned by SHA-256 fingerprint (reverts if config changes). System and user `deny` rules override repo settings ([WORKSPACE_TRUST.md](docs/security/WORKSPACE_TRUST.md)).
- **Credentials and environment:** Keys and OAuth tokens live in the macOS Keychain, Linux Secret Service, or Windows DPAPI, falling back to owner-only `chud.db` unless `CHUD_CREDENTIAL_STORE=native` is set. Server passwords and common provider keys are scrubbed from `shell` commands and local `stdio` MCP child processes (not globally across all subprocesses), while those processes keep variables such as `GITHUB_TOKEN`, `AWS_*`, and `SSH_AUTH_SOCK` ([CREDENTIALS.md](docs/security/CREDENTIALS.md)).
- **Local server:** Binds to loopback with authentication by default and checks browser origins. Model-authored Code Mode scripts are blocked from privileged credential, provider, trust, and config endpoints (with operator headers stripped), while provider probes separately enforce SSRF protections (origin-bound keys, cloud-metadata and sensitive-port blocks, and cross-origin redirect rejection) ([THREAT_MODEL.md](docs/security/THREAT_MODEL.md)).
- **OS shell sandbox (`--sandbox sandbox|strict`):** Confines `shell` commands under Bubblewrap (Linux) or Seatbelt (macOS), failing closed if missing. Writes stay in the workspace, a temp dir, and shell output; network is off unless `--sandbox-allow-net` is passed; credential and Chud config/data/state dirs are hidden; Chud's cache is read-only; and `strict` locks `.git/hooks` and `.chud` ([SANDBOXING.md](docs/security/SANDBOXING.md)).

**Native sandbox verification (`v0.2.0-rc7`):** Tested with [`script/verify-sandbox-acceptance.py`](script/verify-sandbox-acceptance.py) in `strict` mode (permission prompts bypassed, verdicts checked on the host):

| Platform | Backend | Result |
| --- | --- | --- |
| Linux x86-64 | Bubblewrap | 90/90 checks across 3 profiles and 2 directory layouts |
| macOS Apple Silicon | Seatbelt | 90/90 checks across 3 profiles and 2 directory layouts |

On Linux with sandboxing off (`CHUD_SANDBOX=standard`), all 10 escape checks failed while the 5 functional checks passed. Unit tests separately verify policy generation rather than kernel enforcement ([verification docs](docs/verification/README.md)).

**Limits:**
- Isolates `shell` child processes only, not Chud Code itself, built-in file/web tools, trusted plugins, or MCP servers.
- Linux creates a private `/tmp` per command; macOS shares `/tmp`, `/private/tmp`, and `/var/folders`.
- Workspaces inside Chud's data directory (such as Chud-managed worktrees) and the project shell-output directory remain visible.
- Native Windows has no shell sandbox and fails closed; use WSL2 with Bubblewrap.
- Sandbox profiles do not specifically restrict IPC to OS credential services (Keychain or Secret Service); item-level access controls apply and this boundary has not been tested.
- Bypassing permission prompts (`--auto` or `--dangerously-skip-permissions`) on a sensitive machine is unsafe; use a VM or container for hostile code.

![Workspace Trust prompt](docs/screenshots/tui-workspace-trust.png)

[SECURITY.md](SECURITY.md) · [Advisories](docs/security/ADVISORIES.md)

## Local and hosted inference

Chud Code bundles no models or inference engine and ships without OpenCode's hosted keyless defaults. Run `/local` (or `chud auth login local`) to configure `llama.cpp`, Ollama, LM Studio, vLLM, LiteLLM, SGLang (preset only; not yet tested against a live server), or any OpenAI-compatible HTTP/HTTPS endpoint over localhost, LAN, or Tailscale.

The wizard reads server metadata without running inference, masks API keys as you type, preserves existing comments in `chud.jsonc`, and offers an opt-in tool-call test before saving. Run `/connect` for hosted providers (API keys and OAuth), or set `CHUD_DISABLE_MODELS_FETCH=1` to use only the bundled catalog. See [docs/LOCAL_INFERENCE.md](docs/LOCAL_INFERENCE.md) for backend flags and config examples, and [docs/PROVIDERS.md](docs/PROVIDERS.md) for provider precedence.

![Local inference backends](docs/screenshots/tui-wizard-backends.png)

## Commands

Chud-specific TUI slash commands (`Ctrl+P` opens the full command palette):

| Command | Action |
| --- | --- |
| `/local`, `/connect` | Configure local/custom endpoints or hosted providers |
| `/profile`, `/chudmeter` | Switch runtime profile; inspect live context and tool stats |
| `/chud` | Check trust state, active profile, model, and paths |
| `/trust`, `/trust-revoke` | Inspect, grant, or revoke Workspace Trust |
| `/nothingeverhappens` | Switch to read-only Plan mode |
| `/itssoover`, `/wereback` | Cancel active generation; resume a saved session |

Core CLI commands (`chud --help` lists all commands and flags):

```bash
chud run --profile lean "fix the tests"       # headless run
chud runtime report "$SESSION_ID" --json      # session telemetry as JSON
chud trust status                             # inspect Workspace Trust
chud auth login local                         # configure a local endpoint
chud serve                                    # HTTP API server
chud acp                                      # Agent Client Protocol server
```

`chud trust` also accepts `allow`, `session`, `revoke`, and `list`; `chud auth` accepts `login`, `list`, and `logout`; and `chud runtime profiles` lists available profiles. Inherited OpenCode plugins, MCP servers, LSPs, skills, subagents, and Code Mode work under Workspace Trust, though compatibility with every third-party plugin or future upstream release is not guaranteed. See [WORKSPACE_TRUST.md](docs/security/WORKSPACE_TRUST.md) and [LOCAL_INFERENCE.md](docs/LOCAL_INFERENCE.md) for details.

## Platform support

| Platform | `v0.2.0-rc7` status |
| --- | --- |
| Linux x86-64 (glibc 2.35+) | Primary: tested natively |
| macOS Apple Silicon | Primary: tested natively |
| Linux ARM64, macOS Intel, Windows x86-64 and ARM64 | Experimental: cross-compiled, not tested natively |

Each release includes six platform archives, `install.sh` and `install.ps1`, a CycloneDX 1.5 SBOM, and `SHA256SUMS`. Binaries are not code-signed or notarized; see [docs/releases/v0.2.0-rc7.md](docs/releases/v0.2.0-rc7.md) for checksums, build details, and release notes, and [CHANGELOG.md](CHANGELOG.md) for release history.

## Development

Requires Bun 1.4.4:

```bash
bun install --frozen-lockfile
bun run dev --standalone
bun --bun run check
bun run test
```

[CONTRIBUTING.md](CONTRIBUTING.md) · [Development](docs/DEVELOPMENT.md) · [Testing](docs/TESTING.md) · [Benchmarking](docs/BENCHMARKING.md) · [Upstream sync](docs/UPSTREAM_SYNC.md)

## License and attribution

Chud Code derives from [OpenCode](https://github.com/anomalyco/opencode) v2.4.4 (`ebb8e752`) under the [MIT License](LICENSE), retaining original copyrights and contributor attribution ([NOTICE](NOTICE), [CONTRIBUTORS.md](CONTRIBUTORS.md)).

The runtime profiles adapt architectural ideas (not code or dependencies) from [Pi](https://github.com/earendil-works/pi) (`203feefb`: small default tool set, deferred tools, pure context transforms) and [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`841f76d3`: named profiles, event-folded session reports), while ratcheted elision follows OpenCode's `boundImages` pattern ([SOURCE_PROVENANCE.md](docs/research/SOURCE_PROVENANCE.md)). See [NOTICE](NOTICE) for portrait artwork provenance and disclosure. Chud Code is not affiliated with or endorsed by OpenCode, Anomaly, or the authors of Pi or DeepSeek Harness.

<sub>Open source. Model agnostic. Terminally online.</sub>
