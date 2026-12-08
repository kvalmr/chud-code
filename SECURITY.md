# Security policy

## Reporting a vulnerability

Report suspected vulnerabilities privately through [GitHub Private Vulnerability Reporting](https://github.com/kvalmr/chud-code/security/advisories/new). Do not post secrets or exploit details in public issues. Include the version, platform, deployment mode (TUI, `chud run`, `chud serve` or ACP), Workspace Trust and sandbox settings, and a minimal non-destructive reproduction. Report issues that also affect unmodified OpenCode to the OpenCode maintainers as well.

## Security model

Chud Code uses a single-operator trust model: whoever holds the server credential acts with the authority of the operating-system user running `chud`. Prefer standalone loopback operation, or an authenticated SSH, Tailscale or TLS transport for remote use.

- **Workspace Trust.** Unknown workspaces start restricted. Approving a workspace enables its repository extensions and pins fingerprints of their configuration. System and global deny rules remain authoritative after approval.
- **Prompt injection.** Model instructions are not an isolation boundary. Permission rules, Workspace Trust and the shell sandbox are the enforcement layers.
- **Credentials.** Secrets are stored in the native credential vault (macOS Keychain, Linux Secret Service, Windows DPAPI) and each write is verified by reading it back. Where no vault is available, the default mode falls back to an owner-only database; `CHUD_CREDENTIAL_STORE=native` refuses that fallback. Subprocess diagnostics are allowlisted so credential material does not reach logs or error messages.
- **Shell environment.** Chud Code's server passwords and common provider API keys are scrubbed from shell and local MCP child processes. Other variables, including credential-bearing ones such as `GITHUB_TOKEN`, `AWS_*` and `SSH_AUTH_SOCK`, are forwarded.
- **Shell sandbox.** Optional Bubblewrap (Linux) and Seatbelt (macOS) sandboxes confine shell-tool child processes. Writes are limited to the workspace, a temporary directory and the project's shell-output directory. Credential directories and Chud Code's configuration, data and state are hidden, with the documented exceptions for that output directory and for a workspace located inside them. The sandboxes do not isolate the main process, trusted plugins or MCP servers. Native Windows sandbox requests fail closed.

## Platform verification

Linux x86-64 and macOS Apple Silicon are the primary platforms; the executables published for them are tested natively before release, and the release notes state exactly which checks were run on which build. Linux ARM64, macOS Intel and Windows x86-64/ARM64 builds are cross-compiled and experimental: they are not natively tested.

Shell-sandbox enforcement in `v0.2.0-rc7` was verified natively on Linux x86-64 (Bubblewrap) and macOS Apple Silicon (Seatbelt) with a host-side acceptance harness: 15 checks for each of the three runtime profiles and two directory layouts, in `strict` mode with permission prompts bypassed, 90/90 on each platform. `sandbox` (non-strict) mode and the experimental targets were not natively tested. See [docs/verification](docs/verification/README.md). Release binaries are not code-signed or notarized; published SHA-256 checksums establish file integrity only.

[Workspace Trust](docs/security/WORKSPACE_TRUST.md) · [Credentials](docs/security/CREDENTIALS.md) · [Sandboxing](docs/security/SANDBOXING.md) · [Threat model](docs/security/THREAT_MODEL.md) · [Advisories](docs/security/ADVISORIES.md)
