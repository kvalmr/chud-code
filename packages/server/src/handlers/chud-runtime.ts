import { ChudJournal } from "@opencode/core/chud/journal"
import { Session } from "@opencode/core/session"
import { ChudRuntime } from "@opencode/schema/chud-runtime"
import { Effect, Layer, Stream } from "effect"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"
import { ServerAuth } from "../auth"
import { authorizedRequest, unauthorizedResponse } from "../middleware/authorization"

const SAFE_SESSION_ID = /^[A-Za-z0-9_-]+$/

/**
 * Authenticated, content-free Chud Runtime report endpoint (`GET /api/chud/runtime/report/:sessionID`).
 *
 * Uses the exact same `ServerAuth` Basic/cookie authorization as the OpenAPI router so unauthenticated
 * callers receive 401, verifies that `sessionID` exists in `Session.Service` (returning 404 otherwise),
 * and folds durable events with the server's own local `ChudJournal` records.
 */
export const ChudRuntimeReportRoute = Layer.effectDiscard(
  Effect.gen(function* () {
    const router = yield* HttpRouter.HttpRouter
    const auth = yield* ServerAuth.Config
    const sessions = yield* Session.Service

    yield* router.add(
      "GET",
      `${ChudRuntime.REPORT_PATH_PREFIX}/:sessionID`,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        if (ServerAuth.required(auth) && !(yield* authorizedRequest(request, auth))) {
          return unauthorizedResponse(request)
        }

        const route = yield* HttpRouter.RouteContext
        const rawSessionID = route.params.sessionID ?? ""
        if (!SAFE_SESSION_ID.test(rawSessionID)) {
          return HttpServerResponse.jsonUnsafe(
            { _tag: "SessionNotFoundError", message: `Session not found: ${rawSessionID}` },
            { status: 404 },
          )
        }

        const sessionID = Session.ID.make(rawSessionID)
        const info = yield* sessions.get(sessionID).pipe(Effect.option)
        if (info._tag === "None") {
          return HttpServerResponse.jsonUnsafe(
            { _tag: "SessionNotFoundError", message: `Session not found: ${rawSessionID}` },
            { status: 404 },
          )
        }

        const events: ChudRuntime.LogEvent[] = []
        yield* sessions
          .log({ sessionID, follow: false })
          .pipe(
            Stream.runForEach((item) =>
              Effect.sync(() => {
                if ("data" in item && "created" in item && typeof item.type === "string") {
                  events.push(item as unknown as ChudRuntime.LogEvent)
                }
              }),
            ),
            Effect.ignore,
          )

        const journal = yield* ChudJournal.read(rawSessionID)
        const rawConfigured = info.value.metadata?.[ChudRuntime.METADATA_KEY]
        const configuredProfile = ChudRuntime.isProfileID(rawConfigured) ? rawConfigured : undefined
        const data = ChudRuntime.report(rawSessionID, events, journal, {
          ...(configuredProfile ? { configuredProfile } : {}),
        })
        return HttpServerResponse.jsonUnsafe({ data })
      }),
    )
  }),
)
