import { expect, test } from "bun:test"
import type { IntegrationInfo } from "@opencode/client"
import { loginChoices } from "../src/commands/handlers/auth/login"

const integration = (value: Partial<IntegrationInfo> & Pick<IntegrationInfo, "id" | "name">): IntegrationInfo => ({
  methods: [{ type: "key" }],
  connections: [],
  ...value,
})

test("groups the CLI choices like /connect while omitting unconfigured OpenCode Zen and Go", () => {
  expect(
    loginChoices([
      integration({ id: "zebralab", name: "ZebraLab" }),
      integration({ id: "github-copilot", name: "GitHub Copilot" }),
      integration({ id: "claude-agent", name: "Claude Agent" }),
      integration({ id: "anthropic", name: "Anthropic" }),
      integration({ id: "openai", name: "OpenAI" }),
      integration({ id: "google-ai-plan", name: "Google AI Ultra plan" }),
      integration({ id: "openrouter", name: "OpenRouter" }),
      integration({ id: "linear", name: "Linear", metadata: { source: "mcp" } }),
      integration({ id: "github", name: "GitHub", metadata: { source: "mcp" } }),
      integration({ id: "opencode", name: "OpenCode Console" }),
      integration({ id: "opencode-go", name: "OpenCode Go" }),
      integration({ id: "unused", name: "Unused", methods: [{ type: "env", names: ["UNUSED_KEY"] }] }),
    ]),
  ).toEqual([
    { value: "github", label: "GitHub", category: "MCP", connected: false },
    { value: "linear", label: "Linear", category: "MCP", connected: false },
    { value: "openai", label: "OpenAI", category: "Popular", connected: false },
    { value: "anthropic", label: "Anthropic", category: "Popular", connected: false },
    { value: "claude-agent", label: "Claude Agent", category: "Popular", connected: false },
    { value: "google-ai-plan", label: "Google AI Ultra plan", category: "Popular", connected: false },
    { value: "openrouter", label: "OpenRouter", category: "Popular", connected: false },
    { value: "github-copilot", label: "GitHub Copilot", category: "Popular", connected: false },
    { value: "zebralab", label: "ZebraLab", category: "Services", connected: false },
  ])
})

test("hides OpenCode Zen and Go unless a stored credential connection already exists", () => {
  expect(
    loginChoices([
      integration({ id: "opencode", name: "OpenCode Console" }),
      integration({ id: "opencode-go", name: "OpenCode Go", connections: [{ type: "env", name: "OPENCODE_API_KEY" }] }),
    ]).map((choice) => choice.value),
  ).toEqual([])

  expect(
    loginChoices([
      integration({
        id: "opencode-go",
        name: "OpenCode Go",
        connections: [{ type: "credential", id: "go", label: "Legacy Go", method: "key" }],
      }),
    ]).map((choice) => choice.value),
  ).toEqual(["opencode-go"])
})
