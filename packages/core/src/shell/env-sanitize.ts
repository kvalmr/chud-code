export * as EnvSanitize from "./env-sanitize.js"

/**
 * Control-plane passwords and handoff tokens that must NEVER leak into tool or MCP child processes.
 */
const ALWAYS_SCRUBBED_EXACT = new Set([
  "OPENCODE_PASSWORD",
  "OPENCODE_SERVER_PASSWORD",
  "OPENCODE_PTY_HANDOFF",
  "CHUD_PASSWORD",
  "CHUD_SERVER_PASSWORD",
])

/**
 * Ambient LLM / inference provider credentials scrubbed from agent shell and MCP child processes by default
 * unless the operator explicitly opts into passthrough (`CHUD_PASSTHROUGH_PROVIDER_ENV=1`).
 */
const PROVIDER_SECRET_EXACT = new Set([
  "OPENAI_API_KEY",
  "AZURE_OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_GENERATIVE_AI_API_KEY",
  "VERTEX_API_KEY",
  "OPENROUTER_API_KEY",
  "DEEPSEEK_API_KEY",
  "XAI_API_KEY",
  "GROQ_API_KEY",
  "MISTRAL_API_KEY",
  "TOGETHER_API_KEY",
  "FIREWORKS_API_KEY",
  "PERPLEXITY_API_KEY",
  "COHERE_API_KEY",
  "CEREBRAS_API_KEY",
  "SAMBANOVA_API_KEY",
  "REPLICATE_API_TOKEN",
  "HUGGINGFACE_HUB_TOKEN",
  "HF_TOKEN",
  "OPENCODE_API_KEY",
  "CHUD_API_KEY",
])

function isProviderPassthroughEnabled(hostEnv: NodeJS.ProcessEnv): boolean {
  const raw = hostEnv.CHUD_PASSTHROUGH_PROVIDER_ENV?.trim().toLowerCase()
  return raw === "1" || raw === "true" || raw === "yes"
}

export function shouldScrubEnvKey(key: string, hostEnv: NodeJS.ProcessEnv = process.env): boolean {
  const upper = key.toUpperCase()
  if (ALWAYS_SCRUBBED_EXACT.has(upper)) return true
  if (!isProviderPassthroughEnabled(hostEnv) && PROVIDER_SECRET_EXACT.has(upper)) return true
  return false
}

export function sanitizeChildEnv(
  sourceEnv: Readonly<Record<string, string | undefined>> | undefined,
  hostEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  if (!sourceEnv) return {}
  const sanitized: Record<string, string> = {}
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined) continue
    if (shouldScrubEnvKey(key, hostEnv)) continue
    sanitized[key] = value
  }
  return sanitized
}
