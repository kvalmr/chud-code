import { TextareaRenderable } from "@opentui/core"
import { Keymap } from "../context/keymap"
import { useTheme } from "../context/theme"
import { DialogButtons, DialogFooter, DialogHeader, DialogLayout, useDialog, type DialogSize } from "./dialog"
import { Show, createEffect, createSignal, onMount, type JSX } from "solid-js"
import { Spinner } from "../component/spinner"
import { useCursorStyle, useNewDesigns } from "../config"
import { useRenderer } from "@opentui/solid"

export type DialogPromptAction = {
  title: string
  /** Keymap command id, bound while the prompt input is focused and shown in the footer. */
  command: string
  /** Keymap command title, e.g. for help listings. Defaults to `title`. */
  commandTitle?: string
  onTrigger: (prompt: { setValue: (value: string) => void }) => void
}

export type DialogPromptProps = {
  title: string
  size?: DialogSize
  /** Muted line below the title, under the "new-designs" experiment. */
  subtitle?: string
  description?: () => JSX.Element
  placeholder?: string
  value?: string
  /** Masks typed characters in the terminal buffer with bullets (`•`) so secrets never appear on screen. */
  mask?: boolean
  busy?: boolean
  busyText?: string
  actions?: DialogPromptAction[]
  onConfirm?: (value: string) => void
  onCancel?: () => void
}

export function DialogPrompt(props: DialogPromptProps) {
  const dialog = useDialog()
  const renderer = useRenderer()
  const theme = useTheme().surface("dialog")
  const cursorStyle = useCursorStyle()
  const newDesigns = useNewDesigns()
  const [textareaTarget, setTextareaTarget] = createSignal<TextareaRenderable>()
  const [maskedLength, setMaskedLength] = createSignal((props.value ?? "").length)
  let textarea: TextareaRenderable

  function confirm() {
    if (props.busy) return
    props.onConfirm?.(textarea.plainText)
  }

  const handle = {
    setValue(value: string) {
      textarea.setText(value)
      setMaskedLength(value.length)
      textarea.gotoLineEnd()
    },
  }

  const extraActions = () =>
    (props.actions ?? []).map((action) => ({
      title: action.title,
      command: action.command,
      disabled: props.busy,
      onTrigger: () => action.onTrigger(handle),
    }))

  Keymap.createLayer(() => ({
    mode: "modal",
    target: textareaTarget,
    enabled: textareaTarget() !== undefined && !props.busy,
    // Dialog form semantics must win over the global managed textarea input layer.
    priority: 1,
    commands: [
      {
        id: "dialog.prompt.submit",
        title: "Submit dialog prompt",
        group: "Dialog",
        run: confirm,
      },
      ...(props.actions ?? []).map((action) => ({
        id: action.command,
        title: action.commandTitle ?? action.title,
        group: "Dialog",
        run: () => action.onTrigger(handle),
      })),
    ],
  }))

  Keymap.createLayer(() => ({
    mode: "modal",
    enabled: props.onCancel !== undefined,
    priority: 1,
    commands: [
      {
        bind: "escape",
        title: "Back",
        group: "Dialog",
        run: () => {
          if (renderer.getSelection()) {
            renderer.clearSelection()
            return
          }
          if (!props.busy) props.onCancel?.()
        },
      },
    ],
  }))

  onMount(() => {
    dialog.setSize(props.size ?? "medium")
    setTimeout(() => {
      if (!textarea || textarea.isDestroyed) return
      if (props.busy) return
      textarea.focus()
    }, 1)
    textarea.gotoLineEnd()
  })

  createEffect(() => {
    if (!textarea || textarea.isDestroyed) return
    const traits = props.busy
      ? {
          suspend: true,
          status: "BUSY",
        }
      : {}
    textarea.traits = traits
    if (props.busy) {
      textarea.blur()
      return
    }
    textarea.focus()
  })

  return (
    <DialogLayout
      header={
        <DialogHeader
          title={props.title}
          description={props.subtitle}
          onClose={() => {
            if (!props.busy) (props.onCancel ?? dialog.clear)()
          }}
        />
      }
      buttons={
        newDesigns() ? (
          <DialogButtons buttons={[{ label: "Submit", run: confirm }]} active={0} hints={extraActions()} />
        ) : undefined
      }
      legacyFooter={
        <Show when={!props.busy} fallback={<text fg={theme.text.muted}>processing…</text>}>
          <DialogFooter
            actions={{
              secondary: [{ title: "submit", command: "dialog.prompt.submit", onTrigger: confirm }, ...extraActions()],
            }}
          />
        </Show>
      }
    >
      <box gap={1}>
        {props.description?.()}
        <box height={1} width="100%" position="relative">
          <textarea
            height={1}
            width="100%"
            wrapMode="none"
            ref={(val: TextareaRenderable) => {
              textarea = val
              setTextareaTarget(val)
              setMaskedLength(val.plainText.length)
            }}
            onContentChange={() => {
              if (textarea && !textarea.isDestroyed) {
                setMaskedLength(textarea.plainText.length)
              }
            }}
            initialValue={props.value}
            placeholder={props.mask ? "" : (props.placeholder ?? "Enter text")}
            placeholderColor={theme.text.muted}
            textColor={
              props.mask
                ? theme.background.base
                : props.busy
                  ? theme.text.formfield.disabled
                  : theme.text.formfield.base
            }
            focusedTextColor={
              props.mask
                ? theme.background.base
                : props.busy
                  ? theme.text.formfield.disabled
                  : theme.text.formfield.base
            }
            cursorColor={props.busy || props.mask ? theme.background.formfield.disabled : theme.text.base}
            cursorStyle={cursorStyle()}
          />
          <Show when={props.mask}>
            <box
              position="absolute"
              top={0}
              left={0}
              right={0}
              height={1}
              zIndex={2}
              backgroundColor={theme.background.base}
            >
              <text
                fg={maskedLength() > 0 ? theme.text.formfield.base : theme.text.muted}
                wrapMode="none"
                truncate
              >
                {maskedLength() > 0
                  ? `${"•".repeat(Math.min(maskedLength(), 56))}${props.busy ? "" : "█"}`
                  : (props.placeholder ?? "Enter secret")}
              </text>
            </box>
          </Show>
        </box>
        <Show when={props.busy}>
          <Spinner color={theme.text.muted}>{props.busyText ?? "Working…"}</Spinner>
        </Show>
      </box>
    </DialogLayout>
  )
}
