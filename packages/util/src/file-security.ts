export * as FileSecurity from "./file-security.js"

import { spawn, spawnSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { chmod, mkdir, open, rename, stat, unlink } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

export interface RestrictOptions {
  readonly isDirectory?: boolean
  readonly platform?: NodeJS.Platform
  readonly env?: NodeJS.ProcessEnv
  readonly username?: string
}

export function resolveWindowsIcaclsPath(env: NodeJS.ProcessEnv = process.env): string {
  const systemRoot = env.SystemRoot || env.WINDIR || "C:\\Windows"
  return path.win32.join(systemRoot, "System32", "icacls.exe")
}

export function resolveWindowsUserTrustee(env: NodeJS.ProcessEnv = process.env, explicitUsername?: string): string {
  const rawUser =
    explicitUsername?.trim() ||
    env.USERNAME?.trim() ||
    (() => {
      try {
        return os.userInfo().username.trim()
      } catch {
        return ""
      }
    })()
  if (!rawUser) {
    throw new Error("Unable to determine current Windows user account for ACL restriction.")
  }
  if (rawUser.includes("\\") || rawUser.startsWith("*S-1-")) {
    return rawUser
  }
  const domain = env.USERDOMAIN?.trim()
  return domain ? `${domain}\\${rawUser}` : rawUser
}

/**
 * Builds `icacls.exe` arguments that disable ACL inheritance and grant access exclusively to:
 * - `SYSTEM` (`*S-1-5-18`)
 * - `Administrators` (`*S-1-5-32-544`)
 * - The current user trustee
 */
export function buildWindowsOwnerAclArgs(targetPath: string, options: RestrictOptions = {}): string[] {
  const perm = options.isDirectory ? "(OI)(CI)F" : "F"
  const trustee = resolveWindowsUserTrustee(options.env, options.username)
  return [
    targetPath,
    "/inheritance:r",
    "/grant:r",
    `*S-1-5-18:${perm}`,
    `*S-1-5-32-544:${perm}`,
    `${trustee}:${perm}`,
  ]
}

export function restrictPathToOwnerSync(targetPath: string, options: RestrictOptions = {}): void {
  const platform = options.platform ?? process.platform
  if (platform !== "win32") {
    chmodSync(targetPath, options.isDirectory ? 0o700 : 0o600)
    return
  }
  const icacls = resolveWindowsIcaclsPath(options.env)
  const args = buildWindowsOwnerAclArgs(targetPath, options)
  const result = spawnSync(icacls, args, {
    stdio: "ignore",
    windowsHide: true,
  })
  if (result.error) {
    throw new Error(`Failed to invoke icacls.exe for ${targetPath}: ${result.error.message}`)
  }
  if (result.status !== 0) {
    throw new Error(`icacls.exe exited with status ${result.status} while restricting ${targetPath}`)
  }
}

export async function restrictPathToOwner(targetPath: string, options: RestrictOptions = {}): Promise<void> {
  const platform = options.platform ?? process.platform
  if (platform !== "win32") {
    await chmod(targetPath, options.isDirectory ? 0o700 : 0o600)
    return
  }
  const icacls = resolveWindowsIcaclsPath(options.env)
  const args = buildWindowsOwnerAclArgs(targetPath, options)
  await new Promise<void>((resolve, reject) => {
    const child = spawn(icacls, args, {
      stdio: "ignore",
      windowsHide: true,
    })
    child.once("error", (error) => {
      reject(new Error(`Failed to invoke icacls.exe for ${targetPath}: ${error.message}`))
    })
    child.once("close", (code) => {
      if (code === 0) resolve()
      else reject(new Error(`icacls.exe exited with status ${code} while restricting ${targetPath}`))
    })
  })
}

export async function ensureOwnerOnlyDirectory(dirPath: string): Promise<void> {
  const existed = existsSync(dirPath)
  await mkdir(dirPath, { recursive: true, mode: 0o700 })
  if (!existed) {
    await restrictPathToOwner(dirPath, { isDirectory: true }).catch(() => {})
  }
}

export function ensureOwnerOnlyDirectorySync(dirPath: string): void {
  const existed = existsSync(dirPath)
  mkdirSync(dirPath, { recursive: true, mode: 0o700 })
  if (!existed) {
    try {
      restrictPathToOwnerSync(dirPath, { isDirectory: true })
    } catch {
      // Parent directory ACL restriction is best-effort; file-level ACL restriction below is mandatory.
    }
  }
}

async function renameWithRetry(from: string, to: string): Promise<void> {
  let lastError: unknown
  for (let attempt = 0; attempt < 15; attempt++) {
    try {
      await rename(from, to)
      return
    } catch (error) {
      lastError = error
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      if (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY") {
        throw error
      }
      await new Promise((r) => setTimeout(r, 15 * (attempt + 1)))
    }
  }
  throw lastError
}

export async function writeOwnerOnlyFileAtomic(
  filepath: string,
  content: string,
  options: { readonly preserveNarrowerPosixMode?: boolean } = {},
): Promise<void> {
  await ensureOwnerOnlyDirectory(path.dirname(filepath))
  const existingStat = options.preserveNarrowerPosixMode ? await stat(filepath).catch(() => undefined) : undefined
  const posixMode =
    existingStat && (existingStat.mode & 0o077) === 0 ? existingStat.mode & 0o777 : 0o600
  const tmpPath = `${filepath}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`
  const handle = await open(tmpPath, "w", 0o600)
  try {
    await handle.writeFile(content, "utf8")
    if (process.platform !== "win32") {
      await handle.chmod(posixMode)
    }
  } finally {
    await handle.close()
  }
  try {
    if (process.platform === "win32") {
      await restrictPathToOwner(tmpPath)
    }
    await renameWithRetry(tmpPath, filepath)
  } catch (error) {
    await unlink(tmpPath).catch(() => {})
    throw error
  }
}

export function writeOwnerOnlyFileAtomicSync(filepath: string, content: string): void {
  ensureOwnerOnlyDirectorySync(path.dirname(filepath))
  const tmpPath = `${filepath}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`
  const fd = openSync(tmpPath, "w", 0o600)
  try {
    writeFileSync(fd, content, "utf8")
  } finally {
    closeSync(fd)
  }
  try {
    restrictPathToOwnerSync(tmpPath)
    renameSync(tmpPath, filepath)
  } catch (error) {
    try {
      unlinkSync(tmpPath)
    } catch {
      // ignore cleanup error
    }
    throw error
  }
}

export function verifyPosixOwnerOnlySync(filepath: string): boolean {
  if (process.platform === "win32") return true
  const info = statSync(filepath, { throwIfNoEntry: false })
  if (!info) return true
  return (info.mode & 0o077) === 0
}
