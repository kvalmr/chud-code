import { Config } from "@opencode/core/config"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-services"
import { Plugin } from "@opencode/core/plugin"
import { AbsolutePath } from "@opencode/core/schema"
import { WorkspaceTrust } from "@opencode/core/workspace-trust"
import { Global } from "@opencode/util/global"
import { Effect, Layer, Schema } from "effect"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"
import path from "node:path"
import { ServerAuth } from "../auth"
import { CorsConfig, isAllowedRequestOrigin } from "../cors"
import { requestRef } from "../location"
import { authorizedRequest, unauthorizedResponse } from "../middleware/authorization"
import { CHUD_OPERATOR_HEADER } from "./chud-provider"

export const CHUD_WORKSPACE_TRUST_PATH = "/api/chud/workspace/trust"
export const CHUD_WORKSPACE_TRUST_LIST_PATH = "/api/chud/workspace/trust/list"

const MutationPayload = Schema.Struct({
  action: Schema.Literals(["trust_session", "trust_persistent", "revoke"]),
  directory: Schema.String.pipe(Schema.optional),
})

function isCrossSiteBrowserRequest(
  request: HttpServerRequest.HttpServerRequest,
  corsConfig?: { readonly cors?: ReadonlyArray<string> },
): boolean {
  const secFetchSite = request.headers["sec-fetch-site"]
  if (typeof secFetchSite === "string" && secFetchSite.toLowerCase() === "cross-site") {
    return true
  }
  const origin = request.headers["origin"]
  if (typeof origin === "string" && origin.trim() !== "") {
    if (!isAllowedRequestOrigin(origin.trim(), request.headers["host"], corsConfig)) {
      return true
    }
  }
  return false
}

function hasOperatorHeader(request: HttpServerRequest.HttpServerRequest): boolean {
  return request.headers[CHUD_OPERATOR_HEADER] === "1"
}

function resolveRequestDirectory(request: HttpServerRequest.HttpServerRequest, explicitDirectory?: string) {
  const baseRef = requestRef(request)
  if (explicitDirectory && explicitDirectory.trim()) {
    return { ...baseRef, directory: AbsolutePath.make(path.resolve(explicitDirectory.trim())) }
  }
  try {
    const url = new URL(request.url, "http://127.0.0.1")
    const dirParam = url.searchParams.get("directory")?.trim()
    if (dirParam) {
      return { ...baseRef, directory: AbsolutePath.make(path.resolve(dirParam)) }
    }
  } catch {
    // ignore malformed relative url
  }
  return baseRef
}

export const ChudWorkspaceTrustRoute = Layer.effectDiscard(
  Effect.gen(function* () {
    const router = yield* HttpRouter.HttpRouter
    const auth = yield* ServerAuth.Config
    const global = yield* Global.Service
    const locations = yield* LocationServiceMap.Service
    const corsConfig = yield* CorsConfig

    const checkAuthAndCsrf = Effect.fnUntraced(function* (
      request: HttpServerRequest.HttpServerRequest,
      requireOperator: boolean,
    ) {
      if (ServerAuth.required(auth) && !(yield* authorizedRequest(request, auth))) {
        return unauthorizedResponse(request)
      }
      if (isCrossSiteBrowserRequest(request, corsConfig)) {
        return HttpServerResponse.jsonUnsafe(
          {
            _tag: "ForbiddenError",
            message: "Cross-site requests to Chud workspace trust endpoints are forbidden.",
          },
          { status: 403 },
        )
      }
      if (requireOperator && !hasOperatorHeader(request)) {
        return HttpServerResponse.jsonUnsafe(
          {
            _tag: "ForbiddenError",
            message: `Explicit operator confirmation (${CHUD_OPERATOR_HEADER}: 1) is required to manage workspace trust.`,
          },
          { status: 403 },
        )
      }
      return undefined
    })

    yield* router.add(
      "GET",
      CHUD_WORKSPACE_TRUST_PATH,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const denied = yield* checkAuthAndCsrf(request, false)
        if (denied) return denied

        const ref = resolveRequestDirectory(request)
        const locationServices = locations.get(ref)
        const data = yield* Effect.gen(function* () {
          const location = yield* Location.Service
          return WorkspaceTrust.evaluateSync({
            directory: location.directory,
            projectDirectory: location.project.directory,
            configDir: global.config,
          })
        }).pipe(Effect.provide(locationServices), Effect.orDie)

        return HttpServerResponse.jsonUnsafe({ data })
      }),
    )

    yield* router.add(
      "GET",
      CHUD_WORKSPACE_TRUST_LIST_PATH,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const denied = yield* checkAuthAndCsrf(request, true)
        if (denied) return denied

        const data = WorkspaceTrust.listTrusted(global.config)
        return HttpServerResponse.jsonUnsafe({ data })
      }),
    )

    yield* router.add(
      "POST",
      CHUD_WORKSPACE_TRUST_PATH,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const denied = yield* checkAuthAndCsrf(request, true)
        if (denied) return denied

        const bodyJson = yield* request.json.pipe(Effect.option)
        if (bodyJson._tag === "None") {
          return HttpServerResponse.jsonUnsafe(
            { _tag: "BadRequestError", message: "Invalid JSON request body." },
            { status: 400 },
          )
        }
        const decoded = Schema.decodeUnknownOption(MutationPayload)(bodyJson.value)
        if (decoded._tag === "None") {
          return HttpServerResponse.jsonUnsafe(
            {
              _tag: "BadRequestError",
              message: "Invalid workspace trust payload; expected action in [trust_session, trust_persistent, revoke].",
            },
            { status: 400 },
          )
        }

        const ref = resolveRequestDirectory(request, decoded.value.directory)
        const locationServices = locations.get(ref)
        const data = yield* Effect.gen(function* () {
          const location = yield* Location.Service
          const config = yield* Config.Service
          const params = {
            directory: location.directory,
            projectDirectory: location.project.directory,
            configDir: global.config,
          }
          const updated =
            decoded.value.action === "trust_session"
              ? WorkspaceTrust.grantSession(params)
              : decoded.value.action === "trust_persistent"
                ? WorkspaceTrust.grantPersistent(params)
                : WorkspaceTrust.revoke(params)
          if (config.reload) {
            yield* config.reload()
          }
          yield* Plugin.awaitActivation.pipe(Effect.ignore)
          return updated
        }).pipe(Effect.provide(locationServices), Effect.orDie)

        return HttpServerResponse.jsonUnsafe({ data })
      }),
    )
  }),
)
