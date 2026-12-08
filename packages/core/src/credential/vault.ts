export * as CredentialVault from "./vault.js"

import { spawnSync } from "node:child_process"
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { FileSecurity } from "@opencode/util/file-security"
import { Global } from "@opencode/util/global"
import { isRecord } from "@opencode/util/record"
import { which } from "../util/which.js"

export const VAULT_METHOD_ID = "__chud_vault__"

export type Mode = "auto" | "native" | "sqlite"

export type VaultOperation = "lookup" | "store" | "delete" | "verify" | "migrate" | "policy"

export type VaultFailureReason =
  | "backend_unavailable"
  | "subprocess_spawn_failed"
  | "subprocess_timeout"
  | "access_denied_or_locked"
  | "keychain_interaction_disallowed"
  | "command_rejected"
  | "non_zero_exit"
  | "empty_output"
  | "corrupt_envelope"
  | "auth_tag_mismatch"
  | "readback_mismatch"
  | "storage_io_error"
  | "invalid_account"

export interface Backend {
  readonly name: string
  readonly isAvailable: () => boolean
  readonly get: (credentialID: string) => string | undefined
  readonly put: (credentialID: string, secretPayload: string) => void
  readonly remove: (credentialID: string) => void
}

export interface VaultDiagnostic {
  readonly backend: string
  readonly operation: VaultOperation
  readonly reason: VaultFailureReason
  readonly exitStatus?: number | null
  readonly diagnosticID: string
}

export function createDiagnosticID(): string {
  return `vault_${randomBytes(4).toString("hex")}`
}

export function backendDisplayName(backendName: string): string {
  switch (backendName) {
    case "macos-keychain":
      return "macOS Keychain"
    case "linux-secret-service":
      return "Linux Secret Service"
    case "windows-dpapi":
      return "Windows DPAPI credential vault"
    default:
      return `OS credential vault (${backendName})`
  }
}

export function reasonSummary(reason: VaultFailureReason): string {
  switch (reason) {
    case "backend_unavailable":
      return "vault service unavailable"
    case "subprocess_spawn_failed":
      return "vault helper could not be launched"
    case "subprocess_timeout":
      return "vault operation timed out"
    case "access_denied_or_locked":
      return "vault is locked or access was denied"
    case "keychain_interaction_disallowed":
      return "Keychain interaction is disallowed in this session (unlock login Keychain)"
    case "command_rejected":
      return "vault helper rejected command parameters"
    case "non_zero_exit":
      return "vault helper returned an error"
    case "empty_output":
      return "vault helper returned empty output"
    case "corrupt_envelope":
      return "stored credential envelope is unreadable"
    case "auth_tag_mismatch":
      return "stored credential integrity check failed"
    case "readback_mismatch":
      return "post-write readback verification failed"
    case "storage_io_error":
      return "local vault envelope file could not be written"
    case "invalid_account":
      return "invalid credential identifier"
  }
}

function formatSafeVaultMessage(diag: VaultDiagnostic): string {
  const label = backendDisplayName(diag.backend)
  const exitPart = typeof diag.exitStatus === "number" ? `, exit ${diag.exitStatus}` : ""
  return `${label} ${diag.operation} failed (${reasonSummary(diag.reason)}${exitPart}; ref: ${diag.diagnosticID}).`
}

export class VaultUnavailableError extends Error {
  readonly _tag = "CredentialVault.UnavailableError"
  readonly backend: string
  readonly operation: VaultOperation
  readonly reason: VaultFailureReason
  readonly exitStatus?: number | null
  readonly diagnosticID: string

  constructor(input: string | (Omit<VaultDiagnostic, "diagnosticID"> & { readonly diagnosticID?: string })) {
    if (typeof input === "string") {
      const diagnosticID = createDiagnosticID()
      super(input)
      this.name = "CredentialVault.UnavailableError"
      this.backend = "native"
      this.operation = "policy"
      this.reason = "backend_unavailable"
      this.diagnosticID = diagnosticID
      return
    }
    const diagnosticID = input.diagnosticID ?? createDiagnosticID()
    const full: VaultDiagnostic = { ...input, diagnosticID }
    super(formatSafeVaultMessage(full))
    this.name = "CredentialVault.UnavailableError"
    this.backend = full.backend
    this.operation = full.operation
    this.reason = full.reason
    this.exitStatus = full.exitStatus
    this.diagnosticID = diagnosticID
  }

  toDiagnostic(): VaultDiagnostic {
    return {
      backend: this.backend,
      operation: this.operation,
      reason: this.reason,
      ...(this.exitStatus !== undefined ? { exitStatus: this.exitStatus } : {}),
      diagnosticID: this.diagnosticID,
    }
  }
}

export class VaultVerificationError extends Error {
  readonly _tag = "CredentialVault.VerificationError"
  readonly backend: string
  readonly operation: VaultOperation = "verify"
  readonly reason: VaultFailureReason
  readonly diagnosticID: string

  constructor(input: { readonly backend: string; readonly reason?: VaultFailureReason; readonly diagnosticID?: string }) {
    const diagnosticID = input.diagnosticID ?? createDiagnosticID()
    const reason = input.reason ?? "readback_mismatch"
    super(
      formatSafeVaultMessage({
        backend: input.backend,
        operation: "verify",
        reason,
        diagnosticID,
      }),
    )
    this.name = "CredentialVault.VerificationError"
    this.backend = input.backend
    this.reason = reason
    this.diagnosticID = diagnosticID
  }

  toDiagnostic(): VaultDiagnostic {
    return {
      backend: this.backend,
      operation: this.operation,
      reason: this.reason,
      diagnosticID: this.diagnosticID,
    }
  }
}

export function isVaultError(error: unknown): error is VaultUnavailableError | VaultVerificationError {
  return error instanceof VaultUnavailableError || error instanceof VaultVerificationError
}

/**
 * Classifies a subprocess failure into an allowlisted `VaultFailureReason` WITHOUT ever copying
 * any characters from `stdout` or `stderr` into the returned value or thrown Error.
 */
function classifySubprocessFailure(input: {
  readonly backend: string
  readonly status: number | null
  readonly signal: NodeJS.Signals | null
  readonly spawnError?: Error
  readonly stderr?: string
}): VaultFailureReason {
  const errCode =
    input.spawnError && "code" in input.spawnError && typeof input.spawnError.code === "string"
      ? input.spawnError.code
      : undefined
  if (errCode === "ETIMEDOUT" || input.signal === "SIGTERM" || input.signal === "SIGKILL") {
    return "subprocess_timeout"
  }
  if (errCode === "ENOENT") {
    return "backend_unavailable"
  }
  if (input.spawnError) {
    return "subprocess_spawn_failed"
  }

  if (input.backend === "macos-keychain") {
    // Documented macOS Security framework / `/usr/bin/security` exit statuses:
    // 36 = errSecInteractionNotAllowed, 51 = errSecAuthFailed, 128 = userCanceledErr
    if (input.status === 36) return "keychain_interaction_disallowed"
    if (input.status === 51 || input.status === 128) return "access_denied_or_locked"
  }

  const stderrSample = (input.stderr ?? "").slice(0, 512)
  if (/interaction is not allowed/i.test(stderrSample)) {
    return "keychain_interaction_disallowed"
  }
  if (/user canceled|user cancelled|auth(?:entication)? failed|access denied|permission denied|is locked|cannot unlock/i.test(stderrSample)) {
    return "access_denied_or_locked"
  }
  if (/unknown command|invalid option|unrecognized option|usage:/i.test(stderrSample)) {
    return "command_rejected"
  }
  return "non_zero_exit"
}

let injectedBackend: Backend | undefined

export function setTestBackend(backend: Backend | undefined): void {
  injectedBackend = backend
}

export function getTestBackend(): Backend | undefined {
  return injectedBackend
}

export function resolveMode(env: NodeJS.ProcessEnv = process.env): Mode {
  const raw = env.CHUD_CREDENTIAL_STORE?.trim().toLowerCase()
  if (raw === "native" || raw === "keychain" || raw === "vault") return "native"
  if (raw === "sqlite" || raw === "db" || raw === "file") return "sqlite"
  return "auto"
}

const SERVICE_NAME = "ai.chud-code.credentials"
const KEYCHAIN_DEK_PREFIX = "dk1:"
// Apple's `/usr/bin/security -i` reads interactive commands with a 4096-byte (`BUFSIZ`) line buffer.
// Enforcing a strict < 512-byte ceiling on every `security -i` command guarantees zero line-splitting.
const MAX_SECURITY_INTERACTIVE_LINE_BYTES = 512

function sanitizeKeychainAccount(credentialID: string): string {
  const trimmed = credentialID.trim()
  if (!trimmed || trimmed.length > 128) {
    throw new VaultUnavailableError({
      backend: "macos-keychain",
      operation: "store",
      reason: "invalid_account",
    })
  }
  return trimmed.replace(/[^A-Za-z0-9._:-]/g, "_")
}

interface MacOSKeychainEnvelopeEntry {
  readonly alg: "aes-256-gcm"
  readonly iv: string
  readonly tag: string
  readonly data: string
}

interface MacOSKeychainEnvelopeFile {
  readonly version: 1
  readonly entries: Record<string, MacOSKeychainEnvelopeEntry>
}

function readMacOSEnvelopeFile(filepath: string): MacOSKeychainEnvelopeFile {
  if (!existsSync(filepath)) return { version: 1, entries: {} }
  try {
    const parsed: unknown = JSON.parse(readFileSync(filepath, "utf8"))
    if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.entries)) {
      return { version: 1, entries: {} }
    }
    const entries: Record<string, MacOSKeychainEnvelopeEntry> = {}
    for (const [k, v] of Object.entries(parsed.entries)) {
      if (
        isRecord(v) &&
        v.alg === "aes-256-gcm" &&
        typeof v.iv === "string" &&
        typeof v.tag === "string" &&
        typeof v.data === "string"
      ) {
        entries[k] = { alg: "aes-256-gcm", iv: v.iv, tag: v.tag, data: v.data }
      }
    }
    return { version: 1, entries }
  } catch {
    return { version: 1, entries: {} }
  }
}

export interface MacOSKeychainOptions {
  readonly dataDir?: string
  readonly securityBin?: string
  readonly platformOverride?: NodeJS.Platform
}

/**
 * macOS Keychain backend using per-credential 256-bit Data Encryption Keys (DEKs) in Login Keychain
 * paired with AES-256-GCM authenticated envelopes (`AAD = service:credentialID`) in owner-only `vault-keychain.json`.
 *
 * Security & reliability invariants:
 * 1. Keychain commands NEVER contain raw or encoded OAuth tokens, API keys, or account metadata — only a fixed
 *    68-character random hex DEK (`dk1:<64-hex>`), keeping `/usr/bin/security -i` stdin <= 180 bytes (well below
 *    macOS SecurityTool's 4096-byte `BUFSIZ` interactive line limit) for credentials of arbitrary size.
 * 2. Secrets are NEVER passed in process `argv`.
 * 3. Subprocess `stdout` and `stderr` are NEVER interpolated into errors, causes, or logs.
 * 4. Legacy short `<hex>` entries written by v0.2.0-rc4 remain readable without re-authentication.
 */
export function createMacOSKeychainBackend(options: MacOSKeychainOptions = {}): Backend {
  const securityBin = options.securityBin ?? "/usr/bin/security"
  const dataDir = options.dataDir ?? Global.Path.data
  const envelopePath = () => path.join(dataDir, "vault-keychain.json")
  const effectivePlatform = () => options.platformOverride ?? process.platform

  const readKeychainItem = (safeAccount: string): string | undefined => {
    const res = spawnSync(securityBin, ["find-generic-password", "-s", SERVICE_NAME, "-a", safeAccount, "-w"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 10_000,
    })
    if (res.error || res.status !== 0) {
      // Exit code 44 in macOS `security` means errSecItemNotFound
      if (!res.error && res.status === 44) return undefined
      throw new VaultUnavailableError({
        backend: "macos-keychain",
        operation: "lookup",
        reason: classifySubprocessFailure({
          backend: "macos-keychain",
          status: res.status,
          signal: res.signal,
          spawnError: res.error,
          stderr: res.stderr,
        }),
        exitStatus: res.status,
      })
    }
    const secret = (res.stdout || "").trim()
    return secret.length > 0 ? secret : undefined
  }

  const writeKeychainDek = (safeAccount: string, dekHex: string): void => {
    const commandLine = `add-generic-password -U -s ${SERVICE_NAME} -a ${safeAccount} -w ${KEYCHAIN_DEK_PREFIX}${dekHex}\n`
    if (Buffer.byteLength(commandLine, "utf8") >= MAX_SECURITY_INTERACTIVE_LINE_BYTES) {
      throw new VaultUnavailableError({
        backend: "macos-keychain",
        operation: "store",
        reason: "invalid_account",
      })
    }
    const res = spawnSync(securityBin, ["-i"], {
      input: commandLine,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
      timeout: 10_000,
    })
    if (res.error || res.status !== 0) {
      throw new VaultUnavailableError({
        backend: "macos-keychain",
        operation: "store",
        reason: classifySubprocessFailure({
          backend: "macos-keychain",
          status: res.status,
          signal: res.signal,
          spawnError: res.error,
          stderr: res.stderr,
        }),
        exitStatus: res.status,
      })
    }
  }

  const deleteKeychainItem = (safeAccount: string): void => {
    const res = spawnSync(securityBin, ["delete-generic-password", "-s", SERVICE_NAME, "-a", safeAccount], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 10_000,
    })
    if (res.error || (res.status !== 0 && res.status !== 44)) {
      throw new VaultUnavailableError({
        backend: "macos-keychain",
        operation: "delete",
        reason: classifySubprocessFailure({
          backend: "macos-keychain",
          status: res.status,
          signal: res.signal,
          spawnError: res.error,
          stderr: res.stderr,
        }),
        exitStatus: res.status,
      })
    }
  }

  return {
    name: "macos-keychain",
    isAvailable: () => effectivePlatform() === "darwin" && existsSync(securityBin),
    get: (credentialID) => {
      const safeAccount = sanitizeKeychainAccount(credentialID)
      const keychainValue = readKeychainItem(safeAccount)
      if (!keychainValue) return undefined

      if (keychainValue.startsWith(KEYCHAIN_DEK_PREFIX)) {
        const dekHex = keychainValue.slice(KEYCHAIN_DEK_PREFIX.length)
        if (!/^[0-9a-f]{64}$/i.test(dekHex)) {
          throw new VaultUnavailableError({
            backend: "macos-keychain",
            operation: "lookup",
            reason: "corrupt_envelope",
          })
        }
        const store = readMacOSEnvelopeFile(envelopePath())
        const entry = store.entries[credentialID]
        if (!entry) return undefined

        const dek = Buffer.from(dekHex, "hex")
        try {
          const iv = Buffer.from(entry.iv, "base64")
          const tag = Buffer.from(entry.tag, "base64")
          const ciphertext = Buffer.from(entry.data, "base64")
          if (iv.length !== 12 || tag.length !== 16) {
            throw new VaultUnavailableError({
              backend: "macos-keychain",
              operation: "lookup",
              reason: "corrupt_envelope",
            })
          }
          const decipher = createDecipheriv("aes-256-gcm", dek, iv)
          decipher.setAAD(Buffer.from(`${SERVICE_NAME}:${credentialID}`, "utf8"))
          decipher.setAuthTag(tag)
          const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()])
          return plain.toString("utf8")
        } catch (err) {
          if (isVaultError(err)) throw err
          throw new VaultUnavailableError({
            backend: "macos-keychain",
            operation: "lookup",
            reason: "auth_tag_mismatch",
          })
        } finally {
          dek.fill(0)
        }
      }

      // Backwards-compatible fallback for short hex entries written under v0.2.0-rc4
      if (/^[0-9a-f]+$/i.test(keychainValue) && keychainValue.length % 2 === 0) {
        return Buffer.from(keychainValue, "hex").toString("utf8")
      }
      throw new VaultUnavailableError({
        backend: "macos-keychain",
        operation: "lookup",
        reason: "corrupt_envelope",
      })
    },
    put: (credentialID, secretPayload) => {
      const safeAccount = sanitizeKeychainAccount(credentialID)
      const dek = randomBytes(32)
      const iv = randomBytes(12)
      try {
        const cipher = createCipheriv("aes-256-gcm", dek, iv)
        cipher.setAAD(Buffer.from(`${SERVICE_NAME}:${credentialID}`, "utf8"))
        const plainBuf = Buffer.from(secretPayload, "utf8")
        let encrypted: Buffer
        try {
          encrypted = Buffer.concat([cipher.update(plainBuf), cipher.final()])
        } finally {
          plainBuf.fill(0)
        }
        const tag = cipher.getAuthTag()
        const dekHex = dek.toString("hex")

        // Snapshot previous Keychain value (if any) so a disk I/O error after Keychain update can roll back cleanly.
        let previousKeychainValue: string | undefined
        try {
          previousKeychainValue = readKeychainItem(safeAccount)
        } catch {
          previousKeychainValue = undefined
        }

        // Write fixed-size DEK to Keychain FIRST: if Keychain is locked or denied, neither Keychain nor
        // `vault-keychain.json` is mutated and any pre-existing credential remains intact.
        writeKeychainDek(safeAccount, dekHex)

        const file = envelopePath()
        const current = readMacOSEnvelopeFile(file)
        const next: MacOSKeychainEnvelopeFile = {
          version: 1,
          entries: {
            ...current.entries,
            [credentialID]: {
              alg: "aes-256-gcm",
              iv: iv.toString("base64"),
              tag: tag.toString("base64"),
              data: encrypted.toString("base64"),
            },
          },
        }
        try {
          FileSecurity.writeOwnerOnlyFileAtomicSync(file, JSON.stringify(next, null, 2) + "\n")
        } catch {
          try {
            if (previousKeychainValue?.startsWith(KEYCHAIN_DEK_PREFIX)) {
              writeKeychainDek(safeAccount, previousKeychainValue.slice(KEYCHAIN_DEK_PREFIX.length))
            } else if (previousKeychainValue === undefined) {
              deleteKeychainItem(safeAccount)
            }
          } catch {
            // best-effort Keychain rollback
          }
          throw new VaultUnavailableError({
            backend: "macos-keychain",
            operation: "store",
            reason: "storage_io_error",
          })
        }
      } finally {
        dek.fill(0)
      }
    },
    remove: (credentialID) => {
      const safeAccount = sanitizeKeychainAccount(credentialID)
      const file = envelopePath()
      if (existsSync(file)) {
        const current = readMacOSEnvelopeFile(file)
        if (credentialID in current.entries) {
          const entries = { ...current.entries }
          delete entries[credentialID]
          try {
            FileSecurity.writeOwnerOnlyFileAtomicSync(file, JSON.stringify({ version: 1, entries }, null, 2) + "\n")
          } catch {
            throw new VaultUnavailableError({
              backend: "macos-keychain",
              operation: "delete",
              reason: "storage_io_error",
            })
          }
        }
      }
      deleteKeychainItem(safeAccount)
    },
  }
}

export interface LinuxSecretServiceOptions {
  readonly secretToolBin?: string
  readonly platformOverride?: NodeJS.Platform
  readonly dbusAddressOverride?: string
}

export function createLinuxSecretServiceBackend(options: LinuxSecretServiceOptions = {}): Backend {
  const resolveBinary = () => options.secretToolBin ?? which("secret-tool") ?? undefined
  const effectivePlatform = () => options.platformOverride ?? process.platform
  const effectiveDbus = () => options.dbusAddressOverride ?? process.env.DBUS_SESSION_BUS_ADDRESS

  return {
    name: "linux-secret-service",
    isAvailable: () => {
      if (effectivePlatform() !== "linux") return false
      if (!effectiveDbus()) return false
      return Boolean(resolveBinary())
    },
    get: (credentialID) => {
      const bin = resolveBinary()
      if (!bin) {
        throw new VaultUnavailableError({
          backend: "linux-secret-service",
          operation: "lookup",
          reason: "backend_unavailable",
        })
      }
      const res = spawnSync(bin, ["lookup", "service", SERVICE_NAME, "credential_id", credentialID], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 10_000,
      })
      if (res.error || res.status !== 0) {
        const stderr = (res.stderr || "").trim()
        if (!res.error && !stderr && res.status === 1) return undefined
        throw new VaultUnavailableError({
          backend: "linux-secret-service",
          operation: "lookup",
          reason: classifySubprocessFailure({
            backend: "linux-secret-service",
            status: res.status,
            signal: res.signal,
            spawnError: res.error,
            stderr,
          }),
          exitStatus: res.status,
        })
      }
      const out = res.stdout ?? ""
      return out.length > 0 ? out : undefined
    },
    put: (credentialID, secretPayload) => {
      const bin = resolveBinary()
      if (!bin) {
        throw new VaultUnavailableError({
          backend: "linux-secret-service",
          operation: "store",
          reason: "backend_unavailable",
        })
      }
      // Pass secret via stdin so argv never exposes credentials in /proc/<pid>/cmdline.
      const res = spawnSync(
        bin,
        ["store", `--label=Chud Code (${credentialID})`, "service", SERVICE_NAME, "credential_id", credentialID],
        {
          input: secretPayload,
          encoding: "utf8",
          stdio: ["pipe", "pipe", "pipe"],
          timeout: 10_000,
        },
      )
      if (res.error || res.status !== 0) {
        throw new VaultUnavailableError({
          backend: "linux-secret-service",
          operation: "store",
          reason: classifySubprocessFailure({
            backend: "linux-secret-service",
            status: res.status,
            signal: res.signal,
            spawnError: res.error,
            stderr: res.stderr,
          }),
          exitStatus: res.status,
        })
      }
    },
    remove: (credentialID) => {
      const bin = resolveBinary()
      if (!bin) return
      const res = spawnSync(bin, ["clear", "service", SERVICE_NAME, "credential_id", credentialID], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 10_000,
      })
      if (res.error) {
        throw new VaultUnavailableError({
          backend: "linux-secret-service",
          operation: "delete",
          reason: classifySubprocessFailure({
            backend: "linux-secret-service",
            status: res.status,
            signal: res.signal,
            spawnError: res.error,
            stderr: res.stderr,
          }),
          exitStatus: res.status,
        })
      }
    },
  }
}

interface WindowsDpapiVaultFile {
  readonly version: 1
  readonly entries: Record<string, string>
}

function readDpapiFile(filepath: string): WindowsDpapiVaultFile {
  if (!existsSync(filepath)) return { version: 1, entries: {} }
  try {
    const parsed: unknown = JSON.parse(readFileSync(filepath, "utf8"))
    if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.entries)) {
      return { version: 1, entries: {} }
    }
    const entries: Record<string, string> = {}
    for (const [k, v] of Object.entries(parsed.entries)) {
      if (typeof v === "string") entries[k] = v
    }
    return { version: 1, entries }
  } catch {
    return { version: 1, entries: {} }
  }
}

export interface WindowsDpapiOptions {
  readonly dataDir?: string
  readonly powerShellBin?: string
  readonly platformOverride?: NodeJS.Platform
}

export function createWindowsDpapiBackend(dataDirOrOptions?: string | WindowsDpapiOptions): Backend {
  const opts: WindowsDpapiOptions =
    typeof dataDirOrOptions === "string" ? { dataDir: dataDirOrOptions } : (dataDirOrOptions ?? {})
  const dataDir = opts.dataDir ?? Global.Path.data
  const vaultPath = () => path.join(dataDir, "vault-dpapi.json")
  const resolvePowerShell = () => opts.powerShellBin ?? which("pwsh") ?? which("powershell") ?? "powershell.exe"
  const effectivePlatform = () => opts.platformOverride ?? process.platform

  const protectScript = [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -AssemblyName System.Security",
    "$b64 = [Console]::In.ReadToEnd().Trim()",
    "$plain = [Convert]::FromBase64String($b64)",
    "$enc = [System.Security.Cryptography.ProtectedData]::Protect($plain, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
    "[Array]::Clear($plain, 0, $plain.Length)",
    "[Console]::Out.Write([Convert]::ToBase64String($enc))",
  ].join("; ")

  const unprotectScript = [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -AssemblyName System.Security",
    "$b64 = [Console]::In.ReadToEnd().Trim()",
    "$enc = [Convert]::FromBase64String($b64)",
    "$plain = [System.Security.Cryptography.ProtectedData]::Unprotect($enc, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
    "$out = [Convert]::ToBase64String($plain)",
    "[Array]::Clear($plain, 0, $plain.Length)",
    "[Console]::Out.Write($out)",
  ].join("; ")

  return {
    name: "windows-dpapi",
    isAvailable: () => effectivePlatform() === "win32",
    get: (credentialID) => {
      const store = readDpapiFile(vaultPath())
      const cipherB64 = store.entries[credentialID]
      if (!cipherB64) return undefined
      const res = spawnSync(resolvePowerShell(), ["-NoProfile", "-NonInteractive", "-Command", unprotectScript], {
        input: cipherB64,
        encoding: "utf8",
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        timeout: 15_000,
      })
      if (res.error || res.status !== 0) {
        throw new VaultUnavailableError({
          backend: "windows-dpapi",
          operation: "lookup",
          reason: classifySubprocessFailure({
            backend: "windows-dpapi",
            status: res.status,
            signal: res.signal,
            spawnError: res.error,
            stderr: res.stderr,
          }),
          exitStatus: res.status,
        })
      }
      const outB64 = (res.stdout || "").trim()
      if (!outB64) {
        throw new VaultUnavailableError({
          backend: "windows-dpapi",
          operation: "lookup",
          reason: "empty_output",
        })
      }
      return Buffer.from(outB64, "base64").toString("utf8")
    },
    put: (credentialID, secretPayload) => {
      const plainB64 = Buffer.from(secretPayload, "utf8").toString("base64")
      const res = spawnSync(resolvePowerShell(), ["-NoProfile", "-NonInteractive", "-Command", protectScript], {
        input: plainB64,
        encoding: "utf8",
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        timeout: 15_000,
      })
      if (res.error || res.status !== 0) {
        throw new VaultUnavailableError({
          backend: "windows-dpapi",
          operation: "store",
          reason: classifySubprocessFailure({
            backend: "windows-dpapi",
            status: res.status,
            signal: res.signal,
            spawnError: res.error,
            stderr: res.stderr,
          }),
          exitStatus: res.status,
        })
      }
      const cipherB64 = (res.stdout || "").trim()
      if (!cipherB64) {
        throw new VaultUnavailableError({
          backend: "windows-dpapi",
          operation: "store",
          reason: "empty_output",
        })
      }
      const file = vaultPath()
      const current = readDpapiFile(file)
      const next: WindowsDpapiVaultFile = {
        version: 1,
        entries: { ...current.entries, [credentialID]: cipherB64 },
      }
      try {
        FileSecurity.writeOwnerOnlyFileAtomicSync(file, JSON.stringify(next, null, 2) + "\n")
      } catch {
        throw new VaultUnavailableError({
          backend: "windows-dpapi",
          operation: "store",
          reason: "storage_io_error",
        })
      }
    },
    remove: (credentialID) => {
      const file = vaultPath()
      if (!existsSync(file)) return
      const current = readDpapiFile(file)
      if (!(credentialID in current.entries)) return
      const entries = { ...current.entries }
      delete entries[credentialID]
      try {
        FileSecurity.writeOwnerOnlyFileAtomicSync(file, JSON.stringify({ version: 1, entries }, null, 2) + "\n")
      } catch {
        throw new VaultUnavailableError({
          backend: "windows-dpapi",
          operation: "delete",
          reason: "storage_io_error",
        })
      }
    },
  }
}

export function resolveBackend(dataDir?: string): Backend | undefined {
  if (injectedBackend) return injectedBackend.isAvailable() ? injectedBackend : undefined
  if (process.platform === "darwin") {
    const b = createMacOSKeychainBackend({ dataDir })
    return b.isAvailable() ? b : undefined
  }
  if (process.platform === "win32") {
    const b = createWindowsDpapiBackend(dataDir)
    return b.isAvailable() ? b : undefined
  }
  if (process.platform === "linux") {
    const b = createLinuxSecretServiceBackend()
    return b.isAvailable() ? b : undefined
  }
  return undefined
}

/**
 * Writes `secretPayload` to `backend` and immediately reads it back to verify exact byte-for-byte integrity
 * before any plaintext secret is removed or replaced in SQLite. Preserves any prior stored secret if verification fails.
 */
export function putVerified(backend: Backend, credentialID: string, secretPayload: string): void {
  let previousPayload: string | undefined
  try {
    previousPayload = backend.get(credentialID)
  } catch {
    previousPayload = undefined
  }

  backend.put(credentialID, secretPayload)

  let readback: string | undefined
  try {
    readback = backend.get(credentialID)
  } catch (err) {
    try {
      if (previousPayload !== undefined) backend.put(credentialID, previousPayload)
      else backend.remove(credentialID)
    } catch {
      // ignore cleanup failure
    }
    if (isVaultError(err)) throw err
    throw new VaultVerificationError({ backend: backend.name, reason: "readback_mismatch" })
  }

  if (readback !== secretPayload) {
    try {
      if (previousPayload !== undefined) backend.put(credentialID, previousPayload)
      else backend.remove(credentialID)
    } catch {
      // ignore cleanup failure
    }
    throw new VaultVerificationError({ backend: backend.name, reason: "readback_mismatch" })
  }
}
