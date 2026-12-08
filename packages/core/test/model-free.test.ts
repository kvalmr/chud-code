import { expect } from "bun:test"
import { Effect } from "effect"
import { Model } from "@opencode/core/model"
import { ModelsDevPlugin } from "@opencode/core/plugin/models-dev"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { ProviderPlugins } from "@opencode/core/plugin/provider"
import { Provider } from "@opencode/core/provider"
import { Money } from "@opencode/schema/money"
import { testEffect } from "./lib/effect"
import { PluginTestLayer } from "./plugin/fixture"

const it = testEffect(PluginTestLayer)
const other = Provider.ID.make("other")

it.effect("does not register OpenCode hosted providers or free models in the default catalog", () =>
  Effect.gen(function* () {
    expect(ProviderPlugins.map((item) => item.id)).not.toContain("opencode.provider.opencode")
    const plugin = yield* Plugin.Service
    const host = yield* PluginHost.make(plugin, "models-dev-test")
    yield* ModelsDevPlugin.effect(host)

    const providers = yield* Provider.Service
    const models = yield* Model.Service
    expect(yield* providers.get(Provider.ID.opencode)).toBeUndefined()
    expect(yield* providers.get(Provider.ID.make("opencode-go"))).toBeUndefined()
    expect((yield* models.all()).some((m) => m.providerID === "opencode" || m.providerID === "opencode-go")).toBe(false)
    expect(yield* models.available()).toEqual([])
    expect(yield* models.default()).toBeUndefined()
  }),
)

it.effect("preserves legitimate free-tier models on independent providers", () =>
  Effect.gen(function* () {
    const providers = yield* Provider.Service
    const models = yield* Model.Service
    const openrouterFree = Model.ID.make("meta-llama/llama-4-free")
    const openrouterPaid = Model.ID.make("anthropic/claude-sonnet-4-5")
    yield* providers.transform((editor) => {
      editor.update(Provider.ID.openrouter, (provider) => {
        provider.activation = "enabled"
        provider.package = "@opencode/ai/providers/openrouter"
      })
      editor.models.update(Provider.ID.openrouter, openrouterFree, (model) => {
        model.time.released = 3000
        model.capabilities = { ...model.capabilities, input: ["text"], output: ["text"] }
      })
      editor.models.update(Provider.ID.openrouter, openrouterPaid, (model) => {
        model.time.released = 2000
        model.capabilities = { ...model.capabilities, input: ["text"], output: ["text"] }
        model.cost = [
          {
            input: Money.USDPerMillionTokens.make(3),
            output: Money.USDPerMillionTokens.make(15),
            cache: { read: Money.USDPerMillionTokens.zero, write: Money.USDPerMillionTokens.zero },
          },
        ]
      })
    })
    expect((yield* models.available()).map((model) => model.id)).toEqual([openrouterFree, openrouterPaid])
  }),
)

it.effect("a model's speeds are offered only while the model is", () =>
  Effect.gen(function* () {
    const providers = yield* Provider.Service
    const models = yield* Model.Service
    const base = Model.ID.make("base")
    const fast = Model.ID.make("base-fast")
    const orphan = Model.ID.make("gone-fast")
    yield* providers.transform((editor) => {
      editor.update(other, () => {})
      editor.models.update(other, base, () => {})
      editor.models.update(other, fast, (model) => {
        model.experimental = { speed: { base, id: "fast", faster: true } }
      })
      editor.models.update(other, orphan, (model) => {
        model.experimental = { speed: { base: Model.ID.make("gone"), id: "fast", faster: true } }
      })
    })
    const available = () => models.available().pipe(Effect.map((list) => list.map((model) => model.id).sort()))
    expect(yield* available()).toEqual([base, fast])

    yield* models.transform((editor) => editor.update(other, base, (model) => void (model.enabled = false)))
    expect(yield* available()).toEqual([])
  }),
)
