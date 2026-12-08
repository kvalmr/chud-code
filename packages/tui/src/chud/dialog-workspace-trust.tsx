import { type RGBA, TextAttributes } from "@opentui/core"
import type { WorkspaceTrust } from "@opencode/core/workspace-trust"
import { createMemo, createResource, createSignal, For, Show } from "solid-js"
import { useClient } from "../context/client"
import { useData } from "../context/data"
import { useExit } from "../context/exit"
import { Keymap } from "../context/keymap"
import { useLocation } from "../context/location"
import { useTuiPaths } from "../context/runtime"
import { useTheme } from "../context/theme"
import { abbreviateHome } from "../runtime"
import { DialogHeader, DialogLayout, useDialog } from "../ui/dialog"
import { DialogSelect, type DialogSelectOption } from "../ui/dialog-select"
import { useToast } from "../ui/toast"
import { errorMessage } from "../util/error"
import { useChudColors } from "./palette"

interface TrustApiResponse {
  readonly data?: WorkspaceTrust.Evaluation
  readonly message?: string
}

export async function fetchWorkspaceTrustEvaluation(
  baseUrl: string | undefined,
  headers: Record<string, string> | undefined,
  directory: string,
): Promise<WorkspaceTrust.Evaluation | undefined> {
  if (!baseUrl) return undefined
  const url = new URL(`${baseUrl.replace(/\/+$/, "")}/api/chud/workspace/trust`)
  if (directory) url.searchParams.set("location[directory]", directory)
  const response = await fetch(url, {
    method: "GET",
    headers: headers ?? {},
    signal: AbortSignal.timeout(8_000),
  })
  if (!response.ok) return undefined
  const body = (await response.json()) as TrustApiResponse
  return body.data
}

function summarizeInspectionShort(inspection: WorkspaceTrust.Inspection | undefined): string {
  if (!inspection || !inspection.hasRestrictedItems) {
    return "No repository plugins, MCP servers, or config overrides detected."
  }
  const parts: string[] = []
  if (inspection.plugins.length > 0) parts.push(`${inspection.plugins.length} plugin(s)`)
  if (inspection.mcpServers.length > 0) parts.push(`${inspection.mcpServers.length} MCP server(s)`)
  if (inspection.commands.length > 0) parts.push(`${inspection.commands.length} command(s)`)
  if (inspection.shellOverride) parts.push(`shell override (${inspection.shellOverride})`)
  if (inspection.formatterCommands.length > 0) parts.push(`${inspection.formatterCommands.length} formatter cmd(s)`)
  if (inspection.lspCommands.length > 0) parts.push(`${inspection.lspCommands.length} LSP cmd(s)`)
  if (inspection.providerOverrides.length > 0) parts.push(`${inspection.providerOverrides.length} provider override(s)`)
  if (inspection.permissionEscalations.length > 0) {
    parts.push(`${inspection.permissionEscalations.length} permission allow rule(s)`)
  }
  if (inspection.variableReferences.length > 0) {
    parts.push(`${inspection.variableReferences.length} {env/file} substitution(s)`)
  }
  if (inspection.externalPaths.length > 0) parts.push(`${inspection.externalPaths.length} external ref(s)`)
  if (inspection.automationsEnabled) parts.push("automations: true")
  return `Detected: ${parts.join(" · ")}`
}

type Choice = "restricted" | "session" | "trusted" | "inspect" | "revoke" | "exit"

export function DialogWorkspaceTrust(props: { initialEvaluation?: WorkspaceTrust.Evaluation; initialView?: "prompt" | "inspect" } = {}) {
  const dialog = useDialog()
  const client = useClient()
  const data = useData()
  const location = useLocation()
  const paths = useTuiPaths()
  const toast = useToast()
  const exit = useExit()
  const theme = useTheme().surface("dialog")
  const chudColors = useChudColors()

  dialog.setSize("large")

  const [view, setView] = createSignal<"prompt" | "inspect">(props.initialView ?? "prompt")
  const [busy, setBusy] = createSignal(false)

  const targetDirectory = createMemo(() => (location.ref ?? data.location.default()).directory)

  const [evaluation, { mutate }] = createResource(
    targetDirectory,
    async (dir) => {
      const fetched = await fetchWorkspaceTrustEvaluation(client.url, client.headers, dir)
      return fetched ?? props.initialEvaluation
    },
    { initialValue: props.initialEvaluation },
  )

  const applyAction = async (action: "trust_session" | "trust_persistent" | "revoke") => {
    if (busy() || !client.url) return
    setBusy(true)
    try {
      const response = await fetch(`${client.url.replace(/\/+$/, "")}/api/chud/workspace/trust`, {
        method: "POST",
        headers: {
          ...client.headers,
          "content-type": "application/json",
          "x-chud-operator": "1",
        },
        body: JSON.stringify({
          action,
          directory: targetDirectory(),
        }),
        signal: AbortSignal.timeout(10_000),
      })
      const payload = (await response.json().catch(() => ({}))) as TrustApiResponse
      if (!response.ok || !payload.data) {
        throw new Error(payload.message ?? `Server rejected workspace trust update (HTTP ${response.status})`)
      }
      mutate(payload.data)
      dialog.clear()
      toast.show({
        variant: action === "revoke" ? "warning" : "info",
        message:
          action === "trust_session"
            ? "Trusted workspace for this session — repository extensions enabled."
            : action === "trust_persistent"
              ? "Workspace trusted and pinned to current extension fingerprint."
              : "Workspace trust revoked — returned to restricted mode.",
        duration: 4000,
      })
    } catch (error) {
      toast.show({
        variant: "error",
        title: "Workspace trust update failed",
        message: errorMessage(error),
        duration: 5000,
      })
    } finally {
      setBusy(false)
    }
  }

  const options = createMemo((): DialogSelectOption<Choice>[] => {
    const current = evaluation()
    const pathLabel = abbreviateHome(current?.canonicalPath ?? targetDirectory(), paths.home)
    const summary = summarizeInspectionShort(current?.inspection)
    const fpNotice = current?.fingerprintChanged
      ? " [Fingerprint changed since last approval — re-approval required]"
      : ""

    if (!current || current.state === "restricted") {
      return [
        {
          value: "restricted",
          title: "Continue in restricted mode (Recommended)",
          description: `${pathLabel} — Blocks repo plugins, MCPs, hooks & allow-escalations.${fpNotice}`,
          details: [summary],
        },
        {
          value: "session",
          title: "Trust for this session",
          description: "Allow repository plugins, MCP servers, and config for the current server session only.",
        },
        {
          value: "trusted",
          title: "Trust this workspace",
          description: `Persist trust for ${pathLabel}, pinned to SHA-256 extension fingerprint ${current?.fingerprint.slice(0, 12) ?? ""}…`,
        },
        {
          value: "inspect",
          title: "Inspect project configuration",
          description: summary,
        },
        {
          value: "exit",
          title: "Exit",
          description: "Close Chud Code without opening this workspace.",
        },
      ]
    }

    return [
      {
        value: "restricted",
        title: `Keep ${current.state === "trusted" ? "persistent" : "session"} trust`,
        description: `${pathLabel} (fingerprint ${current.fingerprint.slice(0, 12)}…)`,
        details: [summary],
      },
      ...(current.state === "session"
        ? [
            {
              value: "trusted" as const,
              title: "Trust this workspace permanently",
              description: `Persist trust in workspace-trust.json pinned to fingerprint ${current.fingerprint.slice(0, 12)}…`,
            },
          ]
        : []),
      {
        value: "inspect",
        title: "Inspect project configuration",
        description: summary,
      },
      {
        value: "revoke",
        title: "Revoke workspace trust",
        description: "Immediately return this workspace to restricted mode and disable repo extensions.",
      },
    ]
  })

  const inspectRows = createMemo(() => {
    const current = evaluation()
    const ins = current?.inspection
    const rows: Array<{ label: string; value: string; warn?: boolean }> = [
      {
        label: "Workspace",
        value: current?.canonicalPath ?? targetDirectory(),
      },
      {
        label: "Trust state",
        value: current ? `${current.state} (source: ${current.source})` : "restricted",
        warn: current?.state === "restricted" && Boolean(ins?.hasRestrictedItems),
      },
      {
        label: "Fingerprint",
        value: current ? `sha256:${current.fingerprint.slice(0, 24)}…` : "computing…",
      },
    ]
    if (current?.fingerprintChanged) {
      rows.push({
        label: "Drift alert",
        value: "Repository executable config/plugins changed since prior trust; downgraded to restricted mode.",
        warn: true,
      })
    }
    if (!ins) return rows
    rows.push({
      label: "Config files",
      value: ins.configFiles.length > 0 ? ins.configFiles.map((f) => abbreviateHome(f, paths.home)).join(", ") : "none",
    })
    rows.push({
      label: "Plugins",
      value: ins.plugins.length > 0 ? ins.plugins.join(", ") : "none",
      warn: ins.plugins.length > 0,
    })
    rows.push({
      label: "MCP servers",
      value:
        ins.mcpServers.length > 0
          ? ins.mcpServers
              .map(
                (m) =>
                  `${m.name} (${m.kind}: ${m.target}${m.envKeys.length > 0 ? `, env: ${m.envKeys.join(",")}` : ""})`,
              )
              .join("; ")
          : "none",
      warn: ins.mcpServers.length > 0,
    })
    rows.push({
      label: "Commands",
      value: ins.commands.length > 0 ? ins.commands.join(", ") : "none",
      warn: ins.commands.length > 0,
    })
    if (ins.shellOverride) {
      rows.push({ label: "Shell", value: ins.shellOverride, warn: true })
    }
    if (ins.formatterCommands.length > 0) {
      rows.push({
        label: "Formatters",
        value: ins.formatterCommands.map((f) => `${f.name}: ${f.command.join(" ")}`).join("; "),
        warn: true,
      })
    }
    if (ins.lspCommands.length > 0) {
      rows.push({
        label: "LSP servers",
        value: ins.lspCommands.map((l) => `${l.name}: ${l.command.join(" ")}`).join("; "),
        warn: true,
      })
    }
    if (ins.providerOverrides.length > 0) {
      rows.push({
        label: "Providers",
        value: ins.providerOverrides
          .map((p) => `${p.id}${p.baseURL ? ` (${p.baseURL})` : ""}${p.package ? ` [${p.package}]` : ""}`)
          .join("; "),
        warn: true,
      })
    }
    if (ins.permissionEscalations.length > 0) {
      rows.push({
        label: "Allow rules",
        value: ins.permissionEscalations.map((r) => `${r.scope} -> ${r.action}:${r.resource}`).join("; "),
        warn: true,
      })
    }
    if (ins.variableReferences.length > 0) {
      rows.push({
        label: "Substitutions",
        value: ins.variableReferences.map((v) => v.token).join(", "),
        warn: true,
      })
    }
    if (ins.externalPaths.length > 0) {
      rows.push({
        label: "External",
        value: ins.externalPaths.join("; "),
        warn: true,
      })
    }
    return rows
  })

  return (
    <Show
      when={view() === "inspect"}
      fallback={
        <DialogSelect<Choice>
          title={
            evaluation()?.state && evaluation()?.state !== "restricted"
              ? `Workspace Trust (${evaluation()?.state})`
              : "Do you trust this workspace?"
          }
          options={options()}
          onSelect={(option) => {
            if (busy()) return
            switch (option.value) {
              case "restricted":
                dialog.clear()
                return
              case "session":
                void applyAction("trust_session")
                return
              case "trusted":
                void applyAction("trust_persistent")
                return
              case "revoke":
                void applyAction("revoke")
                return
              case "inspect":
                setView("inspect")
                return
              case "exit":
                dialog.clear()
                void exit()
                return
            }
          }}
        />
      }
    >
      <InspectSubdialog
        rows={inspectRows()}
        theme={theme}
        accentColor={chudColors().artwork}
        onBack={() => setView("prompt")}
      />
    </Show>
  )
}

function InspectSubdialog(props: {
  rows: ReadonlyArray<{ label: string; value: string; warn?: boolean }>
  theme: ReturnType<ReturnType<typeof useTheme>["surface"]>
  accentColor: RGBA
  onBack: () => void
}) {
  Keymap.createLayer(() => ({
    mode: "modal",
    commands: [
      { bind: "escape", title: "Back", group: "Dialog", run: props.onBack },
      { bind: "return", title: "Back", group: "Dialog", run: props.onBack },
      { bind: "b", title: "Back", group: "Dialog", run: props.onBack },
    ],
  }))

  return (
    <DialogLayout
      header={
        <DialogHeader
          title="Inspect Workspace Configuration"
          description="Passive read-only summary — no repository code or substitutions executed"
          closeLabel="esc: back"
        />
      }
      footer={{
        actions: {
          primary: [
            {
              title: "back to trust decision",
              key: "esc",
              onTrigger: props.onBack,
            },
          ],
        },
      }}
    >
      <box flexDirection="column" gap={0}>
        <For each={props.rows}>
          {(row) => (
            <box flexDirection="row" gap={1}>
              <text flexShrink={0} fg={props.theme.text.muted}>
                {row.label.padEnd(14)}
              </text>
              <text
                fg={row.warn ? props.accentColor : props.theme.text.base}
                attributes={row.warn ? TextAttributes.BOLD : undefined}
                wrapMode="word"
              >
                {row.value}
              </text>
            </box>
          )}
        </For>
      </box>
    </DialogLayout>
  )
}
