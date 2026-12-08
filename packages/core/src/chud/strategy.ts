export * as ChudStrategy from "./strategy.js"

import {
  AssistantMessage,
  SystemMessage,
  type SystemPart,
  TextPart,
  ToolMessage,
  type ToolResultPart,
} from "@opencode/ai/effect"
import type { SessionContext, SessionRequestMessage } from "@opencode/plugin/effect/session"
import { ChudRuntime } from "@opencode/schema/chud-runtime"
import { Instructions } from "../instructions/index.js"

/**
 * Chud context strategies. Each one is a pure function from a request draft to a new draft: it never mutates its
 * input, performs no I/O and reads no clock, so a request is reproducible from the transcript and session metadata.
 * Strategies run inside the `session.context` hook, which is before any tool call is approved or executed; they
 * cannot reach a tool call that is already approved. They only ever narrow what a request offers: a strategy cannot
 * offer a tool the agent's permission policy removed, because it only sees the tools that survived that policy.
 */

export interface Draft {
  readonly system: ReadonlyArray<SystemPart>
  readonly messages: ReadonlyArray<SessionRequestMessage>
  readonly tools: Readonly<SessionContext["tools"]>
  /** Session-scoped tool activations persisted across compactions; revalidated against `tools` on every request. */
  readonly persistedActivations?: ReadonlyArray<string>
}

/** What the strategies decided, recorded in the runtime journal and on the request span. */
export interface Decisions {
  offered: string[]
  deferred: string[]
  /** One-line summaries of deferred tools, taken before they were removed from the request. */
  summaries: Record<string, string>
  activated: string[]
  /** Persisted activations restored after compaction (absent from the active transcript window). */
  restored: string[]
  /** Persisted or transcript activations blocked by current permissions, agent policy, or unavailability. */
  rejectedActivations: string[]
  unknownActivations: string[]
  droppedInstructions: string[]
  /** False when another hook edited an instructions part, so Lean left it untouched. */
  instructionsKept: boolean
  elided: { results: number; chars: number }
}

export const emptyDecisions = (tools: Readonly<SessionContext["tools"]>): Decisions => ({
  offered: Object.keys(tools),
  deferred: [],
  summaries: {},
  activated: [],
  restored: [],
  rejectedActivations: [],
  unknownActivations: [],
  droppedInstructions: [],
  instructionsKept: true,
  elided: { results: 0, chars: 0 },
})

export interface Strategy {
  readonly id: string
  readonly apply: (draft: Draft, decisions: Decisions) => Draft
}

/**
 * Lean's core tool set, after Pi's read/bash/edit/write core: file reading and editing, search and the shell.
 * Model policy already picks edit/write or patch for the model; whichever survived is kept.
 */
export const LEAN_CORE: ReadonlySet<string> = new Set([
  "read",
  "edit",
  "write",
  "patch",
  "glob",
  "grep",
  "shell",
  ChudRuntime.ACTIVATION_TOOL,
])

/**
 * Tool outputs carrying explicit user answers or loaded workflow/security guidance.
 * Experimental elision never replaces these, regardless of output size.
 */
export const PROTECTED_TOOLS: ReadonlySet<string> = new Set(["question", "skill"])

/** Instruction sources that only describe a deferrable tool. Project and agent guidance is never listed here. */
export const DEFERRABLE_INSTRUCTIONS: Readonly<Record<string, string>> = {
  "core/codemode": "execute",
  "core/codemode-agents": "execute",
  "core/mcp-guidance": "execute",
  "core/skill-guidance": "skill",
}

export const LEAN_ACTIVATION_DESCRIPTION =
  "Offer deferred tools from your next request. Chud's lean profile starts with a small core tool set and lists the deferred tools in the system prompt; pass their exact names."

export const EXPERIMENTAL_ACTIVATION_DESCRIPTION =
  "Enable deferred tools from your next request (`enable`), or retrieve a bounded slice of an elided tool output from this session (`recall`)."

const LEAN_ACTIVATION_SCHEMA = {
  $schema: "http://json-schema.org/draft-07/schema#",
  type: "object",
  properties: {
    enable: {
      type: "array",
      items: { type: "string" },
      description: "Exact names of deferred tools to offer from the next request, as listed in the system prompt.",
    },
  },
  required: ["enable"],
  additionalProperties: false,
} as const

/**
 * Tools the model enabled in this transcript: every `chud_tools` call whose result is not an error. Reading them
 * from the transcript keeps activation durable and replayable, complemented by session-scoped `persistedActivations`
 * across compaction boundaries.
 */
export function activations(messages: ReadonlyArray<SessionRequestMessage>): ReadonlySet<string> {
  const failed = new Set(
    messages.flatMap((message) =>
      message.role === "tool" || message.role === "assistant"
        ? message.content.flatMap((part) =>
            part.type === "tool-result" && part.name === ChudRuntime.ACTIVATION_TOOL && part.result.type === "error"
              ? [part.id]
              : [],
          )
        : [],
    ),
  )
  return new Set(
    messages.flatMap((message) =>
      message.role === "assistant"
        ? message.content.flatMap((part) => {
            if (part.type !== "tool-call" || part.name !== ChudRuntime.ACTIVATION_TOOL || failed.has(part.id)) return []
            const enable =
              typeof part.input === "object" && part.input !== null && "enable" in part.input ? part.input.enable : []
            return Array.isArray(enable) ? enable.filter((name): name is string => typeof name === "string") : []
          })
        : [],
    ),
  )
}

const firstSentence = (text: string) => {
  const line = text.trim().split("\n")[0] ?? ""
  const sentence = line.split(/(?<=\.)\s/)[0] ?? line
  return sentence.length > 110 ? `${sentence.slice(0, 107)}...` : sentence
}

const hasRecallProperty = (tool: SessionContext["tools"][string] | undefined) => {
  const input = tool?.input
  if (typeof input !== "object" || input === null || !("properties" in input)) return false
  const props = (input as Record<string, unknown>).properties
  return typeof props === "object" && props !== null && "recall" in props
}

/**
 * Lean tool selection: offer the core set plus tools enabled in the transcript or persisted session metadata,
 * revalidated against `draft.tools` (which already reflects current permissions, agent mode, and tool availability).
 */
export const leanTools: Strategy = {
  id: "lean.tools",
  apply: (draft, decisions) => {
    const names = Object.keys(draft.tools)
    const activationAllowed = ChudRuntime.ACTIVATION_TOOL in draft.tools
    const fromTranscript = activations(draft.messages)
    const fromPersisted = new Set(draft.persistedActivations ?? [])
    const requested = activationAllowed ? new Set([...fromTranscript, ...fromPersisted]) : new Set<string>()
    const offered = names.filter((name) => LEAN_CORE.has(name) || requested.has(name))
    decisions.offered = offered
    decisions.deferred = names.filter((name) => !offered.includes(name))
    decisions.summaries = Object.fromEntries(
      decisions.deferred.map((name) => [name, firstSentence(draft.tools[name]?.description ?? "")]),
    )
    decisions.activated = [...requested].filter((name) => names.includes(name) && !LEAN_CORE.has(name))
    decisions.restored = activationAllowed
      ? [...fromPersisted].filter(
          (name) => !fromTranscript.has(name) && names.includes(name) && !LEAN_CORE.has(name),
        )
      : []
    decisions.rejectedActivations = activationAllowed
      ? [...fromPersisted].filter((name) => !names.includes(name) && name !== ChudRuntime.ACTIVATION_TOOL)
      : [...new Set([...fromTranscript, ...fromPersisted])].filter((name) => !LEAN_CORE.has(name))
    decisions.unknownActivations = [...fromTranscript].filter((name) => !names.includes(name))
    const selectedTools = Object.fromEntries(
      offered.map((name) => {
        const current = draft.tools[name]!
        if (name === ChudRuntime.ACTIVATION_TOOL && hasRecallProperty(current)) {
          return [name, { description: LEAN_ACTIVATION_DESCRIPTION, input: structuredClone(LEAN_ACTIVATION_SCHEMA) }]
        }
        return [name, current]
      }),
    )
    return { ...draft, tools: selectedTools }
  },
}

const metadataEntries = (
  metadata: Readonly<Record<string, unknown>> | undefined,
): ReadonlyArray<Instructions.Rendered> | undefined => {
  const experimental = metadata?.experimental
  if (typeof experimental !== "object" || experimental === null || !("instructions" in experimental)) return
  const value = (experimental as Record<string, unknown>).instructions
  if (!Array.isArray(value)) return
  return value.filter(
    (item): item is Instructions.Rendered =>
      typeof item === "object" && item !== null && typeof item.key === "string" && typeof item.text === "string",
  )
}

const isDirectMcpTool = (name: string) => name.startsWith("mcp_") || name.startsWith("mcp__")

const isInstructionDeferred = (key: string, offered: ReadonlySet<string>, deferred: ReadonlySet<string>): boolean => {
  if (key === "core/mcp-guidance") {
    const anyDirectMcpOffered = [...offered].some(isDirectMcpTool)
    if (anyDirectMcpOffered) return false
    if (deferred.has("execute")) return true
    return !offered.has("execute") && [...deferred].some(isDirectMcpTool)
  }
  const tool = DEFERRABLE_INSTRUCTIONS[key]
  return tool !== undefined && deferred.has(tool)
}

const systemMessageText = (message: SessionRequestMessage) =>
  message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")

const XML_BLOCKS = [
  ["<mcp_instructions>", "</mcp_instructions>"],
  ["  <server ", "  </server>"],
  ["<available_skills>", "</available_skills>"],
  ["  <skill>", "  </skill>"],
] as const

const splitTopLevelParagraphs = (text: string): string[] => {
  const lines = text.split("\n")
  const paragraphs: string[] = []
  let current: string[] = []
  let activeClose: string | undefined

  for (const line of lines) {
    if (!activeClose) {
      for (const [open, close] of XML_BLOCKS) {
        if (line.startsWith(open)) {
          activeClose = close
          break
        }
      }
    }
    if (!activeClose && line === "") {
      if (current.length > 0) {
        paragraphs.push(current.join("\n"))
        current = []
      }
      continue
    }
    current.push(line)
    if (activeClose && line.trimEnd() === activeClose) {
      activeClose = undefined
    }
  }
  if (current.length > 0) paragraphs.push(current.join("\n"))
  return paragraphs
}

const classifyDeferredParagraph = (paragraph: string, previousSource: string | undefined): string | undefined => {
  // 1. core/codemode
  if (
    paragraph.startsWith("The Code Mode tool catalog has changed.") ||
    paragraph === "# Code Mode" ||
    paragraph.startsWith("# Code Mode\n") ||
    paragraph ===
      "No Code Mode tools are currently available. Later Code Mode catalog updates may add or remove tools. Do not call `execute` unless there is at least one available Code Mode tool." ||
    paragraph === "The `execute` tool is no longer available. Permitted tools are now available as direct tool calls."
  ) {
    return "core/codemode"
  }
  if (
    previousSource === "core/codemode" &&
    (paragraph.startsWith("The tools listed below") ||
      paragraph.startsWith("The catalog is partial.") ||
      paragraph === "The catalog is complete. Do not guess tool names." ||
      paragraph.startsWith("- search(") ||
      paragraph === "## Code Mode tools (call only inside `execute`)" ||
      paragraph.startsWith("New tools are available:\n") ||
      paragraph.startsWith("New tools are available in addition to those previously listed:\n") ||
      paragraph.startsWith(
        "You can also look up tools that aren't listed with the global `search(...)` function inside `execute`.",
      ) ||
      paragraph.startsWith("Changed tool listings supersede the previously listed ones:\n") ||
      paragraph.startsWith("The following tools are no longer available and must not be called: ") ||
      paragraph.startsWith("The following tool namespaces are no longer available and must not be used: ") ||
      paragraph.split("\n").every((line) => line.startsWith("- ") || line.startsWith("  - ")))
  ) {
    return "core/codemode"
  }

  // 2. core/codemode-agents
  if (
    paragraph === "## agent(), agent.start() and llm() in Code Mode" ||
    paragraph.startsWith("## agent(), agent.start() and llm() in Code Mode\n") ||
    paragraph === "## llm() in Code Mode" ||
    paragraph.startsWith("## llm() in Code Mode\n") ||
    paragraph === "agent(), agent.start() and llm() are no longer available in Code Mode scripts."
  ) {
    return "core/codemode-agents"
  }
  if (
    previousSource === "core/codemode-agents" &&
    (paragraph.startsWith("For speed, put scouting, per-item pipelining (") ||
      paragraph.startsWith("Each `agent()` or `agent.start()` worker is a full subagent run."))
  ) {
    return "core/codemode-agents"
  }

  // 3. core/mcp-guidance
  if (
    (paragraph.startsWith("<mcp_instructions>") && paragraph.endsWith("</mcp_instructions>")) ||
    paragraph.startsWith("The available MCP server instructions have changed. This list supersedes the previous one.") ||
    paragraph.startsWith("New MCP server instructions are available in addition to those previously listed:") ||
    paragraph.startsWith(
      "The following MCP server instructions have changed. Each entry replaces the previously listed server with the same name:",
    ) ||
    paragraph.startsWith("Instructions for the following MCP servers are no longer available: ") ||
    paragraph === "MCP server instructions are no longer available."
  ) {
    return "core/mcp-guidance"
  }

  // 4. core/skill-guidance
  if (
    paragraph.startsWith(
      "Skills provide specialized instructions and workflows for specific tasks.\nUse the skill tool to load a skill when a task matches its description.",
    ) ||
    paragraph.startsWith("The available skills have changed. This list supersedes the previous available skills list.") ||
    paragraph.startsWith("New skills are available in addition to those previously listed:") ||
    paragraph.startsWith(
      "The following skills have changed. Each entry replaces the previously listed skill with the same ID:",
    ) ||
    paragraph.startsWith("The following skill IDs are no longer available and must not be used: ") ||
    paragraph === "Skill guidance is no longer available. Do not use any previously listed skill."
  ) {
    return "core/skill-guidance"
  }

  return undefined
}

const filterSystemUpdateText = (
  text: string,
  offered: ReadonlySet<string>,
  deferred: ReadonlySet<string>,
): { readonly keptText: string; readonly droppedKeys: ReadonlyArray<string>; readonly changed: boolean } => {
  const paragraphs = splitTopLevelParagraphs(text)
  const kept: string[] = []
  const droppedKeys = new Set<string>()
  let prevSource: string | undefined
  let changed = false

  for (const paragraph of paragraphs) {
    const source = classifyDeferredParagraph(paragraph, prevSource)
    prevSource = source
    if (source !== undefined && isInstructionDeferred(source, offered, deferred)) {
      droppedKeys.add(source)
      changed = true
      continue
    }
    kept.push(paragraph)
  }

  return {
    keptText: kept.join("\n\n"),
    droppedKeys: [...droppedKeys],
    changed,
  }
}

/**
 * Lean instruction selection: drop catalogs (and mid-session `<system-update>` deltas) that only describe deferred
 * tools, then state what is deferred and how to enable it. Project instructions, cwd and API instruction entries,
 * environment, date and the agent's own instructions are always kept. The trailing Lean section goes last so the
 * parts before it keep their cached prefix, and deferred bullets follow deterministic sorted order.
 */
export const leanInstructions: Strategy = {
  id: "lean.instructions",
  apply: (draft, decisions) => {
    const offered = new Set(decisions.offered)
    const deferred = new Set(decisions.deferred)
    const dropped = new Set<string>()
    const system = draft.system.map((part) => {
      const entries = metadataEntries(part.metadata)
      if (!entries) return part
      if (Instructions.join(entries) !== part.text) {
        decisions.instructionsKept = false
        return part
      }
      const kept = entries.filter((entry) => !isInstructionDeferred(entry.key, offered, deferred))
      for (const entry of entries) if (!kept.includes(entry)) dropped.add(entry.key)
      if (kept.length === entries.length) return part
      return {
        ...part,
        text: Instructions.join(kept),
        metadata: { ...part.metadata, experimental: { instructions: kept } },
      }
    })

    let messagesChanged = false
    const messages = draft.messages.flatMap((message): SessionRequestMessage[] => {
      if (message.role !== "system") return [message]
      const entries = metadataEntries(message.metadata)
      if (entries) {
        if (Instructions.join(entries) !== systemMessageText(message)) {
          decisions.instructionsKept = false
          return [message]
        }
        const kept = entries.filter((entry) => !isInstructionDeferred(entry.key, offered, deferred))
        for (const entry of entries) if (!kept.includes(entry)) dropped.add(entry.key)
        if (kept.length === entries.length) return [message]
        messagesChanged = true
        if (kept.length === 0) return []
        const next = new SystemMessage({
          ...(message.id !== undefined ? { id: message.id } : {}),
          role: "system",
          content: [TextPart.make(Instructions.join(kept))],
          ...(message.tools !== undefined ? { tools: message.tools } : {}),
        })
        return [Object.assign(next, { metadata: { ...message.metadata, experimental: { instructions: kept } } })]
      }
      const sources = message.metadata?.instructionSources
      if (
        Array.isArray(sources) &&
        sources.length > 0 &&
        sources.every((key): key is string => typeof key === "string") &&
        sources.every((key) => isInstructionDeferred(key, offered, deferred))
      ) {
        for (const key of sources) dropped.add(key)
        messagesChanged = true
        return []
      }
      const filtered = filterSystemUpdateText(systemMessageText(message), offered, deferred)
      if (!filtered.changed) return [message]
      for (const key of filtered.droppedKeys) dropped.add(key)
      messagesChanged = true
      if (filtered.keptText.length === 0) return []
      const next = new SystemMessage({
        ...(message.id !== undefined ? { id: message.id } : {}),
        role: "system",
        content: [TextPart.make(filtered.keptText)],
        ...(message.tools !== undefined ? { tools: message.tools } : {}),
      })
      return [message.metadata !== undefined ? Object.assign(next, { metadata: message.metadata }) : next]
    })

    decisions.droppedInstructions = [...dropped]
    const nextMessages = messagesChanged ? messages : draft.messages
    if (decisions.deferred.length === 0) return { ...draft, system, messages: nextMessages }
    const lines = decisions.deferred.map((name) => `- ${name}: ${decisions.summaries[name] ?? ""}`)
    const activation = ChudRuntime.ACTIVATION_TOOL in draft.tools
    const lean = [
      "# Chud Lean runtime",
      "This session runs Chud Code's `lean` profile: only a core tool set is offered. These tools exist but are deferred:",
      ...lines,
      activation
        ? `To use one, call \`${ChudRuntime.ACTIVATION_TOOL}\` with {"enable": ["<name>"]}; it is offered from the next request and stays enabled in this session. Never call a deferred tool before enabling it. Permission checks apply to every tool as usual.`
        : "This agent cannot enable deferred tools. Tell the user if the task needs one.",
    ].join("\n")
    return { ...draft, system: [...system, { type: "text", text: lean }], messages: nextMessages }
  },
}

// Ratchet thresholds in characters (about 4 per token). Elision starts once the kept tool output passes the
// trigger and then cuts back to the target, so the elided prefix, and the provider's prompt cache with it, stays the
// same until the next cut instead of moving on every request. Small outputs and protected tools are never elided.
export const ELISION = { trigger: 96_000, target: 48_000, minimum: 2_000 } as const

const resultSize = (part: ToolResultPart) => {
  const result = part.result
  if (result.type === "content")
    return result.value.reduce((sum, item) => sum + (item.type === "text" ? item.text.length : item.uri.length), 0)
  return typeof result.value === "string" ? result.value.length : (JSON.stringify(result.value) ?? "").length
}

export const elisionMarker = (name: string, chars: number, id?: string) =>
  `[Chud experimental profile: this ${name} output (${id ? `call ${id}, ` : ""}${chars} characters) was elided from the model-facing context to save space. The complete output is preserved in the session history. Call \`${ChudRuntime.ACTIVATION_TOOL}\` with {"recall": {"id": "${id ?? "<call_id>"}"}} for a bounded excerpt, or run a read-only tool again if needed.]`

/**
 * Experimental: expose bounded `recall` on `chud_tools` (constant schema across all turns so the tool prefix stays
 * cache-stable) and replace the oldest large non-protected tool outputs with a deterministic marker once kept output
 * passes the trigger. Full outputs remain in the session database.
 */
export const elideStaleToolResults: Strategy = {
  id: "experimental.elide-stale-tool-results",
  apply: (draft, decisions) => {
    const eligible = draft.messages.flatMap((message) =>
      message.role === "tool" || message.role === "assistant"
        ? message.content.flatMap((part) =>
            part.type === "tool-result" &&
            part.result.type !== "error" &&
            !PROTECTED_TOOLS.has(part.name) &&
            resultSize(part) >= ELISION.minimum
              ? [{ id: part.id, size: resultSize(part) }]
              : [],
          )
        : [],
    )
    let cut = 0
    let kept = 0
    for (const item of eligible) {
      kept += item.size
      if (kept <= ELISION.trigger) continue
      while (kept > ELISION.target && cut < eligible.length - 1) kept -= eligible[cut++]!.size
    }
    if (cut === 0) return draft
    const elided = new Map(eligible.slice(0, cut).map((item) => [item.id, item.size]))
    decisions.elided = { results: elided.size, chars: [...elided.values()].reduce((sum, size) => sum + size, 0) }
    const replace = (part: ToolResultPart): ToolResultPart => {
      const size = elided.get(part.id)
      if (size === undefined) return part
      return { ...part, result: { type: "text", value: elisionMarker(part.name, size, part.id) } }
    }
    const messages = draft.messages.map((message) => {
      if (message.role !== "tool" && message.role !== "assistant") return message
      if (!message.content.some((part) => part.type === "tool-result" && elided.has(part.id))) return message
      const { metadata, ...rest } = message
      const next =
        message.role === "tool"
          ? new ToolMessage({ ...rest, content: message.content.map(replace) } as ConstructorParameters<
              typeof ToolMessage
            >[0])
          : new AssistantMessage({
              ...rest,
              content: message.content.map((part) => (part.type === "tool-result" ? replace(part) : part)),
            } as ConstructorParameters<typeof AssistantMessage>[0])
      return metadata === undefined ? next : Object.assign(next, { metadata })
    })
    return { ...draft, messages }
  },
}

/** Keeps the full `enable` + `recall` schema on `chud_tools` throughout an experimental session. */
export const experimentalRecallTool: (fullActivation?: SessionContext["tools"][string]) => Strategy = (
  fullActivation,
) => ({
  id: "experimental.recall-tool",
  apply: (draft) => {
    if (!fullActivation || !(ChudRuntime.ACTIVATION_TOOL in draft.tools)) return draft
    return {
      ...draft,
      tools: {
        ...draft.tools,
        [ChudRuntime.ACTIVATION_TOOL]: {
          description: EXPERIMENTAL_ACTIVATION_DESCRIPTION,
          input: structuredClone(fullActivation.input),
        },
      },
    }
  },
})

/** Strategies each profile runs, in order. Classic runs none: its requests are exactly the inherited ones. */
export const pipeline: Readonly<Record<ChudRuntime.ProfileID, ReadonlyArray<Strategy>>> = {
  classic: [],
  lean: [leanTools, leanInstructions],
  experimental: [leanTools, leanInstructions, elideStaleToolResults],
}

/** Runs the full profile pipeline, preserving the full experimental `chud_tools` recall schema when present. */
export function runPipeline(
  profile: ChudRuntime.ProfileID,
  draft: Draft,
  decisions: Decisions,
  fullActivation?: SessionContext["tools"][string],
): Draft {
  const strategies =
    profile === "experimental" && fullActivation
      ? [leanTools, experimentalRecallTool(fullActivation), leanInstructions, elideStaleToolResults]
      : pipeline[profile]
  return strategies.reduce((current, strategy) => strategy.apply(current, decisions), draft)
}

/** Estimated composition of a request draft. Media payloads are not counted. */
export function measure(draft: Draft): ChudRuntime.Composition {
  const chars = { system: 0, tools: 0, history: 0, toolResults: 0 }
  for (const part of draft.system) chars.system += part.text.length
  chars.tools = JSON.stringify(
    Object.entries(draft.tools).map(([name, tool]) => ({ name, description: tool.description, input: tool.input })),
  ).length
  for (const message of draft.messages) {
    for (const part of message.content) {
      if (part.type === "tool-result") chars.toolResults += resultSize(part)
      else if (part.type === "tool-call") chars.history += part.name.length + (JSON.stringify(part.input) ?? "").length
      else if (part.type === "text" || part.type === "reasoning") chars.history += part.text.length
    }
  }
  return ChudRuntime.composition(chars, Object.keys(draft.tools).length, draft.messages.length)
}
