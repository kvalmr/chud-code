export const CHUD_APP_NAME = "Chud Code"
export const CHUD_CLI_NAME = "chud"
export const CHUD_APP_SLUG = "chud-code"
export const CHUD_VERSION = "0.2.0"
export const CHUD_DEFAULT_THEME = "chud"
export const CHUD_PRIMARY_TAGLINE = "Nothing ever happens. Except your code compiles."
export const CHUD_SECONDARY_TAGLINE = "Open source. Model agnostic. Terminally online."

export const CHUD_PALETTE = {
  background: "#10031E",
  artwork: "#FF9B29",
  primaryText: "#F1E5F7",
  secondaryText: "#A397AD",
  mutedText: "#776183",
  border: "#70538C",
  permissionAccent: "#F63183",
} as const

export const CHUD_PROMPT_PLACEHOLDERS = [
  "Will something ever happen?",
  "Will something ever compile?",
  "It's so over.",
  "We're so back.",
  "Surely this will pass CI.",
  "Millions must refactor.",
  "Nothing ever happens.",
  "One more dependency will fix it.",
  "The build has fallen.",
  "The context window has fallen.",
  "Another day, another dependency.",
] as const

export const CHUD_SHELL_PLACEHOLDERS = [
  "git status",
  "bun test",
  "ls -la",
] as const
