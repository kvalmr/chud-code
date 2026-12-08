# Chud Code

**A context-engineered terminal coding agent for the models you actually run.**

Chud Code is a model-independent coding harness built on OpenCode. It adds selectable runtime profiles that control how much of each model request is harness overhead. It works with local and self-hosted inference servers as well as hosted providers, and it treats running untrusted repositories as a security problem: Workspace Trust, native credential vaults and optional OS-level shell sandboxing.

![Chud Code first run](docs/screenshots/tui-first-run-onboarding.png)

## Install

Linux x86-64 and macOS Apple Silicon:

```bash
curl -fsSLO https://github.com/kvalmr/chud-code/releases/download/v0.2.0-rc7/install.sh
less install.sh
bash install.sh --version v0.2.0-rc7
chud
```

Then run `/local` to point Chud Code at an inference server, or `/connect` for a hosted provider.

Release builds are single executables, and you don't need Node.js, Python or administrator access. The installer checks each archive against `SHA256SUMS` before extracting it. [docs/INSTALLATION.md](docs/INSTALLATION.md) covers verifying the installer itself, offline installation, Windows and uninstalling.

## Why Chud Code

A self-hosted model often runs with a context window of a few tens of thousands of tokens, limited by VRAM for the KV cache. Every token a harness adds to a request takes space in that window and has to be processed before the model can answer. Chud Code is organized around three concerns.

**Intelligence efficiency.** The tool schemas, tool catalogs and instructions a harness sends with every request use the same context window the model needs for your code. Chud Code makes that overhead measurable and selectable. You can see it per request, and you can reduce it without changing the agent loop, permissions or session history.

**Inference sovereignty.** The model and the endpoint are your choice. Chud Code configures llama.cpp, Ollama, LM Studio, vLLM, SGLang, LiteLLM and any OpenAI-compatible server alongside hosted providers. It ships without OpenCode's hosted keyless model defaults, and it keeps its executable, configuration, database, credentials and service separate from OpenCode's.

**Controlled execution.** Running an agent in an unfamiliar repository should not execute that repository's code. Repositories open in a restricted mode until you approve them. Credentials live in the operating system's credential store, or an owner-only database where none is available. Shell commands can run inside Bubblewrap on Linux or Seatbelt on macOS, and each boundary is enforced separately.

## Runtime profiles

A profile changes what a model request contains. It never changes permissions, stored history, compaction or which providers are used.

| Profile | What the model is offered | Intended use |
| --- | --- | --- |
| **Classic** (default) | Everything the inherited OpenCode runtime sends. Chud Code only measures it. | Compatibility, large-context models |
| **Lean** | A core tool set (`read`, `edit`/`write` or `patch`, `glob`, `grep`, `shell`). The other tools are listed by name and enabled on demand through `chud_tools`. | Local models, constrained windows |
| **Experimental** | Lean, plus elision of large, stale tool outputs, with bounded, permission-checked recall. | Opt-in research |

```bash
chud --profile lean                                   # TUI; or /profile inside a session
chud run --profile experimental "fix the failing test"
chud runtime report <session-id>                      # what was sent, deferred, enabled and elided
```

How the profiles work:

- **Deferred tools.** Under Lean, optional tools stay out of the request. Instruction catalogs that describe only those tools stay out too, for example the Code Mode and skill catalogs. The model sees a short list of deferred tools and can call `chud_tools` with `{"enable": ["webfetch"]}`. The tool is then offered from the next request, but only if the agent's permission policy would have offered it anyway. A profile can narrow what a model sees; it can never widen it.
- **Activation persists across compaction.** Enabled tools are stored in the session's metadata, tied to that session. A compacted session keeps them, and every request re-checks them against current permissions. Child and forked sessions do not inherit them.
- **History stays intact.** Experimental replaces the oldest large tool outputs *in the outgoing request* with a marker naming the call ID and size. The session database keeps every output. The model can call `chud_tools` with `recall` to get an excerpt of up to 12,000 characters. A recall is refused if your current permission rules now deny the original action.
- **Conservative fallback.** Profile transformations are pure functions applied all-or-nothing. If one fails, Chud Code sends the request exactly as Classic would and records a sanitized reason.
- **Designed for prompt caching.** Lean's additions go after the inherited prompt parts, and elision moves in steps rather than on every request. The aim is to keep the request prefix stable between changes, so a provider or server that caches prompt prefixes can keep reusing it. Whether it actually does depends on the provider, server and model.

![Runtime profile selector](docs/screenshots/tui-dialog-profile.png)

## Measured context overhead

The RC7 binary was benchmarked against a scripted, OpenAI-compatible mock model. The tools ran for real in a fresh repository. Figures are estimated tokens (request characters ÷ 4) from [`script/chud-bench.py`](script/chud-bench.py); the [raw data](docs/benchmarks/2026-12-08-rc7-mock-profiles.json) is in the repository.

| Estimated tokens | Classic | Lean | Experimental |
| --- | ---: | ---: | ---: |
| First request of a task | 6,700 | 2,713 (−59%) | 2,838 (−58%) |
| Tool schemas offered | 12 | 7 | 7 |
| Last request after reading four 30,000-character files | 38,774 | 34,788 (−10%) | 19,051 (−51%) |
| Total of every request in that task | 113,678 | 93,748 (−18%) | 62,649 (−45%) |

How to read these numbers:

- **Estimates, not tokenizer counts.** They compare request *composition* between profiles. Your provider's tokenizer will give different absolute numbers.
- **Request size, not billing.** The total adds up the size of each request. Provider prompt caching changes what is actually processed and billed.
- **Mechanics, not intelligence.** The model follows a script, so these runs measure what the harness sends, not task success, latency, memory use or answer quality. A smaller request does not make a model smarter. Lean costs one extra request when the task needs a deferred tool.
- **Real models.** RC6 was smoke-tested on macOS with a real self-hosted model behind an authenticated OpenAI-compatible endpoint, covering onboarding, inference and shell tool calls; RC7 differs from RC6 only in the macOS sandbox policy. No formal or comparative evaluation of task quality across the profiles has been done yet.
- **Why it matters for self-hosting.** By the same estimate, Classic's first request fills about 20% of a 32,768-token window and Lean's about 8%. That room is then free for code and conversation, and it is context the server does not have to process and hold in its KV cache. Chud Code has not measured latency or memory gains on real hardware.

`/chudmeter` shows a live session: provider-reported context use against the model's window, the active profile, enabled and deferred tools, elided outputs and any fallbacks. `chud runtime report` gives the same data per session, as text or JSON. See [BENCHMARKING.md](docs/BENCHMARKING.md) for the method and earlier results.

![Chudmeter](docs/screenshots/tui-dialog-chudmeter.png)

## Architecture

Chud Code keeps OpenCode's execution loop: its session runner, durable execution, compaction, retries and tool executor. It adds one built-in plugin on OpenCode's existing request hook, rather than a replacement loop. The loop is mature, extensively tested and already supports crash-safe continuation. Shaping the request at one boundary leaves OpenCode's runner, compaction, retry, tool and permission test suites passing unchanged. Classic sends exactly what the inherited hooks build; byte-for-byte parity with a build without profiles was verified when the runtime was introduced. Profiles can be removed by unregistering one plugin.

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
  LOOP --> TOOLS["Tool executor<br/>rejects tools a request did not offer"]
  TOOLS --> PERM["Permission rules<br/>ask, allow, deny"]
  PERM --> SH["Shell commands<br/>provider keys scrubbed from env"]
  SH --> OSB["Optional OS sandbox<br/>Bubblewrap or Seatbelt"]
  TRUST["Workspace Trust"] -.->|"gates repository config"| LOOP
  VAULT["Native credential vault"] -.->|"origin-bound keys"| ADAPT
```

*A conceptual view, not a call graph.* [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) walks through the request path, and [docs/architecture/](docs/architecture/) covers runtime profiles, context engineering and the agent lifecycle.

## Security

Chud Code assumes a single operator. Prompt injection is expected, so model instructions are never treated as an enforcement layer. The controls below are separate, and approving something at one layer doesn't remove another.

- **Workspace Trust.** A repository opens restricted. Its plugins, MCP servers, LSP commands, provider overrides, `{env:}`/`{file:}` substitutions and permission escalations are inspected without being executed, and are blocked. Shell, edit, web-fetch and Code Mode actions require approval. You can trust a workspace for one session, or persistently. Persistent trust is pinned to a SHA-256 fingerprint of the repository's executable configuration, and any change to it reverts the workspace to restricted. Deny rules from system and user configuration always win.
- **Credentials.** API keys and OAuth tokens go into the macOS Keychain, Linux Secret Service or Windows DPAPI. When no credential store is available, they fall back to an owner-only database, unless you require the native store. On macOS, each credential is encrypted with AES-256-GCM under its own key held in the Keychain, which lifts the Keychain tool's 4 KB input limit. Every write is read back and verified. Migrating old plaintext rows purges them from the database files. Vault errors never include subprocess output or secret material.
- **Subprocess hygiene.** Chud Code's server passwords and common provider API keys (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY` and similar) are removed from the environment of shell commands and local MCP servers. Everything else is forwarded so developer tools keep working, including credential-bearing variables such as `GITHUB_TOKEN`, `AWS_*` and `SSH_AUTH_SOCK`. Neither the scrubbing nor the sandbox hides those.
- **Local service.** The server binds to loopback with a random password. It refuses to expose itself on a non-loopback address without a strong password and an explicit opt-in. It also rejects untrusted browser origins, and blocks model-written Code Mode scripts from credential, provider and trust endpoints. Provider probes reject cloud-metadata addresses, sensitive ports and cross-origin redirects, and stored provider keys are only sent to the origin they were saved for.
- **OS shell sandbox** (opt-in: `--sandbox sandbox` or `--sandbox strict`). Shell commands run under Bubblewrap on Linux or Seatbelt on macOS. In this mode:
  - Commands can write only to the workspace, a temporary directory, and the project's shell-output directory, where Chud Code collects long output. On Linux each command gets a private `/tmp`; on macOS the system temporary directories are shared.
  - Network access is blocked unless you allow it.
  - Credential directories such as `~/.ssh` and `~/.aws`, and Chud Code's own configuration, data and state directories, are hidden. The project's shell-output directory stays visible, and so does a workspace that itself sits inside one of these directories, such as a Chud-managed worktree.
  - Chud Code's plugin and tool cache is readable but write-protected.
  - In strict mode, `.git/hooks` and `.chud` are read-only.

  The sandbox fails closed: if it can't start, the command doesn't run.

**Verified on RC7.** A host-side acceptance harness drives the compiled binary. A scripted model makes it run a probe inside the sandbox, and the probe attempts each forbidden operation. Verdicts come from outside the sandbox: synthetic sentinel files, file hashes and a loopback canary listener. The harness runs in strict mode with permission prompts bypassed, so only the OS boundary stands between the probe and the host.

| Platform | Backend | Result |
| --- | --- | --- |
| Linux x86-64 | Bubblewrap | 90/90 checks across 3 profiles and 2 directory layouts |
| macOS Apple Silicon | Seatbelt | 90/90 checks across 3 profiles and 2 directory layouts |

As a negative control, the harness was also run on Linux with the sandbox turned off. All ten escape checks then failed in every combination, while the five functional checks still passed. A probe that gets out is therefore caught.

These are native enforcement results. Separately, unit tests check the Bubblewrap arguments and Seatbelt profiles that Chud Code generates; those verify policy generation, not enforcement. The harness, both reports and instructions for reproducing the runs are in [docs/verification](docs/verification/README.md).

**Limits.** These are documented in detail in [SANDBOXING.md](docs/security/SANDBOXING.md) and [THREAT_MODEL.md](docs/security/THREAT_MODEL.md).
- The sandbox covers shell commands only. It does not cover Chud Code itself, its built-in file tools, trusted plugins or MCP servers; those are governed by permissions and Workspace Trust.
- On macOS, sandboxed commands can write to the shared system temporary directories. On Linux, each command gets a private `/tmp`.
- When the workspace is itself inside Chud Code's data directory, for example a Chud-managed worktree, that directory is not hidden.
- Native Windows has no shell sandbox and refuses to start one; use WSL2.
- The sandbox profiles don't specifically restrict access to the OS credential services (the macOS Keychain, the Linux Secret Service). Item-level access controls still apply. This boundary has not been tested.
- Nothing here makes it safe to run an agent unattended with permission prompts bypassed on a machine you care about. For hostile code, use a disposable VM or container.

![Workspace Trust prompt](docs/screenshots/tui-workspace-trust.png)

[SECURITY.md](SECURITY.md) · [Workspace Trust](docs/security/WORKSPACE_TRUST.md) · [Credentials](docs/security/CREDENTIALS.md) · [Sandboxing](docs/security/SANDBOXING.md) · [Threat model](docs/security/THREAT_MODEL.md) · [Advisories](docs/security/ADVISORIES.md)

## Local and hosted inference

Chud Code does not include a model, an inference engine or a hosted service. You start a server, and `/local` connects to it.

| Backend | Wizard default | Notes |
| --- | --- | --- |
| llama.cpp (`llama-server`) | `127.0.0.1:8080/v1` | Start it with `--jinja` for structured tool calls. Size `-c` to your KV-cache budget. |
| Ollama | `127.0.0.1:11434/v1` | Auto-discovered. Set `num_ctx` large enough for coding. |
| LM Studio | `127.0.0.1:1234/v1` | Auto-discovered |
| vLLM | `127.0.0.1:8000/v1` | Needs `--enable-auto-tool-choice` and a `--tool-call-parser` |
| SGLang | `127.0.0.1:30000/v1` | OpenAI-compatible preset. Not yet tested against a live server. |
| LiteLLM and other gateways | `127.0.0.1:4000/v1` | Bearer-key authentication, and reads extended model metadata when the gateway exposes it |
| Any OpenAI-compatible endpoint | Custom URL | Loopback, LAN, Tailscale or HTTPS |

The wizard discovers models from the server's metadata without running inference. It shows where each capability claim came from, masks API keys as you type, and writes configuration without discarding your comments or other settings. Capability diagnostics send a small completion and a test tool call, and they run only after you confirm, because a gateway may charge for them. A server that lists models can still fail at tool calling, so diagnostics check that separately. Being able to speak the protocol does not guarantee that a particular model or chat template works well as an agent.

Hosted providers come from the inherited OpenCode provider catalog, through `/connect` (API keys and OAuth where the provider supports it). Set `CHUD_DISABLE_MODELS_FETCH=1` to use only the bundled model catalog. See [LOCAL_INFERENCE.md](docs/LOCAL_INFERENCE.md) and [PROVIDERS.md](docs/PROVIDERS.md).

![Local inference backends](docs/screenshots/tui-wizard-backends.png)

## Commands

| In the TUI | Does |
| --- | --- |
| `/local` (also `/providers`) | Configure, diagnose or remove local and custom inference endpoints |
| `/connect` | Sign in to a hosted provider |
| `/profile` | Switch the session's runtime profile |
| `/chudmeter` | Context use, profile, tools and token totals for this session |
| `/chud` | Diagnostics: trust state, profile, model and paths |
| `/trust`, `/trust-revoke` | Inspect, grant or revoke Workspace Trust |
| `/compact` | Summarize the session to free context |
| `/nothingeverhappens` | Read-only Plan mode |
| `/itssoover` | Cancel the current generation |
| `/wereback` | Resume an earlier session |

| From the shell | Does |
| --- | --- |
| `chud run [--profile …] [--format json] "…"` | Headless or scripted run. Supports `--continue`, `--session`, `--fork` and `--worktree`. |
| `chud runtime profiles` / `report <session>` | List profiles. Report what each request contained (`--json`). |
| `chud trust status\|allow\|session\|revoke\|list` | Workspace Trust from the command line |
| `chud auth login [local]` / `list` / `logout` | Manage provider credentials |
| `chud serve`, `chud acp` | HTTP API server; Agent Client Protocol server |
| `chud mcp`, `chud plugin`, `chud models`, `chud session` | MCP servers, plugins, model catalog, sessions |

`Ctrl+P` opens the command palette. Plugins, MCP servers, language servers, skills, subagents and Code Mode are inherited from OpenCode and keep working, under Workspace Trust. Chud Code does not promise compatibility with every OpenCode plugin or future upstream release.

## What's inherited and what's new

| Inherited from OpenCode 2.4.4 | Added by Chud Code |
| --- | --- |
| Session runner, durable execution, compaction, retries | Runtime profiles, deferred tools, `chud_tools`, Experimental elision and recall |
| Tools, Code Mode, subagents, worktrees | Request-composition journal, `chud runtime report`, Chudmeter |
| Provider adapters and catalog, OAuth sign-in | `/local` wizard, endpoint discovery and diagnostics, hardened probe endpoints |
| Plugins, MCP, language servers, skills | Workspace Trust with fingerprint pinning |
| Permission rules, Plan mode, server API, ACP | Native credential vaults, environment scrubbing, OS shell sandbox, service hardening |
| Terminal UI framework | Chud identity, commands and portrait; standalone installers; SBOM |

Chud Code has its own executable (`chud`), configuration, database, credential-store entries and service ports, so it can sit beside an OpenCode installation without touching it.

## Platform support

| Platform | `v0.2.0-rc7` |
| --- | --- |
| Linux x86-64 (glibc 2.35+) | Primary: tested natively |
| macOS Apple Silicon | Primary: tested natively |
| Linux ARM64, macOS Intel, Windows x86-64 and ARM64 | Experimental: cross-compiled, not tested natively |

Each release publishes six archives, the installers, a CycloneDX SBOM and `SHA256SUMS`. The `v0.2.0-rc7` tag is the exact source the binaries were built from. The executables were rebuilt from it after a documentation-only revision and are byte-identical to the build that passed native acceptance. Binaries are not code-signed or notarized, and byte-for-byte reproducible builds are not claimed. [Release notes](docs/releases/v0.2.0-rc7.md) · [Changelog](CHANGELOG.md)

## Development

Requires Bun 1.4.4.

```bash
bun install --frozen-lockfile
bun run dev --standalone
bun --bun run check
bun run test
```

[Contributing](CONTRIBUTING.md) · [Development](docs/DEVELOPMENT.md) · [Testing](docs/TESTING.md) · [Benchmarking](docs/BENCHMARKING.md) · [Upstream sync](docs/UPSTREAM_SYNC.md)

## Design influences, license and attribution

Chud Code's source derives from [OpenCode](https://github.com/anomalyco/opencode) v2.4.4 (`ebb8e752`), under the MIT license. Much of the code is OpenCode's, and original copyrights are preserved.

The runtime profiles adapt ideas, not code, from two other harnesses:
- From [Pi](https://github.com/earendil-works/pi): a small default tool set, tools offered on demand, and context transforms as pure functions.
- From [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness): profiles as named compositions, and reports folded from session events.

Ratcheted elision follows OpenCode's own image-bounding technique. Chud Code does not implement either harness's architecture, extension system or agent loop. The inspected revisions are recorded in [SOURCE_PROVENANCE.md](docs/research/SOURCE_PROVENANCE.md).

See [NOTICE](NOTICE) for attribution and the portrait artwork disclosure, and [CONTRIBUTORS.md](CONTRIBUTORS.md) for upstream contributors. Chud Code is not affiliated with or endorsed by OpenCode, Anomaly or the authors of Pi or DeepSeek Harness.

<sub>Open source. Model agnostic. Terminally online.</sub>
