import { WorkspaceTrust } from "@opencode/server/workspace-trust"
import { Effect } from "effect"
import { EOL } from "node:os"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { fetchRemoteList, localConfigDir, resolveExplicitServerFlag } from "./shared"

export default Runtime.handler(Commands.commands.trust.commands.list, (input) =>
  Effect.gen(function* () {
    const explicitServer = yield* resolveExplicitServerFlag
    const data = explicitServer
      ? yield* fetchRemoteList(explicitServer)
      : WorkspaceTrust.listTrusted(yield* localConfigDir)
    if (input.json) {
      process.stdout.write(JSON.stringify(data, null, 2) + EOL)
      return
    }
    if (data.persisted.length === 0 && data.session.length === 0) {
      process.stdout.write("No trusted workspaces recorded (all workspaces default to restricted mode)." + EOL)
      return
    }
    const lines: string[] = []
    for (const item of data.persisted) {
      lines.push(`[trusted] ${item.path}  (sha256:${item.fingerprint.slice(0, 12)}…, trusted ${item.trustedAt})`)
    }
    for (const item of data.session) {
      lines.push(`[session] ${item.path}  (granted ${item.grantedAt})`)
    }
    process.stdout.write(lines.join(EOL) + EOL)
  }),
)
