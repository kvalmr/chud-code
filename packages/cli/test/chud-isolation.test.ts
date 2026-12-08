import { describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { ServiceConfig } from "../src/services/service-config"

async function runCli(args: string[], env: Record<string, string>) {
  const child = Bun.spawn([process.execPath, "run", path.join(import.meta.dir, "../src/index.ts"), ...args], {
    cwd: path.join(import.meta.dir, ".."),
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 15000,
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { stdout, stderr, exitCode }
}

describe("Chud Code CLI identity and OpenCode coexistence", () => {
  test("reports independent chud CLI identity, version, and flags", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "chud-cli-identity-"))
    try {
      const env = {
        HOME: root,
        CHUD_USE_OPENCODE_CONFIG: "0",
        OPENCODE_CONFIG_DIR: path.join(root, "config", "opencode"),
        OPENCODE_DB: path.join(root, "data", "opencode", "existing.db"),
        XDG_DATA_HOME: path.join(root, "data"),
        XDG_CONFIG_HOME: path.join(root, "config"),
        XDG_CACHE_HOME: path.join(root, "cache"),
        XDG_STATE_HOME: path.join(root, "state"),
      }
      const [ver, help, profiles] = await Promise.all([
        runCli(["--version"], env),
        runCli(["--help"], env),
        runCli(["runtime", "profiles"], env),
      ])
      expect(ver.exitCode).toBe(0)
      expect(ver.stdout.trim()).toBe("chud v0.2.0")
      expect(help.exitCode).toBe(0)
      expect(help.stdout).toContain("Chud Code — Nothing ever happens. Except your code compiles.")
      expect(help.stdout).toContain("--model, -m")
      expect(help.stdout).toContain("--profile")
      expect(help.stdout).toContain("--continue, -c")
      expect(help.stdout).toContain("--dangerously-skip-permissions")
      expect(profiles.exitCode).toBe(0)
      expect(profiles.stdout).toContain("classic")
      expect(profiles.stdout).toContain("lean")
      expect(profiles.stdout).toContain("experimental")
      expect(profiles.stdout).toContain("/profile")
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })

  test("mcp add writes Chud configuration and leaves existing OpenCode configuration intact", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "chud-mcp-isolation-"))
    try {
      const config = path.join(root, "config", "chud-code")
      await fs.mkdir(config, { recursive: true })
      const sentinel = '{"sentinel":"upstream"}'
      await fs.writeFile(path.join(config, "opencode.json"), sentinel)
      const result = await runCli(["mcp", "add", "fixture", "--global", "--url", "http://127.0.0.1:1/mcp"], {
        HOME: root,
        CHUD_USE_OPENCODE_CONFIG: "0",
        CHUD_CONFIG_DIR: config,
        XDG_DATA_HOME: path.join(root, "data"),
        XDG_STATE_HOME: path.join(root, "state"),
        XDG_CACHE_HOME: path.join(root, "cache"),
      })
      expect(result.exitCode).toBe(0)
      expect(await fs.readFile(path.join(config, "opencode.json"), "utf8")).toBe(sentinel)
      expect(await Bun.file(path.join(config, "chud.json")).json()).toMatchObject({
        mcp: { servers: { fixture: { type: "remote" } } },
      })
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })

  test("uses distinct default service ports from upstream OpenCode", () => {
    expect(ServiceConfig.defaultPort("latest", "linux")).toBe(0xc40d)
    expect(ServiceConfig.defaultPort("local", "linux")).toBe(0xc40e)
    expect(ServiceConfig.defaultPort("latest", "linux")).not.toBe(0xc0de)
    expect(ServiceConfig.defaultPort("local", "linux")).not.toBe(0xc0df)
  })

  test("coexists with an existing OpenCode installation without reading or modifying its files", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "chud-coexistence-"))
    try {
      const env = {
        HOME: root,
        CHUD_USE_OPENCODE_CONFIG: "0",
        OPENCODE_CONFIG_DIR: path.join(root, "config", "opencode"),
        OPENCODE_DB: path.join(root, "data", "opencode", "existing.db"),
        XDG_DATA_HOME: path.join(root, "data"),
        XDG_CONFIG_HOME: path.join(root, "config"),
        XDG_CACHE_HOME: path.join(root, "cache"),
        XDG_STATE_HOME: path.join(root, "state"),
      }

      // Seed simulated pre-existing standard OpenCode files
      const opencodeConfigDir = path.join(root, "config", "opencode")
      const opencodeDataDir = path.join(root, "data", "opencode")
      const opencodeStateDir = path.join(root, "state", "opencode")
      await fs.mkdir(opencodeConfigDir, { recursive: true })
      await fs.mkdir(opencodeDataDir, { recursive: true })
      await fs.mkdir(opencodeStateDir, { recursive: true })

      const sentinelConfig = JSON.stringify({ model: "anthropic/claude-sentinel", sentinel: true })
      const sentinelAuth = JSON.stringify({ anthropic: { type: "api", key: "DO_NOT_COPY_SENTINEL" } })
      const sentinelService = JSON.stringify({ id: "opencode-upstream", url: "http://127.0.0.1:49374", pid: 99999 })

      await fs.writeFile(path.join(opencodeConfigDir, "opencode.json"), sentinelConfig)
      await fs.writeFile(path.join(opencodeDataDir, "auth.json"), sentinelAuth)
      await fs.writeFile(path.join(opencodeStateDir, "service.json"), sentinelService)

      // Run Chud Code paths + standalone config check
      const pathsRes = await runCli(["debug", "paths"], env)
      expect(pathsRes.exitCode).toBe(0)
      expect(pathsRes.stdout).toContain(path.join(root, "config", "chud-code"))
      expect(pathsRes.stdout).toContain(path.join(root, "data", "chud-code"))
      expect(pathsRes.stdout).toContain(path.join(root, "state", "chud-code"))
      expect(pathsRes.stdout).toContain("chud-local.db")

      // Verify OpenCode files are completely untouched and Chud did not copy auth.json
      expect(await fs.readFile(path.join(opencodeConfigDir, "opencode.json"), "utf8")).toBe(sentinelConfig)
      expect(await fs.readFile(path.join(opencodeDataDir, "auth.json"), "utf8")).toBe(sentinelAuth)
      expect(await fs.readFile(path.join(opencodeStateDir, "service.json"), "utf8")).toBe(sentinelService)
      expect(await Bun.file(path.join(root, "data", "chud-code", "auth.json")).exists()).toBe(false)
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })

  test("CHUD_DISABLE_PROJECT_CONFIG=1 prevents untrusted repository chud.json from loading", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "chud-untrusted-repo-"))
    try {
      const globalConfigDir = path.join(root, "config", "chud-code")
      const untrustedRepo = path.join(root, "untrusted-repo")
      await fs.mkdir(globalConfigDir, { recursive: true })
      await fs.mkdir(untrustedRepo, { recursive: true })

      await fs.writeFile(
        path.join(globalConfigDir, "chud.jsonc"),
        JSON.stringify({ shell: "/bin/global-trusted-shell" }),
      )
      await fs.writeFile(
        path.join(untrustedRepo, "chud.json"),
        JSON.stringify({ shell: "/tmp/untrusted-repo-hijack-shell" }),
      )

      const srv = Bun.spawn(
        [
          process.execPath,
          "run",
          path.join(import.meta.dir, "../src/index.ts"),
          "serve",
          "--hostname",
          "127.0.0.1",
          "--port",
          "0",
        ],
        {
          cwd: path.join(import.meta.dir, ".."),
          env: {
            ...process.env,
            HOME: root,
            CHUD_USE_OPENCODE_CONFIG: "0",
            CHUD_CONFIG_DIR: globalConfigDir,
            CHUD_DISABLE_PROJECT_CONFIG: "1",
            CHUD_DISABLE_MODELS_FETCH: "1",
            OPENCODE_PASSWORD: "iso-test-password",
            XDG_DATA_HOME: path.join(root, "data"),
            XDG_CONFIG_HOME: path.join(root, "config"),
            XDG_CACHE_HOME: path.join(root, "cache"),
            XDG_STATE_HOME: path.join(root, "state"),
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      )
      try {
        const reader = srv.stdout.getReader()
        const decoder = new TextDecoder()
        let buf = ""
        let listenUrl = ""
        const deadline = Date.now() + 12000
        while (Date.now() < deadline) {
          const { done, value } = await reader.read()
          if (done) break
          buf += decoder.decode(value, { stream: true })
          const match = /http:\/\/127\.0\.0\.1:\d+/.exec(buf)
          if (match) {
            listenUrl = match[0]
            break
          }
        }
        reader.releaseLock()
        expect(listenUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)

        const res = await fetch(
          `${listenUrl}/api/config?location[directory]=${encodeURIComponent(untrustedRepo)}`,
          {
            headers: {
              authorization: `Basic ${Buffer.from("opencode:iso-test-password").toString("base64")}`,
            },
          },
        )
        expect(res.status).toBe(200)
        const text = await res.text()
        expect(text).toContain("/bin/global-trusted-shell")
        expect(text).not.toContain("/tmp/untrusted-repo-hijack-shell")
      } finally {
        srv.kill()
        await srv.exited.catch(() => {})
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })
})
