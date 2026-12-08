# Context engineering

What a Chud request contains, how it is measured, and what each profile changes.
Status labels: **implemented**, **inherited** (upstream OpenCode, unchanged), **deferred**.

## Measured composition (mock provider, real runtime)

First primary request of the `explore` benchmark task in a fresh repository, `openai-compatible` mock
model with a 128k window, `v0.2.0-rc7` (`../benchmarks/2026-12-08-rc7-mock-profiles.json`). Estimates are
characters / 4.

| Component                    |          Classic |            Lean | Source of the difference                                                                       |
| ---------------------------- | ---------------: | --------------: | ---------------------------------------------------------------------------------------------- |
| System prompt + instructions |            3,149 |             885 | Code Mode catalog and skill catalog dropped while `execute`/`skill` are deferred               |
| Tool schemas                 | 3,536 (12 tools) | 1,813 (7 tools) | `subagent`, `question`, `execute`, `webfetch`, `websearch`, `skill` deferred                   |
| History                      |               15 |              15 | —                                                                                              |
| **Total**                    |        **6,700** |       **2,713** | −59%                                                                                           |

The largest single item in a Classic request is not the base prompt but the Code Mode catalog rendered
into instructions, followed by the `subagent`, `shell`, `edit` and `question` tool schemas. This matches
the premise of Pi's small default tool set.

## Accounting

**Implemented.** For every primary request the `chud.runtime` hook measures the draft twice:
`baseline` (what Classic sends) and `sent`. Categories: system parts, tool schemas
(`{name, description, input}` JSON), history (text, reasoning, tool-call names and inputs) and tool
results. Media payloads are not counted. All figures are local estimates (`estimateMethod: "chars/4"`).

Provider-reported usage is separate: `session.step.ended.tokens` (input, output, reasoning, cache
read/write), summed in `chud runtime report` with `stepsWithUsage`, because a provider that reports
nothing produces zeros that must not be read as zero usage.

## Context-window enforcement and output reservation

**Inherited.** `SessionModelRequest.outputLimit` fits the output budget to the room left in the
window with a 1% headroom and a 15% estimate-error allowance; `SessionCompaction` triggers automatic
compaction from a configurable buffer (`compaction.buffer`) and precomputes summaries in the
background. Chud does not change these; Lean simply leaves more room.

## Compaction

**Inherited**, reviewed against Pi and upstream history:

- Auto compaction failure ends the step with `StepFailedError`; overflow recovery runs at most once
  per step (`recoverOverflow = false` after a compaction, `packages/core/src/session/runner/llm.ts:407`),
  so a failed compaction cannot loop. Closed upstream PRs #34029/#34261 targeted the same failure
  modes in an older code layout; the current runner already enforces both guards.
- Summary-input overflow is recovered by flattening history, shortening tool results and dropping
  the oldest complete exchanges (`flattenAndDropOldest`), never deleting stored history.
- The summary prompt preserves exact file paths, commands, error strings and unanswered user
  requests; with the `compaction_jobs` flag it lists subagents and background jobs.

Pi additionally tracks read and modified files across compactions (`extractFileOperations` in
`packages/coding-agent/src/core/compaction/compaction.ts` at `203feefb`). OpenCode's summary prompt
asks the model to preserve file paths but does not compute them. **Deferred**: a Chud compaction
hook that appends a computed `<files read/modified>` list from tool-call history to the summary
request. It needs its own regression tests against the compaction suite.

Lean leaves compaction requests unchanged (they use the `session.compaction` hook, not
`session.context`) so summaries see full tool results.

## Tool-output bounding

**Inherited**: `ToolOutput` caps each tool result and stores overflow out of band; images are
bounded by a ratcheting byte budget (`boundImages`).

**Implemented (experimental profile)**: stale tool-result elision with bounded `recall`. Large
(≥ 2k chars), non-error results (excluding `question` and `skill` outputs) are replaced in
the model-facing request by a deterministic marker naming the tool, call ID, and size once kept
output exceeds 96k chars, cutting back to 48k; the newest result is never elided; the database keeps
everything. The model can inspect bounded slices (`<= 12,000` chars) or substring matches of any
completed tool output in the current session via `chud_tools` `recall`, subject to current session
`Permission` rules.

The marker says explicitly that the output was elided and is preserved in history, so a summary or
marker is never presented as the original record.

## Prompt-cache preservation

These are design objectives. They keep the request prefix stable so that providers and servers that
cache prompt prefixes can reuse it; whether a given provider, server or model actually does is outside
Chud Code's control and has not been measured.

- Lean's trailing system part goes after every inherited part, so the inherited prefix order
  (most-shared sources first, `packages/core/src/session/context.ts:219`) is kept.
- The deferred list and activations change only when the model enables a tool.
- Elision ratchets, so the request prefix changes at most once per threshold crossing.
- Lean changes the prefix relative to Classic by design. Switching a live session between profiles
  invalidates the cache once.

## Instruction selection

Lean drops only instruction sources mapped to a deferred tool (`DEFERRABLE_INSTRUCTIONS`):
`core/codemode`, `core/codemode-agents`, `core/mcp-guidance` (tied to `execute`) and
`core/skill-guidance` (tied to `skill`), across both initial system parts and mid-session
chronological `SystemMessage` (`<system-update>`) deltas. If another hook edited the initial
instructions part, Lean leaves it untouched and records `instructions.kept: false`. User
instructions, `AGENTS.md` updates, and project guidance are never selected away.
