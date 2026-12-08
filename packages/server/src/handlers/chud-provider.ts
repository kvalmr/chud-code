import { Config } from "@opencode/core/config"
import { Credential } from "@opencode/core/credential"
import { Integration } from "@opencode/core/integration"
import { LocationServiceMap } from "@opencode/core/location-services"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { Config as ConfigSchema } from "@opencode/schema/config"
import { Global } from "@opencode/util/global"
import { Duration, Effect, Layer, Schema } from "effect"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"
import dns from "node:dns/promises"
import http from "node:http"
import https from "node:https"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { ServerAuth } from "../auth"
import { CorsConfig, isAllowedRequestOrigin } from "../cors"
import { requestRef } from "../location"
import { authorizedRequest, unauthorizedResponse } from "../middleware/authorization"

export const CHUD_PROVIDER_LIST_PATH = "/api/chud/provider/list"
export const CHUD_PROVIDER_PROBE_PATH = "/api/chud/provider/probe"
export const CHUD_PROVIDER_CONFIGURE_PATH = "/api/chud/provider/configure"
export const CHUD_PROVIDER_REMOVE_PATH = "/api/chud/provider/remove"
export const CHUD_PROVIDER_DIAGNOSE_PATH = "/api/chud/provider/diagnose"

export const CHUD_OPERATOR_HEADER = "x-chud-operator"

export const LocalPreset = Schema.Literals([
  "llamacpp",
  "ollama",
  "litellm",
  "lmstudio",
  "vllm",
  "sglang",
  "custom",
])
export type LocalPreset = typeof LocalPreset.Type

const SAFE_PROVIDER_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/i
const DISALLOWED_PROVIDER_IDS = new Set(["__proto__", "constructor", "prototype", "opencode", "opencode-go"])

const MAX_RESPONSE_BYTES = 512 * 1024

// Non-HTTP / sensitive administrative ports never valid for OpenAI-compatible inference probes.
const BLOCKED_PORTS = new Set([
  21, 22, 23, 25, 53, 111, 135, 137, 138, 139, 161, 389, 445, 512, 513, 514, 1433, 1521, 2049, 2375, 2376, 2379, 3306,
  3389, 5432, 5900, 6379, 6443, 9200, 11211, 27017,
])

const BLOCKED_METADATA_HOSTS = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "metadata",
  "instance-data",
  "169.254.169.254",
  "100.100.100.200",
  "192.0.0.192",
])

const ProbePayload = Schema.Struct({
  preset: LocalPreset.pipe(Schema.optional),
  baseURL: Schema.String,
  apiKey: Schema.String.pipe(Schema.optional),
  timeoutMs: Schema.Int.pipe(Schema.optional),
})

const ConfigurePayload = Schema.Struct({
  preset: LocalPreset.pipe(Schema.optional),
  providerID: Schema.String,
  previousProviderID: Schema.String.pipe(Schema.optional),
  providerName: Schema.String.pipe(Schema.optional),
  baseURL: Schema.String,
  modelID: Schema.String,
  modelName: Schema.String.pipe(Schema.optional),
  contextLimit: Schema.Int.pipe(Schema.optional),
  outputLimit: Schema.Int.pipe(Schema.optional),
  toolsSupported: Schema.Boolean.pipe(Schema.optional),
  timeoutMs: Schema.Int.pipe(Schema.optional),
  apiKey: Schema.String.pipe(Schema.optional),
  clearApiKey: Schema.Boolean.pipe(Schema.optional),
  setDefaultModel: Schema.Boolean.pipe(Schema.optional),
})

const RemovePayload = Schema.Struct({
  providerID: Schema.String,
  confirm: Schema.Boolean,
  removeCredential: Schema.Boolean.pipe(Schema.optional),
})

const DiagnosePayload = Schema.Struct({
  baseURL: Schema.String,
  modelID: Schema.String,
  providerID: Schema.String.pipe(Schema.optional),
  apiKey: Schema.String.pipe(Schema.optional),
  confirmInference: Schema.Boolean,
  testTools: Schema.Boolean.pipe(Schema.optional),
  timeoutMs: Schema.Int.pipe(Schema.optional),
})

export interface DiscoveredLocalModel {
  readonly id: string
  readonly name: string
  readonly context?: number
  readonly output?: number
  readonly tools?: boolean
  readonly reasoning?: boolean
  readonly vision?: boolean
  readonly capabilitySource: "provider-declared" | "unknown"
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function sanitizeDiagnosticText(text: string, secret?: string): string {
  let out = text
  if (secret && secret.trim().length >= 4) {
    out = out.replaceAll(secret.trim(), "[REDACTED]")
  }
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
  out = out.replace(/Basic\s+[A-Za-z0-9+/=]+/gi, "Basic [REDACTED]")
  out = out.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "sk-[REDACTED]")
  return out.slice(0, 400)
}

function classifyIPv4(ip: string): "blocked" | "private" | "public" {
  const parts = ip.split(".").map((segment) => Number.parseInt(segment, 10))
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return "blocked"
  const [a, b, c, d] = parts as [number, number, number, number]

  // 0.0.0.0/8 unspecified, 169.254.0.0/16 link-local & cloud IMDS, 224.0.0.0/4 multicast, 240.0.0.0/4 reserved/broadcast
  if (a === 0 || (a === 169 && b === 254) || a >= 224) return "blocked"
  // Alibaba Cloud IMDS (100.100.100.200) and Oracle Cloud IMDS (192.0.0.192)
  if (a === 100 && b === 100 && c === 100 && d === 200) return "blocked"
  if (a === 192 && b === 0 && c === 0 && d === 192) return "blocked"

  // Loopback (127.0.0.0/8), RFC1918 LAN (10/8, 172.16/12, 192.168/16), and Tailscale/CGNAT (100.64.0.0/10)
  if (
    a === 127 ||
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127)
  ) {
    return "private"
  }
  return "public"
}

function ipv4FromWords(hi: number, lo: number): string {
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`
}

function parseIPv6Words(ip: string): number[] | undefined {
  if (!net.isIPv6(ip)) return undefined
  let working = ip.toLowerCase()
  const lastColon = working.lastIndexOf(":")
  if (lastColon !== -1 && working.slice(lastColon + 1).includes(".")) {
    const v4Part = working.slice(lastColon + 1)
    if (!net.isIPv4(v4Part)) return undefined
    const octets = v4Part.split(".").map((n) => Number.parseInt(n, 10))
    const hi = ((octets[0]! << 8) | octets[1]!) >>> 0
    const lo = ((octets[2]! << 8) | octets[3]!) >>> 0
    working = `${working.slice(0, lastColon)}:${hi.toString(16)}:${lo.toString(16)}`
  }
  const halves = working.split("::")
  if (halves.length > 2) return undefined
  const parsePart = (part: string) =>
    part === "" ? [] : part.split(":").map((seg) => Number.parseInt(seg, 16))
  const left = parsePart(halves[0]!)
  const right = halves.length === 2 ? parsePart(halves[1]!) : []
  if (left.some((n) => !Number.isInteger(n) || n < 0 || n > 0xffff)) return undefined
  if (right.some((n) => !Number.isInteger(n) || n < 0 || n > 0xffff)) return undefined
  if (halves.length === 1) {
    return left.length === 8 ? left : undefined
  }
  const missing = 8 - (left.length + right.length)
  if (missing < 1) return undefined
  return [...left, ...Array.from({ length: missing }, () => 0), ...right]
}

export function classifyIPAddress(rawIp: string): "blocked" | "private" | "public" {
  const ip = rawIp.replace(/^\[|\]$/g, "").split("%")[0]!.trim().toLowerCase()
  if (net.isIPv4(ip)) return classifyIPv4(ip)
  const w = parseIPv6Words(ip)
  if (!w) return "blocked"

  // Unspecified `::`
  if (w.every((word) => word === 0)) return "blocked"
  // Loopback `::1`
  if (w.slice(0, 7).every((word) => word === 0) && w[7] === 1) return "private"
  // IPv4-mapped `::ffff:0:0/96`
  if (w.slice(0, 5).every((word) => word === 0) && w[5] === 0xffff) {
    return classifyIPv4(ipv4FromWords(w[6]!, w[7]!))
  }
  // Deprecated IPv4-compatible `::w.x.y.z` (`::/96`, excluding `::` and `::1` handled above)
  if (w.slice(0, 6).every((word) => word === 0)) {
    return classifyIPv4(ipv4FromWords(w[6]!, w[7]!))
  }
  // SIIT IPv4-translated `::ffff:0:w.x.y.z`
  if (w.slice(0, 4).every((word) => word === 0) && w[4] === 0xffff && w[5] === 0) {
    return classifyIPv4(ipv4FromWords(w[6]!, w[7]!))
  }
  // NAT64 `64:ff9b::/96` and `64:ff9b:1::/48`
  if (
    w[0] === 0x0064 &&
    w[1] === 0xff9b &&
    ((w[2] === 0 && w[3] === 0 && w[4] === 0 && w[5] === 0) || w[2] === 0x0001)
  ) {
    return classifyIPv4(ipv4FromWords(w[6]!, w[7]!))
  }
  // 6to4 `2002::/16`
  if (w[0] === 0x2002) {
    return classifyIPv4(ipv4FromWords(w[1]!, w[2]!))
  }
  // Teredo `2001:0000::/32` (obfuscated client IPv4 in ~w[6..7])
  if (w[0] === 0x2001 && w[1] === 0x0000) {
    if (classifyIPv4(ipv4FromWords(w[6]! ^ 0xffff, w[7]! ^ 0xffff)) === "blocked") return "blocked"
  }
  // AWS IPv6 IMDS `fd00:ec2::254`
  if (w[0] === 0xfd00 && w[1] === 0x0ec2 && w.slice(2, 7).every((word) => word === 0) && w[7] === 0x0254) {
    return "blocked"
  }
  // Link-local `fe80::/10` and multicast `ff00::/8`
  if ((w[0]! & 0xffc0) === 0xfe80 || (w[0]! & 0xff00) === 0xff00) return "blocked"
  // Unique Local `fc00::/7` (`fc..` / `fd..`)
  if ((w[0]! & 0xfe00) === 0xfc00) return "private"
  return "public"
}

export type DnsLookupRecord = { readonly address: string; readonly family: number }
export type DnsLookupFn = (hostname: string) => Promise<ReadonlyArray<DnsLookupRecord>>

export type ValidatedEndpoint =
  | {
      readonly ok: true
      readonly url: URL
      readonly isPrivateOrLocal: boolean
      readonly resolvedAddress?: { readonly address: string; readonly family: 4 | 6 }
    }
  | { readonly ok: false; readonly status: 400 | 403; readonly message: string }

export async function validateEndpointTarget(
  raw: string,
  options: { readonly resolveDNS?: boolean; readonly dnsLookup?: DnsLookupFn } = {},
): Promise<ValidatedEndpoint> {
  const trimmed = raw.trim()
  if (!trimmed) {
    return { ok: false, status: 400, message: "Endpoint URL is required." }
  }
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return { ok: false, status: 400, message: "Invalid endpoint URL." }
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, status: 400, message: "Endpoint URL must start with http:// or https://." }
  }
  if (url.username || url.password) {
    return {
      ok: false,
      status: 400,
      message: "Do not embed credentials in the endpoint URL; use the optional API key field instead.",
    }
  }
  if (url.search || url.hash) {
    return { ok: false, status: 400, message: "Endpoint URL must not contain query parameters or fragments." }
  }

  const effectivePort = url.port ? Number.parseInt(url.port, 10) : url.protocol === "https:" ? 443 : 80
  if (!Number.isInteger(effectivePort) || effectivePort < 1 || effectivePort > 65535) {
    return { ok: false, status: 400, message: "Endpoint port must be between 1 and 65535." }
  }
  if (BLOCKED_PORTS.has(effectivePort)) {
    return {
      ok: false,
      status: 403,
      message: `Port ${effectivePort} is reserved for non-HTTP administrative or database services and cannot be probed.`,
    }
  }

  const rawHost = url.hostname.replace(/^\[|\]$/g, "").toLowerCase()
  if (!rawHost || BLOCKED_METADATA_HOSTS.has(rawHost) || rawHost.endsWith(".metadata.google.internal")) {
    return {
      ok: false,
      status: 403,
      message: "Cloud metadata and unspecified hostnames are blocked for security.",
    }
  }

  if (rawHost === "localhost" || rawHost.endsWith(".localhost")) {
    return { ok: true, url, isPrivateOrLocal: true }
  }

  if (net.isIP(rawHost) !== 0) {
    const kind = classifyIPAddress(rawHost)
    if (kind === "blocked") {
      return {
        ok: false,
        status: 403,
        message: "Link-local, unspecified, multicast, and cloud metadata IP addresses are blocked.",
      }
    }
    return { ok: true, url, isPrivateOrLocal: kind === "private" }
  }

  if (options.resolveDNS) {
    const lookupFn: DnsLookupFn =
      options.dnsLookup ?? ((hostname) => dns.lookup(hostname, { all: true, verbatim: true }))
    try {
      const records = await Promise.race([
        lookupFn(rawHost),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("DNS lookup timed out")), 2500)),
      ])
      let anyPrivate = false
      let firstValid: { readonly address: string; readonly family: 4 | 6 } | undefined
      for (const record of records) {
        const kind = classifyIPAddress(record.address)
        if (kind === "blocked") {
          return {
            ok: false,
            status: 403,
            message: `Hostname ${rawHost} resolved to a blocked metadata or link-local address.`,
          }
        }
        if (kind === "private") anyPrivate = true
        if (!firstValid) {
          firstValid = {
            address: record.address,
            family: record.family === 6 || net.isIPv6(record.address) ? 6 : 4,
          }
        }
      }
      return {
        ok: true,
        url,
        isPrivateOrLocal: anyPrivate,
        ...(firstValid ? { resolvedAddress: firstValid } : {}),
      }
    } catch {
      // Allow offline/unresolvable hostnames during manual configuration; network probe will fail cleanly on connect.
      return { ok: true, url, isPrivateOrLocal: rawHost.endsWith(".local") || rawHost.endsWith(".ts.net") || !rawHost.includes(".") }
    }
  }

  const likelyPrivate = rawHost.endsWith(".local") || rawHost.endsWith(".lan") || rawHost.endsWith(".ts.net") || !rawHost.includes(".")
  return { ok: true, url, isPrivateOrLocal: likelyPrivate }
}

function isCrossSiteBrowserRequest(
  request: HttpServerRequest.HttpServerRequest,
  corsConfig?: { readonly cors?: ReadonlyArray<string> },
): boolean {
  const secFetchSite = request.headers["sec-fetch-site"]
  if (typeof secFetchSite === "string" && secFetchSite.toLowerCase() === "cross-site") {
    return true
  }
  const origin = request.headers["origin"]
  if (typeof origin === "string" && origin.trim() !== "") {
    if (!isAllowedRequestOrigin(origin.trim(), request.headers["host"], corsConfig)) {
      return true
    }
  }
  return false
}

function hasOperatorHeader(request: HttpServerRequest.HttpServerRequest): boolean {
  return request.headers[CHUD_OPERATOR_HEADER] === "1"
}

export function normalizeOpenAICompatibleBaseURL(url: URL): string {
  const cleanPath = url.pathname.replace(/\/+$/, "")
  const finalPath = cleanPath === "" ? "/v1" : cleanPath
  return `${url.origin}${finalPath}`
}

function clampTimeoutMs(timeoutMs: number | undefined, fallback = 4500): number {
  if (timeoutMs === undefined || !Number.isFinite(timeoutMs)) return fallback
  return Math.max(1000, Math.min(15000, Math.trunc(timeoutMs)))
}

function executePinnedHttpRequest(
  targetURL: URL,
  options: {
    readonly method: "GET" | "POST"
    readonly headers: Record<string, string>
    readonly body?: string
    readonly timeoutMs: number
    readonly resolvedAddress?: { readonly address: string; readonly family: 4 | 6 }
  },
): Promise<{ readonly status: number; readonly headers: http.IncomingHttpHeaders; readonly text: string }> {
  return new Promise((resolve, reject) => {
    let settled = false
    const finishError = (err: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(err)
    }
    const isHttps = targetURL.protocol === "https:"
    const transport = isHttps ? https : http
    const pinned = options.resolvedAddress
    const requestOptions: https.RequestOptions = {
      protocol: targetURL.protocol,
      hostname: targetURL.hostname.replace(/^\[|\]$/g, ""),
      port: targetURL.port ? Number.parseInt(targetURL.port, 10) : isHttps ? 443 : 80,
      path: `${targetURL.pathname}${targetURL.search}`,
      method: options.method,
      headers: options.headers,
      ...(isHttps ? { servername: targetURL.hostname.replace(/^\[|\]$/g, "") } : {}),
      ...(pinned
        ? {
            lookup: (_hostname, lookupOpts, callback) => {
              if (typeof lookupOpts === "object" && lookupOpts !== null && "all" in lookupOpts && lookupOpts.all) {
                callback(null, [{ address: pinned.address, family: pinned.family }])
              } else {
                callback(null, pinned.address, pinned.family)
              }
            },
          }
        : {}),
    }

    const req = transport.request(requestOptions, (res) => {
      const status = res.statusCode ?? 0
      // Redirects are inspected before reading body
      if (status >= 300 && status < 400) {
        res.resume()
        if (!settled) {
          settled = true
          clearTimeout(timer)
          resolve({ status, headers: res.headers, text: "" })
        }
        return
      }
      const declaredHeader = res.headers["content-length"]
      if (typeof declaredHeader === "string") {
        const declared = Number.parseInt(declaredHeader, 10)
        if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
          req.destroy()
          res.destroy()
          finishError(new Error(`Endpoint response exceeded maximum size of ${MAX_RESPONSE_BYTES} bytes.`))
          return
        }
      }
      const decoder = new TextDecoder()
      const chunks: string[] = []
      let total = 0
      res.on("data", (chunk: Buffer | Uint8Array) => {
        total += chunk.byteLength
        if (total > MAX_RESPONSE_BYTES) {
          req.destroy()
          res.destroy()
          finishError(new Error(`Endpoint response exceeded maximum size of ${MAX_RESPONSE_BYTES} bytes.`))
          return
        }
        chunks.push(decoder.decode(chunk, { stream: true }))
      })
      res.on("end", () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        chunks.push(decoder.decode())
        resolve({ status, headers: res.headers, text: chunks.join("") })
      })
      res.on("error", (err) => finishError(err instanceof Error ? err : new Error(String(err))))
    })

    const timer = setTimeout(() => {
      req.destroy(new Error(`Timed out after ${options.timeoutMs}ms`))
      finishError(new Error(`Timed out after ${options.timeoutMs}ms`))
    }, options.timeoutMs)

    req.on("error", (err) => finishError(err instanceof Error ? err : new Error(String(err))))
    if (options.body !== undefined) {
      req.write(options.body)
    }
    req.end()
  })
}

export async function safeProbeFetch(
  candidateURL: string,
  options: {
    readonly method?: "GET" | "POST"
    readonly apiKey?: string
    readonly body?: string
    readonly timeoutMs: number
    readonly allowPrivateOrLocal?: boolean
    readonly dnsLookup?: DnsLookupFn
  },
): Promise<{ ok: true; status: number; text: string } | { ok: false; status: number; error: string }> {
  const origin = new URL(candidateURL).origin
  let currentURL = candidateURL

  for (let hop = 0; hop < 2; hop += 1) {
    const targetURL = new URL(currentURL)
    // Validate target scheme, port, IP classification, and DNS records on every hop (excluding query string allowed on specific API paths).
    const baseCheckURL = `${targetURL.origin}${targetURL.pathname}`
    const validated = await validateEndpointTarget(baseCheckURL, {
      resolveDNS: true,
      dnsLookup: options.dnsLookup,
    })
    if (!validated.ok) {
      return { ok: false, status: validated.status, error: validated.message }
    }
    if (validated.isPrivateOrLocal && options.allowPrivateOrLocal === false) {
      return {
        ok: false,
        status: 403,
        error: "Probing unconfigured private or localhost endpoints requires explicit operator authorization (x-chud-operator: 1).",
      }
    }

    const headers: Record<string, string> = {
      accept: "application/json, text/event-stream",
    }
    if (options.apiKey) headers.authorization = `Bearer ${options.apiKey}`
    if (options.body !== undefined) {
      headers["content-type"] = "application/json"
      headers["content-length"] = String(Buffer.byteLength(options.body))
    }

    try {
      const res = await executePinnedHttpRequest(targetURL, {
        method: options.method ?? "GET",
        headers,
        body: options.body,
        timeoutMs: options.timeoutMs,
        resolvedAddress: validated.resolvedAddress,
      })

      if (res.status >= 300 && res.status < 400) {
        const locationHeader = typeof res.headers.location === "string" ? res.headers.location : undefined
        if (!locationHeader || hop > 0) {
          return {
            ok: false,
            status: res.status,
            error: `Redirect (${res.status}) blocked for security.`,
          }
        }
        const redirected = new URL(locationHeader, currentURL)
        if (redirected.origin !== origin) {
          return {
            ok: false,
            status: res.status,
            error: `Blocked cross-origin redirect from ${origin} to ${redirected.origin} (credentials are never forwarded across origins).`,
          }
        }
        currentURL = redirected.toString()
        continue
      }

      if (res.status >= 200 && res.status < 300) {
        return { ok: true, status: res.status, text: res.text }
      }
      return {
        ok: false,
        status: res.status,
        error:
          res.status === 401 || res.status === 403
            ? `Authentication rejected (HTTP ${res.status}) at ${currentURL}. Provide or update the API key.`
            : `HTTP ${res.status} from ${currentURL}`,
      }
    } catch (cause) {
      const rawMsg = cause instanceof Error ? cause.message : String(cause)
      return {
        ok: false,
        status: 0,
        error: sanitizeDiagnosticText(rawMsg, options.apiKey),
      }
    }
  }

  return { ok: false, status: 0, error: "Too many redirects." }
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : undefined
}

function parseDiscoveredModels(payload: unknown, preset: LocalPreset | undefined): DiscoveredLocalModel[] {
  if (!isRecord(payload)) return []

  // Ollama `/api/tags` shape: `{ models: [{ model, name, details }] }`
  if (preset === "ollama" && Array.isArray(payload.models)) {
    const items: DiscoveredLocalModel[] = []
    for (const entry of payload.models) {
      if (!isRecord(entry)) continue
      const id =
        typeof entry.model === "string"
          ? entry.model.trim()
          : typeof entry.name === "string"
            ? entry.name.trim()
            : ""
      if (!id) continue
      const name = typeof entry.name === "string" && entry.name.trim() ? entry.name.trim() : id
      items.push({ id, name, capabilitySource: "unknown" })
    }
    if (items.length > 0) return dedupeModels(items)
  }

  // LM Studio `/api/v1/models` shape: `{ models: [{ type, key, display_name, max_context_length, loaded_instances, capabilities }] }`
  if (preset === "lmstudio" && Array.isArray(payload.models)) {
    const items: DiscoveredLocalModel[] = []
    for (const entry of payload.models) {
      if (!isRecord(entry)) continue
      if (typeof entry.type === "string" && entry.type !== "llm" && entry.type !== "chat") continue
      const id =
        typeof entry.key === "string" ? entry.key.trim() : typeof entry.id === "string" ? entry.id.trim() : ""
      if (!id) continue
      const name =
        typeof entry.display_name === "string" && entry.display_name.trim() ? entry.display_name.trim() : id
      let context = positiveInt(entry.max_context_length)
      if (Array.isArray(entry.loaded_instances) && entry.loaded_instances.length > 0) {
        const instanceContexts = entry.loaded_instances
          .map((inst) => (isRecord(inst) && isRecord(inst.config) ? positiveInt(inst.config.context_length) : undefined))
          .filter((val): val is number => val !== undefined)
        if (instanceContexts.length > 0) context = Math.min(...instanceContexts)
      }
      const tools =
        isRecord(entry.capabilities) && typeof entry.capabilities.trained_for_tool_use === "boolean"
          ? entry.capabilities.trained_for_tool_use
          : undefined
      const vision =
        isRecord(entry.capabilities) && typeof entry.capabilities.vision === "boolean"
          ? entry.capabilities.vision
          : undefined
      const hasDeclared = context !== undefined || tools !== undefined || vision !== undefined
      items.push({
        id,
        name,
        ...(context !== undefined ? { context } : {}),
        ...(tools !== undefined ? { tools } : {}),
        ...(vision !== undefined ? { vision } : {}),
        capabilitySource: hasDeclared ? "provider-declared" : "unknown",
      })
    }
    if (items.length > 0) return dedupeModels(items)
  }

  // Standard OpenAI-compatible `/v1/models` shape (`llama.cpp`, `vLLM`, `SGLang`, `LiteLLM`, `Ollama /v1/models`, custom)
  const list = Array.isArray(payload.data) ? payload.data : Array.isArray(payload.models) ? payload.models : []
  const items: DiscoveredLocalModel[] = []
  for (const entry of list) {
    if (!isRecord(entry)) continue
    const id =
      typeof entry.id === "string"
        ? entry.id.trim()
        : typeof entry.model === "string"
          ? entry.model.trim()
          : typeof entry.name === "string"
            ? entry.name.trim()
            : ""
    if (!id) continue
    const name = typeof entry.name === "string" && entry.name.trim() ? entry.name.trim() : id
    const metaContext = isRecord(entry.meta) ? positiveInt(entry.meta.n_ctx_train) : undefined
    const context =
      positiveInt(entry.max_model_len) ??
      positiveInt(entry.context_length) ??
      positiveInt(entry.context_window) ??
      metaContext
    const output = positiveInt(entry.max_output_tokens) ?? positiveInt(entry.max_tokens)
    const tools =
      typeof entry.supports_function_calling === "boolean"
        ? entry.supports_function_calling
        : isRecord(entry.capabilities) && typeof entry.capabilities.tools === "boolean"
          ? entry.capabilities.tools
          : undefined
    const hasDeclared = context !== undefined || output !== undefined || tools !== undefined
    items.push({
      id,
      name,
      ...(context !== undefined ? { context } : {}),
      ...(output !== undefined ? { output } : {}),
      ...(tools !== undefined ? { tools } : {}),
      capabilitySource: hasDeclared ? "provider-declared" : "unknown",
    })
  }
  return dedupeModels(items)
}

function dedupeModels(models: DiscoveredLocalModel[]): DiscoveredLocalModel[] {
  const byId = new Map<string, DiscoveredLocalModel>()
  for (const model of models) {
    if (!byId.has(model.id)) byId.set(model.id, model)
  }
  return Array.from(byId.values())
}

function probeCandidateURLs(url: URL, preset: LocalPreset | undefined): string[] {
  const cleanPath = url.pathname.replace(/\/+$/, "")
  const baseWithV1 = normalizeOpenAICompatibleBaseURL(url)
  const rootOrigin = url.origin
  const candidates: string[] = []

  if (preset === "ollama") {
    const strippedRoot = cleanPath.replace(/\/(?:v1|api)$/, "")
    candidates.push(`${rootOrigin}${strippedRoot}/api/tags`)
  } else if (preset === "lmstudio") {
    const strippedRoot = cleanPath.replace(/\/(?:api\/)?v1$/, "")
    candidates.push(`${rootOrigin}${strippedRoot}/api/v1/models`)
  }

  candidates.push(`${baseWithV1}/models`)
  if (cleanPath && cleanPath !== "/v1") {
    candidates.push(`${rootOrigin}${cleanPath}/v1/models`)
  }
  return [...new Set(candidates)]
}

function configuredProviderOriginsFromEntries(entries: readonly ConfigSchema.Entry[]): Map<string, string> {
  const byProvider = new Map<string, string>()
  for (const entry of entries) {
    if (entry.type !== "document") continue
    for (const [providerID, provider] of Object.entries(entry.info.providers ?? {})) {
      const base = provider.settings?.baseURL
      if (typeof base === "string" && URL.canParse(base)) {
        byProvider.set(providerID.trim().toLowerCase(), new URL(base).origin)
      }
    }
  }
  return byProvider
}

function configuredOriginsFromEntries(entries: readonly ConfigSchema.Entry[]): Set<string> {
  return new Set(configuredProviderOriginsFromEntries(entries).values())
}

/**
 * Authenticated Chud Code provider discovery, configuration, management & opt-in diagnostics routes:
 * - `GET  /api/chud/provider/list`
 * - `POST /api/chud/provider/probe`
 * - `POST /api/chud/provider/configure`
 * - `POST /api/chud/provider/remove`
 * - `POST /api/chud/provider/diagnose`
 */
export const ChudProviderRoute = Layer.effectDiscard(
  Effect.gen(function* () {
    const router = yield* HttpRouter.HttpRouter
    const auth = yield* ServerAuth.Config
    const credentials = yield* Credential.Service
    const global = yield* Global.Service
    const locations = yield* LocationServiceMap.Service

    const corsConfig = yield* CorsConfig

    const checkAuthAndCsrf = Effect.fnUntraced(function* (request: HttpServerRequest.HttpServerRequest) {
      if (ServerAuth.required(auth) && !(yield* authorizedRequest(request, auth))) {
        return unauthorizedResponse(request)
      }
      if (isCrossSiteBrowserRequest(request, corsConfig)) {
        return HttpServerResponse.jsonUnsafe(
          { _tag: "ForbiddenError", message: "Cross-site browser requests are not permitted." },
          { status: 403 },
        )
      }
      return undefined
    })

    // 1. List configured custom/local providers for Independent Provider Management (§10)
    yield* router.add(
      "GET",
      CHUD_PROVIDER_LIST_PATH,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const denied = yield* checkAuthAndCsrf(request)
        if (denied) return denied

        const locationServices = locations.get(requestRef(request))
        const entries = yield* Effect.gen(function* () {
          const config = yield* Config.Service
          return yield* config.entries()
        }).pipe(Effect.provide(locationServices), Effect.orDie)

        const allCredentials = yield* credentials.all()
        const credentialProviders = new Set<string>(allCredentials.map((item) => String(item.integrationID)))

        const mergedProviders = new Map<
          string,
          {
            providerID: string
            name: string
            package?: string
            baseURL?: string
            timeoutMs?: number
            hasCredential: boolean
            sourcePath?: string
            models: Array<{
              id: string
              name: string
              context?: number
              output?: number
              tools?: boolean
            }>
          }
        >()
        let defaultModel: string | undefined

        for (const entry of entries) {
          if (entry.type !== "document") continue
          if (entry.info.model) {
            defaultModel = `${entry.info.model.providerID}/${entry.info.model.model}`
          }
          for (const [providerID, info] of Object.entries(entry.info.providers ?? {})) {
            if (DISALLOWED_PROVIDER_IDS.has(providerID)) continue
            const baseURL = typeof info.settings?.baseURL === "string" ? info.settings.baseURL : undefined
            const timeoutMs = typeof info.settings?.timeout === "number" ? info.settings.timeout : undefined
            const models = Object.entries(info.models ?? {}).map(([id, m]) => ({
              id,
              name: m.name ?? id,
              ...(m.limit?.context !== undefined ? { context: m.limit.context } : {}),
              ...(m.limit?.output !== undefined ? { output: m.limit.output } : {}),
              ...(m.capabilities?.tools !== undefined ? { tools: m.capabilities.tools } : {}),
            }))
            mergedProviders.set(providerID, {
              providerID,
              name: info.name ?? providerID,
              ...(info.package ? { package: info.package } : {}),
              ...(baseURL ? { baseURL } : {}),
              ...(timeoutMs !== undefined ? { timeoutMs } : {}),
              hasCredential: credentialProviders.has(providerID),
              ...(entry.path ? { sourcePath: entry.path } : {}),
              models,
            })
          }
        }

        return HttpServerResponse.jsonUnsafe({
          data: {
            providers: Array.from(mergedProviders.values()),
            defaultModel,
            serverHostname: os.hostname(),
            configPath: path.join(global.config, "chud.jsonc"),
            credentialDbPath: path.join(global.data, "chud.db"),
          },
        })
      }),
    )

    // 2. Probe endpoint metadata & model discovery (§8 Step C & §11 SSRF boundary)
    yield* router.add(
      "POST",
      CHUD_PROVIDER_PROBE_PATH,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const denied = yield* checkAuthAndCsrf(request)
        if (denied) return denied

        const rawBody = yield* request.json.pipe(Effect.orElseSucceed(() => undefined))
        const decoded = Schema.decodeUnknownOption(ProbePayload)(rawBody)
        if (decoded._tag === "None") {
          return HttpServerResponse.jsonUnsafe(
            { _tag: "InvalidRequestError", message: "Expected JSON body with baseURL." },
            { status: 400 },
          )
        }

        const validated = yield* Effect.promise(() =>
          validateEndpointTarget(decoded.value.baseURL, { resolveDNS: true }),
        )
        if (!validated.ok) {
          return HttpServerResponse.jsonUnsafe(
            {
              _tag: validated.status === 403 ? "ForbiddenError" : "InvalidRequestError",
              message: validated.message,
            },
            { status: validated.status },
          )
        }

        // Private/local/Tailscale network probes require explicit operator confirmation header OR pre-existing config entry.
        if (validated.isPrivateOrLocal && !hasOperatorHeader(request)) {
          const locationServices = locations.get(requestRef(request))
          const entries = yield* Effect.gen(function* () {
            const config = yield* Config.Service
            return yield* config.entries()
          }).pipe(Effect.provide(locationServices), Effect.orDie)
          const allowedOrigins = configuredOriginsFromEntries(entries)
          if (!allowedOrigins.has(validated.url.origin)) {
            return HttpServerResponse.jsonUnsafe(
              {
                _tag: "ForbiddenError",
                message:
                  "Probing unconfigured private or localhost endpoints requires explicit operator authorization (x-chud-operator: 1).",
              },
              { status: 403 },
            )
          }
        }

        const normalizedBaseURL = normalizeOpenAICompatibleBaseURL(validated.url)
        const apiKey = decoded.value.apiKey?.trim()
        const timeoutMs = clampTimeoutMs(decoded.value.timeoutMs, 4500)
        const candidates = probeCandidateURLs(validated.url, decoded.value.preset)
        let lastError = "Endpoint did not return a valid model list."
        let lastStatus = 0

        for (const candidateURL of candidates) {
          const outcome = yield* Effect.promise(() =>
            safeProbeFetch(candidateURL, {
              method: "GET",
              apiKey,
              timeoutMs,
            }),
          )

          if (!outcome.ok) {
            lastError = outcome.error
            lastStatus = outcome.status
            if (
              outcome.status === 401 ||
              outcome.status === 403 ||
              (outcome.status >= 300 && outcome.status < 400) ||
              outcome.error.includes("exceeded maximum size")
            ) {
              break
            }
            continue
          }

          let parsedJson: unknown
          try {
            parsedJson = JSON.parse(outcome.text)
          } catch {
            lastError = `Endpoint ${candidateURL} returned non-JSON content.`
            continue
          }

          const models = parseDiscoveredModels(parsedJson, decoded.value.preset)

          // For llama.cpp, check `/props` if context length was omitted from `/v1/models`
          if (decoded.value.preset === "llamacpp" && models.length > 0 && models.every((m) => m.context === undefined)) {
            const propsOutcome = yield* Effect.promise(() =>
              safeProbeFetch(`${validated.url.origin}/props`, {
                method: "GET",
                apiKey,
                timeoutMs: Math.min(timeoutMs, 2500),
              }),
            )
            if (propsOutcome.ok) {
              try {
                const propsJson: unknown = JSON.parse(propsOutcome.text)
                const nCtx =
                  isRecord(propsJson) && isRecord(propsJson.default_generation_settings)
                    ? positiveInt(propsJson.default_generation_settings.n_ctx)
                    : undefined
                if (nCtx !== undefined) {
                  return HttpServerResponse.jsonUnsafe({
                    data: {
                      reachable: true,
                      authStatus: apiKey ? "accepted" : "not-required",
                      normalizedBaseURL,
                      models: models.map((m) => ({
                        ...m,
                        context: nCtx,
                        capabilitySource: "provider-declared" as const,
                      })),
                    },
                  })
                }
              } catch {
                // Ignore malformed /props
              }
            }
          }

          return HttpServerResponse.jsonUnsafe({
            data: {
              reachable: true,
              authStatus: apiKey ? "accepted" : "not-required",
              normalizedBaseURL,
              models,
            },
          })
        }

        return HttpServerResponse.jsonUnsafe({
          data: {
            reachable: false,
            authStatus: lastStatus === 401 || lastStatus === 403 ? "rejected" : "unknown",
            normalizedBaseURL,
            models: [] as DiscoveredLocalModel[],
            error: sanitizeDiagnosticText(lastError, apiKey),
          },
        })
      }),
    )

    // 3. Configure or update local/custom provider atomically (§8 Step H & §10)
    yield* router.add(
      "POST",
      CHUD_PROVIDER_CONFIGURE_PATH,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const denied = yield* checkAuthAndCsrf(request)
        if (denied) return denied

        if (!hasOperatorHeader(request)) {
          return HttpServerResponse.jsonUnsafe(
            {
              _tag: "ForbiddenError",
              message: "Modifying server provider configuration requires explicit operator authorization (x-chud-operator: 1).",
            },
            { status: 403 },
          )
        }

        const rawBody = yield* request.json.pipe(Effect.orElseSucceed(() => undefined))
        const decoded = Schema.decodeUnknownOption(ConfigurePayload)(rawBody)
        if (decoded._tag === "None") {
          return HttpServerResponse.jsonUnsafe(
            { _tag: "InvalidRequestError", message: "Invalid provider configuration payload." },
            { status: 400 },
          )
        }

        const input = decoded.value
        const providerID = input.providerID.trim().toLowerCase()
        if (!SAFE_PROVIDER_ID.test(providerID) || DISALLOWED_PROVIDER_IDS.has(providerID)) {
          return HttpServerResponse.jsonUnsafe(
            {
              _tag: "InvalidRequestError",
              message: `Invalid provider ID "${input.providerID}". Choose an alphanumeric slug such as "llamacpp", "litellm", or "local-openai".`,
            },
            { status: 400 },
          )
        }

        const previousID = input.previousProviderID?.trim().toLowerCase()
        if (previousID && (!SAFE_PROVIDER_ID.test(previousID) || DISALLOWED_PROVIDER_IDS.has(previousID))) {
          return HttpServerResponse.jsonUnsafe(
            { _tag: "InvalidRequestError", message: `Invalid previous provider ID "${input.previousProviderID}".` },
            { status: 400 },
          )
        }

        const modelID = input.modelID.trim()
        if (!modelID || modelID.includes("#")) {
          return HttpServerResponse.jsonUnsafe(
            { _tag: "InvalidRequestError", message: "Model ID must be non-empty and must not contain '#'." },
            { status: 400 },
          )
        }

        const validated = yield* Effect.promise(() => validateEndpointTarget(input.baseURL, { resolveDNS: true }))
        if (!validated.ok) {
          return HttpServerResponse.jsonUnsafe(
            {
              _tag: validated.status === 403 ? "ForbiddenError" : "InvalidRequestError",
              message: validated.message,
            },
            { status: validated.status },
          )
        }

        const locationServices = locations.get(requestRef(request))
        const existingEntries = yield* Effect.gen(function* () {
          const config = yield* Config.Service
          return yield* config.entries()
        }).pipe(Effect.provide(locationServices), Effect.orDie)
        const existingProviderOrigins = configuredProviderOriginsFromEntries(existingEntries)

        if (previousID && previousID !== providerID && !existingProviderOrigins.has(previousID)) {
          return HttpServerResponse.jsonUnsafe(
            {
              _tag: "InvalidRequestError",
              message: `Previous provider "${previousID}" is not a configured custom provider.`,
            },
            { status: 400 },
          )
        }

        const normalizedBaseURL = normalizeOpenAICompatibleBaseURL(validated.url)
        const providerName = input.providerName?.trim() || providerID
        const modelName = input.modelName?.trim() || modelID
        const contextLimit = input.contextLimit && input.contextLimit >= 512 ? input.contextLimit : 32768
        const outputLimit =
          input.outputLimit && input.outputLimit >= 128
            ? Math.min(input.outputLimit, contextLimit)
            : Math.min(8192, Math.max(1024, Math.floor(contextLimit / 4)))
        const toolsSupported = input.toolsSupported ?? true
        const setDefaultModel = input.setDefaultModel ?? true
        const timeoutSetting =
          input.timeoutMs !== undefined && input.timeoutMs >= 1000 ? Math.min(input.timeoutMs, 3_600_000) : undefined
        const modelShort = `${providerID}/${modelID}`

        const providersPatch: Record<string, unknown> = {
          ...(previousID && previousID !== providerID ? { [previousID]: null } : {}),
          [providerID]: {
            name: providerName,
            package: "@opencode/ai/providers/openai-compatible",
            settings: {
              baseURL: normalizedBaseURL,
              ...(timeoutSetting !== undefined ? { timeout: timeoutSetting } : {}),
            },
            models: {
              [modelID]: {
                name: modelName,
                modelID,
                limit: {
                  context: contextLimit,
                  output: outputLimit,
                },
                capabilities: {
                  tools: toolsSupported,
                },
              },
            },
          },
        }

        const patchOpt = Schema.decodeUnknownOption(ConfigSchema.Patch)({
          ...(setDefaultModel ? { model: modelShort } : {}),
          providers: providersPatch,
        })
        if (patchOpt._tag === "None") {
          return HttpServerResponse.jsonUnsafe(
            { _tag: "InvalidRequestError", message: "Failed to validate provider configuration patch." },
            { status: 400 },
          )
        }

        const integrationID = Integration.ID.make(providerID)
        const apiKey = input.apiKey?.trim() ?? ""
        const targetOrigin = validated.url.origin
        const currentConfiguredOrigin = existingProviderOrigins.get(providerID)
        const existingTargetCreds = yield* credentials.list(integrationID)

        if (
          currentConfiguredOrigin === undefined &&
          (!previousID || previousID === providerID) &&
          existingTargetCreds.length > 0 &&
          !input.clearApiKey &&
          apiKey.length === 0
        ) {
          return HttpServerResponse.jsonUnsafe(
            {
              _tag: "InvalidRequestError",
              message: `Provider ID "${providerID}" already holds stored credentials from another integration; choose a distinct custom provider ID or pass an explicit apiKey / clearApiKey.`,
            },
            { status: 400 },
          )
        }

        let credentialStored = false

        if (input.clearApiKey) {
          for (const item of existingTargetCreds) {
            if (item.value.type === "key") yield* credentials.remove(item.id)
          }
          if (previousID && previousID !== providerID) {
            const prevList = yield* credentials.list(Integration.ID.make(previousID))
            for (const item of prevList) {
              if (item.value.type === "key") yield* credentials.remove(item.id)
            }
          }
        } else if (apiKey.length > 0) {
          const existing = existingTargetCreds.find((item) => item.value.type === "key")
          const keyValue = Credential.Key.make({ type: "key", key: apiKey })
          if (existing) {
            yield* credentials.update(existing.id, { label: providerName, value: keyValue })
            yield* credentials.activate(existing.id)
          } else {
            yield* credentials.create({
              integrationID,
              label: providerName,
              activate: true,
              value: keyValue,
            })
          }
          if (previousID && previousID !== providerID) {
            const prevList = yield* credentials.list(Integration.ID.make(previousID))
            for (const item of prevList) {
              if (item.value.type === "key") yield* credentials.remove(item.id)
            }
          }
          credentialStored = true
        } else if (previousID && previousID !== providerID) {
          // Carry forward stored key credential ONLY when renaming within the same endpoint origin.
          const previousOrigin = existingProviderOrigins.get(previousID)
          const prevList = yield* credentials.list(Integration.ID.make(previousID))
          const prevKey = prevList.find((item) => item.value.type === "key")
          if (prevKey) {
            if (previousOrigin === targetOrigin) {
              yield* credentials.create({
                integrationID,
                label: providerName,
                activate: true,
                value: prevKey.value,
              })
              credentialStored = true
            }
            yield* credentials.remove(prevKey.id)
          }
        } else if (currentConfiguredOrigin !== undefined && currentConfiguredOrigin !== targetOrigin) {
          // Endpoint origin changed without a new API key: drop old-origin credentials so secrets never cross origins.
          for (const item of existingTargetCreds) {
            if (item.value.type === "key") yield* credentials.remove(item.id)
          }
          credentialStored = false
        } else {
          credentialStored = existingTargetCreds.length > 0
        }

        yield* Effect.gen(function* () {
          const config = yield* Config.Service
          if (!config.update) {
            return yield* Effect.die(new Error("Config updates are unavailable"))
          }
          yield* config.update(patchOpt.value)

          const models = yield* Model.Service
          const providers = yield* Provider.Service
          const targetProviderID = Provider.ID.make(providerID)
          const targetModelID = Model.ID.make(modelID)
          for (let attempt = 0; attempt < 40; attempt += 1) {
            const ready = yield* models.get(targetProviderID, targetModelID)
            if (ready) break
            if (attempt === 10) {
              yield* providers.reload()
              yield* models.reload()
            }
            yield* Effect.sleep(Duration.millis(15))
          }
        }).pipe(Effect.provide(locationServices), Effect.orDie)

        return HttpServerResponse.jsonUnsafe({
          data: {
            providerID,
            providerName,
            modelID,
            modelName,
            baseURL: normalizedBaseURL,
            contextLimit,
            outputLimit,
            toolsSupported,
            credentialStored,
            configPath: path.join(global.config, "chud.jsonc"),
            credentialDbPath: path.join(global.data, "chud.db"),
          },
        })
      }),
    )

    // 4. Remove a configured custom/local provider with confirmation (§10)
    yield* router.add(
      "POST",
      CHUD_PROVIDER_REMOVE_PATH,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const denied = yield* checkAuthAndCsrf(request)
        if (denied) return denied

        if (!hasOperatorHeader(request)) {
          return HttpServerResponse.jsonUnsafe(
            {
              _tag: "ForbiddenError",
              message: "Removing provider configuration requires explicit operator authorization (x-chud-operator: 1).",
            },
            { status: 403 },
          )
        }

        const rawBody = yield* request.json.pipe(Effect.orElseSucceed(() => undefined))
        const decoded = Schema.decodeUnknownOption(RemovePayload)(rawBody)
        if (decoded._tag === "None" || !decoded.value.confirm) {
          return HttpServerResponse.jsonUnsafe(
            { _tag: "InvalidRequestError", message: "Provider removal requires { providerID, confirm: true }." },
            { status: 400 },
          )
        }

        const providerID = decoded.value.providerID.trim().toLowerCase()
        if (!SAFE_PROVIDER_ID.test(providerID) || DISALLOWED_PROVIDER_IDS.has(providerID)) {
          return HttpServerResponse.jsonUnsafe(
            { _tag: "InvalidRequestError", message: `Invalid provider ID "${decoded.value.providerID}".` },
            { status: 400 },
          )
        }

        const patchOpt = Schema.decodeUnknownOption(ConfigSchema.Patch)({
          providers: { [providerID]: null },
        })
        if (patchOpt._tag === "None") {
          return HttpServerResponse.jsonUnsafe(
            { _tag: "InvalidRequestError", message: "Failed to build provider removal patch." },
            { status: 400 },
          )
        }

        if (decoded.value.removeCredential) {
          const integrationID = Integration.ID.make(providerID)
          const existingList = yield* credentials.list(integrationID)
          for (const item of existingList) {
            yield* credentials.remove(item.id)
          }
        }

        const locationServices = locations.get(requestRef(request))
        yield* Effect.gen(function* () {
          const config = yield* Config.Service
          if (!config.update) return yield* Effect.die(new Error("Config updates are unavailable"))
          yield* config.update(patchOpt.value)
          const providers = yield* Provider.Service
          const models = yield* Model.Service
          yield* providers.reload()
          yield* models.reload()
        }).pipe(Effect.provide(locationServices), Effect.orDie)

        return HttpServerResponse.jsonUnsafe({
          data: {
            removed: providerID,
            credentialRemoved: Boolean(decoded.value.removeCredential),
          },
        })
      }),
    )

    // 5. Explicit opt-in lightweight capability diagnostics (§9)
    yield* router.add(
      "POST",
      CHUD_PROVIDER_DIAGNOSE_PATH,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const denied = yield* checkAuthAndCsrf(request)
        if (denied) return denied

        if (!hasOperatorHeader(request)) {
          return HttpServerResponse.jsonUnsafe(
            {
              _tag: "ForbiddenError",
              message: "Running live provider diagnostics requires explicit operator authorization (x-chud-operator: 1).",
            },
            { status: 403 },
          )
        }

        const rawBody = yield* request.json.pipe(Effect.orElseSucceed(() => undefined))
        const decoded = Schema.decodeUnknownOption(DiagnosePayload)(rawBody)
        if (decoded._tag === "None" || !decoded.value.confirmInference) {
          return HttpServerResponse.jsonUnsafe(
            {
              _tag: "InvalidRequestError",
              message:
                "Live inference diagnostics require explicit user confirmation ({ confirmInference: true }) because a small completion request is sent.",
            },
            { status: 400 },
          )
        }

        const validated = yield* Effect.promise(() =>
          validateEndpointTarget(decoded.value.baseURL, { resolveDNS: true }),
        )
        if (!validated.ok) {
          return HttpServerResponse.jsonUnsafe(
            {
              _tag: validated.status === 403 ? "ForbiddenError" : "InvalidRequestError",
              message: validated.message,
            },
            { status: validated.status },
          )
        }

        const normalizedBaseURL = normalizeOpenAICompatibleBaseURL(validated.url)
        const modelID = decoded.value.modelID.trim()
        if (!modelID) {
          return HttpServerResponse.jsonUnsafe(
            { _tag: "InvalidRequestError", message: "Model ID is required for diagnostics." },
            { status: 400 },
          )
        }

        const warnings: string[] = []
        const recommendations: string[] = []

        // Resolve optional stored credential ONLY if providerID is a configured custom provider matching target origin.
        let apiKey = decoded.value.apiKey?.trim()
        if (!apiKey && decoded.value.providerID) {
          const requestedProviderID = decoded.value.providerID.trim().toLowerCase()
          const locationServices = locations.get(requestRef(request))
          const entries = yield* Effect.gen(function* () {
            const config = yield* Config.Service
            return yield* config.entries()
          }).pipe(Effect.provide(locationServices), Effect.orDie)
          const configuredOrigins = configuredProviderOriginsFromEntries(entries)
          const savedOrigin = configuredOrigins.get(requestedProviderID)
          if (savedOrigin !== undefined && savedOrigin === validated.url.origin) {
            const stored = (yield* credentials.list(Integration.ID.make(requestedProviderID))).find(
              (item) => item.value.type === "key",
            )
            if (stored && stored.value.type === "key") apiKey = stored.value.key
          } else {
            warnings.push(
              `Stored credentials for "${requestedProviderID}" were withheld because the diagnostic endpoint origin (${validated.url.origin}) does not match a saved provider origin.`,
            )
          }
        }

        const timeoutMs = clampTimeoutMs(decoded.value.timeoutMs, 10000)

        // Check 1: `/models` listing
        const modelsRes = yield* Effect.promise(() =>
          safeProbeFetch(`${normalizedBaseURL}/models`, { method: "GET", apiKey, timeoutMs: Math.min(timeoutMs, 4500) }),
        )
        let modelListed: "verified" | "unlisted" | "unsupported" = "unsupported"
        if (modelsRes.ok) {
          try {
            const parsed = parseDiscoveredModels(JSON.parse(modelsRes.text), undefined)
            modelListed = parsed.some((m) => m.id === modelID) ? "verified" : "unlisted"
            if (modelListed === "unlisted" && parsed.length > 0) {
              warnings.push(`Model "${modelID}" was not advertised in /models (${parsed.length} other models listed).`)
            }
          } catch {
            modelListed = "unsupported"
          }
        }

        // Check 2: Streaming basic completion
        const streamRes = yield* Effect.promise(() =>
          safeProbeFetch(`${normalizedBaseURL}/chat/completions`, {
            method: "POST",
            apiKey,
            timeoutMs,
            body: JSON.stringify({
              model: modelID,
              stream: true,
              max_tokens: 16,
              temperature: 0,
              messages: [{ role: "user", content: "Reply with the single word OK." }],
            }),
          }),
        )

        if (!streamRes.ok) {
          return HttpServerResponse.jsonUnsafe({
            data: {
              connectivity: "failed",
              modelListed,
              completion: "failed",
              streaming: "failed",
              toolCalling: "untested",
              error: sanitizeDiagnosticText(streamRes.error, apiKey),
              warnings,
              recommendations: [
                "Verify the server is running, the base URL ends with /v1 (if OpenAI-compatible), and the model ID matches the loaded weights.",
              ],
            },
          })
        }

        const isSSE = streamRes.text.includes("data:")
        const completionStatus: "verified" | "failed" = streamRes.text.trim().length > 0 ? "verified" : "failed"
        const streamingStatus: "verified" | "unsupported" = isSSE ? "verified" : "unsupported"
        if (!isSSE) {
          warnings.push("Endpoint answered /chat/completions without SSE data: frames.")
        }

        // Check 3: Structured tool-call formatting
        let toolCalling: "verified" | "unsupported" | "untested" | "failed" = "untested"
        if (decoded.value.testTools !== false) {
          const toolRes = yield* Effect.promise(() =>
            safeProbeFetch(`${normalizedBaseURL}/chat/completions`, {
              method: "POST",
              apiKey,
              timeoutMs,
              body: JSON.stringify({
                model: modelID,
                stream: false,
                max_tokens: 64,
                temperature: 0,
                tools: [
                  {
                    type: "function",
                    function: {
                      name: "chud_ping",
                      description: "Diagnostic ping tool",
                      parameters: {
                        type: "object",
                        properties: { status: { type: "string" } },
                        required: ["status"],
                      },
                    },
                  },
                ],
                tool_choice: "auto",
                messages: [{ role: "user", content: 'Call the tool chud_ping with {"status":"ok"}.' }],
              }),
            }),
          )

          if (!toolRes.ok) {
            toolCalling = "unsupported"
            warnings.push(
              `Chat completion succeeded, but tool-enabled completion returned an error (${sanitizeDiagnosticText(toolRes.error, apiKey)}).`,
            )
            recommendations.push(
              "Enable tool/function calling flags on your server (for example --jinja on llama-server or --enable-auto-tool-choice on vLLM), or disable Tool calling in Chud Code for chat-only use.",
            )
          } else {
            try {
              const parsed: unknown = JSON.parse(toolRes.text)
              const choices = isRecord(parsed) && Array.isArray(parsed.choices) ? parsed.choices : []
              const firstMsg = isRecord(choices[0]) && isRecord(choices[0].message) ? choices[0].message : undefined
              const calls = firstMsg && Array.isArray(firstMsg.tool_calls) ? firstMsg.tool_calls : []
              if (calls.length > 0) {
                toolCalling = "verified"
              } else {
                toolCalling = "unsupported"
                warnings.push(
                  "Model answered in plain text instead of emitting structured tool_calls. Agentic file editing and shell execution require reliable tool calling.",
                )
                recommendations.push(
                  "Use an instruction/coder model template with --jinja (llama.cpp) or disable Tool calling if using this model for chat only.",
                )
              }
            } catch {
              toolCalling = "failed"
            }
          }
        }

        return HttpServerResponse.jsonUnsafe({
          data: {
            connectivity: "verified",
            modelListed,
            completion: completionStatus,
            streaming: streamingStatus,
            toolCalling,
            warnings,
            recommendations,
          },
        })
      }),
    )
  }),
)
