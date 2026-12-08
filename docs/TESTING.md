# Testing

Use Bun 1.4.4. Keep credentials, sessions and installed services out of test environments. The root test runner (`script/test.ts`) gives every suite a temporary HOME and XDG root and removes provider credentials, `CHUD_*` and `OPENCODE_*` variables from the environment.

## Standard gate

CI runs these on every push and pull request:

```bash
bun install --frozen-lockfile
bun --bun run check
bun run typecheck:tsc
bun run test
CHUD_VERSION=0.2.0-dev CHUD_CHANNEL=rc bun run build
python3 script/verify-chud-runtime.py
CHUD_VERIFY_PROFILE=lean python3 script/verify-chud-runtime.py
CHUD_VERIFY_PROFILE=experimental python3 script/verify-chud-runtime.py
```

`bun run test` runs the full suites of most workspaces, plus selected Core, CLI and TUI files: the Chud runtime, Workspace Trust, credential, permission, Plan, plugin-supervisor and plugin-resolution regressions. It stops at the first failing workspace.

The runtime verifier must run against an `rc` or `latest` build. It checks release behavior: the `chud.db` database and the standard tool set. A `local` build enables every experimental flag and uses `chud-local.db`, so the verifier fails against it. The verifier owns temporary homes, databases, process groups and a loopback model server. It exercises real tools, session persistence, continuation, Plan edit denial, authenticated command dispatch, installer and uninstaller behavior, disabled auto-upgrade and OpenCode coexistence.

## Comprehensive suite

```bash
bun run test:all
```

This runs every workspace's full suite with the same isolation, continues past failures and lists the failing workspaces at the end. The `Chud Code comprehensive tests` workflow runs it nightly. Some tests depend on the environment:

| Test                                               | Requirement                                                                                           | Without it             |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ---------------------- |
| `core` `test/plugin/provider-gitlab-oauth.test.ts` | Free `127.0.0.1:8080`, the fixed GitLab OAuth callback                                                | Skipped with a warning |
| `tui` `test/session-find.test.tsx`                 | Network access to download the tree-sitter Bash grammar, or a cached copy in `$XDG_DATA_HOME/opentui` | One test fails         |

## Focused tests

Run focused tests from a package directory:

```bash
(cd packages/core && bun run test test/chud-runtime.test.ts test/permission.test.ts)
(cd packages/server && bun test test/chud-workspace-trust.test.ts)
(cd packages/tui && bun test test/chud.test.tsx test/chud-onboarding.test.tsx)
```

A package's own test command does not isolate HOME. Use the root runner, or set `HOME` and the `XDG_*` variables to temporary directories, when a test touches configuration or credentials.

## Other harnesses

- `script/chud-bench.py` compares runtime profiles through the compiled binary. See [BENCHMARKING.md](BENCHMARKING.md).
- `script/verify-chud-pty.py` drives the TUI in a private tmux server and renders screenshots. It needs tmux and Pillow; set `CHUD_VERIFY_SCREENSHOTS` to a scratch directory.
- `python3 -I script/verify-sandbox-acceptance.py --bin <chud>` checks native shell-sandbox enforcement through the compiled binary, with host-side verdicts. See [verification/README.md](verification/README.md).
- On macOS, `node script/verify-macos-keychain-synthetic.mjs --bin <chud>` exercises the Keychain credential envelope with synthetic credentials. It keeps the real HOME so the login Keychain is found and isolates Chud's configuration, database and envelope in temporary XDG roots.

Cross-compiling a target and inspecting its binary header do not test it at runtime. Native Windows testing is welcome but is not required for a contribution.
