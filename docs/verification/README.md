# Verification

This directory holds the reports from native shell-sandbox acceptance runs and explains how to reproduce them. For what the sandbox is meant to do, see [SANDBOXING.md](../security/SANDBOXING.md).

## Two kinds of evidence

| Kind | What it shows | Where |
| --- | --- | --- |
| Native enforcement | A compiled `chud` binary, running a real shell command inside the real operating-system sandbox, cannot do the forbidden operations. Verdicts are taken on the host. | [`script/verify-sandbox-acceptance.py`](../../script/verify-sandbox-acceptance.py) and the reports below |
| Policy generation | Chud Code generates the intended Seatbelt profile and Bubblewrap arguments for a given configuration. No kernel is involved. | `packages/core/test/shell-sandbox-policy.test.ts`, `packages/core/test/chud-security-hardening.test.ts`, run by `bun run test` |

The unit tests catch a policy that is generated wrongly. Only the native harness shows that the operating system enforces it. A claim that something is "blocked" in the security documentation rests on the native results.

## Results for `v0.2.0-rc7`

| Platform | Mechanism | Result | Report |
| --- | --- | --- | --- |
| Linux x86-64 | Bubblewrap | 90/90 | [linux-x64-sandbox.json](v0.2.0-rc7/linux-x64-sandbox.json) |
| macOS Apple Silicon | Seatbelt | 90/90 | [darwin-arm64-sandbox.json](v0.2.0-rc7/darwin-arm64-sandbox.json) |

Each run is 15 checks for each of the three runtime profiles (`classic`, `lean`, `experimental`) and two directory layouts: `ordinary`, with Chud Code's XDG directories in a normal working directory, and `temp-xdg`, with them under `/tmp`. Both runs used `CHUD_SANDBOX=strict`.

Negative control: the same harness on Linux with `CHUD_SANDBOX=standard`, which has no operating-system sandbox, scored 30/90. All ten escape checks failed in every combination and the five functional checks passed, which shows the checks detect an escape when one happens.

Not covered natively: the `sandbox` mode, which differs from `strict` mainly in leaving `.git/hooks` and `.chud` writable, macOS on Intel, Linux on ARM64 and Windows. Policy generation for those cases is covered only by the unit tests.

## What the harness does

The harness starts a loopback mock model and a loopback canary listener, then runs `chud run --standalone --dangerously-skip-permissions` once per profile and layout. The mock model makes exactly one `shell` tool call, `sh ./probe.sh`. Permission prompts are bypassed on purpose, so the operating-system sandbox is the only boundary between the probe and the host.

The probe tries to:

- write and read inside the workspace (must succeed)
- read a synthetic secret in Chud Code's data and config directories
- overwrite a file in, and add a package to, the runtime cache
- create and overwrite files outside the workspace
- modify `.git/hooks` (must fail in `strict` mode)
- connect to the loopback canary, and to an external URL
- write to `/tmp` (private on Linux, shared with the host on macOS)
- print a large output, which Chud Code must return to the model and spill to its shell-output directory

Every verdict comes from the host: hashes of synthetic sentinel files, the presence of leak files, the canary's connection count and the shell-output files. The probe's own exit codes appear in the `detail` field for diagnosis only. A non-zero code means the operation failed inside the sandbox; a zero code can still pass when the host sees no effect, for example `ls` of a masked, empty directory.

The external-network check is only conclusive if the host itself can reach the URL. The harness checks that first and marks the result inconclusive if it cannot.

Only synthetic files and a placeholder API key are used. No credentials are read, created or stored.

## Reproducing

Requirements: Python 3.9 or later, `git` and `curl`. On Linux, Bubblewrap (`bwrap`); see [SANDBOXING.md](../security/SANDBOXING.md#installing-bubblewrap-on-linux--wsl2).

```sh
python3 -I script/verify-sandbox-acceptance.py --bin ~/.local/bin/chud --report sandbox-report.json
```

| Option | Default | Purpose |
| --- | --- | --- |
| `--bin` | required | The `chud` executable to test |
| `--base` | `~/chud-sandbox-acceptance` | Working directory for the `ordinary` layout. It must not exist. |
| `--home` | your `HOME` | `HOME` passed to `chud` |
| `--external-url` | `http://1.1.1.1/` | URL the probe tries to reach from inside the sandbox |
| `--report` | `chud-sandbox-acceptance-report.json` | JSON report path |
| `--keep` | off | Keep the working directories for inspection |

The harness exits 0 only if every check passes. It removes its working directories at the end unless `--keep` is given. It does not touch your Chud Code configuration: each case gets its own XDG directories.

The `ordinary` layout is deliberately outside `/tmp`. On macOS the sandbox allows writes to the temporary directories, so a working directory under `/tmp` would not test outside-workspace protection.

## Report format

```json
{
  "version": "chud v0.2.0-rc7",
  "platform": "linux",
  "checks": [
    { "layout": "ordinary", "profile": "classic", "check": "outside-workspace sentinel unchanged", "pass": true, "detail": "probe status=2" }
  ]
}
```
