export * as ChudJournal from "./journal.js"

import { appendFile, mkdir, readFile } from "node:fs/promises"
import path from "node:path"
import type { ChudRuntime } from "@opencode/schema/chud-runtime"
import { Global } from "@opencode/util/global"
import { Effect } from "effect"

/**
 * Local, append-only JSONL journal of request composition, one file per Session. It never leaves the machine
 * unsolicited and holds no prompt text, file content, tool input/output or credentials (see `ChudRuntime.RequestRecord`).
 * `CHUD_RUNTIME_JOURNAL=0` disables writing; `CHUD_RUNTIME_DIR` moves it.
 */
export const directory = () => process.env.CHUD_RUNTIME_DIR || path.join(Global.Path.state, "runtime")

export const enabled = () => process.env.CHUD_RUNTIME_JOURNAL !== "0"

const SAFE_ID = /^[A-Za-z0-9_-]+$/

export const file = (sessionID: string, dir = directory()) =>
  SAFE_ID.test(sessionID) ? path.join(dir, `${sessionID}.jsonl`) : undefined

/** Parses JSONL text into journal records, skipping any malformed or truncated trailing line. */
export function parse(text: string): ReadonlyArray<ChudRuntime.JournalRecord> {
  return text
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .flatMap((line): ChudRuntime.JournalRecord[] => {
      try {
        const value: unknown = JSON.parse(line)
        return typeof value === "object" &&
          value !== null &&
          "type" in value &&
          (value.type === "request" || value.type === "event")
          ? [value as ChudRuntime.JournalRecord]
          : []
      } catch {
        return []
      }
    })
}

/** Reads all journal records for `sessionID`. Missing or unreadable files return an empty list. */
export const read = (sessionID: string, dir = directory()) =>
  Effect.gen(function* () {
    const target = file(sessionID, dir)
    if (!target) return [] as ReadonlyArray<ChudRuntime.JournalRecord>
    const text = yield* Effect.promise(() => readFile(target, "utf8").catch(() => ""))
    return parse(text)
  })

/** Appends one record. Failures are logged and never fail the model request. */
export const append = (record: ChudRuntime.JournalRecord) =>
  Effect.gen(function* () {
    if (!enabled()) return
    const dir = directory()
    const target = file(record.sessionID, dir)
    if (!target) return
    yield* Effect.tryPromise(async () => {
      await mkdir(dir, { recursive: true, mode: 0o700 })
      await appendFile(target, JSON.stringify(record) + "\n", { mode: 0o600 })
    })
  }).pipe(Effect.catch((error) => Effect.logDebug("chud runtime journal append failed", { cause: String(error) })))
