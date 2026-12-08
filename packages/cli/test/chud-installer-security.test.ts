import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { spawnSync } from "node:child_process"
import { existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"

const repoRoot = path.resolve(import.meta.dir, "../../..")
const installSh = path.join(repoRoot, "install.sh")
const uninstallSh = path.join(repoRoot, "script", "uninstall-chud.sh")

function sha256File(filepath: string): string {
  return createHash("sha256").update(readFileSync(filepath)).digest("hex")
}

describe("Chud Code cross-platform installer, archive safety, and workflow pinning", () => {
  test.skipIf(process.platform === "win32")(
    "enforces HTTPS, SHA-256 before extraction, tar traversal/symlink rejection, coexistence, and symlink-safe purge",
    async () => {
      const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "chud-installer-sec-"))
      try {
        // 1. Bash syntax checks
        for (const script of [installSh, path.join(repoRoot, "script", "install-chud.sh"), uninstallSh]) {
          const check = spawnSync("bash", ["-n", script], { encoding: "utf8" })
          expect(check.status, check.stderr).toBe(0)
        }

        const installDir = path.join(tmp, "bin")
        const fakeHome = path.join(tmp, "home")
        const fixtureEnv = {
          ...process.env,
          HOME: fakeHome,
          XDG_CONFIG_HOME: path.join(fakeHome, ".config"),
          XDG_DATA_HOME: path.join(fakeHome, ".local/share"),
          XDG_CACHE_HOME: path.join(fakeHome, ".cache"),
          XDG_STATE_HOME: path.join(fakeHome, ".local/state"),
        }
        mkdirSync(installDir, { recursive: true })
        mkdirSync(fakeHome, { recursive: true })

        // 2. Rejects non-HTTPS download URL
        const httpAttempt = spawnSync(
          "bash",
          [
            installSh,
            "--base-url",
            "http://insecure.example.com/releases",
            "--version",
            "0.2.0",
            "--install-dir",
            installDir,
          ],
          { encoding: "utf8", env: fixtureEnv },
        )
        expect(httpAttempt.status).not.toBe(0)
        expect(httpAttempt.stderr).toContain("Refusing insecure non-HTTPS download URL")

        // Build a valid mock Chud Code archive
        const stageValid = path.join(tmp, "stage-valid")
        mkdirSync(stageValid, { recursive: true })
        const mockBinContent = [
          "#!/usr/bin/env bash",
          "# Embedded markers: Chud Code / chud-code",
          'if [[ "${1:-}" == "--version" ]]; then echo "chud 0.2.0-rc4"; exit 0; fi',
          "exit 0",
          "",
        ].join("\n")
        writeFileSync(path.join(stageValid, "chud"), mockBinContent, { mode: 0o755 })
        writeFileSync(path.join(stageValid, "LICENSE"), "MIT\n")
        writeFileSync(path.join(stageValid, "NOTICE"), "Notice\n")

        const validArchive = path.join(tmp, "chud-0.2.0-rc4-test.tar.gz")
        expect(spawnSync("tar", ["-czf", validArchive, "-C", stageValid, "chud", "LICENSE", "NOTICE"]).status).toBe(0)

        // 3. Rejects tampered SHA-256 BEFORE extracting or installing
        const badSums = path.join(tmp, "BAD_SHA256SUMS")
        writeFileSync(badSums, `${"0".repeat(64)}  ${path.basename(validArchive)}\n`)
        const badShaRes = spawnSync(
          "bash",
          [installSh, "--archive", validArchive, "--checksum-file", badSums, "--install-dir", installDir],
          { encoding: "utf8", env: fixtureEnv },
        )
        expect(badShaRes.status).not.toBe(0)
        expect(badShaRes.stderr).toContain("SHA-256 verification FAILED")
        expect(existsSync(path.join(installDir, "chud"))).toBeFalse()

        // 4. Rejects archive containing unexpected or symlink entries even when SHA-256 matches
        const stageSymlink = path.join(tmp, "stage-symlink")
        mkdirSync(stageSymlink, { recursive: true })
        symlinkSync("/etc/passwd", path.join(stageSymlink, "chud"))
        const symlinkArchive = path.join(tmp, "chud-symlink.tar.gz")
        expect(spawnSync("tar", ["-czf", symlinkArchive, "-C", stageSymlink, "chud"]).status).toBe(0)
        const symlinkSums = path.join(tmp, "SYMLINK_SUMS")
        writeFileSync(symlinkSums, `${sha256File(symlinkArchive)}  ${path.basename(symlinkArchive)}\n`)
        const symlinkRes = spawnSync(
          "bash",
          [installSh, "--archive", symlinkArchive, "--checksum-file", symlinkSums, "--install-dir", installDir],
          { encoding: "utf8", env: fixtureEnv },
        )
        expect(symlinkRes.status).not.toBe(0)
        expect(symlinkRes.stderr).toContain("Refusing archive containing symbolic or hard links")

        const stageUnexpected = path.join(tmp, "stage-unexpected")
        mkdirSync(stageUnexpected, { recursive: true })
        writeFileSync(path.join(stageUnexpected, "chud"), mockBinContent, { mode: 0o755 })
        writeFileSync(path.join(stageUnexpected, "postinstall.sh"), "echo pwned\n")
        const unexpectedArchive = path.join(tmp, "chud-unexpected.tar.gz")
        expect(
          spawnSync("tar", ["-czf", unexpectedArchive, "-C", stageUnexpected, "chud", "postinstall.sh"]).status,
        ).toBe(0)
        const unexpectedSums = path.join(tmp, "UNEXPECTED_SUMS")
        writeFileSync(unexpectedSums, `${sha256File(unexpectedArchive)}  ${path.basename(unexpectedArchive)}\n`)
        const unexpectedRes = spawnSync(
          "bash",
          [installSh, "--archive", unexpectedArchive, "--checksum-file", unexpectedSums, "--install-dir", installDir],
          { encoding: "utf8", env: fixtureEnv },
        )
        expect(unexpectedRes.status).not.toBe(0)
        expect(unexpectedRes.stderr).toContain("Refusing archive containing unexpected entry")

        // 5. Protects unrelated `chud` executable unless --force is passed
        writeFileSync(path.join(installDir, "chud"), "#!/bin/sh\necho unrelated-tool\n", { mode: 0o755 })
        const validSums = path.join(tmp, "SHA256SUMS")
        writeFileSync(validSums, `${sha256File(validArchive)}  ${path.basename(validArchive)}\n`)

        const collisionRes = spawnSync(
          "bash",
          [installSh, "--archive", validArchive, "--checksum-file", validSums, "--install-dir", installDir],
          { encoding: "utf8", env: fixtureEnv },
        )
        expect(collisionRes.status).not.toBe(0)
        expect(collisionRes.stderr).toContain("not recognized as Chud Code")

        // Remove collision and verify clean install + in-place upgrade + config preservation
        await fs.unlink(path.join(installDir, "chud"))
        const userConfigDir = path.join(fakeHome, ".config", "chud-code")
        mkdirSync(userConfigDir, { recursive: true })
        writeFileSync(path.join(userConfigDir, "chud.jsonc"), '{"model":"llamacpp/qwen3"}\n')
        writeFileSync(path.join(installDir, "opencode"), "#!/bin/sh\necho opencode\n", { mode: 0o755 })

        const okInstall = spawnSync(
          "bash",
          [installSh, "--archive", validArchive, "--checksum-file", validSums, "--install-dir", installDir],
          { encoding: "utf8", env: fixtureEnv },
        )
        expect(okInstall.status, okInstall.stderr).toBe(0)
        expect(okInstall.stdout).toContain("chud 0.2.0-rc4")

        // Upgrade in place succeeds because installed binary IS recognized as Chud Code
        const okUpgrade = spawnSync(
          "bash",
          [installSh, "--archive", validArchive, "--checksum-file", validSums, "--install-dir", installDir],
          { encoding: "utf8", env: fixtureEnv },
        )
        expect(okUpgrade.status, okUpgrade.stderr).toBe(0)

        // Default uninstall preserves config & opencode binary
        const okUninstall = spawnSync("bash", [uninstallSh], {
          encoding: "utf8",
          env: { ...fixtureEnv, CHUD_INSTALL_DIR: installDir },
        })
        expect(okUninstall.status, okUninstall.stderr).toBe(0)
        expect(existsSync(path.join(installDir, "chud"))).toBeFalse()
        expect(existsSync(path.join(installDir, "opencode"))).toBeTrue()
        expect(existsSync(path.join(userConfigDir, "chud.jsonc"))).toBeTrue()

        // --purge removes symlinked directory link without deleting symlink target contents
        const outsideImportant = path.join(tmp, "important-external-data")
        mkdirSync(outsideImportant, { recursive: true })
        writeFileSync(path.join(outsideImportant, "keep.txt"), "DO_NOT_DELETE")
        const cacheParent = path.join(fakeHome, ".cache")
        mkdirSync(cacheParent, { recursive: true })
        symlinkSync(outsideImportant, path.join(cacheParent, "chud-code"))

        const purgeRes = spawnSync("bash", [uninstallSh, "--purge"], {
          encoding: "utf8",
          env: { ...fixtureEnv, CHUD_INSTALL_DIR: installDir },
        })
        expect(purgeRes.status, purgeRes.stderr).toBe(0)
        expect(existsSync(path.join(outsideImportant, "keep.txt"))).toBeTrue()
        expect(lstatSync(path.join(cacheParent, "chud-code"), { throwIfNoEntry: false })).toBeUndefined()
      } finally {
        await fs.rm(tmp, { recursive: true, force: true })
      }
    },
  )

  test("pins all third-party GitHub Actions to 40-char commit SHAs and avoids workflow_dispatch script injection", () => {
    for (const wf of ["ci.yml", "release-build.yml"]) {
      const content = readFileSync(path.join(repoRoot, ".github", "workflows", wf), "utf8")
      const usesMatches = [...content.matchAll(/^\s*-?\s*uses:\s*([^\s#]+)/gm)]
      expect(usesMatches.length).toBeGreaterThan(0)
      for (const match of usesMatches) {
        const ref = match[1]!
        expect(ref).toMatch(/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+@[0-9a-f]{40}$/)
      }
      // Ensure inputs are never interpolated directly inside `run:` shell blocks
      const lines = content.split("\n")
      let inRunBlock = false
      let runIndent = 0
      for (const line of lines) {
        const runStart = /^(\s*)run:\s*\|/.exec(line)
        if (runStart) {
          inRunBlock = true
          runIndent = runStart[1]!.length
          continue
        }
        if (inRunBlock) {
          if (line.trim() !== "" && line.search(/\S/) <= runIndent) {
            inRunBlock = false
          } else {
            expect(line).not.toContain("${{ inputs.")
          }
        }
      }
    }

    // Verify PowerShell installer/uninstaller scripts exist and contain mandatory SHA-256 & reparse-point guards
    const psInstall = readFileSync(path.join(repoRoot, "install.ps1"), "utf8")
    expect(psInstall).toContain("Get-FileHash")
    expect(psInstall).toContain("ReparsePoint")
    expect(psInstall).not.toContain("-ExecutionPolicy Bypass")

    const psUninstall = readFileSync(path.join(repoRoot, "script", "uninstall-chud.ps1"), "utf8")
    expect(psUninstall).toContain("ReparsePoint")
    expect(psUninstall).toContain("[System.IO.Directory]::Delete($full, $false)")
  })
})
