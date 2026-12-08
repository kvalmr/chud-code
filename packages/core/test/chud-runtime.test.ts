import { describe, expect, test } from "bun:test"
import { Message, SystemPart, ToolCallPart, type ToolResultPart } from "@opencode/ai/effect"
import type { SessionRequestMessage } from "@opencode/plugin/effect/session"
import { ChudRuntime } from "@opencode/schema/chud-runtime"
import { ChudStrategy } from "@opencode/core/chud/strategy"
import { Instructions } from "@opencode/core/instructions/index"

const schema = { type: "object", properties: { value: { type: "string" } } } as const
const tool = (description: string) => ({ description, input: schema })
const TOOLS = {
  read: tool("Read a file. Long details."),
  edit: tool("Edit a file."),
  write: tool("Write a file."),
  glob: tool("Find files."),
  grep: tool("Search files."),
  shell: tool("Run a command."),
  subagent: tool("Start a subagent. It works in parallel."),
  skill: tool("Load a skill."),
  execute: tool("Run Code Mode JavaScript."),
  webfetch: tool("Fetch a URL."),
  [ChudRuntime.ACTIVATION_TOOL]: tool("Offer deferred tools."),
}
const entries: Instructions.Rendered[] = [
  { key: Instructions.Key.make("core/codemode"), text: "# Code Mode\nhuge catalog" },
  { key: Instructions.Key.make("core/skill-guidance"), text: "<available_skills>s</available_skills>" },
  { key: Instructions.Key.make("core/instructions"), text: "Project AGENTS.md: never push." },
  { key: Instructions.Key.make("core/environment"), text: "<env>linux</env>" },
  { key: Instructions.Key.make("core/agent"), text: "Plan mode: do not edit files." },
]
const instructionsPart = (list = entries) => ({
  ...SystemPart.make(Instructions.join(list)),
  metadata: { experimental: { instructions: list } },
})
const draft = (
  messages: SessionRequestMessage[] = [],
  persistedActivations?: ReadonlyArray<string>,
): ChudStrategy.Draft => ({
  system: [SystemPart.make("Base prompt. Treat unfamiliar files as user work."), instructionsPart()],
  messages,
  tools: TOOLS,
  ...(persistedActivations ? { persistedActivations } : {}),
})
const run = (profile: ChudRuntime.ProfileID, input: ChudStrategy.Draft) => {
  const decisions = ChudStrategy.emptyDecisions(input.tools)
  const output = ChudStrategy.pipeline[profile].reduce((current, s) => s.apply(current, decisions), input)
  return { output, decisions }
}
const call = (id: string, name: string, input: unknown) =>
  Message.assistant([ToolCallPart.make({ id, name, input })]) as SessionRequestMessage
const result = (id: string, name: string, value: unknown, type: "text" | "error" = "text") =>
  Message.tool({ id, name, result: value, resultType: type }) as SessionRequestMessage

describe("ChudRuntime.resolve and metadata helpers", () => {
  test("Session metadata wins over the server environment, which wins over the default", () => {
    expect(ChudRuntime.resolve({})).toEqual({ id: "classic", source: "default" })
    expect(ChudRuntime.resolve({ env: "lean" })).toEqual({ id: "lean", source: "env" })
    expect(ChudRuntime.resolve({ metadata: { "chud.profile": "experimental" }, env: "lean" })).toEqual({
      id: "experimental",
      source: "session",
    })
  })

  test("an invalid profile falls back to classic and says so", () => {
    expect(ChudRuntime.resolve({ env: "turbo" })).toEqual({
      id: "classic",
      source: "default",
      invalid: { source: "env", value: "turbo" },
    })
    expect(ChudRuntime.resolve({ metadata: { "chud.profile": 7 }, env: "lean" })).toEqual({
      id: "classic",
      source: "default",
      invalid: { source: "session", value: "7" },
    })
  })

  test("persistedTools is strictly session-scoped so child subagents do not inherit parent activations", () => {
    const metadata = {
      [ChudRuntime.ACTIVATED_TOOLS_KEY]: { sessionID: "ses_parent", tools: ["webfetch", "execute", "webfetch"] },
    }
    expect(ChudRuntime.persistedTools("ses_parent", metadata)).toEqual(["execute", "webfetch"])
    expect(ChudRuntime.persistedTools("ses_child_subagent", metadata)).toEqual([])
  })

  test("sanitizeReason strips paths, URLs, credentials and stack traces", () => {
    const err = new Error(
      "Failed reading /home/alice/project/.env with Bearer sk-live_secret_1234567890 at https://api.internal.local/v1?key=abc\n  at stack:1:1",
    )
    const sanitized = ChudRuntime.sanitizeReason(err)
    expect(sanitized).not.toContain("/home/alice")
    expect(sanitized).not.toContain("sk-live")
    expect(sanitized).not.toContain("https://")
    expect(sanitized).not.toContain("at stack")
    expect(sanitized).toContain("<path>")
    expect(sanitized).toContain("<url>")
  })
})

describe("Classic profile", () => {
  test("runs no strategy, so the request is the inherited one", () => {
    const input = draft([Message.user("hi") as SessionRequestMessage])
    const { output, decisions } = run("classic", input)
    expect(output).toBe(input)
    expect(decisions.deferred).toEqual([])
  })
})

describe("Lean profile", () => {
  test("offers the core tool set and defers the rest, without inventing tools", () => {
    const { output, decisions } = run("lean", draft())
    expect(Object.keys(output.tools)).toEqual(["read", "edit", "write", "glob", "grep", "shell", "chud_tools"])
    expect(decisions.deferred).toEqual(["subagent", "skill", "execute", "webfetch"])
    // A tool the permission policy already removed never comes back.
    const narrowed = run("lean", { ...draft(), tools: { read: TOOLS.read, chud_tools: TOOLS.chud_tools } })
    expect(Object.keys(narrowed.output.tools)).toEqual(["read", "chud_tools"])
  })

  test("drops only catalogs of deferred tools and keeps project, environment and agent guidance", () => {
    const { output, decisions } = run("lean", draft())
    expect(decisions.droppedInstructions).toEqual(["core/codemode", "core/skill-guidance"])
    const text = output.system.map((part) => part.text).join("\n")
    expect(text).toContain("Project AGENTS.md: never push.")
    expect(text).toContain("Plan mode: do not edit files.")
    expect(text).toContain("<env>linux</env>")
    expect(text).toContain("Treat unfamiliar files as user work.")
    expect(text).not.toContain("huge catalog")
    expect(text).not.toContain("available_skills")
    expect(output.system.at(-1)?.text).toContain("- subagent: Start a subagent.")
    expect(output.system.at(-1)?.text).toContain('call `chud_tools` with {"enable": ["<name>"]}')
  })

  test("enables tools the transcript activated, and re-includes their catalogs", () => {
    const messages = [
      Message.user("fetch the docs") as SessionRequestMessage,
      call("c1", "chud_tools", { enable: ["webfetch", "execute", "nonexistent"] }),
      result("c1", "chud_tools", "Offered"),
      call("c2", "chud_tools", { enable: ["subagent"] }),
      result("c2", "chud_tools", "boom", "error"),
    ]
    const { output, decisions } = run("lean", draft(messages))
    expect(Object.keys(output.tools)).toContain("webfetch")
    expect(Object.keys(output.tools)).toContain("execute")
    expect(Object.keys(output.tools)).not.toContain("subagent")
    expect(decisions.activated).toEqual(["webfetch", "execute"])
    expect(decisions.unknownActivations).toEqual(["nonexistent"])
    expect(decisions.droppedInstructions).toEqual(["core/skill-guidance"])
  })

  test("restores persisted activations after compaction and revalidates against permissions and chud_tools policy", () => {
    // Post-compaction transcript has no chud_tools call, only a summary user message.
    const compacted = [Message.user("<conversation-checkpoint>summary</conversation-checkpoint>") as SessionRequestMessage]
    const restored = run("lean", draft(compacted, ["webfetch", "execute", "removed_mcp_tool"]))
    expect(Object.keys(restored.output.tools)).toContain("webfetch")
    expect(Object.keys(restored.output.tools)).toContain("execute")
    expect(Object.keys(restored.output.tools)).not.toContain("removed_mcp_tool")
    expect(restored.decisions.restored).toEqual(["webfetch", "execute"])
    expect(restored.decisions.rejectedActivations).toEqual(["removed_mcp_tool"])
    // When current agent policy denies webfetch (removed from tools snapshot), persistence cannot re-enable it.
    const { webfetch: _denied, ...withoutWebfetch } = TOOLS
    const revalidated = run("lean", {
      ...draft(compacted, ["webfetch"]),
      tools: withoutWebfetch,
    })
    expect(Object.keys(revalidated.output.tools)).not.toContain("webfetch")
    expect(revalidated.decisions.rejectedActivations).toEqual(["webfetch"])

    // When current agent policy denies chud_tools itself, persisted activations are ignored.
    const { [ChudRuntime.ACTIVATION_TOOL]: _noActivate, ...withoutActivation } = TOOLS
    const blockedActivate = run("lean", {
      ...draft(compacted, ["webfetch"]),
      tools: withoutActivation,
    })
    expect(Object.keys(blockedActivate.output.tools)).not.toContain("webfetch")
    expect(blockedActivate.decisions.rejectedActivations).toEqual(["webfetch"])
  })

  test("filters mid-session deferred catalog <system-update> messages while keeping non-deferred updates", () => {
    // Production `toLLMMessages` emits `Message.system(text)` with no metadata for `SessionEvent.InstructionsUpdated`.
    const pureDeferredText = [
      "The Code Mode tool catalog has changed.",
      "New tools are available:\n- tools.github — GitHub tools\n  - tools.github.pr({ id: number }): Promise<unknown>",
      "<mcp_instructions>\n  <server name=\"github\">\n    Use tools from this server through `execute` under `tools[\"github\"]`.\n    Review PRs carefully.\n\n    Keep comments concise.\n  </server>\n</mcp_instructions>",
    ].join("\n\n")

    const mixedUpdateText = [
      "New skills are available in addition to those previously listed:\n  <skill>\n    <id>demo-skill</id>\n    <name>demo-skill</name>\n    <description>Demo skill instructions</description>\n  </skill>",
      "Updated project instructions from AGENTS.md:\nAlways run unit tests.",
    ].join("\n\n")

    const sys1 = Message.system(pureDeferredText) as SessionRequestMessage
    const sys2 = Message.system(mixedUpdateText) as SessionRequestMessage

    const deferredRun = run("lean", draft([Message.user("hello") as SessionRequestMessage, sys1, sys2]))
    // sys1 (purely deferred) was dropped completely; sys2 kept only the non-deferred AGENTS.md update.
    expect(deferredRun.output.messages.length).toBe(2)
    expect(deferredRun.decisions.droppedInstructions).toContain("core/codemode")
    expect(deferredRun.decisions.droppedInstructions).toContain("core/mcp-guidance")
    expect(deferredRun.decisions.droppedInstructions).toContain("core/skill-guidance")
    const msgTexts = deferredRun.output.messages
      .flatMap((m) => m.content.flatMap((p) => (p.type === "text" ? [p.text] : [])))
      .join("\n")
    expect(msgTexts).not.toContain("Code Mode tool catalog has changed")
    expect(msgTexts).not.toContain("Review PRs carefully")
    expect(msgTexts).not.toContain("demo-skill")
    expect(msgTexts).toContain("Updated project instructions from AGENTS.md:")

    // Once `execute` is enabled, sys1 reaches the model cleanly while `skill` remains deferred!
    const enabledRun = run("lean", draft([Message.user("hello") as SessionRequestMessage, sys1, sys2], ["execute"]))
    const enabledTexts = enabledRun.output.messages
      .flatMap((m) => m.content.flatMap((p) => (p.type === "text" ? [p.text] : [])))
      .join("\n")
    expect(enabledTexts).toContain("Code Mode tool catalog has changed")
    expect(enabledTexts).toContain("Review PRs carefully")
    expect(enabledTexts).not.toContain("demo-skill")
    expect(enabledTexts).toContain("Updated project instructions from AGENTS.md:")
  })

  test("leaves an instructions part another hook edited untouched", () => {
    const edited = { ...instructionsPart(), text: "edited by a plugin" }
    const { output, decisions } = run("lean", { ...draft(), system: [edited] })
    expect(output.system[0]).toBe(edited)
    expect(decisions.instructionsKept).toBe(false)
  })

  test("never mutates its input", () => {
    const input = draft()
    const snapshot = JSON.stringify(input)
    run("experimental", input)
    expect(JSON.stringify(input)).toBe(snapshot)
  })
})

describe("Experimental profile: stale tool-result elision", () => {
  const big = (n: number) => "x".repeat(n)
  const transcript = (sizes: number[]) =>
    sizes.flatMap((size, index) => [
      call(`c${index}`, "read", { path: `f${index}` }),
      result(`c${index}`, "read", big(size)),
    ])

  test("does nothing below the trigger", () => {
    const { output, decisions } = run("experimental", draft(transcript([30_000, 30_000, 30_000])))
    expect(decisions.elided).toEqual({ results: 0, chars: 0 })
    expect(ChudStrategy.measure(output).chars.toolResults).toBe(90_000)
  })

  test("elides the oldest large outputs down to the target and keeps the newest with deterministic call IDs", () => {
    const input = draft(transcript([30_000, 30_000, 30_000, 30_000]))
    const { output, decisions } = run("experimental", input)
    // 120k kept passes the 96k trigger, so the oldest outputs go until at most 48k remain.
    expect(decisions.elided).toEqual({ results: 3, chars: 90_000 })
    const results = output.messages.flatMap((m) => m.content.filter((p) => p.type === "tool-result"))
    const marker = ChudStrategy.elisionMarker("read", 30_000, "c0").length
    expect(results.map((p) => (p.type === "tool-result" ? String(p.result.value).length : 0))).toEqual([
      marker,
      marker,
      marker,
      30_000,
    ])
    expect(String(results[0]?.type === "tool-result" ? results[0].result.value : "")).toContain('"id": "c0"')
    // The full output remains in the input transcript.
    expect(ChudStrategy.measure(input).chars.toolResults).toBe(120_000)
  })

  test("ratchets: the elided prefix stays stable while new output accumulates below the trigger", () => {
    const first = run("experimental", draft(transcript([30_000, 30_000, 30_000, 30_000]))).decisions.elided
    const next = run("experimental", draft(transcript([30_000, 30_000, 30_000, 30_000, 5_000]))).decisions.elided
    expect(next).toEqual(first)
  })

  test("never elides errors, small outputs, user question answers, or loaded skill instructions", () => {
    const messages = [
      call("q1", "question", {}),
      result("q1", "question", big(40_000)),
      call("s1", "skill", { name: "security" }),
      result("s1", "skill", big(40_000)),
      call("e", "shell", {}),
      result("e", "shell", big(200_000), "error"),
      ...transcript([30_000, 1_000]),
    ]
    const { output, decisions } = run("experimental", draft(messages))
    expect(decisions.elided.results).toBe(0)
    const toolResults = output.messages.flatMap((m): ToolResultPart[] =>
      m.role === "tool"
        ? [...m.content]
        : m.role === "assistant"
          ? m.content.flatMap((p) => (p.type === "tool-result" ? [p] : []))
          : [],
    )
    const keptQuestion = toolResults.find((p) => p.id === "q1")
    const keptSkill = toolResults.find((p) => p.id === "s1")
    expect(keptQuestion ? String(keptQuestion.result.value).length : 0).toBe(40_000)
    expect(keptSkill ? String(keptSkill.result.value).length : 0).toBe(40_000)
  })
})

describe("ChudRuntime.report", () => {
  const event = (seq: number, type: string, created: number, data: Record<string, unknown> = {}) => ({
    type,
    created,
    data: { sessionID: "ses_1", ...data },
    durable: { seq },
  })
  const events = [
    event(1, "session.execution.started", 1_000),
    event(2, "session.step.started", 1_010, {
      assistantMessageID: "m1",
      started: 1_010,
      model: { providerID: "p", id: "m" },
    }),
    event(3, "session.step.first-token", 1_060, { assistantMessageID: "m1" }),
    event(4, "session.tool.input.started", 1_070, { assistantMessageID: "m1", id: "t1", name: "read" }),
    event(5, "session.tool.called", 1_071, { assistantMessageID: "m1", id: "t1" }),
    event(6, "session.tool.success", 1_080, { assistantMessageID: "m1", id: "t1" }),
    event(7, "session.step.ended", 1_100, {
      assistantMessageID: "m1",
      tokens: { input: 100, output: 10, reasoning: 0, cache: { read: 40, write: 0 } },
    }),
    event(8, "session.retry.scheduled", 1_110, { assistantMessageID: "m2" }),
    event(9, "session.step.started", 1_120, {
      assistantMessageID: "m2",
      started: 1_120,
      model: { providerID: "p", id: "m" },
    }),
    event(10, "session.tool.input.started", 1_130, { assistantMessageID: "m2", id: "t2", name: "shell" }),
    event(11, "session.tool.failed", 1_140, { assistantMessageID: "m2", id: "t2" }),
    event(12, "session.step.ended", 1_200, {
      assistantMessageID: "m2",
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    }),
    event(13, "session.execution.succeeded", 1_300),
  ]

  test("folds durable events, leaving TTFT unavailable where no first token was recorded", () => {
    const out = ChudRuntime.report("ses_1", [...events].reverse())
    expect(out.requests).toBe(2)
    expect(out.iterations).toEqual({ ended: 2, failed: 0 })
    expect(out.tools).toEqual({
      calls: 1,
      failures: 1,
      byName: { read: { calls: 1, failures: 0 }, shell: { calls: 0, failures: 1 } },
    })
    expect(out.retries).toBe(1)
    expect(out.timing.ttftMs).toEqual({ count: 1, min: 50, p50: 50, max: 50, total: 50 })
    expect(out.timing.generationMs.count).toBe(2)
    expect(out.timing.turnMs).toEqual({ count: 1, min: 300, p50: 300, max: 300, total: 300 })
    expect(out.providerTokens).toEqual({
      input: 100,
      output: 10,
      reasoning: 0,
      cacheRead: 40,
      cacheWrite: 0,
      stepsWithUsage: 1,
    })
    expect(out.models).toEqual(["p/m"])
    expect(out.estimated).toBeUndefined()
  })

  test("attributes fallen-back requests to classic, not lean/experimental, while recording requestedProfile and sanitized reason", () => {
    const comp = ChudRuntime.composition({ system: 400, tools: 400, history: 40, toolResults: 0 }, 8, 1)
    const fallbackRecord: ChudRuntime.RequestRecord = {
      v: 1,
      type: "request",
      requestID: "req_abc_1",
      at: 2_000,
      sessionID: "ses_fb",
      agent: "build",
      model: { providerID: "p", id: "m" },
      profile: "classic",
      requestedProfile: "experimental",
      profileSource: "session",
      estimateMethod: "chars/4",
      baseline: comp,
      sent: comp,
      tools: { offered: ["read"], deferred: [], activated: [], unknownActivations: [] },
      instructions: { dropped: [], kept: true },
      elided: { results: 0, chars: 0 },
      fallback: {
        requestID: "req_abc_1",
        requestedProfile: "experimental",
        effectiveProfile: "classic",
        reason: "TypeError: simulated failure at <path>",
      },
      error: "TypeError: simulated failure at <path>",
    }
    const out = ChudRuntime.report("ses_fb", [], [fallbackRecord], { configuredProfile: "experimental" })
    expect(out.configuredProfile).toBe("experimental")
    expect(out.profiles).toEqual(["classic"])
    expect(out.requestedProfiles).toEqual(["experimental"])
    expect(out.estimated?.strategyErrors).toBe(1)
    expect(out.estimated?.fallbacks).toEqual([
      {
        requestID: "req_abc_1",
        at: 2_000,
        requestedProfile: "experimental",
        effectiveProfile: "classic",
        reason: "TypeError: simulated failure at <path>",
      },
    ])
  })

  test("orders lifecycle phases by durable sequence", () => {
    expect(ChudRuntime.report("ses_1", [...events].reverse()).phases).toEqual([
      "turn.started",
      "step.dispatched",
      "step.first-token",
      "tool.selected",
      "tool.called",
      "tool.succeeded",
      "step.ended",
      "retry.scheduled",
      "step.dispatched",
      "tool.selected",
      "tool.failed",
      "step.ended",
      "turn.succeeded",
    ])
  })
})

describe("ChudRuntime.lifecycleRecord", () => {
  test("keeps identifiers, names, tokens and error types, and drops content", () => {
    const record = ChudRuntime.lifecycleRecord({
      id: "evt_1",
      type: "session.tool.failed",
      created: 5,
      durable: { seq: 9 },
      data: {
        sessionID: "ses_1",
        assistantMessageID: "m1",
        id: "t1",
        executed: true,
        error: { type: "tool.failed", message: "cat /home/user/secret.txt: SECRET" },
        content: [{ type: "text", text: "SECRET OUTPUT" }],
        metadata: { path: "/home/user/secret.txt" },
      },
    })
    expect(record).toEqual({
      v: 1,
      type: "event",
      id: "evt_1",
      seq: 9,
      event: "session.tool.failed",
      created: 5,
      sessionID: "ses_1",
      data: { assistantMessageID: "m1", id: "t1", executed: true, error: { type: "tool.failed" } },
    })
    expect(JSON.stringify(record)).not.toContain("SECRET")
    expect(
      ChudRuntime.lifecycleRecord({ id: "e", type: "session.text.delta", created: 0, data: { sessionID: "s" } }),
    ).toBeUndefined()
  })

  test("a report merges journal copies with durable log events without double counting", () => {
    const step = {
      id: "evt_s",
      type: "session.step.started",
      created: 10,
      durable: { seq: 1 },
      data: { sessionID: "ses_1", assistantMessageID: "m", started: 10 },
    }
    const copy = ChudRuntime.lifecycleRecord(step)!
    expect(ChudRuntime.report("ses_1", [step], [copy]).requests).toBe(1)
    expect(ChudRuntime.report("ses_1", [], [copy]).requests).toBe(1)
  })
})
