import { ChudRuntime } from "@opencode/schema/chud-runtime"
import { Effect } from "effect"
import { EOL } from "node:os"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"

export default Runtime.handler(Commands.commands.runtime.commands.profiles, (input) =>
  Effect.sync(() => {
    const resolution = ChudRuntime.resolve({ env: process.env[ChudRuntime.ENV] })
    const profiles = ChudRuntime.profileIDs.map((id) => ({ id, ...ChudRuntime.profiles[id] }))
    if (input.json) {
      process.stdout.write(JSON.stringify({ profiles, processDefault: resolution }, null, 2) + EOL)
      return
    }
    const lines = [
      ...profiles.map(
        (profile) => `${profile.id.padEnd(13)}${profile.experimental ? "[opt-in] " : ""}${profile.summary}`,
      ),
      "",
      `Default for a server started from this shell: ${resolution.id} (${resolution.source})` +
        (resolution.invalid ? `; ignored invalid ${ChudRuntime.ENV}=${resolution.invalid.value}` : ""),
      `Select per run with \`chud run --profile <id>\`, in the TUI with \`chud --profile <id>\` or \`/profile\` (stored in session metadata "${ChudRuntime.METADATA_KEY}"),`,
      `or set \`${ChudRuntime.ENV}=<id>\` as the server default.`,
    ]
    process.stdout.write(lines.join(EOL) + EOL)
  }),
)
