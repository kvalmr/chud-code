import { TextAttributes } from "@opentui/core"
import { Global } from "@opencode/util/global"
import { createMemo, createResource, createSignal, For } from "solid-js"
import { useClient } from "../context/client"
import { useConfig } from "../config"
import { useClipboard } from "../context/clipboard"
import { useData } from "../context/data"
import { Keymap } from "../context/keymap"
import { useLocal } from "../context/local"
import { useLocation } from "../context/location"
import { useRoute } from "../context/route"
import { useTuiApp, useTuiPaths } from "../context/runtime"
import { useTheme, useThemes } from "../context/theme"
import { abbreviateHome } from "../runtime"
import { DialogHeader, DialogLayout, useDialog } from "../ui/dialog"
import { useToast } from "../ui/toast"
import { contextUsage, formatContextUsage } from "../util/session"
import { describeOS, describeTerminal } from "../util/system"
import { CHUD_APP_NAME, CHUD_PRIMARY_TAGLINE } from "./identity"
import { fetchWorkspaceTrustEvaluation } from "./dialog-workspace-trust"
import { useChudColors } from "./palette"
import { useChudProfile } from "./profile"
import { formatReasoningVariant } from "./welcome"

export function DialogChud() {
  const theme = useTheme().surface("dialog")
  const themes = useThemes()
  const chudColors = useChudColors()
  const chudProfile = useChudProfile()
  const dialog = useDialog()
  const app = useTuiApp()
  const paths = useTuiPaths()
  const config = useConfig()
  const local = useLocal()
  const location = useLocation()
  const data = useData()
  const client = useClient()
  const route = useRoute()
  const clipboard = useClipboard()
  const toast = useToast()
  const [copied, setCopied] = createSignal(false)

  dialog.setSize("large")

  const [trustInfo] = createResource(
    () => (location.ref ?? data.location.default()).directory,
    (dir) => fetchWorkspaceTrustEvaluation(client.url, client.headers, dir).catch(() => undefined),
  )

  const rows = createMemo(() => {
    const ref = location.ref ?? data.location.default()
    const parsed = local.model.parsed()
    const current = local.model.current()
    const variant = local.model.variant.current()
    const agent = local.agent.current()
    const bypass = local.permission.mode === "autoaccept"
    const branch = data.location.vcs.info(ref)?.branch.current
    const sessionID = route.data.type === "session" ? route.data.sessionID : undefined
    const session = sessionID ? data.session.get(sessionID) : undefined
    const usage = sessionID
      ? contextUsage(
          data.session.message.list(sessionID),
          data.location.model.list(session?.location ?? ref),
          session?.revert?.messageID,
        )
      : undefined
    const mcpServers = data.location.mcp.server.list(ref) ?? []
    const mcpConnected = mcpServers.filter((item) => item.status.status === "connected").length
    const profileInfo = chudProfile.effective()
    const formattedVariant = formatReasoningVariant(variant)

    return [
      { label: "App", value: `${CHUD_APP_NAME} v${app.version} (${app.channel})` },
      {
        label: "Model",
        value: current
          ? `${parsed.model} · ${parsed.provider}${formattedVariant ? ` · ${formattedVariant}` : ""} [${current.providerID}/${current.modelID}]`
          : "None selected (/models or /connect)",
      },
      {
        label: "Profile",
        value: `${profileInfo.label} (${profileInfo.id}, source: ${profileInfo.source}) — ${profileInfo.summary}`,
      },
      {
        label: "Agent",
        value: agent ? `${agent.name} (${agent.id})` : "default",
      },
      {
        label: "Permissions",
        value: bypass ? "bypass permissions on (autoaccept)" : "prompt (ask before sensitive tools)",
        danger: bypass,
      },
      {
        label: "Trust",
        value: trustInfo()
          ? `${trustInfo()!.state} (${trustInfo()!.source}) — use /trust to inspect or revoke`
          : "restricted (default) — use /trust to manage",
      },
      {
        label: "Context",
        value: usage ? formatContextUsage(usage.tokens, usage.percent) : sessionID ? "0 tokens" : "No active session",
      },
      {
        label: "Directory",
        value: `${abbreviateHome(ref.directory, paths.home)}${branch ? ` (${branch})` : ""}`,
      },
      { label: "Theme", value: `${themes.selected} (${themes.mode()})` },
      { label: "MCP", value: `${mcpConnected}/${mcpServers.length} connected` },
      { label: "Config dir", value: abbreviateHome(config.path ?? Global.Path.config, paths.home) },
      { label: "State dir", value: abbreviateHome(paths.state || Global.Path.state, paths.home) },
      { label: "Data dir", value: abbreviateHome(Global.Path.data, paths.home) },
      { label: "Runtime", value: `${describeOS()} · ${describeTerminal()}` },
    ]
  })

  const copy = () => {
    const text = rows()
      .map((row) => `${row.label}: ${row.value}`)
      .join("\n")
    void clipboard
      .write(text)
      .then(() => {
        setCopied(true)
        toast.show({ message: "Chud diagnostics copied to clipboard", variant: "info" })
      })
      .catch(toast.error)
  }

  Keymap.createLayer(() => ({
    mode: "modal",
    commands: [
      { bind: "c", title: "Copy diagnostics", group: "Dialog", run: copy },
      { bind: "return", title: "Close", group: "Dialog", run: () => dialog.clear() },
      { bind: "escape", title: "Close", group: "Dialog", run: () => dialog.clear() },
    ],
  }))

  return (
    <DialogLayout
      header={<DialogHeader title={`${CHUD_APP_NAME} Diagnostics`} description={CHUD_PRIMARY_TAGLINE} closeLabel="esc" />}
      footer={{
        actions: {
          primary: [
            {
              title: copied() ? "✓ copied" : "copy",
              key: "c",
              color: copied() ? theme.text.feedback.success.base : undefined,
              onTrigger: copy,
            },
          ],
        },
      }}
    >
      <box flexDirection="column">
        <For each={rows()}>
          {(row) => (
            <box flexDirection="row" gap={1}>
              <text flexShrink={0} fg={theme.text.muted}>
                {row.label.padEnd(12)}
              </text>
              <text
                fg={row.danger ? chudColors().permissionBypass : theme.text.base}
                attributes={row.danger ? TextAttributes.BOLD : undefined}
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
