import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import path from "node:path"
import { isLoopbackBindHost, isTailscaleBindHost, validateServeBindSecurity } from "../src/server-process"

describe("chud serve non-loopback bind security guard", () => {
  test("classifies loopback and Tailscale bind addresses accurately", () => {
    expect(isLoopbackBindHost("127.0.0.1")).toBeTrue()
    expect(isLoopbackBindHost("127.0.1.1")).toBeTrue()
    expect(isLoopbackBindHost("localhost")).toBeTrue()
    expect(isLoopbackBindHost("::1")).toBeTrue()
    expect(isLoopbackBindHost("[::1]")).toBeTrue()
    expect(isLoopbackBindHost("0.0.0.0")).toBeFalse()
    expect(isLoopbackBindHost("192.168.1.25")).toBeFalse()

    expect(isTailscaleBindHost("100.100.42.9")).toBeTrue()
    expect(isTailscaleBindHost("devbox.tailnet-abc.ts.net")).toBeTrue()
    expect(isTailscaleBindHost("100.128.0.1")).toBeFalse()
    expect(isTailscaleBindHost("192.168.1.25")).toBeFalse()
  })

  test("enforces strong password and explicit insecure-HTTP acknowledgment on non-loopback binds", () => {
    expect(validateServeBindSecurity({ hostname: "127.0.0.1" }).ok).toBeTrue()

    const noPass = validateServeBindSecurity({ hostname: "0.0.0.0", env: {} })
    expect(noPass.ok).toBeFalse()
    if (!noPass.ok) expect(noPass.error).toContain("without an explicit strong password")

    const shortPass = validateServeBindSecurity({
      hostname: "0.0.0.0",
      explicitPassword: "short",
      allowInsecureHttp: true,
      env: {},
    })
    expect(shortPass.ok).toBeFalse()

    const noHttpOptIn = validateServeBindSecurity({
      hostname: "0.0.0.0",
      explicitPassword: "very-strong-operator-password-1234",
      env: {},
    })
    expect(noHttpOptIn.ok).toBeFalse()
    if (!noHttpOptIn.ok) expect(noHttpOptIn.error).toContain("--allow-insecure-http")

    const tailscaleOk = validateServeBindSecurity({
      hostname: "100.90.12.34",
      explicitPassword: "very-strong-operator-password-1234",
      env: {},
    })
    expect(tailscaleOk.ok).toBeTrue()
    if (tailscaleOk.ok) expect(tailscaleOk.warning).toContain("Tailscale")

    const explicitOptInOk = validateServeBindSecurity({
      hostname: "0.0.0.0",
      explicitPassword: "very-strong-operator-password-1234",
      allowInsecureHttp: true,
      env: {},
    })
    expect(explicitOptInOk.ok).toBeTrue()
    if (explicitOptInOk.ok) expect(explicitOptInOk.warning).toContain("--allow-insecure-http")
  })

  test("CLI process refuses `chud serve --hostname 0.0.0.0` without password", () => {
    const cliDir = path.resolve(import.meta.dir, "..")
    const env = { ...process.env }
    delete env.CHUD_SERVER_PASSWORD
    delete env.CHUD_PASSWORD
    delete env.OPENCODE_SERVER_PASSWORD
    delete env.OPENCODE_PASSWORD
    delete env.CHUD_ALLOW_INSECURE_HTTP

    const res = spawnSync(process.execPath, ["run", "src/index.ts", "serve", "--hostname", "0.0.0.0", "--port", "0"], {
      cwd: cliDir,
      env,
      encoding: "utf8",
      timeout: 15_000,
    })
    expect(res.status).not.toBe(0)
    expect(res.stderr).toContain("Refusing to bind Chud Code server to non-loopback address")
  })
})
