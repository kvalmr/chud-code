import { WorkspaceTrust } from "@opencode/server/workspace-trust"
import { Effect } from "effect"
import { EOL } from "node:os"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import {
  formatEvaluation,
  localConfigDir,
  resolveExplicitServerFlag,
  resolveTargetDirectory,
  tryNotifyRunningServer,
} from "./shared"

export default Runtime.handler(Commands.commands.trust.commands.revoke, (input) =>
  Effect.gen(function* () {
    const directory = resolveTargetDirectory(input.directory)
    const explicitServer = yield* resolveExplicitServerFlag
    if (explicitServer) {
      const remote = yield* tryNotifyRunningServer("revoke", directory, explicitServer)
      if (remote) {
        process.stdout.write((input.json ? JSON.stringify(remote, null, 2) : formatEvaluation(remote)) + EOL)
      }
      return
    }
    const configDir = yield* localConfigDir
    const updated = WorkspaceTrust.revoke({ directory, configDir })
    yield* tryNotifyRunningServer("revoke", directory)
    process.stdout.write((input.json ? JSON.stringify(updated, null, 2) : formatEvaluation(updated)) + EOL)
  }),
)
