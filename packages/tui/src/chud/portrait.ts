// Generated deterministically by script/generate-chud-portrait.py.
// Do not edit dot rows by hand; run `python3 script/generate-chud-portrait.py` to regenerate.
//
// Asset provenance & redistribution notice:
// This character-cell Unicode Braille artwork is reconstructed from the Chud Code
// reference composition (a Wojak/Chud internet meme parody). The raw reference JPEG
// is intentionally NOT redistributed in this repository. Before commercial or broad
// trademarked redistribution, maintainers should verify artwork provenance or replace
// this module with an original commissioned Braille portrait via the generator script.

export type ChudPortraitVariantName = "full" | "compact" | "mini"

export interface ChudPortraitVariant {
  readonly name: ChudPortraitVariantName
  readonly width: number
  readonly height: number
  readonly lines: readonly string[]
}

export const CHUD_PORTRAIT: Readonly<Record<ChudPortraitVariantName, ChudPortraitVariant>> = {
  full: {
    name: "full",
    width: 29,
    height: 17,
    lines: [
    "⣿⣿⣿⣿⣿⣿⡟⠛⠋⠉⠉⠉⠉⠉⠉⠉⠉⠙⠛⠛⠻⠿⠿⠿⢿⣿⣿⣿⣿",
    "⣿⣿⣿⡟⠉⠀⠀⢀⣀⣀⣀⣤⣤⣤⣤⣤⣤⣀⣀⣀⣀⡀⠀⠀⠀⠀⢹⣿⣿",
    "⣿⣿⣿⡇⠀⣠⣶⣿⣿⣿⣿⣿⡿⣿⣿⣿⣿⣿⣿⠿⣿⣿⣿⣿⡇⠀⠸⣿⣿",
    "⣿⣿⡟⠀⠀⣿⣿⣿⣿⣿⣿⣿⣆⠙⣿⣿⣿⣿⠏⢠⣿⣿⣿⣿⡇⠀⠀⠿⣿",
    "⣿⣿⡇⠀⢀⣿⡏⠉⠛⠛⠻⠿⢿⣦⠼⣿⣿⢿⣤⣿⠿⠟⠛⠛⠓⠆⢠⡖⢀",
    "⡇⠠⡄⠀⡈⠛⠋⢠⠀⠀⠀⠀⠀⠉⠴⠿⠿⠄⠀⠀⠀⠀⠀⠀⠀⡀⠘⢠⣾",
    "⣿⣦⡈⠀⢿⣿⡆⠻⢦⣤⣤⣤⠀⡆⢰⣶⣦⠀⣿⣤⣄⣀⣀⡀⢸⡇⢰⣿⣿",
    "⣿⣿⣿⣦⢘⣿⣿⣶⣶⣤⣤⣤⣴⡇⢸⣿⣿⠀⣤⣤⣤⣤⣤⣤⣼⡇⢸⣿⣿",
    "⣿⣿⣿⣿⢸⣿⣿⣿⣿⣿⣿⣿⣿⠇⢸⣿⣿⡄⣿⣿⣿⣿⣿⣿⣿⠇⣼⣿⣿",
    "⣿⣿⣿⣿⠈⢿⣿⣿⣿⣿⣿⣿⠟⠀⠛⠿⠟⠁⢸⣿⣿⣿⣿⣿⣿⢠⣿⣿⣿",
    "⣿⣿⣿⣿⣧⠸⣿⣿⣿⣿⠟⣿⣤⣿⣿⣶⣾⣷⣤⣏⠙⣿⣿⣿⡏⢸⣿⣿⣿",
    "⣿⣿⣿⣿⣿⡀⢿⣿⣿⠁⡴⠛⢋⣡⣤⣌⣡⣤⣌⠙⠳⡈⢻⡿⢁⣾⣿⣿⣿",
    "⣿⣿⣿⣿⣿⣇⠘⣿⡿⠋⠀⢤⣤⣤⣤⣤⣤⣤⣤⠤⠀⡈⠻⠃⣸⣿⣿⣿⣿",
    "⣿⣿⣿⣿⣿⣿⣦⠈⢠⣾⣷⣄⡙⠛⠛⠛⢛⣉⣠⣴⣾⠟⢀⣼⣿⣿⣿⣿⣿",
    "⣿⣿⣿⣿⣿⣿⣿⣷⣄⠉⠻⣿⣿⣁⣠⣤⣌⣹⣿⠟⠁⣴⣿⣿⣿⣿⣿⣿⣿",
    "⣿⣿⣿⣿⣿⣿⣿⣿⣿⣷⣄⡈⠻⠿⠿⠿⠟⢉⣠⣶⣿⣿⣿⣿⣿⣿⣿⣿⣿",
    "⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣷⣶⣶⣶⣶⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿",
    ],
  },
  compact: {
    name: "compact",
    width: 19,
    height: 11,
    lines: [
    "⣿⣿⡿⠟⠉⠁⠀⠀⠀⠀⠀⠈⠉⠙⠛⠛⠛⢿⣿",
    "⣿⣿⠀⢀⣴⣶⣶⣿⢿⣿⣿⣶⡶⣶⣶⣶⠀⠸⣿",
    "⣿⡏⠀⢸⠿⠿⠿⣿⣄⢹⣿⣟⢠⣿⠿⠿⠀⢀⠛",
    "⡉⠅⢀⠛⠂⠀⠀⠀⠈⠰⠿⠌⠉⠀⠀⠀⠀⠈⣴",
    "⣿⣦⡈⣿⣌⣑⠒⠒⣸⢸⣷⠀⠓⠂⠀⠀⡇⢸⣿",
    "⣿⣿⡇⣿⣿⣿⣿⣿⡟⢸⣿⡄⣿⣿⣿⣿⡇⣼⣿",
    "⣿⣿⣧⢸⣿⣿⣿⢿⣡⣬⣩⣄⡻⠻⣿⣿⠃⣿⣿",
    "⣿⣿⣿⡄⢿⣿⡡⠚⠉⠤⠩⠤⠉⠂⣙⡏⣰⣿⣿",
    "⣿⣿⣿⣷⡈⢋⣤⡀⠲⠶⠶⠒⣀⣴⠌⣰⣿⣿⣿",
    "⣿⣿⣿⣿⣿⣦⡉⠻⣯⣤⣤⠽⠟⣁⣾⣿⣿⣿⣿",
    "⣿⣿⣿⣿⣿⣿⣿⣦⣬⣭⣥⣴⣿⣿⣿⣿⣿⣿⣿",
    ],
  },
  mini: {
    name: "mini",
    width: 14,
    height: 8,
    lines: [
    "⣿⡿⠛⢉⣀⣀⣀⣀⣈⣉⠉⠙⠻⣿",
    "⣿⠇⢰⣿⣿⣿⠹⣿⡿⢩⣿⡇⠀⠿",
    "⡋⠀⣘⢀⠀⠉⠃⠽⠍⠉⠁⠀⠀⣡",
    "⣿⣦⢹⣦⣭⣥⡆⣿⠀⣭⣤⣤⠀⣿",
    "⣿⣿⡸⣿⣿⣿⣁⣛⡃⡿⣿⣿⢸⣿",
    "⣿⣿⡇⢿⡅⠊⠁⠈⠀⠉⢸⠃⣾⣿",
    "⣿⣿⣿⣌⠶⣮⡉⣉⢭⡴⢣⣾⣿⣿",
    "⣿⣿⣿⣿⣷⣬⣉⣉⣥⣾⣿⣿⣿⣿",
    ],
  },
} as const

/**
 * Selects the largest Chud portrait variant that fits comfortably alongside
 * application metadata, horizontal rules, prompt input, and permission bar
 * without clipping or wrapping. Returns undefined only on ultra-cramped panes.
 */
export function selectChudPortrait(
  terminalWidth: number,
  terminalHeight: number,
): ChudPortraitVariant | undefined {
  if (terminalHeight < 14 || terminalWidth < 36) return undefined
  if (terminalWidth >= 68 && terminalHeight >= 28) return CHUD_PORTRAIT.full
  if (terminalWidth >= 54 && terminalHeight >= 20) return CHUD_PORTRAIT.compact
  return CHUD_PORTRAIT.mini
}
