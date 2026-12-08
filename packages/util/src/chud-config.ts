export * as ChudConfig from "./chud-config.js"

// Legacy file discovery and process overrides can share mutable OpenCode state.
// Compatibility therefore requires an explicit opt-in; Chud names always win.
export function legacy() {
  return process.env.CHUD_USE_OPENCODE_CONFIG === "1"
}

export function env(name: string) {
  return process.env[`CHUD_${name}`] ?? (legacy() ? process.env[`OPENCODE_${name}`] : undefined)
}

export function names() {
  return [...(legacy() ? ["opencode.json", "opencode.jsonc"] : []), "chud.json", "chud.jsonc"]
}

export function directories() {
  return [...(legacy() ? [".opencode"] : []), ".chud"]
}
