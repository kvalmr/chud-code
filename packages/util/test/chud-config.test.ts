import { expect, test } from "bun:test"
import { ChudConfig } from "../src/chud-config.js"
function withEnv(variables: Record<string, string | undefined>, run: () => void) {
  const saved = Object.fromEntries(Object.keys(variables).map((key) => [key, process.env[key]]))
  try {
    for (const [key, value] of Object.entries(variables)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    run()
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

test("isolates legacy paths and file discovery unless explicitly opted in", () => {
  withEnv(
    {
      CHUD_USE_OPENCODE_CONFIG: undefined,
      CHUD_DB: undefined,
      OPENCODE_DB: "/upstream/opencode.db",
    },
    () => {
      expect(ChudConfig.env("DB")).toBeUndefined()
      expect(ChudConfig.names()).toEqual(["chud.json", "chud.jsonc"])
      expect(ChudConfig.directories()).toEqual([".chud"])
      process.env.CHUD_USE_OPENCODE_CONFIG = "1"
      expect(ChudConfig.env("DB")).toBe("/upstream/opencode.db")
      expect(ChudConfig.names()).toEqual(["opencode.json", "opencode.jsonc", "chud.json", "chud.jsonc"])
      expect(ChudConfig.directories()).toEqual([".opencode", ".chud"])
      process.env.CHUD_DB = "/chud/chud.db"
      expect(ChudConfig.env("DB")).toBe("/chud/chud.db")
    },
  )
})
