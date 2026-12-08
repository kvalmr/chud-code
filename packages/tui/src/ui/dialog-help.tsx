import { TextAttributes } from "@opentui/core"
import { CHUD_APP_NAME, CHUD_PRIMARY_TAGLINE } from "../chud/identity"
import { useChudColors } from "../chud/palette"
import { Keymap } from "../context/keymap"
import { useTheme } from "../context/theme"
import { DialogHeader, DialogLayout, useDialog } from "./dialog"

export function DialogHelp() {
  const dialog = useDialog()
  const theme = useTheme().surface("dialog")
  const chudColors = useChudColors()
  const shortcuts = Keymap.useShortcuts()

  Keymap.createLayer(() => ({
    mode: "modal",
    commands: [
      { bind: "return", title: "Close help", group: "Dialog", run: () => dialog.clear() },
      { bind: "escape", title: "Close help", group: "Dialog", run: () => dialog.clear() },
    ],
  }))

  return (
    <DialogLayout
      header={<DialogHeader title={`${CHUD_APP_NAME} Help`} description={CHUD_PRIMARY_TAGLINE} closeLabel="esc/enter" />}
      footer={{ actions: { primary: [{ title: "ok", key: "enter", onTrigger: () => dialog.clear() }] } }}
      legacyFooter={
        <box flexDirection="row" justifyContent="flex-end">
          <box
            paddingLeft={3}
            paddingRight={3}
            backgroundColor={theme.background.action.primary.focused}
            onMouseUp={() => dialog.clear()}
          >
            <text fg={theme.text.action.primary.focused}>ok</text>
          </box>
        </box>
      }
    >
      <box flexDirection="column" gap={1}>
        <text fg={theme.text.base} wrapMode="word">
          Press <span style={{ fg: chudColors().artwork, attributes: TextAttributes.BOLD }}>{shortcuts.get("command.palette.show")}</span> to open the command palette, or <span style={{ fg: chudColors().artwork, attributes: TextAttributes.BOLD }}>{shortcuts.get("agent.cycle")}</span> to cycle agents (Build / Plan).
        </text>
        <box flexDirection="column">
          <text fg={theme.text.muted} attributes={TextAttributes.BOLD}>
            Chud Commands
          </text>
          <text fg={theme.text.muted}>  /profile               Switch runtime profile (Classic / Lean / Experimental)</text>
          <text fg={theme.text.muted}>  /chud                  Version, model, provider, profile & paths diagnostics</text>
          <text fg={theme.text.muted}>  /chudmeter             Context utilization, runtime telemetry & session cost</text>
          <text fg={theme.text.muted}>  /cope [error]          Diagnose failing builds, tests, or broken code</text>
          <text fg={theme.text.muted}>  /nothingeverhappens    Switch to read-only Plan mode</text>
          <text fg={theme.text.muted}>  /itssoover             Safely interrupt the active generation</text>
          <text fg={theme.text.muted}>  /wereback              Open or resume an existing session</text>
        </box>
      </box>
    </DialogLayout>
  )
}
