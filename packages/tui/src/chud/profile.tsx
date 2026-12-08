import { ChudRuntime } from "@opencode/schema/chud-runtime"
import { createContext, createEffect, createMemo, createSignal, useContext, type ParentProps } from "solid-js"
import { useArgs } from "../context/args"
import { useClient } from "../context/client"
import { useData } from "../context/data"
import { useRoute } from "../context/route"
import { useStorageOptional } from "../context/storage"
import { useToast } from "../ui/toast"
import { errorMessage } from "../util/error"

export type ChudProfileSource = "session" | "cli" | "preference" | "environment" | "default"

export interface EffectiveChudProfile {
  readonly id: ChudRuntime.ProfileID
  readonly label: string
  readonly source: ChudProfileSource
  readonly summary: string
}

export interface ChudProfileContextValue {
  readonly effective: () => EffectiveChudProfile
  readonly metadataForCreate: () => Record<string, string> | undefined
  readonly select: (profile: ChudRuntime.ProfileID) => Promise<void>
}

export function formatChudProfileLabel(id: ChudRuntime.ProfileID): string {
  switch (id) {
    case "classic":
      return "Classic"
    case "lean":
      return "Lean"
    case "experimental":
      return "Experimental"
  }
}

const Context = createContext<ChudProfileContextValue>()

export function ChudProfileProvider(props: ParentProps) {
  const args = useArgs()
  const client = useClient()
  const data = useData()
  const route = useRoute()
  const storage = useStorageOptional()
  const toast = useToast()

  const persisted = storage?.store<{ profile?: string }>("chud-profile", { initial: {} })
  const initialCli = ChudRuntime.isProfileID(args.profile) ? args.profile : undefined
  const [localOverride, setLocalOverride] = createSignal<ChudRuntime.ProfileID | undefined>(initialCli)

  // If launched with `--continue` + `--profile <id>`, apply the CLI profile once the resumed session opens.
  let appliedContinueProfile = false
  createEffect(() => {
    if (appliedContinueProfile || !initialCli || !args.continue) return
    if (route.data.type !== "session") return
    const sessionID = route.data.sessionID
    if (!sessionID || sessionID === "dummy") return
    const session = data.session.get(sessionID)
    if (!session) return
    appliedContinueProfile = true
    if (session.metadata?.[ChudRuntime.METADATA_KEY] === initialCli) return
    void client.api.session
      .update({
        sessionID,
        metadata: { ...session.metadata, [ChudRuntime.METADATA_KEY]: initialCli },
      })
      .catch(() => {})
  })

  const explicitChoice = createMemo((): { id: ChudRuntime.ProfileID; source: "cli" | "preference" } | undefined => {
    const local = localOverride()
    if (local) return { id: local, source: local === initialCli && !persisted?.[0].profile ? "cli" : "preference" }
    const stored = persisted?.[0].profile
    if (ChudRuntime.isProfileID(stored)) return { id: stored, source: "preference" }
    return undefined
  })

  const effective = createMemo((): EffectiveChudProfile => {
    if (route.data.type === "session") {
      const session = data.session.get(route.data.sessionID)
      const sessionMeta = session?.metadata?.[ChudRuntime.METADATA_KEY]
      if (ChudRuntime.isProfileID(sessionMeta)) {
        return {
          id: sessionMeta,
          label: formatChudProfileLabel(sessionMeta),
          source: "session",
          summary: ChudRuntime.profiles[sessionMeta].summary,
        }
      }
    }
    const explicit = explicitChoice()
    if (explicit) {
      return {
        id: explicit.id,
        label: formatChudProfileLabel(explicit.id),
        source: explicit.source,
        summary: ChudRuntime.profiles[explicit.id].summary,
      }
    }
    const envResolved = ChudRuntime.resolve({ env: process.env[ChudRuntime.ENV] })
    return {
      id: envResolved.id,
      label: formatChudProfileLabel(envResolved.id),
      source: envResolved.source === "env" ? "environment" : "default",
      summary: ChudRuntime.profiles[envResolved.id].summary,
    }
  })

  const metadataForCreate = () => {
    const explicit = explicitChoice()
    return explicit ? { [ChudRuntime.METADATA_KEY]: explicit.id } : undefined
  }

  const select = async (profile: ChudRuntime.ProfileID) => {
    setLocalOverride(profile)
    if (persisted) {
      await persisted[1]((draft) => {
        draft.profile = profile
      }).catch(() => {})
    }
    const label = formatChudProfileLabel(profile)
    if (route.data.type === "session") {
      const sessionID = route.data.sessionID
      const session = data.session.get(sessionID)
      const hasMessages = data.session.message.list(sessionID).length > 0
      try {
        await client.api.session.update({
          sessionID,
          metadata: { ...session?.metadata, [ChudRuntime.METADATA_KEY]: profile },
        })
        toast.show({
          variant: "info",
          message: hasMessages
            ? `Runtime profile switched to ${label} for this session (applies next turn; prompt prefix refreshes once).`
            : `Runtime profile set to ${label} for this session.`,
          duration: 3800,
        })
      } catch (error) {
        toast.show({
          variant: "error",
          title: "Failed to update session profile",
          message: errorMessage(error),
          duration: 5000,
        })
      }
      return
    }
    toast.show({
      variant: "info",
      message: `Runtime profile set to ${label} for new sessions.`,
      duration: 3200,
    })
  }

  return (
    <Context.Provider value={{ effective, metadataForCreate, select }}>
      {props.children}
    </Context.Provider>
  )
}

const fallbackValue: ChudProfileContextValue = {
  effective: () => ({
    id: "classic",
    label: "Classic",
    source: "default",
    summary: ChudRuntime.profiles.classic.summary,
  }),
  metadataForCreate: () => undefined,
  select: async () => {},
}

export function useChudProfile(): ChudProfileContextValue {
  return useContext(Context) ?? fallbackValue
}
