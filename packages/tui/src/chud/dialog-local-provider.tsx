import { TextAttributes } from "@opentui/core"
import { ChudRuntime } from "@opencode/schema/chud-runtime"
import { createResource, createSignal, For, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { useClient } from "../context/client"
import { useData } from "../context/data"
import { Keymap } from "../context/keymap"
import { useLocal } from "../context/local"
import { useLocation } from "../context/location"
import { useTuiTerminalEnvironment } from "../context/runtime"
import { useTheme } from "../context/theme"
import { DIALOG_LIST_INSET, DialogHeader, DialogLayout, useDialog } from "../ui/dialog"
import { DialogPrompt } from "../ui/dialog-prompt"
import { DialogSelect } from "../ui/dialog-select"
import { useToast } from "../ui/toast"
import { errorMessage } from "../util/error"
import { formatChudProfileLabel, useChudProfile } from "./profile"

export type LocalProviderPresetID = "llamacpp" | "ollama" | "lmstudio" | "litellm" | "vllm" | "sglang" | "custom"

export interface LocalProviderPreset {
  readonly id: LocalProviderPresetID
  readonly name: string
  readonly providerID: string
  readonly defaultURL: string
  readonly defaultContext: number
  readonly defaultOutput: number
  readonly hint: string
  readonly placeholderModel: string
}

export const LOCAL_PROVIDER_PRESETS: readonly LocalProviderPreset[] = [
  {
    id: "llamacpp",
    name: "llama.cpp",
    providerID: "llamacpp",
    defaultURL: "http://127.0.0.1:8080/v1",
    defaultContext: 32768,
    defaultOutput: 4096,
    hint: "llama-server (:8080) · Local GGUF coding & reasoning models",
    placeholderModel: "qwen3-coder-30b-a3b-instruct.gguf",
  },
  {
    id: "ollama",
    name: "Ollama",
    providerID: "ollama",
    defaultURL: "http://127.0.0.1:11434/v1",
    defaultContext: 32768,
    defaultOutput: 4096,
    hint: "ollama serve (:11434) · Local model daemon",
    placeholderModel: "qwen2.5-coder:14b",
  },
  {
    id: "lmstudio",
    name: "LM Studio",
    providerID: "lmstudio",
    defaultURL: "http://127.0.0.1:1234/v1",
    defaultContext: 32768,
    defaultOutput: 4096,
    hint: "lms server (:1234) · Local desktop inference server",
    placeholderModel: "qwen2.5-coder-14b-instruct",
  },
  {
    id: "litellm",
    name: "LiteLLM",
    providerID: "litellm",
    defaultURL: "http://127.0.0.1:4000/v1",
    defaultContext: 65536,
    defaultOutput: 8192,
    hint: "litellm proxy (:4000) · Self-hosted OpenAI-compatible router",
    placeholderModel: "qwen3-coder",
  },
  {
    id: "vllm",
    name: "vLLM",
    providerID: "vllm",
    defaultURL: "http://127.0.0.1:8000/v1",
    defaultContext: 32768,
    defaultOutput: 4096,
    hint: "vllm serve (:8000) · High-throughput GPU serving",
    placeholderModel: "Qwen/Qwen2.5-Coder-32B-Instruct",
  },
  {
    id: "sglang",
    name: "SGLang",
    providerID: "sglang",
    defaultURL: "http://127.0.0.1:30000/v1",
    defaultContext: 32768,
    defaultOutput: 4096,
    hint: "sglang.launch_server (:30000) · Structured GPU inference",
    placeholderModel: "Qwen/Qwen2.5-Coder-32B-Instruct",
  },
  {
    id: "custom",
    name: "Generic OpenAI-Compatible Endpoint",
    providerID: "custom-openai",
    defaultURL: "http://127.0.0.1:8080/v1",
    defaultContext: 32768,
    defaultOutput: 4096,
    hint: "Any localhost, LAN, Tailscale, or HTTPS /v1/chat/completions server",
    placeholderModel: "my-coding-model",
  },
]

interface DiscoveredModel {
  readonly id: string
  readonly name: string
  readonly context?: number
  readonly output?: number
  readonly tools?: boolean
  readonly vision?: boolean
  readonly capabilitySource?: "provider-declared" | "unknown"
}

interface ConfiguredProviderSummary {
  readonly providerID: string
  readonly name: string
  readonly baseURL?: string
  readonly timeoutMs?: number
  readonly hasCredential: boolean
  readonly models: ReadonlyArray<{
    readonly id: string
    readonly name: string
    readonly context?: number
    readonly output?: number
    readonly tools?: boolean
  }>
}

interface ListResponse {
  readonly data?: {
    readonly providers: readonly ConfiguredProviderSummary[]
    readonly defaultModel?: string
    readonly serverHostname?: string
  }
}

interface ProbeResponse {
  readonly data?: {
    readonly reachable: boolean
    readonly authStatus?: string
    readonly normalizedBaseURL: string
    readonly models: readonly DiscoveredModel[]
    readonly error?: string
  }
  readonly message?: string
}

interface ConfigureResponse {
  readonly data?: {
    readonly providerID: string
    readonly providerName: string
    readonly modelID: string
    readonly baseURL: string
    readonly credentialStored: boolean
  }
  readonly message?: string
}

interface DiagnoseResponse {
  readonly data?: {
    readonly connectivity: string
    readonly modelListed: string
    readonly completion: string
    readonly streaming: string
    readonly toolCalling: string
    readonly error?: string
    readonly warnings: readonly string[]
    readonly recommendations: readonly string[]
  }
  readonly message?: string
}

const CONTEXT_CHOICES = [8192, 16384, 32768, 65536, 131072, 262144] as const
const OUTPUT_CHOICES = [2048, 4096, 8192, 16384, 32768] as const

function tryUseLocal() {
  try {
    return useLocal()
  } catch {
    return undefined
  }
}

function tryUseChudProfile() {
  try {
    return useChudProfile()
  } catch {
    return undefined
  }
}

function tryUseTerminalEnv() {
  try {
    return useTuiTerminalEnvironment()
  } catch {
    return undefined
  }
}

function endpointScopeLabel(rawUrl: string, remoteServer: boolean): string {
  try {
    const host = new URL(rawUrl).hostname.replace(/^\[|\]$/g, "").toLowerCase()
    if (host === "127.0.0.1" || host === "localhost" || host === "::1") {
      return remoteServer ? "Remote Chud server localhost" : "Localhost (this machine)"
    }
    if (host.startsWith("100.")) return "Tailscale / CGNAT host"
    if (host.startsWith("192.168.") || host.startsWith("10.") || /^172\.(1[6-9]|2\d|3[01])\./.test(host)) {
      return "Private LAN host"
    }
    return `Remote host (${host})`
  } catch {
    return "Custom URL"
  }
}

export function DialogLocalProvider(
  props: { onOpenCloud?: () => void; initialView?: "presets" | "manage" } = {},
) {
  const dialog = useDialog()
  const client = useClient()
  const data = useData()
  const local = tryUseLocal()
  const currentLocation = useLocation()
  const toast = useToast()
  const theme = useTheme().surface("dialog")
  const chudProfile = tryUseChudProfile()
  const termEnv = tryUseTerminalEnv()
  const remoteServer = () => termEnv?.localServer === false

  dialog.setSize("large")

  const operatorHeaders = () => ({
    ...client.headers,
    "content-type": "application/json",
    "x-chud-operator": "1",
  })

  const [configuredList, { refetch: refetchConfigured }] = createResource(async () => {
    try {
      if (!client.url) return [] as readonly ConfiguredProviderSummary[]
      const ref = currentLocation.ref ?? data.location.default()
      const url = new URL(`${client.url.replace(/\/+$/, "")}/api/chud/provider/list`)
      if (ref.directory) url.searchParams.set("location[directory]", ref.directory)
      const res = await fetch(url, { headers: client.headers })
      if (!res.ok) return [] as readonly ConfiguredProviderSummary[]
      const body = (await res.json()) as ListResponse
      return body.data?.providers ?? []
    } catch {
      return [] as readonly ConfiguredProviderSummary[]
    }
  })

  const openRoot = () => {
    dialog.replace(() => <DialogLocalProvider onOpenCloud={props.onOpenCloud} />)
  }

  const openDiagnosticsConfirm = (target: {
    providerID?: string
    providerName: string
    baseURL: string
    modelID: string
    apiKey?: string
    onBack: () => void
  }) => {
    dialog.replace(() => {
      const [running, setRunning] = createSignal(false)
      const executeDiagnostics = async (testTools: boolean) => {
        if (!client.url) return
        setRunning(true)
        try {
          const res = await fetch(`${client.url.replace(/\/+$/, "")}/api/chud/provider/diagnose`, {
            method: "POST",
            headers: operatorHeaders(),
            body: JSON.stringify({
              baseURL: target.baseURL,
              modelID: target.modelID,
              ...(target.providerID ? { providerID: target.providerID } : {}),
              ...(target.apiKey ? { apiKey: target.apiKey } : {}),
              confirmInference: true,
              testTools,
            }),
          })
          const payload = (await res.json()) as DiagnoseResponse
          setRunning(false)
          if (!res.ok || !payload.data) {
            toast.show({
              variant: "error",
              message: payload.message ?? `Diagnostics failed (${res.status})`,
            })
            return
          }
          const report = payload.data
          dialog.replace(() => {
            Keymap.createLayer(() => ({
              mode: "modal",
              commands: [
                { bind: "return", title: "Done", group: "Dialog", run: target.onBack },
                { bind: "escape", title: "Back", group: "Dialog", run: target.onBack },
              ],
            }))
            return (
              <DialogLayout
                header={
                  <DialogHeader
                    title={`Diagnostics · ${target.providerName} (${target.modelID})`}
                    description="Checking whether anything ever happens."
                    onClose={target.onBack}
                  />
                }
              >
                <box gap={1} flexDirection="column">
                  <text fg={theme.text.base}>
                    <span style={{ attributes: TextAttributes.BOLD }}>Endpoint: </span>
                    {target.baseURL}
                  </text>
                  <text fg={theme.text.base}>
                    Connectivity: <b>{report.connectivity}</b> · /models listing: <b>{report.modelListed}</b> ·
                    Streaming: <b>{report.streaming}</b> · Tool calling: <b>{report.toolCalling}</b>
                  </text>
                  <Show when={report.error}>
                    {(err) => (
                      <text fg={theme.text.feedback.error.base}>
                        The inference server has fallen: {err()}
                      </text>
                    )}
                  </Show>
                  <For each={report.warnings}>
                    {(warning) => <text fg={theme.text.feedback.warning.base}>⚠ {warning}</text>}
                  </For>
                  <For each={report.recommendations}>
                    {(rec) => <text fg={theme.text.muted}>→ {rec}</text>}
                  </For>
                  <text fg={theme.text.muted}>Press Enter or Esc to return.</text>
                </box>
              </DialogLayout>
            )
          })
        } catch (err) {
          setRunning(false)
          toast.show({ variant: "error", message: errorMessage(err) })
        }
      }

      return (
        <DialogSelect<string>
          title={`Diagnose ${target.providerName} · ${target.modelID}`}
          description={
            running()
              ? "Checking whether anything ever happens… sending tiny test request."
              : "Sends ~50 tokens to verify completion & structured tool calling (may incur token charges on paid gateways)."
          }
          locked={running()}
          onCancel={target.onBack}
          options={[
            {
              title: "Confirm & test completion + structured tool calling",
              value: "full",
              description: "Verifies /models, SSE streaming, and OpenAI function-call emission",
              category: "Explicit Inference Check",
              onSelect: () => void executeDiagnostics(true),
            },
            {
              title: "Confirm & test chat completion only (skip tool test)",
              value: "chat",
              description: "Verifies /models and SSE streaming without sending tool schemas",
              category: "Explicit Inference Check",
              onSelect: () => void executeDiagnostics(false),
            },
            {
              title: "Cancel (do not send any completion request)",
              value: "cancel",
              category: "Back",
              onSelect: target.onBack,
            },
          ]}
        />
      )
    })
  }

  const openManageProvider = (existing: ConfiguredProviderSummary) => {
    const firstModel = existing.models[0]
    dialog.replace(() => (
      <DialogSelect<string>
        title={`Manage ${existing.name} (${existing.providerID})`}
        description={`${existing.baseURL ?? "Custom endpoint"} · ${existing.hasCredential ? "API key stored in chud.db" : "Keyless"}`}
        onCancel={openRoot}
        options={[
          ...(firstModel
            ? [
                {
                  title: `Edit ${existing.providerID}/${firstModel.id}`,
                  value: "edit",
                  description: "Update endpoint URL, context/output limits, tool support, timeout, or rename ID",
                  category: "Configure",
                  onSelect: () => {
                    startWizard(
                      {
                        id: "custom",
                        name: existing.name,
                        providerID: existing.providerID,
                        defaultURL: existing.baseURL ?? "http://127.0.0.1:8080/v1",
                        defaultContext: firstModel.context ?? 32768,
                        defaultOutput: firstModel.output ?? 4096,
                        hint: "Configured provider",
                        placeholderModel: firstModel.id,
                      },
                      {
                        previousProviderID: existing.providerID,
                        modelID: firstModel.id,
                        toolsSupported: firstModel.tools ?? true,
                        timeoutMs: existing.timeoutMs,
                        hasStoredCredential: existing.hasCredential,
                        jumpToReview: true,
                      },
                    )
                  },
                },
                {
                  title: `Run capability diagnostics on ${firstModel.id}…`,
                  value: "diagnose",
                  description: "Explicitly test live completion, streaming & structured tool calling",
                  category: "Diagnostics",
                  onSelect: () =>
                    openDiagnosticsConfirm({
                      providerID: existing.providerID,
                      providerName: existing.name,
                      baseURL: existing.baseURL ?? "http://127.0.0.1:8080/v1",
                      modelID: firstModel.id,
                      onBack: () => openManageProvider(existing),
                    }),
                },
              ]
            : []),
          {
            title: "Add another model to this provider…",
            value: "add-model",
            category: "Configure",
            onSelect: () => {
              startWizard(
                {
                  id: "custom",
                  name: existing.name,
                  providerID: existing.providerID,
                  defaultURL: existing.baseURL ?? "http://127.0.0.1:8080/v1",
                  defaultContext: 32768,
                  defaultOutput: 4096,
                  hint: "Configured provider",
                  placeholderModel: "model-id",
                },
                { hasStoredCredential: existing.hasCredential },
              )
            },
          },
          {
            title: `Remove ${existing.name}…`,
            value: "remove",
            description: "Requires confirmation · Preserves session history",
            category: "Danger Zone",
            onSelect: () => {
              dialog.replace(() => (
                <DialogSelect<string>
                  title={`Remove ${existing.name} (${existing.providerID})?`}
                  description="Removes providers entry from chud.jsonc. Historical sessions and unrelated credentials are never deleted."
                  onCancel={() => openManageProvider(existing)}
                  options={[
                    {
                      title: "Cancel — keep provider",
                      value: "cancel",
                      onSelect: () => openManageProvider(existing),
                    },
                    {
                      title: `Remove ${existing.providerID} from chud.jsonc (keep stored credential if any)`,
                      value: "remove-config",
                      onSelect: () => void removeProvider(existing.providerID, existing.name, false),
                    },
                    ...(existing.hasCredential
                      ? [
                          {
                            title: `Remove ${existing.providerID} AND delete its API key from chud.db`,
                            value: "remove-both",
                            onSelect: () => void removeProvider(existing.providerID, existing.name, true),
                          },
                        ]
                      : []),
                  ]}
                />
              ))
            },
          },
        ]}
      />
    ))
  }

  const removeProvider = async (providerID: string, name: string, removeCredential: boolean) => {
    try {
      if (!client.url) return
      const ref = currentLocation.ref ?? data.location.default()
      const url = new URL(`${client.url.replace(/\/+$/, "")}/api/chud/provider/remove`)
      if (ref.directory) url.searchParams.set("location[directory]", ref.directory)
      const res = await fetch(url, {
        method: "POST",
        headers: operatorHeaders(),
        body: JSON.stringify({ providerID, confirm: true, removeCredential }),
      })
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { message?: string }
        throw new Error(body.message ?? `Failed to remove provider (${res.status})`)
      }
      data.location.integration.invalidate(ref)
      data.location.provider.invalidate(ref)
      data.location.model.invalidate(ref)
      await Promise.all([
        data.location.integration.sync(ref),
        data.location.provider.sync(ref),
        data.location.model.sync(ref),
      ])
      void refetchConfigured()
      toast.show({ variant: "info", message: `Removed provider ${name} (${providerID}). Session history preserved.` })
      openRoot()
    } catch (err) {
      toast.show({ variant: "error", message: errorMessage(err) })
    }
  }

  const startWizard = (
    preset: LocalProviderPreset,
    initial?: {
      previousProviderID?: string
      modelID?: string
      toolsSupported?: boolean
      timeoutMs?: number
      hasStoredCredential?: boolean
      jumpToReview?: boolean
    },
  ) => {
    const initialProfile = chudProfile?.effective().id ?? "classic"
    const [draft, setDraft] = createStore({
      preset: preset.id,
      providerID: preset.providerID,
      previousProviderID: initial?.previousProviderID,
      providerName: preset.name,
      baseURL: preset.defaultURL,
      modelID: initial?.modelID ?? "",
      contextLimit: preset.defaultContext,
      outputLimit: preset.defaultOutput,
      timeoutMs: initial?.timeoutMs,
      toolsSupported: initial?.toolsSupported ?? true,
      capabilitySource: "user-override" as "provider-declared" | "user-override" | "unknown",
      apiKey: "",
      clearApiKey: false,
      hasStoredCredential: Boolean(initial?.hasStoredCredential),
      profile: initialProfile as ChudRuntime.ProfileID,
      profileExplicitlyChanged: false,
      discovered: [] as DiscoveredModel[],
      probeStatus: (initial?.jumpToReview ? "not-tested" : "pending") as "reachable" | "unreachable" | "not-tested" | "pending",
      probeNote: "",
    })

    const openEndpointStep = () => {
      dialog.replace(() => {
        const [probing, setProbing] = createSignal(false)
        return (
          <DialogPrompt
            title={`${draft.providerName} endpoint URL`}
            value={draft.baseURL}
            placeholder={preset.defaultURL}
            busy={probing()}
            busyText="Probing endpoint /models (no completion sent)…"
            description={() => (
              <box gap={0} flexDirection="column">
                <text fg={theme.text.muted}>
                  Base URL (localhost, LAN, Tailscale, or HTTPS — e.g. {preset.defaultURL}). Probes /models metadata
                  only; never downloads weights or starts servers.
                </text>
                <Show when={remoteServer()}>
                  <text fg={theme.text.feedback.warning.base}>
                    ⚠ Connected to a remote Chud server: 127.0.0.1 / localhost resolves on the server host, not this
                    terminal.
                  </text>
                </Show>
              </box>
            )}
            onCancel={openRoot}
            onConfirm={(rawUrl) => {
              const trimmed = rawUrl.trim()
              if (!trimmed) {
                toast.show({ variant: "warning", message: "Endpoint URL cannot be empty." })
                return
              }
              setProbing(true)
              void (async () => {
                try {
                  if (!client.url) {
                    setDraft("baseURL", trimmed)
                    setDraft("probeStatus", "not-tested")
                    setProbing(false)
                    openModelPromptStep()
                    return
                  }
                  const base = client.url.replace(/\/+$/, "")
                  const res = await fetch(`${base}/api/chud/provider/probe`, {
                    method: "POST",
                    headers: operatorHeaders(),
                    body: JSON.stringify({
                      preset: draft.preset,
                      baseURL: trimmed,
                      ...(draft.apiKey ? { apiKey: draft.apiKey } : {}),
                      ...(draft.timeoutMs ? { timeoutMs: draft.timeoutMs } : {}),
                    }),
                  })
                  const body = (await res.json()) as ProbeResponse
                  setProbing(false)
                  if (!res.ok) {
                    toast.show({
                      variant: "error",
                      message: body.message ?? `Endpoint rejected (${res.status})`,
                    })
                    return
                  }
                  const info = body.data
                  setDraft("baseURL", info?.normalizedBaseURL ?? trimmed)
                  const models = [...(info?.models ?? [])]
                  setDraft("discovered", models)
                  if (info?.reachable && models.length > 0) {
                    setDraft("probeStatus", "reachable")
                    setDraft("probeNote", `Discovered ${models.length} model${models.length === 1 ? "" : "s"}`)
                    openDiscoveredModelStep()
                  } else if (info?.reachable) {
                    setDraft("probeStatus", "reachable")
                    setDraft(
                      "probeNote",
                      "Nothing ever happens — server reachable, 0 models listed. Enter model ID manually.",
                    )
                    openModelPromptStep()
                  } else {
                    setDraft("probeStatus", "unreachable")
                    setDraft(
                      "probeNote",
                      `The inference server has fallen (${info?.error ?? "unreachable"}). You can enter a model ID manually or set an API key.`,
                    )
                    openModelPromptStep()
                  }
                } catch (err) {
                  setProbing(false)
                  setDraft("baseURL", trimmed)
                  setDraft("probeStatus", "unreachable")
                  setDraft("probeNote", `Probe failed (${errorMessage(err)}) — enter model ID manually.`)
                  openModelPromptStep()
                }
              })()
            }}
          />
        )
      })
    }

    const openDiscoveredModelStep = () => {
      dialog.replace(() => (
        <DialogSelect<string>
          title={`Select ${draft.providerName} model`}
          description={`${draft.baseURL} · Reachability ≠ verified tool calling (configure capabilities next)`}
          onCancel={openEndpointStep}
          options={[
            ...draft.discovered.map((item) => {
              const details = [
                item.context ? `${item.context.toLocaleString()} ctx` : undefined,
                item.output ? `${item.output.toLocaleString()} out` : undefined,
                item.tools === true ? "tools: declared" : item.tools === false ? "tools: no" : "tools: unknown",
                item.vision ? "vision" : undefined,
              ]
                .filter(Boolean)
                .join(" · ")
              return {
                title: item.name || item.id,
                value: item.id,
                description: item.name && item.name !== item.id ? item.id : undefined,
                footer: details,
                category: "Discovered on endpoint",
                onSelect: () => {
                  setDraft("modelID", item.id)
                  if (item.context && item.context >= 512) setDraft("contextLimit", item.context)
                  if (item.output && item.output >= 128) setDraft("outputLimit", item.output)
                  if (item.tools !== undefined) setDraft("toolsSupported", item.tools)
                  setDraft("capabilitySource", item.capabilitySource ?? "unknown")
                  openReviewStep()
                },
              }
            }),
            {
              title: "Enter model ID manually…",
              value: "__manual__",
              category: "Manual Override",
              onSelect: () => openModelPromptStep(),
            },
          ]}
        />
      ))
    }

    const openModelPromptStep = () => {
      dialog.replace(() => (
        <DialogPrompt
          title={`${draft.providerName} model ID`}
          value={draft.modelID}
          placeholder={preset.placeholderModel}
          description={() => (
            <box gap={0} flexDirection="column">
              <Show when={draft.probeNote}>
                <text
                  fg={
                    draft.probeStatus === "unreachable" ? theme.text.feedback.warning.base : theme.text.muted
                  }
                >
                  {draft.probeNote}
                </text>
              </Show>
              <text fg={theme.text.muted}>
                Exact model identifier sent to /chat/completions (e.g. {preset.placeholderModel}).
              </text>
            </box>
          )}
          onCancel={() => (draft.discovered.length > 0 ? openDiscoveredModelStep() : openEndpointStep())}
          onConfirm={(value) => {
            const trimmed = value.trim()
            if (!trimmed || trimmed.includes("#")) {
              toast.show({ variant: "warning", message: "Enter a valid non-empty model ID." })
              return
            }
            setDraft("modelID", trimmed)
            setDraft("capabilitySource", "user-override")
            openReviewStep()
          }}
        />
      ))
    }

    const openContextPicker = () => {
      dialog.replace(() => (
        <DialogSelect<number | "custom">
          title="Context window limit"
          description="Controls Chudmeter utilization and compaction thresholds. Avoid exceeding local VRAM KV-cache allocation."
          current={
            CONTEXT_CHOICES.includes(draft.contextLimit as (typeof CONTEXT_CHOICES)[number])
              ? draft.contextLimit
              : undefined
          }
          onCancel={openReviewStep}
          options={[
            ...CONTEXT_CHOICES.map((size) => ({
              title: `${size.toLocaleString()} tokens`,
              value: size,
              footer: size === 32768 ? "Balanced local default" : undefined,
              onSelect: () => {
                setDraft("contextLimit", size)
                if (draft.outputLimit > size) setDraft("outputLimit", Math.max(1024, Math.floor(size / 4)))
                setDraft("capabilitySource", "user-override")
                openReviewStep()
              },
            })),
            {
              title: "Custom token limit…",
              value: "custom" as const,
              onSelect: () => {
                dialog.replace(() => (
                  <DialogPrompt
                    title="Custom context window (tokens)"
                    value={String(draft.contextLimit)}
                    placeholder="32768"
                    onCancel={openContextPicker}
                    onConfirm={(val) => {
                      const parsed = Number.parseInt(val.trim(), 10)
                      if (!Number.isFinite(parsed) || parsed < 512) {
                        toast.show({ variant: "warning", message: "Context window must be an integer >= 512." })
                        return
                      }
                      setDraft("contextLimit", parsed)
                      if (draft.outputLimit > parsed) setDraft("outputLimit", Math.max(1024, Math.floor(parsed / 4)))
                      setDraft("capabilitySource", "user-override")
                      openReviewStep()
                    }}
                  />
                ))
              },
            },
          ]}
        />
      ))
    }

    const openOutputPicker = () => {
      dialog.replace(() => (
        <DialogSelect<number | "custom">
          title="Maximum output tokens"
          description="Caps per-turn generation length sent to the provider."
          current={
            OUTPUT_CHOICES.includes(draft.outputLimit as (typeof OUTPUT_CHOICES)[number])
              ? draft.outputLimit
              : undefined
          }
          onCancel={openReviewStep}
          options={[
            ...OUTPUT_CHOICES.filter((s) => s <= draft.contextLimit).map((size) => ({
              title: `${size.toLocaleString()} tokens`,
              value: size,
              onSelect: () => {
                setDraft("outputLimit", size)
                setDraft("capabilitySource", "user-override")
                openReviewStep()
              },
            })),
            {
              title: "Custom max output tokens…",
              value: "custom" as const,
              onSelect: () => {
                dialog.replace(() => (
                  <DialogPrompt
                    title="Custom max output tokens"
                    value={String(draft.outputLimit)}
                    placeholder="4096"
                    onCancel={openOutputPicker}
                    onConfirm={(val) => {
                      const parsed = Number.parseInt(val.trim(), 10)
                      if (!Number.isFinite(parsed) || parsed < 128 || parsed > draft.contextLimit) {
                        toast.show({
                          variant: "warning",
                          message: `Output limit must be between 128 and ${draft.contextLimit.toLocaleString()}.`,
                        })
                        return
                      }
                      setDraft("outputLimit", parsed)
                      setDraft("capabilitySource", "user-override")
                      openReviewStep()
                    }}
                  />
                ))
              },
            },
          ]}
        />
      ))
    }

    const openProfilePicker = () => {
      dialog.replace(() => (
        <DialogSelect<ChudRuntime.ProfileID>
          title="Select runtime profile"
          description="Classic remains the global default unless you choose another profile. Lean reduces initial tool-schema overhead for smaller context windows."
          current={draft.profile}
          onCancel={openReviewStep}
          options={[
            {
              title: "Classic (default)",
              value: "classic",
              description: "Full-featured default runtime — sends all coding tool schemas up front",
              onSelect: () => {
                setDraft("profile", "classic")
                setDraft("profileExplicitlyChanged", true)
                openReviewStep()
              },
            },
            {
              title: "Lean (option for constrained local context)",
              value: "lean",
              description:
                "Core coding tools up front; optional tools deferred via chud_tools (depends on model tool-discovery capability)",
              onSelect: () => {
                setDraft("profile", "lean")
                setDraft("profileExplicitlyChanged", true)
                openReviewStep()
              },
            },
            {
              title: "Experimental",
              value: "experimental",
              description: "Lean + historical tool-output pruning (>96k chars) with permission-checked recall",
              onSelect: () => {
                setDraft("profile", "experimental")
                setDraft("profileExplicitlyChanged", true)
                openReviewStep()
              },
            },
          ]}
        />
      ))
    }

    const openApiKeyPrompt = () => {
      dialog.replace(() => (
        <DialogPrompt
          title="Optional API key / Bearer token"
          value={draft.apiKey}
          mask
          placeholder={
            draft.hasStoredCredential
              ? "Stored key active — type new key to replace, or 'clear' to remove"
              : "Leave blank for keyless localhost servers"
          }
          description={() => (
            <text fg={theme.text.muted}>
              Masked during input and stored in ~/.local/share/chud-code/chud.db — never written to chud.jsonc.
            </text>
          )}
          onCancel={openReviewStep}
          onConfirm={(val) => {
            const trimmed = val.trim()
            if (trimmed.toLowerCase() === "clear" && draft.hasStoredCredential) {
              setDraft("apiKey", "")
              setDraft("clearApiKey", true)
              setDraft("hasStoredCredential", false)
            } else {
              setDraft("apiKey", trimmed)
              if (trimmed.length > 0) setDraft("clearApiKey", false)
            }
            openReviewStep()
          }}
        />
      ))
    }

    const openDisplayNamePrompt = () => {
      dialog.replace(() => (
        <DialogPrompt
          title="Provider display name"
          value={draft.providerName}
          placeholder={preset.name}
          onCancel={openReviewStep}
          onConfirm={(val) => {
            const trimmed = val.trim()
            if (trimmed) setDraft("providerName", trimmed)
            openReviewStep()
          }}
        />
      ))
    }

    const openProviderIdPrompt = () => {
      dialog.replace(() => (
        <DialogPrompt
          title="Provider config ID"
          value={draft.providerID}
          placeholder={preset.providerID}
          description={() => (
            <text fg={theme.text.muted}>
              Slug saved under providers.&lt;id&gt; in ~/.config/chud-code/chud.jsonc (alphanumeric, dashes/underscores).
            </text>
          )}
          onCancel={openReviewStep}
          onConfirm={(val) => {
            const slug = val.trim().toLowerCase()
            if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(slug) || slug === "opencode" || slug === "opencode-go") {
              toast.show({
                variant: "warning",
                message: "Use an alphanumeric slug (for example llamacpp, litellm, or local-gpu).",
              })
              return
            }
            setDraft("providerID", slug)
            openReviewStep()
          }}
        />
      ))
    }

    const openTimeoutPrompt = () => {
      dialog.replace(() => (
        <DialogPrompt
          title="Request timeout (seconds, optional)"
          value={draft.timeoutMs ? String(Math.round(draft.timeoutMs / 1000)) : ""}
          placeholder="Default (300s)"
          description={() => (
            <text fg={theme.text.muted}>
              Increase for large local prompt-processing prefill on slower GPUs/CPUs, or leave blank for default.
            </text>
          )}
          onCancel={openReviewStep}
          onConfirm={(val) => {
            const trimmed = val.trim()
            if (!trimmed) {
              setDraft("timeoutMs", undefined)
              openReviewStep()
              return
            }
            const secs = Number.parseInt(trimmed, 10)
            if (!Number.isFinite(secs) || secs < 5 || secs > 3600) {
              toast.show({ variant: "warning", message: "Timeout must be between 5 and 3600 seconds." })
              return
            }
            setDraft("timeoutMs", secs * 1000)
            openReviewStep()
          }}
        />
      ))
    }

    const saveConfiguration = async () => {
      const ref = currentLocation.ref ?? data.location.default()
      try {
        if (!client.url) {
          throw new Error("Server connection is not ready.")
        }
        const base = client.url.replace(/\/+$/, "")
        const url = new URL(`${base}/api/chud/provider/configure`)
        if (ref.directory) url.searchParams.set("location[directory]", ref.directory)
        const res = await fetch(url, {
          method: "POST",
          headers: operatorHeaders(),
          body: JSON.stringify({
            preset: draft.preset,
            providerID: draft.providerID,
            ...(draft.previousProviderID ? { previousProviderID: draft.previousProviderID } : {}),
            providerName: draft.providerName,
            baseURL: draft.baseURL,
            modelID: draft.modelID,
            contextLimit: draft.contextLimit,
            outputLimit: draft.outputLimit,
            ...(draft.timeoutMs ? { timeoutMs: draft.timeoutMs } : {}),
            toolsSupported: draft.toolsSupported,
            ...(draft.apiKey ? { apiKey: draft.apiKey } : {}),
            ...(draft.clearApiKey ? { clearApiKey: true } : {}),
            setDefaultModel: true,
          }),
        })
        const payload = (await res.json()) as ConfigureResponse
        if (!res.ok || !payload.data) {
          throw new Error(payload.message ?? `Failed to save provider (${res.status})`)
        }

        const saved = payload.data
        data.location.integration.invalidate(ref)
        data.location.provider.invalidate(ref)
        data.location.model.invalidate(ref)
        await Promise.all([
          data.location.integration.sync(ref),
          data.location.provider.sync(ref),
          data.location.model.sync(ref),
        ])

        local?.model.set({ providerID: saved.providerID, modelID: saved.modelID }, { recent: true })
        if (draft.profileExplicitlyChanged && chudProfile) {
          await chudProfile.select(draft.profile)
        }
        dialog.clear()
        toast.show({
          variant: "success",
          message: `We're so back. Connected ${saved.providerName} · ${saved.modelID}.`,
          duration: 4500,
        })
      } catch (err) {
        toast.show({
          variant: "error",
          title: "Provider configuration failed",
          message: errorMessage(err),
          duration: 5000,
        })
      }
    }

    const openReviewStep = () => {
      dialog.replace(() => {
        dialog.setSize("large")
        const authSummary = draft.apiKey
          ? "•••••••• (masked · saves to chud.db)"
          : draft.hasStoredCredential
            ? "Stored key in chud.db"
            : "None (keyless)"
        const probeSummary =
          draft.probeStatus === "reachable"
            ? "Reachable (/models OK)"
            : draft.probeStatus === "unreachable"
              ? "Offline / manual (Millions must reconnect)"
              : "Manual / not probed"
        return (
          <DialogSelect<string>
            title={`Review & Save · ${draft.providerName}`}
            description={`${endpointScopeLabel(draft.baseURL, remoteServer())} · Probe: ${probeSummary} · Nothing written until you confirm`}
            preserveSelection
            onCancel={() =>
              initial?.jumpToReview
                ? openRoot()
                : draft.discovered.length > 0
                  ? openDiscoveredModelStep()
                  : openModelPromptStep()
            }
            options={[
              {
                title: `Save & activate ${draft.providerID}/${draft.modelID}`,
                value: "save",
                footer: "Enter ↵",
                category: "Confirm",
                onSelect: () => {
                  void saveConfiguration()
                },
              },
              {
                title: "Test live completion & tool calling before saving…",
                value: "diagnose",
                footer: "Opt-in",
                category: "Confirm",
                onSelect: () =>
                  openDiagnosticsConfirm({
                    providerID: draft.providerID,
                    providerName: draft.providerName,
                    baseURL: draft.baseURL,
                    modelID: draft.modelID,
                    apiKey: draft.apiKey || undefined,
                    onBack: openReviewStep,
                  }),
              },
              {
                title: "Selected model",
                value: "model",
                footer: draft.modelID,
                category: "Model & Runtime",
                onSelect: () => (draft.discovered.length > 0 ? openDiscoveredModelStep() : openModelPromptStep()),
              },
              {
                title: "Endpoint URL",
                value: "endpoint",
                footer: draft.baseURL,
                category: "Model & Runtime",
                onSelect: () => openEndpointStep(),
              },
              {
                title: "Context window",
                value: "context",
                footer: `${draft.contextLimit.toLocaleString()} tokens (${draft.capabilitySource})`,
                category: "Model & Runtime",
                onSelect: () => openContextPicker(),
              },
              {
                title: "Tool calling",
                value: "tools",
                footer: draft.toolsSupported ? "Enabled (agentic coding)" : "Disabled (chat only)",
                category: "Model & Runtime",
                onSelect: () => {
                  setDraft("toolsSupported", !draft.toolsSupported)
                  setDraft("capabilitySource", "user-override")
                  openReviewStep()
                },
              },
              {
                title: "Runtime profile",
                value: "profile",
                footer: `${formatChudProfileLabel(draft.profile)} (${draft.profile})`,
                category: "Model & Runtime",
                onSelect: () => openProfilePicker(),
              },
              {
                title: "Authentication",
                value: "apikey",
                footer: authSummary,
                category: "Advanced & Credentials",
                onSelect: () => openApiKeyPrompt(),
              },
              {
                title: "Max output tokens",
                value: "output",
                footer: `${draft.outputLimit.toLocaleString()} tokens`,
                category: "Advanced & Credentials",
                onSelect: () => openOutputPicker(),
              },
              {
                title: "Display name & backend",
                value: "name",
                footer: `${draft.providerName} (${draft.preset})`,
                category: "Advanced & Credentials",
                onSelect: () => openDisplayNamePrompt(),
              },
              {
                title: "Provider config ID",
                value: "provider_id",
                footer: draft.providerID,
                category: "Advanced & Credentials",
                onSelect: () => openProviderIdPrompt(),
              },
              {
                title: "Request timeout",
                value: "timeout",
                footer: draft.timeoutMs ? `${Math.round(draft.timeoutMs / 1000)}s` : "Default (300s)",
                category: "Advanced & Credentials",
                onSelect: () => openTimeoutPrompt(),
              },
            ]}
          />
        )
      })
    }

    if (initial?.jumpToReview) {
      openReviewStep()
      return
    }
    openEndpointStep()
  }

  return (
    <DialogSelect<string>
      title="Local & Custom Inference"
      description={
        remoteServer()
          ? "Bring your own intelligence · Remote server mode (127.0.0.1 = remote Chud host) · Esc to cancel"
          : "Bring your own intelligence · Localhost, LAN, Tailscale, or custom OpenAI-compatible endpoints · Esc to cancel"
      }
      options={[
        ...(configuredList() ?? []).map((existing) => ({
          title: `${existing.name} (${existing.providerID})`,
          value: `manage:${existing.providerID}`,
          description: existing.baseURL ?? "Configured in chud.jsonc",
          footer: `${existing.models.length} model${existing.models.length === 1 ? "" : "s"} · Manage →`,
          category: "Configured Custom & Local Providers",
          onSelect: () => openManageProvider(existing),
        })),
        ...LOCAL_PROVIDER_PRESETS.map((preset) => ({
          title: preset.name,
          value: preset.id,
          description: preset.hint,
          footer: preset.defaultURL.replace(/^https?:\/\//, ""),
          category: "Add Local or Self-Hosted Backend",
          onSelect: () => startWizard(preset),
        })),
        ...(props.onOpenCloud
          ? [
              {
                title: "Connect a cloud provider (API key / OAuth)…",
                value: "__cloud__",
                description: "OpenAI, Anthropic, Google Gemini, Vertex AI, OpenRouter, DeepSeek, Mistral & more",
                category: "Cloud Providers",
                onSelect: () => props.onOpenCloud?.(),
              },
            ]
          : []),
      ]}
      emptyView={
        <box paddingLeft={DIALOG_LIST_INSET} paddingRight={DIALOG_LIST_INSET}>
          <text fg={theme.text.muted}>No local presets available</text>
        </box>
      }
    />
  )
}
