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

export default Runtime.handler(Commands.commands.trust.commands.allow, (input) =>
  Effect.gen(function* () {
    const directory = resolveTargetDirectory(input.directory)
    const explicitServer = yield* resolveExplicitServerFlag
    if (explicitServer) {
      const remote = yield* tryNotifyRunningServer("trust_persistent", directory, explicitServer)
      if (remote) {
        process.stdout.write((input.json ? JSON.stringify(remote, null, 2) : formatEvaluation(remote)) + EOL)
      }
      return
    }
    const configDir = yield* localConfigDir
    const updated = WorkspaceTrust.grantPersistent({ directory, configDir })
    yield* tryNotifyRunningServer("trust_persistent", directory)
    process.stdout.write((input.json ? JSON.stringify(updated, null, 2) : formatEvaluation(updated)) + EOL)
  }),
)
