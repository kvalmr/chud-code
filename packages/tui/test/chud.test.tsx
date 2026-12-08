import { describe, expect, test } from "bun:test"
import { InputRenderable, RGBA, TextareaRenderable } from "@opentui/core"
import { resolveThemeDocument } from "@opencode/theme/tui"
import { CHUD_APP_NAME, CHUD_DEFAULT_THEME, CHUD_PALETTE, CHUD_PROMPT_PLACEHOLDERS, CHUD_VERSION } from "../src/chud/identity"
import { meterBar } from "../src/chud/dialog-chudmeter"
import { CHUD_PORTRAIT, selectChudPortrait } from "../src/chud/portrait"
import { formatReasoningVariant } from "../src/chud/welcome"
import { allThemes, getChudTheme, hasTheme } from "../src/theme"
import { createAppFixture } from "./fixture/app"
import { tmpdir } from "./fixture/fixture"
import { json, worktree } from "./fixture/tui-client"

const project = { id: "proj_chud", directory: worktree, canonical: worktree }
const location = { directory: worktree, project }

describe("Chud Code portrait asset", () => {
  test("contains valid Unicode Braille cells with uniform row widths across all variants", () => {
    for (const variant of Object.values(CHUD_PORTRAIT)) {
      expect(variant.lines.length).toBe(variant.height)
      for (const line of variant.lines) {
        expect(line.length).toBe(variant.width)
        for (const ch of line) {
          const code = ch.codePointAt(0) ?? 0
          expect(code).toBeGreaterThanOrEqual(0x2800)
          expect(code).toBeLessThanOrEqual(0x28ff)
        }
      }
    }
    expect(CHUD_PORTRAIT.full.width).toBe(29)
    expect(CHUD_PORTRAIT.full.height).toBe(17)
    expect(CHUD_PORTRAIT.compact.width).toBe(19)
    expect(CHUD_PORTRAIT.compact.height).toBe(11)
    expect(CHUD_PORTRAIT.mini.width).toBe(14)
    expect(CHUD_PORTRAIT.mini.height).toBe(8)
  })

  test("selects responsive portrait variants across representative terminal dimensions", () => {
    expect(selectChudPortrait(80, 24)?.name).toBe("compact")
    expect(selectChudPortrait(100, 30)?.name).toBe("full")
    expect(selectChudPortrait(120, 40)?.name).toBe("full")
    expect(selectChudPortrait(160, 50)?.name).toBe("full")
    expect(selectChudPortrait(48, 18)?.name).toBe("mini")
    expect(selectChudPortrait(30, 12)).toBeUndefined()
  })

  test("meterBar avoids missing-glyph light shade character and formatReasoningVariant exposes underlying level", () => {
    expect(CHUD_VERSION).toBe("0.2.0")
    const bar = meterBar(25, 20)
    expect(bar).not.toContain("░")
    expect(bar).toContain("█")
    expect(bar).toContain("─")
    expect(formatReasoningVariant("max")).toBe("Chud Max (max)")
    expect(formatReasoningVariant("high")).toBe("high")
  })
})

describe("Chud Code theme", () => {
  test("registers chud theme alongside upstream themes with accurate palette tokens", () => {
    expect(hasTheme(CHUD_DEFAULT_THEME)).toBe(true)
    expect(hasTheme("opencode")).toBe(true)
    expect(hasTheme("opencode-classic")).toBe(true)
    expect(hasTheme("dracula")).toBe(true)
    expect(allThemes().chud).toBe(getChudTheme())

    const resolved = resolveThemeDocument(getChudTheme(), "dark")
    expect(resolved.background.base.equals(RGBA.fromHex(CHUD_PALETTE.background))).toBe(true)
    expect(resolved.text.base.equals(RGBA.fromHex(CHUD_PALETTE.primaryText))).toBe(true)
    expect(resolved.text.muted.equals(RGBA.fromHex(CHUD_PALETTE.secondaryText))).toBe(true)
    expect(resolved.border.base.equals(RGBA.fromHex(CHUD_PALETTE.border))).toBe(true)
    expect(resolved.hue.accent[400].equals(RGBA.fromHex(CHUD_PALETTE.artwork))).toBe(true)
    // High-contrast dark plum secondary text on focused orange rows
    expect(resolved.text.action.secondary.focused.equals(RGBA.fromHex("#24113C"))).toBe(true)
  })
})

describe("Chud Code welcome screen & slash commands", () => {
  function fixtureFetch() {
    return (url: URL) => {
      if (url.pathname === "/api/location") return json(location)
      if (url.pathname === "/api/agent")
        return json({
          location,
          data: [
            { id: "build", name: "Build", mode: "primary", hidden: false, permissions: [] },
            { id: "plan", name: "Plan", mode: "primary", hidden: false, permissions: [] },
          ],
        })
      if (url.pathname === "/api/provider")
        return json({
          location,
          data: [{ id: "google", name: "Google", source: "env" }],
        })
      if (url.pathname === "/api/model")
        return json({
          location,
          data: [
            {
              id: "gemini-2.5-pro",
              providerID: "google",
              name: "Gemini 2.5 Pro",
              status: "active",
              variants: [],
              cost: [],
              limit: { context: 1_000_000, output: 65_536 },
              capabilities: { reasoning: true, attachment: true, toolcall: true, input: {}, output: {} },
            },
          ],
        })
      if (url.pathname === "/api/vcs")
        return json({ location, data: { branch: { current: "feat/chud-code", default: "dev" } } })
    }
  }

  test("renders portrait, dynamic metadata, safe permission mode, and curated placeholders at 120x40 and 80x24", async () => {
    for (const [width, height, expectedLine] of [
      [120, 40, CHUD_PORTRAIT.full.lines[0]],
      [80, 24, CHUD_PORTRAIT.compact.lines[0]],
    ] as const) {
      await using state = await tmpdir()
      await using setup = await createAppFixture({
        state: state.path,
        width,
        height,
        config: { animations: false, theme: { name: "chud" } },
        fetch: fixtureFetch(),
      })
      await setup.ready
      const frame = await setup.waitForFrame((f) => f.includes(CHUD_APP_NAME) && f.includes(expectedLine))

      expect(frame).toContain(CHUD_APP_NAME)
      expect(frame).toContain("v0.2.0")
      expect(frame).toContain("Runtime: Classic")
      expect(frame).toContain(expectedLine)
      expect(frame).toContain("permissions: ask")
      expect(frame).not.toContain("bypass permissions on")
      expect(frame).not.toContain("Opus 4.5")
      expect(CHUD_PROMPT_PLACEHOLDERS.some((p) => frame.includes(p.slice(0, 14)))).toBe(true)
    }
  })

  test("shows bypass permissions indicator only when autoaccept/bypass mode is actually active", async () => {
    await using state = await tmpdir()
    await using setup = await createAppFixture({
      state: state.path,
      width: 100,
      height: 30,
      config: { animations: false, theme: { name: "chud" } },
      args: { auto: true },
      fetch: fixtureFetch(),
    })
    await setup.ready
    const frame = await setup.waitForFrame((f) => f.includes("bypass permissions on"))

    expect(frame).toContain("▸▸ bypass permissions on")
    expect(frame).toContain("to cycle")
  })

  test("executes /chud, /chudmeter, /nothingeverhappens, and /wereback commands cleanly", async () => {
    await using state = await tmpdir()
    await using setup = await createAppFixture({
      state: state.path,
      width: 120,
      height: 40,
      config: { animations: false, theme: { name: "chud" } },
      fetch: fixtureFetch(),
    })
    await setup.ready
    await setup.waitFor(() => setup.renderer.currentFocusedEditor instanceof TextareaRenderable)

    // /chud opens real runtime diagnostics dialog
    await setup.mockInput.typeText("/chud")
    await setup.waitForFrame((f) => f.includes("/chud"))
    setup.mockInput.pressEnter()
    const diagFrame = await setup.waitForFrame((f) => f.includes("Chud Code Diagnostics"))
    expect(diagFrame).toContain("Permissions")
    expect(diagFrame).toContain("Config dir")
    setup.mockInput.pressEscape()
    await setup.waitForFrame((f) => !f.includes("Chud Code Diagnostics"))

    // /chudmeter opens real context utilization meter
    await setup.waitFor(() => setup.renderer.currentFocusedEditor instanceof TextareaRenderable)
    await setup.mockInput.typeText("/chudmeter")
    await setup.waitForFrame((f) => f.includes("/chudmeter"))
    setup.mockInput.pressEnter()
    const meterFrame = await setup.waitForFrame((f) => f.includes("Chudmeter"))
    expect(meterFrame).toContain("Context limit")
    setup.mockInput.pressEscape()
    await setup.waitForFrame((f) => !f.includes("Chudmeter"))

    // /nothingeverhappens switches to real read-only Plan agent
    await setup.waitFor(() => setup.renderer.currentFocusedEditor instanceof TextareaRenderable)
    await setup.mockInput.typeText("/nothingeverhappens")
    await setup.waitForFrame((f) => f.includes("/nothingeverhappens"))
    setup.mockInput.pressEnter()
    const planFrame = await setup.waitForFrame((f) => f.includes("plan mode (read-only)"))
    expect(planFrame).toContain("plan mode (read-only)")

    // /wereback opens the session picker dialog
    await setup.waitFor(() => setup.renderer.currentFocusedEditor instanceof TextareaRenderable)
    await setup.mockInput.typeText("/wereback")
    await setup.waitForFrame((f) => f.includes("/wereback"))
    setup.mockInput.pressEnter()
    const sessionsFrame = await setup.waitForFrame((f) => f.includes("Sessions") || f.includes("ctrl+a"))
    expect(sessionsFrame).toContain("ctrl+a")
    setup.mockInput.pressEscape()
    await setup.waitForFrame((f) => !f.includes("No sessions available"))

    // /itssoover safely reports idle state when no session is running
    await setup.waitFor(() => setup.renderer.currentFocusedEditor instanceof TextareaRenderable)
    await setup.mockInput.typeText("/itssoover")
    await setup.waitForFrame((f) => f.includes("/itssoover"))
    setup.mockInput.pressEnter()
    const overFrame = await setup.waitForFrame((f) => f.includes("No active session to interrupt"))
    expect(overFrame).toContain("No active session to interrupt")
  })
})

test("/wereback resumes a stored session and /itssoover interrupts that running session", async () => {
  await using state = await tmpdir()
  const session = {
    id: "ses_chud_resume",
    title: "Chud persisted fixture",
    projectID: project.id,
    location: { directory: worktree },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, updated: 0 },
  }
  let interrupted = 0
  await using setup = await createAppFixture({
    state: state.path,
    width: 120,
    height: 40,
    config: { animations: false },
    fetch: async (url, request) => {
      if (url.pathname === "/api/location") return json(location)
      if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
      if (url.pathname === "/api/session/active") return json({ data: { [session.id]: { type: "running" } } })
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (url.pathname === `/api/session/${session.id}/message`) return json({ data: [], cursor: {} })
      if (/\/(inbox|permission)$/.test(url.pathname)) return json({ data: [] })
      if (url.pathname === `/api/session/${session.id}/interrupt` && request.method === "POST") {
        interrupted++
        return json({ interrupted: true })
      }
    },
  })
  await setup.ready
  await setup.waitFor(() => setup.renderer.currentFocusedEditor instanceof TextareaRenderable)
  await setup.mockInput.typeText("/wereback")
  setup.mockInput.pressEnter()
  await setup.waitForFrame(
    (frame) => frame.includes(session.title) && setup.renderer.currentFocusedRenderable instanceof InputRenderable,
  )
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes(session.title) && !frame.includes("ctrl+a"))
  await setup.waitFor(() => setup.renderer.currentFocusedEditor instanceof TextareaRenderable)
  await setup.mockInput.typeText("/itssoover")
  setup.mockInput.pressEnter()
  await setup.waitForFrame(() => interrupted === 1)
  expect(interrupted).toBe(1)
})

test("/profile displays runtime profiles and updates active session metadata", async () => {
  await using state = await tmpdir()
  const session: Record<string, unknown> = {
    id: "ses_chud_profile",
    title: "Profile switch fixture",
    projectID: project.id,
    location: { directory: worktree },
    metadata: {},
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, updated: 0 },
  }
  const metadataUpdates: Array<Record<string, unknown>> = []
  await using setup = await createAppFixture({
    state: state.path,
    width: 120,
    height: 40,
    config: { animations: false, theme: { name: "chud" } },
    args: { sessionID: "ses_chud_profile" },
    fetch: async (url, request) => {
      if (url.pathname === "/api/location") return json(location)
      if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
      if (url.pathname === "/api/session/active") return json({ data: {} })
      if (url.pathname === "/api/session/ses_chud_profile" && request.method === "PATCH") {
        const body = (await request.json()) as { metadata?: Record<string, unknown> }
        if (body.metadata) {
          metadataUpdates.push(body.metadata)
          session.metadata = body.metadata
        }
        return json({ data: session })
      }
      if (url.pathname === "/api/session/ses_chud_profile") return json({ data: session })
      if (url.pathname === "/api/session/ses_chud_profile/message") return json({ data: [], cursor: {} })
      if (/\/(inbox|permission)$/.test(url.pathname)) return json({ data: [] })
    },
  })
  await setup.ready
  await setup.waitFor(() => setup.renderer.currentFocusedEditor instanceof TextareaRenderable)
  await setup.mockInput.typeText("/profile")
  await setup.waitForFrame((f) => f.includes("/profile"))
  setup.mockInput.pressEnter()
  const dialogFrame = await setup.waitForFrame(
    (f) =>
      (f.includes("Select runtime profile") || f.includes("Search runtime profiles")) &&
      setup.renderer.currentFocusedRenderable instanceof InputRenderable,
  )
  expect(dialogFrame).toContain("Classic (classic)")
  expect(dialogFrame).toContain("Lean (lean)")
  expect(dialogFrame).toContain("Experimental (experimental)")

  await setup.mockInput.typeText("lean")
  await setup.renderOnce()
  setup.mockInput.pressEnter()
  await setup.waitFor(() => metadataUpdates.length === 1)
  expect(metadataUpdates[0]).toEqual({ "chud.profile": "lean" })
})
