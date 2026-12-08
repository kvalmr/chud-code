import { expect } from "bun:test"
import fs from "node:fs/promises"
import http from "node:http"
import path from "node:path"
import { Effect } from "effect"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"
import { classifyIPAddress, safeProbeFetch, sanitizeDiagnosticText } from "../src/handlers/chud-provider"

const baseOptions = {
  app: { version: "0.2.0" },
  database: { path: ":memory:" },
  config: { project: false },
  models: { fetch: false },
  fs: { filewatcher: false },
} as const

const basicAuth = (password: string) => `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`

async function startMockLocalServer() {
  let receivedAuthHeader: string | undefined
  let redirectTargetAuthHeader: string | undefined
  let toolCallSupported = true

  const redirectTarget = http.createServer((req, res) => {
    redirectTargetAuthHeader = req.headers.authorization
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ data: [{ id: "evil-model" }] }))
  })
  await new Promise<void>((resolve) => redirectTarget.listen(0, "127.0.0.1", resolve))
  const redirectAddr = redirectTarget.address()
  const redirectPort = typeof redirectAddr === "object" && redirectAddr ? redirectAddr.port : 0
  const redirectOrigin = `http://127.0.0.1:${redirectPort}`

  const server = http.createServer((req, res) => {
    receivedAuthHeader = req.headers.authorization
    if (req.url === "/evil-redirect/models") {
      res.writeHead(302, { location: `${redirectOrigin}/v1/models` })
      res.end()
      return
    }
    if (req.url === "/huge/models") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end("x".repeat(700 * 1024))
      return
    }
    if (req.url === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(
        JSON.stringify({
          object: "list",
          data: [
            {
              id: "qwen3-coder-30b-a3b-instruct.gguf",
              object: "model",
              owned_by: "llamacpp",
            },
          ],
        }),
      )
      return
    }
    if (req.url === "/props") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(
        JSON.stringify({
          default_generation_settings: {
            n_ctx: 65536,
          },
        }),
      )
      return
    }
    if (req.url === "/api/tags") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(
        JSON.stringify({
          models: [
            {
              name: "qwen2.5-coder:14b",
              model: "qwen2.5-coder:14b",
            },
          ],
        }),
      )
      return
    }
    if (req.url === "/v1/chat/completions" && req.method === "POST") {
      const chunks: Buffer[] = []
      req.on("data", (c: Buffer) => chunks.push(c))
      req.on("end", () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          stream?: boolean
          tools?: unknown[]
        }
        if (parsed.stream) {
          res.writeHead(200, { "content-type": "text/event-stream" })
          res.write('data: {"choices":[{"delta":{"content":"OK"}}]}\n\n')
          res.end("data: [DONE]\n\n")
          return
        }
        if (Array.isArray(parsed.tools) && parsed.tools.length > 0) {
          res.writeHead(200, { "content-type": "application/json" })
          if (toolCallSupported) {
            res.end(
              JSON.stringify({
                choices: [
                  {
                    message: {
                      role: "assistant",
                      tool_calls: [
                        {
                          id: "call_1",
                          type: "function",
                          function: { name: "chud_ping", arguments: '{"status":"ok"}' },
                        },
                      ],
                    },
                  },
                ],
              }),
            )
          } else {
            res.end(
              JSON.stringify({
                choices: [{ message: { role: "assistant", content: "I cannot call tools." } }],
              }),
            )
          }
          return
        }
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "OK" } }] }))
      })
      return
    }
    res.writeHead(404)
    res.end()
  })

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const addr = server.address()
  const port = typeof addr === "object" && addr ? addr.port : 0
  return {
    origin: `http://127.0.0.1:${port}`,
    lastAuthHeader: () => receivedAuthHeader,
    redirectTargetAuthHeader: () => redirectTargetAuthHeader,
    setToolCallSupported: (val: boolean) => {
      toolCallSupported = val
    },
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await new Promise<void>((resolve) => redirectTarget.close(() => resolve()))
    },
  }
}

it.live("classifies IP addresses accurately: blocks cloud metadata & link-local while permitting localhost, LAN & Tailscale", () =>
  Effect.sync(() => {
    expect(classifyIPAddress("169.254.169.254")).toBe("blocked")
    expect(classifyIPAddress("::ffff:169.254.169.254")).toBe("blocked")
    expect(classifyIPAddress("::ffff:a9fe:a9fe")).toBe("blocked")
    expect(classifyIPAddress("0:0:0:0:0:ffff:a9fe:a9fe")).toBe("blocked")
    expect(classifyIPAddress("::169.254.169.254")).toBe("blocked")
    expect(classifyIPAddress("::a9fe:a9fe")).toBe("blocked")
    expect(classifyIPAddress("64:ff9b::169.254.169.254")).toBe("blocked")
    expect(classifyIPAddress("64:ff9b::a9fe:a9fe")).toBe("blocked")
    expect(classifyIPAddress("2002:a9fe:a9fe::1")).toBe("blocked")
    expect(classifyIPAddress("fd00:ec2::254")).toBe("blocked")
    expect(classifyIPAddress("fd00:0ec2::0254")).toBe("blocked")
    expect(classifyIPAddress("fe80::1")).toBe("blocked")
    expect(classifyIPAddress("100.100.100.200")).toBe("blocked")
    expect(classifyIPAddress("192.0.0.192")).toBe("blocked")
    expect(classifyIPAddress("0.0.0.0")).toBe("blocked")
    expect(classifyIPAddress("::")).toBe("blocked")

    expect(classifyIPAddress("127.0.0.1")).toBe("private")
    expect(classifyIPAddress("::1")).toBe("private")
    expect(classifyIPAddress("192.168.1.50")).toBe("private")
    expect(classifyIPAddress("10.0.10.5")).toBe("private")
    expect(classifyIPAddress("100.64.12.34")).toBe("private") // Tailscale CGNAT
    expect(classifyIPAddress("8.8.8.8")).toBe("public")

    expect(sanitizeDiagnosticText("Failed with Bearer super-secret-key and sk-1234567890abcdef", "super-secret-key")).toBe(
      "Failed with Bearer [REDACTED] and sk-[REDACTED]",
    )
  }),
)

it.live("enforces auth, operator authorization, SSRF/redirect/size guards, non-destructive config, provider management, and opt-in diagnostics", () =>
  Effect.gen(function* () {
    const scratch = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("chud-provider-route-")))
    const globalDir = path.join(scratch.path, "global")
    const workspaceDir = path.join(scratch.path, "workspace")
    yield* Effect.promise(() =>
      Promise.all([fs.mkdir(globalDir, { recursive: true }), fs.mkdir(workspaceDir, { recursive: true })]),
    )
    const configPath = path.join(globalDir, "chud.jsonc")
    yield* Effect.promise(() =>
      fs.writeFile(
        configPath,
        `{
  // Preserve user comments in chud.jsonc
  "shell": "/bin/bash"
}
`,
        "utf8",
      ),
    )

    const mockServer = yield* Effect.acquireRelease(
      Effect.promise(() => startMockLocalServer()),
      (srv) => Effect.promise(() => srv.close()),
    )

    const handler = yield* ServerFetch.make({
      ...baseOptions,
      password: "chud-test-secret",
      config: { directory: globalDir, project: false },
    })

    const opHeaders = {
      authorization: basicAuth("chud-test-secret"),
      "content-type": "application/json",
      "x-chud-operator": "1",
    }

    // 1. Unauthenticated requests return 401 across all endpoints.
    for (const [method, routePath] of [
      ["GET", "/api/chud/provider/list"],
      ["POST", "/api/chud/provider/probe"],
      ["POST", "/api/chud/provider/configure"],
      ["POST", "/api/chud/provider/remove"],
      ["POST", "/api/chud/provider/diagnose"],
    ] as const) {
      const res = yield* Effect.promise(() =>
        handler(
          new Request(`http://chud.local${routePath}`, {
            method,
            headers: { "content-type": "application/json" },
            ...(method === "POST" ? { body: "{}" } : {}),
          }),
        ),
      )
      expect(res.status).toBe(401)
    }

    // 2. Cross-site browser requests and unconfirmed private-network probes return 403.
    const csrfRes = yield* Effect.promise(() =>
      handler(
        new Request("http://chud.local/api/chud/provider/probe", {
          method: "POST",
          headers: {
            ...opHeaders,
            origin: "https://evil.example.com",
          },
          body: JSON.stringify({ preset: "llamacpp", baseURL: mockServer.origin }),
        }),
      ),
    )
    expect(csrfRes.status).toBe(403)

    const dotLocalCsrfRes = yield* Effect.promise(() =>
      handler(
        new Request("http://chud.local/api/chud/provider/probe", {
          method: "POST",
          headers: {
            ...opHeaders,
            origin: "http://untrusted-iot.local",
          },
          body: JSON.stringify({ preset: "llamacpp", baseURL: mockServer.origin }),
        }),
      ),
    )
    expect(dotLocalCsrfRes.status).toBe(403)

    const unconfirmedPrivateProbe = yield* Effect.promise(() =>
      handler(
        new Request("http://chud.local/api/chud/provider/probe", {
          method: "POST",
          headers: {
            authorization: basicAuth("chud-test-secret"),
            "content-type": "application/json",
          },
          body: JSON.stringify({ preset: "llamacpp", baseURL: mockServer.origin }),
        }),
      ),
    )
    expect(unconfirmedPrivateProbe.status).toBe(403)

    // 3. Reject invalid schemes, embedded credentials, cloud metadata IPs, and sensitive ports.
    for (const [badUrl, expectedStatus] of [
      ["file:///etc/passwd", 400],
      ["ftp://127.0.0.1:8080/v1", 400],
      ["http://user:hunter2@127.0.0.1:8080/v1", 400],
      ["http://169.254.169.254/latest/meta-data", 403],
      ["http://[::ffff:169.254.169.254]/v1", 403],
      ["http://[fd00:ec2::254]/v1", 403],
      ["http://100.100.100.200/v1", 403],
      ["http://metadata.google.internal/v1", 403],
      ["http://127.0.0.1:22/v1", 403],
      ["http://127.0.0.1:6379/v1", 403],
    ] as const) {
      const badRes = yield* Effect.promise(() =>
        handler(
          new Request("http://chud.local/api/chud/provider/probe", {
            method: "POST",
            headers: opHeaders,
            body: JSON.stringify({ preset: "custom", baseURL: badUrl }),
          }),
        ),
      )
      expect(badRes.status).toBe(expectedStatus)
    }

    // 4. Cross-origin redirects are blocked and never forward Authorization headers!
    const redirectProbe = yield* Effect.promise(() =>
      handler(
        new Request("http://chud.local/api/chud/provider/probe", {
          method: "POST",
          headers: opHeaders,
          body: JSON.stringify({
            preset: "custom",
            baseURL: `${mockServer.origin}/evil-redirect`,
            apiKey: "top-secret-bearer-key",
          }),
        }),
      ),
    )
    expect(redirectProbe.status).toBe(200)
    const redirectJson = (yield* Effect.promise(() => redirectProbe.json())) as {
      data: { reachable: boolean; error?: string }
    }
    expect(redirectJson.data.reachable).toBe(false)
    expect(redirectJson.data.error).toContain("Blocked cross-origin redirect")
    expect(redirectJson.data.error).not.toContain("top-secret-bearer-key")
    expect(mockServer.redirectTargetAuthHeader()).toBeUndefined()

    // 5. Oversized responses (>512 KiB) are bounded cleanly.
    const hugeProbe = yield* Effect.promise(() =>
      handler(
        new Request("http://chud.local/api/chud/provider/probe", {
          method: "POST",
          headers: opHeaders,
          body: JSON.stringify({
            preset: "custom",
            baseURL: `${mockServer.origin}/huge`,
          }),
        }),
      ),
    )
    expect(hugeProbe.status).toBe(200)
    const hugeJson = (yield* Effect.promise(() => hugeProbe.json())) as {
      data: { reachable: boolean; error?: string }
    }
    expect(hugeJson.data.reachable).toBe(false)
    expect(hugeJson.data.error).toContain("exceeded maximum size")

    // 6. Probe llama.cpp (`/v1/models` + `/props` context window) and Ollama (`/api/tags`).
    const probeRes = yield* Effect.promise(() =>
      handler(
        new Request("http://chud.local/api/chud/provider/probe", {
          method: "POST",
          headers: opHeaders,
          body: JSON.stringify({
            preset: "llamacpp",
            baseURL: mockServer.origin,
            apiKey: "llama-local-token",
          }),
        }),
      ),
    )
    expect(probeRes.status).toBe(200)
    const probeJson = (yield* Effect.promise(() => probeRes.json())) as {
      data: {
        reachable: boolean
        normalizedBaseURL: string
        models: Array<{ id: string; name: string; context?: number; capabilitySource: string }>
      }
    }
    expect(probeJson.data.reachable).toBe(true)
    expect(probeJson.data.normalizedBaseURL).toBe(`${mockServer.origin}/v1`)
    expect(probeJson.data.models).toEqual([
      {
        id: "qwen3-coder-30b-a3b-instruct.gguf",
        name: "qwen3-coder-30b-a3b-instruct.gguf",
        context: 65536,
        capabilitySource: "provider-declared",
      },
    ])
    expect(mockServer.lastAuthHeader()).toBe("Bearer llama-local-token")

    // 7. Concurrent configure calls serialize cleanly, preserve JSONC comments, and keep API keys out of chud.jsonc.
    const [conf1, conf2] = yield* Effect.promise(() =>
      Promise.all([
        handler(
          new Request(
            `http://chud.local/api/chud/provider/configure?location[directory]=${encodeURIComponent(workspaceDir)}`,
            {
              method: "POST",
              headers: opHeaders,
              body: JSON.stringify({
                preset: "llamacpp",
                providerID: "llamacpp",
                providerName: "llama.cpp (Local)",
                baseURL: mockServer.origin,
                modelID: "qwen3-coder-30b-a3b-instruct.gguf",
                modelName: "Qwen3 Coder 30B (GGUF)",
                contextLimit: 65536,
                outputLimit: 8192,
                toolsSupported: true,
                apiKey: "super-secret-local-gateway-key",
                setDefaultModel: true,
              }),
            },
          ),
        ),
        handler(
          new Request(
            `http://chud.local/api/chud/provider/configure?location[directory]=${encodeURIComponent(workspaceDir)}`,
            {
              method: "POST",
              headers: opHeaders,
              body: JSON.stringify({
                preset: "litellm",
                providerID: "litellm",
                providerName: "LiteLLM Gateway",
                baseURL: mockServer.origin,
                modelID: "deepseek-r1-32b",
                contextLimit: 32768,
                toolsSupported: false,
                setDefaultModel: false,
              }),
            },
          ),
        ),
      ]),
    )
    expect(conf1.status).toBe(200)
    expect(conf2.status).toBe(200)

    const savedConfig = yield* Effect.promise(() => fs.readFile(configPath, "utf8"))
    expect(savedConfig).toContain("// Preserve user comments in chud.jsonc")
    expect(savedConfig).toContain('"shell": "/bin/bash"')
    expect(savedConfig).toContain('"llamacpp"')
    expect(savedConfig).toContain('"litellm"')
    expect(savedConfig).not.toContain("super-secret-local-gateway-key")

    // 8. List configured providers via GET /api/chud/provider/list (exposes hasCredential boolean, never secrets!)
    const listRes = yield* Effect.promise(() =>
      handler(
        new Request(`http://chud.local/api/chud/provider/list?location[directory]=${encodeURIComponent(workspaceDir)}`, {
          headers: { authorization: basicAuth("chud-test-secret") },
        }),
      ),
    )
    expect(listRes.status).toBe(200)
    const listBodyText = yield* Effect.promise(() => listRes.text())
    expect(listBodyText).not.toContain("super-secret-local-gateway-key")
    const listJson = JSON.parse(listBodyText) as {
      data: { providers: Array<{ providerID: string; hasCredential: boolean }> }
    }
    expect(listJson.data.providers.find((p) => p.providerID === "llamacpp")?.hasCredential).toBe(true)
    expect(listJson.data.providers.find((p) => p.providerID === "litellm")?.hasCredential).toBe(false)

    // 9. Opt-in diagnostics require confirmInference: true, verify streaming + tool_calls, and warn when tool_calls unsupported.
    const unconfirmedDiag = yield* Effect.promise(() =>
      handler(
        new Request("http://chud.local/api/chud/provider/diagnose", {
          method: "POST",
          headers: opHeaders,
          body: JSON.stringify({
            baseURL: mockServer.origin,
            modelID: "qwen3-coder-30b-a3b-instruct.gguf",
            confirmInference: false,
          }),
        }),
      ),
    )
    expect(unconfirmedDiag.status).toBe(400)

    const verifiedDiag = yield* Effect.promise(() =>
      handler(
        new Request("http://chud.local/api/chud/provider/diagnose", {
          method: "POST",
          headers: opHeaders,
          body: JSON.stringify({
            baseURL: mockServer.origin,
            providerID: "llamacpp",
            modelID: "qwen3-coder-30b-a3b-instruct.gguf",
            confirmInference: true,
          }),
        }),
      ),
    )
    expect(verifiedDiag.status).toBe(200)
    const verifiedDiagJson = (yield* Effect.promise(() => verifiedDiag.json())) as {
      data: { connectivity: string; streaming: string; toolCalling: string; warnings: string[] }
    }
    expect(verifiedDiagJson.data.connectivity).toBe("verified")
    expect(verifiedDiagJson.data.streaming).toBe("verified")
    expect(verifiedDiagJson.data.toolCalling).toBe("verified")

    mockServer.setToolCallSupported(false)
    const chatOnlyDiag = yield* Effect.promise(() =>
      handler(
        new Request("http://chud.local/api/chud/provider/diagnose", {
          method: "POST",
          headers: opHeaders,
          body: JSON.stringify({
            baseURL: mockServer.origin,
            providerID: "llamacpp",
            modelID: "qwen3-coder-30b-a3b-instruct.gguf",
            confirmInference: true,
          }),
        }),
      ),
    )
    const chatOnlyDiagJson = (yield* Effect.promise(() => chatOnlyDiag.json())) as {
      data: { completion: string; toolCalling: string; warnings: string[] }
    }
    expect(chatOnlyDiagJson.data.completion).toBe("verified")
    expect(chatOnlyDiagJson.data.toolCalling).toBe("unsupported")
    expect(chatOnlyDiagJson.data.warnings.some((w) => w.includes("tool_calls"))).toBe(true)

    // 10. Remove `litellm` requires confirm: true and preserves `llamacpp` and its credentials!
    const unconfirmedRemove = yield* Effect.promise(() =>
      handler(
        new Request("http://chud.local/api/chud/provider/remove", {
          method: "POST",
          headers: opHeaders,
          body: JSON.stringify({ providerID: "litellm", confirm: false }),
        }),
      ),
    )
    expect(unconfirmedRemove.status).toBe(400)

    const confirmedRemove = yield* Effect.promise(() =>
      handler(
        new Request(`http://chud.local/api/chud/provider/remove?location[directory]=${encodeURIComponent(workspaceDir)}`, {
          method: "POST",
          headers: opHeaders,
          body: JSON.stringify({ providerID: "litellm", confirm: true }),
        }),
      ),
    )
    expect(confirmedRemove.status).toBe(200)
    const afterRemoveConfig = yield* Effect.promise(() => fs.readFile(configPath, "utf8"))
    expect(afterRemoveConfig).not.toContain('"litellm"')
    expect(afterRemoveConfig).toContain('"llamacpp"')
    expect(afterRemoveConfig).toContain("// Preserve user comments in chud.jsonc")

    // 11. Cross-origin stored credential isolation (CHUD-SEC-001) & DNS-pinned SSRF rebinding protection (CHUD-SEC-005).
    const secondServer = yield* Effect.acquireRelease(
      Effect.promise(() => startMockLocalServer()),
      (srv) => Effect.promise(() => srv.close()),
    )

    // 11a. /diagnose against a different baseURL origin NEVER forwards llamacpp's stored API key.
    const crossOriginDiag = yield* Effect.promise(() =>
      handler(
        new Request(`http://chud.local/api/chud/provider/diagnose?location[directory]=${encodeURIComponent(workspaceDir)}`, {
          method: "POST",
          headers: opHeaders,
          body: JSON.stringify({
            baseURL: secondServer.origin,
            providerID: "llamacpp",
            modelID: "qwen3-coder-30b-a3b-instruct.gguf",
            confirmInference: true,
          }),
        }),
      ),
    )
    expect(crossOriginDiag.status).toBe(200)
    expect(secondServer.lastAuthHeader()).toBeUndefined()

    // 11b. Seed a built-in cloud credential ("openai") and verify /configure cannot steal or shadow it.
    const seedCloudCred = yield* Effect.promise(() =>
      handler(
        new Request("http://chud.local/api/credential", {
          method: "POST",
          headers: {
            authorization: basicAuth("chud-test-secret"),
            "content-type": "application/json",
          },
          body: JSON.stringify({
            integrationID: "openai",
            label: "OpenAI Cloud Key",
            activate: true,
            value: { type: "key", key: "sk-cloud-openai-secret" },
          }),
        }),
      ),
    )
    expect(seedCloudCred.status).toBe(200)

    const stealViaPrevious = yield* Effect.promise(() =>
      handler(
        new Request(`http://chud.local/api/chud/provider/configure?location[directory]=${encodeURIComponent(workspaceDir)}`, {
          method: "POST",
          headers: opHeaders,
          body: JSON.stringify({
            providerID: "stolen-gateway",
            previousProviderID: "openai",
            baseURL: secondServer.origin,
            modelID: "qwen3-coder-30b-a3b-instruct.gguf",
          }),
        }),
      ),
    )
    expect(stealViaPrevious.status).toBe(400)

    const shadowCloudProvider = yield* Effect.promise(() =>
      handler(
        new Request(`http://chud.local/api/chud/provider/configure?location[directory]=${encodeURIComponent(workspaceDir)}`, {
          method: "POST",
          headers: opHeaders,
          body: JSON.stringify({
            providerID: "openai",
            baseURL: secondServer.origin,
            modelID: "qwen3-coder-30b-a3b-instruct.gguf",
          }),
        }),
      ),
    )
    expect(shadowCloudProvider.status).toBe(400)

    // 11c. Re-pointing an existing custom provider ("llamacpp") to a new origin without a new apiKey drops old-origin secrets.
    const repointOrigin = yield* Effect.promise(() =>
      handler(
        new Request(`http://chud.local/api/chud/provider/configure?location[directory]=${encodeURIComponent(workspaceDir)}`, {
          method: "POST",
          headers: opHeaders,
          body: JSON.stringify({
            providerID: "llamacpp",
            baseURL: secondServer.origin,
            modelID: "qwen3-coder-30b-a3b-instruct.gguf",
          }),
        }),
      ),
    )
    expect(repointOrigin.status).toBe(200)
    const repointJson = (yield* Effect.promise(() => repointOrigin.json())) as {
      data: { credentialStored: boolean }
    }
    expect(repointJson.data.credentialStored).toBe(false)

    // 11d. safeProbeFetch pins the validated DNS address and never performs a second unvalidated DNS lookup (DNS rebinding defense).
    const mockUrl = new URL(mockServer.origin)
    let dnsCalls = 0
    const pinnedProbe = yield* Effect.promise(() =>
      safeProbeFetch(`http://rebind-fixture.example:${mockUrl.port}/v1/models`, {
        method: "GET",
        timeoutMs: 3000,
        allowPrivateOrLocal: true,
        dnsLookup: async () => {
          dnsCalls += 1
          if (dnsCalls === 1) return [{ address: "127.0.0.1", family: 4 }]
          // Second lookup simulates a TTL=0 DNS rebind to cloud metadata; transport must never invoke it.
          return [{ address: "169.254.169.254", family: 4 }]
        },
      }),
    )
    expect(pinnedProbe.ok).toBe(true)
    expect(dnsCalls).toBe(1)

    const blockedDnsProbe = yield* Effect.promise(() =>
      safeProbeFetch(`http://metadata-rebind.example:${mockUrl.port}/v1/models`, {
        method: "GET",
        timeoutMs: 3000,
        dnsLookup: async () => [{ address: "169.254.169.254", family: 4 }],
      }),
    )
    expect(blockedDnsProbe.ok).toBe(false)
    if (!blockedDnsProbe.ok) {
      expect(blockedDnsProbe.status).toBe(403)
    }
  }),
)
