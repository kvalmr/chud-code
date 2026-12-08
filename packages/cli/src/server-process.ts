import { ChudConfig } from "@opencode/util/chud-config"
export * as ServerProcess from "./server-process"

import { NodeServices } from "@effect/platform-node"
import { Service } from "@opencode/client/effect/service"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { OPENCODE_ARTIFACT, OPENCODE_CHANNEL, OPENCODE_VERSION } from "./version"
import { AppProcess } from "@opencode/util/process"
import { randomBytes, randomUUID } from "node:crypto"
import { Effect, Option, Redacted, Schema } from "effect"
import { PersistentPty } from "@opencode/schema/persistent-pty"
import { HttpServer } from "effect/http"
import { NetAddress } from "effect/net"
import { Env } from "./env"
import { PortOwner } from "./services/port-owner"
import { ServiceConfig } from "./services/service-config"
import { RetainedImage } from "./services/retained-image"
import { ServiceRegistration } from "./services/service-registration"
import { RemoteTunnel } from "./services/remote-tunnel"
import { WebUi } from "./services/web-ui"
import { databasePath } from "./database-path"

export type Mode = "default" | "service" | "stdio"

export type Options = {
  readonly mode: Mode
  readonly hostname?: string
  readonly port?: number
  readonly cors?: readonly string[]
  readonly allowInsecureHttp?: boolean
}

export function isLoopbackBindHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "")
  if (host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "0:0:0:0:0:0:0:1") {
    return true
  }
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
}

export function isTailscaleBindHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "")
  if (host.endsWith(".ts.net")) return true
  if (host.startsWith("fd7a:115c:a1e0:")) return true
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (!m) return false
  const a = Number.parseInt(m[1]!, 10)
  const b = Number.parseInt(m[2]!, 10)
  return a === 100 && b >= 64 && b <= 127
}

export function validateServeBindSecurity(input: {
  readonly hostname: string
  readonly explicitPassword?: string
  readonly allowInsecureHttp?: boolean
  readonly env?: NodeJS.ProcessEnv
}): { readonly ok: true; readonly warning?: string } | { readonly ok: false; readonly error: string } {
  const host = input.hostname.trim() || "127.0.0.1"
  if (isLoopbackBindHost(host)) {
    return { ok: true }
  }
  const explicit = input.explicitPassword?.trim()
  if (!explicit || explicit.length < 12) {
    return {
      ok: false,
      error:
        `Refusing to bind Chud Code server to non-loopback address '${host}' without an explicit strong password (>= 12 characters). ` +
        `Set CHUD_SERVER_PASSWORD before starting 'chud serve --hostname ${host}'.`,
    }
  }
  const env = input.env ?? process.env
  const allowInsecure =
    input.allowInsecureHttp === true ||
    truthy(env.CHUD_ALLOW_INSECURE_HTTP ?? env.OPENCODE_ALLOW_INSECURE_HTTP)
  if (isTailscaleBindHost(host)) {
    return {
      ok: true,
      warning:
        `Warning: Chud Code is listening over HTTP on Tailscale interface '${host}'. ` +
        `Prefer 'tailscale serve' HTTPS or SSH port-forwarding if untrusted peers share the tailnet.`,
    }
  }
  if (!allowInsecure) {
    return {
      ok: false,
      error:
        `Refusing to expose unencrypted HTTP Basic Auth on non-loopback address '${host}'. ` +
        `Prefer binding to 127.0.0.1 behind a TLS reverse proxy, SSH tunnel, or Tailscale HTTPS, ` +
        `or pass '--allow-insecure-http' (CHUD_ALLOW_INSECURE_HTTP=1) on a trusted private network.`,
    }
  }
  return {
    ok: true,
    warning:
      `Warning: Chud Code is listening over unencrypted HTTP on '${host}' (--allow-insecure-http). ` +
      `Credentials and session traffic traverse the network without TLS.`,
  }
}

// The process effect lives until server shutdown; tracing it would parent every request to one process-lifetime trace.
export const run = Effect.fnUntraced(function* (options: Options) {
  return yield* processEffect(options).pipe(
    Effect.provide(
      LayerNode.compile(LayerNode.group([Global.node, AppProcess.node]), {
        replacements: [
          Global.node.replace(
            Global.layerWith(ChudConfig.env("CONFIG_DIR") ? { config: ChudConfig.env("CONFIG_DIR") } : {}),
          ),
        ],
      }),
    ),
    Effect.provide(NodeServices.layer),
  )
})

const processEffect = Effect.fnUntraced(function* (options: Options) {
  const inherited = process.env.OPENCODE_PTY_HANDOFF
  delete process.env.OPENCODE_PTY_HANDOFF
  const handoff =
    inherited === undefined
      ? undefined
      : yield* Schema.decodeUnknownEffect(Schema.fromJsonString(PersistentPty.Handoff))(inherited).pipe(
          Effect.catch(() =>
            Effect.logWarning("Ignoring invalid PTY restart handoff; persistent terminals will start fresh").pipe(
              Effect.as(undefined),
            ),
          ),
        )
  const global = yield* Global.Service
  // A sandbox may deny $HOME; the service then keeps the cwd it was launched from.
  if (options.mode === "service")
    yield* Effect.try(() => process.chdir(global.home)).pipe(
      Effect.catch((cause) => Effect.logWarning("failed to change service directory to home", { cause })),
    )
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const foreground = options.mode === "default"
      const registrationFile = options.mode === "service" ? yield* ServiceConfig.registrationFile() : undefined
      const config = options.mode === "service" ? yield* ServiceConfig.read() : {}
      const hostname = options.hostname ?? config.hostname ?? "127.0.0.1"
      const port = options.port ?? config.port ?? (options.mode === "service" ? ServiceConfig.defaultPort() : undefined)
      const findIncumbent =
        registrationFile !== undefined && port !== undefined
          ? Service.incumbent({ file: registrationFile, url: serviceURL(hostname, port) })
          : undefined
      if (findIncumbent !== undefined && (yield* findIncumbent) !== undefined) return
      // Desktop can launch the service directly without injecting its saved environment.
      Object.assign(process.env, ServiceConfig.processEnv(config.env))
      // Keep a package-manager or curl install replaceable while the service runs; Desktop updates its own copy.
      if (options.mode === "service" && process.platform === "win32" && RetainedImage.installed(global.home))
        yield* RetainedImage.retain(global.cache, "service")
      const { start } = yield* Effect.promise(() => import("@opencode/server/process"))
      const environmentPassword = yield* Env.password
      // Keep the lease credential out of the environment inherited by tools.
      if (options.mode === "stdio") {
        delete process.env.CHUD_PASSWORD
        delete process.env.CHUD_SERVER_PASSWORD
        delete process.env.OPENCODE_PASSWORD
        delete process.env.OPENCODE_SERVER_PASSWORD
      }
      const explicitPassword =
        options.mode === "service"
          ? config.password
          : environmentPassword
            ? Redacted.value(environmentPassword)
            : undefined
      const bindCheck = validateServeBindSecurity({
        hostname,
        explicitPassword,
        allowInsecureHttp: options.allowInsecureHttp,
      })
      if (!bindCheck.ok) {
        return yield* Effect.fail(new Error(bindCheck.error))
      }
      if (bindCheck.warning) {
        process.stderr.write(bindCheck.warning + "\n")
      }
      const password = explicitPassword || randomBytes(32).toString("base64url")
      if (!password) return yield* Effect.fail(new Error("Missing server password"))
      const instanceID = randomUUID()
      const transform = yield* WebUi.handler()
      const remote = { urls: [] as ReadonlyArray<string> }
      const launch = start(
        {
          app: {
            name: process.env.OPENCODE_CLIENT ?? OPENCODE_ARTIFACT,
            version: OPENCODE_VERSION,
            channel: OPENCODE_CHANNEL,
          },
          hostname,
          port,
          cors: options.cors ?? config.cors,
          password,
          pty: { handoff },
          simulation: truthy(process.env.CHUD_SIMULATE ?? process.env.OPENCODE_SIMULATE),
          database: {
            path: databasePath(global.data),
          },
          models: {
            url: process.env.CHUD_MODELS_URL ?? process.env.OPENCODE_MODELS_URL,
            file: process.env.CHUD_MODELS_PATH ?? process.env.OPENCODE_MODELS_PATH,
            fetch: !truthy(process.env.CHUD_DISABLE_MODELS_FETCH ?? process.env.OPENCODE_DISABLE_MODELS_FETCH),
          },
          config: {
            directory: ChudConfig.env("CONFIG_DIR"),
            project: !truthy(
              process.env.CHUD_CONFIG_PROJECT_DISABLE ??
                process.env.CHUD_DISABLE_PROJECT_CONFIG ??
                process.env.OPENCODE_CONFIG_PROJECT_DISABLE ??
                process.env.OPENCODE_DISABLE_PROJECT_CONFIG,
            ),
            // Config reads .claude only for skills; CLAUDE.md is gated under instructions.
            claude: !(
              truthy(process.env.CHUD_DISABLE_CLAUDE_CODE ?? process.env.OPENCODE_DISABLE_CLAUDE_CODE) ||
              truthy(process.env.CHUD_DISABLE_CLAUDE_CODE_SKILLS ?? process.env.OPENCODE_DISABLE_CLAUDE_CODE_SKILLS)
            ),
            file: ChudConfig.env("CONFIG"),
            content: ChudConfig.env("CONFIG_CONTENT"),
          },
          instructions: {
            claude: !(
              truthy(process.env.CHUD_DISABLE_CLAUDE_CODE ?? process.env.OPENCODE_DISABLE_CLAUDE_CODE) ||
              truthy(process.env.CHUD_DISABLE_CLAUDE_CODE_PROMPT ?? process.env.OPENCODE_DISABLE_CLAUDE_CODE_PROMPT)
            ),
          },
          windows: {
            gitbash: process.env.CHUD_GIT_BASH_PATH ?? process.env.OPENCODE_GIT_BASH_PATH,
          },
          fs: {
            filewatcher: !truthy(
              process.env.CHUD_FILEWATCHER_DISABLE ??
                process.env.CHUD_DISABLE_FILEWATCHER ??
                process.env.OPENCODE_FILEWATCHER_DISABLE ??
                process.env.OPENCODE_DISABLE_FILEWATCHER,
            ),
            fff:
              (process.env.CHUD_DISABLE_FFF ?? process.env.OPENCODE_DISABLE_FFF) === undefined
                ? process.platform !== "win32"
                : !truthy(process.env.CHUD_DISABLE_FFF ?? process.env.OPENCODE_DISABLE_FFF),
          },
        },
        registrationFile === undefined
          ? undefined
          : {
              onListen: (address, shutdown) =>
                Effect.gen(function* () {
                  if (!config.password) yield* ServiceConfig.password(password)
                  return yield* ServiceRegistration.register({
                    address,
                    password,
                    id: instanceID,
                    file: registrationFile,
                    shutdown,
                  })
                }),
            },
        transform,
        () => remote.urls,
      )
      const server = yield* launch.pipe(
        Effect.catch((error) => {
          if (findIncumbent === undefined || !addressInUse(error)) return Effect.fail(error)
          return Effect.gen(function* () {
            const deadline = Date.now() + 15_000
            while (Date.now() < deadline) {
              const found = yield* findIncumbent.pipe(Effect.timeoutOption(deadline - Date.now()))
              if (Option.isSome(found) && found.value !== undefined) return
              yield* Effect.sleep("100 millis")
              if (Date.now() >= deadline) break
              // Failed binds close their scope; a successful bind may take longer than this window to boot.
              const server = yield* launch.pipe(Effect.catchIf(addressInUse, () => Effect.void))
              if (server !== undefined) return server
            }
            const owner = port === undefined ? undefined : yield* PortOwner.describe(port, hostname)
            return yield* Effect.fail(
              new Error(
                `Managed service port ${port} on ${hostname} is already in use by ${owner ?? "another process"}. ` +
                  "Configure another port with `opencode service set port <port>` and start the service again.",
                { cause: error },
              ),
            )
          })
        }),
      )
      if (server === undefined) return
      if (registrationFile !== undefined && config.remote !== undefined && NetAddress.isInetAddress(server.address)) {
        const bound = NetAddress.formatIp(server.address.address)
        // A wildcard bind also listens on loopback, which is all the tunnel needs to reach.
        const target =
          bound === "0.0.0.0" || bound === "::"
            ? `127.0.0.1:${server.address.port}`
            : NetAddress.formatInet(server.address)
        yield* Effect.forkScoped(
          RemoteTunnel.run({
            route: config.remote.route,
            target,
            onURL: (url) => {
              remote.urls = url === undefined ? [] : [url]
            },
          }),
        )
      }
      const url = HttpServer.formatAddress(server.address)
      console.log(options.mode === "stdio" ? JSON.stringify({ url }) : `server listening on ${url}`)
      if (foreground && !environmentPassword) console.log(`server password ${password}`)
      return yield* options.mode === "service"
        ? server.shutdown
        : options.mode === "stdio"
          ? waitForStdinClose()
          : Effect.never
    }).pipe(Effect.annotateLogs({ role: "server" })),
  )
})

function serviceURL(hostname: string, port: number) {
  return `http://${hostname.includes(":") ? `[${hostname}]` : hostname}:${port}`
}

function truthy(value?: string) {
  return value === "1" || value?.toLowerCase() === "true"
}

function addressInUse(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false
  if ("code" in error && error.code === "EADDRINUSE") return true
  return "cause" in error && addressInUse(error.cause)
}

function waitForStdinClose() {
  return Effect.callback<void>((resume) => {
    const close = () => resume(Effect.void)
    process.stdin.once("end", close)
    process.stdin.once("close", close)
    process.stdin.resume()
    if (process.stdin.readableEnded || process.stdin.destroyed) close()
    return Effect.sync(() => {
      process.stdin.off("end", close)
      process.stdin.off("close", close)
      process.stdin.pause()
    })
  })
}
