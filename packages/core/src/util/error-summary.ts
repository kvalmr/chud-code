export * as ErrorSummary from "./error-summary.js"

import { Option, Schema } from "effect"

const decode = Schema.decodeUnknownOption(
  Schema.Struct({
    name: Schema.optional(Schema.String),
    _tag: Schema.optional(Schema.String),
    message: Schema.optional(Schema.String),
    code: Schema.optional(Schema.Union([Schema.String, Schema.Number])),
    errno: Schema.optional(Schema.Number),
    cause: Schema.optional(Schema.Unknown),
  }),
)

/**
 * Defense-in-depth redactor for structured error summaries and diagnostic messages.
 * Primary credential protection relies on allowlisted error construction (never placing raw subprocess
 * stdout/stderr or serialized credentials into Error messages), while `redactSensitiveText` strips
 * Bearer/Basic headers, JWTs, known API key prefixes, secret JSON/query fields, and long encoded blobs
 * from third-party/unexpected nested error causes.
 */
export function redactSensitiveText(raw: string): string {
  if (!raw) return raw
  let text = raw
  // Authorization headers
  text = text.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [REDACTED]")
  // JWTs (header.payload[.signature])
  text = text.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*)?/g, "[REDACTED_JWT]")
  // Known secret token prefixes
  text = text.replace(
    /\b(?:sk-[A-Za-z0-9_-]{12,}|rk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{12,}|AIza[0-9A-Za-z_-]{20,}|hf_[A-Za-z0-9]{16,}|dk1:[0-9a-fA-F]{16,})/g,
    "[REDACTED_KEY]",
  )
  // JSON / escaped JSON / key=value / URL query secret fields (including truncated values at end of string)
  text = text.replace(
    /(\\?["']?(?:access_token|refresh_token|id_token|client_secret|api_key|apiKey|secret|password|code_verifier|access|refresh|key)\\?["']?\s*(?::|=)\s*\\?["'])([^"'\\\s&]{4,})/gi,
    "$1[REDACTED]",
  )
  text = text.replace(
    /\b((?:access_token|refresh_token|id_token|client_secret|api_key|apiKey|password|code_verifier)=)([^&\s"']+)/gi,
    "$1[REDACTED]",
  )
  // Contiguous hex-encoded payloads (>= 64 hex chars, except SHA-256 digests explicitly prefixed by sha256:)
  text = text.replace(/(?<!sha256:)\b[0-9a-fA-F]{65,}\b/g, "[REDACTED_HEX]")
  // Contiguous high-length base64 / base64url payloads (>= 72 chars without path slashes)
  text = text.replace(/(?<![A-Za-z0-9/])[A-Za-z0-9+_-]{72,}={0,2}(?![A-Za-z0-9/])/g, "[REDACTED_ENCODED]")
  return text
}

/** Stacks are omitted; each entry keeps the classification and sanitized message of one error in the cause chain. */
export function from(error: unknown) {
  const errors: { type: string; message?: string; code?: string | number; errno?: number }[] = []
  const seen = new Set<unknown>()
  while (error && !seen.has(error) && errors.length < 8) {
    seen.add(error)
    const result = decode(error)
    if (Option.isNone(result)) break
    const sanitized = result.value.message ? redactSensitiveText(result.value.message) : undefined
    errors.push({
      type: result.value._tag ?? (error instanceof Error ? error.name : result.value.name) ?? "unknown",
      message: sanitized || undefined,
      code: result.value.code,
      errno: result.value.errno,
    })
    error = error instanceof Error ? error.cause : result.value.cause
  }
  return errors
}
