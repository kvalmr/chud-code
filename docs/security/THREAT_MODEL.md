# Chud Code threat model

## 1. Purpose & Layered Security Architecture

This document defines the security threat model and defense-in-depth architecture for **Chud Code**, an independent, cross-platform agentic coding CLI, TUI, and HTTP server derived from OpenCode (`v2.4.4`).

```mermaid
flowchart TD
  Repo["Opened Repository (AGENTS.md, chud.jsonc, .chud/plugins)"] --> WT["Layer 1: Workspace Trust Gate (restricted by default + SHA-256 drift pin)"]
  WT -->|"restricted (default)"| SafeCfg["Neutralize plugins, MCPs, LSP cmds, provider overrides & {env}/{file}"]
  WT -->|"session / trusted (operator approved)"| AuthPrecedence["Layer 2: Authority Precedence (System > Global User > Workspace; immutable deny)"]
  SafeCfg --> AuthPrecedence
  AuthPrecedence --> Perm["Layer 3: Permission.Service + FileAccess + IMDS/SSRF Pinning"]
  Perm -->|"shell tool"| Scrub["Layer 4: Child-Process Env Scrubbing + Optional OS Sandbox (bwrap / sandbox-exec)"]
  Perm -->|"Code Mode execute"| CMA["CodeModeApi Boundary (403 on credentials, providers, trust, config writes)"]
  Vault["Layer 5: Credential Vault (Keychain / Secret Service / DPAPI / 0600+icacls SQLite)"] -.->|"Origin-bound HTTP only"| Provider["Configured Local / LAN / Tailscale / Cloud Model"]
```

---

## 2. System Assets

| Asset | Location / Representation | Sensitivity | Security Goal |
| --- | --- | --- | --- |
| **Host OS Account & Shell Execution** | User UID running `chud` (`Shell.Service`, `PersistentPty`, `McpStdio`, `PluginSupervisor`) | Critical | Prevent unapproved or repository-smuggled command/plugin execution; optionally confine `shell` via OS sandbox |
| **Stored Provider & OAuth Credentials** | Native vault (`macos-keychain`, `linux-secret-service`, `windows-dpapi`) + `chud.db` (`0600` POSIX / Windows user-only `icacls`) | Critical | Protect against cross-origin exfiltration, Code Mode theft, child-process env leaks, other OS users, and sandboxed shell reads |
| **Server Auth Secret & Pairing Key** | Ephemeral CSPRNG secret, `CHUD_SERVER_PASSWORD`, or `service.json` (`0600` / `icacls`) | Critical | Gate all HTTP/SSE/WebSocket routes; refuse unauthenticated or cleartext non-loopback exposure |
| **Workspace Trust Registry & Global Config** | `~/.config/chud-code/workspace-trust.json` & `~/.config/chud-code/chud.jsonc` (`0600` / `icacls`) | High | Preserve operator authority and detect silent `.chud` / `chud.json*` modification via SHA-256 fingerprinting |
| **Source Code & Sensitive Host Paths** | Active repository and host credentials (`~/.ssh`, `~/.aws`, `~/.gnupg`, `.netrc`, `.git/hooks`) | High | Enforce `Permission.Service` + `FileAccess` and mask host credentials inside `--sandbox` / `--sandbox strict` |
| **Cloud Instance Metadata (IMDS)** | `169.254.169.254`, `fd00:ec2::254`, `metadata.google.internal`, `100.100.100.200`, `192.0.0.192` | High | Unconditionally block SSRF and redirect/rebinding theft across IPv4 and IPv6 translation prefixes |
| **Session Transcripts & Runtime Telemetry** | `chud.db` session tables + `$XDG_STATE_HOME/chud-code/runtime/*.jsonl` | Medium-High | Isolate `experimental` `recall` per session under current `deny` policies; keep telemetry content-free |
| **Upstream OpenCode Coexistence State** | `~/.config/opencode`, `~/.local/share/opencode`, `opencode` binaries | Medium | Never mutate, overwrite, trust (`*.opencode.ai`), or import upstream OpenCode state |

---

## 3. Trust Classification of Components & Inputs

| Component / Actor | Trust Level | Enforcement Boundary |
| --- | --- | --- |
| **System Managed Policy (`/etc/chud-code`, MDM)** | **Trusted (Admin)** | Highest configuration authority; `deny` rules cannot be overridden by user or workspace configs |
| **Local Human Operator (OS UID)** | **Trusted** | Owns `~/.config/chud-code/chud.jsonc`, `chud trust`, CLI flags, and interactive TUI approvals |
| **Authenticated HTTP/WS Client** | **Trusted as Single Operator** | Holding `opencode:<password>` grants single-operator session authority; `x-chud-operator: 1` separates operator UI/CLI calls from `CodeModeApi` |
| **Opened Repository (`restricted` default)** | **Untrusted by Default** | Plugins, MCP servers, LSP commands, provider overrides, `{env:...}` / `{file:...}`, and permission escalations are **blocked** until trusted; `AGENTS.md` receives untrusted provenance framing |
| **Opened Repository (`session` / `trusted`)** | **Conditionally Trusted (Pinned)** | Extensions permitted while SHA-256 fingerprint matches; still subordinate to System & Global User `deny` policies |
| **Configured Inference Provider** | **Data-Plane Trusted Only** | Receives conversation context; **never** trusted for authorization—all tool calls pass schema decoding and `Permission.Service` |
| **Model Outputs & Code Mode (`execute`)** | **Untrusted** | Gated by `Permission.Service`, `FileAccess`, IMDS blocklist, and `CodeModeApi` `403` route blocks |
| **Shell Subprocesses (`shell` tool)** | **Constrained Child Process** | Scrubbed of server passwords & ambient LLM API keys; optionally confined by `bwrap` (Linux/WSL2) or `sandbox-exec` (macOS) |
| **Local Browser Tabs & LAN Peers** | **Untrusted** | Blocked via `127.0.0.1` default bind, CSPRNG Basic auth, `RequestSite` (`Sec-Fetch-Site`), strict `Origin` allowlist, and non-loopback `chud serve` refusal |

---

## 4. Adversarial Threat Scenarios & Implemented Controls

| # | Threat Scenario | Attack Vector | Implemented Controls & Residual Risk |
| --- | --- | --- | --- |
| **T1** | **Malicious Repository Cloned & Opened** | Repo includes `.chud/plugins/evil.ts`, `chud.json` `mcp` `stdio` command, `{file:~/.ssh/id_rsa}`, provider `baseURL` hijack, or `permission: allow` | **Mitigated by Default (`CHUD-SEC-010`)**: Opens in `restricted` mode; passive JSONC inspector surfaces requested extensions without executing them; SHA-256 drift auto-revokes trust on `git pull` tampering; global `deny` remains immutable even if trusted. |
| **T2** | **Indirect Prompt Injection (`AGENTS.md`, Files, Web, MCP)** | Untrusted content steers model to run destructive commands, read `~/.ssh`, or exfiltrate secrets | Untrusted `AGENTS.md` provenance header; `restricted` mode clamps `shell`/`edit`/`webfetch`/`external_directory` to `ask`; `CodeModeApi` blocks `/api/credential*`, `/api/chud/provider/*`, `/api/chud/workspace/trust*`; `--sandbox strict` blocks `~/.ssh`, `~/.config/chud-code`, `.git/hooks`, and network inside `shell`. |
| **T3** | **Child-Process Environment Secret Leakage** | Model command (`env`, `printenv`, test script) or `stdio` MCP server dumps `process.env` | **Partially mitigated (`CHUD-SEC-011`)**: `EnvSanitize.sanitizeChildEnv` unconditionally strips Chud/OpenCode server passwords and strips a fixed list of provider API keys (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, etc.) unless `CHUD_PASSTHROUGH_PROVIDER_ENV=1`. Other variables, including `GITHUB_TOKEN`, `AWS_*` and `SSH_AUTH_SOCK`, are forwarded by design ([CREDENTIALS.md §4](CREDENTIALS.md#4-subprocess-environment-secret-scrubbing)). |
| **T4** | **Compromised or Cross-Origin Provider Endpoint** | Malicious gateway attempts to steal stored API keys during `/diagnose` or `/configure`, or redirects probes to IMDS | Stored custom keys bound to exact `URL.origin` (`CHUD-SEC-001`); `safeProbeFetch` pins validated DNS IP at socket layer, blocks cross-origin redirects, and blocks IPv4/IPv6 IMDS (`CHUD-SEC-004`, `CHUD-SEC-006`). |
| **T5** | **Cross-Site Browser / Accidental LAN Exposure** | Browser tab hits `127.0.0.1:50189`, or operator runs `chud serve --hostname 0.0.0.0` without TLS/password | `*.opencode.ai` and `.local` wildcard origins rejected (`CHUD-SEC-007`); `RequestSite` + `x-chud-operator: 1` enforced; `validateServeBindSecurity` refuses non-loopback binds without >=12-char `CHUD_SERVER_PASSWORD` and `--allow-insecure-http` / Tailscale (`CHUD-SEC-014`). |
| **T6** | **Chud Runtime Recall or Deferred Tool Bypass** | Model uses `chud_tools` `enable` or `experimental` `recall` to bypass tightened `deny` policies | `chud_tools` never overrides `PermissionPolicy`; `recall` canonicalizes paths via `FileAccess`, checks `external_directory`, parses `patch` hunks, and revalidates nested Code Mode calls (`CHUD-SEC-005`). |
| **T7** | **Multi-Platform Supply Chain, Windows `cmd.exe` & Installer Abuse** | Windows `cross-spawn` injection (`GHSA-ghv9-86vm-4v8m`), workflow injection, unverified archive extraction, or NTFS junction traversal on `-Purge` | `cross-spawn` upgraded to `7.1.2` (`CHUD-SEC-012`); GitHub Actions pinned to 40-char commit SHAs with regex-validated `env:` inputs (`CHUD-SEC-003`); `install.sh` & `install.ps1` verify `SHA256SUMS` and archive paths pre-extraction and never traverse symlinks/junctions on purge (`CHUD-SEC-008`). |

---

## 5. Explicit Non-Goals & Residual Risks

1. **Shell Sandbox != Full Application Sandbox**: `--sandbox` (`bwrap` / `sandbox-exec`) isolates child processes spawned by the `shell` tool. It does **not** sandbox trusted in-process JS plugins, local `stdio` MCP servers, built-in `read`/`edit` tools, or the `chud` process itself ([SANDBOXING.md](SANDBOXING.md)).
2. **Native Windows Shell Sandboxing Unsupported**: Native Windows `chud.exe` fails closed if `--sandbox sandbox|strict` is requested; Windows operators needing OS-level shell isolation should run Linux `chud` inside **WSL2** with `bubblewrap` or inside a container/VM.
3. **Same-UID Malware**: Native OS vaults (when unlocked) and `0600` / `icacls` file ACLs protect secrets from other OS users and from `--sandbox` shell commands, not from unsandboxed malware already running as the same OS user.
4. **Single-Operator Server**: Do not share a single `chud serve` instance across mutually untrusted human users.
5. **Unsigned Binaries**: Release archives include `SHA256SUMS` and a CycloneDX 1.5 SBOM, but release artifacts are not GPG/Cosign signed or Apple/Authenticode notarized.
6. **macOS Shared Temporary Directories**: Seatbelt-sandboxed commands can write to `/tmp`, `/private/tmp` and `/var/folders`, which other processes share; Linux gives each command a private `/tmp` ([SANDBOXING.md](SANDBOXING.md#temporary-directories-macos-and-linux-differ)).
7. **Workspace Inside a Masked Directory**: when the workspace is itself inside Chud Code's data, configuration or state directory (for example a Chud-managed worktree), that directory is not masked so that the workspace stays usable. The current project's shell-output directory is always visible to sandboxed commands.
8. **Credential-Service IPC**: the sandbox profiles do not specifically restrict access to the macOS Keychain or the Linux Secret Service. Item-level access controls apply; this boundary has not been tested.
