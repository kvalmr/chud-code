<!--
  Built-in skill. Name and description are registered in code at
  packages/core/src/plugin/skill.ts. The body below becomes the skill's
  content.
-->

# Report a Chud Code Issue

Use this skill when the user wants to diagnose or report a Chud Code bug. Your
job is to turn the user's problem into an actionable bug report with clean,
redacted diagnostics and minimal reproduction steps.

**Important**: Chud Code is an independent fork. **Never** search or open issues
against `anomalyco/opencode` unless the user explicitly asks to check upstream
history.

## Workflow

1. Check local documentation (`README.md`, `docs/CHUD_ARCHITECTURE.md`,
   `docs/LOCAL_INFERENCE.md`, `docs/architecture/RUNTIME_PROFILES.md`) to verify
   expected behavior.
2. Collect the standard diagnostics below from the runtime snapshot at the end
   of this skill, running commands only for values marked unavailable.
3. Ask only for missing details required to reproduce or understand impact.
4. Draft the issue in the standard format below.
5. Only publish with `gh issue create` if the user explicitly names a Chud Code
   repository (`--repo <owner>/chud-code`) and confirms the title and body.

## Standard Diagnostics

- chud version: run `chud --version`.
- Client: TUI (`chud`), headless (`chud run`), or server (`chud serve`).
- Runtime profile: `classic`, `lean`, or `experimental` (`chud runtime profiles`).
- Model and provider: the provider and model ID in use when the problem happened.
- Operating system: `uname -a` on Unix-like systems, or `ver` on Windows.
- Terminal & shell: `$TERM`, `$TERM_PROGRAM`, `$COLORTERM`, `$SHELL`.
- Active plugins: inspect `chud.json(c)`, `~/.config/chud-code/cli.json`, and
  `.chud/plugins/` if applicable.

## Logs

Chud Code writes logs under the log directory named in the snapshot
(`~/.local/share/chud-code/log/`). Include only the ~20–40 lines around the
failure and redact all secrets, tokens, private URLs, and personal paths.

## Issue Format

```markdown
## Summary

<!-- One or two sentences describing the bug and impact. -->

## Environment

- chud version: <!-- value -->
- Runtime profile: <!-- classic / lean / experimental -->
- Client: <!-- TUI, run, or serve -->
- Model and provider: <!-- provider/model, or Not relevant -->
- OS: <!-- value -->
- Terminal: <!-- value -->
- Shell: <!-- value -->
- Active plugins: <!-- list or none -->

## Reproduction

1. <!-- step -->
2. <!-- step -->

## Expected Behavior

<!-- What should have happened. -->

## Actual Behavior

<!-- What happened instead, including exact redacted error text. -->
```
