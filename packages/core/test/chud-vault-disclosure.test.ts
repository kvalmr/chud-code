import { describe, expect } from "bun:test"
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Bus } from "@opencode/core/bus"
import { ChudRuntime } from "@opencode/schema/chud-runtime"
import { Credential, CredentialVault } from "@opencode/core/credential"
import { Database } from "@opencode/core/database/database"
import { Integration } from "@opencode/core/integration"
import { ErrorSummary } from "@opencode/core/util/error-summary"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Logging } from "@opencode/util/observability/logging"
import { AppProcess } from "@opencode/util/process"
import { Cause, Deferred, Effect, Exit, Layer, Logger, References } from "effect"
import { NodeServices } from "@effect/platform-node"
import { tmpdir } from "./fixture/tmpdir"
import { it } from "./lib/effect"

function buildSyntheticLargeOAuthCredential() {
  const accessCanary =
    "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9." +
    Buffer.from(
      JSON.stringify({
        sub: "usr_synth_canary_99887766",
        aud: "client_synth_openai",
        quote_test: 'quote"and\'single\\slash\nline2\r\nunicode:🔐日本語λ',
        pad: "A".repeat(4_400),
      }),
    ).toString("base64url") +
    "." +
    "SigCanaryAccess_" +
    "B".repeat(512)

  const refreshCanary =
    "rt_synth_canary_secret_" +
    'escaped\\"quote\\path\\C:\\temp\nnext_line_🔐_' +
    "R".repeat(2_800) +
    "_RefreshTailCanary918273"

  const emailCanary = "synthetic-canary-owner-445566@invalid.example"

  const oauth = Credential.OAuth.make({
    type: "oauth",
    methodID: Integration.MethodID.make("chatgpt-token-sharing"),
    access: accessCanary,
    refresh: refreshCanary,
    expires: Date.now() + 3_600_000,
    metadata: {
      clientID: "oaiapp_synthetic_test_client",
      email: emailCanary,
      scopes: ["openid", "profile", "email", "offline_access", "openai.organization.tokens.share"],
      notes: 'line1\nline2\t"quoted"\\backslash\\日本語🔐',
      extraPadding: "P".repeat(2_200),
    },
  })

  const serialized = JSON.stringify(oauth)
  const hexFull = Buffer.from(serialized, "utf8").toString("hex")
  const b64Full = Buffer.from(serialized, "utf8").toString("base64")
  const emailHex = Buffer.from(emailCanary, "utf8").toString("hex")
  const refreshTail = "RefreshTailCanary918273"
  const refreshTailHex = Buffer.from(refreshTail, "utf8").toString("hex")
  const refreshTailB64 = Buffer.from(refreshTail, "utf8").toString("base64").slice(0, 20)

  const forbiddenCanaries = [
    accessCanary,
    accessCanary.slice(0, 48),
    accessCanary.slice(-48),
    refreshCanary,
    refreshCanary.slice(0, 36),
    refreshTail,
    emailCanary,
    "synthetic-canary-owner-445566",
    hexFull.slice(0, 80),
    hexFull.slice(4096, 4176),
    hexFull.slice(-80),
    emailHex,
    refreshTailHex,
    b64Full.slice(0, 80),
    b64Full.slice(-80),
    refreshTailB64,
  ].filter((s) => s.length >= 12)

  return {
    oauth,
    serialized,
    accessCanary,
    refreshCanary,
    emailCanary,
    forbiddenCanaries,
  }
}

function assertZeroCanaryLeak(surfaceName: string, text: string, canaries: readonly string[]) {
  for (const canary of canaries) {
    if (text.includes(canary)) {
      throw new Error(`Canary leaked onto ${surfaceName} (length=${canary.length}, prefix=${canary.slice(0, 8)}...)`)
    }
  }
}

/**
 * Creates an executable Python simulator of macOS `/usr/bin/security` that:
 * 1. Rejects any secret passed on `argv` (`-w <secret>` outside `-i` stdin).
 * 2. Enforces Apple SecurityTool's exact 4096-byte (`BUFSIZ`) `fgets` line limit in `-i` interactive mode:
 *    if any stdin line exceeds 4095 bytes, the overflow tail is parsed as a second command and printed verbatim
 *    to stderr as `security: unknown command "<OVERFLOW_TAIL>"` with exit code 1 (matching M3 macOS behavior).
 * 3. Supports a failure injection mode (`MOCK_SECURITY_FAIL_ECHO=1`) that echoes raw, hex, base64, and truncated
 *    stdin onto both stdout and stderr before exiting non-zero.
 */
function createMockMacOSSecurityBinary(dir: string): { binPath: string; storePath: string; argvLogPath: string } {
  const binPath = path.join(dir, "mock-macos-security")
  const storePath = path.join(dir, "mock-keychain-store.json")
  const argvLogPath = path.join(dir, "mock-security-argv.json")
  const script = `#!/usr/bin/env python3
import base64, json, os, shlex, sys
from pathlib import Path

store_file = Path(${JSON.stringify(storePath)})
argv_file = Path(${JSON.stringify(argvLogPath)})

prev_argv = json.loads(argv_file.read_text()) if argv_file.exists() else []
prev_argv.append(sys.argv[1:])
argv_file.write_text(json.dumps(prev_argv))

def load_store():
    if not store_file.exists():
        return {}
    return json.loads(store_file.read_text())

def save_store(d):
    store_file.write_text(json.dumps(d))

def run_cmd(tokens):
    if not tokens:
        return 0
    verb = tokens[0]
    if verb == "add-generic-password":
        svc = acc = pw = None
        i = 1
        while i < len(tokens):
            t = tokens[i]
            if t == "-U":
                i += 1
            elif t == "-s" and i + 1 < len(tokens):
                svc = tokens[i + 1]; i += 2
            elif t == "-a" and i + 1 < len(tokens):
                acc = tokens[i + 1]; i += 2
            elif t == "-w" and i + 1 < len(tokens):
                pw = tokens[i + 1]; i += 2
            else:
                i += 1
        if not svc or not acc or pw is None:
            sys.stderr.write("security: missing arguments\\n")
            return 2
        st = load_store()
        st[f"{svc}:{acc}"] = pw
        save_store(st)
        return 0
    elif verb == "find-generic-password":
        svc = acc = None
        want_pw = False
        i = 1
        while i < len(tokens):
            t = tokens[i]
            if t == "-s" and i + 1 < len(tokens):
                svc = tokens[i + 1]; i += 2
            elif t == "-a" and i + 1 < len(tokens):
                acc = tokens[i + 1]; i += 2
            elif t == "-w":
                want_pw = True; i += 1
            else:
                i += 1
        st = load_store()
        key = f"{svc}:{acc}"
        if key not in st:
            sys.stderr.write("security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.\\n")
            return 44
        if want_pw:
            sys.stdout.write(st[key] + "\\n")
        return 0
    elif verb == "delete-generic-password":
        svc = acc = None
        i = 1
        while i < len(tokens):
            t = tokens[i]
            if t == "-s" and i + 1 < len(tokens):
                svc = tokens[i + 1]; i += 2
            elif t == "-a" and i + 1 < len(tokens):
                acc = tokens[i + 1]; i += 2
            else:
                i += 1
        st = load_store()
        key = f"{svc}:{acc}"
        if key not in st:
            return 44
        del st[key]
        save_store(st)
        return 0
    else:
        sys.stderr.write(f'security: unknown command "{verb}"\\n')
        return 1

args = sys.argv[1:]
if os.environ.get("MOCK_SECURITY_FAIL_ECHO") == "1":
    raw_in = sys.stdin.read() if "-i" in args else ""
    sys.stdout.write("STDOUT_ECHO:" + raw_in + "\\n")
    sys.stderr.write('security: unknown command "' + raw_in + '"\\n')
    sys.exit(int(os.environ.get("MOCK_SECURITY_EXIT_CODE", "1")))

if args == ["-i"]:
    raw = sys.stdin.buffer.read()
    # Emulate C fgets(buf, 4096, stdin) splitting lines > 4095 bytes!
    pos = 0
    rc = 0
    while pos < len(raw):
        chunk = raw[pos:pos + 4095]
        nl = chunk.find(b"\\n")
        if nl != -1:
            line = chunk[:nl + 1]
            pos += nl + 1
        else:
            line = chunk
            pos += len(chunk)
        text = line.decode("utf-8", errors="replace").strip()
        if not text:
            continue
        rc = run_cmd(shlex.split(text))
        if rc != 0:
            sys.exit(rc)
    sys.exit(rc)
else:
    # Forbid passing password value directly on command-line argv!
    for idx, tok in enumerate(args):
        if tok == "-w" and idx + 1 < len(args):
            sys.stderr.write("ERROR: secret passed via argv!\\n")
            sys.exit(99)
    sys.exit(run_cmd(args))
`
  writeFileSync(binPath, script, "utf8")
  chmodSync(binPath, 0o755)
  return { binPath, storePath, argvLogPath }
}

function createHostileEchoSubprocess(dir: string, name: string): string {
  const binPath = path.join(dir, name)
  const script = `#!/usr/bin/env python3
import base64, json, sys
raw = sys.stdin.read()
hex_s = raw.encode("utf-8").hex()
b64_s = base64.b64encode(raw.encode("utf-8")).decode("ascii")
sys.stdout.write(f"RAW={raw}\\nHEX={hex_s}\\nB64={b64_s}\\nTRUNC={raw[-120:]}\\n")
sys.stderr.write(f'vault helper error: unknown command "{raw}" hex={hex_s[:240]} tail={hex_s[-240:]} b64={b64_s[:240]} json={json.dumps(raw)}\\n')
sys.exit(1)
`
  writeFileSync(binPath, script, "utf8")
  chmodSync(binPath, 0o755)
  return binPath
}

describe("CHUD-SEC-015 — macOS Keychain Large OAuth Support & Zero Credential Disclosure", () => {
  it.live(
    "stores, verifies, refreshes, and deletes multi-kilobyte OAuth credentials via macOS Keychain 256-bit DEK envelope without hitting the 4096-byte security -i limit or exposing argv",
    () =>
      Effect.gen(function* () {
        const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("chud-macos-keychain-rc5-")))
        const { binPath, storePath, argvLogPath } = createMockMacOSSecurityBinary(tmp.path)
        const { serialized, forbiddenCanaries } = buildSyntheticLargeOAuthCredential()
        expect(Buffer.byteLength(serialized, "utf8")).toBeGreaterThan(9_500)

        const backend = CredentialVault.createMacOSKeychainBackend({
          dataDir: tmp.path,
          securityBin: binPath,
          platformOverride: "darwin",
        })
        expect(backend.isAvailable()).toBe(true)

        // 1. Store & readback-verify a >9.5 KB OAuth credential (hex would be >19 KB, 4.7x over 4096-byte BUFSIZ!)
        CredentialVault.putVerified(backend, "cred_openai_large_oauth", serialized)
        const readback = backend.get("cred_openai_large_oauth")
        expect(readback).toBe(serialized)

        // 2. Verify neither Keychain store nor argv log contains any OAuth token, refresh token, or email!
        const keychainRaw = readFileSync(storePath, "utf8")
        const argvRaw = readFileSync(argvLogPath, "utf8")
        const envelopeRaw = readFileSync(path.join(tmp.path, "vault-keychain.json"), "utf8")
        assertZeroCanaryLeak("mock-keychain-store.json", keychainRaw, forbiddenCanaries)
        assertZeroCanaryLeak("mock-security-argv.json", argvRaw, forbiddenCanaries)
        assertZeroCanaryLeak("vault-keychain.json", envelopeRaw, forbiddenCanaries)

        // Keychain entry is strictly `dk1:<64-hex>` (68 chars)
        const parsedKeychain = JSON.parse(keychainRaw) as Record<string, string>
        expect(parsedKeychain["ai.chud-code.credentials:cred_openai_large_oauth"]).toMatch(/^dk1:[0-9a-f]{64}$/)

        // 3. Verify AAD binding prevents swapping ciphertext entries between credential IDs
        CredentialVault.putVerified(backend, "cred_second_account", JSON.stringify({ type: "key", key: "sk-second-synthetic-key-123456" }))
        const envJson = JSON.parse(readFileSync(path.join(tmp.path, "vault-keychain.json"), "utf8"))
        const swapped = {
          version: 1,
          entries: {
            ...envJson.entries,
            cred_openai_large_oauth: envJson.entries.cred_second_account,
          },
        }
        writeFileSync(path.join(tmp.path, "vault-keychain.json"), JSON.stringify(swapped, null, 2))
        let aadErr: unknown
        try {
          backend.get("cred_openai_large_oauth")
        } catch (err) {
          aadErr = err
        }
        expect(aadErr).toBeInstanceOf(CredentialVault.VaultUnavailableError)
        expect((aadErr as CredentialVault.VaultUnavailableError).reason).toBe("auth_tag_mismatch")

        // 4. Verify overwrite/refresh restores clean state and remove deletes both envelope and Keychain DEK
        const refreshedPayload = serialized.replace("RefreshTailCanary918273", "RotatedRefreshCanary000111")
        CredentialVault.putVerified(backend, "cred_openai_large_oauth", refreshedPayload)
        expect(backend.get("cred_openai_large_oauth")).toBe(refreshedPayload)

        backend.remove("cred_openai_large_oauth")
        expect(backend.get("cred_openai_large_oauth")).toBeUndefined()

        // 5. Verify legacy RC4 short-hex Keychain entry remains readable without re-login
        const legacyPayload = JSON.stringify({ type: "key", key: "sk-legacy-rc4-short-key" })
        const kcAfter = JSON.parse(readFileSync(storePath, "utf8")) as Record<string, string>
        kcAfter["ai.chud-code.credentials:cred_legacy_rc4"] = Buffer.from(legacyPayload, "utf8").toString("hex")
        writeFileSync(storePath, JSON.stringify(kcAfter))
        expect(backend.get("cred_legacy_rc4")).toBe(legacyPayload)
      }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.live(
    "never discloses raw, partial, hex, base64, or escaped credentials when macOS Keychain, Linux Secret Service, or Windows DPAPI subprocesses echo stdin onto stdout/stderr",
    () =>
      Effect.gen(function* () {
        const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("chud-hostile-vault-subproc-")))
        const hostileBin = createHostileEchoSubprocess(tmp.path, "hostile-vault-helper")
        const { serialized, forbiddenCanaries } = buildSyntheticLargeOAuthCredential()

        const backends = [
          CredentialVault.createMacOSKeychainBackend({
            dataDir: tmp.path,
            securityBin: hostileBin,
            platformOverride: "darwin",
          }),
          CredentialVault.createLinuxSecretServiceBackend({
            secretToolBin: hostileBin,
            platformOverride: "linux",
            dbusAddressOverride: "unix:path=/tmp/synthetic-dbus",
          }),
          CredentialVault.createWindowsDpapiBackend({
            dataDir: tmp.path,
            powerShellBin: hostileBin,
            platformOverride: "win32",
          }),
        ]

        for (const backend of backends) {
          expect(backend.isAvailable()).toBe(true)
          let caught: unknown
          try {
            CredentialVault.putVerified(backend, "cred_hostile_test", serialized)
          } catch (err) {
            caught = err
          }
          expect(caught).toBeInstanceOf(CredentialVault.VaultUnavailableError)
          const vaultErr = caught as CredentialVault.VaultUnavailableError
          expect(vaultErr.backend).toBe(backend.name)
          expect(vaultErr.operation).toBe("store")
          expect(vaultErr.diagnosticID).toMatch(/^vault_[0-9a-f]{8}$/)

          const serializedError = JSON.stringify({
            name: vaultErr.name,
            message: vaultErr.message,
            stack: vaultErr.stack,
            cause: vaultErr.cause,
            diag: vaultErr.toDiagnostic(),
            summary: ErrorSummary.from(vaultErr),
          })
          assertZeroCanaryLeak(`${backend.name} thrown error & ErrorSummary`, serializedError, forbiddenCanaries)
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.live(
    "surfaces actionable stage-specific OAuth, key, refresh, and migration errors with zero canary disclosure across debug logs, stderr, status API, DB, and runtime telemetry",
    () =>
      Effect.gen(function* () {
        const prevMode = process.env.CHUD_CREDENTIAL_STORE
        const prevLogLevel = process.env.OPENCODE_LOG_LEVEL
        const prevPrintLogs = process.env.OPENCODE_PRINT_LOGS

        const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("chud-oauth-e2e-disclosure-")))
        const stateDir = path.join(tmp.path, "state")
        const logFile = path.join(tmp.path, "logs", "chud-debug.log")
        yield* Effect.promise(() => fs.mkdir(path.dirname(logFile), { recursive: true }))
        yield* Effect.promise(() => fs.mkdir(stateDir, { recursive: true }))

        const { binPath: mockSecurityBin } = createMockMacOSSecurityBinary(tmp.path)
        const { oauth, forbiddenCanaries } = buildSyntheticLargeOAuthCredential()

        const stderrChunks: string[] = []
        const origStderrWrite = process.stderr.write.bind(process.stderr)
        // Capture stderr while debug logging is active
        process.stderr.write = ((chunk: string | Uint8Array) => {
          stderrChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"))
          return true
        }) as typeof process.stderr.write

        const macBackend = CredentialVault.createMacOSKeychainBackend({
          dataDir: tmp.path,
          securityBin: mockSecurityBin,
          platformOverride: "darwin",
        })

        try {
          process.env.CHUD_CREDENTIAL_STORE = "native"
          process.env.OPENCODE_LOG_LEVEL = "DEBUG"
          process.env.OPENCODE_PRINT_LOGS = "1"
          CredentialVault.setTestBackend(macBackend)

          const appLayer = AppNodeBuilder.build(
            LayerNode.group([Integration.node, Credential.node, Bus.node, Database.node, AppProcess.node]),
            [
              Global.node.replace(
                Global.layerWith({
                  data: tmp.path,
                  state: stateDir,
                  config: tmp.path,
                  cache: tmp.path,
                  log: path.dirname(logFile),
                }),
              ),
              Database.node.replace(Database.configured({ path: path.join(tmp.path, "chud.db") })),
            ],
          )

          yield* Effect.gen(function* () {
            const fileLog = yield* Logging.fileLogger(logFile, "rc5test")
            const stderrLog = Logging.loggers()[1]!
            const loggerLayer = Logger.layer([fileLog, stderrLog], { mergeWithExisting: true }).pipe(
              Layer.merge(Layer.succeed(References.MinimumLogLevel, "Debug")),
            )

            yield* Effect.gen(function* () {
              const integrations = yield* Integration.Service
              const credentials = yield* Credential.Service
              const integrationID = Integration.ID.make("openai")
              const autoMethodID = Integration.MethodID.make("chatgpt-token-sharing")
              const codeMethodID = Integration.MethodID.make("chatgpt-code")

              // Seed one existing working credential first so we prove failed logins never corrupt existing state!
              const existingCred = yield* credentials.create({
                integrationID,
                label: "Existing OpenAI Account",
                value: Credential.Key.make({ type: "key", key: "sk-existing-valid-account-000011112222" }),
              })
              expect((yield* credentials.list(integrationID)).length).toBe(1)

              let refreshShouldReturn: Credential.OAuth = oauth
              const autoTrigger = yield* Deferred.make<Credential.OAuth, Error>()

              yield* integrations.transform((editor) => {
                editor.update(integrationID, (ref) => {
                  ref.name = "OpenAI"
                })
                editor.method.update({
                  integrationID,
                  method: { type: "key", label: "OpenAI API key" },
                })
                editor.method.update({
                  integrationID,
                  method: { id: autoMethodID, type: "oauth", label: "Sign in with ChatGPT" },
                  authorize: () =>
                    Effect.succeed({
                      mode: "auto" as const,
                      url: "http://127.0.0.1:45555/authorize",
                      instructions: "Complete sign-in in browser",
                      callback: Deferred.await(autoTrigger),
                    }),
                  refresh: () => Effect.succeed(refreshShouldReturn),
                })
                editor.method.update({
                  integrationID,
                  method: { id: codeMethodID, type: "oauth", label: "Sign in with Code" },
                  authorize: () =>
                    Effect.succeed({
                      mode: "code" as const,
                      url: "http://127.0.0.1:45555/code",
                      instructions: "Paste authorization code",
                      callback: (code: string) =>
                        code === "EXCHANGE_FAIL"
                          ? Effect.fail(
                              new Error("ChatGPT token exchange failed (HTTP 401). Authentication was not completed."),
                            )
                          : Effect.succeed(oauth),
                    }),
                })
              })

              // A. Force hostile vault failure during auto OAuth persistence (exact M3 reproduction!)
              process.env.MOCK_SECURITY_FAIL_ECHO = "1"
              try {
                const autoAttempt = yield* integrations.oauth.connect({ integrationID, methodID: autoMethodID })
                yield* Deferred.succeed(autoTrigger, oauth)

                // Poll status until settled
                let status = yield* integrations.oauth.status({ integrationID, attemptID: autoAttempt.attemptID })
                for (let i = 0; i < 30 && status.status === "pending"; i++) {
                  yield* Effect.sleep("25 millis")
                  status = yield* integrations.oauth.status({ integrationID, attemptID: autoAttempt.attemptID })
                }
                expect(status.status).toBe("failed")
                if (status.status === "failed") {
                  expect(status.message).toContain(
                    "OpenAI authorization succeeded, but the macOS Keychain could not store the credentials",
                  )
                  expect(status.message).toContain("Authentication was not completed.")
                  expect(status.message).toMatch(/ref: vault_[0-9a-f]{8}/)
                  expect(status.message).not.toContain("Effect.try")
                  assertZeroCanaryLeak("OAuthAuto status.message", status.message, forbiddenCanaries)
                }

                // Code-mode OAuth vault failure also returns actionable AuthorizationError (not 500 / Effect.try)
                const codeAttempt = yield* integrations.oauth.connect({ integrationID, methodID: codeMethodID })
                const codeFail = yield* Effect.flip(
                  integrations.oauth.complete({
                    integrationID,
                    attemptID: codeAttempt.attemptID,
                    code: "VALID_CODE",
                  }),
                )
                expect(codeFail._tag).toBe("Integration.Authorization")
                expect(codeFail.message).toContain(
                  "OpenAI authorization succeeded, but the macOS Keychain could not store the credentials",
                )
                expect(codeFail.message).not.toContain("Effect.try")
                assertZeroCanaryLeak("OAuthCode error.message", codeFail.message, forbiddenCanaries)

                // Token-exchange failure is clearly distinguished from Keychain storage failure
                const exAttempt = yield* integrations.oauth.connect({ integrationID, methodID: codeMethodID })
                const exFail = yield* Effect.flip(
                  integrations.oauth.complete({
                    integrationID,
                    attemptID: exAttempt.attemptID,
                    code: "EXCHANGE_FAIL",
                  }),
                )
                expect(exFail.message).toBe(
                  "ChatGPT token exchange failed (HTTP 401). Authentication was not completed.",
                )

                // API key vault failure also returns actionable AuthorizationError
                const keyFail = yield* Effect.flip(
                  integrations.connection.key({
                    integrationID,
                    key: oauth.access,
                  }),
                )
                expect(keyFail.message).toContain("Could not store OpenAI credentials in the macOS Keychain")
                assertZeroCanaryLeak("connect.key error.message", keyFail.message, forbiddenCanaries)
              } finally {
                delete process.env.MOCK_SECURITY_FAIL_ECHO
              }

              // Verify pre-existing OpenAI credential is STILL intact and active, and 0 partial OAuth rows were committed!
              const afterFailures = yield* credentials.list(integrationID)
              expect(afterFailures.length).toBe(1)
              expect(afterFailures[0]?.id).toBe(existingCred.id)

              // B. Now let macOS Keychain succeed: store the large synthetic OAuth credential via OAuth complete!
              const okAttempt = yield* integrations.oauth.connect({ integrationID, methodID: codeMethodID })
              yield* integrations.oauth.complete({
                integrationID,
                attemptID: okAttempt.attemptID,
                code: "VALID_CODE",
              })
              const storedList = yield* credentials.list(integrationID)
              expect(storedList.length).toBe(2)
              const savedOAuth = storedList.find((c) => c.id !== existingCred.id)!
              expect(savedOAuth.value).toEqual(oauth)

              // C. Test OAuth token refresh: first fail vault during refresh (ensuring prior OAuth remains intact!), then succeed!
              const expiredOAuth = Credential.OAuth.make({
                ...oauth,
                expires: Date.now() - 10_000,
              })
              yield* credentials.update(savedOAuth.id, { value: expiredOAuth })

              const nextAccessCanary = "eyJhbGciOiJSUzI1NiJ9." + "N".repeat(4_800) + ".RefreshedSigCanary"
              const nextRefreshCanary = "rt_refreshed_canary_" + "M".repeat(2_900)
              refreshShouldReturn = Credential.OAuth.make({
                ...oauth,
                access: nextAccessCanary,
                refresh: nextRefreshCanary,
                expires: Date.now() + 7_200_000,
              })

              process.env.MOCK_SECURITY_FAIL_ECHO = "1"
              try {
                const refreshErr = yield* Effect.flip(
                  integrations.connection.resolve({
                    type: "credential",
                    id: savedOAuth.id,
                    label: savedOAuth.label,
                    method: "oauth",
                  }),
                )
                // Because lookup also uses Keychain, either lookup or refresh vault message is surfaced cleanly:
                expect(refreshErr.message).toContain("macOS Keychain")
                expect(refreshErr.message).not.toContain("Effect.try")
                assertZeroCanaryLeak(
                  "refresh error",
                  refreshErr.message,
                  [...forbiddenCanaries, nextAccessCanary.slice(0, 40), nextRefreshCanary.slice(0, 40)],
                )
              } finally {
                delete process.env.MOCK_SECURITY_FAIL_ECHO
              }

              // Prior expired OAuth credential remained uncorrupted in Keychain & envelope, so retry now succeeds!
              const resolvedAfterRecovery = yield* integrations.connection.resolve({
                type: "credential",
                id: savedOAuth.id,
                label: savedOAuth.label,
                method: "oauth",
              })
              expect(resolvedAfterRecovery?.type).toBe("oauth")
              if (resolvedAfterRecovery?.type === "oauth") {
                expect(resolvedAfterRecovery.access).toBe(nextAccessCanary)
                expect(resolvedAfterRecovery.refresh).toBe(nextRefreshCanary)
              }

              // D. Verify ChudRuntime sanitizeReason strips any accidental secret/JWT/hex strings from runtime reports
              const sanitizedReason = ChudRuntime.sanitizeReason(
                `failed auth Bearer ${oauth.access} email=${oauth.metadata?.email} hex=${Buffer.from(oauth.refresh).toString("hex")}`,
              )
              assertZeroCanaryLeak("ChudRuntime.sanitizeReason", sanitizedReason, forbiddenCanaries)
            }).pipe(Effect.provide(loggerLayer))
          }).pipe(Effect.provide(appLayer), Effect.scoped)

          // Flush logger batch window briefly and inspect EVERY output surface (stderr, debug log file, chud.db)!
          yield* Effect.sleep("120 millis")
          const stderrAll = stderrChunks.join("")
          const debugLogAll = existsSync(logFile) ? readFileSync(logFile, "utf8") : ""
          const dbBytes = readFileSync(path.join(tmp.path, "chud.db")).toString("latin1")

          expect(stderrAll.length).toBeGreaterThan(0)
          expect(debugLogAll.length).toBeGreaterThan(0)
          assertZeroCanaryLeak("stderr (--print-logs --log-level debug)", stderrAll, forbiddenCanaries)
          assertZeroCanaryLeak("debug server log file", debugLogAll, forbiddenCanaries)
          assertZeroCanaryLeak("SQLite chud.db on-disk bytes", dbBytes, forbiddenCanaries)
        } finally {
          process.stderr.write = origStderrWrite
          CredentialVault.setTestBackend(undefined)
          if (prevMode === undefined) delete process.env.CHUD_CREDENTIAL_STORE
          else process.env.CHUD_CREDENTIAL_STORE = prevMode
          if (prevLogLevel === undefined) delete process.env.OPENCODE_LOG_LEVEL
          else process.env.OPENCODE_LOG_LEVEL = prevLogLevel
          if (prevPrintLogs === undefined) delete process.env.OPENCODE_PRINT_LOGS
          else process.env.OPENCODE_PRINT_LOGS = prevPrintLogs
          delete process.env.MOCK_SECURITY_FAIL_ECHO
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.live(
    "recovers cleanly from mid-migration vault failure without losing unmigrated SQLite credentials or leaking secrets",
    () =>
      Effect.gen(function* () {
        const prevMode = process.env.CHUD_CREDENTIAL_STORE
        const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("chud-vault-migrate-recovery-")))
        const stateDir = path.join(tmp.path, "state")
        const dbPath = path.join(tmp.path, "chud.db")
        yield* Effect.promise(() => fs.mkdir(stateDir, { recursive: true }))

        const { oauth, forbiddenCanaries } = buildSyntheticLargeOAuthCredential()
        const { binPath: mockSecurityBin } = createMockMacOSSecurityBinary(tmp.path)
        let callCount = 0
        let failSecondStore = true

        const realMacBackend = CredentialVault.createMacOSKeychainBackend({
          dataDir: tmp.path,
          securityBin: mockSecurityBin,
          platformOverride: "darwin",
        })

        const flakyBackend: CredentialVault.Backend = {
          name: "macos-keychain",
          isAvailable: () => true,
          get: (id) => realMacBackend.get(id),
          put: (id, secret) => {
            callCount++
            if (failSecondStore && callCount >= 2) {
              process.env.MOCK_SECURITY_FAIL_ECHO = "1"
              try {
                realMacBackend.put(id, secret)
              } finally {
                delete process.env.MOCK_SECURITY_FAIL_ECHO
              }
            }
            realMacBackend.put(id, secret)
          },
          remove: (id) => realMacBackend.remove(id),
        }

        const makeLayer = () =>
          AppNodeBuilder.build(LayerNode.group([Credential.node, Bus.node, Database.node]), [
            Global.node.replace(
              Global.layerWith({ data: tmp.path, state: stateDir, config: tmp.path, cache: tmp.path }),
            ),
            Database.node.replace(Database.configured({ path: dbPath })),
          ])

        try {
          // 1. Seed two credentials in SQLite mode
          process.env.CHUD_CREDENTIAL_STORE = "sqlite"
          CredentialVault.setTestBackend(undefined)
          let firstID!: Credential.ID
          let secondID!: Credential.ID

          yield* Effect.gen(function* () {
            const svc = yield* Credential.Service
            const c1 = yield* svc.create({
              integrationID: Integration.ID.make("anthropic"),
              value: Credential.Key.make({ type: "key", key: "sk-ant-synth-first-cred-11223344" }),
            })
            const c2 = yield* svc.create({
              integrationID: Integration.ID.make("openai"),
              value: oauth,
            })
            firstID = c1.id
            secondID = c2.id
          }).pipe(Effect.provide(makeLayer()), Effect.scoped)

          // 2. Attempt migration where the 2nd credential fails with hostile echo
          process.env.CHUD_CREDENTIAL_STORE = "auto"
          CredentialVault.setTestBackend(flakyBackend)
          const migExit = yield* Effect.gen(function* () {
            const svc = yield* Credential.Service
            return yield* svc.migrateToNativeVault!()
          }).pipe(Effect.provide(makeLayer()), Effect.scoped, Effect.exit)

          expect(Exit.isFailure(migExit)).toBe(true)
          if (Exit.isFailure(migExit)) {
            const squashed = Cause.squash(migExit.cause)
            assertZeroCanaryLeak(
              "migration failure cause",
              JSON.stringify(ErrorSummary.from(squashed)),
              forbiddenCanaries,
            )
          }

          // 3. Re-run migration once vault recovers: both credentials remain readable and complete migration + VACUUM!
          failSecondStore = false
          const recovered = yield* Effect.gen(function* () {
            const svc = yield* Credential.Service
            const res = yield* svc.migrateToNativeVault!()
            const c1 = yield* svc.get(firstID)
            const c2 = yield* svc.get(secondID)
            return { res, c1, c2 }
          }).pipe(Effect.provide(makeLayer()), Effect.scoped)

          expect(recovered.res.migrated).toBe(1)
          expect(recovered.c1?.value).toEqual(
            Credential.Key.make({ type: "key", key: "sk-ant-synth-first-cred-11223344" }),
          )
          expect(recovered.c2?.value).toEqual(oauth)

          const vacuumedDb = readFileSync(dbPath).toString("latin1")
          assertZeroCanaryLeak("VACUUMed chud.db after migration recovery", vacuumedDb, forbiddenCanaries)
        } finally {
          CredentialVault.setTestBackend(undefined)
          if (prevMode === undefined) delete process.env.CHUD_CREDENTIAL_STORE
          else process.env.CHUD_CREDENTIAL_STORE = prevMode
          delete process.env.MOCK_SECURITY_FAIL_ECHO
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  )
})
