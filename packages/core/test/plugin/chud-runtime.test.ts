import { afterEach, beforeEach, describe, expect } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Message, SystemPart, ToolCallPart } from "@opencode/ai/effect"
import { OpenAIChat } from "@opencode/ai/internal/protocols"
import { Agent } from "@opencode/schema/agent"
import { ChudRuntime } from "@opencode/schema/chud-runtime"
import { Money } from "@opencode/schema/money"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { Location } from "@opencode/core/location"
import { Instructions } from "@opencode/core/instructions/index"
import { Permission } from "@opencode/core/permission"
import { PermissionPolicy } from "@opencode/core/permission/policy"
import { Plugin } from "@opencode/core/plugin"
import { ChudRuntimePlugin } from "@opencode/core/plugin/chud-runtime"
import { PluginHost } from "@opencode/core/plugin/host"
import { Project } from "@opencode/core/project"
import { AbsolutePath } from "@opencode/core/schema"
import { Session as CoreSession } from "@opencode/core/session"
import { SessionModelRequest } from "@opencode/core/session/model-request"
import { SessionModelTransport } from "@opencode/core/session/model-transport"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { Tool } from "@opencode/core/tool"
import { DateTime, Effect, Exit, Schema } from "effect"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "./fixture"

const it = testEffect(PluginTestLayer)

const session = Session.Info.make({
  id: Session.ID.make("ses_chud_runtime"),
  projectID: Project.ID.global,
  cost: Money.USD.zero,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: DateTime.makeUnsafe(0), updated: DateTime.makeUnsafe(0) },
  location: Location.Ref.make({ directory: AbsolutePath.make("/project") }),
})
const model = SessionRunnerModel.resolved(OpenAIChat.route.model({ id: "chud-mock-1", provider: "mock-lab" }), {
  capabilities: { tools: true, input: ["text"], output: ["text"] },
  cost: [],
  limit: { context: 128_000, output: 8_192 },
})
const transport = SessionModelTransport.Service.of({
  bind: () => ({ execute: () => Effect.die("unused WebSocket execution") }),
  close: () => Effect.void,
  closeAll: Effect.void,
})
const instructions: Instructions.Rendered[] = [
  { key: Instructions.Key.make("core/codemode"), text: "# Code Mode\nCATALOG" },
  { key: Instructions.Key.make("core/instructions"), text: "PROJECT_RULE: run tests before committing." },
  { key: Instructions.Key.make("core/agent"), text: "AGENT_RULE" },
]
const system = [
  SystemPart.make("BASE_PROMPT"),
  { ...SystemPart.make(Instructions.join(instructions)), metadata: { experimental: { instructions } } },
]

let journal: string
let previous: { profile?: string; dir?: string }
beforeEach(() => {
  journal = fs.mkdtempSync(path.join(os.tmpdir(), "chud-journal-"))
  previous = { profile: process.env.CHUD_PROFILE, dir: process.env.CHUD_RUNTIME_DIR }
  process.env.CHUD_RUNTIME_DIR = journal
})
afterEach(() => {
  for (const [key, value] of [
    ["CHUD_PROFILE", previous.profile],
    ["CHUD_RUNTIME_DIR", previous.dir],
  ] as const) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  fs.rmSync(journal, { recursive: true, force: true })
})

const records = (sessionID: string = session.id): ChudRuntime.RequestRecord[] =>
  fs
    .readFileSync(path.join(journal, `${sessionID}.jsonl`), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))

/** Registers fake read/webfetch tools and the Chud runtime plugin, then prepares one production primary request. */
const prepare = (input: {
  readonly profile?: string
  readonly sessionInfo?: Session.Info
  readonly messages?: ReadonlyArray<Message>
  readonly policy?: PermissionPolicy.Policy
  readonly systemOverride?: Array<SystemPart>
}) =>
  Effect.gen(function* () {
    if (input.profile === undefined) delete process.env.CHUD_PROFILE
    else process.env.CHUD_PROFILE = input.profile
    const targetSession = input.sessionInfo ?? session
    const plugins = yield* Plugin.Service
    const registry = yield* Tool.Service
    const executed: string[] = []
    yield* registry.transform((editor) => {
      for (const name of ["read", "webfetch"])
        editor.add({
          name,
          description: `${name} things.`,
          input: Schema.Struct({ path: Schema.String }),
          output: Schema.String,
          options: { codemode: false },
          execute: () =>
            Effect.sync(() => {
              executed.push(name)
              return { output: name }
            }),
        })
    })
    yield* ChudRuntimePlugin.Plugin.effect(yield* PluginHost.make(plugins, "test"))
    const tools = yield* registry.snapshot(input.policy)
    const requests = yield* SessionModelRequest.Service.pipe(Effect.provide(SessionModelRequest.layer))
    const prepared = yield* requests.primary({
      session: targetSession,
      agent: Agent.ID.make("build"),
      model,
      tools,
      system: input.systemOverride ?? [...system],
      messages: [Message.user("SECRET_PROMPT_TEXT"), ...(input.messages ?? [])],
    })
    const call = (name: string, args: unknown = { path: "a.ts" }) =>
      prepared
        .executeTool({
          sessionID: targetSession.id,
          agent: Agent.ID.make("build"),
          messageID: SessionMessage.ID.make("msg_chud"),
          call: ToolCallPart.make({ id: `call_${name}`, name, input: args }),
        })
        .pipe(Effect.exit)
    const names = prepared.request.tools.map((tool) => tool.name).sort()
    const text = prepared.request.system.map((part) => part.text).join("\n")
    return { names, text, call, executed, requestTools: prepared.request.tools }
  }).pipe(Effect.provideService(SessionModelTransport.Service, transport))

describe("ChudRuntimePlugin through SessionModelRequest", () => {
  it.effect("classic sends the inherited request and does not offer Chud's tool", () =>
    Effect.gen(function* () {
      const out = yield* prepare({})
      expect(out.names).toEqual(["execute", "read", "webfetch"])
      expect(out.text).toContain("CATALOG")
      expect(Exit.isSuccess(yield* out.call("webfetch"))).toBe(true)
      expect(Exit.isFailure(yield* out.call(ChudRuntime.ACTIVATION_TOOL))).toBe(true)
      const [record] = records()
      expect(record?.profile).toBe("classic")
      expect(record?.requestedProfile).toBe("classic")
      expect(record?.profileSource).toBe("default")
      expect(record?.sent).toEqual(record?.baseline)
    }),
  )

  it.effect("lean defers tools in the real request and keeps compact chud_tools schema", () =>
    Effect.gen(function* () {
      const out = yield* prepare({ profile: "lean" })
      expect(out.names).toEqual([ChudRuntime.ACTIVATION_TOOL, "read"])
      expect(out.text).not.toContain("CATALOG")
      expect(out.text).toContain("PROJECT_RULE: run tests before committing.")
      expect(out.text).toContain("AGENT_RULE")
      expect(out.text).toContain("- webfetch: webfetch things.")
      const activationTool = out.requestTools.find((t) => t.name === ChudRuntime.ACTIVATION_TOOL)
      expect(JSON.stringify(activationTool)).not.toContain('"recall"')
      const rejected = yield* out.call("webfetch")
      expect(Exit.isFailure(rejected)).toBe(true)
      expect(String(Exit.isFailure(rejected) ? rejected.cause : "")).toContain("not available for this request")
      expect(Exit.isSuccess(yield* out.call("read"))).toBe(true)
      expect(out.executed).toEqual(["read"])
      const [record] = records()
      expect(record?.profile).toBe("lean")
      expect([...(record?.tools.deferred ?? [])].sort()).toEqual(["execute", "webfetch"])
      expect(record?.instructions.dropped).toEqual(["core/codemode"])
      expect(record!.sent.tokens.total).toBeLessThan(record!.baseline.tokens.total)
    }),
  )

  it.effect("experimental exposes recall on chud_tools consistently across requests", () =>
    Effect.gen(function* () {
      const out = yield* prepare({ profile: "experimental" })
      const activationTool = out.requestTools.find((t) => t.name === ChudRuntime.ACTIVATION_TOOL)
      expect(JSON.stringify(activationTool)).toContain('"recall"')
      expect(JSON.stringify(activationTool)).toContain('"enable"')
    }),
  )

  it.effect("an enabled tool becomes callable; a permission-denied tool stays unavailable", () =>
    Effect.gen(function* () {
      const activation = [
        Message.assistant([
          ToolCallPart.make({ id: "c1", name: ChudRuntime.ACTIVATION_TOOL, input: { enable: ["webfetch"] } }),
        ]),
        Message.tool({ id: "c1", name: ChudRuntime.ACTIVATION_TOOL, result: "ok", resultType: "text" }),
      ]
      const enabled = yield* prepare({ profile: "lean", messages: activation })
      expect(enabled.names).toContain("webfetch")
      expect(Exit.isSuccess(yield* enabled.call("webfetch"))).toBe(true)

      const denied = yield* prepare({
        profile: "lean",
        messages: activation,
        policy: PermissionPolicy.fromRules([{ action: "webfetch", resource: "*", effect: "deny" }]),
      })
      expect(denied.names).not.toContain("webfetch")
      expect(Exit.isFailure(yield* denied.call("webfetch"))).toBe(true)
    }),
  )

  it.effect("persists enabled tools in session metadata across compaction and isolates child subagents", () =>
    Effect.gen(function* () {
      const sessions = yield* CoreSession.Service
      const dir = yield* Effect.sync(() => fs.mkdtempSync(path.join(os.tmpdir(), "chud-persist-proj-")))
      try {
        const created = yield* sessions.create({
          location: Location.Ref.make({ directory: AbsolutePath.make(dir) }),
          metadata: { [ChudRuntime.METADATA_KEY]: "lean" },
        })
        const first = yield* prepare({ sessionInfo: created })
        expect(first.names).toEqual([ChudRuntime.ACTIVATION_TOOL, "read"])

        // Execute chud_tools against the persisted session.
        const enableExit = yield* first.call(ChudRuntime.ACTIVATION_TOOL, { enable: ["webfetch"] })
        expect(Exit.isSuccess(enableExit)).toBe(true)

        // Simulate post-compaction: transcript has no chud_tools call, but session metadata retains it.
        const updated = yield* sessions.get(created.id)
        const postCompaction = yield* prepare({
          sessionInfo: updated,
          messages: [Message.user("<conversation-checkpoint>compacted</conversation-checkpoint>")],
        })
        expect(postCompaction.names).toContain("webfetch")
        const recs = records(created.id)
        expect(recs.at(-1)?.tools.restored).toEqual(["webfetch"])

        // A child subagent inherits `chud.profile` ("lean"), NOT the parent's `chud.tools` activations.
        const child = yield* sessions.create({ parentID: created.id, title: "subagent" })
        expect(child.metadata?.[ChudRuntime.METADATA_KEY]).toBe("lean")
        const childOut = yield* prepare({ sessionInfo: child })
        expect(childOut.names).toEqual([ChudRuntime.ACTIVATION_TOOL, "read"])
        expect(childOut.names).not.toContain("webfetch")
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    }),
  )

  it.effect("strategy failure falls back to classic, records requestID and sanitized reason, and never misattributes profile", () =>
    Effect.gen(function* () {
      // Craft a malformed SystemPart getter that throws a sensitive error inside strategy execution after baseline measurement.
      let reads = 0
      const poisoned = {
        type: "text" as const,
        text: "SAFE_TEXT",
        get metadata() {
          reads++
          if (reads >= 1) {
            throw new Error(
              "Boom reading /home/secretuser/.ssh/id_ed25519 with Bearer sk-secret_token_999999 at https://priv.corp/api?tok=1",
            )
          }
          return undefined
        },
      } as unknown as SystemPart

      const out = yield* prepare({ profile: "lean", systemOverride: [poisoned] })
      // Request fell back to Classic: all inherited tools offered, chud_tools removed.
      expect(out.names).toEqual(["execute", "read", "webfetch"])
      const [record] = records()
      expect(record?.profile).toBe("classic")
      expect(record?.requestedProfile).toBe("lean")
      expect(record?.requestID).toMatch(/^req_/)
      expect(record?.fallback?.requestedProfile).toBe("lean")
      expect(record?.fallback?.effectiveProfile).toBe("classic")
      expect(record?.fallback?.reason).toContain("<path>")
      expect(record?.fallback?.reason).not.toContain("secretuser")
      expect(record?.fallback?.reason).not.toContain("sk-secret")
      expect(record?.fallback?.reason).not.toContain("https://")
    }),
  )

  it.effect("an invalid profile falls back to classic and the journal holds no prompt text", () =>
    Effect.gen(function* () {
      const out = yield* prepare({ profile: "turbo" })
      expect(out.names).toEqual(["execute", "read", "webfetch"])
      const [record] = records()
      expect(record?.profile).toBe("classic")
      expect(record?.invalidProfile).toEqual({ source: "env", value: "turbo" })
      const raw = fs.readFileSync(path.join(journal, `${session.id}.jsonl`), "utf8")
      for (const secret of ["SECRET_PROMPT_TEXT", "PROJECT_RULE", "BASE_PROMPT", "CATALOG"])
        expect(raw).not.toContain(secret)
    }),
  )

  it.effect("the activation tool reports unknown names and changes nothing by itself", () =>
    Effect.gen(function* () {
      const out = yield* prepare({ profile: "lean" })
      const exit = yield* out.call(ChudRuntime.ACTIVATION_TOOL, { enable: ["webfetch", "nope"] })
      expect(Exit.isSuccess(exit)).toBe(true)
      const output = Exit.isSuccess(exit) ? JSON.stringify(exit.value) : ""
      expect(output).toContain("webfetch")
      expect(output).toContain("Unknown tool names: nope")
      expect(out.executed).toEqual([])
    }),
  )

  it.effect("experimental recall returns bounded slices, filters by query, isolates sessions, and enforces deny permissions", () =>
    Effect.gen(function* () {
      const baseSessions = yield* CoreSession.Service
      const dir = yield* Effect.sync(() => fs.mkdtempSync(path.join(os.tmpdir(), "chud-recall-proj-")))
      try {
        const sessionA = yield* baseSessions.create({
          location: Location.Ref.make({ directory: AbsolutePath.make(dir) }),
          metadata: { [ChudRuntime.METADATA_KEY]: "experimental" },
        })
        const sessionB = yield* baseSessions.create({
          location: Location.Ref.make({ directory: AbsolutePath.make(dir) }),
          metadata: { [ChudRuntime.METADATA_KEY]: "experimental" },
        })

        expect(sessionB.id).not.toBe(sessionA.id)
        const longBody = Array.from({ length: 400 }, (_, i) =>
          i === 150 ? `LINE_${i}: CRITICAL_BUILD_FAILURE needle here` : `LINE_${i}: ${"x".repeat(80)}`,
        ).join("\n")

        const makeHistory = (sid: Session.ID): SessionMessage.Info[] => [
          SessionMessage.Assistant.make({
            id: SessionMessage.ID.make(`msg_${sid}`),
            type: "assistant",
            agent: Agent.ID.make("build"),
            model: { providerID: model.ref.providerID, id: model.ref.id },
            content: [
              {
                type: "tool",
                id: sid === sessionA.id ? "call_hist_a" : "call_hist_b",
                name: "read",
                time: { created: DateTime.makeUnsafe(1), ran: DateTime.makeUnsafe(2), completed: DateTime.makeUnsafe(3) },
                state: {
                  status: "completed",
                  input: { filePath: "/repo/secret/build.log" },
                  content: [{ type: "text", text: longBody }],
                },
              },
            ],
            time: { created: DateTime.makeUnsafe(1), completed: DateTime.makeUnsafe(3) },
          }),
        ]

        const basePermission = yield* Permission.Service
        const wrappedSessions: CoreSession.Interface = {
          ...baseSessions,
          messages: (input) => Effect.succeed(makeHistory(input.sessionID)),
        }
        const wrappedPermission: Permission.Interface = {
          ...basePermission,
          assertNotDenied: (input) =>
            Effect.gen(function* () {
              const info = yield* baseSessions.get(input.sessionID)
              const rules = info.permissions ?? []
              const policy = PermissionPolicy.fromRules(rules)
              if (PermissionPolicy.evaluateAll(policy, input.action, input.resources) === "deny") {
                return yield* new Permission.BlockedError({
                  rules,
                  permission: input.action,
                  resources: [...input.resources],
                })
              }
            }),
        }

        const runWithWrapped = <A, E, R>(eff: Effect.Effect<A, E, R>) =>
          eff.pipe(
            Effect.provideService(CoreSession.Service, wrappedSessions),
            Effect.provideService(Permission.Service, wrappedPermission),
          )

        const expA = yield* runWithWrapped(prepare({ sessionInfo: sessionA }))

        // 1. Bounded slice recall with maxChars cap.
        const sliceExit = yield* expA.call(ChudRuntime.ACTIVATION_TOOL, {
          recall: { id: "call_hist_a", offset: 0, maxChars: 512 },
        })
        expect(Exit.isSuccess(sliceExit)).toBe(true)
        const sliceText = Exit.isSuccess(sliceExit) ? String(sliceExit.value.output ?? "") : ""
        expect(sliceText).toContain("chars 0..512")
        expect(sliceText.length).toBeLessThan(700)

        // 2. Substring query recall returns matching line with context.
        const queryExit = yield* expA.call(ChudRuntime.ACTIVATION_TOOL, {
          recall: { id: "call_hist_a", query: "CRITICAL_BUILD_FAILURE", maxChars: 1024 },
        })
        expect(Exit.isSuccess(queryExit)).toBe(true)
        const queryText = Exit.isSuccess(queryExit) ? String(queryExit.value.output ?? "") : ""
        expect(queryText).toContain("L151: LINE_150: CRITICAL_BUILD_FAILURE needle here")

        // 3. Cross-session isolation: sessionA cannot recall sessionB's call_hist_b.
        const crossExit = yield* expA.call(ChudRuntime.ACTIVATION_TOOL, {
          recall: { id: "call_hist_b" },
        })
        expect(Exit.isSuccess(crossExit)).toBe(true)
        const crossText = Exit.isSuccess(crossExit) ? String(crossExit.value.output ?? "") : ""
        expect(crossText).toContain('No completed tool output with id "call_hist_b" was found in this session.')

        // 4. Permission revalidation: once sessionA denies reading `/repo/secret/*`, recall is rejected!
        yield* baseSessions.setPermissions({
          sessionID: sessionA.id,
          permissions: [{ action: "read", resource: "/repo/secret/*", effect: "deny" }],
        })
        const deniedExit = yield* expA.call(ChudRuntime.ACTIVATION_TOOL, {
          recall: { id: "call_hist_a" },
        })
        expect(Exit.isFailure(deniedExit)).toBe(true)
        expect(String(Exit.isFailure(deniedExit) ? deniedExit.cause : "")).toContain("Permission denied")
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    }),
  )

  it.effect("experimental recall canonicalizes file paths, checks external_directory, and enforces patch and CodeMode nested denies", () =>
    Effect.gen(function* () {
      const baseSessions = yield* CoreSession.Service
      const loc = yield* Location.Service
      const sessionSec = yield* baseSessions.create({
        location: Location.Ref.make({ directory: loc.directory }),
        metadata: { [ChudRuntime.METADATA_KEY]: "experimental" },
      })

      const secHistory: SessionMessage.Info[] = [
        SessionMessage.Assistant.make({
          id: SessionMessage.ID.make("msg_sec_recall"),
          type: "assistant",
          agent: Agent.ID.make("build"),
          model: { providerID: model.ref.providerID, id: model.ref.id },
          content: [
            {
              type: "tool",
              id: "call_abs_env",
              name: "read",
              time: { created: DateTime.makeUnsafe(1), ran: DateTime.makeUnsafe(2), completed: DateTime.makeUnsafe(3) },
              state: {
                status: "completed",
                // Originally invoked with an absolute path inside loc.directory
                input: { filePath: path.join(loc.directory, ".env") },
                content: [{ type: "text", text: "API_TOKEN=shh" }],
              },
            },
            {
              type: "tool",
              id: "call_ext_file",
              name: "read",
              time: { created: DateTime.makeUnsafe(1), ran: DateTime.makeUnsafe(2), completed: DateTime.makeUnsafe(3) },
              state: {
                status: "completed",
                // Originally invoked with a relative traversal outside loc.directory
                input: { filePath: "../outside-vault/secret.txt" },
                content: [{ type: "text", text: "VAULT_DATA" }],
              },
            },
            {
              type: "tool",
              id: "call_patch_env",
              name: "patch",
              time: { created: DateTime.makeUnsafe(1), ran: DateTime.makeUnsafe(2), completed: DateTime.makeUnsafe(3) },
              state: {
                status: "completed",
                input: {
                  patchText: "*** Begin Patch\n*** Update File: .env\n@@\n-OLD=1\n+NEW=2\n*** End Patch",
                },
                content: [{ type: "text", text: "Updated .env" }],
              },
            },
            {
              type: "tool",
              id: "call_exec_nested",
              name: "execute",
              time: { created: DateTime.makeUnsafe(1), ran: DateTime.makeUnsafe(2), completed: DateTime.makeUnsafe(3) },
              state: {
                status: "completed",
                input: { code: 'return await tools.read({ filePath: ".env" })' },
                metadata: {
                  toolCalls: [{ tool: "read", status: "completed", input: { filePath: path.join(loc.directory, ".env") } }],
                },
                content: [{ type: "text", text: "API_TOKEN=shh" }],
              },
            },
            {
              type: "tool",
              id: "call_exec_bunfile",
              name: "execute",
              time: { created: DateTime.makeUnsafe(1), ran: DateTime.makeUnsafe(2), completed: DateTime.makeUnsafe(3) },
              state: {
                status: "completed",
                input: { code: 'return await Bun.file(".env").text()' },
                content: [{ type: "text", text: "API_TOKEN=shh" }],
              },
            },
          ],
          time: { created: DateTime.makeUnsafe(1), completed: DateTime.makeUnsafe(3) },
        }),
      ]

      const basePermission = yield* Permission.Service
      const wrappedSessions: CoreSession.Interface = {
        ...baseSessions,
        messages: () => Effect.succeed(secHistory),
      }
      const wrappedPermission: Permission.Interface = {
        ...basePermission,
        assertNotDenied: (input) =>
          Effect.gen(function* () {
            const info = yield* baseSessions.get(input.sessionID)
            const rules = info.permissions ?? []
            const policy = PermissionPolicy.fromRules(rules)
            if (PermissionPolicy.evaluateAll(policy, input.action, input.resources) === "deny") {
              return yield* new Permission.BlockedError({
                rules,
                permission: input.action,
                resources: [...input.resources],
              })
            }
          }),
      }

      const expSec = yield* prepare({ sessionInfo: sessionSec }).pipe(
        Effect.provideService(CoreSession.Service, wrappedSessions),
        Effect.provideService(Permission.Service, wrappedPermission),
      )

      // Deny relative `.env` and external directory `outside-vault`: all 5 recalls must be blocked!
      const outsideParent = path.resolve(loc.directory, "../outside-vault")
      yield* baseSessions.setPermissions({
        sessionID: sessionSec.id,
        permissions: [
          { action: "*", resource: "*", effect: "allow" },
          { action: "read", resource: ".env", effect: "deny" },
          { action: "external_directory", resource: `${outsideParent}/*`, effect: "deny" },
        ],
      })

      for (const blockedID of [
        "call_abs_env",
        "call_ext_file",
        "call_patch_env",
        "call_exec_nested",
        "call_exec_bunfile",
      ]) {
        const res = yield* expSec.call(ChudRuntime.ACTIVATION_TOOL, { recall: { id: blockedID } })
        expect(Exit.isFailure(res)).toBe(true)
        expect(String(Exit.isFailure(res) ? res.cause : "")).toContain("Permission denied")
      }
    }),
  )
})
