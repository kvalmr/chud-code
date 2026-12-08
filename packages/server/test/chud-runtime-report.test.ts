import { expect } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { ChudRuntime } from "@opencode/schema/chud-runtime"
import { Session } from "@opencode/schema/session"
import { Effect, Schema } from "effect"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

const baseOptions = {
  app: { version: "0.2.0" },
  database: { path: ":memory:" },
  config: { project: false },
  models: { fetch: false },
  fs: { filewatcher: false },
} as const

const basicAuth = (password: string) => `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`

it.live("GET /api/chud/runtime/report/:sessionID enforces Basic auth, returns 404 for unknown sessions, and folds journal telemetry", () =>
  Effect.gen(function* () {
    const scratch = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("chud-report-route-")))
    const directory = path.join(scratch.path, "repo")
    const journalDir = path.join(scratch.path, "runtime-journal")
    yield* Effect.promise(() => fs.mkdir(directory, { recursive: true }))
    yield* Effect.promise(() => fs.mkdir(journalDir, { recursive: true }))

    const prevJournalDir = process.env.CHUD_RUNTIME_DIR
    process.env.CHUD_RUNTIME_DIR = journalDir
    try {
      const handler = yield* ServerFetch.make({
        ...baseOptions,
        password: "chud-secret-password",
        config: { directory: scratch.path, project: false },
      })

      // 1. Unauthenticated request must be rejected with 401.
      const unauth = yield* Effect.promise(() =>
        handler(new Request("http://opencode.local/api/chud/runtime/report/ses_missing")),
      )
      expect(unauth.status).toBe(401)

      // 2. Wrong password must be rejected with 401.
      const wrongAuth = yield* Effect.promise(() =>
        handler(
          new Request("http://opencode.local/api/chud/runtime/report/ses_missing", {
            headers: { authorization: basicAuth("wrong-password") },
          }),
        ),
      )
      expect(wrongAuth.status).toBe(401)

      // 3. Authenticated request for nonexistent session returns 404 SessionNotFoundError.
      const missing = yield* Effect.promise(() =>
        handler(
          new Request("http://opencode.local/api/chud/runtime/report/ses_missing", {
            headers: { authorization: basicAuth("chud-secret-password") },
          }),
        ),
      )
      expect(missing.status).toBe(404)
      const missingBody = (yield* Effect.promise(() => missing.json())) as { _tag?: string }
      expect(missingBody._tag).toBe("SessionNotFoundError")

      // 4. Create a real session with metadata `chud.profile = "lean"` and write a content-free journal record.
      const createdRes = yield* Effect.promise(() =>
        handler(
          new Request("http://opencode.local/api/session", {
            method: "POST",
            headers: {
              authorization: basicAuth("chud-secret-password"),
              "content-type": "application/json",
            },
            body: JSON.stringify({
              location: { directory },
              metadata: { [ChudRuntime.METADATA_KEY]: "lean" },
            }),
          }),
        ),
      )
      expect(createdRes.status).toBe(200)
      const session = Schema.decodeUnknownSync(Schema.Struct({ data: Session.Info }))(
        yield* Effect.promise(() => createdRes.json()),
      ).data

      const baseline = ChudRuntime.composition({ system: 8000, tools: 8000, history: 80, toolResults: 0 }, 12, 1)
      const sent = ChudRuntime.composition({ system: 3200, tools: 4000, history: 80, toolResults: 0 }, 7, 1)
      const journalRecord: ChudRuntime.RequestRecord = {
        v: 1,
        type: "request",
        requestID: "req_remote_1",
        at: 1_000,
        sessionID: session.id,
        agent: "build",
        model: { providerID: "mock", id: "qwen3" },
        profile: "lean",
        requestedProfile: "lean",
        profileSource: "session",
        estimateMethod: "chars/4",
        baseline,
        sent,
        tools: {
          offered: ["read", "edit", "shell", "chud_tools"],
          deferred: ["webfetch", "subagent"],
          activated: [],
          unknownActivations: [],
        },
        instructions: { dropped: ["core/codemode"], kept: true },
        elided: { results: 0, chars: 0 },
      }
      yield* Effect.promise(() =>
        fs.writeFile(path.join(journalDir, `${session.id}.jsonl`), JSON.stringify(journalRecord) + "\n", "utf8"),
      )

      const okRes = yield* Effect.promise(() =>
        handler(
          new Request(`http://opencode.local/api/chud/runtime/report/${session.id}`, {
            headers: { authorization: basicAuth("chud-secret-password") },
          }),
        ),
      )
      expect(okRes.status).toBe(200)
      const payload = (yield* Effect.promise(() => okRes.json())) as { data: ChudRuntime.Report }
      expect(payload.data.sessionID).toBe(session.id)
      expect(payload.data.configuredProfile).toBe("lean")
      expect(payload.data.profiles).toEqual(["lean"])
      expect(payload.data.estimated?.requests).toBe(1)
      expect(payload.data.estimated?.deferredTools).toEqual(["subagent", "webfetch"])
      expect(payload.data.estimated?.mean.total).toBeLessThan(payload.data.estimated?.baselineMean.total ?? 0)
    } finally {
      if (prevJournalDir === undefined) delete process.env.CHUD_RUNTIME_DIR
      else process.env.CHUD_RUNTIME_DIR = prevJournalDir
    }
  }),
)
