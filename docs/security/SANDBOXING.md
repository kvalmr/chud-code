# Chud Code — OS Shell Execution Sandboxing

Chud Code provides **opt-in, fail-closed OS-level shell command sandboxing** (`--sandbox` / `CHUD_SANDBOX`) to restrict what child shell commands spawned by the `shell` tool can write, read, and reach over the network.

---

## 1. Exact Scope Boundary (What Is and Is Not Sandboxed)

What the sandbox covers, and what it does not:

- **Sandboxed when `--sandbox sandbox` or `--sandbox strict` is active**:
  - Every command executed through `Shell.Service` (the model-invoked `shell` tool in interactive TUI, `chud run`, and `chud serve`). Persistent background shell daemons are bypassed when sandboxing is active so every shell invocation runs inside a fresh kernel sandbox.
- **NOT sandboxed by `ShellSandbox`**:
  - The main Chud Code Bun/Node process itself.
  - Built-in non-shell tools (`read`, `edit`, `write`, `patch`, `webfetch`), which are governed by `Permission.Service`, `FileAccess.Service`, and `imds-guard.ts`.
  - Trusted in-process JavaScript/TypeScript plugins (`plugins` / `.chud/plugins`).
  - Configured local `stdio` MCP server processes.

> **Defense in Depth**: Because plugins and local `stdio` MCP servers run outside the shell sandbox, **Workspace Trust (`restricted` mode by default)** blocks repository-supplied plugins and MCP servers unless you explicitly trust the repository ([WORKSPACE_TRUST.md](WORKSPACE_TRUST.md)). For adversarial malware analysis or untrusted builds with `--dangerously-skip-permissions`, run `chud` itself inside a disposable container or VM.

---

## 2. Sandbox Modes & CLI / Environment Controls

| Mode | Flag / Env | Behavior When Native Backend Exists | Behavior When Native Backend Is Missing |
| --- | --- | --- | --- |
| `standard` **(Default)** | `--sandbox standard` / `CHUD_SANDBOX=standard` | Host shell execution gated by `Permission.Service` (`ask`/`allow`/`deny`) and child-process scrubbing of server passwords and provider API keys | N/A |
| `sandbox` | `--sandbox sandbox` / `CHUD_SANDBOX=sandbox` | Enforces native OS filesystem confinement, credential-path masking and network isolation (plus a PID namespace on Linux). `.git/hooks` stays writable in this mode | **Fails closed** (`SandboxUnavailableError`) — never silently falls back to unsandboxed execution |
| `strict` | `--sandbox strict` / `CHUD_SANDBOX=strict` | Everything in `sandbox`, **plus** makes `<workspace>/.git/hooks` and `<workspace>/.chud` read-only (a read-only bind on Linux, a write denial on macOS) so shell commands cannot plant Git hooks or mutate Chud extension configs | **Fails closed** (`SandboxUnavailableError`) |

Network control inside `sandbox` / `strict` modes:
- **Blocked by default** (`CHUD_SANDBOX_NET` unset): outbound and loopback sockets are isolated (`--unshare-net` on Linux `bwrap`; `(deny network*)` in macOS Seatbelt).
- **Explicit opt-in**: pass `--sandbox-allow-net` or set `CHUD_SANDBOX_NET=host` (`1` / `allow`) when a sandboxed test or package manager legitimately needs network access.

```bash
# Run interactive TUI with strict OS shell sandboxing (no network in shell tool):
chud --sandbox strict

# Run non-interactive task with OS shell sandboxing + network access allowed:
chud --sandbox sandbox --sandbox-allow-net run "Run cargo test"
```

---

## 3. Platform Backend Matrix

| Platform | Backend | Support Tier & Verification Status | Isolation Policy Enforced |
| --- | --- | --- | --- |
| **Linux x86-64 (`linux-x64`) & WSL2** | Bubblewrap (`/usr/bin/bwrap`) | **Verified Primary — Natively Verified** (`v0.2.0-rc7`: 90/90 host-side acceptance checks with `bwrap` 0.11.1 on Linux x86-64, `strict` mode; see [Verification](#verification)) | `--ro-bind / /`, `--dev /dev`, `--proc /proc`, `--tmpfs /tmp`, writable `--bind` only for canonical workspace + scratch output dir, `--unshare-pid --die-with-parent`, `--unshare-net` (unless `--sandbox-allow-net`), read-only `.git/hooks` & `.chud` in `strict` mode |
| **macOS Apple Silicon (`darwin-arm64`)** | Seatbelt (`/usr/bin/sandbox-exec`) | **Verified Primary — Natively Verified** (`v0.2.0-rc7`: 90/90 host-side acceptance checks on Apple Silicon, `strict` mode, including network denial and read masking of Chud Code's directories; see [Verification](#verification)). *(Apple marks `sandbox-exec` deprecated though still shipped in macOS 15.)* | Denies file writes outside the canonical workspace, the shared temporary directories (`/tmp`, `/private/tmp`, `/var/folders`, `/private/var/folders`) and the scratch output dir; denies reads and writes of the sensitive paths below and writes to Chud Code's cache; `(deny network*)` unless `--sandbox-allow-net`; read-only `.git/hooks` & `.chud` in `strict` mode |
| **Linux ARM64 (`linux-arm64`) & macOS Intel (`darwin-x64`)** | Bubblewrap (`bwrap`) / Seatbelt (`sandbox-exec`) | **Experimental (Cross-Compiled)** — shares the Linux/macOS sandbox implementations; **not yet natively runtime-verified** on ARM64 Linux or Intel macOS hosts | Same policy definitions as `linux-x64` / `darwin-arm64`; fails closed (`SandboxUnavailableError`) if `/usr/bin/bwrap` or `/usr/bin/sandbox-exec` is unavailable |
| **Native Windows (`windows-x64`, `windows-arm64`)** | None (AppContainer / Job Object kernel FS broker deferred) | **Experimental (Cross-Compiled) — Sandbox Unsupported Natively (Fails Closed)** | Requesting `--sandbox sandbox` or `--sandbox strict` on native Windows throws `SandboxUnavailableError` with explicit guidance to use **WSL2 (`bwrap`)** or a container/VM rather than claiming Windows `cmd.exe`/`powershell.exe` is sandboxed |

### Sensitive Host Paths Masked Inside `sandbox` & `strict` Modes

Even though `/` is mounted read-only so compilers and system runtimes (`git`, `python3`, `node`, `cargo`, `go`) execute normally, Chud Code masks sensitive host credential paths (`--tmpfs` on directories, `/dev/null` ro-bind on files under `bwrap`; `(deny file-read* file-write* ...)` under `sandbox-exec`):

- `~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.config/gcloud`, `~/.kube`, `~/.docker`, `~/.azure`, `~/.config/gh`
- `~/.config/chud-code`, `~/.local/share/chud-code`, `~/.local/state/chud-code` (including `chud.db`, `vault-keychain.json`, `vault-dpapi.json`, `service.json`, `chud.jsonc`), or the corresponding `XDG_*` directories. The one exception is the current project's shell output directory (`<data>/shell/<project>`), which stays readable and writable so commands can inspect their own saved output.
- `~/.config/opencode`, `~/.local/share/opencode`
- `~/.netrc`, `~/.npmrc`, `~/.pypirc`, `~/.git-credentials`

Chud Code's cache (`~/.cache/chud-code` or `$XDG_CACHE_HOME/chud-code`) holds plugin and provider packages and downloaded tool binaries that Chud Code itself loads and runs outside the sandbox. Sandboxed commands can read it but cannot write to it: on Linux because `/` is read-only, and on macOS through an explicit write denial that also applies when the cache sits under a temporary directory.

If the workspace itself is inside one of these directories (for example a Chud-managed worktree under `<data>/worktree`), that directory is not masked, so that the workspace stays usable.

### Temporary Directories: macOS and Linux Differ

- **Linux (`bwrap`)**: each sandboxed command gets a private, empty `/tmp` that disappears when it exits. Host files in `/tmp` are neither visible nor writable.
- **macOS (Seatbelt)**: sandboxed commands write to the real, shared temporary directories: `/tmp`, `/private/tmp` and `/var/folders` (which holds each user's `$TMPDIR` and per-user caches). Files written there persist and are visible to other processes, and other programs' files there can be modified. Chud Code's own configuration, data and state directories stay hidden, and its cache read-only, even when `XDG_*` points into these locations, with the shell-output and managed-worktree exceptions described above.

Do not keep anything that must not be modified by sandboxed commands in a shared temporary directory on macOS.

### Limits

- Writable locations inside the sandbox are the workspace (and the command's working directory), a temporary directory (private on Linux, shared on macOS) and the current project's shell-output directory under Chud Code's data directory.
- Environment scrubbing is separate from the sandbox. Chud Code's server passwords and common provider API keys are removed; other variables, including credential-bearing ones such as `GITHUB_TOKEN`, `AWS_*` and `SSH_AUTH_SOCK`, are forwarded to sandboxed commands ([credentials](CREDENTIALS.md#4-subprocess-environment-secret-scrubbing)).
- The sandbox profiles restrict filesystem paths and network sockets. They do not specifically restrict access to the operating system's credential services: the macOS Keychain through `/usr/bin/security`, or the Linux Secret Service over the D-Bus session bus. Whether a sandboxed command can reach them depends on the platform and on each item's access controls, and this has not been tested. Chud Code's own encrypted envelope (`vault-keychain.json`) is in its data directory, which sandboxed commands cannot read.

### Verification

Native enforcement is verified by [`script/verify-sandbox-acceptance.py`](../../script/verify-sandbox-acceptance.py), which drives the compiled `chud` binary with a scripted loopback model. The model makes one `shell` call that runs a probe inside the sandbox, and the probe attempts each forbidden operation. Every verdict is taken on the host, outside the sandbox: synthetic sentinel files and their hashes, leak files, a loopback canary listener's connection count and Chud Code's own shell-output files. The harness runs in `strict` mode with permission prompts bypassed, so only the operating-system boundary stands between the probe and the host. It uses only synthetic files and a placeholder API key.

`v0.2.0-rc7` results: 90/90 on Linux x86-64 (Bubblewrap) and 90/90 on macOS Apple Silicon (Seatbelt), 15 checks for each of three profiles and two directory layouts (ordinary, and Chud Code's XDG directories under `/tmp`). As a negative control on Linux with `CHUD_SANDBOX=standard` (no operating-system sandbox), all ten escape checks failed in every combination while the five functional checks passed. Reports and reproduction steps: [docs/verification](../verification/README.md).

Policy generation is tested separately by unit tests (`packages/core/test/shell-sandbox-policy.test.ts`, `chud-security-hardening.test.ts`), which check the Seatbelt profile and Bubblewrap arguments Chud Code generates. Those tests do not exercise kernel enforcement.

### Installing Bubblewrap on Linux / WSL2

If `--sandbox` reports `bwrap` is not installed:
- **Debian / Ubuntu / WSL2**: `sudo apt-get install bubblewrap`
- **Fedora / RHEL**: `sudo dnf install bubblewrap`
- **Arch Linux**: `sudo pacman -S bubblewrap`

*(Note: On Ubuntu 24.04+ with `kernel.apparmor_restrict_unprivileged_userns=1`, ensure the system `/etc/apparmor.d/bwrap` profile is installed by the `bubblewrap` package.)*
