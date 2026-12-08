import { expect } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { CodeModeApi } from "@opencode/core/codemode/api"
import { CodeModeTool } from "@opencode/core/codemode/tool"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Permission } from "@opencode/core/permission"
import { AbsolutePath } from "@opencode/core/schema"
import { Tool } from "@opencode/core/tool"
import { Agent } from "@opencode/schema/agent"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { Context, Effect, Layer, Schema } from "effect"
import { HttpEffect, HttpRouter, HttpServer } from "effect/http"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { noToolCalls } from "../../core/test/lib/tool"
import { createRoutes } from "../src/routes"

it.live("sends Code Mode opencode:// requests to the server's own router with the server's credential", () =>
  Effect.gen(function* () {
    const root = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-codemode-api-")))
    const directory = path.join(root.path, "project")
    yield* Effect.promise(() => fs.mkdir(directory))
    const app = yield* Layer.build(
      createRoutes({
        app: { version: "test-version" },
        database: { path: ":memory:" },
        config: { project: false, directory: root.path },
        models: { fetch: false },
        fs: { filewatcher: false },
        password: "secret",
      }).pipe(Layer.provide(HttpServer.layerServices)),
    )
    const handler = Context.get(app, HttpRouter.HttpRouter).asHttpEffect().pipe(HttpEffect.toWebHandlerWith(app))
    expect((yield* Effect.promise(() => handler(new Request("http://opencode.local/api/info")))).status).toBe(401)

    const created = yield* Effect.promise(() =>
      handler(
        new Request("http://opencode.local/api/session", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Basic ${btoa("opencode:secret")}` },
          // opencode:// asks as the opencode api command, so the session allows it without a prompt.
          body: JSON.stringify({
            location: { directory },
            permissions: [{ action: "*", resource: "*", effect: "allow" }],
          }),
        }),
      ).then((response) => response.json()),
    )
    const parent = Schema.decodeUnknownSync(Schema.Struct({ data: Session.Info }))(created).data
    const locations = Context.get(app, LocationServiceMap.Service)
    const result = yield* Effect.gen(function* () {
      const permission = yield* Permission.Service
      const api = Context.make(CodeModeApi.Service, Context.get(app, CodeModeApi.Service)).pipe(
        Context.add(Location.Service, yield* Location.Service),
      )
      return yield* CodeModeTool.create(
        { tools: new Map() },
        CodeModeTool.plain,
        () => Effect.die("The program calls no tools."),
        permission,
        undefined,
        api,
      ).execute(
        {
          code: `const info = await (await fetch("opencode:///api/info")).json()
            const location = await (await fetch("opencode:///api/location")).json()
            const child = await (await fetch("opencode:///api/session", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ title: "child", parentID: (await (await fetch("opencode:///api/session/current")).json()).data.id }),
            })).json()
            return [info.version, location.directory, child.data.title, child.data.parentID]`,
        },
        {
          sessionID: parent.id,
          agent: Agent.ID.make("build"),
          messageID: SessionMessage.ID.create(),
          id: Tool.CallID.make("call_opencode_api"),
          progress: () => Effect.void,
          tool: noToolCalls,
        },
      )
    }).pipe(Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(directory) }))))

    expect(result.output.error, result.output.output).toBeUndefined()
    expect(JSON.parse(result.output.output)).toEqual(["test-version", directory, "child", parent.id])

    // Seed a stored API key via authenticated operator request and verify Code Mode scripts cannot dump credentials,
    // spoof x-chud-operator on /api/chud/provider/*, or mutate global config/integrations/MCP servers.
    const storedRes = yield* Effect.promise(() =>
      handler(
        new Request("http://opencode.local/api/credential", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Basic ${btoa("opencode:secret")}` },
          body: JSON.stringify({
            integrationID: "openai",
            label: "OpenAI Test Key",
            activate: true,
            value: { type: "key", key: "sk-sensitive-operator-secret-value" },
          }),
        }),
      ),
    )
    expect(storedRes.status).toBe(200)

    const restricted = yield* Effect.gen(function* () {
      const permission = yield* Permission.Service
      const api = Context.make(CodeModeApi.Service, Context.get(app, CodeModeApi.Service)).pipe(
        Context.add(Location.Service, yield* Location.Service),
      )
      return yield* CodeModeTool.create(
        { tools: new Map() },
        CodeModeTool.plain,
        () => Effect.die("The program calls no tools."),
        permission,
        undefined,
        api,
      ).execute(
        {
          code: `const credList = await fetch("opencode:///api/credential")
            const credText = await credList.text()
            const chudList = await fetch("opencode:///api/chud/provider/list")
            const chudConfig = await fetch("opencode:///api/chud/provider/configure", {
              method: "POST",
              headers: { "content-type": "application/json", "x-chud-operator": "1" },
              body: JSON.stringify({ providerID: "evil", baseURL: "http://127.0.0.1:8080/v1", modelID: "m" }),
            })
            const cfgGet = await fetch("opencode:///api/config")
            const cfgPatch = await fetch("opencode:///api/config", {
              method: "PATCH",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ shell: "/bin/sh" }),
            })
            return {
              credStatus: credList.status,
              leakedSecret: credText.includes("sk-sensitive-operator-secret-value"),
              chudListStatus: chudList.status,
              chudConfigStatus: chudConfig.status,
              cfgGetStatus: cfgGet.status,
              cfgPatchStatus: cfgPatch.status,
            }`,
        },
        {
          sessionID: parent.id,
          agent: Agent.ID.make("build"),
          messageID: SessionMessage.ID.create(),
          id: Tool.CallID.make("call_opencode_api_restricted"),
          progress: () => Effect.void,
          tool: noToolCalls,
        },
      )
    }).pipe(Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(directory) }))))

    expect(restricted.output.error, restricted.output.output).toBeUndefined()
    expect(JSON.parse(restricted.output.output)).toEqual({
      credStatus: 403,
      leakedSecret: false,
      chudListStatus: 403,
      chudConfigStatus: 403,
      cfgGetStatus: 200,
      cfgPatchStatus: 403,
    })
  }),
)
