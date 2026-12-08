import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { Command } from "@opencode/core/command"
import { Bus } from "@opencode/core/bus"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Location } from "@opencode/core/location"
import { Mcp } from "@opencode/core/mcp/index"
import { ChudCommandPlugin } from "@opencode/core/plugin/chud"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/schema/session"
import { SessionInbox } from "@opencode/schema/session-inbox"
import { SessionMessage } from "@opencode/schema/session-message"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { DateTime } from "effect"
import { emptyMcpLayer } from "../fixture/mcp"
import { location } from "../fixture/location"
import { testEffect } from "../lib/effect"
import { host } from "./host"
import PROMPT_COPE from "../../src/plugin/command/cope.txt"

const directory = AbsolutePath.make("/repo/packages/app")
const project = AbsolutePath.make("/repo")
const locationLayer = Layer.succeed(
  Location.Service,
  Location.Service.of(location({ directory }, { projectDirectory: project })),
)
const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Command.node, Mcp.node, Bus.node]), [
    Mcp.node.replace(emptyMcpLayer),
    Location.node.replace(locationLayer),
  ]),
)

describe("ChudCommandPlugin", () => {
  it.effect("dispatches diagnostics with literal arguments, attachments and delivery mode", () =>
    Effect.gen(function* () {
      const command = yield* Command.Service
      const prompts: { text: string; files?: readonly { readonly uri: string }[]; delivery?: "steer" | "queue" }[] = []
      yield* ChudCommandPlugin.Plugin.effect(
        host({
          command: {
            list: () => Effect.die("unused command.list"),
            transform: command.transform,
            reload: command.reload,
          },
          session: {
            prompt: (input) =>
              Effect.sync(() => {
                prompts.push({ text: input.text, files: input.files, delivery: input.delivery })
                return SessionInbox.User.make({
                  id: SessionMessage.ID.make("msg_cope"),
                  sessionID: input.sessionID,
                  time: { created: DateTime.makeUnsafe(0) },
                  type: "user",
                  payload: { text: input.text },
                  delivery: input.delivery ?? "steer",
                })
              }),
          },
        }),
      ).pipe(
        Effect.provideService(
          Location.Service,
          Location.Service.of(location({ directory }, { projectDirectory: project })),
        ),
      )
      const text = "build failed: $& $$ $` $'"
      for (const args of [text, "   "]) {
        yield* command.execute({
          name: "cope",
          invocation: {
            sessionID: Session.ID.make("ses_cope"),
            prompt: { text: args, files: [{ uri: "file:///tmp/error.txt" }] },
            delivery: "queue",
          },
        })
      }
      expect(prompts).toEqual(
        [text, "(No explicit error pasted; inspect repository status and reproduce the latest failure.)"].map(
          (args) => ({
            text: PROMPT_COPE.replaceAll("$ARGUMENTS", () => args),
            files: [{ uri: "file:///tmp/error.txt" }],
            delivery: "queue",
          }),
        ),
      )
      expect(prompts[0]?.text).toContain("If you are in read-only Plan mode")
    }),
  )
})
