import path from "node:path"
import { expect, test } from "bun:test"
import { discoverPluginTargets, localPluginDirectories, mergePluginTargets } from "../src/plugin/discovery"

test("deduplicates equivalent local plugin targets while retaining the final source", () => {
  const directory = "/project"
  const discovered = { entry: "/project/.opencode/plugins/example", install: true, optional: true }
  const server = { entry: "./.opencode/plugins/example", install: false, optional: true }

  expect(mergePluginTargets([discovered, server], directory)).toEqual([server])
})

test("preserves the first target position when a later source overrides it", () => {
  const first = { entry: "example", install: true, optional: true }
  const other = { entry: "other", install: true, optional: true }
  const configured = { entry: { package: "example", options: { enabled: true } }, install: true, optional: false }

  expect(mergePluginTargets([first, other, configured], "/project")).toEqual([configured, other])
})

test("default TUI plugin discovery excludes existing .opencode plugins", async () => {
  const { mkdir } = await import("node:fs/promises")
  const { tmpdir } = await import("./fixture/fixture")
  await using tmp = await tmpdir()
  const previous = process.env.CHUD_USE_OPENCODE_CONFIG
  try {
    process.env.CHUD_USE_OPENCODE_CONFIG = "0"
    await mkdir(path.join(tmp.path, ".git"))
    await mkdir(path.join(tmp.path, ".opencode", "plugins", "legacy"), { recursive: true })
    await mkdir(path.join(tmp.path, ".chud", "plugins", "current"), { recursive: true })
    const directories = await localPluginDirectories(tmp.path, path.join(tmp.path, "global"))
    expect(directories).not.toContain(path.join(tmp.path, ".opencode", "plugins"))
    expect(await discoverPluginTargets(directories)).toEqual([path.join(tmp.path, ".chud", "plugins", "current")])
  } finally {
    if (previous === undefined) delete process.env.CHUD_USE_OPENCODE_CONFIG
    else process.env.CHUD_USE_OPENCODE_CONFIG = previous
  }
})
