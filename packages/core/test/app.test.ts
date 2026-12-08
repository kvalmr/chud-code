import { expect, test } from "bun:test"
import { App } from "@opencode/core/app"

test("formats app metadata as a user agent", () => {
  expect(App.make()).toEqual({ name: "chud", version: "unknown", channel: "unknown" })
  expect(App.useragent(App.make({ name: "sdk", version: "1.2.3", channel: "beta" }))).toBe("chud/beta/1.2.3/sdk")
})
