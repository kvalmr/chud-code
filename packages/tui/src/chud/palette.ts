import { RGBA } from "@opentui/core"
import { createMemo } from "solid-js"
import { useTheme, useThemes } from "../context/theme"
import { CHUD_DEFAULT_THEME, CHUD_PALETTE } from "./identity"

const chudArtwork = RGBA.fromHex(CHUD_PALETTE.artwork)
const chudPermission = RGBA.fromHex(CHUD_PALETTE.permissionAccent)

/**
 * Resolves Chud-specific signature colors while gracefully adapting to
 * whatever theme the user selects via `/themes`.
 */
export function useChudColors() {
  const theme = useTheme()
  const themes = useThemes()

  return createMemo(() => {
    const isChud = themes.selected === CHUD_DEFAULT_THEME
    return {
      artwork: isChud ? chudArtwork : theme.text.action.primary.selected,
      permissionBypass: isChud ? chudPermission : theme.text.feedback.error.base,
      border: theme.border.base,
      primary: theme.text.base,
      secondary: theme.text.muted,
      muted: theme.text.faint ?? theme.text.muted,
    }
  })
}
