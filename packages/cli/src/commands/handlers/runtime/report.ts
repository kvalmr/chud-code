import { OpenCode } from "@opencode/client"
import { Service } from "@opencode/client/effect/service"
import { ChudRuntime } from "@opencode/schema/chud-runtime"
import { Global } from "@opencode/util/global"
import { Effect } from "effect"
import { readFile } from "node:fs/promises"
import { EOL } from "node:os"
import path from "node:path"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { ServerConnection } from "../../../services/server-connection"
import { errorMessage } from "../../../util/error"

// Mirrors Core's ChudJournal directory for local fallback when connected to an older local server.
const journalFile = (sessionID: string) =>
  /^[A-Za-z0-9_-]+$/.test(sessionID)
    ? path.join(process.env.CHUD_RUNTIME_DIR || path.join(Global.Path.state, "runtime"), `${sessionID}.jsonl`)
    : undefined

const readLocalJournal = async (sessionID: string) => {
  const file = journalFile(sessionID)
  if (!file) return []
  const text = await readFile(file, "utf8").catch(() => "")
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

async function fetchServerReport(
  baseUrl: string,
  headers: Record<string, string>,
  sessionID: string,
): Promise<{ status: "ok"; report: ChudRuntime.Report } | { status: "unsupported" }> {
  const url = `${baseUrl.replace(/\/+$/, "")}${ChudRuntime.REPORT_PATH_PREFIX}/${encodeURIComponent(sessionID)}`
  const response = await fetch(url, {
    method: "GET",
    headers,
    signal: AbortSignal.timeout(30_000),
  })
  if (response.status === 401 || response.status === 403) {
    throw new Error(`Authentication required when reading runtime report from ${baseUrl} (HTTP ${response.status})`)
  }
  if (response.status === 404) {
    const body: unknown = await response.json().catch(() => undefined)
    if (typeof body === "object" && body !== null && "_tag" in body && body._tag === "SessionNotFoundError") {
      throw new Error(`Session not found: ${sessionID}`)
    }
    return { status: "unsupported" }
  }
  if (!response.ok) {
    throw new Error(`Failed to fetch runtime report from ${baseUrl} (HTTP ${response.status})`)
  }
  const payload: unknown = await response.json()
  if (typeof payload === "object" && payload !== null && "data" in payload && typeof payload.data === "object" && payload.data !== null) {
    return { status: "ok", report: payload.data as ChudRuntime.Report }
  }
  return { status: "unsupported" }
}

const handler = Effect.fn("cli.runtime.report")(function* (
  input: Runtime.Input<typeof Commands.commands.runtime.commands.report>,
) {
  const server = yield* ServerConnection.resolve({ autostart: false })
  const headers = Service.headers(server.endpoint) ?? {}
  const isRemoteServer = !server.service && !server.standalone
  const remoteResult = yield* Effect.tryPromise(() => fetchServerReport(server.endpoint.url, headers, input.sessionID))

  if (remoteResult.status === "ok") {
    // When running locally with a custom CHUD_RUNTIME_DIR override in the CLI process (e.g. benchmarks/tests),
    // merge local journal records if the server returned no journal estimates.
    const report =
      !isRemoteServer && remoteResult.report.estimated === undefined && process.env.CHUD_RUNTIME_DIR
        ? ChudRuntime.report(input.sessionID, [], yield* Effect.promise(() => readLocalJournal(input.sessionID)), {
            ...(remoteResult.report.configuredProfile
              ? { configuredProfile: remoteResult.report.configuredProfile }
              : {}),
          })
        : remoteResult.report
    process.stdout.write((input.json ? JSON.stringify(report, null, 2) : render(report, isRemoteServer)) + EOL)
    return
  }

  const client = OpenCode.make({ baseUrl: server.endpoint.url, headers })
  const info = yield* Effect.tryPromise(() =>
    client.session.get({ sessionID: input.sessionID }, { signal: AbortSignal.timeout(15_000) }),
  )
  const events = yield* Effect.tryPromise(async () => {
    const items: ChudRuntime.LogEvent[] = []
    for await (const item of client.experimental.session.log(
      { sessionID: input.sessionID, follow: false },
      { signal: AbortSignal.timeout(30_000) },
    )) {
      if ("data" in item && "created" in item && typeof item.type === "string")
        items.push(item as unknown as ChudRuntime.LogEvent)
    }
    return items
  })
  // Never read this machine's local journal when explicitly connected to a remote `--server`.
  const journal = isRemoteServer ? [] : yield* Effect.promise(() => readLocalJournal(input.sessionID))
  const rawConfigured = info.metadata?.[ChudRuntime.METADATA_KEY]
  const configuredProfile = ChudRuntime.isProfileID(rawConfigured) ? rawConfigured : undefined
  const report = ChudRuntime.report(input.sessionID, events, journal, {
    ...(configuredProfile ? { configuredProfile } : {}),
  })
  process.stdout.write((input.json ? JSON.stringify(report, null, 2) : render(report, isRemoteServer)) + EOL)
})

const ms = (value: number | undefined) =>
  value === undefined ? "n/a" : value >= 1000 ? `${(value / 1000).toFixed(1)} s` : `${value} ms`

export function render(report: ChudRuntime.Report, remote = false) {
  const tools = Object.entries(report.tools.byName)
    .map(([name, entry]) => `${name} ${entry.calls}${entry.failures ? `/${entry.failures} failed` : ""}`)
    .join(" · ")
  const usage = report.providerTokens
  const estimated = report.estimated
  const effectiveLabel =
    report.profiles.join(", ") ||
    (report.configuredProfile ? `${report.configuredProfile} (configured, no journaled requests)` : "unknown (no journal)")
  const requestedMismatch =
    report.requestedProfiles.length > 0 && report.requestedProfiles.join(",") !== report.profiles.join(",")
      ? ` (requested: ${report.requestedProfiles.join(", ")})`
      : ""
  return [
    `Session ${report.sessionID} · profile ${effectiveLabel}${requestedMismatch} · models ${report.models.join(", ") || "none"}`,
    `Turns       ${report.turns.started} started · ${report.turns.succeeded} succeeded · ${report.turns.failed} failed · ${report.turns.interrupted} interrupted`,
    `Requests    ${report.requests} dispatched · ${report.iterations.ended} ended · ${report.iterations.failed} failed · ${report.retries} retries`,
    `Tools       ${report.tools.calls} calls · ${report.tools.failures} failures${tools ? `   ${tools}` : ""}`,
    `Compaction  ${report.compactions.started} started · ${report.compactions.ended} ended · ${report.compactions.failed} failed`,
    `Provider    input ${usage.input} · output ${usage.output} · reasoning ${usage.reasoning} · cache read ${usage.cacheRead} · cache write ${usage.cacheWrite} (provider-reported; ${usage.stepsWithUsage} steps reported usage)`,
    `Timing      TTFT p50 ${ms(report.timing.ttftMs.p50)} (${report.timing.ttftMs.count} measured) · generation p50 ${ms(report.timing.generationMs.p50)} · turn total ${ms(report.timing.turnMs.total)}`,
    estimated
      ? `Estimated   last request: system ${estimated.last.tokens.system} · tools ${estimated.last.tokens.tools} (${estimated.last.toolCount}) · history ${estimated.last.tokens.history} · tool results ${estimated.last.tokens.toolResults} = ${estimated.last.tokens.total} tokens; mean ${estimated.mean.total} vs classic baseline mean ${estimated.baselineMean.total} (local chars/4 estimate)`
      : remote
        ? "Estimated   unavailable: remote server does not retain a Chud runtime journal for this session (CHUD_RUNTIME_JOURNAL=0 or non-Chud server)"
        : "Estimated   unavailable: no local runtime journal for this session (CHUD_RUNTIME_JOURNAL=0)",
    ...(estimated && estimated.deferredTools.length > 0 ? [`Deferred    ${estimated.deferredTools.join(", ")}`] : []),
    ...(estimated && estimated.activatedTools.length > 0 ? [`Enabled     ${estimated.activatedTools.join(", ")}`] : []),
    ...(estimated && estimated.restoredTools.length > 0
      ? [`Restored    ${estimated.restoredTools.join(", ")} (persisted across compaction)`]
      : []),
    ...(estimated && estimated.rejectedActivations.length > 0
      ? [`Blocked     ${estimated.rejectedActivations.join(", ")} (revalidated against current permissions)`]
      : []),
    ...(estimated && estimated.elidedResults > 0 ? [`Elided      ${estimated.elidedResults} tool outputs`] : []),
    ...(estimated && estimated.fallbacks.length > 0
      ? [
          `Fallbacks   ${estimated.fallbacks.length} request(s) fell back to classic:`,
          ...estimated.fallbacks.map(
            (fb) => `            - ${fb.requestID}: ${fb.requestedProfile} -> ${fb.effectiveProfile} (${fb.reason})`,
          ),
        ]
      : []),
  ].join(EOL)
}

export default Runtime.handler(Commands.commands.runtime.commands.report, (input) =>
  handler(input).pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        process.stderr.write(errorMessage(error) + EOL)
        process.exitCode = 1
      }),
    ),
  ),
)
