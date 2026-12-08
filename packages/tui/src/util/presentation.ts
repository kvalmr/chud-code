import { CHUD_APP_NAME, CHUD_CLI_NAME, CHUD_PRIMARY_TAGLINE } from "../chud/identity"

const reset = "\x1b[0m"
const bold = "\x1b[1m"
const dim = "\x1b[90m"
const amber = "\x1b[38;2;255;155;41m"

function banner(pad = "") {
  return [
    `${pad}${amber}${bold}${CHUD_APP_NAME}${reset} ${dim}— ${CHUD_PRIMARY_TAGLINE}${reset}`,
  ]
}

export type SessionEpilogue = { readonly title: string; readonly sessionID?: string }

// Printed after the TUI closes.
export function epilogue(input: { readonly session?: SessionEpilogue; readonly updatedVersion?: string }) {
  if (!input.session && !input.updatedVersion) return
  const row = (label: string, value: string) => `  ${dim}${label.padEnd(10, " ")}${reset}${bold}${value}${reset}`
  return [
    ...banner("  "),
    "",
    ...(input.updatedVersion
      ? [`  ${dim}Run ${reset}${bold}${CHUD_CLI_NAME}${reset}${dim} to use ${reset}${bold}${input.updatedVersion}${reset}`, ""]
      : []),
    ...(input.session
      ? [row("Session", input.session.title), row("Continue", `${CHUD_CLI_NAME} -s ${input.session.sessionID}`), ""]
      : []),
  ].join("\n")
}
