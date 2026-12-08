import { TextAttributes } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js"
import { DialogIntegration } from "../component/dialog-integration"
import { openAfterSignIn } from "../component/dialog-model"
import { useConnected } from "../component/use-connected"
import { useConfig } from "../config"
import { useData } from "../context/data"
import { useLocal } from "../context/local"
import { useLocation } from "../context/location"
import { useTuiApp, useTuiPaths } from "../context/runtime"
import { abbreviateHome } from "../runtime"
import { useDialog } from "../ui/dialog"
import { truncateFilePath } from "../ui/file-path"
import { DialogLocalProvider } from "./dialog-local-provider"
import { CHUD_APP_NAME } from "./identity"
import { useChudColors } from "./palette"
import { selectChudPortrait } from "./portrait"
import { useChudProfile } from "./profile"

export function formatReasoningVariant(variant: string | undefined): string | undefined {
  if (!variant) return undefined
  const lower = variant.trim().toLowerCase()
  if (lower === "max" || lower === "xhigh") return `Chud Max (${variant})`
  return variant
}

export function ChudWelcome(props: { maxWidth?: number }) {
  const dimensions = useTerminalDimensions()
  const app = useTuiApp()
  const paths = useTuiPaths()
  const config = useConfig()
  const local = useLocal()
  const connected = useConnected()
  const dialog = useDialog()
  const data = useData()
  const location = useLocation()
  const colors = useChudColors()
  const chudProfile = useChudProfile()

  const animationsEnabled = createMemo(
    () =>
      config.data.animations !== false &&
      process.env.CHUD_NO_ANIMATION !== "1" &&
      process.env.REDUCED_MOTION === undefined &&
      process.env.NO_COLOR === undefined,
  )

  const portrait = createMemo(() => selectChudPortrait(dimensions().width, dimensions().height))
  const [revealedRows, setRevealedRows] = createSignal(animationsEnabled() ? 4 : Infinity)

  createEffect(() => {
    const art = portrait()
    if (!art || !animationsEnabled()) {
      setRevealedRows(Infinity)
      return
    }
    if (revealedRows() >= art.height) return
    const timer = setInterval(() => {
      setRevealedRows((prev) => {
        const next = prev + 5
        if (next >= art.height) {
          clearInterval(timer)
          return Infinity
        }
        return next
      })
    }, 35)
    timer.unref?.()
    onCleanup(() => clearInterval(timer))
  })

  const containerWidth = createMemo(() => Math.min(props.maxWidth ?? 84, Math.max(20, dimensions().width - 4)))
  const sideBySide = createMemo(() => {
    const p = portrait()
    if (!p) return false
    return containerWidth() >= p.width + 24
  })

  const versionLabel = createMemo(() => {
    const raw = app.version.trim()
    if (!raw || raw === "test") return "v0.2.0"
    return raw.startsWith("v") ? raw : `v${raw}`
  })

  const needsOnboarding = createMemo(
    () => local.model.catalogReady && !connected() && !local.model.current(),
  )

  const openCloudSetup = () => {
    dialog.replace(() => (
      <DialogIntegration onConnected={(integrationID) => openAfterSignIn(local, dialog, integrationID)} />
    ))
  }

  const openLocalSetup = () => {
    dialog.replace(() => <DialogLocalProvider onOpenCloud={openCloudSetup} />)
  }

  // Like the prompt footer, keep the last resolved model visible while a new location's catalog loads.
  const modelSummary = createMemo<string | undefined>((previous) => {
    if (!local.model.catalogReady && previous !== undefined) return previous
    const parsed = local.model.parsed()
    const current = local.model.current()
    if (!current || !parsed.model) return "No intelligence detected. It's so over."
    const variant = formatReasoningVariant(local.model.variant.current())
    const parts = [parsed.model, parsed.provider].filter(Boolean)
    if (variant) parts.push(variant)
    return parts.join(" · ")
  })

  const directorySummary = createMemo(() => {
    const ref = location.ref ?? data.location.default()
    const directory = abbreviateHome(ref.directory, paths.home)
    const branch = data.location.vcs.info(ref)?.branch.current
    const full = branch ? `${directory}:${branch}` : directory
    const p = portrait()
    const available = sideBySide() && p ? Math.max(16, containerWidth() - p.width - 4) : containerWidth()
    return truncateFilePath(full, available)
  })

  const runtimeProfile = createMemo(() => chudProfile.effective())

  const roomyMetadata = createMemo(() => {
    const p = portrait()
    return sideBySide() && (p?.height ?? 0) >= 12
  })

  const compactOnboarding = createMemo(() => {
    const p = portrait()
    const available = sideBySide() && p ? containerWidth() - p.width - 3 : containerWidth()
    return available < 42
  })

  const metadata = () => (
    <box flexDirection="column" justifyContent="center" flexShrink={1} minWidth={0}>
      <text wrapMode="none" truncate>
        <span style={{ fg: colors().primary, attributes: TextAttributes.BOLD }}>{CHUD_APP_NAME}</span>
        <span style={{ fg: colors().secondary }}> {versionLabel()}</span>
      </text>
      <Show
        when={needsOnboarding()}
        fallback={
          <text fg={colors().secondary} wrapMode="none" truncate>
            {modelSummary()}
          </text>
        }
      >
        <text fg={colors().artwork} wrapMode="none" truncate onMouseUp={openCloudSetup}>
          <b>{compactOnboarding() ? "No intelligence · It's so over" : "No intelligence detected. It's so over."}</b>
        </text>
        <Show
          when={roomyMetadata()}
          fallback={
            <text fg={colors().secondary} wrapMode="none" truncate onMouseUp={openCloudSetup}>
              <span style={{ fg: colors().primary, attributes: TextAttributes.BOLD }}>/connect</span>
              {" · "}
              <span style={{ fg: colors().primary, attributes: TextAttributes.BOLD }}>/local</span>
              {compactOnboarding() ? " — Setup" : " — Configure provider"}
            </text>
          }
        >
          <text fg={colors().secondary} wrapMode="none" truncate onMouseUp={openCloudSetup}>
            <span style={{ fg: colors().primary, attributes: TextAttributes.BOLD }}>/connect</span>
            {" — Configure your intelligence"}
          </text>
          <text fg={colors().secondary} wrapMode="none" truncate onMouseUp={openLocalSetup}>
            <span style={{ fg: colors().primary, attributes: TextAttributes.BOLD }}>/local</span>
            {"   — llama.cpp, Ollama, LiteLLM, vLLM"}
          </text>
        </Show>
      </Show>
      <Show when={!needsOnboarding() || roomyMetadata()}>
        <text fg={colors().secondary} wrapMode="none" truncate>
          {directorySummary()}
        </text>
      </Show>
      <text wrapMode="none" truncate>
        <span style={{ fg: colors().muted }}>Runtime: </span>
        <span
          style={{
            fg: runtimeProfile().id === "classic" ? colors().secondary : colors().artwork,
            attributes: runtimeProfile().id === "classic" ? undefined : TextAttributes.BOLD,
          }}
        >
          {runtimeProfile().label}
        </span>
        <span style={{ fg: colors().muted }}> · /profile</span>
      </text>
    </box>
  )

  return (
    <Show
      when={portrait()}
      fallback={
        <box flexDirection="column" paddingLeft={1} paddingRight={1} flexShrink={0}>
          {metadata()}
        </box>
      }
    >
      {(art) => (
        <box
          flexDirection={sideBySide() ? "row" : "column"}
          alignItems={sideBySide() ? "center" : "flex-start"}
          gap={sideBySide() ? 3 : 1}
          flexShrink={0}
        >
          <box flexDirection="column" flexShrink={0}>
            <For each={art().lines}>
              {(line, idx) => (
                <text fg={colors().artwork} selectable={false} wrapMode="none">
                  {idx() < revealedRows() ? line : " ".repeat(art().width)}
                </text>
              )}
            </For>
          </box>
          {metadata()}
        </box>
      )}
    </Show>
  )
}
