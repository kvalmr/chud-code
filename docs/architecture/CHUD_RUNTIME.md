# Chud Runtime

Runtime architecture for turning Chud Code from a branded OpenCode build into an evolving
agent runtime, without forking the OpenCode engine. Status labels used below:
**implemented** (in code, tested), **designed** (specified here, not built), **deferred**.

Related documents: [RUNTIME_PROFILES.md](RUNTIME_PROFILES.md),
[CONTEXT_ENGINEERING.md](CONTEXT_ENGINEERING.md), [AGENT_LIFECYCLE.md](AGENT_LIFECYCLE.md),
[../BENCHMARKING.md](../BENCHMARKING.md), [../research/SOURCE_PROVENANCE.md](../research/SOURCE_PROVENANCE.md).

## 1. How Chud actually runs a request (inherited, production path)

The production CLI, TUI, `chud run`, ACP and SDK all reach the same server-side runtime:
an Effect application assembled from `Context.Service` + `Layer` nodes
(`makeGlobalNode`/`makeLocationNode`). There is no separate legacy loop in the 2.4.4 tree;
`packages/core/src/v1` only migrates old data. A `chud run` request flows as follows:

| #   | Stage                                                                                                                                                                     | Source                                                                  |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| 1   | CLI resolves a server: private `--standalone` process or the background service                                                                                           | `packages/cli/src/services/server-connection.ts:51`                     |
| 2   | Session is created/resumed, prompt admitted to the durable inbox over HTTP                                                                                                | `packages/cli/src/run/run.ts`, `packages/cli/src/run/noninteractive.ts` |
| 3   | `SessionExecution` coordinator claims the session (write-ahead claim in the same transaction as `session.execution.started`)                                              | `packages/core/src/session/execution.ts:63`, `:89`                      |
| 4   | `SessionRunner.drain` advances the inbox, promotes input, runs steps                                                                                                      | `packages/core/src/session/runner/llm.ts:79`                            |
| 5   | `SessionContext.select`: agent, permission policy, **tool snapshot** (`registry.snapshot(policy, …)` filters denied tools), instruction sources                           | `packages/core/src/session/context.ts:160`, `:187`, `:219`              |
| 6   | `runStep`: auto-compaction check, `baseTranscript` (system prompt + instructions part + history)                                                                          | `llm.ts:247`, `:265`; `model-request.ts:107`                            |
| 7   | `SessionModelRequest.prepare`: copies tool definitions, triggers the **`session.context` hook**, builds the provider request, triggers `model.request` / HTTP hooks       | `packages/core/src/session/model-request.ts:272`, `:463`                |
| 8   | `SessionStep.attempt`: streams, publishes durable step/text/tool events, executes tools via `prepared.executeTool`                                                        | `packages/core/src/session/runner/step.ts:76`; `model-request.ts:445`   |
| 9   | Tool execution: `tool.execute.before` hook → tool body (which calls `Permission.assert`) → `tool.execute.after` hook. Calls to tools a request did not offer are rejected | `packages/core/src/tool.ts:208`, `:698-700`                             |
| 10  | Retry / overflow recovery / output-limit continuation; idle hook; terminal event releases the claim                                                                       | `llm.ts:300-420`, `:196`; `runner/retry.ts:57`                          |
| 11  | Projections update SQLite tables; clients render from projected messages and live events                                                                                  | `packages/core/src/session/projector.ts`                                |

Facts that shaped the design:

- **The hook bus is the extension seam.** `PluginHooks` (`packages/core/src/plugin/hooks.ts:91`)
  runs callbacks in registration order and lets them mutate the event. Built-in behavior already
  uses it (`OptimizePlugin`, `IdentityPlugin`, `VerbosityPlugin`).
- **Permission is enforced inside tool bodies, after `execute.before`.** A hook that rewrites a call
  rewrites it _before_ approval; nothing can change a call after approval. Denied tools never reach
  a request because the snapshot filters them first.
- **Durable events exist, durable payloads usually do not.** The bus defaults to `persist: false`
  (`packages/core/src/bus.ts:228`; server option `events.persist`), so `GET
/api/experimental/session/:id/log` replays only a watermark for a finished run. Projections are
  the source of truth for history.
- **Upstream already solved several Runtime wishes**: crash-safe write-ahead claims and restart
  continuation, stale tool/compaction settlement, single-shot overflow recovery, overflow-shrinking
  compaction, provider-cache-ordered instruction sources, subagent model selection, OTLP export only
  when `OTEL_EXPORTER_OTLP_ENDPOINT` is set. Chud reuses these rather than duplicating them.

## 2. Target architecture

```
           chud run --profile / chud --standalone --profile / session metadata / CHUD_PROFILE
                                         │
                                         ▼
 ┌────────────────────── inherited OpenCode runtime (unchanged) ──────────────────────┐
 │ SessionExecution → SessionRunner.drain → SessionContext.select → baseTranscript    │
 │        → SessionModelRequest.prepare ── session.context hook chain ──┐             │
 │                                       (Optimize, Identity, …, user)  │             │
 │                                                                      ▼             │
 │                                    ┌──── chud.runtime plugin (last) ────┐          │
 │                                    │ resolve profile (schema)           │          │
 │                                    │ measure baseline                   │          │
 │                                    │ ChudStrategy.pipeline[profile]     │          │
 │                                    │ write back only on success         │          │
 │                                    │ journal request composition        │          │
 │                                    └────────────────────────────────────┘          │
 │        → provider request → SessionStep.attempt → executeTool (rejects unoffered) │
 │        → durable bus events ──► chud.runtime subscriber ──► lifecycle journal      │
 └────────────────────────────────────────────────────────────────────────────────────┘
                                         │
                      $XDG_STATE_HOME/chud-code/runtime/<session>.jsonl (local only)
                                         │
                          chud runtime report  ◄── ChudRuntime.report (pure fold)
```

Components (all **implemented**):

| Component           | File                                                                                               | Role                                                                                                                                                                             |
| ------------------- | -------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ChudRuntime`       | `packages/schema/src/chud-runtime.ts`                                                              | Profile IDs and definitions, `resolve()`, journal record types, lifecycle phase catalog, `lifecycleRecord()` privacy filter, `report()` fold. Pure; shared by Core, CLI and TUI. |
| `ChudStrategy`      | `packages/core/src/chud/strategy.ts`                                                               | `Strategy` contract, `leanTools`, `leanInstructions`, `elideStaleToolResults`, `pipeline`, `measure()`. Pure.                                                                    |
| `ChudJournal`       | `packages/core/src/chud/journal.ts`                                                                | Append-only local JSONL writer; failures never fail a request.                                                                                                                   |
| `ChudRuntimePlugin` | `packages/core/src/plugin/chud-runtime.ts`                                                         | Registers `chud_tools`, the `session.context` hook and the lifecycle subscriber. Last built-in plugin (`packages/core/src/plugin/internal.ts:279`).                              |
| CLI                 | `packages/cli/src/commands/commands.ts`, `handlers/runtime/*`, `run/run.ts`, `handlers/default.ts` | `--profile`, `chud runtime profiles`, `chud runtime report`.                                                                                                                     |
| TUI                 | `packages/tui/src/chud/dialog-chudmeter.tsx`                                                       | `/chudmeter` shows provider-reported context use, effective profile, enabled/deferred/restored tools, elided outputs and fallbacks; `/profile` switches profile.                                                                                                                                          |
| Benchmark           | `script/chud-bench.py`                                                                             | Deterministic profile comparison through the compiled binary.                                                                                                                    |

### Service contracts considered and what became of them

| Proposed contract                     | Decision                                               | Why                                                                                                                                                                                                         |
| ------------------------------------- | ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Context strategy                      | **Implemented** as `ChudStrategy.Strategy`             | Real use cases: Lean instruction selection, Experimental elision.                                                                                                                                           |
| Tool selection strategy               | **Implemented** (`leanTools`)                          | Largest measured cost in a request is tool schemas + Code Mode catalog.                                                                                                                                     |
| Runtime profile configuration         | **Implemented**                                        | Session metadata, env, CLI flag.                                                                                                                                                                            |
| Inference telemetry / session journal | **Implemented** as journal + pure report fold          | Durable payloads are not retained by default; a projection over a local journal is lower risk than enabling event persistence.                                                                              |
| Lifecycle hooks                       | **Reused** existing hooks; added a typed phase catalog | See [AGENT_LIFECYCLE.md](AGENT_LIFECYCLE.md). A second hook bus would duplicate `PluginHooks`.                                                                                                              |
| Compaction strategy                   | **Deferred**                                           | Upstream compaction is recent, extensively tested and already has overflow-shrink recovery; Lean leaves compaction requests untouched.                                                                      |
| Model selection strategy              | **Designed** (see §4)                                  | `experimental.model.resolve` hook already exists; routing needs an authorization design first.                                                                                                              |
| Agent driver                          | **Not wrapped**                                        | `SessionRunner.Service` is already a DI service; a Chud facade over it would add nothing. An alternative driver is deferred until a concrete policy needs one. Chud does not claim the loop is replaceable. |
| Execution backend                     | **Deferred**                                           | Upstream PR #68154 (MXC sandbox) is the right base; it is unmerged.                                                                                                                                         |

## 3. Architecture decision records

### ADR-001: Extend the inherited hook chain instead of adding a runtime layer

- **Context.** OpenCode 2.4.4 composes everything as Effect services and already exposes typed,
  ordered, mutable hooks at the request boundary. DeepSeek Harness makes every component a Cordis
  plugin; Pi passes callbacks (`transformContext`, `beforeToolCall`, …) into a small loop.
- **Decision.** Chud Runtime is one built-in plugin on the existing `session.context` hook, plus pure
  strategy functions. No Cordis dependency, no new service layer, no change to runner code.
- **Alternatives.** (a) Cordis-style plugin tree around the runner: rejected — would replace the
  Effect DI that already provides explicit dependencies and lifecycle scoping. (b) Patch
  `SessionModelRequest.prepare` directly: rejected — conflicts on every upstream merge.
- **Risks.** Hook ordering: Chud must be last to see the final request; enforced by position in
  `post` (external plugins registered later can still add tools). Upstream may rename the hook
  payload; the upstream HEAD inspected (`aecfaca4`) keeps it.
- **Evidence.** Classic byte-parity with the pre-runtime binary on four tasks; 492 upstream runner,
  compaction, retry, step, tool and permission tests pass unchanged.

### ADR-002: Profiles are Session metadata

- **Context.** The CLI talks to a background service whose environment it cannot change.
- **Decision.** The profile lives in `session.metadata["chud.profile"]` (durable, inherited by
  subagent children and forks), falling back to the server's `CHUD_PROFILE`, then `classic`.
  Invalid values fall back to `classic` and are journaled and logged.
- **Alternatives.** Config file key (config schema is strict upstream; deferred), agent mode
  (agents carry permissions and prompts, conflating concerns), env only (unreachable for the service).
- **Risks.** A user can set the metadata key via the API on purpose; that is configuration, not
  privilege — profiles only narrow requests.

### ADR-003: Strategies are pure, narrowing and all-or-nothing

- **Decision.** A strategy receives a draft and returns a new draft; the plugin writes back only if
  every strategy succeeds, otherwise the request is sent exactly as Classic would send it and the
  error is journaled. Strategies run before any tool call exists in the step, so they cannot touch
  an approved call. They see only tools that survived the permission policy, and
  `Snapshot.execute` independently rejects calls to tools a request did not offer.
- **Evidence.** `packages/core/test/plugin/chud-runtime.test.ts` (deferred tool rejected by the real
  executor; permission-denied tool stays unavailable even after activation); compiled runtime
  harness passes Plan edit denial under `lean` and `experimental`.

### ADR-004: Deferred tools are activated by a transcript-derived, session-persisted tool call

- **Decision.** Lean lists deferred tools in a trailing system part and offers `chud_tools`. A
  successful `chud_tools` call in the model-visible transcript enables the named tools from the next
  request. A successful call also records the activation in session metadata (`chud.tools`, bound
  to the session ID), so the request is reproducible from the transcript plus session metadata.
- **Alternatives.** BM25 `tool_search` (Pi's durable package) — better for hundreds of MCP tools,
  more prompt surface for a dozen; recorded as a follow-up. In-place tool changes
  (`Message.tools` in `@opencode/ai`) — would keep the cached prefix on providers that support it;
  deferred until provider coverage is verified.
- **Risks.** Activation costs one extra request (measured: `deferred` task, 2 vs 1). Activations persist
  across compaction through session metadata and are revalidated against current permissions on
  every request. Activation changes the tool list and
  therefore the provider cache prefix once.

### ADR-005: Observe through a local journal, not remote telemetry or event persistence

- **Decision.** The plugin journals (a) per-request composition estimates and (b) content-free
  copies of lifecycle events, to `$XDG_STATE_HOME/chud-code/runtime/<session>.jsonl` (`0600`,
  directory `0700`). `CHUD_RUNTIME_JOURNAL=0` disables it; `CHUD_RUNTIME_DIR` moves it. Nothing is
  sent anywhere. Token figures from the journal are labelled estimates (chars/4); provider usage
  comes from `session.step.ended` and is labelled provider-reported.
- **Alternatives.** Turning on `events.persist` (retains full payloads including content — larger
  privacy surface and DB growth); OTLP (already available upstream when explicitly configured).

### ADR-006: Experimental elision is a ratcheted projection

- **Decision.** Experimental replaces the oldest large tool outputs in the model-facing request with
  a marker once kept output passes 96k chars, cutting back to 48k. The cut moves only when the
  trigger is crossed again, so the elided prefix — and provider prompt caching — stays stable between
  cuts (same technique as upstream `boundImages`). Session history is not modified.
- **Status.** Opt-in only; no evidence yet about effect on real-model task completion.

## 4. Designed, not implemented: model routing and heterogeneous orchestration

Inputs: OpenCode's `experimental.model.resolve` hook and `subagent` tool `model` parameter
(upstream #49194), DeepSeek Harness `SubagentProvider` seam (`docs/subsystems/subagent.md` at
`841f76d3`), closed upstream proposal #23690.

Proposed contract (not in code):

```ts
interface RoutingPolicy {
  readonly id: string
  /** Allowlisted provider IDs per data class. Repository context never leaves this list. */
  readonly allow: Record<"local-only" | "repository" | "public", ReadonlyArray<string>>
  /** Choose a model for a request kind; must return a model whose provider is allowlisted. */
  readonly select: (input: { kind: SessionRequestKind; agent: string; profile: ProfileID }) => Model.Ref | undefined
}
```

Rules any implementation must keep: explicit per-session opt-in; provider allowlist checked at the
`model.resolve` hook and again before dispatch; no automatic cross-provider fallback (a failed local
request fails, it does not silently go to a cloud provider); the routing decision is journaled. A
first use case is "local explore subagent, frontier build agent", which already works manually with
`subagent` + `model`. Nothing here depends on the user's own hosts; local endpoints are ordinary
OpenAI-compatible providers (llama.cpp, LiteLLM) in `chud.json`.

## 5. Designed, not implemented: durable execution extensions

OpenCode already provides crash-safe execution (write-ahead claim, stale tool settlement,
`Tool.durablePhases`, Code Mode suspend/resume in open upstream #68168/#68172). Chud should not
replace the session database. Migration plan if deeper replay is needed:

1. Use the lifecycle journal as the read-only replay source for diagnostics (done for metrics).
2. Add `chud runtime replay <session>` that renders the journal timeline — read-only, never
   re-executes tools or shell commands.
3. Mark tool calls whose `executed` flag is true but that have no terminal event as _uncertain_
   in the report; never retry them automatically (the runner already settles them as failed).
4. Only then consider enabling `events.persist` per session for full reconstruction, behind an
   explicit flag, with retention limits.
