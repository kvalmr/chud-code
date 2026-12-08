/** @jsxImportSource @opentui/solid */
import { InputRenderable, TextareaRenderable } from "@opentui/core"
import { beforeEach, expect, test } from "bun:test"
import { takeDraft } from "../src/component/prompt/draft-stash"
import { DialogPrompt } from "../src/ui/dialog-prompt"
import { createAppFixture } from "./fixture/app"
import { tmpdir } from "./fixture/fixture"
import { renderLocal } from "./fixture/local"
import { directory, json } from "./fixture/tui-client"

const location = { directory, project: { id: "proj_test", directory, canonical: directory } }

// The Home draft stash is process-wide; clear drafts left by earlier test files so each Home starts empty.
beforeEach(() => {
  takeDraft(undefined)
})

test("fresh first-run Home displays Chud onboarding empty state and never selects hosted OpenCode models", async () => {
  await using state = await tmpdir()
  await using setup = await createAppFixture({
    width: 110,
    height: 34,
    state: state.path,
    config: { animations: false, tabs: { mode: "off" } },
    fetch: (url) => {
      if (url.pathname === "/api/agent")
        return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
      if (url.pathname === "/api/provider") return json({ location, data: [] })
      if (url.pathname === "/api/model") return json({ location, data: [] })
      if (url.pathname === "/api/integration")
        return json({
          location,
          data: [
            { id: "openai", name: "OpenAI", methods: [{ type: "key" }], connections: [] },
            { id: "anthropic", name: "Anthropic", methods: [{ type: "key" }], connections: [] },
            { id: "opencode", name: "OpenCode Zen", methods: [{ type: "key" }], connections: [] },
          ],
        })
      return undefined
    },
  })

  await setup.ready
  // The header shows the same text briefly while the catalog loads; wait for the onboarding actions as well.
  const homeFrame = await setup.waitForFrame(
    (f) => f.includes("No intelligence detected. It's so over.") && f.includes("/connect") && f.includes("/local"),
  )
  expect(homeFrame).toContain("Chud Code")
  expect(homeFrame).toContain("/connect")
  expect(homeFrame).toContain("/local")
  expect(homeFrame).not.toContain("big-pickle")
  expect(homeFrame).not.toContain("OpenCode Zen")

  // Opening /connect shows Local & Custom Inference at the top and omits unconfigured OpenCode Zen/Go
  await setup.waitFor(() => setup.renderer.currentFocusedEditor instanceof TextareaRenderable)
  await setup.mockInput.typeText("/connect")
  await setup.waitForFrame((f) => f.includes("/connect"))
  setup.mockInput.pressEnter()

  const connectFrame = await setup.waitForFrame(
    (f) => f.includes("Local & Custom Inference") && f.includes("OpenAI"),
  )
  expect(connectFrame).toContain("Anthropic")
  expect(connectFrame).not.toContain("OpenCode Zen")
  expect(connectFrame).not.toContain("OpenCode Go")
})

test("DialogPrompt mask={true} obscures secrets in the terminal character buffer", async () => {
  let submittedValue = ""
  await using setup = await renderLocal({
    config: { experimental: { "new-designs": true } },
  })
  setup.dialog.replace(() => (
    <DialogPrompt
      title="API key"
      mask
      placeholder="Paste secret key"
      onConfirm={(val) => {
        submittedValue = val
      }}
    />
  ))
  await setup.waitFor(() => setup.renderer.currentFocusedEditor instanceof TextareaRenderable)
  await setup.mockInput.typeText("sk-ultra-secret-chud-token-999")
  const maskedFrame = await setup.waitForFrame((f) => f.includes("••••••••"))
  expect(maskedFrame).not.toContain("sk-ultra-secret-chud-token-999")
  expect(maskedFrame).not.toContain("ultra-secret")

  setup.mockInput.pressEnter()
  await setup.waitFor(() => submittedValue === "sk-ultra-secret-chud-token-999")
})

test("interactive /local wizard probes llama.cpp, reviews capabilities, saves with x-chud-operator, and activates model", async () => {
  await using state = await tmpdir()
  const probeCalls: Array<{ body: unknown; operator: string | null }> = []
  const configureCalls: Array<{ body: unknown; operator: string | null }> = []
  let configured = false

  await using setup = await createAppFixture({
    width: 110,
    height: 36,
    state: state.path,
    config: { animations: false, tabs: { mode: "off" } },
    fetch: async (url, req) => {
      if (url.pathname === "/api/agent")
        return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
      if (url.pathname === "/api/chud/provider/list")
        return json({ data: { providers: [] } })
      if (url.pathname === "/api/chud/provider/probe") {
        const body = await req.json()
        probeCalls.push({ body, operator: req.headers.get("x-chud-operator") })
        return json({
          data: {
            reachable: true,
            normalizedBaseURL: "http://127.0.0.1:8080/v1",
            models: [
              {
                id: "qwen3-coder-30b.gguf",
                name: "Qwen3 Coder 30B",
                context: 65536,
                tools: true,
                capabilitySource: "provider-declared",
              },
            ],
          },
        })
      }
      if (url.pathname === "/api/chud/provider/configure") {
        const body = await req.json()
        configureCalls.push({ body, operator: req.headers.get("x-chud-operator") })
        configured = true
        return json({
          data: {
            providerID: "llamacpp",
            providerName: "llama.cpp",
            modelID: "qwen3-coder-30b.gguf",
            baseURL: "http://127.0.0.1:8080/v1",
            credentialStored: false,
          },
        })
      }
      if (url.pathname === "/api/provider")
        return json({
          location,
          data: configured
            ? [{ id: "llamacpp", name: "llama.cpp", activation: "enabled", package: "openai-compatible" }]
            : [],
        })
      if (url.pathname === "/api/model")
        return json({
          location,
          data: configured
            ? [
                {
                  id: "qwen3-coder-30b.gguf",
                  modelID: "qwen3-coder-30b.gguf",
                  providerID: "llamacpp",
                  name: "Qwen3 Coder 30B",
                  status: "active",
                  enabled: true,
                  cost: [],
                  capabilities: { input: ["text"], output: ["text"], tools: true },
                  limit: { context: 65536, output: 8192 },
                  variants: [],
                  time: { released: 1 },
                },
              ]
            : [],
        })
      if (url.pathname === "/api/integration") return json({ location, data: [] })
      return undefined
    },
  })

  await setup.ready
  await setup.waitFor(() => setup.renderer.currentFocusedEditor instanceof TextareaRenderable)
  await setup.mockInput.typeText("/local")
  await setup.waitForFrame((f) => f.includes("/local"))
  setup.mockInput.pressEnter()

  // Step A: Select llama.cpp preset (first item)
  const presetFrame = await setup.waitForFrame(
    (f) => f.includes("Local & Custom Inference") && f.includes("llama.cpp") && f.includes("SGLang"),
  )
  expect(presetFrame).toContain("LiteLLM")
  setup.mockInput.pressEnter()

  // Step B: Endpoint URL prompt pre-filled with http://127.0.0.1:8080/v1
  await setup.waitForFrame((f) => f.includes("llama.cpp endpoint URL"))
  await setup.waitFor(() => setup.renderer.currentFocusedEditor instanceof TextareaRenderable)
  setup.mockInput.pressEnter()

  // Step D: Discovered model list
  const modelFrame = await setup.waitForFrame(
    (f) =>
      f.includes("Select llama.cpp model") &&
      f.includes("Qwen3 Coder 30B") &&
      setup.renderer.currentFocusedRenderable instanceof InputRenderable,
  )
  expect(modelFrame).toContain("65,536 ctx")
  expect(probeCalls).toHaveLength(1)
  expect(probeCalls[0]?.operator).toBe("1")
  setup.mockInput.pressEnter()

  // Step G: Review & Save screen (Classic remains default unless changed!)
  const reviewFrame = await setup.waitForFrame((f) => f.includes("Review & Save · llama.cpp"))
  expect(reviewFrame).toContain("Save & activate llamacpp/qwen3-coder-30b.gguf")
  expect(reviewFrame).toContain("Classic (classic)")
  setup.mockInput.pressEnter()

  // Step H: Saved & activated with "We're so back." toast!
  await setup.waitFor(() => configureCalls.length === 1)
  expect(configureCalls[0]?.operator).toBe("1")
  expect(configureCalls[0]?.body).toMatchObject({
    providerID: "llamacpp",
    modelID: "qwen3-coder-30b.gguf",
    contextLimit: 65536,
    toolsSupported: true,
  })
  const finalFrame = await setup.waitForFrame((f) => f.includes("We're so back."))
  expect(finalFrame).toContain("Qwen3 Coder 30B")
})

test("offline probe failure shows technical recovery message, allows manual model entry, and Esc cancels without saving", async () => {
  await using state = await tmpdir()
  let configureCalls = 0
  await using setup = await createAppFixture({
    width: 110,
    height: 36,
    state: state.path,
    config: { animations: false, tabs: { mode: "off" } },
    fetch: (url) => {
      if (url.pathname === "/api/agent")
        return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
      if (url.pathname === "/api/chud/provider/list") return json({ data: { providers: [] } })
      if (url.pathname === "/api/chud/provider/probe")
        return json({
          data: {
            reachable: false,
            normalizedBaseURL: "http://127.0.0.1:8080/v1",
            models: [],
            error: "Connection refused on 127.0.0.1:8080",
          },
        })
      if (url.pathname === "/api/chud/provider/configure") {
        configureCalls += 1
        return json({ data: {} })
      }
      if (url.pathname === "/api/provider") return json({ location, data: [] })
      if (url.pathname === "/api/model") return json({ location, data: [] })
      if (url.pathname === "/api/integration") return json({ location, data: [] })
      return undefined
    },
  })

  await setup.ready
  await setup.waitFor(() => setup.renderer.currentFocusedEditor instanceof TextareaRenderable)
  await setup.mockInput.typeText("/local")
  await setup.waitForFrame((f) => f.includes("/local"))
  setup.mockInput.pressEnter()

  await setup.waitForFrame((f) => f.includes("llama.cpp"))
  setup.mockInput.pressEnter()

  await setup.waitForFrame((f) => f.includes("llama.cpp endpoint URL"))
  await setup.waitFor(() => setup.renderer.currentFocusedEditor instanceof TextareaRenderable)
  setup.mockInput.pressEnter()

  // Falls back cleanly to manual model entry with "The inference server has fallen" + technical reason
  const manualFrame = await setup.waitForFrame((f) => f.includes("The inference server has fallen"))
  expect(manualFrame).toContain("Connection refused")
  expect(manualFrame).toContain("127.0.0.1:8080")

  // Esc backs out step-by-step without writing any config
  setup.mockInput.pressEscape()
  await setup.waitForFrame((f) => f.includes("llama.cpp endpoint URL"))
  setup.mockInput.pressEscape()
  await setup.waitForFrame((f) => f.includes("Local & Custom Inference"))
  setup.mockInput.pressEscape()
  await setup.waitForFrame((f) => !f.includes("Local & Custom Inference"))
  expect(configureCalls).toBe(0)
})

test("historical session referencing removed opencode/big-pickle blocks silent fallback and offers explicit reselection", async () => {
  await using state = await tmpdir()
  const session = {
    id: "ses_rc1_legacy",
    projectID: "proj_test",
    location: { directory },
    title: "Legacy RC1 session",
    agent: "build",
    model: { providerID: "opencode", id: "big-pickle" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1, updated: 1 },
  }
  let promptSent = false

  await using setup = await createAppFixture({
    width: 110,
    height: 34,
    state: state.path,
    args: { sessionID: session.id },
    config: { animations: false, tabs: { mode: "off" } },
    fetch: (url, req) => {
      if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (url.pathname === `/api/session/${session.id}/message` && req.method === "GET")
        return json({ data: [], cursor: {} })
      if (url.pathname.includes("/prompt") || (url.pathname.includes("/message") && req.method === "POST")) {
        promptSent = true
        return json({ data: {} })
      }
      if ([`/api/session/${session.id}/inbox`, `/api/session/${session.id}/permission`].includes(url.pathname))
        return json({ data: [] })
      if (url.pathname === "/api/agent")
        return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
      if (url.pathname === "/api/provider")
        return json({ location, data: [{ id: "openai", name: "OpenAI", activation: "enabled", package: "openai" }] })
      if (url.pathname === "/api/model")
        return json({
          location,
          data: [
            {
              id: "gpt-5",
              modelID: "gpt-5",
              providerID: "openai",
              name: "GPT-5",
              status: "active",
              enabled: true,
              cost: [],
              capabilities: { input: ["text"], output: ["text"], tools: true },
              limit: { context: 128000, output: 16384 },
              variants: [],
              time: { released: 1 },
            },
          ],
        })
      if (url.pathname === "/api/integration")
        return json({
          location,
          data: [
            {
              id: "openai",
              name: "OpenAI",
              methods: [{ type: "key" }],
              connections: [{ type: "credential", id: "cred_1", label: "Key", method: "key" }],
            },
          ],
        })
      return undefined
    },
  })

  await setup.ready
  await setup.waitFor(() => setup.renderer.currentFocusedEditor instanceof TextareaRenderable)
  await setup.mockInput.typeText("Fix the bug")
  setup.mockInput.pressEnter()

  // Does NOT silently send prompt to OpenAI GPT-5; explains OpenCode removal and opens model picker!
  const reselectFrame = await setup.waitForFrame(
    (f) => f.includes("opencode/big-pickle") && f.includes("Select model") && f.includes("GPT-5"),
  )
  expect(reselectFrame).toContain("not bundled in Chud Code")
  expect(promptSent).toBe(false)
})
