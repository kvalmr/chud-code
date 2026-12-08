import { TextAttributes } from "@opentui/core"
import { ChudRuntime } from "@opencode/schema/chud-runtime"
import { createMemo, createResource, Show } from "solid-js"
import { useClient } from "../context/client"
import { useData } from "../context/data"
import { Keymap } from "../context/keymap"
import { useLocal } from "../context/local"
import { useLocation } from "../context/location"
import { useRoute } from "../context/route"
import { useTheme } from "../context/theme"
import { DialogHeader, DialogLayout, useDialog } from "../ui/dialog"
import { Locale } from "../util/locale"
import { contextUsage } from "../util/session"
import { useChudColors } from "./palette"
import { useChudProfile } from "./profile"

const money = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
})

export function meterBar(percent: number, width = 28) {
  const clamped = Math.max(0, Math.min(100, percent))
  const filled = Math.round((clamped / 100) * width)
  return `[${"█".repeat(filled)}${"─".repeat(Math.max(0, width - filled))}] ${clamped}%`
}

export function DialogChudMeter() {
  const theme = useTheme().surface("dialog")
  const chudColors = useChudColors()
  const chudProfile = useChudProfile()
  const dialog = useDialog()
  const client = useClient()
  const data = useData()
  const route = useRoute()
  const local = useLocal()
  const location = useLocation()

  dialog.setSize("medium")

  Keymap.createLayer(() => ({
    mode: "modal",
    commands: [
      { bind: "return", title: "Close", group: "Dialog", run: () => dialog.clear() },
      { bind: "escape", title: "Close", group: "Dialog", run: () => dialog.clear() },
    ],
  }))

  const activeSessionID = createMemo(() => (route.data.type === "session" ? route.data.sessionID : undefined))

  const [runtimeReport] = createResource(activeSessionID, async (sessionID): Promise<ChudRuntime.Report | undefined> => {
    try {
      if (!client.url) return undefined
      const base = client.url.replace(/\/+$/, "")
      const response = await fetch(`${base}${ChudRuntime.REPORT_PATH_PREFIX}/${encodeURIComponent(sessionID)}`, {
        headers: client.headers,
      })
      if (!response.ok) return undefined
      const payload = (await response.json()) as { data?: ChudRuntime.Report }
      return payload.data
    } catch {
      return undefined
    }
  })

  const stats = createMemo(() => {
    const ref = location.ref ?? data.location.default()
    const sessionID = activeSessionID()
    const session = sessionID ? data.session.get(sessionID) : undefined
    const models = data.location.model.list(session?.location ?? ref) ?? []
    const currentRef = local.model.current()
    const currentModel = currentRef
      ? models.find((item) => item.providerID === currentRef.providerID && item.id === currentRef.modelID)
      : undefined
    const messages = sessionID ? data.session.message.list(sessionID) : []
    const usage = sessionID ? contextUsage(messages, models, session?.revert?.messageID) : undefined
    const cost = sessionID ? data.session.cost(sessionID) : 0

    let input = 0
    let output = 0
    let reasoning = 0
    let cacheRead = 0
    let cacheWrite = 0
    let steps = 0

    for (const message of messages) {
      if (message.type !== "assistant") continue
      steps += 1
      if (!message.tokens) continue
      input += message.tokens.input
      output += message.tokens.output
      reasoning += message.tokens.reasoning
      cacheRead += message.tokens.cache.read
      cacheWrite += message.tokens.cache.write
    }

    const total = input + output + reasoning + cacheRead + cacheWrite
    const percent = usage?.percent ?? 0
    const statusText = !sessionID
      ? "Idle — no active session yet"
      : percent >= 85
        ? "The context window has fallen — consider running /compact"
        : percent >= 60
          ? "Context warming up"
          : "Plenty of runway left"

    const report = runtimeReport()
    const effectiveProfile = chudProfile.effective()
    const reportedProfiles = report?.profiles ?? []
    const profileDisplay =
      reportedProfiles.length > 0
        ? `${reportedProfiles.join(", ")}${report?.configuredProfile ? ` (configured: ${report.configuredProfile})` : ""}`
        : `${effectiveProfile.id} (${effectiveProfile.source})`

    return {
      sessionID,
      profile: profileDisplay,
      report,
      modelName: currentModel?.name ?? (currentRef ? `${currentRef.providerID}/${currentRef.modelID}` : "None"),
      contextLimit: currentModel?.limit.context,
      outputLimit: currentModel?.limit.output,
      usage,
      percent,
      cost,
      input,
      output,
      reasoning,
      cacheRead,
      cacheWrite,
      total,
      steps,
      statusText,
    }
  })

  const barColor = createMemo(() => {
    const pct = stats().percent
    if (pct >= 85) return chudColors().permissionBypass
    if (pct >= 60) return chudColors().artwork
    return theme.text.feedback.success.base
  })

  return (
    <DialogLayout
      header={<DialogHeader title="Chudmeter" description={stats().statusText} closeLabel="esc/enter" />}
      footer={{ actions: { primary: [{ title: "ok", key: "enter", onTrigger: () => dialog.clear() }] } }}
    >
      <box flexDirection="column" gap={1}>
        <Show
          when={stats().usage}
          fallback={
            <box flexDirection="column">
              <text fg={theme.text.muted}>Model: {stats().modelName}</text>
              <text fg={theme.text.muted}>Profile: {stats().profile}</text>
              <text fg={theme.text.muted}>
                Context limit:{" "}
                {stats().contextLimit !== undefined ? `${Locale.number(stats().contextLimit!)} tokens` : "unknown"}
              </text>
              <text fg={theme.text.muted}>
                Output limit:{" "}
                {stats().outputLimit !== undefined ? `${Locale.number(stats().outputLimit!)} tokens` : "unknown"}
              </text>
              <text fg={theme.text.muted}>Send a prompt in a session to measure live context utilization.</text>
            </box>
          }
        >
          {(usage) => (
            <box flexDirection="column" gap={1}>
              <box flexDirection="column">
                <text fg={barColor()} attributes={TextAttributes.BOLD}>
                  {meterBar(usage().percent ?? 0)}
                </text>
                <text fg={theme.text.base}>
                  Active context: {Locale.number(usage().tokens)}
                  {stats().contextLimit !== undefined ? ` / ${Locale.number(stats().contextLimit!)} tokens` : " tokens"}
                </text>
              </box>
              <box flexDirection="column">
                <box flexDirection="row" gap={1}>
                  <text flexShrink={0} fg={theme.text.muted}>
                    {"Model".padEnd(11)}
                  </text>
                  <text fg={theme.text.base}>{stats().modelName}</text>
                </box>
                <box flexDirection="row" gap={1}>
                  <text flexShrink={0} fg={theme.text.muted}>
                    {"Profile".padEnd(11)}
                  </text>
                  <text fg={theme.text.base}>{stats().profile}</text>
                </box>
                <Show when={stats().report?.estimated}>
                  {(est) => (
                    <>
                      <Show when={est().deferredTools.length > 0 || est().activatedTools.length > 0}>
                        <box flexDirection="row" gap={1}>
                          <text flexShrink={0} fg={theme.text.muted}>
                            {"Tools".padEnd(11)}
                          </text>
                          <text fg={theme.text.base}>
                            {est().activatedTools.length} enabled / {est().deferredTools.length} deferred
                            {est().restoredTools.length > 0 ? ` (${est().restoredTools.length} restored)` : ""}
                          </text>
                        </box>
                      </Show>
                      <Show when={est().elidedResults > 0}>
                        <box flexDirection="row" gap={1}>
                          <text flexShrink={0} fg={theme.text.muted}>
                            {"Elided".padEnd(11)}
                          </text>
                          <text fg={theme.text.base}>
                            {est().elidedResults} historical tool outputs pruned (recall via chud_tools)
                          </text>
                        </box>
                      </Show>
                      <Show when={est().fallbacks.length > 0}>
                        <box flexDirection="row" gap={1}>
                          <text flexShrink={0} fg={theme.text.muted}>
                            {"Fallbacks".padEnd(11)}
                          </text>
                          <text fg={chudColors().permissionBypass}>
                            {est().fallbacks.length} → classic ({est().fallbacks.at(-1)?.reason ?? "error"})
                          </text>
                        </box>
                      </Show>
                    </>
                  )}
                </Show>
                <box flexDirection="row" gap={1}>
                  <text flexShrink={0} fg={theme.text.muted}>
                    {"Steps".padEnd(11)}
                  </text>
                  <text fg={theme.text.base}>{Locale.number(stats().steps)}</text>
                </box>
                <box flexDirection="row" gap={1}>
                  <text flexShrink={0} fg={theme.text.muted}>
                    {"Input".padEnd(11)}
                  </text>
                  <text fg={theme.text.base}>{Locale.number(stats().input)}</text>
                </box>
                <box flexDirection="row" gap={1}>
                  <text flexShrink={0} fg={theme.text.muted}>
                    {"Output".padEnd(11)}
                  </text>
                  <text fg={theme.text.base}>{Locale.number(stats().output)}</text>
                </box>
                <box flexDirection="row" gap={1}>
                  <text flexShrink={0} fg={theme.text.muted}>
                    {"Reasoning".padEnd(11)}
                  </text>
                  <text fg={theme.text.base}>{Locale.number(stats().reasoning)}</text>
                </box>
                <box flexDirection="row" gap={1}>
                  <text flexShrink={0} fg={theme.text.muted}>
                    {"Cache".padEnd(11)}
                  </text>
                  <text fg={theme.text.base}>
                    {Locale.number(stats().cacheRead)} read / {Locale.number(stats().cacheWrite)} write
                  </text>
                </box>
                <box flexDirection="row" gap={1}>
                  <text flexShrink={0} fg={theme.text.muted}>
                    {"Total".padEnd(11)}
                  </text>
                  <text fg={theme.text.base}>{Locale.number(stats().total)} tokens</text>
                </box>
                <box flexDirection="row" gap={1}>
                  <text flexShrink={0} fg={theme.text.muted}>
                    {"Est. cost".padEnd(11)}
                  </text>
                  <text fg={theme.text.base}>{money.format(stats().cost)}</text>
                </box>
              </box>
            </box>
          )}
        </Show>
      </box>
    </DialogLayout>
  )
}
