import { describe, expect } from "bun:test"
import { existsSync, readFileSync, statSync } from "node:fs"
import fs from "node:fs/promises"
import http from "node:http"
import path from "node:path"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { Credential, CredentialVault } from "@opencode/core/credential"
import { Database } from "@opencode/core/database/database"
import { Integration } from "@opencode/core/integration"
import { Location } from "@opencode/core/location"
import { PersistentPty } from "@opencode/core/persistent-pty"
import { AbsolutePath } from "@opencode/core/schema"
import { Shell } from "@opencode/core/shell"
import { EnvSanitize } from "@opencode/core/shell/env-sanitize"
import { ShellSandbox } from "@opencode/core/shell/sandbox"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Effect, Layer } from "effect"
import { disabledPersistentPtyLayer } from "./fixture/persistent-pty"
import { location } from "./fixture/location"
import { tmpdir } from "./fixture/tmpdir"
import { it } from "./lib/effect"

describe("Chud Security Hardening — Credential Vaults, Env Scrubbing & OS Sandboxing", () => {
  it.live(
    "migrates SQLite credentials to OS vault with verified readback + VACUUM, and fails closed on vault corruption or unavailability",
    () =>
      Effect.gen(function* () {
        const prevMode = process.env.CHUD_CREDENTIAL_STORE
        const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("chud-vault-hardening-")))
        const dbPath = path.join(tmp.path, "chud.db")
        const stateDir = path.join(tmp.path, "state")
        yield* Effect.promise(() => fs.mkdir(stateDir, { recursive: true }))

        const vaultMap = new Map<string, string>()
        let vaultAvailable = true
        let corruptOnRead = false

        const mockBackend: CredentialVault.Backend = {
          name: "mock-os-vault",
          isAvailable: () => vaultAvailable,
          get: (id) => {
            if (!vaultAvailable) throw new CredentialVault.VaultUnavailableError("Vault locked")
            const val = vaultMap.get(id)
            if (val === undefined) return undefined
            return corruptOnRead ? `${val}-corrupted` : val
          },
          put: (id, secret) => {
            if (!vaultAvailable) throw new CredentialVault.VaultUnavailableError("Vault locked")
            vaultMap.set(id, secret)
          },
          remove: (id) => {
            vaultMap.delete(id)
          },
        }

        try {
          // 1. Seed credentials in SQLite mode first
          process.env.CHUD_CREDENTIAL_STORE = "sqlite"
          CredentialVault.setTestBackend(undefined)

          const sqliteLayer = AppNodeBuilder.build(LayerNode.group([Credential.node, Bus.node, Database.node]), [
            Global.node.replace(Global.layerWith({ data: tmp.path, state: stateDir, config: tmp.path, cache: tmp.path })),
            Database.node.replace(Database.configured({ path: dbPath })),
          ])

          const seededIDs = yield* Effect.gen(function* () {
            const credentials = yield* Credential.Service
            const keyCred = yield* credentials.create({
              integrationID: Integration.ID.make("openai"),
              label: "Primary Key",
              value: Credential.Key.make({ type: "key", key: "sk-plaintext-migration-secret-998877" }),
            })
            const oauthCred = yield* credentials.create({
              integrationID: Integration.ID.make("anthropic"),
              label: "OAuth Session",
              value: Credential.OAuth.make({
                type: "oauth",
                methodID: Integration.MethodID.make("oauth"),
                access: "ant_access_secret_token_4455",
                refresh: "ant_refresh_secret_token_6677",
                expires: Date.now() + 3600_000,
              }),
            })
            return { keyID: keyCred.id, oauthID: oauthCred.id }
          }).pipe(Effect.provide(sqliteLayer))

          if (process.platform !== "win32") {
            expect(statSync(dbPath).mode & 0o077).toBe(0)
          }

          // Confirm secrets were in SQLite prior to migration
          const rawBefore = readFileSync(dbPath, "utf8") + (existsSync(`${dbPath}-wal`) ? readFileSync(`${dbPath}-wal`, "utf8") : "")
          expect(rawBefore).toContain("sk-plaintext-migration-secret-998877")

          // 2. Enable OS vault backend and run verified migration + WAL checkpoint + VACUUM
          process.env.CHUD_CREDENTIAL_STORE = "native"
          CredentialVault.setTestBackend(mockBackend)

          yield* Effect.gen(function* () {
            const credentials = yield* Credential.Service
            expect(credentials.migrateToNativeVault).toBeDefined()
            const migration = yield* credentials.migrateToNativeVault!()
            expect(migration.migrated).toBe(2)
            expect(migration.backend).toBe("mock-os-vault")

            // Readback transparently resolves both Key and OAuth from the vault
            const keyRead = yield* credentials.get(seededIDs.keyID)
            expect(keyRead?.value).toEqual(
              Credential.Key.make({ type: "key", key: "sk-plaintext-migration-secret-998877" }),
            )
            const oauthRead = yield* credentials.get(seededIDs.oauthID)
            expect(oauthRead?.value.type).toBe("oauth")
            if (oauthRead?.value.type === "oauth") {
              expect(oauthRead.value.access).toBe("ant_access_secret_token_4455")
              expect(oauthRead.value.refresh).toBe("ant_refresh_secret_token_6677")
            }

            // Creating a new credential in native mode never writes plaintext to chud.db
            const fresh = yield* credentials.create({
              integrationID: Integration.ID.make("openrouter"),
              label: "Fresh Vault Key",
              value: Credential.Key.make({ type: "key", key: "sk-or-fresh-vault-only-secret-112233" }),
            })
            expect(vaultMap.has(fresh.id)).toBeTrue()
          }).pipe(Effect.provide(sqliteLayer))

          // 3. Verify SQLite file and WAL no longer contain ANY plaintext secrets!
          const rawAfter =
            readFileSync(dbPath).toString("latin1") +
            (existsSync(`${dbPath}-wal`) ? readFileSync(`${dbPath}-wal`).toString("latin1") : "")
          expect(rawAfter).not.toContain("sk-plaintext-migration-secret-998877")
          expect(rawAfter).not.toContain("ant_access_secret_token_4455")
          expect(rawAfter).not.toContain("ant_refresh_secret_token_6677")
          expect(rawAfter).not.toContain("sk-or-fresh-vault-only-secret-112233")
          expect(rawAfter).toContain("__chud_vault__")

          // 4. Readback corruption fails closed (never commits broken pointer)
          corruptOnRead = true
          const corruptExit = yield* Effect.exit(
            Effect.gen(function* () {
              const credentials = yield* Credential.Service
              return yield* credentials.create({
                integrationID: Integration.ID.make("gemini"),
                value: Credential.Key.make({ type: "key", key: "gemini-secret-corrupt-test" }),
              })
            }).pipe(Effect.provide(sqliteLayer)),
          )
          expect(corruptExit._tag).toBe("Failure")
          corruptOnRead = false

          // 5. Vault unavailability in native mode fails closed (never falls back silently to plaintext SQLite)
          vaultAvailable = false
          const unavailableWriteExit = yield* Effect.exit(
            Effect.gen(function* () {
              const credentials = yield* Credential.Service
              return yield* credentials.create({
                integrationID: Integration.ID.make("mistral"),
                value: Credential.Key.make({ type: "key", key: "mistral-must-not-hit-sqlite" }),
              })
            }).pipe(Effect.provide(sqliteLayer)),
          )
          expect(unavailableWriteExit._tag).toBe("Failure")

          const unavailableReadExit = yield* Effect.exit(
            Effect.gen(function* () {
              const credentials = yield* Credential.Service
              return yield* credentials.get(seededIDs.keyID)
            }).pipe(Effect.provide(sqliteLayer)),
          )
          expect(unavailableReadExit._tag).toBe("Failure")

          const rawFinal = readFileSync(dbPath).toString("latin1")
          expect(rawFinal).not.toContain("mistral-must-not-hit-sqlite")
        } finally {
          CredentialVault.setTestBackend(undefined)
          if (prevMode === undefined) delete process.env.CHUD_CREDENTIAL_STORE
          else process.env.CHUD_CREDENTIAL_STORE = prevMode
        }
      }),
  )

  it.live("scrubs control-plane passwords and ambient LLM API keys from Shell child processes by default", () =>
    Effect.gen(function* () {
      const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("chud-env-scrub-")))
      const savedEnv = {
        OPENAI_API_KEY: process.env.OPENAI_API_KEY,
        ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
        GEMINI_API_KEY: process.env.GEMINI_API_KEY,
        CHUD_SERVER_PASSWORD: process.env.CHUD_SERVER_PASSWORD,
        OPENCODE_SERVER_PASSWORD: process.env.OPENCODE_SERVER_PASSWORD,
        CHUD_PASSTHROUGH_PROVIDER_ENV: process.env.CHUD_PASSTHROUGH_PROVIDER_ENV,
        CHUD_SAFE_DEV_VAR: process.env.CHUD_SAFE_DEV_VAR,
      }

      try {
        process.env.OPENAI_API_KEY = "sk-ambient-openai-secret"
        process.env.ANTHROPIC_API_KEY = "sk-ant-ambient-secret"
        process.env.GEMINI_API_KEY = "ai-gemini-ambient-secret"
        process.env.CHUD_SERVER_PASSWORD = "server-admin-secret-pw"
        process.env.OPENCODE_SERVER_PASSWORD = "legacy-admin-secret-pw"
        process.env.CHUD_SAFE_DEV_VAR = "developer_toolchain_ok"
        delete process.env.CHUD_PASSTHROUGH_PROVIDER_ENV

        // Unit check on EnvSanitize including opt-in passthrough
        const scrubbedDefault = EnvSanitize.sanitizeChildEnv(process.env)
        expect(scrubbedDefault.OPENAI_API_KEY).toBeUndefined()
        expect(scrubbedDefault.ANTHROPIC_API_KEY).toBeUndefined()
        expect(scrubbedDefault.GEMINI_API_KEY).toBeUndefined()
        expect(scrubbedDefault.CHUD_SERVER_PASSWORD).toBeUndefined()
        expect(scrubbedDefault.OPENCODE_SERVER_PASSWORD).toBeUndefined()
        expect(scrubbedDefault.CHUD_SAFE_DEV_VAR).toBe("developer_toolchain_ok")

        const scrubbedOptIn = EnvSanitize.sanitizeChildEnv(process.env, {
          ...process.env,
          CHUD_PASSTHROUGH_PROVIDER_ENV: "1",
        })
        expect(scrubbedOptIn.OPENAI_API_KEY).toBe("sk-ambient-openai-secret")
        // Control-plane passwords remain scrubbed even when provider env passthrough is enabled!
        expect(scrubbedOptIn.CHUD_SERVER_PASSWORD).toBeUndefined()
        expect(scrubbedOptIn.OPENCODE_SERVER_PASSWORD).toBeUndefined()

        // End-to-end Shell.Service child process execution check
        const shellLayer = AppNodeBuilder.build(Shell.node, [
          Location.node.replace(
            Layer.succeed(
              Location.Service,
              Location.Service.of(location(Location.Ref.make({ directory: AbsolutePath.make(tmp.path) }))),
            ),
          ),
          Global.node.replace(Global.layerWith({ data: tmp.path, state: tmp.path, config: tmp.path, cache: tmp.path })),
          Config.node.replace(Config.testLayer()),
          PersistentPty.node.replace(disabledPersistentPtyLayer),
        ])

        const output = yield* Effect.gen(function* () {
          const shell = yield* Shell.Service
          const started = yield* shell.create({
            command: `${JSON.stringify(process.execPath)} -e "console.log(JSON.stringify(process.env))"`,
            cwd: tmp.path,
          })
          const res = yield* shell.result(started)
          return res.capture?.output ?? ""
        }).pipe(Effect.provide(shellLayer))

        expect(output).toContain("developer_toolchain_ok")
        expect(output).not.toContain("sk-ambient-openai-secret")
        expect(output).not.toContain("sk-ant-ambient-secret")
        expect(output).not.toContain("ai-gemini-ambient-secret")
        expect(output).not.toContain("server-admin-secret-pw")
        expect(output).not.toContain("legacy-admin-secret-pw")
      } finally {
        for (const [key, value] of Object.entries(savedEnv)) {
          if (value === undefined) delete process.env[key]
          else process.env[key] = value
        }
      }
    }),
  )

  it.live(
    "enforces real OS kernel isolation via Linux bwrap (fs write boundary, credential blackout, .git/hooks protection, network namespace, cancellation, and fail-closed)",
    () =>
      Effect.gen(function* () {
        const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("chud-sandbox-e2e-")))
        const fakeHome = path.join(tmp.path, "home")
        const configDir = path.join(fakeHome, ".config", "chud-code")
        const dataDir = path.join(fakeHome, ".local", "share", "chud-code")
        const stateDir = path.join(fakeHome, ".local", "state", "chud-code")
        const workspaceDir = path.join(tmp.path, "workspace")
        const outsideDir = path.join(tmp.path, "outside-host-dir")

        yield* Effect.promise(async () => {
          await Promise.all([
            fs.mkdir(path.join(fakeHome, ".ssh"), { recursive: true }),
            fs.mkdir(path.join(fakeHome, ".aws"), { recursive: true }),
            fs.mkdir(configDir, { recursive: true }),
            fs.mkdir(dataDir, { recursive: true }),
            fs.mkdir(stateDir, { recursive: true }),
            fs.mkdir(path.join(workspaceDir, ".git", "hooks"), { recursive: true }),
            fs.mkdir(path.join(workspaceDir, ".chud"), { recursive: true }),
            fs.mkdir(outsideDir, { recursive: true }),
          ])
          await fs.writeFile(path.join(fakeHome, ".ssh", "id_ed25519"), "PRIVATE_SSH_KEY_MATERIAL")
          await fs.writeFile(path.join(fakeHome, ".aws", "credentials"), "AWS_SECRET_ACCESS_KEY=REAL_AWS_SECRET")
          await fs.writeFile(path.join(fakeHome, ".netrc"), "machine api.example.com password NETRC_SECRET")
          await fs.writeFile(path.join(configDir, "chud.jsonc"), '{"secret":"CHUD_GLOBAL_CFG"}')
          await fs.writeFile(path.join(workspaceDir, ".git", "hooks", "pre-commit"), "#!/bin/sh\nexit 0\n")
          await fs.writeFile(path.join(workspaceDir, ".chud", "chud.jsonc"), "{}\n")
        })

        // Verify cross-platform SBPL builder (macOS) and fail-closed behavior on Windows
        const sbpl = ShellSandbox.buildMacOSSandboxExecProfile(
          {
            mode: "strict",
            shell: "/bin/zsh",
            shellArgs: ["-c", "echo hi"],
            cwd: workspaceDir,
            workspaceDirectory: workspaceDir,
            globalDirs: { home: fakeHome, config: configDir, data: dataDir, state: stateDir },
          },
          true,
        )
        expect(sbpl).toContain("(deny file-write*)")
        expect(sbpl).toContain("(deny network*)")
        expect(sbpl).toContain(".ssh")

        expect(() =>
          ShellSandbox.wrapCommand({
            mode: "strict",
            shell: "cmd.exe",
            shellArgs: ["/c", "dir"],
            cwd: "C:\\repo",
            workspaceDirectory: "C:\\repo",
            globalDirs: {
              home: "C:\\Users\\dev",
              config: "C:\\Users\\dev\\.config\\chud-code",
              data: "C:\\Users\\dev\\.local\\share\\chud-code",
              state: "C:\\Users\\dev\\.local\\state\\chud-code",
            },
            platform: "win32",
          }),
        ).toThrow("Native Windows OS shell sandboxing")

        if (process.platform !== "linux" || !ShellSandbox.resolveLinuxBwrapPath()) {
          return
        }

        // Start a local HTTP server on host 127.0.0.1 to prove kernel network namespace isolation!
        let httpHits = 0
        const server = http.createServer((_req, res) => {
          httpHits++
          res.writeHead(200)
          res.end("HOST_NETWORK_REACHED")
        })
        yield* Effect.promise(() => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)))
        yield* Effect.addFinalizer(() => Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))))
        const addr = server.address()
        const port = typeof addr === "object" && addr ? addr.port : 0

        const prevSandbox = process.env.CHUD_SANDBOX
        const prevSandboxNet = process.env.CHUD_SANDBOX_NET
        const prevBwrap = process.env.CHUD_BWRAP_PATH

        const shellLayer = AppNodeBuilder.build(Shell.node, [
          Location.node.replace(
            Layer.succeed(
              Location.Service,
              Location.Service.of(location(Location.Ref.make({ directory: AbsolutePath.make(workspaceDir) }))),
            ),
          ),
          Global.node.replace(Global.layerWith({ home: fakeHome, data: dataDir, state: stateDir, config: configDir, cache: tmp.path })),
          Config.node.replace(Config.testLayer()),
          PersistentPty.node.replace(disabledPersistentPtyLayer),
        ])

        const runCmd = (command: string) =>
          Effect.gen(function* () {
            const shell = yield* Shell.Service
            const started = yield* shell.create({ command, cwd: workspaceDir })
            return yield* shell.result(started)
          }).pipe(Effect.provide(shellLayer))

        try {
          process.env.CHUD_SANDBOX = "strict"
          delete process.env.CHUD_SANDBOX_NET
          delete process.env.CHUD_BWRAP_PATH

          // 1. Writing inside workspace succeeds
          const writeInside = yield* runCmd("echo inside_ok > allowed.txt")
          expect(writeInside.info.exit).toBe(0)
          expect(readFileSync(path.join(workspaceDir, "allowed.txt"), "utf8").trim()).toBe("inside_ok")

          // 2. Writing outside workspace is blocked by kernel read-only bind mount
          const escapedFile = path.join(outsideDir, "escaped.txt")
          const writeOutside = yield* runCmd(`touch ${JSON.stringify(escapedFile)}`)
          expect(writeOutside.info.exit).not.toBe(0)
          expect(existsSync(escapedFile)).toBeFalse()

          // 3. Reading ~/.ssh, ~/.aws, ~/.config/chud-code, and ~/.netrc is blocked by tmpfs / /dev/null blackout
          const credProbe = yield* runCmd(
            `cat ${JSON.stringify(path.join(fakeHome, ".ssh", "id_ed25519"))} ${JSON.stringify(path.join(fakeHome, ".aws", "credentials"))} ${JSON.stringify(path.join(configDir, "chud.jsonc"))} ${JSON.stringify(path.join(fakeHome, ".netrc"))} 2>&1 || true`,
          )
          const probeOut = credProbe.capture?.output ?? ""
          expect(probeOut).not.toContain("PRIVATE_SSH_KEY_MATERIAL")
          expect(probeOut).not.toContain("REAL_AWS_SECRET")
          expect(probeOut).not.toContain("CHUD_GLOBAL_CFG")
          expect(probeOut).not.toContain("NETRC_SECRET")

          // 4. Modifying .git/hooks or .chud inside workspace is blocked in strict mode
          const hookTamper = yield* runCmd("echo pwned > .git/hooks/pre-commit")
          expect(hookTamper.info.exit).not.toBe(0)
          expect(readFileSync(path.join(workspaceDir, ".git", "hooks", "pre-commit"), "utf8")).not.toContain("pwned")

          // 5. Outbound / localhost TCP access is blocked by --unshare-net
          const netBlocked = yield* runCmd(
            `${JSON.stringify(process.execPath)} -e "fetch('http://127.0.0.1:${port}/ping').then(r=>r.text()).then(console.log).catch(e=>{console.error(e.message);process.exit(7)})"`,
          )
          expect(netBlocked.info.exit).not.toBe(0)
          expect(httpHits).toBe(0)

          // Explicit network opt-in (CHUD_SANDBOX_NET=host) permits network while keeping filesystem sandboxed
          process.env.CHUD_SANDBOX_NET = "host"
          const netAllowed = yield* runCmd(
            `${JSON.stringify(process.execPath)} -e "fetch('http://127.0.0.1:${port}/ping').then(r=>r.text()).then(console.log)"`,
          )
          expect(netAllowed.info.exit).toBe(0)
          expect(netAllowed.capture?.output ?? "").toContain("HOST_NETWORK_REACHED")
          expect(httpHits).toBe(1)
          delete process.env.CHUD_SANDBOX_NET

          // 6. Child-process containment & cancellation
          const cancelled = yield* Effect.gen(function* () {
            const shell = yield* Shell.Service
            const started = yield* shell.create({ command: "sleep 30", cwd: workspaceDir })
            yield* Effect.sleep("100 millis")
            yield* shell.stop(started.id, "killed")
            return yield* shell.wait(started.id)
          }).pipe(Effect.provide(shellLayer))
          expect(cancelled.status).toBe("killed")

          // 7. Fail-closed when bwrap is unavailable: command NEVER runs unsandboxed!
          process.env.CHUD_BWRAP_PATH = path.join(tmp.path, "missing-bwrap-binary")
          const failClosedSentinel = path.join(workspaceDir, "must-never-exist.txt")
          const failClosedExit = yield* Effect.exit(runCmd(`touch ${JSON.stringify(failClosedSentinel)}`))
          expect(failClosedExit._tag).toBe("Failure")
          expect(existsSync(failClosedSentinel)).toBeFalse()
        } finally {
          if (prevSandbox === undefined) delete process.env.CHUD_SANDBOX
          else process.env.CHUD_SANDBOX = prevSandbox
          if (prevSandboxNet === undefined) delete process.env.CHUD_SANDBOX_NET
          else process.env.CHUD_SANDBOX_NET = prevSandboxNet
          if (prevBwrap === undefined) delete process.env.CHUD_BWRAP_PATH
          else process.env.CHUD_BWRAP_PATH = prevBwrap
        }
      }),
  )
})
