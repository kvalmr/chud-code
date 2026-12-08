# Agent lifecycle

Chud does not add a second hook bus. Mutating interception uses OpenCode's typed `PluginHooks`;
observation uses durable Session events, which Chud journals in a content-free form
(`ChudRuntime.lifecycle`, `packages/schema/src/chud-runtime.ts`).

## Interception points

| Requested point             | Mechanism                                                                                | Kind                   | Source                                           |
| --------------------------- | ---------------------------------------------------------------------------------------- | ---------------------- | ------------------------------------------------ |
| Before context construction | `session.prompt` hook (input admission); `SessionContext.select`                         | mutating               | `packages/plugin/src/effect/session.ts`          |
| Before model request        | `session.context` hook (system, messages, tools, options) — **Chud strategies run here** | mutating               | `packages/core/src/session/model-request.ts:463` |
| Model routing               | `session.experimental.model.resolve`, `session.model.request`, `http.request`            | mutating               | same                                             |
| After model response        | `http.response` hook; `session.step.ended` / `step.failed` events                        | mutating / read-only   | same; `session-event.ts`                         |
| Before tool selection       | `session.context` hook (`tools`) — **Lean selection**                                    | mutating               | —                                                |
| Before tool execution       | `tool.execute.before` (may rename within the offered set, rewrite input, or reject)      | mutating, pre-approval | `packages/core/src/tool.ts:208`                  |
| After tool execution        | `tool.execute.after` (may rewrite the result)                                            | mutating               | `tool.ts`                                        |
| Before next iteration       | `session.retry` hook (retry decision); inbox steering                                    | mutating               | `runner/retry.ts`                                |
| Before / after compaction   | `session.compaction` hook; `session.compaction.started/ended/failed`                     | mutating / read-only   | `session/compaction.ts`                          |
| On cancellation             | `session.execution.interrupted` (`user`, `shutdown`, …)                                  | read-only              | `session/execution.ts`                           |
| On failure                  | `session.execution.failed`, `session.step.failed`                                        | read-only              | same                                             |
| On task completion          | `session.experimental.idle` hook (may admit more input); `session.execution.succeeded`   | mutating / read-only   | `runner/llm.ts:196`                              |

## Ordering

Hooks of one name run sequentially in registration order: built-in `pre` plugins, external
plugins, built-in `post` plugins, with `chud.runtime` last. Within a step the durable order is
(verified by `ChudRuntime.report().phases` in `packages/core/test/chud-runtime.test.ts` and in every
benchmark run):

```
turn.started → step.dispatched → step.first-token → tool.selected → tool.called
→ tool.succeeded | tool.failed → step.ended | step.failed → [retry.scheduled] → step.dispatched …
→ [compaction.started → compaction.ended | compaction.failed] → turn.succeeded | turn.failed | turn.interrupted
```

## Semantics

- **Mutation.** Only hooks mutate, and only before the thing they describe happens. Chud's context
  strategies are pure functions; the plugin writes their result back only when all succeed.
- **Permission safety.** `tool.execute.before` runs before the tool body calls `Permission.assert`,
  so any rewrite is what gets approved. No hook runs between approval and execution. A renamed call
  must still name a tool the request offered (`tool.ts:698-700`). Chud registers no tool hooks.
- **Cancellation.** Hooks run inside the step fiber; interruption propagates through them like any
  Effect. Chud's journal append is a best-effort side effect after the request is shaped; an
  interrupted append loses at most one record.
- **Errors.** Upstream hooks have no failure channel except `tool.execute.before` (a `Tool.Error`
  rejects the call). Chud converts any strategy exception into a Classic request plus a journaled
  `error`. Journal I/O failures are logged at debug level and ignored.
- **Timeouts.** Upstream hooks have none; a slow hook delays the step. Chud strategies are
  synchronous and linear in request size. Adding per-hook timeouts upstream is **deferred**: it
  would change behavior for every plugin.
- **Retries and resumes.** Lifecycle records carry the durable event ID; reports de-duplicate by
  ID, so a re-delivered or replayed event is counted once. Chud never re-executes tools from the
  journal. Stale tool calls after a crash are settled by the inherited runner as failed
  (`settleStaleToolCalls`, `runner/llm.ts:448`).
- **Extension isolation.** In-process plugins are not sandboxed; they can block or mutate within
  their hook. This is unchanged from upstream and is why Chud does not auto-load untrusted plugins.

## Agent driver

The driver is `SessionRunner.Service` (`packages/core/src/session/runner/index.ts`), already an
Effect service with a layer. Chud does not wrap it. The alternative behaviors Chud ships are context
and tool-selection strategies selected per profile; an alternative driver remains **deferred** until
a policy needs control the hooks cannot express (for example, a planner/executor split).
