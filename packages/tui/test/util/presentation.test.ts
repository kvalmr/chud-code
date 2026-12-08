import { expect, test } from "bun:test"
import { epilogue } from "../../src/util/presentation"

const rows = (text: string | undefined) =>
  Bun.stripANSI(text ?? "")
    .split("\n")
    .filter((line) => line.trim() && !line.includes("Chud Code —"))

test("prints nothing without a session or update", () => {
  expect(epilogue({})).toBeUndefined()
})

test("formats session continuation summary", () => {
  expect(rows(epilogue({ session: { title: "A session", sessionID: "ses_123" } }))).toEqual([
    "  Session   A session",
    "  Continue  chud -s ses_123",
  ])
})

test("tells the user to start Chud Code again after an update", () => {
  expect(rows(epilogue({ updatedVersion: "0.2.0" }))).toEqual(["  Run chud to use 0.2.0"])
})

test("keeps the session continuation after an update", () => {
  expect(rows(epilogue({ session: { title: "A session", sessionID: "ses_123" }, updatedVersion: "0.2.0" }))).toEqual([
    "  Run chud to use 0.2.0",
    "  Session   A session",
    "  Continue  chud -s ses_123",
  ])
})
