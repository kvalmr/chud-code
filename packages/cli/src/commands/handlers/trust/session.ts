import { Service } from "@opencode/client/effect/service"
import { WorkspaceTrust } from "@opencode/server/workspace-trust"
import { Effect } from "effect"
import { EOL } from "node:os"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { ServerConnection } from "../../../services/server-connection"
import { formatEvaluation, resolveExplicitServerFlag, resolveTargetDirectory } from "./shared"

export default Runtime.handler(Commands.commands.trust.commands.session, (input) =>
  Effect.gen(function* () {
    const directory = resolveTargetDirectory(input.directory)
    const explicitServer = yield* resolveExplicitServerFlag
    const server = yield* ServerConnection.resolve({ server: explicitServer, autostart: false })
    const headers = Service.headers(server.endpoint) ?? {}
    const response = yield* Effect.tryPromise(() =>
      fetch(`${server.endpoint.url.replace(/\/+$/, "")}/api/chud/workspace/trust`, {
        method: "POST",
        headers: {
          ...headers,
          "content-type": "application/json",
          "x-chud-operator": "1",
        },
        body: JSON.stringify({ action: "trust_session", directory }),
        signal: AbortSignal.timeout(10_000),
      }),
    )
    if (!response.ok) {
      return yield* Effect.fail(new Error(`Server rejected session workspace trust (HTTP ${response.status})`))
    }
    const payload = (yield* Effect.tryPromise(() => response.json())) as { data: WorkspaceTrust.Evaluation }
    process.stdout.write((input.json ? JSON.stringify(payload.data, null, 2) : formatEvaluation(payload.data)) + EOL)
  }),
)
