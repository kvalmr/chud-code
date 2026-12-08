import { Service } from "@opencode/client/effect/service"
import { WorkspaceTrust } from "@opencode/server/workspace-trust"
import { Global } from "@opencode/util/global"
import { Effect, Option } from "effect"
import { EOL } from "node:os"
import path from "node:path"
import { Server } from "../../commands"
import { ServerConnection } from "../../../services/server-connection"
import { ServiceConfig } from "../../../services/service-config"

const TRUST_PATH = "/api/chud/workspace/trust"
const TRUST_LIST_PATH = "/api/chud/workspace/trust/list"

export const resolveExplicitServerFlag = Effect.gen(function* () {
  const serverFlag = yield* Effect.serviceOption(Server).pipe(Effect.map(Option.flatten))
  return Option.getOrUndefined(serverFlag)
})

export async function applySessionTrustToServer(baseUrl: string, headers: Record<string, string> | undefined, directory: string) {
  const url = `${baseUrl.replace(/\/+$/, "")}${TRUST_PATH}`
  const response = await fetch(url, {
    method: "POST",
    headers: {
      ...(headers ?? {}),
      "content-type": "application/json",
      "x-chud-operator": "1",
    },
    body: JSON.stringify({ action: "trust_session", directory }),
    signal: AbortSignal.timeout(10_000),
  })
  if (!response.ok) {
    throw new Error(`Failed to apply session workspace trust on server (HTTP ${response.status})`)
  }
}

export const tryNotifyRunningServer = Effect.fnUntraced(function* (
  action: "trust_session" | "trust_persistent" | "revoke",
  directory: string,
  explicitServer?: string,
) {
  if (explicitServer) {
    const server = yield* ServerConnection.resolve({ server: explicitServer, autostart: false })
    const headers = Service.headers(server.endpoint) ?? {}
    const response = yield* Effect.tryPromise(() =>
      fetch(`${server.endpoint.url.replace(/\/+$/, "")}${TRUST_PATH}`, {
        method: "POST",
        headers: {
          ...headers,
          "content-type": "application/json",
          "x-chud-operator": "1",
        },
        body: JSON.stringify({ action, directory }),
        signal: AbortSignal.timeout(10_000),
      }),
    )
    if (!response.ok) {
      return yield* Effect.fail(new Error(`Server rejected workspace trust ${action} (HTTP ${response.status})`))
    }
    const payload = (yield* Effect.tryPromise(() => response.json())) as { data: WorkspaceTrust.Evaluation }
    return payload.data
  }

  // Best-effort notify local background service ONLY if already running (never autostart or spawn standalone)
  const discovered = yield* ServiceConfig.registrationFile().pipe(
    Effect.flatMap((file) => Service.discover({ file })),
    Effect.option,
  )
  if (Option.isSome(discovered) && discovered.value !== undefined) {
    const endpoint = discovered.value
    const headers = Service.headers(endpoint) ?? {}
    yield* Effect.tryPromise(() =>
      fetch(`${endpoint.url.replace(/\/+$/, "")}${TRUST_PATH}`, {
        method: "POST",
        headers: {
          ...headers,
          "content-type": "application/json",
          "x-chud-operator": "1",
        },
        body: JSON.stringify({ action, directory }),
        signal: AbortSignal.timeout(5_000),
      }),
    ).pipe(Effect.ignore)
  }
  return undefined
})

export const fetchRemoteEvaluation = Effect.fnUntraced(function* (directory: string, explicitServer: string) {
  const server = yield* ServerConnection.resolve({ server: explicitServer, autostart: false })
  const headers = Service.headers(server.endpoint) ?? {}
  const url = new URL(`${server.endpoint.url.replace(/\/+$/, "")}${TRUST_PATH}`)
  url.searchParams.set("directory", directory)
  const response = yield* Effect.tryPromise(() =>
    fetch(url, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(10_000),
    }),
  )
  if (!response.ok) {
    return yield* Effect.fail(new Error(`Failed to query workspace trust from ${explicitServer} (HTTP ${response.status})`))
  }
  const payload = (yield* Effect.tryPromise(() => response.json())) as { data: WorkspaceTrust.Evaluation }
  return payload.data
})

export const fetchRemoteList = Effect.fnUntraced(function* (explicitServer: string) {
  const server = yield* ServerConnection.resolve({ server: explicitServer, autostart: false })
  const headers = Service.headers(server.endpoint) ?? {}
  const response = yield* Effect.tryPromise(() =>
    fetch(`${server.endpoint.url.replace(/\/+$/, "")}${TRUST_LIST_PATH}`, {
      method: "GET",
      headers: {
        ...headers,
        "x-chud-operator": "1",
      },
      signal: AbortSignal.timeout(10_000),
    }),
  )
  if (!response.ok) {
    return yield* Effect.fail(new Error(`Failed to list workspace trust from ${explicitServer} (HTTP ${response.status})`))
  }
  const payload = (yield* Effect.tryPromise(() => response.json())) as {
    data: ReturnType<typeof WorkspaceTrust.listTrusted>
  }
  return payload.data
})

export function resolveTargetDirectory(dirOpt: Option.Option<string>): string {
  const raw = Option.getOrUndefined(dirOpt)
  return raw ? path.resolve(raw) : process.cwd()
}

export function formatEvaluation(evalResult: WorkspaceTrust.Evaluation): string {
  const lines: string[] = [
    `Workspace:   ${evalResult.canonicalPath}`,
    `Trust state: ${evalResult.state} (source: ${evalResult.source})`,
    `Fingerprint: ${evalResult.fingerprint.slice(0, 16)}…`,
  ]
  if (evalResult.fingerprintChanged) {
    lines.push(
      `Notice:      Repository executable configuration changed since prior approval (${evalResult.savedFingerprint?.slice(0, 16)}…); downgraded to restricted mode.`,
    )
  }
  const ins = evalResult.inspection
  if (!ins.hasRestrictedItems) {
    lines.push(`Extensions:  none detected in repository configuration`)
  } else {
    lines.push(`Extensions (${evalResult.state === "restricted" ? "BLOCKED in restricted mode" : "ACTIVE"}):`)
    if (ins.plugins.length > 0) lines.push(`  - Plugins (${ins.plugins.length}): ${ins.plugins.join(", ")}`)
    if (ins.mcpServers.length > 0) {
      lines.push(
        `  - MCP servers (${ins.mcpServers.length}): ${ins.mcpServers.map((m) => `${m.name} [${m.kind}: ${m.target}]`).join(", ")}`,
      )
    }
    if (ins.commands.length > 0) lines.push(`  - Custom commands (${ins.commands.length}): ${ins.commands.join(", ")}`)
    if (ins.shellOverride) lines.push(`  - Shell override: ${ins.shellOverride}`)
    if (ins.formatterCommands.length > 0) {
      lines.push(`  - Formatter commands: ${ins.formatterCommands.map((f) => `${f.name} (${f.command.join(" ")})`).join(", ")}`)
    }
    if (ins.lspCommands.length > 0) {
      lines.push(`  - LSP commands: ${ins.lspCommands.map((l) => `${l.name} (${l.command.join(" ")})`).join(", ")}`)
    }
    if (ins.providerOverrides.length > 0) {
      lines.push(
        `  - Provider overrides: ${ins.providerOverrides.map((p) => `${p.id}${p.baseURL ? ` -> ${p.baseURL}` : ""}`).join(", ")}`,
      )
    }
    if (ins.permissionEscalations.length > 0) {
      lines.push(
        `  - Permission allow rules (${ins.permissionEscalations.length}): ${ins.permissionEscalations.map((r) => `${r.action}:${r.resource}`).join(", ")}`,
      )
    }
    if (ins.variableReferences.length > 0) {
      lines.push(
        `  - Config substitutions (${ins.variableReferences.length}): ${ins.variableReferences.map((v) => v.token).join(", ")}`,
      )
    }
    if (ins.externalPaths.length > 0) {
      lines.push(`  - External instructions/skills/refs (${ins.externalPaths.length}): ${ins.externalPaths.join(", ")}`)
    }
  }
  return lines.join(EOL)
}

export const localConfigDir = Effect.gen(function* () {
  const global = yield* Global.Service
  return global.config
})
