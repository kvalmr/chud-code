export * as ChudRuntimePlugin from "./chud-runtime.js"

import { ToolFailure } from "@opencode/ai/effect"
import { define } from "@opencode/plugin/effect/plugin"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import { ChudRuntime } from "@opencode/schema/chud-runtime"
import { Patch } from "@opencode/util/patch"
import { Effect, Option, Result, Schema, Stream } from "effect"
import { Bus } from "../bus.js"
import { ChudJournal } from "../chud/journal.js"
import { ChudStrategy } from "../chud/strategy.js"
import { FileAccess } from "../file-access.js"
import { Permission } from "../permission.js"
import { Session } from "../session.js"
import { SessionEvent } from "../session/event.js"
import type { SessionMessage } from "../session/message.js"
import type { PluginInternal } from "./internal.js"

export const RecallInput = Schema.Struct({
  id: Schema.String.annotate({
    description: "Tool call ID from an elided tool-result marker in this session.",
  }),
  offset: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
      description: "Zero-based character offset into the original output (default: 0).",
    }),
  ),
  maxChars: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 256, maximum: ChudRuntime.RECALL_LIMITS.maxChars })).annotate({
      description: `Maximum characters to return (default: ${ChudRuntime.RECALL_LIMITS.defaultChars}, max: ${ChudRuntime.RECALL_LIMITS.maxChars}).`,
    }),
  ),
  query: Schema.optionalKey(
    Schema.String.annotate({
      description: "Optional case-insensitive substring to return matching lines with surrounding context.",
    }),
  ),
})

export const ActivationInput = Schema.Struct({
  enable: Schema.optionalKey(
    Schema.Array(Schema.String).annotate({
      description: "Exact names of deferred tools to offer from the next request, as listed in the system prompt.",
    }),
  ),
  recall: Schema.optionalKey(RecallInput),
})

const FILE_PATH_TOOLS = new Set(["read", "edit", "write", "multiedit", "patch", "glob", "grep", "list"])
const FILE_MUTATION_TOOLS = new Set(["edit", "write", "multiedit", "patch"])

const recallPermissionAction = (toolName: string) =>
  FILE_MUTATION_TOOLS.has(toolName) ? "read" : toolName

const extractPatchPaths = (patchText: string): string[] => {
  const found = new Set<string>()
  const parsed = Patch.parse(patchText)
  if (Result.isSuccess(parsed)) {
    for (const hunk of parsed.success) {
      if (hunk.path.trim()) found.add(hunk.path.trim())
      if (hunk.type === "update" && hunk.movePath?.trim()) found.add(hunk.movePath.trim())
    }
  }
  for (const match of patchText.matchAll(/^\*\*\*\s+(?:Add|Delete|Update)\s+File:\s*(.+?)\s*$/gm)) {
    if (match[1]?.trim()) found.add(match[1].trim())
  }
  for (const match of patchText.matchAll(/^\*\*\*\s+Move\s+to:\s*(.+?)\s*$/gm)) {
    if (match[1]?.trim()) found.add(match[1].trim())
  }
  return [...found]
}

const extractFileCandidates = (toolName: string, rawInput: unknown): string[] => {
  if (typeof rawInput !== "object" || rawInput === null) return []
  const input = rawInput as Record<string, unknown>
  const candidates: string[] = []
  for (const key of ["filePath", "path", "directory"]) {
    const value = input[key]
    if (typeof value === "string" && value.trim().length > 0) candidates.push(value.trim())
  }
  if (toolName === "multiedit" && Array.isArray(input.edits)) {
    for (const entry of input.edits) {
      if (typeof entry === "object" && entry !== null) {
        const rec = entry as Record<string, unknown>
        for (const key of ["filePath", "path"]) {
          const val = rec[key]
          if (typeof val === "string" && val.trim().length > 0) candidates.push(val.trim())
        }
      }
    }
  }
  if (toolName === "patch" && typeof input.patchText === "string") {
    candidates.push(...extractPatchPaths(input.patchText))
  }
  return [...new Set(candidates)]
}

const extractCodeModeLiterals = (code: string): { reads: string[]; edits: string[]; fetches: string[] } => {
  const reads: string[] = []
  const edits: string[] = []
  const fetches: string[] = []
  for (const m of code.matchAll(/\bBun\.file\(\s*(['"`])([^'"`$]+)\1/g)) {
    if (m[2]?.trim()) reads.push(m[2].trim())
  }
  for (const m of code.matchAll(/\bBun\.write\(\s*(['"`])([^'"`$]+)\1/g)) {
    if (m[2]?.trim()) edits.push(m[2].trim())
  }
  for (const m of code.matchAll(/\bfetch\(\s*(['"`])([^'"`$]+)\1/g)) {
    if (m[2]?.trim()) fetches.push(m[2].trim())
  }
  return { reads, edits, fetches }
}

const recallResources = (toolName: string, rawInput: unknown): string[] => {
  if (typeof rawInput !== "object" || rawInput === null) return ["*"]
  const input = rawInput as Record<string, unknown>
  const candidates: string[] = []
  for (const key of ["filePath", "path", "url", "command", "pattern", "directory"]) {
    const value = input[key]
    if (typeof value === "string" && value.trim().length > 0) candidates.push(value.trim())
  }
  if (toolName === "subagent" && typeof input.agent === "string" && input.agent.trim().length > 0) {
    candidates.push(input.agent.trim())
  }
  return candidates.length > 0 ? candidates : ["*"]
}

const extractToolText = (tool: SessionMessage.AssistantTool): string => {
  if (tool.state.status !== "completed") return ""
  return tool.state.content
    .map((item) => (item.type === "text" ? item.text : `[media: ${item.mime}${item.name ? ` (${item.name})` : ""}]`))
    .join("\n")
}

const formatRecallExcerpt = (
  tool: SessionMessage.AssistantTool,
  fullText: string,
  options: { readonly offset?: number; readonly maxChars?: number; readonly query?: string },
): string => {
  const limit = Math.min(options.maxChars ?? ChudRuntime.RECALL_LIMITS.defaultChars, ChudRuntime.RECALL_LIMITS.maxChars)
  const needle = options.query?.trim().toLowerCase()
  if (needle) {
    const lines = fullText.split("\n")
    const matchedIndices = new Set<number>()
    for (let i = 0; i < lines.length; i++) {
      if (lines[i]!.toLowerCase().includes(needle)) {
        for (let ctxIdx = Math.max(0, i - 2); ctxIdx <= Math.min(lines.length - 1, i + 2); ctxIdx++) {
          matchedIndices.add(ctxIdx)
        }
      }
    }
    if (matchedIndices.size === 0) {
      return `[Recall ${tool.name} (${tool.id}): no lines matched "${options.query?.trim()}" across ${fullText.length} characters (${lines.length} lines).]`
    }
    const sorted = [...matchedIndices].sort((a, b) => a - b)
    const rendered: string[] = []
    let prev = -2
    let used = 0
    for (const idx of sorted) {
      if (prev >= 0 && idx > prev + 1) rendered.push("...")
      const line = `L${idx + 1}: ${lines[idx]}`
      if (used + line.length + 1 > limit) {
        rendered.push(`[Recall truncated at ${limit}-character cap.]`)
        break
      }
      rendered.push(line)
      used += line.length + 1
      prev = idx
    }
    return [`[Recall ${tool.name} (${tool.id}): matched "${options.query?.trim()}" in ${fullText.length} characters]`, ...rendered].join(
      "\n",
    )
  }

  const start = Math.min(Math.max(0, options.offset ?? 0), fullText.length)
  const slice = fullText.slice(start, start + limit)
  const end = start + slice.length
  const more = end < fullText.length ? `; ${fullText.length - end} characters remain (pass offset=${end})` : ""
  return `[Recall ${tool.name} (${tool.id}): chars ${start}..${end} of ${fullText.length}${more}]\n${slice}`
}

let requestSeq = 0

/**
 * Chud Runtime: applies the Session's runtime profile to each primary model request and records its composition.
 *
 * The profile comes from Session metadata (`chud.profile`), else the server's `CHUD_PROFILE`, else `classic`.
 * Classic leaves the request exactly as the inherited hooks built it. Strategies run on a copy and the hook
 * writes their result back only when all of them succeed, so a failing strategy sends the Classic request and
 * records an explicit, sanitized fallback entry.
 *
 * Registered after every other built-in plugin so it sees the request the inherited hooks produced.
 */
export const Plugin = define({
  id: "chud.runtime",
  effect: Effect.fn("ChudRuntimePlugin")(function* (ctx) {
    const sessions = yield* Session.Service
    const permission = yield* Permission.Service
    const fileAccess = Option.getOrUndefined(yield* Effect.serviceOption(FileAccess.Service))
    const bus = yield* Bus.Service

    // The default server keeps projections, not durable event payloads, so copy the content-free lifecycle
    // fields reports need as this Location's events are published. Delivery is per Location: no duplicates.
    yield* bus
      .subscribe([
        SessionEvent.Execution.Started,
        SessionEvent.Execution.Succeeded,
        SessionEvent.Execution.Failed,
        SessionEvent.Execution.Interrupted,
        SessionEvent.Step.Started,
        SessionEvent.Step.FirstToken,
        SessionEvent.Step.Ended,
        SessionEvent.Step.Failed,
        SessionEvent.Tool.Input.Started,
        SessionEvent.Tool.Called,
        SessionEvent.Tool.Success,
        SessionEvent.Tool.Failed,
        SessionEvent.RetryScheduled,
        SessionEvent.Compaction.Started,
        SessionEvent.Compaction.Ended,
        SessionEvent.Compaction.Failed,
      ])
      .pipe(
        Stream.runForEach((event) => {
          const record = ChudRuntime.lifecycleRecord(event)
          return record ? ChudJournal.append(record) : Effect.void
        }),
        Effect.forkScoped({ startImmediately: true }),
      )

    yield* ctx.tool
      .transform((editor) => {
        editor.add({
          name: ChudRuntime.ACTIVATION_TOOL,
          description: ChudStrategy.LEAN_ACTIVATION_DESCRIPTION,
          input: ActivationInput,
          output: Schema.String,
          // A direct tool with no external side effects: it persists session-scoped tool visibility or reads
          // bounded excerpts of already-completed tool outputs in the same session, subject to current permissions.
          options: { codemode: false },
          execute: (input, context) =>
            Effect.gen(function* () {
              const parts: string[] = []

              if (input.enable !== undefined) {
                const known = new Set((yield* ctx.tool.list()).map((tool) => tool.id))
                known.delete(ChudRuntime.ACTIVATION_TOOL)
                const valid = [...new Set(input.enable.filter((name) => known.has(name)))]
                const unknown = [...new Set(input.enable.filter((name) => !known.has(name)))]
                if (valid.length > 0) {
                  const current = yield* sessions.get(context.sessionID).pipe(Effect.option)
                  if (current._tag === "Some") {
                    const existing = ChudRuntime.persistedTools(context.sessionID, current.value.metadata)
                    const merged = [...new Set([...existing, ...valid])].filter(
                      (name) => !ChudStrategy.LEAN_CORE.has(name),
                    )
                    if (merged.length > 0) {
                      yield* sessions
                        .setMetadata({
                          sessionID: context.sessionID,
                          metadata: {
                            ...current.value.metadata,
                            [ChudRuntime.ACTIVATED_TOOLS_KEY]: {
                              sessionID: context.sessionID,
                              tools: merged.sort(),
                            } satisfies ChudRuntime.PersistedActivations,
                          },
                        })
                        .pipe(Effect.ignore)
                    }
                  }
                }
                parts.push(
                  valid.length > 0
                    ? `Offered from the next request, where this session's permissions allow: ${valid.join(", ")}.`
                    : "No known tools were named.",
                )
                if (unknown.length > 0) parts.push(`Unknown tool names: ${unknown.join(", ")}.`)
              }

              if (input.recall !== undefined) {
                const targetID = input.recall.id.trim()
                const history = yield* sessions
                  .messages({ sessionID: context.sessionID, order: "asc" })
                  .pipe(
                    Effect.mapError(
                      () =>
                        new ToolFailure({
                          message: `Session history is unavailable for ${context.sessionID}.`,
                        }),
                    ),
                  )
                const found = history
                  .flatMap((msg) => (msg.type === "assistant" ? msg.content : []))
                  .find(
                    (part): part is SessionMessage.AssistantTool =>
                      part.type === "tool" && part.id === targetID && part.state.status === "completed",
                  )
                if (!found) {
                  parts.push(`No completed tool output with id "${targetID}" was found in this session.`)
                } else {
                  const verifyRecallCall = (
                    toolName: string,
                    rawInput: unknown,
                    rawMetadata?: Record<string, unknown>,
                    depth = 0,
                  ): Effect.Effect<void, unknown> =>
                    Effect.gen(function* () {
                      if (depth > 3) return
                      if (toolName === "execute") {
                        yield* permission.assertNotDenied({
                          action: "execute",
                          resources: ["*"],
                          ...Permission.invocation(context),
                        })
                        if (rawMetadata && Array.isArray(rawMetadata.toolCalls)) {
                          for (const tc of rawMetadata.toolCalls) {
                            if (typeof tc === "object" && tc !== null && typeof (tc as Record<string, unknown>).tool === "string") {
                              const rec = tc as Record<string, unknown>
                              yield* verifyRecallCall(String(rec.tool), rec.input, undefined, depth + 1)
                            }
                          }
                        }
                        if (typeof rawInput === "object" && rawInput !== null && typeof (rawInput as Record<string, unknown>).code === "string") {
                          const literals = extractCodeModeLiterals(String((rawInput as Record<string, unknown>).code))
                          for (const p of literals.reads) yield* verifyRecallCall("read", { filePath: p }, undefined, depth + 1)
                          for (const p of literals.edits) yield* verifyRecallCall("edit", { filePath: p }, undefined, depth + 1)
                          for (const u of literals.fetches) yield* verifyRecallCall("webfetch", { url: u }, undefined, depth + 1)
                        }
                        return
                      }

                      if (FILE_PATH_TOOLS.has(toolName)) {
                        const candidates = extractFileCandidates(toolName, rawInput)
                        if (toolName === "patch" && candidates.length === 0) {
                          return yield* Effect.fail(new Error("Cannot verify target paths for historical patch recall."))
                        }
                        if (candidates.length > 0) {
                          const resourceSet = new Set<string>()
                          const externalSet = new Set<string>()
                          for (const rawPath of candidates) {
                            resourceSet.add(rawPath)
                            if (fileAccess) {
                              const resolved = yield* fileAccess.resolve({ path: rawPath }).pipe(Effect.option)
                              if (Option.isSome(resolved)) {
                                resourceSet.add(resolved.value.resource)
                                resourceSet.add(resolved.value.absolute)
                                if (resolved.value.externalDirectory) {
                                  externalSet.add(resolved.value.externalDirectory.resource)
                                }
                              }
                            }
                          }
                          if (externalSet.size > 0) {
                            yield* permission.assertNotDenied({
                              action: "external_directory",
                              resources: [...externalSet],
                              ...Permission.invocation(context),
                            })
                          }
                          const resources = [...resourceSet]
                          const actions = FILE_MUTATION_TOOLS.has(toolName)
                            ? ["read", "edit"]
                            : toolName === "read"
                              ? ["read"]
                              : [toolName, "read"]
                          for (const act of actions) {
                            yield* permission.assertNotDenied({
                              action: act,
                              resources,
                              ...Permission.invocation(context),
                            })
                          }
                          return
                        }
                      }

                      const action = recallPermissionAction(toolName)
                      const resources = recallResources(toolName, rawInput)
                      yield* permission.assertNotDenied({
                        action,
                        resources,
                        ...Permission.invocation(context),
                      })
                    })

                  yield* verifyRecallCall(
                    found.name,
                    found.state.input,
                    found.state.status === "completed" ? found.state.metadata : undefined,
                  ).pipe(
                    Effect.mapError(
                      () =>
                        new ToolFailure({
                          message: `Permission denied: current session or agent policy forbids recalling ${found.name} (${targetID}).`,
                        }),
                    ),
                  )
                  parts.push(formatRecallExcerpt(found, extractToolText(found), input.recall))
                }
              }

              if (parts.length === 0) {
                return {
                  output: `Pass {"enable": ["<tool>"]} to enable deferred tools, or {"recall": {"id": "<call_id>"}} to inspect an elided tool output.`,
                }
              }
              return { output: parts.join("\n") }
            }),
        })
      })
      .pipe(Effect.orDie)

    const hook = (event: SessionHooks["context"]) =>
      Effect.gen(function* () {
        const requestID = `req_${Date.now().toString(36)}_${(++requestSeq).toString(36)}`
        const session = yield* sessions.get(event.sessionID).pipe(Effect.option)
        const sessionMetadata = session._tag === "Some" ? session.value.metadata : undefined
        const resolution = ChudRuntime.resolve({
          metadata: sessionMetadata,
          env: process.env[ChudRuntime.ENV],
        })
        const persistedActivations = ChudRuntime.persistedTools(event.sessionID, sessionMetadata)
        // The activation tool is Chud's own; Classic requests stay exactly as inherited.
        const { [ChudRuntime.ACTIVATION_TOOL]: fullActivation, ...inherited } = event.tools
        const draft: ChudStrategy.Draft = { system: event.system, messages: event.messages, tools: inherited }
        const baseline = ChudStrategy.measure(draft)
        const withActivation: ChudStrategy.Draft = {
          ...draft,
          tools: event.tools,
          ...(persistedActivations.length > 0 ? { persistedActivations } : {}),
        }
        const decisions = ChudStrategy.emptyDecisions(inherited)
        const result = yield* Effect.try({
          try: () =>
            ChudStrategy.runPipeline(
              resolution.id,
              resolution.id === "classic" ? draft : withActivation,
              decisions,
              fullActivation,
            ),
          catch: (cause) => cause,
        }).pipe(Effect.result)
        const failed = result._tag === "Failure"
        const effectiveProfile: ChudRuntime.ProfileID = failed ? "classic" : resolution.id
        const sanitizedError = failed ? ChudRuntime.sanitizeReason(result.failure) : undefined
        const fallback: ChudRuntime.FallbackInfo | undefined =
          failed && resolution.id !== "classic"
            ? {
                requestID,
                requestedProfile: resolution.id,
                effectiveProfile: "classic",
                reason: sanitizedError!,
              }
            : undefined
        const sent = failed ? draft : result.success
        // Classic, or a failed strategy: only Chud's own tool is removed; everything else is the inherited object.
        if (failed || resolution.id === "classic") delete event.tools[ChudRuntime.ACTIVATION_TOOL]
        else {
          event.system = [...sent.system]
          event.messages = [...sent.messages]
          event.tools = { ...sent.tools }
        }
        const composition = ChudStrategy.measure(sent)
        yield* Effect.annotateCurrentSpan({
          "chud.request.id": requestID,
          "chud.profile": effectiveProfile,
          "chud.profile.requested": resolution.id,
          "chud.profile.source": resolution.source,
          "chud.request.estimated_tokens": composition.tokens.total,
          "chud.request.tools.offered": composition.toolCount,
          "chud.request.tools.deferred": failed ? 0 : decisions.deferred.length,
          ...(sanitizedError ? { "chud.fallback.reason": sanitizedError } : {}),
        })
        if (resolution.invalid)
          yield* Effect.logWarning("ignored invalid Chud runtime profile; using classic", resolution.invalid)
        if (failed)
          yield* Effect.logWarning("Chud runtime strategy failed; falling back to classic", {
            requestID,
            requestedProfile: resolution.id,
            effectiveProfile: "classic",
            reason: sanitizedError,
          })
        const record: ChudRuntime.RequestRecord = {
          v: 1,
          type: "request",
          requestID,
          at: Date.now(),
          sessionID: event.sessionID,
          agent: event.agent,
          model: { providerID: event.model.providerID, id: event.model.id },
          profile: effectiveProfile,
          requestedProfile: resolution.id,
          profileSource: resolution.source,
          ...(resolution.invalid ? { invalidProfile: resolution.invalid } : {}),
          estimateMethod: "chars/4",
          baseline,
          sent: composition,
          tools: failed
            ? { offered: Object.keys(inherited), deferred: [], activated: [], unknownActivations: [] }
            : {
                offered: Object.keys(sent.tools),
                deferred: decisions.deferred,
                activated: decisions.activated,
                ...(decisions.restored.length > 0 ? { restored: decisions.restored } : {}),
                ...(decisions.rejectedActivations.length > 0
                  ? { rejectedActivations: decisions.rejectedActivations }
                  : {}),
                unknownActivations: decisions.unknownActivations,
              },
          instructions: { dropped: failed ? [] : decisions.droppedInstructions, kept: decisions.instructionsKept },
          elided: failed ? { results: 0, chars: 0 } : decisions.elided,
          ...(fallback ? { fallback } : {}),
          ...(sanitizedError ? { error: sanitizedError } : {}),
        }
        yield* ChudJournal.append(record)
      })
    yield* ctx.session.hook("context", hook)
  }),
} satisfies PluginInternal.InternalPlugin)
