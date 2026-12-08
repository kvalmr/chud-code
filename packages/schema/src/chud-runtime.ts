export * as ChudRuntime from "./chud-runtime.js"

/**
 * Chud Runtime contracts shared by Core (which applies a profile to model requests), Server (which serves
 * authenticated session reports), CLI, and TUI. Everything here is pure: no I/O, no clock, no process state.
 */

/** Runtime profiles. `classic` is the default and preserves inherited OpenCode request construction. */
export const profiles = {
  classic: {
    summary: "Default. Inherited OpenCode request construction; Chud only measures it.",
    experimental: false,
  },
  lean: {
    summary:
      "Small core tool set. Optional tools and their prompt catalogs are deferred until the model enables them with chud_tools.",
    experimental: false,
  },
  experimental: {
    summary:
      "Opt-in research profile: Lean, plus ratcheted elision of large stale tool outputs with bounded historical recall.",
    experimental: true,
  },
} as const

export type ProfileID = keyof typeof profiles
export const profileIDs = Object.keys(profiles) as ReadonlyArray<ProfileID>
export const defaultProfile: ProfileID = "classic"

/** Session metadata key holding a Session's profile. Children and forks inherit Session metadata. */
export const METADATA_KEY = "chud.profile"
/**
 * Session metadata key holding session-scoped activated deferred tools (`{ sessionID, tools }`).
 * Keyed to `sessionID` so activations survive compaction and continuation in the same session without
 * polluting child subagent sessions that inherit parent metadata.
 */
export const ACTIVATED_TOOLS_KEY = "chud.tools"
/** Server process default when a Session names no profile. */
export const ENV = "CHUD_PROFILE"
/** Name of the tool that enables deferred tools (and recalls elided outputs under experimental). */
export const ACTIVATION_TOOL = "chud_tools"
/** Authenticated HTTP endpoint prefix for reading a Session's Chud Runtime report. */
export const REPORT_PATH_PREFIX = "/api/chud/runtime/report"
/** Bounded recall limits for retrieving elided tool outputs in experimental mode. */
export const RECALL_LIMITS = { defaultChars: 6_000, maxChars: 12_000 } as const

export const isProfileID = (value: unknown): value is ProfileID =>
  typeof value === "string" && Object.hasOwn(profiles, value)

export interface PersistedActivations {
  readonly sessionID: string
  readonly tools: ReadonlyArray<string>
}

/**
 * Reads persisted deferred-tool activations belonging strictly to `sessionID`.
 * Revalidation against current permissions, agent policy, and tool availability still runs on every request.
 */
export function persistedTools(
  sessionID: string,
  metadata?: Readonly<Record<string, unknown>> | undefined,
): ReadonlyArray<string> {
  const raw = metadata?.[ACTIVATED_TOOLS_KEY]
  if (typeof raw !== "object" || raw === null) return []
  const entry = raw as Record<string, unknown>
  if (entry.sessionID !== sessionID || !Array.isArray(entry.tools)) return []
  return [
    ...new Set(entry.tools.filter((name): name is string => typeof name === "string" && name.length > 0)),
  ].sort()
}

/**
 * Sanitizes an unexpected strategy failure into a bounded, single-line diagnostic suitable for local
 * journals and reports without leaking filesystem paths, URLs, query parameters, credentials, or stack traces.
 */
export function sanitizeReason(cause: unknown): string {
  const unwrapped =
    typeof cause === "object" && cause !== null && "cause" in cause && (cause as { cause?: unknown }).cause !== undefined
      ? (cause as { cause: unknown }).cause
      : cause
  const raw =
    unwrapped instanceof Error
      ? `${unwrapped.name || "Error"}: ${(unwrapped.message || "strategy failure").split("\n")[0]}`
      : String(unwrapped ?? "unknown strategy error").split("\n")[0] ?? "unknown strategy error"
  const redacted = raw
    .replace(/https?:\/\/\S+/gi, "<url>")
    .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "<redacted>")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*)?/g, "<redacted>")
    .replace(
      /\b(?:sk-[A-Za-z0-9_-]{8,}|rk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|xox[baprs]-[A-Za-z0-9-]{8,}|AIza[0-9A-Za-z-_]{12,}|hf_[A-Za-z0-9]{12,}|dk1:[0-9a-fA-F]{16,})\b/g,
      "<redacted>",
    )
    .replace(
      /(\\?["']?(?:access_token|refresh_token|id_token|client_secret|api_key|apiKey|secret|password|code_verifier)\\?["']?\s*(?::|=)\s*\\?["'])([^"'\\\s&]{4,})/gi,
      "$1<redacted>",
    )
    .replace(
      /\b((?:access_token|refresh_token|id_token|client_secret|api_key|apiKey|password|code_verifier)=)([^&\s"']+)/gi,
      "$1<redacted>",
    )
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "<email>")
    .replace(/(?<!sha256:)\b[0-9a-fA-F]{64,}\b/g, "<redacted>")
    .replace(/(?<![A-Za-z0-9/])[A-Za-z0-9+_-]{72,}={0,2}(?![A-Za-z0-9/])/g, "<redacted>")
    .replace(/(?:\/[A-Za-z0-9._-]+){2,}/g, "<path>")
    .replace(/[A-Za-z]:\\(?:[^\s\\]+\\)+[^\s\\]*/g, "<path>")
    .replace(/\s+/g, " ")
    .trim()
  return redacted.length > 160 ? `${redacted.slice(0, 157)}...` : redacted || "strategy failure"
}

export interface Resolution {
  readonly id: ProfileID
  readonly source: "session" | "env" | "default"
  /** A configured value that is not a profile. Resolution then falls back to `classic`, never to a guess. */
  readonly invalid?: { readonly source: "session" | "env"; readonly value: string }
}

/** Session metadata wins over the server environment; an invalid value at either level falls back to `classic`. */
export function resolve(input: {
  readonly metadata?: Readonly<Record<string, unknown>> | undefined
  readonly env?: string | undefined
}): Resolution {
  const session = input.metadata?.[METADATA_KEY]
  if (session !== undefined) {
    if (isProfileID(session)) return { id: session, source: "session" }
    return { id: defaultProfile, source: "default", invalid: { source: "session", value: String(session) } }
  }
  const env = input.env?.trim()
  if (env) {
    if (isProfileID(env)) return { id: env, source: "env" }
    return { id: defaultProfile, source: "default", invalid: { source: "env", value: env } }
  }
  return { id: defaultProfile, source: "default" }
}

export interface FallbackInfo {
  readonly requestID: string
  readonly requestedProfile: ProfileID
  readonly effectiveProfile: "classic"
  readonly reason: string
}

/**
 * One request-composition record, written by Core to the local runtime journal for each primary model request.
 * It holds counts and tool names only: never prompt text, file content, tool input or output, or credentials.
 * Token figures are local estimates (characters / 4), not provider counts.
 */
export interface RequestRecord {
  readonly v: 1
  readonly type: "request"
  readonly requestID?: string
  readonly at: number
  readonly sessionID: string
  readonly agent: string
  readonly model: { readonly providerID: string; readonly id: string }
  /** Effective profile sent for this request (`classic` when a strategy failed and fell back). */
  readonly profile: ProfileID
  /** Profile requested by resolution before strategy execution. */
  readonly requestedProfile?: ProfileID
  readonly profileSource: Resolution["source"]
  readonly invalidProfile?: Resolution["invalid"]
  readonly estimateMethod: "chars/4"
  /** Before Chud strategies ran (what Classic would send). */
  readonly baseline: Composition
  /** What was sent. Equal to `baseline` under Classic or fallback. */
  readonly sent: Composition
  readonly tools: {
    readonly offered: ReadonlyArray<string>
    readonly deferred: ReadonlyArray<string>
    readonly activated: ReadonlyArray<string>
    readonly restored?: ReadonlyArray<string>
    readonly rejectedActivations?: ReadonlyArray<string>
    readonly unknownActivations: ReadonlyArray<string>
  }
  readonly instructions: { readonly dropped: ReadonlyArray<string>; readonly kept: boolean }
  readonly elided: { readonly results: number; readonly chars: number }
  /** Structured fallback metadata when a non-Classic profile failed and fell back to Classic. */
  readonly fallback?: FallbackInfo
  /** Sanitized strategy failure reason when the request fell back to Classic. */
  readonly error?: string
}

/** Estimated request composition, in characters and estimated tokens. */
export interface Composition {
  readonly chars: {
    readonly system: number
    readonly tools: number
    readonly history: number
    readonly toolResults: number
  }
  readonly tokens: {
    readonly system: number
    readonly tools: number
    readonly history: number
    readonly toolResults: number
    readonly total: number
  }
  readonly toolCount: number
  readonly messageCount: number
}

export const estimateTokens = (chars: number) => Math.ceil(chars / 4)

export function composition(chars: Composition["chars"], toolCount: number, messageCount: number): Composition {
  const tokens = {
    system: estimateTokens(chars.system),
    tools: estimateTokens(chars.tools),
    history: estimateTokens(chars.history),
    toolResults: estimateTokens(chars.toolResults),
  }
  return {
    chars,
    tokens: { ...tokens, total: tokens.system + tokens.tools + tokens.history + tokens.toolResults },
    toolCount,
    messageCount,
  }
}

/**
 * Typed lifecycle phases and the durable Session event that records each one. Chud does not add a parallel
 * lifecycle bus: phases are read from the event log OpenCode already persists, so a report is a read-only
 * replay that never re-executes a tool or a shell command.
 */
export const lifecycle = {
  "turn.started": "session.execution.started",
  "step.dispatched": "session.step.started",
  "step.first-token": "session.step.first-token",
  "tool.selected": "session.tool.input.started",
  "tool.called": "session.tool.called",
  "tool.succeeded": "session.tool.success",
  "tool.failed": "session.tool.failed",
  "step.ended": "session.step.ended",
  "step.failed": "session.step.failed",
  "retry.scheduled": "session.retry.scheduled",
  "compaction.started": "session.compaction.started",
  "compaction.ended": "session.compaction.ended",
  "compaction.failed": "session.compaction.failed",
  "turn.succeeded": "session.execution.succeeded",
  "turn.failed": "session.execution.failed",
  "turn.interrupted": "session.execution.interrupted",
} as const satisfies Record<string, string>

export type Phase = keyof typeof lifecycle
const phaseByType = new Map<string, Phase>(Object.entries(lifecycle).map(([phase, type]) => [type, phase as Phase]))
export const phaseOf = (type: string): Phase | undefined => phaseByType.get(type)

/** The fields a report reads from a durable Session event, as the typed bus or the HTTP log delivers it. */
export interface LogEvent {
  readonly id?: string
  readonly type: string
  readonly created: number
  readonly data: Readonly<Record<string, unknown>>
  readonly durable?: { readonly seq: number }
}

/**
 * A lifecycle event as the runtime journal keeps it. The default server does not retain durable event payloads
 * (only their projections), so Core copies the fields a report needs as events are published. Only identifiers,
 * tool names, model references, token counts, timestamps and error types are kept; never input, output or text.
 */
export interface LifecycleRecord {
  readonly v: 1
  readonly type: "event"
  readonly id: string
  readonly seq?: number
  readonly event: string
  readonly created: number
  readonly sessionID: string
  readonly data: Readonly<Record<string, unknown>>
}

export type JournalRecord = RequestRecord | LifecycleRecord

/** Field names a lifecycle record may keep. Everything else in an event's data is dropped. */
const LIFECYCLE_FIELDS = [
  "assistantMessageID",
  "id",
  "name",
  "started",
  "model",
  "tokens",
  "reason",
  "attempt",
  "finish",
  "executed",
] as const

/** Copies the content-free fields of a lifecycle event. Returns undefined for events reports do not read. */
export function lifecycleRecord(event: {
  readonly id: string
  readonly type: string
  readonly created: number
  readonly data: unknown
  readonly durable?: { readonly seq: number }
}): LifecycleRecord | undefined {
  if (phaseOf(event.type) === undefined) return
  const data = record(event.data)
  if (typeof data.sessionID !== "string") return
  const kept: Record<string, unknown> = Object.fromEntries(
    LIFECYCLE_FIELDS.flatMap((key) => (data[key] === undefined ? [] : [[key, data[key]]])),
  )
  const model = record(data.model)
  if (data.model !== undefined) kept.model = { providerID: model.providerID, id: model.id }
  const error = record(data.error)
  if (typeof error.type === "string") kept.error = { type: error.type }
  return {
    v: 1,
    type: "event",
    id: event.id,
    ...(event.durable ? { seq: event.durable.seq } : {}),
    event: event.type,
    created: event.created,
    sessionID: data.sessionID,
    data: kept,
  }
}

export interface Distribution {
  readonly count: number
  readonly min?: number
  readonly p50?: number
  readonly max?: number
  readonly total: number
}

export interface FallbackSummary extends FallbackInfo {
  readonly at: number
}

export interface Report {
  readonly sessionID: string
  /** Profile configured on the Session metadata, when explicitly set. */
  readonly configuredProfile?: ProfileID
  /** Effective profiles actually sent across journaled requests. */
  readonly profiles: ReadonlyArray<ProfileID>
  /** Profiles requested before fallback across journaled requests. */
  readonly requestedProfiles: ReadonlyArray<ProfileID>
  readonly models: ReadonlyArray<string>
  readonly turns: {
    readonly started: number
    readonly succeeded: number
    readonly failed: number
    readonly interrupted: number
  }
  /** Model requests dispatched, including retries. */
  readonly requests: number
  /** Steps that reached a terminal event. */
  readonly iterations: { readonly ended: number; readonly failed: number }
  readonly tools: {
    readonly calls: number
    readonly failures: number
    readonly byName: Readonly<Record<string, { readonly calls: number; readonly failures: number }>>
  }
  readonly retries: number
  readonly compactions: { readonly started: number; readonly ended: number; readonly failed: number }
  /** Provider-reported usage summed over ended and failed steps; `stepsWithUsage` counts steps that reported any. */
  readonly providerTokens: {
    readonly input: number
    readonly output: number
    readonly reasoning: number
    readonly cacheRead: number
    readonly cacheWrite: number
    readonly stepsWithUsage: number
  }
  /** Milliseconds. A step without a first-token event has no TTFT; it is left out rather than counted as 0. */
  readonly timing: {
    readonly ttftMs: Distribution
    readonly generationMs: Distribution
    readonly turnMs: Distribution
  }
  /** Local/server estimates from the runtime journal; absent when the journal is unavailable. */
  readonly estimated?: {
    readonly requests: number
    readonly last: Composition
    readonly mean: Composition["tokens"]
    readonly baselineMean: Composition["tokens"]
    readonly deferredTools: ReadonlyArray<string>
    readonly activatedTools: ReadonlyArray<string>
    readonly restoredTools: ReadonlyArray<string>
    readonly rejectedActivations: ReadonlyArray<string>
    readonly elidedResults: number
    readonly strategyErrors: number
    readonly fallbacks: ReadonlyArray<FallbackSummary>
  }
  /** Lifecycle phases in log order, for ordering checks. */
  readonly phases: ReadonlyArray<Phase>
}

const distribution = (values: ReadonlyArray<number>): Distribution => {
  if (values.length === 0) return { count: 0, total: 0 }
  const sorted = [...values].sort((a, b) => a - b)
  return {
    count: sorted.length,
    min: sorted[0],
    p50: sorted[Math.floor((sorted.length - 1) / 2)],
    max: sorted[sorted.length - 1],
    total: sorted.reduce((sum, value) => sum + value, 0),
  }
}

const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0)
const record = (value: unknown): Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {}

/** Folds durable Session events, and optional journal records, into a report. Pure and replay-safe. */
export function report(
  sessionID: string,
  events: ReadonlyArray<LogEvent>,
  journal: ReadonlyArray<JournalRecord> = [],
  options?: { readonly configuredProfile?: ProfileID },
): Report {
  // Durable log events (when the server retains them) and journal copies describe the same events; keep one of each.
  const seen = new Set<string>()
  const ordered = [
    ...events,
    ...journal.flatMap((item): LogEvent[] =>
      item.type === "event" && item.sessionID === sessionID
        ? [{ id: item.id, type: item.event, created: item.created, data: item.data, durable: { seq: item.seq ?? 0 } }]
        : [],
    ),
  ]
    .filter((event) => {
      if (event.id === undefined) return true
      if (seen.has(event.id)) return false
      seen.add(event.id)
      return true
    })
    .sort((a, b) => (a.durable?.seq ?? 0) - (b.durable?.seq ?? 0))
  const names = new Map<string, string>()
  const dispatched = new Map<string, number>()
  const byName: Record<string, { calls: number; failures: number }> = {}
  const models = new Set<string>()
  const ttft: number[] = []
  const generation: number[] = []
  const turnDurations: number[] = []
  const turns = { started: 0, succeeded: 0, failed: 0, interrupted: 0 }
  const iterations = { ended: 0, failed: 0 }
  const compactions = { started: 0, ended: 0, failed: 0 }
  const tokens = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, stepsWithUsage: 0 }
  const phases: Phase[] = []
  let requests = 0
  let calls = 0
  let failures = 0
  let retries = 0
  let turnStart: number | undefined
  const tally = (name: string, failed: boolean) => {
    const entry = (byName[name] ??= { calls: 0, failures: 0 })
    if (failed) entry.failures++
    else entry.calls++
  }
  const usage = (value: unknown) => {
    const info = record(value)
    const cache = record(info.cache)
    const step = {
      input: num(info.input),
      output: num(info.output),
      reasoning: num(info.reasoning),
      cacheRead: num(cache.read),
      cacheWrite: num(cache.write),
    }
    tokens.input += step.input
    tokens.output += step.output
    tokens.reasoning += step.reasoning
    tokens.cacheRead += step.cacheRead
    tokens.cacheWrite += step.cacheWrite
    if (step.input + step.output + step.reasoning + step.cacheRead + step.cacheWrite > 0) tokens.stepsWithUsage++
  }
  for (const event of ordered) {
    const phase = phaseOf(event.type)
    if (phase) phases.push(phase)
    const data = event.data
    const message = typeof data.assistantMessageID === "string" ? data.assistantMessageID : ""
    switch (event.type) {
      case "session.execution.started":
        turns.started++
        turnStart = event.created
        break
      case "session.execution.succeeded":
      case "session.execution.failed":
      case "session.execution.interrupted":
        if (event.type === "session.execution.succeeded") turns.succeeded++
        if (event.type === "session.execution.failed") turns.failed++
        if (event.type === "session.execution.interrupted") turns.interrupted++
        if (turnStart !== undefined) turnDurations.push(Math.max(0, event.created - turnStart))
        turnStart = undefined
        break
      case "session.step.started": {
        requests++
        dispatched.set(message, num(data.started) || event.created)
        const model = record(data.model)
        if (typeof model.providerID === "string" && typeof model.id === "string")
          models.add(`${model.providerID}/${model.id}`)
        break
      }
      case "session.step.first-token": {
        const start = dispatched.get(message)
        if (start !== undefined) ttft.push(Math.max(0, event.created - start))
        break
      }
      case "session.step.ended":
      case "session.step.failed": {
        if (event.type === "session.step.ended") iterations.ended++
        else iterations.failed++
        const start = dispatched.get(message)
        if (start !== undefined) generation.push(Math.max(0, event.created - start))
        dispatched.delete(message)
        if (data.tokens !== undefined) usage(data.tokens)
        break
      }
      case "session.tool.input.started":
        if (typeof data.id === "string" && typeof data.name === "string") names.set(data.id, data.name)
        break
      case "session.tool.called":
        calls++
        tally(names.get(String(data.id)) ?? "unknown", false)
        break
      case "session.tool.failed":
        failures++
        tally(names.get(String(data.id)) ?? "unknown", true)
        break
      case "session.retry.scheduled":
        retries++
        break
      case "session.compaction.started":
        compactions.started++
        break
      case "session.compaction.ended":
        compactions.ended++
        if (data.tokens !== undefined) usage(data.tokens)
        break
      case "session.compaction.failed":
        compactions.failed++
        break
    }
  }
  const requestsInJournal = journal.filter(
    (item): item is RequestRecord => item.type === "request" && item.sessionID === sessionID,
  )
  const mean = (pick: (item: RequestRecord) => Composition["tokens"]) => {
    const sum = { system: 0, tools: 0, history: 0, toolResults: 0, total: 0 }
    for (const item of requestsInJournal) {
      const value = pick(item)
      sum.system += value.system
      sum.tools += value.tools
      sum.history += value.history
      sum.toolResults += value.toolResults
      sum.total += value.total
    }
    const n = requestsInJournal.length
    return {
      system: Math.round(sum.system / n),
      tools: Math.round(sum.tools / n),
      history: Math.round(sum.history / n),
      toolResults: Math.round(sum.toolResults / n),
      total: Math.round(sum.total / n),
    }
  }
  const fallbacks: FallbackSummary[] = requestsInJournal.flatMap((item, index) => {
    if (item.fallback) return [{ ...item.fallback, at: item.at }]
    if (item.error !== undefined) {
      return [
        {
          requestID: item.requestID ?? `req_legacy_${index + 1}`,
          at: item.at,
          requestedProfile: item.requestedProfile ?? item.profile,
          effectiveProfile: "classic" as const,
          reason: sanitizeReason(item.error),
        },
      ]
    }
    return []
  })
  // Effective profile: legacy records without `fallback` that recorded `error` actually sent Classic.
  const effectiveOf = (item: RequestRecord): ProfileID => (item.error !== undefined ? "classic" : item.profile)
  const requestedOf = (item: RequestRecord): ProfileID => item.requestedProfile ?? item.profile
  const last = requestsInJournal.at(-1)
  return {
    sessionID,
    ...(options?.configuredProfile !== undefined ? { configuredProfile: options.configuredProfile } : {}),
    profiles: [...new Set(requestsInJournal.map(effectiveOf))],
    requestedProfiles: [...new Set(requestsInJournal.map(requestedOf))],
    models: [...models],
    turns,
    requests,
    iterations,
    tools: { calls, failures, byName },
    retries,
    compactions,
    providerTokens: tokens,
    timing: {
      ttftMs: distribution(ttft),
      generationMs: distribution(generation),
      turnMs: distribution(turnDurations),
    },
    ...(last === undefined
      ? {}
      : {
          estimated: {
            requests: requestsInJournal.length,
            last: last.sent,
            mean: mean((item) => item.sent.tokens),
            baselineMean: mean((item) => item.baseline.tokens),
            deferredTools: [...new Set(requestsInJournal.flatMap((item) => item.tools.deferred))].sort(),
            activatedTools: [...new Set(requestsInJournal.flatMap((item) => item.tools.activated))].sort(),
            restoredTools: [...new Set(requestsInJournal.flatMap((item) => item.tools.restored ?? []))].sort(),
            rejectedActivations: [
              ...new Set(requestsInJournal.flatMap((item) => item.tools.rejectedActivations ?? [])),
            ].sort(),
            elidedResults: requestsInJournal.reduce((sum, item) => sum + item.elided.results, 0),
            strategyErrors: fallbacks.length,
            fallbacks,
          },
        }),
    phases,
  }
}
