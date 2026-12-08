import { Effect, Option } from "effect"
import { Commands } from "../commands"
import { Runtime } from "../../framework/runtime"
import { ServerConnection } from "../../services/server-connection"
import { Service } from "@opencode/client/effect/service"
import { applySessionTrustToServer } from "./trust/shared"

export default Runtime.handler(Commands.commands.run, (input) =>
  Effect.gen(function* () {
    if (input.trustWorkspace) {
      process.env.CHUD_WORKSPACE_TRUST = "session"
    }
    const sandbox = Option.getOrUndefined(input.sandbox)
    if (sandbox !== undefined) {
      process.env.CHUD_SANDBOX = sandbox
    }
    if (input.sandboxAllowNet) {
      process.env.CHUD_SANDBOX_NET = "host"
    }
    const { reportRunError, runNonInteractive } = yield* Effect.promise(() => import("../../run/run"))
    // A one-off run uses the background service when it is already up, but never leaves a new one running.
    const server = yield* ServerConnection.resolve({ autostart: false }).pipe(
      Effect.tapError((error) => Effect.logError("run could not resolve its server", { cause: error })),
      Effect.catch((error) => Effect.sync(() => reportRunError(input, error.message))),
    )
    if (!server) return
    if (input.trustWorkspace) {
      yield* Effect.tryPromise(() =>
        applySessionTrustToServer(server.endpoint.url, Service.headers(server.endpoint), process.cwd()),
      ).pipe(Effect.catch((error) => Effect.sync(() => reportRunError(input, error.message))))
    }
    // SIGINT and SIGTERM interrupt this fiber. Interruption waits for the run to cancel its Session and
    // jobs, so the private server and the process shut down only after that.
    yield* Effect.callback<void>((resume) => {
      const controller = new AbortController()
      const done = runNonInteractive(
        {
          server,
          message: [...input.message],
          continue: input.continue,
          session: Option.getOrUndefined(input.session),
          fork: input.fork,
          worktree: Option.getOrUndefined(input.worktree),
          model: Option.getOrUndefined(input.model),
          agent: Option.getOrUndefined(input.agent),
          profile: Option.getOrUndefined(input.profile),
          format: input.format,
          file: [...input.file],
          title: Option.getOrUndefined(input.title),
          archived: input.archived,
          thinking: input.thinking,
          auto: input.auto || input.yolo || input.dangerouslySkipPermissions,
        },
        controller.signal,
      ).then(() => resume(Effect.void))
      return Effect.promise(() => {
        controller.abort()
        return done
      })
    })
  }),
)
