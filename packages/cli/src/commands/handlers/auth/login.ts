import { confirm, intro, log, outro, password, select, spinner, text } from "@clack/prompts"
import { Effect, Option } from "effect"
import type { FormAnswer, IntegrationInfo, OpenCodeClient } from "@opencode/client"
import { Service } from "@opencode/client/effect/service"
import { ServerConnection } from "../../../services/server-connection"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { selectIntegration, type IntegrationChoice } from "../../../ui/integration-picker"
import { handlePromptErrors, openUrl, prompt, requireInteractive } from "../../../ui/prompt"
import { errorMessage } from "../../../util/error"
import { answerForm, secret } from "./form"
import {
  createClient,
  connectMethods,
  loadIntegrations,
  location,
  request,
  resolveIntegration,
  resolveMethod,
  type ConnectMethod,
} from "./shared"

const integrationPriority = new Map([
  ["openai", 0],
  ["anthropic", 1],
  ["claude-agent", 2],
  ["google-ai-plan", 3],
  ["google", 4],
  ["google-vertex", 5],
  ["openrouter", 6],
  ["deepseek", 7],
  ["mistral", 8],
  ["github-copilot", 9],
])

export default Runtime.handler(
  Commands.commands.auth.commands.login,
  Effect.fn("cli.auth.login")((input) =>
    login({
      target: Option.getOrUndefined(input.target),
      method: Option.getOrUndefined(input.method),
      answer: input.answer,
    }).pipe(handlePromptErrors),
  ),
)

const LOCAL_CHOICE_ID = "__chud_local__"

const login = Effect.fn("cli.auth.login.run")(function* (input: {
  target?: string
  method?: string
  answer?: ReadonlyArray<string>
}) {
  if (input.target?.toLowerCase() === "local") {
    yield* loginLocalProvider(input.answer ?? [])
    return
  }
  if (!input.target)
    yield* requireInteractive("Pass an integration ID or name when running without an interactive terminal")
  intro("Connect an integration")
  const client = yield* createClient()
  const integration = yield* findIntegration(client, input.target)
  if (integration === LOCAL_CHOICE_ID) {
    yield* loginLocalProvider(input.answer ?? [], true)
    return
  }
  const methods = connectMethods(integration)
  if (methods.length === 0) yield* Effect.fail(new Error(`${integration.name} has no interactive login methods`))
  const method = yield* chooseMethod(methods, input.method)
  const answer = yield* answerForm(method.type === "command" ? undefined : method.form, input.answer)
  yield* authenticate(client, integration, method, answer)
  outro("We're so back. Connected " + integration.name)
})

const findIntegration = Effect.fn("cli.auth.login.integration")(function* (
  client: OpenCodeClient,
  target?: string,
) {
  if (target && URL.canParse(target)) {
    const protocol = new URL(target).protocol
    if (protocol === "http:" || protocol === "https:") {
      const progress = spinner()
      progress.start("Discovering authentication provider...")
      yield* request((signal) => client.experimental.integration.wellknown.add({ url: target, location }, { signal })).pipe(
        Effect.tap(() => Effect.sync(() => progress.stop("Authentication provider discovered"))),
        Effect.tapCause(() => Effect.sync(() => progress.stop("Discovery failed", 1))),
      )
    }
  }
  const integrations = yield* loadIntegrations(client)
  if (target) return yield* resolveIntegration(integrations, target)
  const choices: IntegrationChoice[] = [
    {
      value: LOCAL_CHOICE_ID,
      label: "Local & Custom Inference (llama.cpp, Ollama, LM Studio, LiteLLM, vLLM, SGLang)",
      category: "Local & Self-Hosted",
      connected: false,
    },
    ...loginChoices(integrations),
  ]
  const id = yield* prompt<string>(() => selectIntegration(choices))
  if (id === LOCAL_CHOICE_ID) return LOCAL_CHOICE_ID
  return yield* resolveIntegration(integrations, id)
})

const LOCAL_CLI_PRESETS: Record<string, { name: string; providerID: string; url: string; context: number }> = {
  llamacpp: { name: "llama.cpp", providerID: "llamacpp", url: "http://127.0.0.1:8080/v1", context: 32768 },
  ollama: { name: "Ollama", providerID: "ollama", url: "http://127.0.0.1:11434/v1", context: 32768 },
  lmstudio: { name: "LM Studio", providerID: "lmstudio", url: "http://127.0.0.1:1234/v1", context: 32768 },
  litellm: { name: "LiteLLM", providerID: "litellm", url: "http://127.0.0.1:4000/v1", context: 65536 },
  vllm: { name: "vLLM", providerID: "vllm", url: "http://127.0.0.1:8000/v1", context: 32768 },
  sglang: { name: "SGLang", providerID: "sglang", url: "http://127.0.0.1:30000/v1", context: 32768 },
  custom: { name: "Custom OpenAI-Compatible", providerID: "custom-openai", url: "http://127.0.0.1:8080/v1", context: 32768 },
}

const loginLocalProvider = Effect.fn("cli.auth.login.local")(function* (
  answers: ReadonlyArray<string>,
  alreadyIntro = false,
) {
  const supplied = new Map<string, string>()
  for (const item of answers) {
    const eq = item.indexOf("=")
    if (eq > 0) supplied.set(item.slice(0, eq).trim(), item.slice(eq + 1).trim())
  }
  const hasAllNonInteractive = supplied.has("url") && supplied.has("model")
  if (!hasAllNonInteractive) {
    yield* requireInteractive(
      "Pass --answer url=<http://...> --answer model=<id> [--answer preset=llamacpp] when running non-interactively",
    )
    if (!alreadyIntro) intro("Configure local or custom inference")
  }

  const server = yield* ServerConnection.resolve({})
  const baseServerUrl = server.endpoint.url.replace(/\/+$/, "")
  const headers = {
    ...Service.headers(server.endpoint),
    "content-type": "application/json",
    "x-chud-operator": "1",
  }

  const presetKey =
    supplied.get("preset") ??
    (hasAllNonInteractive
      ? "custom"
      : yield* prompt<string>(() =>
          select({
            message: "Choose inference backend",
            options: [
              { value: "llamacpp", label: "llama.cpp (http://127.0.0.1:8080/v1)" },
              { value: "ollama", label: "Ollama (http://127.0.0.1:11434/v1)" },
              { value: "lmstudio", label: "LM Studio (http://127.0.0.1:1234/v1)" },
              { value: "litellm", label: "LiteLLM (http://127.0.0.1:4000/v1)" },
              { value: "vllm", label: "vLLM (http://127.0.0.1:8000/v1)" },
              { value: "sglang", label: "SGLang (http://127.0.0.1:30000/v1)" },
              { value: "custom", label: "Generic OpenAI-compatible endpoint" },
            ],
          }),
        ))
  const preset = LOCAL_CLI_PRESETS[presetKey] ?? LOCAL_CLI_PRESETS.custom!

  const rawUrl =
    supplied.get("url") ??
    (yield* prompt<string>(() =>
      text({
        message: "Endpoint base URL",
        initialValue: preset.url,
        validate: (v) => (!v?.trim() ? "Endpoint URL is required" : undefined),
      }),
    ))

  const apiKey =
    supplied.get("key") ??
    (hasAllNonInteractive
      ? ""
      : yield* prompt<string>(() =>
          password({
            message: "Optional API key / Bearer token (press Enter to skip for keyless local)",
          }),
        ).pipe(Effect.map((v) => v ?? "")))

  let discovered: Array<{ id: string; name: string; context?: number }> = []
  let normalizedUrl = rawUrl.trim()
  if (!hasAllNonInteractive) {
    const progress = spinner()
    progress.start("Probing endpoint /models...")
    const probeRes = yield* Effect.tryPromise(() =>
      fetch(`${baseServerUrl}/api/chud/provider/probe`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          preset: presetKey in LOCAL_CLI_PRESETS ? presetKey : "custom",
          baseURL: rawUrl.trim(),
          ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
        }),
      }).then((r) => r.json() as Promise<{ data?: { reachable: boolean; normalizedBaseURL: string; models: Array<{ id: string; name: string; context?: number }>; error?: string } }>),
    ).pipe(Effect.orElseSucceed(() => ({ data: undefined })))
    if (probeRes.data?.reachable) {
      normalizedUrl = probeRes.data.normalizedBaseURL
      discovered = probeRes.data.models
      progress.stop(`Endpoint reachable (${discovered.length} model${discovered.length === 1 ? "" : "s"} discovered)`)
    } else {
      progress.stop(`Endpoint offline or unprobed (${probeRes.data?.error ?? "manual mode"})`)
    }
  }

  let selectedModel = supplied.get("model") ?? ""
  let detectedContext: number | undefined
  if (!selectedModel) {
    if (discovered.length > 0) {
      const picked = yield* prompt<string>(() =>
        select({
          message: "Select model",
          options: [
            ...discovered.map((m) => ({
              value: m.id,
              label: m.context ? `${m.id} (${m.context.toLocaleString()} ctx)` : m.id,
            })),
            { value: "__manual__", label: "Enter model ID manually..." },
          ],
        }),
      )
      if (picked !== "__manual__") {
        selectedModel = picked
        detectedContext = discovered.find((m) => m.id === picked)?.context
      }
    }
    if (!selectedModel) {
      selectedModel = yield* prompt<string>(() =>
        text({
          message: "Model ID",
          placeholder: "qwen3-coder-30b-a3b-instruct.gguf",
          validate: (v) => (!v?.trim() ? "Model ID is required" : undefined),
        }),
      )
    }
  }

  const contextStr =
    supplied.get("context") ??
    (hasAllNonInteractive
      ? String(detectedContext ?? preset.context)
      : yield* prompt<string>(() =>
          text({
            message: "Context window limit (tokens)",
            initialValue: String(detectedContext ?? preset.context),
            validate: (v) => {
              const n = Number.parseInt(v ?? "", 10)
              return !Number.isFinite(n) || n < 512 ? "Enter an integer >= 512" : undefined
            },
          }),
        ))

  const toolsSupported =
    supplied.get("tools") !== undefined
      ? supplied.get("tools") !== "false"
      : hasAllNonInteractive
        ? true
        : yield* prompt<boolean>(() =>
            confirm({
              message: "Does this model support structured OpenAI tool/function calling?",
              initialValue: true,
            }),
          )

  const providerID = (supplied.get("provider") ?? preset.providerID).trim().toLowerCase()
  const providerName = supplied.get("name") ?? preset.name

  const configureUrl = new URL(`${baseServerUrl}/api/chud/provider/configure`)
  configureUrl.searchParams.set("location[directory]", location.directory)
  const configRes = yield* Effect.tryPromise(async () => {
    const res = await fetch(configureUrl, {
      method: "POST",
      headers,
      body: JSON.stringify({
        preset: presetKey in LOCAL_CLI_PRESETS ? presetKey : "custom",
        providerID,
        providerName,
        baseURL: normalizedUrl,
        modelID: selectedModel.trim(),
        contextLimit: Number.parseInt(contextStr, 10) || preset.context,
        toolsSupported,
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
        setDefaultModel: true,
      }),
    })
    const body = (await res.json()) as { data?: { providerID: string; modelID: string; configPath: string }; message?: string }
    if (!res.ok || !body.data) {
      throw new Error(body.message ?? `Failed to configure provider (${res.status})`)
    }
    return body.data
  })

  if (hasAllNonInteractive) {
    log.success(`We're so back. Configured ${configRes.providerID}/${configRes.modelID} (${configRes.configPath})`)
  } else {
    outro(`We're so back. Connected ${providerName} · ${configRes.modelID}`)
  }
})

// OpenCode Zen and Go are omitted from Chud Code unless legacy stored credentials already exist.
export function loginChoices(integrations: IntegrationInfo[]): IntegrationChoice[] {
  return integrations
    .filter((integration) => connectMethods(integration).length > 0)
    .filter(
      (integration) =>
        (integration.id !== "opencode" && integration.id !== "opencode-go") ||
        integration.connections.some((connection) => connection.type === "credential"),
    )
    .toSorted(
      (a, b) =>
        Number(b.metadata?.source === "mcp") - Number(a.metadata?.source === "mcp") ||
        (integrationPriority.get(a.id) ?? integrationPriority.size) -
          (integrationPriority.get(b.id) ?? integrationPriority.size) ||
        a.name.localeCompare(b.name) ||
        a.id.localeCompare(b.id),
    )
    .map((integration) => ({
      value: integration.id,
      label: integration.name,
      category:
        integration.metadata?.source === "mcp"
          ? "MCP"
          : integrationPriority.has(integration.id)
            ? "Popular"
            : "Services",
      connected: integration.connections.length > 0,
    }))
}

const chooseMethod = Effect.fn("cli.auth.login.method")(function* (methods: ConnectMethod[], target?: string) {
  if (target) return yield* resolveMethod(methods, target)
  if (methods.length === 1) return methods[0]
  yield* requireInteractive("Pass --method when running without an interactive terminal")
  const id = yield* prompt<string>(() =>
    select({
      message: "Select login method",
      options: methods.map((method) => {
        if (method.type === "key") return { value: "key", label: method.label ?? "API key" }
        return { value: method.id, label: method.label }
      }),
    }),
  )
  return yield* resolveMethod(methods, id)
})

const authenticate = Effect.fn("cli.auth.login.authenticate")(function* (
  client: OpenCodeClient,
  integration: IntegrationInfo,
  method: ConnectMethod,
  answer?: FormAnswer,
) {
  if (method.type === "key") return yield* keyLogin(client, integration, method, answer)
  if (method.type === "command") return yield* commandLogin(client, integration, method)
  if (method.type === "external") return yield* externalLogin(client, integration, method, answer)
  return yield* oauthLogin(client, integration, method, answer)
})

const externalLogin = Effect.fn("cli.auth.login.external")(function* (
  client: OpenCodeClient,
  integration: IntegrationInfo,
  method: Extract<ConnectMethod, { type: "external" }>,
  answer?: FormAnswer,
) {
  const progress = spinner()
  progress.start("Saving credential...")
  yield* request((signal) =>
    client.integration.connect.external(
      { integrationID: integration.id, methodID: method.id, answer, location },
      { signal },
    ),
  ).pipe(
    Effect.tap(() => Effect.sync(() => progress.stop(`Connected to ${integration.name}`))),
    Effect.tapCause(() => Effect.sync(() => progress.stop("Authentication failed", 1))),
  )
})

const keyLogin = Effect.fn("cli.auth.login.key")(function* (
  client: OpenCodeClient,
  integration: IntegrationInfo,
  method: Extract<ConnectMethod, { type: "key" }>,
  answer?: FormAnswer,
) {
  const key = yield* secret(method.label ?? `Enter your ${integration.name} API key`)
  const progress = spinner()
  progress.start("Saving credential...")
  yield* request((signal) =>
    client.integration.connect.key({ integrationID: integration.id, key, answer, location }, { signal }),
  ).pipe(
    Effect.tap(() => Effect.sync(() => progress.stop(`Connected to ${integration.name}`))),
    Effect.tapCause(() => Effect.sync(() => progress.stop("Authentication failed", 1))),
  )
})

export const oauthLogin = Effect.fn("cli.auth.login.oauth")(function* (
  client: OpenCodeClient,
  integration: IntegrationInfo,
  method: Extract<ConnectMethod, { type: "oauth" }>,
  answer?: FormAnswer,
  label?: string,
) {
  const progress = spinner()
  progress.start("Starting authorization...")
  const started = yield* request((signal) =>
    client.integration.oauth.connect(
      { integrationID: integration.id, methodID: method.id, answer, label, location },
      { signal },
    ),
  ).pipe(Effect.tapCause(() => Effect.sync(() => progress.stop("Authentication failed", 1))))
  const attempt = started.data
  yield* Effect.addFinalizer(() =>
    request(() =>
      client.integration.oauth.cancel(
        { integrationID: integration.id, attemptID: attempt.attemptID, location },
        { signal: AbortSignal.timeout(5_000) },
      ),
    ).pipe(Effect.ignore),
  )
  progress.stop("Authorization started")
  log.info(attempt.instructions)
  log.info(attempt.url)
  if (process.stdin.isTTY && process.stdout.isTTY) yield* openUrl(attempt.url)

  if (attempt.mode === "code") {
    yield* requireInteractive("This login requires an interactive terminal to enter the authorization code")
    const code = yield* prompt<string>(() =>
      text({ message: "Paste the authorization code", validate: (value) => (!value ? "Required" : undefined) }),
    )
    const completing = spinner()
    completing.start("Completing authorization...")
    yield* request((signal) =>
      client.integration.oauth.complete(
        { integrationID: integration.id, attemptID: attempt.attemptID, code, location },
        { signal },
      ),
    ).pipe(
      Effect.tap(() => Effect.sync(() => completing.stop(`Connected to ${integration.name}`))),
      Effect.tapCause(() => Effect.sync(() => completing.stop("Authentication failed", 1))),
    )
    return
  }

  // Clack's spinner captures Ctrl+C and exits the process directly, which would skip the finalizer that
  // cancels the attempt. Waits that can last minutes use plain log lines so Ctrl+C interrupts normally.
  log.step("Waiting for authorization...")
  const wait = waitForOAuth(client, integration.id, attempt.attemptID)
  const status =
    attempt.paste && process.stdin.isTTY && process.stdout.isTTY
      ? yield* Effect.raceFirst(
          wait,
          pasteRedirect(client, integration.id, attempt.attemptID).pipe(Effect.andThen(Effect.never)),
        )
      : yield* wait
  if (status.status === "complete") {
    log.success(`Connected to ${integration.name}`)
    return
  }
  if (status.status === "failed") yield* Effect.fail(new Error(status.message))
  yield* Effect.fail(new Error("Authorization expired"))
})

const commandLogin = Effect.fn("cli.auth.login.command")(function* (
  client: OpenCodeClient,
  integration: IntegrationInfo,
  method: Extract<ConnectMethod, { type: "command" }>,
) {
  const progress = spinner()
  progress.start("Starting authentication command...")
  const started = yield* request((signal) =>
    client.integration.command.connect({ integrationID: integration.id, methodID: method.id, location }, { signal }),
  ).pipe(Effect.tapCause(() => Effect.sync(() => progress.stop("Authentication failed", 1))))
  yield* Effect.addFinalizer(() =>
    request(() =>
      client.integration.command.cancel(
        {
          integrationID: integration.id,
          attemptID: started.data.attemptID,
          location,
        },
        { signal: AbortSignal.timeout(5_000) },
      ),
    ).pipe(Effect.ignore),
  )
  progress.stop("Authentication command started")
  // The status message accumulates the command's stderr; print each completed line once.
  let printed = 0
  log.step("Waiting for authentication command...")
  const status = yield* waitForCommand(client, integration.id, started.data.attemptID, (message) => {
    const end = message.lastIndexOf("\n") + 1
    if (end <= printed) return
    const output = message.slice(printed, end).trim()
    printed = end
    if (output) log.message(output)
  })
  if (status.status === "complete") {
    log.success(`Connected to ${integration.name}`)
    return
  }
  if (status.status === "failed") yield* Effect.fail(new Error(status.message))
  yield* Effect.fail(new Error("Authentication expired"))
})

// Hands the redirect URL to the attempt, which still settles through its status; a rejected paste asks again.
const pasteRedirect = Effect.fn("cli.auth.login.oauth.paste")(function* (
  client: OpenCodeClient,
  integrationID: string,
  attemptID: string,
) {
  while (true) {
    const code = yield* prompt<string>((signal) =>
      text({
        message: "If the browser can't reach this machine, paste the URL it was redirected to",
        validate: (value) => (!value ? "Required" : undefined),
        signal,
      }),
    )
    const pasted = yield* request((signal) =>
      client.integration.oauth.complete({ integrationID, attemptID, code, location }, { signal }),
    ).pipe(
      Effect.as(true),
      Effect.catch((error) => Effect.sync(() => log.error(errorMessage(error))).pipe(Effect.as(false))),
    )
    if (pasted) return
  }
})

const waitForOAuth = Effect.fn("cli.auth.login.oauth.wait")(function* (
  client: OpenCodeClient,
  integrationID: string,
  attemptID: string,
) {
  while (true) {
    const response = yield* request((signal) =>
      client.integration.oauth.status({ integrationID, attemptID, location }, { signal }),
    )
    if (response.data.status !== "pending") return response.data
    yield* Effect.sleep(500)
  }
})

const waitForCommand = Effect.fn("cli.auth.login.command.wait")(function* (
  client: OpenCodeClient,
  integrationID: string,
  attemptID: string,
  update: (message: string) => void,
) {
  while (true) {
    const response = yield* request((signal) =>
      client.integration.command.status({ integrationID, attemptID, location }, { signal }),
    )
    if (response.data.status !== "pending") return response.data
    if (response.data.message) update(response.data.message)
    yield* Effect.sleep(500)
  }
})
