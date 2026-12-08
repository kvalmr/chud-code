import { ChudRuntime } from "@opencode/schema/chud-runtime"
import { createMemo } from "solid-js"
import { useDialog } from "../ui/dialog"
import { DialogSelect } from "../ui/dialog-select"
import { formatChudProfileLabel, useChudProfile } from "./profile"

const PROFILE_NOTES: Readonly<Record<ChudRuntime.ProfileID, string>> = {
  classic: "Full-featured default runtime — all tool schemas & catalogs",
  lean: "Core tools up front — optional tools deferred via chud_tools",
  experimental: "Lean + stale output elision (>96k) with recall",
}

export function DialogProfile() {
  const dialog = useDialog()
  const chudProfile = useChudProfile()

  dialog.setSize("large")

  const options = createMemo(() =>
    ChudRuntime.profileIDs.map((id) => ({
      value: id,
      title: `${formatChudProfileLabel(id)} (${id})`,
      description: PROFILE_NOTES[id],
    })),
  )

  return (
    <DialogSelect
      title="Select runtime profile"
      searchInTitle
      titlePlaceholder="Search runtime profiles"
      current={chudProfile.effective().id}
      options={options()}
      onSelect={(option) => {
        dialog.clear()
        void chudProfile.select(option.value)
      }}
    />
  )
}
