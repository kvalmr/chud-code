import { WorkspaceTrust } from "@opencode/server/workspace-trust"
import { Effect } from "effect"
import { EOL } from "node:os"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import {
  fetchRemoteEvaluation,
  formatEvaluation,
  localConfigDir,
  resolveExplicitServerFlag,
  resolveTargetDirectory,
} from "./shared"

export default Runtime.handler(Commands.commands.trust.commands.status, (input) =>
  Effect.gen(function* () {
    const directory = resolveTargetDirectory(input.directory)
    const explicitServer = yield* resolveExplicitServerFlag
    const evaluation = explicitServer
      ? yield* fetchRemoteEvaluation(directory, explicitServer)
      : WorkspaceTrust.evaluateSync({ directory, configDir: yield* localConfigDir })
    process.stdout.write((input.json ? JSON.stringify(evaluation, null, 2) : formatEvaluation(evaluation)) + EOL)
  }),
)
