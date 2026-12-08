export * as ShellSandbox from "./sandbox.js"

import { existsSync, realpathSync, statSync } from "node:fs"
import path from "node:path"
import { which } from "../util/which.js"

export const MODES = ["standard", "sandbox", "strict"] as const
export type Mode = (typeof MODES)[number]

export class SandboxUnavailableError extends Error {
  readonly _tag = "ShellSandbox.UnavailableError"
  constructor(message: string) {
    super(message)
    this.name = "ShellSandbox.UnavailableError"
  }
}

export interface GlobalDirs {
  readonly home: string
  readonly config: string
  readonly data: string
  readonly state: string
  /** Chud's cache (npm plugin/provider packages, downloaded tool binaries). Write-protected by the macOS profile. */
  readonly cache?: string
}

export interface WrapInput {
  readonly mode: Mode
  readonly shell: string
  readonly shellArgs: readonly string[]
  readonly cwd: string
  readonly workspaceDirectory: string
  readonly extraWritableDirs?: readonly string[]
  readonly globalDirs: GlobalDirs
  readonly allowNetwork?: boolean
  readonly platform?: NodeJS.Platform
  readonly env?: NodeJS.ProcessEnv
}

export interface WrappedCommand {
  readonly program: string
  readonly args: readonly string[]
  readonly backend: "none" | "bwrap" | "sandbox-exec"
  readonly networkIsolated: boolean
}

export function resolveMode(env: NodeJS.ProcessEnv = process.env): Mode {
  const raw = env.CHUD_SANDBOX?.trim().toLowerCase()
  if (!raw || raw === "standard" || raw === "off" || raw === "none" || raw === "0" || raw === "false") {
    return "standard"
  }
  if (raw === "strict") return "strict"
  if (raw === "sandbox" || raw === "1" || raw === "true" || raw === "on") return "sandbox"
  throw new SandboxUnavailableError(
    `Invalid CHUD_SANDBOX value "${env.CHUD_SANDBOX}". Expected one of: standard, sandbox, strict.`,
  )
}

export function isNetworkAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.CHUD_SANDBOX_NET?.trim().toLowerCase()
  return raw === "host" || raw === "allow" || raw === "1" || raw === "true"
}

function safeRealpath(p: string): string {
  const resolved = path.resolve(p)
  try {
    return realpathSync(resolved)
  } catch {
    return resolved
  }
}

// Like safeRealpath, but also canonicalizes a path that does not exist yet through its deepest existing ancestor
// (for example /tmp/x/cache -> /private/tmp/x/cache on macOS).
function canonicalPath(p: string): string {
  const resolved = path.resolve(p)
  let existing = resolved
  while (!existsSync(existing)) {
    const parent = path.dirname(existing)
    if (parent === existing) return resolved
    existing = parent
  }
  return path.join(safeRealpath(existing), path.relative(existing, resolved))
}

function collectSensitivePaths(globalDirs: GlobalDirs): {
  readonly blackoutDirs: readonly string[]
  readonly blackoutFiles: readonly string[]
} {
  const home = globalDirs.home
  const candidateDirs = [
    path.join(home, ".ssh"),
    path.join(home, ".gnupg"),
    path.join(home, ".aws"),
    path.join(home, ".config", "gcloud"),
    path.join(home, ".kube"),
    path.join(home, ".docker"),
    path.join(home, ".azure"),
    path.join(home, ".config", "gh"),
    path.join(home, ".config", "chud-code"),
    path.join(home, ".local", "share", "chud-code"),
    path.join(home, ".local", "state", "chud-code"),
    path.join(home, ".config", "opencode"),
    path.join(home, ".local", "share", "opencode"),
    globalDirs.config,
    globalDirs.data,
    globalDirs.state,
  ]
  const candidateFiles = [
    path.join(home, ".netrc"),
    path.join(home, ".git-credentials"),
    path.join(home, ".npmrc"),
    path.join(home, ".pypirc"),
  ]

  const dirSet = new Set<string>()
  for (const dir of candidateDirs) {
    const info = statSync(dir, { throwIfNoEntry: false })
    if (info?.isDirectory()) {
      dirSet.add(safeRealpath(dir))
    }
  }

  const fileSet = new Set<string>()
  for (const file of candidateFiles) {
    const info = statSync(file, { throwIfNoEntry: false })
    if (info?.isFile()) {
      fileSet.add(safeRealpath(file))
    }
  }

  return {
    blackoutDirs: Array.from(dirSet),
    blackoutFiles: Array.from(fileSet),
  }
}

export function resolveLinuxBwrapPath(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const explicit = env.CHUD_BWRAP_PATH?.trim()
  if (explicit) {
    return existsSync(explicit) ? explicit : undefined
  }
  return which("bwrap") ?? undefined
}

export function buildLinuxBwrapInvocation(
  bwrapBinary: string,
  input: WrapInput,
  networkIsolated: boolean,
): WrappedCommand {
  const workspaceReal = safeRealpath(input.workspaceDirectory)
  const cwdReal = safeRealpath(input.cwd)
  const sensitive = collectSensitivePaths(input.globalDirs)

  const bwrapArgs: string[] = [
    "--ro-bind",
    "/",
    "/",
    "--dev",
    "/dev",
    "--proc",
    "/proc",
    "--tmpfs",
    "/tmp",
  ]

  // Mask sensitive host credential & Chud/OpenCode directories BEFORE binding any writable subpaths
  for (const dir of sensitive.blackoutDirs) {
    // Do not mask the entire workspace if the workspace itself was somehow inside one of these dirs,
    // except never expose chud.db / credential files.
    if (workspaceReal === dir || workspaceReal.startsWith(dir + path.sep)) continue
    bwrapArgs.push("--tmpfs", dir)
  }
  for (const file of sensitive.blackoutFiles) {
    bwrapArgs.push("--ro-bind", "/dev/null", file)
  }

  // Bind workspace writable
  if (statSync(workspaceReal, { throwIfNoEntry: false })?.isDirectory()) {
    bwrapArgs.push("--bind", workspaceReal, workspaceReal)
  }
  if (
    cwdReal !== workspaceReal &&
    !cwdReal.startsWith(workspaceReal + path.sep) &&
    statSync(cwdReal, { throwIfNoEntry: false })?.isDirectory()
  ) {
    bwrapArgs.push("--bind", cwdReal, cwdReal)
  }

  for (const extra of input.extraWritableDirs ?? []) {
    const extraReal = safeRealpath(extra)
    if (statSync(extraReal, { throwIfNoEntry: false })?.isDirectory()) {
      bwrapArgs.push("--bind", extraReal, extraReal)
    }
  }

  // In strict mode, protect repository .git/hooks and .chud/.opencode from self-modification inside the sandbox
  if (input.mode === "strict") {
    for (const protectedRel of [path.join(".git", "hooks"), ".chud", ".opencode"]) {
      const target = path.join(workspaceReal, protectedRel)
      if (statSync(target, { throwIfNoEntry: false })?.isDirectory()) {
        const realTarget = safeRealpath(target)
        bwrapArgs.push("--ro-bind", realTarget, realTarget)
      }
    }
  }

  bwrapArgs.push("--unshare-pid", "--die-with-parent")
  if (networkIsolated) {
    bwrapArgs.push("--unshare-net")
  }
  bwrapArgs.push("--chdir", cwdReal, "--", input.shell, ...input.shellArgs)

  return {
    program: bwrapBinary,
    args: bwrapArgs,
    backend: "bwrap",
    networkIsolated,
  }
}

function escapeSbplString(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')
}

export function buildMacOSSandboxExecProfile(input: WrapInput, networkIsolated: boolean): string {
  const workspaceReal = safeRealpath(input.workspaceDirectory)
  const cwdReal = safeRealpath(input.cwd)
  const sensitive = collectSensitivePaths(input.globalDirs)

  const writableSubpaths = new Set<string>([
    workspaceReal,
    cwdReal,
    "/tmp",
    "/private/tmp",
    "/var/folders",
    "/private/var/folders",
    ...(input.extraWritableDirs ?? []).map(safeRealpath),
  ])

  const lines: string[] = [
    "(version 1)",
    "(allow default)",
    "(deny file-write*)",
    '(allow file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (literal "/dev/random") (literal "/dev/urandom"))',
  ]

  for (const writable of writableSubpaths) {
    lines.push(`(allow file-write* (subpath "${escapeSbplString(writable)}"))`)
  }

  // Deny reads and writes to sensitive credential and Chud/OpenCode directories. When rules conflict, the later
  // rule wins, so extraWritableDirs (the shell output dir under the data dir) are re-allowed below without
  // exposing the rest of the directory (chud.db, credential envelopes).
  for (const dir of sensitive.blackoutDirs) {
    if (workspaceReal === dir || workspaceReal.startsWith(dir + path.sep)) continue
    lines.push(`(deny file-read* (subpath "${escapeSbplString(dir)}"))`)
    lines.push(`(deny file-write* (subpath "${escapeSbplString(dir)}"))`)
  }
  // The cache holds code the unsandboxed host later loads or runs (npm packages, tool binaries). Writes to it are
  // otherwise allowed whenever it sits under a writable root such as /tmp or /var/folders (XDG_CACHE_HOME there).
  // Deny it even before it exists, by its canonical path and the path as given.
  if (input.globalDirs.cache) {
    const cachePaths = new Set([canonicalPath(input.globalDirs.cache), path.resolve(input.globalDirs.cache)])
    for (const dir of cachePaths) {
      if (workspaceReal === dir || workspaceReal.startsWith(dir + path.sep)) continue
      lines.push(`(deny file-write* (subpath "${escapeSbplString(dir)}"))`)
    }
  }
  for (const entry of input.extraWritableDirs ?? []) {
    const realExtra = safeRealpath(entry)
    lines.push(`(allow file-read* (subpath "${escapeSbplString(realExtra)}"))`)
    lines.push(`(allow file-write* (subpath "${escapeSbplString(realExtra)}"))`)
  }
  for (const file of sensitive.blackoutFiles) {
    lines.push(`(deny file-read* (literal "${escapeSbplString(file)}"))`)
    lines.push(`(deny file-write* (literal "${escapeSbplString(file)}"))`)
  }

  if (input.mode === "strict") {
    for (const protectedRel of [path.join(".git", "hooks"), ".chud", ".opencode"]) {
      const target = path.join(workspaceReal, protectedRel)
      lines.push(`(deny file-write* (subpath "${escapeSbplString(target)}"))`)
    }
  }

  if (networkIsolated) {
    lines.push("(deny network*)")
  }

  return lines.join("\n")
}

export function wrapCommand(input: WrapInput): WrappedCommand {
  if (input.mode === "standard") {
    return {
      program: input.shell,
      args: input.shellArgs,
      backend: "none",
      networkIsolated: false,
    }
  }

  const platform = input.platform ?? process.platform
  const env = input.env ?? process.env
  const allowNet = input.allowNetwork ?? isNetworkAllowed(env)
  const networkIsolated = !allowNet

  if (platform === "linux") {
    const bwrap = resolveLinuxBwrapPath(env)
    if (!bwrap) {
      throw new SandboxUnavailableError(
        `OS shell sandboxing (${input.mode}) requires bubblewrap ('bwrap') on Linux/WSL2, which was not found in PATH. Install 'bubblewrap' (e.g. 'apt install bubblewrap' or 'dnf install bubblewrap') or explicitly run with --sandbox standard.`,
      )
    }
    return buildLinuxBwrapInvocation(bwrap, input, networkIsolated)
  }

  if (platform === "darwin") {
    const sandboxExec = env.CHUD_SANDBOX_EXEC_PATH?.trim() || "/usr/bin/sandbox-exec"
    if (!existsSync(sandboxExec)) {
      throw new SandboxUnavailableError(
        `OS shell sandboxing (${input.mode}) requires '/usr/bin/sandbox-exec' on macOS, which is unavailable.`,
      )
    }
    const profile = buildMacOSSandboxExecProfile(input, networkIsolated)
    return {
      program: sandboxExec,
      args: ["-p", profile, "--", input.shell, ...input.shellArgs],
      backend: "sandbox-exec",
      networkIsolated,
    }
  }

  if (platform === "win32") {
    throw new SandboxUnavailableError(
      `Native Windows OS shell sandboxing (${input.mode}) is not supported in this release. Refusing to run unsandboxed. Run Chud Code inside WSL2 with 'bubblewrap' installed or inside an isolated container, or explicitly select '--sandbox standard'.`,
    )
  }

  throw new SandboxUnavailableError(
    `OS shell sandboxing (${input.mode}) is not supported on platform '${platform}'.`,
  )
}
