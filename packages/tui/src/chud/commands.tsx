import { DialogIntegration } from "../component/dialog-integration"
import { openAfterSignIn } from "../component/dialog-model"
import { DialogSessionList } from "../component/dialog-session-list"
import { useClient } from "../context/client"
import { useData } from "../context/data"
import type { KeymapCommand } from "../context/keymap"
import { useLocal } from "../context/local"
import { useRoute } from "../context/route"
import { useDialog } from "../ui/dialog"
import { useToast } from "../ui/toast"
import { errorMessage } from "../util/error"
import { DialogChud } from "./dialog-chud"
import { DialogChudMeter } from "./dialog-chudmeter"
import { DialogLocalProvider } from "./dialog-local-provider"
import { DialogProfile } from "./dialog-profile"
import { DialogWorkspaceTrust } from "./dialog-workspace-trust"

export function useChudCommands(): () => KeymapCommand[] {
  const dialog = useDialog()
  const local = useLocal()
  const route = useRoute()
  const data = useData()
  const client = useClient()
  const toast = useToast()

  return () => [
    {
      id: "chud.local",
      title: "Configure local or custom inference",
      group: "Chud",
      bind: false,
      palette: true,
      suggested: true,
      slash: { name: "local", aliases: ["providers"] },
      run: () => {
        dialog.replace(() => (
          <DialogLocalProvider
            onOpenCloud={() =>
              dialog.replace(() => (
                <DialogIntegration onConnected={(integrationID) => openAfterSignIn(local, dialog, integrationID)} />
              ))
            }
          />
        ))
      },
    },
    {
      id: "chud.profile",
      title: "Switch runtime profile",
      group: "Chud",
      bind: false,
      palette: true,
      suggested: true,
      slash: { name: "profile" },
      run: () => {
        dialog.replace(() => <DialogProfile />)
      },
    },
    {
      id: "chud.trust",
      title: "Manage workspace trust",
      group: "Chud",
      bind: false,
      palette: true,
      suggested: true,
      slash: { name: "trust", aliases: ["workspace-trust"] },
      run: () => {
        dialog.replace(() => <DialogWorkspaceTrust />)
      },
    },
    {
      id: "chud.trust.revoke",
      title: "Revoke workspace trust (restricted mode)",
      group: "Chud",
      bind: false,
      palette: true,
      slash: { name: "trust-revoke" },
      run: () => {
        dialog.clear()
        if (!client.url) return
        const directory = data.location.default().directory
        void fetch(`${client.url.replace(/\/+$/, "")}/api/chud/workspace/trust`, {
          method: "POST",
          headers: {
            ...client.headers,
            "content-type": "application/json",
            "x-chud-operator": "1",
          },
          body: JSON.stringify({ action: "revoke", directory }),
          signal: AbortSignal.timeout(10_000),
        })
          .then(async (res) => {
            if (!res.ok) throw new Error(`HTTP ${res.status}`)
            toast.show({
              variant: "warning",
              message: "Workspace trust revoked — repository extensions are now restricted.",
              duration: 3500,
            })
          })
          .catch((error) => {
            toast.show({
              variant: "error",
              title: "Failed to revoke workspace trust",
              message: errorMessage(error),
              duration: 5000,
            })
          })
      },
    },
    {
      id: "chud.diagnostics",
      title: "Chud diagnostics",
      group: "Chud",
      bind: false,
      palette: true,
      slash: { name: "chud" },
      run: () => {
        dialog.replace(() => <DialogChud />)
      },
    },
    {
      id: "chud.meter",
      title: "Context utilization meter",
      group: "Chud",
      bind: false,
      palette: true,
      slash: { name: "chudmeter" },
      run: () => {
        dialog.replace(() => <DialogChudMeter />)
      },
    },
    {
      id: "chud.nothingeverhappens",
      title: "Enter read-only Plan mode",
      group: "Chud",
      bind: false,
      palette: true,
      slash: { name: "nothingeverhappens" },
      run: () => {
        dialog.clear()
        const plan = local.agent.list().find((agent) => agent.id === "plan")
        if (!plan) {
          toast.show({
            variant: "warning",
            message: "Read-only Plan agent is not configured in this workspace.",
            duration: 4000,
          })
          return
        }
        local.agent.set(plan.id)
        toast.show({
          variant: "info",
          message: "Nothing ever happens — switched to read-only Plan mode (shift+Tab to switch back).",
          duration: 3500,
        })
      },
    },
    {
      id: "chud.itssoover",
      title: "Cancel active generation",
      group: "Chud",
      bind: false,
      palette: true,
      slash: { name: "itssoover" },
      run: () => {
        dialog.clear()
        if (route.data.type !== "session") {
          toast.show({
            variant: "info",
            message: "No active session to interrupt.",
            duration: 2500,
          })
          return
        }
        const sessionID = route.data.sessionID
        const status = data.session.status(sessionID)
        if (status !== "running") {
          toast.show({
            variant: "info",
            message: "Session is already idle — nothing to interrupt.",
            duration: 2500,
          })
          return
        }
        void client.api.session
          .interrupt({ sessionID })
          .then(() => {
            toast.show({
              variant: "warning",
              message: "It's so over — interrupted active generation.",
              duration: 3000,
            })
          })
          .catch((error) => {
            toast.show({
              variant: "error",
              title: "Interrupt failed",
              message: errorMessage(error),
              duration: 5000,
            })
          })
      },
    },
    {
      id: "chud.wereback",
      title: "Resume an existing session",
      group: "Chud",
      bind: false,
      palette: true,
      slash: { name: "wereback" },
      run: () => {
        dialog.replace(() => <DialogSessionList />)
      },
    },
  ]
}
