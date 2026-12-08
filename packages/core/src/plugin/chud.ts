export * as ChudCommandPlugin from "./chud.js"

import { define } from "@opencode/plugin/effect/plugin"
import { Effect } from "effect"
import { Location } from "../location.js"
import PROMPT_COPE from "./command/cope.txt"

export const Plugin = define({
  id: "chud.command",
  effect: Effect.fn(function* (ctx) {
    const location = yield* Location.Service
    yield* ctx.command.transform((editor) => {
      editor.add({
        name: "cope",
        description: "diagnose failing builds, tests, or implementation attempts",
        execute: (input) =>
          ctx.session
            .prompt({
              ...input.prompt,
              sessionID: input.sessionID,
              text: renderTemplate(PROMPT_COPE.replace("${path}", location.project.directory), input.prompt.text),
              delivery: input.delivery,
            })
            .pipe(Effect.asVoid),
      })
    })
  }),
})

function renderTemplate(template: string, input: string) {
  const value = input.trim()
  const replacement = value || "(No explicit error pasted; inspect repository status and reproduce the latest failure.)"
  return template.replaceAll("$ARGUMENTS", () => replacement)
}
