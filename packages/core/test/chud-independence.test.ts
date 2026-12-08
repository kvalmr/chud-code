import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Message, SystemPart } from "@opencode/ai/effect"
import { AnthropicMessages, OpenAIChat, OpenAIResponses } from "@opencode/ai/internal/protocols"
import { Agent } from "@opencode/core/agent"
import { App } from "@opencode/core/app"
import { Environment } from "@opencode/core/environment/index"
import { Flag } from "@opencode/core/flag"
import { Instructions } from "@opencode/core/instructions/index"
import { Location } from "@opencode/core/location"
import { Model } from "@opencode/core/model"
import { Plugin } from "@opencode/core/plugin"
import { AgentPlugin } from "@opencode/core/plugin/agent"
import { ChudRuntimePlugin } from "@opencode/core/plugin/chud-runtime"
import { PluginHost } from "@opencode/core/plugin/host"
import { IdentityPlugin } from "@opencode/core/plugin/identity"
import { ModelsDevPlugin } from "@opencode/core/plugin/models-dev"
import { OptimizePlugin } from "@opencode/core/plugin/optimize"
import { PlanPlugin } from "@opencode/core/plugin/plan"
import { ClaudeSystemPrompt } from "@opencode/core/plugin/provider/claude-agent/language-model/system-prompt"
import { CatchUp } from "@opencode/core/plugin/provider/claude-agent/sync/catch-up"
import { SkillPlugin } from "@opencode/core/plugin/skill"
import { Project } from "@opencode/core/project"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { SessionModelRequest } from "@opencode/core/session/model-request"
import { SessionModelTransport } from "@opencode/core/session/model-transport"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionSystemPrompt } from "@opencode/core/session/system-prompt"
import { Skill } from "@opencode/core/skill"
import { Tool } from "@opencode/core/tool"
import { OpenCodeTools } from "@opencode/core/tool/plugin/opencode"
import { SubagentTool } from "@opencode/core/tool/plugin/subagent"
import { ChudRuntime } from "@opencode/schema/chud-runtime"
import { Money } from "@opencode/schema/money"
import { Session } from "@opencode/schema/session"
import { DateTime, Effect, Layer, Schema } from "effect"
import { testEffect } from "./lib/effect"
import { PluginTestLayer } from "./plugin/fixture"

const it = testEffect(PluginTestLayer)

const transport = SessionModelTransport.Service.of({
  bind: () => ({ execute: () => Effect.die("unused WebSocket execution") }),
  close: () => Effect.void,
  closeAll: Effect.void,
})

let runtimeDir: string
beforeEach(() => {
  runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "chud-indep-"))
  process.env.CHUD_RUNTIME_DIR = runtimeDir
})
afterEach(() => {
  delete process.env.CHUD_RUNTIME_DIR
  delete process.env.CHUD_PROFILE
  fs.rmSync(runtimeDir, { recursive: true, force: true })
})

const makeSession = (id: string, profile?: ChudRuntime.ProfileID, extra?: Partial<Session.Info>) =>
  Session.Info.make({
    id: Session.ID.make(id),
    projectID: Project.ID.global,
    cost: Money.USD.zero,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: DateTime.makeUnsafe(0), updated: DateTime.makeUnsafe(0) },
    location: Location.Ref.make({ directory: AbsolutePath.make("/project") }),
    ...(profile ? { metadata: { [ChudRuntime.METADATA_KEY]: profile } } : {}),
    ...extra,
  })

describe("Chud Code independent model-facing identity", () => {
  test("Claude Code bridge prompt and catch-up identify Chud Code honestly", () => {
    const prompt = ClaudeSystemPrompt.make("Plan reviewer", "Stay concise.")
    expect(prompt.append).toContain("operating inside Chud Code")
    expect(prompt.append).not.toContain("running in OpenCode")
    expect(prompt.append).toContain("# Agent role (from Chud Code)\nPlan reviewer")

    const catchUp = CatchUp.content([
      { role: "user", content: [{ type: "text", text: "first" }] },
      { role: "assistant", content: [{ type: "text", text: "reply" }] },
      { role: "user", content: [{ type: "text", text: "next" }] },
    ])
    expect(JSON.stringify(catchUp)).toContain("conversation history from Chud Code")
    expect(JSON.stringify(catchUp)).not.toContain("from OpenCode")
  })

  it.effect(
    "identifies Chud Code while preserving true model identity across Classic, Lean, Experimental, Build, Plan, Subagents, Compaction, and provider formats",
    () =>
      Effect.gen(function* () {
        const plugin = yield* Plugin.Service
        const providers = yield* Provider.Service
        const registry = yield* Tool.Service
        const agents = yield* Agent.Service

        // Register representative cloud and local models across provider families
        yield* providers.transform((editor) => {
          editor.update(Provider.ID.openai, (p) => {
            p.name = "OpenAI"
            p.activation = "enabled"
            p.package = "@opencode/ai/providers/openai"
          })
          editor.models.update(Provider.ID.openai, Model.ID.make("gpt-6-luna"), (m) => {
            m.name = "GPT-6 Luna"
            m.capabilities = { tools: true, input: ["text"], output: ["text"] }
          })
          editor.models.update(Provider.ID.openai, Model.ID.make("gpt-6.2-sol"), (m) => {
            m.name = "GPT-6.2 Sol"
            m.capabilities = { tools: true, input: ["text"], output: ["text"] }
          })
          editor.update(Provider.ID.anthropic, (p) => {
            p.name = "Anthropic"
            p.activation = "enabled"
            p.package = "@opencode/ai/providers/anthropic"
          })
          editor.models.update(Provider.ID.anthropic, Model.ID.make("claude-sonnet-4-5"), (m) => {
            m.name = "Claude Sonnet 4.5"
            m.capabilities = { tools: true, input: ["text"], output: ["text"] }
          })
          editor.update(Provider.ID.google, (p) => {
            p.name = "Google"
            p.activation = "enabled"
            p.package = "@opencode/ai/providers/google"
          })
          editor.models.update(Provider.ID.google, Model.ID.make("gemini-2.5-pro"), (m) => {
            m.name = "Gemini 2.5 Pro"
            m.capabilities = { tools: true, input: ["text"], output: ["text"] }
          })
          editor.update(Provider.ID.make("arcee"), (p) => {
            p.name = "Arcee"
            p.activation = "enabled"
            p.package = "@opencode/ai/providers/openai-compatible"
          })
          editor.models.update(Provider.ID.make("arcee"), Model.ID.make("trinity-large"), (m) => {
            m.name = "Trinity Large"
            m.capabilities = { tools: true, input: ["text"], output: ["text"] }
          })
          editor.update(Provider.ID.make("llamacpp"), (p) => {
            p.name = "llama.cpp (Local)"
            p.activation = "enabled"
            p.package = "@opencode/ai/providers/openai-compatible"
          })
          editor.models.update(Provider.ID.make("llamacpp"), Model.ID.make("qwen3-coder-30b"), (m) => {
            m.name = "Qwen3 Coder 30B"
            m.capabilities = { tools: true, input: ["text"], output: ["text"] }
          })
        })

        // Register built-in agents, Plan, model-specific prompt optimizers, identity, tools, and Chud runtime
        yield* AgentPlugin.Plugin.effect(yield* PluginHost.make(plugin, "agent"))
        yield* PlanPlugin.Plugin.effect(yield* PluginHost.make(plugin, "plan"))
        for (const opt of OptimizePlugin.Plugins) {
          yield* opt.effect(yield* PluginHost.make(plugin, opt.id))
        }
        yield* IdentityPlugin.Plugin.effect(yield* PluginHost.make(plugin, "identity"))
        const toolHost = yield* PluginHost.make(plugin, "mock-core-tools")
        yield* toolHost.tool.transform((editor) => {
          for (const name of ["read", "shell", "edit", "write", "glob", "grep", "webfetch"]) {
            editor.add({
              name,
              description: `Mock ${name} tool`,
              input: Schema.Struct({ target: Schema.optionalKey(Schema.String) }),
              output: Schema.String,
              options: { codemode: false },
              execute: () => Effect.succeed({ output: "ok" }),
            })
          }
        })
        yield* OpenCodeTools.Plugin.effect(yield* PluginHost.make(plugin, "opencode-tools"))
        yield* ChudRuntimePlugin.Plugin.effect(yield* PluginHost.make(plugin, "chud-runtime"))

        const reqService = yield* SessionModelRequest.Service.pipe(
          Effect.provide(SessionModelRequest.layer),
          Effect.provideService(SessionModelTransport.Service, transport),
          Effect.provideService(App.Service, App.make({ name: "chud", version: "0.2.0", channel: "local" })),
        )

        const tools = yield* registry.snapshot()
        const basePrompt = SessionSystemPrompt.make(tools.definitions.map((t) => t.name))
        expect(basePrompt).toContain("operating inside Chud Code")
        expect(basePrompt).not.toContain("running in OpenCode")

        // Verify subagent & opencode tools carry accurate descriptions
        const subagentModelDesc = SubagentTool.Input.fields.model.ast.annotations?.description
        expect(String(subagentModelDesc)).not.toContain("with the models tool,")
        expect(String(subagentModelDesc)).toContain("available model-search tool")

        const modelCases = [
          {
            label: "GPT-6 Luna (OpenAI Responses)",
            resolved: SessionRunnerModel.resolved(
              OpenAIResponses.route.model({ id: "gpt-6-luna", provider: "openai" }),
              { capabilities: { tools: true, input: ["text"], output: ["text"] }, cost: [], limit: { context: 256_000, output: 16_384 } },
            ),
            expectedName: "GPT-6 Luna",
            expectedProvider: "openai",
            expectedModelID: "gpt-6-luna",
          },
          {
            label: "GPT-6.2 Sol (OpenAI 6.2 optimizer)",
            resolved: SessionRunnerModel.resolved(
              OpenAIResponses.route.model({ id: "gpt-6.2-sol", provider: "openai" }),
              { capabilities: { tools: true, input: ["text"], output: ["text"] }, cost: [], limit: { context: 256_000, output: 16_384 } },
            ),
            expectedName: "GPT-6.2 Sol",
            expectedProvider: "openai",
            expectedModelID: "gpt-6.2-sol",
          },
          {
            label: "Claude Sonnet 4.5 (Anthropic Messages)",
            resolved: SessionRunnerModel.resolved(
              AnthropicMessages.route.model({ id: "claude-sonnet-4-5", provider: "anthropic" }),
              { capabilities: { tools: true, input: ["text"], output: ["text"] }, cost: [], limit: { context: 200_000, output: 16_384 } },
            ),
            expectedName: "Claude Sonnet 4.5",
            expectedProvider: "anthropic",
            expectedModelID: "claude-sonnet-4-5",
          },
          {
            label: "Gemini 2.5 Pro (Google Gemini)",
            resolved: SessionRunnerModel.resolved(
              OpenAIChat.route
                .with({ provider: "google", endpoint: { baseURL: "https://generativelanguage.googleapis.com/v1beta/openai" } })
                .model({ id: "gemini-2.5-pro" }),
              { capabilities: { tools: true, input: ["text"], output: ["text"] }, cost: [], limit: { context: 1_000_000, output: 16_384 } },
            ),
            expectedName: "Gemini 2.5 Pro",
            expectedProvider: "google",
            expectedModelID: "gemini-2.5-pro",
          },
          {
            label: "Trinity Large (Arcee optimizer)",
            resolved: SessionRunnerModel.resolved(
              OpenAIChat.route
                .with({ provider: "arcee", endpoint: { baseURL: "https://api.arcee.ai/v1" } })
                .model({ id: "trinity-large" }),
              { capabilities: { tools: true, input: ["text"], output: ["text"] }, cost: [], limit: { context: 128_000, output: 8_192 } },
            ),
            expectedName: "Trinity Large",
            expectedProvider: "arcee",
            expectedModelID: "trinity-large",
          },
          {
            label: "Qwen3 Coder 30B (Local llama.cpp OpenAI-compatible)",
            resolved: SessionRunnerModel.resolved(
              OpenAIChat.route
                .with({ provider: "llamacpp", endpoint: { baseURL: "http://127.0.0.1:8080/v1" } })
                .model({ id: "qwen3-coder-30b" }),
              { capabilities: { tools: true, input: ["text"], output: ["text"] }, cost: [], limit: { context: 32_768, output: 4_096 } },
            ),
            expectedName: "Qwen3 Coder 30B",
            expectedProvider: "llamacpp",
            expectedModelID: "qwen3-coder-30b",
          },
        ] as const

        for (const profile of ["classic", "lean", "experimental"] as const) {
          for (const item of modelCases) {
            const sess = makeSession(`ses_${profile}_${item.expectedProvider}_${item.expectedModelID.replace(/[^a-z0-9]/gi, "_")}`, profile)
            const initialInstructions: Instructions.Rendered[] = [
              { key: Instructions.Key.make("core/instructions"), text: "Project rule: keep edits minimal." },
            ]
            const prepared = yield* reqService.primary({
              session: sess,
              agent: Agent.ID.make("build"),
              model: item.resolved,
              system: [
                SystemPart.make(basePrompt),
                {
                  ...SystemPart.make(Instructions.join(initialInstructions)),
                  metadata: { experimental: { instructions: initialInstructions } },
                },
              ],
              messages: [Message.user("What environment are you running in, and what model are you?")],
              tools,
              inputTokens: { measured: 500, estimated: 500 },
            })

            const allSystemText = prepared.request.system.map((s) => s.text).join("\n\n")
            expect(allSystemText).toContain("operating inside Chud Code")
            expect(allSystemText).not.toContain("running in OpenCode")
            expect(allSystemText).not.toContain("You are opencode")
            // Preserves true underlying model identity
            expect(allSystemText).toContain(`# Your Model\n- Name: ${item.expectedName}\n- Provider ID: ${item.expectedProvider}\n- Model ID: ${item.expectedModelID}`)
            // Honest HTTP headers
            expect(prepared.request.http?.headers?.["User-Agent"]).toBe("chud/local/0.2.0/chud")
            expect(prepared.request.http?.headers?.["x-opencode-client"]).toBe("chud")
            if (item.expectedModelID === "trinity-large") {
              expect(allSystemText).toContain("and the subagent tool is available")
              expect(allSystemText).toContain("and the question tool is available")
            }
          }
        }

        // Verify Plan mode, Explore subagent, session continuation, and compaction
        const planInfo = yield* agents.get(Agent.ID.make("plan"))
        const planSelectedText =
          typeof planInfo?.instructions === "string"
            ? planInfo.instructions
            : (planInfo?.instructions?.selected ?? "")
        expect(planSelectedText).toContain("You are in Plan mode.")
        const planInstr: Instructions.Rendered[] = [
          { key: Instructions.Key.make("core/agent"), text: planSelectedText },
        ]
        const planPrepared = yield* reqService.primary({
          session: makeSession("ses_plan_mode", "lean"),
          agent: Agent.ID.make("plan"),
          model: modelCases[0].resolved,
          system: [
            SystemPart.make(basePrompt),
            { ...SystemPart.make(Instructions.join(planInstr)), metadata: { experimental: { instructions: planInstr } } },
          ],
          messages: [Message.user("Draft a plan")],
          tools,
          inputTokens: { measured: 400, estimated: 400 },
        })
        const planText = planPrepared.request.system.map((s) => s.text).join("\n\n")
        expect(planText).toContain("operating inside Chud Code")
        expect(planText).toContain("You are in Plan mode.")

        // Explore subagent preserves its specialist prompt while injecting true model identity and Chud headers
        const exploreInfo = yield* agents.get(Agent.ID.make("explore"))
        const explorePrepared = yield* reqService.primary({
          session: makeSession("ses_explore_child", "lean", { parentID: Session.ID.make("ses_parent") }),
          agent: Agent.ID.make("explore"),
          model: modelCases[0].resolved,
          system: [SystemPart.make(exploreInfo?.system ?? basePrompt)],
          messages: [Message.user("Search src/")],
          tools,
          inputTokens: { measured: 300, estimated: 300 },
        })
        expect(explorePrepared.request.system.map((s) => s.text).join("\n\n")).not.toContain("running in OpenCode")
        expect(explorePrepared.request.http?.headers?.["User-Agent"]).toBe("chud/local/0.2.0/chud")

        // Compaction & generate requests also carry Chud Code identity and true model identity
        const compacted = yield* reqService.compaction({
          session: makeSession("ses_compacted", "lean"),
          agent: Agent.ID.make("compaction"),
          model: modelCases[0].resolved,
          system: [SystemPart.make(basePrompt)],
          messages: [
            Message.user("Earlier conversation summary"),
            Message.user("Continue implementing feature"),
          ],
          inputTokens: { measured: 1_000, estimated: 1_000 },
        })
        const compactSystem = compacted.request.system.map((s) => s.text).join("\n\n")
        expect(compactSystem).toContain("operating inside Chud Code")
        expect(compactSystem).toContain("# Your Model\n- Name: GPT-6 Luna")
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Flag.testLayer(),
            Layer.succeed(
              Environment.Service,
              Environment.make(Environment.localID, Environment.makeMemoryDriver(), { local: true }),
            ),
          ),
        ),
      ),
  )
})

describe("Chud Code offline model catalog & skill resilience", () => {
  it.effect(
    "serves independent providers from bundled snapshot when remote catalog is unreachable and never advertises anomalyco/opencode issue reporting",
    () =>
      Effect.gen(function* () {
        const plugin = yield* Plugin.Service
        yield* ModelsDevPlugin.effect(yield* PluginHost.make(plugin, "models-dev"))
        yield* SkillPlugin.Plugin.effect(
          yield* PluginHost.make(plugin, "skills").pipe(
            Effect.provideService(
              Environment.Service,
              Environment.make(Environment.localID, Environment.makeMemoryDriver(), { local: true }),
            ),
          ),
        )

        const providers = yield* Provider.Service
        expect(yield* providers.get(Provider.ID.openai)).toBeDefined()
        expect(yield* providers.get(Provider.ID.anthropic)).toBeDefined()
        expect(yield* providers.get(Provider.ID.google)).toBeDefined()
        expect(yield* providers.get(Provider.ID.make("deepseek"))).toBeDefined()
        expect(yield* providers.get(Provider.ID.openrouter)).toBeDefined()
        expect(yield* providers.get(Provider.ID.opencode)).toBeUndefined()
        expect(yield* providers.get(Provider.ID.make("opencode-go"))).toBeUndefined()

        const skills = yield* Skill.Service
        const list = yield* skills.list()
        expect(list.some((s) => s.id === "chud-code" && s.name === "Chud Code")).toBe(true)
        expect(list.some((s) => s.id === "opencode")).toBe(false)
        const report = list.find((s) => s.id === "report")
        expect(report?.content).not.toContain("gh issue list --repo anomalyco/opencode")
        expect(report?.content).not.toContain("gh release view --repo anomalyco/opencode")
      }),
  )
})
