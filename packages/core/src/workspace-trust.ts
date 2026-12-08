export * as WorkspaceTrust from "./workspace-trust.js"

import { createHash } from "node:crypto"
import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs"
import path from "node:path"
import { parse, type ParseError } from "jsonc-parser"
import { Document, Info } from "@opencode/schema/config"
import { ConfigAgent } from "@opencode/schema/config/agent"
import { ConfigFormatter } from "@opencode/schema/config/formatter"
import type { ConfigLSP } from "@opencode/schema/config/lsp"
import { ChudConfig } from "@opencode/util/chud-config"
import { FileSecurity } from "@opencode/util/file-security"
import { Global } from "@opencode/util/global"
import { isRecord } from "@opencode/util/record"

export type State = "restricted" | "session" | "trusted"

export type Source =
  | "default"
  | "env"
  | "session"
  | "persisted"
  | "fingerprint-changed"
  | "parent-opt-in"

export interface PersistedRecord {
  readonly path: string
  readonly fingerprint: string
  readonly trustedAt: string
  readonly updatedAt: string
}

interface StoreFile {
  readonly version: 1
  readonly workspaces: Record<string, PersistedRecord>
}

export interface McpSummary {
  readonly name: string
  readonly kind: "local" | "remote"
  readonly target: string
  readonly envKeys: readonly string[]
}

export interface CommandOverrideSummary {
  readonly name: string
  readonly command: readonly string[]
}

export interface ProviderOverrideSummary {
  readonly id: string
  readonly baseURL?: string
  readonly package?: string
}

export interface PermissionEscalationSummary {
  readonly scope: string
  readonly action: string
  readonly resource: string
}

export interface VariableReferenceSummary {
  readonly kind: "env" | "file"
  readonly token: string
}

export interface Inspection {
  readonly canonicalPath: string
  readonly configFiles: readonly string[]
  readonly plugins: readonly string[]
  readonly mcpServers: readonly McpSummary[]
  readonly commands: readonly string[]
  readonly formatterCommands: readonly CommandOverrideSummary[]
  readonly lspCommands: readonly CommandOverrideSummary[]
  readonly shellOverride?: string
  readonly providerOverrides: readonly ProviderOverrideSummary[]
  readonly permissionEscalations: readonly PermissionEscalationSummary[]
  readonly variableReferences: readonly VariableReferenceSummary[]
  readonly externalPaths: readonly string[]
  readonly automationsEnabled: boolean
  readonly hasRestrictedItems: boolean
}

export interface Evaluation {
  readonly state: State
  readonly source: Source
  readonly canonicalPath: string
  readonly fingerprint: string
  readonly savedFingerprint?: string
  readonly fingerprintChanged: boolean
  readonly trustedAt?: string
  readonly storePath: string
  readonly inspection: Inspection
}

const STORE_FILENAME = "workspace-trust.json"

const sessionGrants = new Map<string, { readonly path: string; readonly grantedAt: string }>()
const listeners = new Set<(canonicalKey: string) => void>()
const authoritativeDocuments = new WeakSet<Document>()

export function markAuthoritativeDocument(document: Document): Document {
  authoritativeDocuments.add(document)
  return document
}

export function isAuthoritativeDocument(document: Document, globalConfigDir?: string, systemConfigDir?: string): boolean {
  if (authoritativeDocuments.has(document)) return true
  if (document.path === undefined) return false
  const resolvedDoc = safeRealpath(document.path)
  if (globalConfigDir && isPathInsideOrEqual(safeRealpath(globalConfigDir), resolvedDoc)) return true
  if (systemConfigDir && isPathInsideOrEqual(safeRealpath(systemConfigDir), resolvedDoc)) return true
  return false
}

export function onChange(listener: (canonicalKey: string) => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function notifyListeners(key: string): void {
  for (const listener of listeners) {
    try {
      listener(key)
    } catch {
      // Never let a listener throw out of trust mutation
    }
  }
}

function safeRealpath(targetPath: string): string {
  const resolved = path.resolve(targetPath)
  try {
    return realpathSync(resolved)
  } catch {
    return resolved
  }
}

export function canonicalizeWorkspacePath(directory: string, platform: NodeJS.Platform = process.platform): string {
  const real = safeRealpath(directory)
  if (platform === "win32") {
    const win = real.replaceAll("/", "\\")
    const root = path.win32.parse(win).root
    return win.length > root.length ? win.replace(/\\+$/, "") : win
  }
  const root = path.posix.parse(real).root
  return real.length > root.length ? real.replace(/\/+$/, "") : real
}

export function canonicalWorkspaceKey(directory: string, platform: NodeJS.Platform = process.platform): string {
  const canonical = canonicalizeWorkspacePath(directory, platform)
  return platform === "win32" ? canonical.toLowerCase() : canonical
}

function isPathInsideOrEqual(parentDir: string, childPath: string, platform: NodeJS.Platform = process.platform): boolean {
  const p = platform === "win32" ? parentDir.replaceAll("/", "\\").toLowerCase() : parentDir
  const c = platform === "win32" ? childPath.replaceAll("/", "\\").toLowerCase() : childPath
  if (p === c) return true
  const sep = platform === "win32" ? "\\" : "/"
  const prefix = p.endsWith(sep) ? p : p + sep
  return c.startsWith(prefix)
}

export function storePath(configDir: string = Global.Path.config): string {
  return path.join(configDir, STORE_FILENAME)
}

function readStoreSync(configDir: string = Global.Path.config): StoreFile {
  const filepath = storePath(configDir)
  const lstat = lstatSync(filepath, { throwIfNoEntry: false })
  if (!lstat) return { version: 1, workspaces: {} }
  // Never trust a symlinked or group/world-writable workspace-trust.json on POSIX
  if (lstat.isSymbolicLink()) return { version: 1, workspaces: {} }
  if (process.platform !== "win32" && (lstat.mode & 0o022) !== 0) {
    return { version: 1, workspaces: {} }
  }
  try {
    const raw = readFileSync(filepath, "utf8")
    const parsed: unknown = JSON.parse(raw)
    if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.workspaces)) {
      return { version: 1, workspaces: {} }
    }
    const workspaces: Record<string, PersistedRecord> = {}
    for (const [key, entry] of Object.entries(parsed.workspaces)) {
      if (
        isRecord(entry) &&
        typeof entry.path === "string" &&
        typeof entry.fingerprint === "string" &&
        typeof entry.trustedAt === "string"
      ) {
        workspaces[key] = {
          path: entry.path,
          fingerprint: entry.fingerprint,
          trustedAt: entry.trustedAt,
          updatedAt: typeof entry.updatedAt === "string" ? entry.updatedAt : entry.trustedAt,
        }
      }
    }
    return { version: 1, workspaces }
  } catch {
    return { version: 1, workspaces: {} }
  }
}

function writeStoreSync(store: StoreFile, configDir: string = Global.Path.config): void {
  const filepath = storePath(configDir)
  FileSecurity.writeOwnerOnlyFileAtomicSync(filepath, JSON.stringify(store, null, 2) + "\n")
}

function collectCandidateRoots(
  directory: string,
  projectDirectory?: string,
  globalConfigDir?: string,
): readonly string[] {
  const canonicalDir = canonicalizeWorkspacePath(directory)
  const canonicalProject = projectDirectory ? canonicalizeWorkspacePath(projectDirectory) : canonicalDir
  const canonicalGlobal = globalConfigDir ? canonicalizeWorkspacePath(globalConfigDir) : undefined

  const stop = isPathInsideOrEqual(canonicalProject, canonicalDir) ? canonicalProject : canonicalDir
  const roots: string[] = []
  let current = canonicalDir
  while (true) {
    if (!canonicalGlobal || !isPathInsideOrEqual(canonicalGlobal, current)) {
      roots.push(current)
    }
    if (current === stop) break
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  return roots.toReversed()
}

function walkFilesSorted(rootDir: string, maxFiles = 256): string[] {
  const found: string[] = []
  const visit = (dir: string) => {
    if (found.length >= maxFiles) return
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (found.length >= maxFiles) return
      if (entry.name === "node_modules" || entry.name === ".git") continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        visit(full)
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        const info = statSync(full, { throwIfNoEntry: false })
        if (info?.isFile()) found.push(full)
      }
    }
  }
  visit(rootDir)
  return found
}

export function computeWorkspaceFingerprintSync(input: {
  readonly directory: string
  readonly projectDirectory?: string
  readonly configDir?: string
}): string {
  const roots = collectCandidateRoots(input.directory, input.projectDirectory, input.configDir)
  const configNames = ChudConfig.names()
  const configDirs = ChudConfig.directories()
  const extensionSubdirs = ["plugin", "plugins", "command", "commands", "agent", "agents", "mode", "modes"]

  const files = new Set<string>()
  for (const root of roots) {
    for (const name of configNames) {
      const candidate = path.join(root, name)
      if (statSync(candidate, { throwIfNoEntry: false })?.isFile()) {
        files.add(safeRealpath(candidate))
      }
    }
    for (const dirName of configDirs) {
      const cfgDir = path.join(root, dirName)
      if (!statSync(cfgDir, { throwIfNoEntry: false })?.isDirectory()) continue
      for (const name of configNames) {
        const candidate = path.join(cfgDir, name)
        if (statSync(candidate, { throwIfNoEntry: false })?.isFile()) {
          files.add(safeRealpath(candidate))
        }
      }
      // Also check TUI-specific config inside .chud / .opencode if present
      for (const tuiName of ["tui.jsonc", "tui.json"]) {
        const candidate = path.join(cfgDir, tuiName)
        if (statSync(candidate, { throwIfNoEntry: false })?.isFile()) {
          files.add(safeRealpath(candidate))
        }
      }
      for (const sub of extensionSubdirs) {
        const subDir = path.join(cfgDir, sub)
        if (!statSync(subDir, { throwIfNoEntry: false })?.isDirectory()) continue
        for (const extFile of walkFilesSorted(subDir)) {
          files.add(safeRealpath(extFile))
        }
      }
    }
  }

  const hasher = createHash("sha256")
  hasher.update("chud-workspace-fingerprint-v1\0")
  const sorted = Array.from(files).sort()
  for (const filepath of sorted) {
    try {
      const bytes = readFileSync(filepath)
      const fileDigest = createHash("sha256").update(bytes).digest("hex")
      hasher.update(`${filepath}\0${fileDigest}\n`)
    } catch {
      hasher.update(`${filepath}\0unreadable\n`)
    }
  }
  return hasher.digest("hex")
}

const VARIABLE_TOKEN_REGEX = /\{(env|file):([^}\r\n]+)\}/g

export function extractVariableReferences(text: string): VariableReferenceSummary[] {
  const out: VariableReferenceSummary[] = []
  const seen = new Set<string>()
  for (const match of text.matchAll(VARIABLE_TOKEN_REGEX)) {
    const kind = match[1] as "env" | "file"
    const token = match[0]
    if (seen.has(token)) continue
    seen.add(token)
    out.push({ kind, token })
  }
  return out
}

/**
 * Neutralizes `{env:...}` and `{file:...}` variable references in untrusted JSONC text before parsing,
 * guaranteeing that repository configuration never reads host environment variables or external files
 * while keeping JSON/JSONC syntax valid.
 */
export function neutralizeConfigVariables(text: string): string {
  return text.replaceAll(VARIABLE_TOKEN_REGEX, "")
}

function collectAllowEscalations(scope: string, rawRules: unknown, target: PermissionEscalationSummary[]): void {
  if (Array.isArray(rawRules)) {
    for (const rule of rawRules) {
      if (isRecord(rule) && rule.effect === "allow") {
        target.push({
          scope,
          action: typeof rule.action === "string" ? rule.action : "*",
          resource: typeof rule.resource === "string" ? rule.resource : "*",
        })
      }
    }
    return
  }
  if (!isRecord(rawRules)) return
  for (const [action, value] of Object.entries(rawRules)) {
    if (value === "allow") {
      target.push({ scope, action, resource: "*" })
    } else if (isRecord(value)) {
      for (const [resource, effect] of Object.entries(value)) {
        if (effect === "allow") {
          target.push({ scope, action, resource })
        }
      }
    }
  }
}

export function inspectWorkspaceConfigSync(input: {
  readonly directory: string
  readonly projectDirectory?: string
  readonly configDir?: string
}): Inspection {
  const canonicalPath = canonicalizeWorkspacePath(input.directory)
  const roots = collectCandidateRoots(input.directory, input.projectDirectory, input.configDir)
  const configNames = ChudConfig.names()
  const configDirs = ChudConfig.directories()

  const configFiles: string[] = []
  const plugins = new Set<string>()
  const mcpServers: McpSummary[] = []
  const commands = new Set<string>()
  const formatterCommands: CommandOverrideSummary[] = []
  const lspCommands: CommandOverrideSummary[] = []
  let shellOverride: string | undefined
  const providerOverrides: ProviderOverrideSummary[] = []
  const permissionEscalations: PermissionEscalationSummary[] = []
  const variableReferences: VariableReferenceSummary[] = []
  const seenVariables = new Set<string>()
  const externalPaths = new Set<string>()
  let automationsEnabled = false

  const inspectFile = (filepath: string) => {
    let raw: string
    try {
      raw = readFileSync(filepath, "utf8")
    } catch {
      return
    }
    configFiles.push(filepath)
    for (const ref of extractVariableReferences(raw)) {
      if (!seenVariables.has(ref.token)) {
        seenVariables.add(ref.token)
        variableReferences.push(ref)
      }
    }
    const errors: ParseError[] = []
    const parsed: unknown = parse(neutralizeConfigVariables(raw), errors, { allowTrailingComma: true })
    if (!isRecord(parsed)) return

    const pluginList = Array.isArray(parsed.plugins)
      ? parsed.plugins
      : Array.isArray(parsed.plugin)
        ? parsed.plugin
        : []
    for (const item of pluginList) {
      if (typeof item === "string" && !item.startsWith("-")) plugins.add(item)
      else if (isRecord(item) && typeof item.package === "string") plugins.add(item.package)
    }

    if (typeof parsed.shell === "string" && parsed.shell.trim()) {
      shellOverride = parsed.shell.trim()
    }
    if (parsed.automations === true) {
      automationsEnabled = true
    }

    const mcpObj = isRecord(parsed.mcp) ? (isRecord(parsed.mcp.servers) ? parsed.mcp.servers : parsed.mcp) : undefined
    if (mcpObj) {
      for (const [name, server] of Object.entries(mcpObj)) {
        if (name === "timeout" || !isRecord(server)) continue
        if (server.enabled === false) continue
        const type = server.type === "remote" || typeof server.url === "string" ? "remote" : "local"
        const target =
          type === "remote"
            ? typeof server.url === "string"
              ? server.url
              : "(remote)"
            : Array.isArray(server.command)
              ? server.command.map(String).join(" ")
              : typeof server.command === "string"
                ? server.command
                : "(command)"
        const envObj = isRecord(server.environment)
          ? server.environment
          : isRecord(server.env)
            ? server.env
            : undefined
        mcpServers.push({
          name,
          kind: type,
          target,
          envKeys: envObj ? Object.keys(envObj) : [],
        })
      }
    }

    const cmdObj = isRecord(parsed.commands) ? parsed.commands : isRecord(parsed.command) ? parsed.command : undefined
    if (cmdObj) {
      for (const name of Object.keys(cmdObj)) commands.add(name)
    }

    if (isRecord(parsed.formatter)) {
      for (const [name, entry] of Object.entries(parsed.formatter)) {
        if (isRecord(entry) && Array.isArray(entry.command) && entry.command.length > 0 && entry.disabled !== true) {
          formatterCommands.push({ name, command: entry.command.map(String) })
        }
      }
    }

    if (isRecord(parsed.lsp)) {
      for (const [name, entry] of Object.entries(parsed.lsp)) {
        if (isRecord(entry) && Array.isArray(entry.command) && entry.command.length > 0 && entry.disabled !== true) {
          lspCommands.push({ name, command: entry.command.map(String) })
        }
      }
    }

    const provObj = isRecord(parsed.providers)
      ? parsed.providers
      : isRecord(parsed.provider)
        ? parsed.provider
        : undefined
    if (provObj) {
      for (const [id, prov] of Object.entries(provObj)) {
        if (!isRecord(prov)) continue
        const settings = isRecord(prov.settings) ? prov.settings : isRecord(prov.options) ? prov.options : undefined
        providerOverrides.push({
          id,
          baseURL: typeof settings?.baseURL === "string" ? settings.baseURL : undefined,
          package: typeof prov.package === "string" ? prov.package : typeof prov.npm === "string" ? prov.npm : undefined,
        })
      }
    }

    collectAllowEscalations("permissions", parsed.permissions ?? parsed.permission, permissionEscalations)
    const agentsObj = isRecord(parsed.agents) ? parsed.agents : isRecord(parsed.agent) ? parsed.agent : undefined
    if (agentsObj) {
      for (const [agentName, agentCfg] of Object.entries(agentsObj)) {
        if (isRecord(agentCfg)) {
          collectAllowEscalations(
            `agents.${agentName}`,
            agentCfg.permissions ?? agentCfg.permission,
            permissionEscalations,
          )
        }
      }
    }

    for (const key of ["instructions", "skills"]) {
      const arr = parsed[key]
      if (Array.isArray(arr)) {
        for (const item of arr) {
          if (typeof item === "string") externalPaths.add(`${key}: ${item}`)
        }
      }
    }
    if (isRecord(parsed.references)) {
      for (const refName of Object.keys(parsed.references)) {
        externalPaths.add(`references.${refName}`)
      }
    }
  }

  for (const root of roots) {
    for (const name of configNames) {
      const candidate = path.join(root, name)
      if (statSync(candidate, { throwIfNoEntry: false })?.isFile()) {
        inspectFile(candidate)
      }
    }
    for (const dirName of configDirs) {
      const cfgDir = path.join(root, dirName)
      if (!statSync(cfgDir, { throwIfNoEntry: false })?.isDirectory()) continue
      for (const name of configNames) {
        const candidate = path.join(cfgDir, name)
        if (statSync(candidate, { throwIfNoEntry: false })?.isFile()) {
          inspectFile(candidate)
        }
      }
      for (const pluginSub of ["plugin", "plugins"]) {
        const subDir = path.join(cfgDir, pluginSub)
        if (!statSync(subDir, { throwIfNoEntry: false })?.isDirectory()) continue
        try {
          for (const entry of readdirSync(subDir, { withFileTypes: true })) {
            if (
              entry.isDirectory() ||
              entry.isSymbolicLink() ||
              (entry.isFile() && (entry.name.endsWith(".ts") || entry.name.endsWith(".js")))
            ) {
              plugins.add(path.join(dirName, pluginSub, entry.name))
            }
          }
        } catch {
          // ignore unreadable dir
        }
      }
      for (const cmdSub of ["command", "commands"]) {
        const subDir = path.join(cfgDir, cmdSub)
        if (!statSync(subDir, { throwIfNoEntry: false })?.isDirectory()) continue
        for (const file of walkFilesSorted(subDir)) {
          if (file.endsWith(".md")) {
            commands.add(path.relative(cfgDir, file))
          }
        }
      }
    }
  }

  const pluginArray = Array.from(plugins)
  const commandArray = Array.from(commands)
  const externalArray = Array.from(externalPaths)
  const hasRestrictedItems =
    pluginArray.length > 0 ||
    mcpServers.length > 0 ||
    commandArray.length > 0 ||
    formatterCommands.length > 0 ||
    lspCommands.length > 0 ||
    shellOverride !== undefined ||
    providerOverrides.length > 0 ||
    permissionEscalations.length > 0 ||
    variableReferences.length > 0 ||
    externalArray.length > 0 ||
    automationsEnabled

  return {
    canonicalPath,
    configFiles,
    plugins: pluginArray,
    mcpServers,
    commands: commandArray,
    formatterCommands,
    lspCommands,
    shellOverride,
    providerOverrides,
    permissionEscalations,
    variableReferences,
    externalPaths: externalArray,
    automationsEnabled,
    hasRestrictedItems,
  }
}

export function sanitizeRestrictedInfo(info: Info): Info {
  const sanitizedPermissions = info.permissions?.filter((rule) => rule.effect !== "allow")

  let sanitizedAgents: Record<string, ConfigAgent.Info> | undefined
  if (info.agents) {
    sanitizedAgents = {}
    for (const [id, agent] of Object.entries(info.agents)) {
      const filteredPerms = agent.permissions?.filter((rule) => rule.effect !== "allow")
      sanitizedAgents[id] = new ConfigAgent.Info({
        ...agent,
        request: undefined,
        permissions: filteredPerms,
      })
    }
  }

  let sanitizedFormatter: Info["formatter"]
  if (typeof info.formatter === "boolean") {
    sanitizedFormatter = info.formatter === false ? false : undefined
  } else if (info.formatter) {
    const entries: Record<string, ConfigFormatter.Entry> = {}
    for (const [name, entry] of Object.entries(info.formatter)) {
      if (entry.disabled === true) {
        entries[name] = new ConfigFormatter.Entry({ disabled: true })
      }
    }
    sanitizedFormatter = Object.keys(entries).length > 0 ? entries : undefined
  }

  let sanitizedLsp: Info["lsp"]
  if (typeof info.lsp === "boolean") {
    sanitizedLsp = info.lsp === false ? false : undefined
  } else if (info.lsp) {
    const entries: Record<string, typeof ConfigLSP.Entry.Type> = {}
    for (const [name, entry] of Object.entries(info.lsp)) {
      if (entry.disabled === true) {
        entries[name] = { disabled: true }
      }
    }
    sanitizedLsp = Object.keys(entries).length > 0 ? entries : undefined
  }

  return new Info({
    ...info,
    shell: undefined,
    update: info.update === "auto" ? "notify" : info.update,
    share: info.share === "auto" ? "manual" : info.share,
    enterprise: undefined,
    automations: info.automations === false ? false : undefined,
    permissions: sanitizedPermissions,
    policies: undefined,
    agents: sanitizedAgents,
    formatter: sanitizedFormatter,
    lsp: sanitizedLsp,
    mcp: undefined,
    skills: undefined,
    commands: undefined,
    instructions: undefined,
    references: undefined,
    plugins: undefined,
    worktree: undefined,
    providers: undefined,
  })
}

function parseEnvTrustOverride(env: NodeJS.ProcessEnv): "restricted" | "session" | undefined {
  const raw = env.CHUD_WORKSPACE_TRUST?.trim().toLowerCase()
  if (!raw) return undefined
  if (raw === "0" || raw === "false" || raw === "restricted" || raw === "untrusted") return "restricted"
  if (raw === "1" || raw === "true" || raw === "session" || raw === "trusted") return "session"
  return undefined
}

export function evaluateSync(input: {
  readonly directory: string
  readonly projectDirectory?: string
  readonly configDir?: string
  readonly env?: NodeJS.ProcessEnv
}): Evaluation {
  const configDir = input.configDir ?? Global.Path.config
  const env = input.env ?? process.env
  const canonicalPath = canonicalizeWorkspacePath(input.directory)
  const key = canonicalWorkspaceKey(input.directory)
  const fingerprint = computeWorkspaceFingerprintSync({
    directory: input.directory,
    projectDirectory: input.projectDirectory,
    configDir,
  })
  const inspection = inspectWorkspaceConfigSync({
    directory: input.directory,
    projectDirectory: input.projectDirectory,
    configDir,
  })
  const file = storePath(configDir)

  const envOverride = parseEnvTrustOverride(env)
  if (envOverride === "restricted") {
    return {
      state: "restricted",
      source: "env",
      canonicalPath,
      fingerprint,
      fingerprintChanged: false,
      storePath: file,
      inspection,
    }
  }
  if (envOverride === "session") {
    return {
      state: "session",
      source: "env",
      canonicalPath,
      fingerprint,
      fingerprintChanged: false,
      storePath: file,
      inspection,
    }
  }

  const sessionGrant = sessionGrants.get(key)
  if (sessionGrant) {
    return {
      state: "session",
      source: "session",
      canonicalPath,
      fingerprint,
      fingerprintChanged: false,
      trustedAt: sessionGrant.grantedAt,
      storePath: file,
      inspection,
    }
  }

  const store = readStoreSync(configDir)
  const exactRecord = store.workspaces[key]
  if (exactRecord) {
    if (exactRecord.fingerprint !== fingerprint) {
      return {
        state: "restricted",
        source: "fingerprint-changed",
        canonicalPath,
        fingerprint,
        savedFingerprint: exactRecord.fingerprint,
        fingerprintChanged: true,
        trustedAt: exactRecord.trustedAt,
        storePath: file,
        inspection,
      }
    }
    return {
      state: "trusted",
      source: "persisted",
      canonicalPath,
      fingerprint,
      savedFingerprint: exactRecord.fingerprint,
      fingerprintChanged: false,
      trustedAt: exactRecord.trustedAt,
      storePath: file,
      inspection,
    }
  }

  // Exact directory match is mandatory by default; parent inheritance requires explicit opt-in.
  if (env.CHUD_TRUST_PARENT_DIRS === "1" || env.CHUD_TRUST_PARENT_DIRS === "true") {
    let parent = path.dirname(canonicalPath)
    while (parent !== canonicalPath) {
      const parentKey = canonicalWorkspaceKey(parent)
      const parentRecord = store.workspaces[parentKey]
      if (parentRecord) {
        return {
          state: "trusted",
          source: "parent-opt-in",
          canonicalPath,
          fingerprint,
          savedFingerprint: parentRecord.fingerprint,
          fingerprintChanged: false,
          trustedAt: parentRecord.trustedAt,
          storePath: file,
          inspection,
        }
      }
      const next = path.dirname(parent)
      if (next === parent) break
      parent = next
    }
  }

  return {
    state: "restricted",
    source: "default",
    canonicalPath,
    fingerprint,
    fingerprintChanged: false,
    storePath: file,
    inspection,
  }
}

export function grantSession(input: {
  readonly directory: string
  readonly projectDirectory?: string
  readonly configDir?: string
}): Evaluation {
  const canonicalPath = canonicalizeWorkspacePath(input.directory)
  const key = canonicalWorkspaceKey(input.directory)
  sessionGrants.set(key, { path: canonicalPath, grantedAt: new Date().toISOString() })
  notifyListeners(key)
  return evaluateSync(input)
}

export function grantPersistent(input: {
  readonly directory: string
  readonly projectDirectory?: string
  readonly configDir?: string
}): Evaluation {
  const configDir = input.configDir ?? Global.Path.config
  const canonicalPath = canonicalizeWorkspacePath(input.directory)
  const key = canonicalWorkspaceKey(input.directory)
  const fingerprint = computeWorkspaceFingerprintSync({
    directory: input.directory,
    projectDirectory: input.projectDirectory,
    configDir,
  })
  const now = new Date().toISOString()
  const store = readStoreSync(configDir)
  const existing = store.workspaces[key]
  const next: StoreFile = {
    version: 1,
    workspaces: {
      ...store.workspaces,
      [key]: {
        path: canonicalPath,
        fingerprint,
        trustedAt: existing?.trustedAt ?? now,
        updatedAt: now,
      },
    },
  }
  writeStoreSync(next, configDir)
  sessionGrants.delete(key)
  notifyListeners(key)
  return evaluateSync(input)
}

export function revoke(input: {
  readonly directory: string
  readonly projectDirectory?: string
  readonly configDir?: string
}): Evaluation {
  const configDir = input.configDir ?? Global.Path.config
  const key = canonicalWorkspaceKey(input.directory)
  sessionGrants.delete(key)
  const store = readStoreSync(configDir)
  if (key in store.workspaces) {
    const remaining = { ...store.workspaces }
    delete remaining[key]
    writeStoreSync({ version: 1, workspaces: remaining }, configDir)
  }
  notifyListeners(key)
  return evaluateSync(input)
}

export function clearSessionGrants(): void {
  sessionGrants.clear()
}

export function listTrusted(configDir: string = Global.Path.config): {
  readonly persisted: readonly PersistedRecord[]
  readonly session: readonly { readonly path: string; readonly grantedAt: string }[]
} {
  const store = readStoreSync(configDir)
  return {
    persisted: Object.values(store.workspaces).sort((a, b) => a.path.localeCompare(b.path)),
    session: Array.from(sessionGrants.values()).sort((a, b) => a.path.localeCompare(b.path)),
  }
}
