// Policy-generation tests for the OS shell sandbox. They check the generated macOS Seatbelt profile with a small
// evaluator that applies SBPL's precedence (when several rules match, the last one wins) and the Linux bwrap
// arguments. They do not exercise kernel enforcement; the Linux bwrap end-to-end test in
// chud-security-hardening.test.ts and native macOS acceptance do that.
import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import { ShellSandbox } from "@opencode/core/shell/sandbox"

type Op = "file-read" | "file-write"

// Evaluates `(allow|deny <op> [(subpath "...") | (literal "...")]*)` rules from a generated profile.
function decide(profile: string, op: Op, target: string): "allow" | "deny" {
  let decision: "allow" | "deny" = "deny"
  for (const line of profile.split("\n")) {
    const rule = /^\((allow|deny) (\S+)(.*)\)$/.exec(line.trim())
    if (!rule) continue
    const [, action, operation, rest] = rule
    if (operation !== "default" && operation !== `${op}*`) continue
    const filters = [...rest.matchAll(/\((subpath|literal) "((?:[^"\\]|\\.)*)"\)/g)].map(([, kind, value]) => ({
      kind,
      value: value.replaceAll('\\"', '"').replaceAll("\\\\", "\\"),
    }))
    const matches =
      filters.length === 0 ||
      filters.some((filter) =>
        filter.kind === "literal"
          ? target === filter.value
          : target === filter.value || target.startsWith(filter.value + path.sep),
      )
    if (matches) decision = action as "allow" | "deny"
  }
  return decision
}

const roots: string[] = []
function fixtureRoot(parent: string, prefix: string) {
  const root = realpathSync(mkdtempSync(path.join(parent, prefix)))
  roots.push(root)
  return root
}
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

function seed(file: string, content = "SYNTHETIC_SENTINEL") {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, content)
}

// An ordinary install: HOME and every Chud directory outside the shared temporary roots (/var/tmp is not one).
function ordinaryLayout() {
  const root = fixtureRoot("/var/tmp", "chud-sbpl-home-")
  const home = path.join(root, "home")
  const dirs = {
    home,
    config: path.join(home, ".config", "chud-code"),
    data: path.join(home, ".local", "share", "chud-code"),
    state: path.join(home, ".local", "state", "chud-code"),
    cache: path.join(home, ".cache", "chud-code"),
  }
  const workspace = path.join(home, "project")
  const output = path.join(dirs.data, "shell", "project-id")
  seed(path.join(dirs.config, "chud.jsonc"))
  seed(path.join(dirs.data, "chud.db"))
  seed(path.join(dirs.data, "vault-keychain.json"))
  seed(path.join(dirs.state, "service.json"))
  seed(path.join(dirs.cache, "npm", "plugin", "index.js"))
  seed(path.join(dirs.cache, "bin", "rg"))
  seed(path.join(home, ".ssh", "id_ed25519"))
  seed(path.join(output, "previous.out"))
  seed(path.join(workspace, ".git", "hooks", "pre-commit"))
  seed(path.join(workspace, ".chud", "chud.jsonc"))
  seed(path.join(workspace, "README.md"))
  return { dirs, workspace, output }
}

function profile(
  layout: { dirs: ShellSandbox.GlobalDirs; workspace: string; output: string },
  options: { allowNetwork?: boolean; mode?: ShellSandbox.Mode } = {},
) {
  return ShellSandbox.buildMacOSSandboxExecProfile(
    {
      mode: options.mode ?? "strict",
      shell: "/bin/zsh",
      shellArgs: ["-c", "true"],
      cwd: layout.workspace,
      workspaceDirectory: layout.workspace,
      extraWritableDirs: [layout.output],
      globalDirs: layout.dirs,
    },
    !options.allowNetwork,
  )
}

describe("macOS Seatbelt profile (policy generation)", () => {
  test("ordinary install: masks application data while keeping the shell output directory usable", () => {
    const layout = ordinaryLayout()
    const sbpl = profile(layout)
    const { dirs } = layout

    for (const secret of [
      path.join(dirs.data, "chud.db"),
      path.join(dirs.data, "vault-keychain.json"),
      path.join(dirs.config, "chud.jsonc"),
      path.join(dirs.state, "service.json"),
      path.join(dirs.home, ".ssh", "id_ed25519"),
    ]) {
      expect({ secret, read: decide(sbpl, "file-read", secret) }).toEqual({ secret, read: "deny" })
      expect({ secret, write: decide(sbpl, "file-write", secret) }).toEqual({ secret, write: "deny" })
    }

    // Only the per-project shell output directory is re-opened inside the data directory.
    expect(decide(sbpl, "file-read", path.join(layout.output, "previous.out"))).toBe("allow")
    expect(decide(sbpl, "file-write", path.join(layout.output, "next.out"))).toBe("allow")
    expect(decide(sbpl, "file-read", path.join(dirs.data, "shell", "other-project", "x.out"))).toBe("deny")
    expect(decide(sbpl, "file-write", path.join(dirs.data, "new-file"))).toBe("deny")
  })

  test("ordinary install: protects the runtime cache, the workspace boundary and Git hooks", () => {
    const layout = ordinaryLayout()
    const sbpl = profile(layout)
    const { dirs } = layout

    expect(decide(sbpl, "file-write", path.join(dirs.cache, "npm", "plugin", "index.js"))).toBe("deny")
    expect(decide(sbpl, "file-write", path.join(dirs.cache, "bin", "rg"))).toBe("deny")

    expect(decide(sbpl, "file-read", path.join(layout.workspace, "README.md"))).toBe("allow")
    expect(decide(sbpl, "file-write", path.join(layout.workspace, "new.txt"))).toBe("allow")
    expect(decide(sbpl, "file-write", path.join(dirs.home, "outside.txt"))).toBe("deny")
    expect(decide(sbpl, "file-write", path.join(layout.workspace, ".git", "hooks", "pre-commit"))).toBe("deny")
    expect(decide(sbpl, "file-write", path.join(layout.workspace, ".chud", "chud.jsonc"))).toBe("deny")
    expect(decide(sbpl, "file-write", "/dev/null")).toBe("allow")

    // Git hooks are writable in sandbox mode; only strict protects them.
    expect(
      decide(profile(layout, { mode: "sandbox" }), "file-write", path.join(layout.workspace, ".git", "hooks", "x")),
    ).toBe("allow")
  })

  test("network is denied unless explicitly allowed", () => {
    const layout = ordinaryLayout()
    expect(profile(layout).split("\n")).toContain("(deny network*)")
    expect(profile(layout, { allowNetwork: true })).not.toContain("network")
  })

  test("XDG directories under /tmp: data stays masked and the cache stays write-protected despite the /tmp allowance", () => {
    const layout = ordinaryLayout()
    const tmpRoot = fixtureRoot("/tmp", "chud-sbpl-xdg-")
    const dirs = {
      home: layout.dirs.home,
      config: path.join(tmpRoot, "config", "chud-code"),
      data: path.join(tmpRoot, "data", "chud-code"),
      state: path.join(tmpRoot, "state", "chud-code"),
      cache: path.join(tmpRoot, "cache", "chud-code"),
    }
    const output = path.join(dirs.data, "shell", "project-id")
    seed(path.join(dirs.config, "chud.jsonc"))
    seed(path.join(dirs.data, "chud.db"))
    seed(path.join(dirs.state, "service.json"))
    seed(path.join(dirs.cache, "npm", "plugin", "index.js"))
    mkdirSync(output, { recursive: true })
    const sbpl = profile({ dirs, workspace: layout.workspace, output })

    // Shared temporary directories stay writable on macOS (documented in SANDBOXING.md) ...
    expect(decide(sbpl, "file-write", path.join(tmpRoot, "scratch.txt"))).toBe("allow")
    // ... but not Chud's own directories inside them.
    expect(decide(sbpl, "file-read", path.join(dirs.data, "chud.db"))).toBe("deny")
    expect(decide(sbpl, "file-write", path.join(dirs.data, "chud.db"))).toBe("deny")
    expect(decide(sbpl, "file-read", path.join(dirs.config, "chud.jsonc"))).toBe("deny")
    expect(decide(sbpl, "file-write", path.join(dirs.state, "service.json"))).toBe("deny")
    expect(decide(sbpl, "file-write", path.join(dirs.cache, "npm", "plugin", "index.js"))).toBe("deny")
    expect(decide(sbpl, "file-write", path.join(dirs.cache, "bin", "rg"))).toBe("deny")
    expect(decide(sbpl, "file-write", path.join(output, "next.out"))).toBe("allow")
  })

  test("cache is protected before it exists and through symlinked XDG paths (canonical paths)", () => {
    const layout = ordinaryLayout()
    const tmpRoot = fixtureRoot("/tmp", "chud-sbpl-canonical-")
    const linkParent = fixtureRoot("/var/tmp", "chud-sbpl-link-")
    const link = path.join(linkParent, "xdg-cache")
    symlinkSync(tmpRoot, link)
    const sbpl = profile({ ...layout, dirs: { ...layout.dirs, cache: path.join(link, "chud-code") } })

    // The cache directory does not exist yet; a sandboxed command must not be able to create it.
    expect(decide(sbpl, "file-write", path.join(tmpRoot, "chud-code", "npm", "plugin", "index.js"))).toBe("deny")
    expect(decide(sbpl, "file-write", path.join(link, "chud-code", "bin", "rg"))).toBe("deny")
    expect(decide(sbpl, "file-write", path.join(tmpRoot, "unrelated.txt"))).toBe("allow")
  })
})

describe("Linux bwrap invocation (policy generation)", () => {
  test("is unchanged by the cache directory and masks application data except the shell output directory", () => {
    const layout = ordinaryLayout()
    const input = {
      mode: "strict" as const,
      shell: "/bin/sh",
      shellArgs: ["-c", "true"],
      cwd: layout.workspace,
      workspaceDirectory: layout.workspace,
      extraWritableDirs: [layout.output],
    }
    const { cache, ...withoutCache } = layout.dirs
    const withCacheArgs = ShellSandbox.buildLinuxBwrapInvocation(
      "/usr/bin/bwrap",
      { ...input, globalDirs: layout.dirs },
      true,
    ).args
    const withoutCacheArgs = ShellSandbox.buildLinuxBwrapInvocation(
      "/usr/bin/bwrap",
      { ...input, globalDirs: withoutCache },
      true,
    ).args
    expect(cache).toBeDefined()
    expect(withCacheArgs).toEqual(withoutCacheArgs)

    const args = withCacheArgs.join(" ")
    expect(args).toContain(`--tmpfs ${layout.dirs.data} `)
    expect(args.indexOf(`--tmpfs ${layout.dirs.data} `)).toBeLessThan(args.indexOf(`--bind ${layout.output} `))
    expect(args).toContain("--tmpfs /tmp ")
    expect(args).toContain("--unshare-net")
  })
})
