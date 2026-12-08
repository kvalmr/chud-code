import { describe, expect, test } from "bun:test"
import type { IntegrationInfo } from "@opencode/client"
import {
  connectionSummary,
  connectMethods,
  credentialConnections,
  integrationOptions,
} from "../../../../src/component/dialog-integration"

const integration = (value: Partial<IntegrationInfo> & Pick<IntegrationInfo, "id" | "name">): IntegrationInfo => ({
  methods: [],
  connections: [],
  ...value,
})

describe("integrationOptions", () => {
  test("keeps popular independent integrations first, omits unconfigured OpenCode Zen/Go, and sorts the rest alphabetically", () => {
    expect(
      integrationOptions([
        integration({ id: "mistral", name: "Mistral" }),
        integration({ id: "github-copilot", name: "GitHub Copilot" }),
        integration({ id: "openai", name: "OpenAI" }),
        integration({ id: "custom-z", name: "Zebra" }),
        integration({ id: "claude-agent", name: "Claude Agent" }),
        integration({ id: "anthropic", name: "Anthropic" }),
        integration({ id: "openrouter", name: "OpenRouter" }),
        integration({ id: "opencode", name: "OpenCode Zen" }),
        integration({ id: "opencode-go", name: "OpenCode Go" }),
      ]).map((item) => item.id),
    ).toEqual([
      "openai",
      "anthropic",
      "claude-agent",
      "openrouter",
      "mistral",
      "github-copilot",
      "custom-z",
    ])
  })

  test("hides OpenCode Zen and Go unless a stored credential connection already exists", () => {
    expect(
      integrationOptions([
        integration({ id: "opencode", name: "OpenCode Zen" }),
        integration({
          id: "opencode-go",
          name: "OpenCode Go",
          connections: [{ type: "env", name: "OPENCODE_API_KEY" }],
        }),
      ]).map((item) => item.id),
    ).toEqual([])

    expect(
      integrationOptions([
        integration({
          id: "opencode-go",
          name: "OpenCode Go",
          connections: [{ type: "credential", id: "go", label: "Legacy Go", method: "key" }],
        }),
      ]).map((item) => item.id),
    ).toEqual(["opencode-go"])
  })
})

describe("connectMethods", () => {
  test("offers key and OAuth methods but not environment discovery", () => {
    expect(
      connectMethods(
        integration({
          id: "example",
          name: "Example",
          methods: [
            { type: "env", names: ["EXAMPLE_KEY"] },
            { type: "key", label: "API key" },
            { type: "oauth", id: "account", label: "Account" },
          ],
        }),
      ).map((method) => method.type),
    ).toEqual(["oauth", "key"])
  })
})

describe("credentialConnections", () => {
  test("returns removable credential connections only", () => {
    expect(
      credentialConnections(
        integration({
          id: "example",
          name: "Example",
          connections: [
            { type: "env", name: "EXAMPLE_KEY" },
            { type: "credential", method: "key", id: "cred_1", label: "Work" },
          ],
        }),
      ),
    ).toEqual([{ type: "credential", method: "key", id: "cred_1", label: "Work" }])
  })
})

describe("connectionSummary", () => {
  test("counts several connections", () => {
    expect(
      connectionSummary(
        integration({
          id: "example",
          name: "Example",
          connections: [
            { type: "credential", method: "key", id: "cred_1", label: "Work" },
            { type: "env", name: "EXAMPLE_KEY" },
          ],
        }),
      ),
    ).toBe("2 connections")
  })
})
