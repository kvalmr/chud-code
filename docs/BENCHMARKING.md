# Benchmarking runtime profiles

## Method

`script/chud-bench.py` is deterministic, local and mock-based. It runs the **compiled `chud` binary** (`chud run --standalone --profile <id>`) against a scripted OpenAI-compatible mock that records every request the runtime sends. Tools execute for real in a fresh git repository per run, sessions persist, and `chud runtime report --json` is read back and checked against what the mock observed.

```sh
CHUD_VERSION=0.2.0-rc7 CHUD_CHANNEL=rc bun run build
python3 script/chud-bench.py --out /tmp/report.json
python3 script/chud-bench.py --baseline /path/to/other/chud   # adds a byte-for-byte comparison of classic requests
```

Each run uses its own `HOME`, XDG roots, `TMPDIR` and configuration, a loopback mock, a placeholder API key and a 90-second timeout. The script exits non-zero if a task check fails, if the runtime report disagrees with the mock, or if a requested classic comparison fails.

| Task       | Script                                                    | Completion check                 |
| ---------- | --------------------------------------------------------- | -------------------------------- |
| `explore`  | `grep` → `read` → answer                                  | exit 0                           |
| `fix`      | `read` → `edit` → `shell` → answer                        | file content changed as intended |
| `deferred` | enable `webfetch` (skipped when already offered) → answer | final request offers `webfetch`  |
| `long`     | four `read`s of 30,000-character files → answer           | exit 0                           |

**What the numbers mean.** The model follows a script, so completion measures runtime mechanics (which tools are offered, executed and persisted), not reasoning quality. Token figures are estimates: the characters of each request part divided by four, not a provider's tokenizer count. The mock reports no usage, so provider token counts are absent by design. Wall time is dominated by process start-up and is not reported.

## Current results: `v0.2.0-rc7`, Linux x86-64, 2026-12-08

Raw data: [benchmarks/2026-12-08-rc7-mock-profiles.json](benchmarks/2026-12-08-rc7-mock-profiles.json). All 12 runs (4 tasks × 3 profiles) completed, and `chud runtime report` matched the request and tool-call counts the mock observed in all 12.

| Task     | Profile      | Requests | Tool calls | First request (est. tokens) | Last request | Sum over task | Tools offered |
| -------- | ------------ | -------: | ---------: | --------------------------: | -----------: | ------------: | ------------: |
| explore  | classic      |        3 |          2 |                       6,700 |        6,761 |        20,198 |            12 |
| explore  | lean         |        3 |          2 |                       2,713 |        2,774 |         8,237 |             7 |
| explore  | experimental |        3 |          2 |                       2,838 |        2,899 |         8,612 |             7 |
| fix      | classic      |        4 |          3 |                       6,699 |        6,789 |        26,973 |            12 |
| fix      | lean         |        4 |          3 |                       2,712 |        2,802 |        11,025 |             7 |
| fix      | experimental |        4 |          3 |                       2,837 |        2,927 |        11,525 |             7 |
| deferred | classic      |        1 |          0 |                       6,700 |        6,700 |         6,700 |            12 |
| deferred | lean         |        2 |          1 |                       2,714 |        2,931 |         5,645 |         7 → 8 |
| deferred | experimental |        2 |          1 |                       2,839 |        3,056 |         5,895 |         7 → 8 |
| long     | classic      |        5 |          4 |                       6,696 |       38,774 |       113,678 |            12 |
| long     | lean         |        5 |          4 |                       2,710 |       34,788 |        93,748 |             7 |
| long     | experimental |        5 |          4 |                       2,835 |       19,051 |        62,649 |             7 |

First-request composition for `explore`: Classic sends 3,149 estimated tokens of system prompt and 3,536 of tool schemas; Lean 885 and 1,813; Experimental 885 and 1,938. In the last request of `long`, tool results total 32,045 estimated tokens in Classic and Lean and 16,183 in Experimental, which elided two of the four file reads.

Relative to Classic, Lean's first request is 59% smaller and Experimental's 58%. In `long`, the last request is 10% (Lean) and 51% (Experimental) smaller, and the total of all request sizes over the task is 18% and 45% smaller.

What the data shows:

- Lean's fixed per-request overhead is about 4,000 estimated tokens lower than Classic's with the default tool set.
- A task that needs a deferred tool costs Lean one extra request. Its total was still lower than Classic's here.
- Experimental's elision only takes effect once tool output passes its 96,000-character trigger.
- No conclusion about real-model completion, latency or cost follows from these runs.

## Earlier results

Earlier builds were measured with the same script. Their raw data is kept for comparison; the figures are not current.

| Date       | Build                       | `explore` first request, C / L / E | `long` last request, C / L / E | Raw data                                             |
| ---------- | --------------------------- | ---------------------------------- | ------------------------------ | ---------------------------------------------------- |
| 2026-12-07 | `v0.2.0-rc4`                | 6,697 / 2,710 / 2,835              | 38,771 / 34,785 / 19,048       | [json](benchmarks/2026-12-07-rc4-mock-profiles.json) |
| 2026-12-05 | `v0.2.0-rc2`                | 10,506 / 2,756 / 2,881             | 42,580 / 34,831 / 19,094       | [json](benchmarks/2026-12-05-rc2-mock-profiles.json) |
| 2026-12-04 | development build           | 10,522 / 2,739 / 2,864             | 42,596 / 34,813 / 19,076       | [json](benchmarks/2026-12-04-mock-profiles.json)     |
| 2026-12-03 | first runtime-profile build | 6,713 / 2,671 / 2,671              | 38,787 / 34,745 / 18,829       | [json](benchmarks/2026-12-03-mock-profiles.json)     |

C, L and E are Classic, Lean and Experimental. The RC2-era builds used a longer Classic system prompt (about 6,950 estimated tokens against about 3,150 now). In the 2026-12-03 and 2026-12-04 runs, Classic requests were byte-identical to a build without runtime profiles for all four tasks, after normalizing the temporary path and date.

## Not yet measured

1. **Real models on the same fixtures.** The four tasks on a local llama.cpp model and on a hosted model per profile, with at least 10 seeds each, recording completion, provider tokens, cache reads and time to first token from `chud runtime report`.
2. **Harder fixtures:** multi-file refactors, unit-test generation, debugging a failing suite, and recovery from an interrupted run.
3. **Other harnesses:** the same model, prompts and repositories through other coding agents, each in its own isolated installation.
4. **Cost:** only from a provider's reported cost, never from estimates.
