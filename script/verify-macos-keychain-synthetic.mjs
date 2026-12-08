#!/usr/bin/env node
/**
 * Chud Code — Safe Native macOS Keychain Synthetic Regression Script
 *
 * Runs strictly with synthetic canary credentials inside an isolated temporary directory
 * and a dedicated synthetic test account (`chud_synthetic_selftest_<random>`).
 *
 * Guarantees:
 * - NEVER reads, lists, modifies, or deletes any real user Keychain credentials.
 * - NEVER prints raw or encoded test secrets to stdout/stderr.
 * - Verifies >16 KB synthetic OAuth payload storage, AES-256-GCM + Keychain DEK readback,
 *   token rotation/overwrite, cleanup deletion, and compiled `./chud` CLI vault integration.
 *
 * Usage on Apple Silicon macOS:
 *   node ./script/verify-macos-keychain-synthetic.mjs [--bin ~/.local/bin/chud]
 */

import { spawnSync } from "node:child_process"
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"

const args = process.argv.slice(2)
let chudBin = path.join(os.homedir(), ".local", "bin", "chud")
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--bin" && args[i + 1]) {
    chudBin = path.resolve(args[i + 1])
    i++
  }
}

if (process.platform !== "darwin") {
  console.error("SKIP: verify-macos-keychain-synthetic.mjs requires native macOS (darwin).")
  process.exit(2)
}

const securityBin = "/usr/bin/security"
if (!existsSync(securityBin)) {
  console.error("FAIL: /usr/bin/security not found on macOS host.")
  process.exit(1)
}

const SERVICE = "ai.chud-code.credentials"
const testAccount = `chud_synthetic_selftest_${randomBytes(6).toString("hex")}`
const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "chud-keychain-selftest-"))

function cleanupKeychainItem() {
  spawnSync(securityBin, ["delete-generic-password", "-s", SERVICE, "-a", testAccount], {
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 10_000,
  })
}

try {
  // 1. Construct an 18 KB synthetic OAuth credential object with quotes, backslashes, Unicode, and newlines
  const syntheticPayload = JSON.stringify({
    type: "oauth",
    methodID: "chatgpt-token-sharing",
    access: "eyJhbGciOiJSUzI1NiJ9." + "A".repeat(8_500) + ".SyntheticSignature",
    refresh: "rt_synthetic_only_" + 'quotes"and\'slashes\\newline\nunicode_🔐日本語_' + "R".repeat(6_500),
    expires: Date.now() + 3_600_000,
    metadata: {
      clientID: "oaiapp_synthetic_selftest",
      email: "synthetic-selftest@invalid.example",
      scopes: ["openid", "profile", "email", "offline_access", "openai.organization.tokens.share"],
    },
  })
  const expectedSha256 = createHash("sha256").update(syntheticPayload, "utf8").digest("hex")
  const payloadBytes = Buffer.byteLength(syntheticPayload, "utf8")

  // 2. Execute Chud Code's 256-bit DEK + AES-256-GCM envelope protocol against real macOS `/usr/bin/security`
  const dek = randomBytes(32)
  const iv = randomBytes(12)
  const aad = Buffer.from(`${SERVICE}:${testAccount}`, "utf8")
  const cipher = createCipheriv("aes-256-gcm", dek, iv)
  cipher.setAAD(aad)
  const ciphertext = Buffer.concat([cipher.update(Buffer.from(syntheticPayload, "utf8")), cipher.final()])
  const tag = cipher.getAuthTag()

  const commandLine = `add-generic-password -U -s ${SERVICE} -a ${testAccount} -w dk1:${dek.toString("hex")}\n`
  if (Buffer.byteLength(commandLine, "utf8") >= 512) {
    throw new Error(`Command line exceeded 512-byte safety ceiling (${Buffer.byteLength(commandLine, "utf8")} B)`)
  }
  dek.fill(0)

  const storeRes = spawnSync(securityBin, ["-i"], {
    input: commandLine,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
    timeout: 15_000,
  })
  if (storeRes.status !== 0) {
    throw new Error(`Keychain store exited ${storeRes.status} (verify login Keychain is unlocked)`)
  }

  const envelopeFile = path.join(tmpRoot, "vault-keychain.json")
  writeFileSync(
    envelopeFile,
    JSON.stringify(
      {
        version: 1,
        entries: {
          [testAccount]: {
            alg: "aes-256-gcm",
            iv: iv.toString("base64"),
            tag: tag.toString("base64"),
            data: ciphertext.toString("base64"),
          },
        },
      },
      null,
      2,
    ),
    { mode: 0o600 },
  )

  // 3. Read back from real macOS Keychain & verify byte-for-byte decryption + GCM authentication tag
  const lookupRes = spawnSync(securityBin, ["find-generic-password", "-s", SERVICE, "-a", testAccount, "-w"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 15_000,
  })
  if (lookupRes.status !== 0) {
    throw new Error(`Keychain lookup exited ${lookupRes.status}`)
  }
  const storedKey = (lookupRes.stdout || "").trim()
  if (!/^dk1:[0-9a-f]{64}$/i.test(storedKey)) {
    throw new Error("Unexpected Keychain entry format")
  }
  const readDek = Buffer.from(storedKey.slice(4), "hex")
  const envData = JSON.parse(readFileSync(envelopeFile, "utf8")).entries[testAccount]
  const decipher = createDecipheriv("aes-256-gcm", readDek, Buffer.from(envData.iv, "base64"))
  decipher.setAAD(aad)
  decipher.setAuthTag(Buffer.from(envData.tag, "base64"))
  const decrypted = Buffer.concat([decipher.update(Buffer.from(envData.data, "base64")), decipher.final()]).toString(
    "utf8",
  )
  readDek.fill(0)

  const actualSha256 = createHash("sha256").update(decrypted, "utf8").digest("hex")
  if (actualSha256 !== expectedSha256 || decrypted !== syntheticPayload) {
    throw new Error("Decrypted readback did not match synthetic OAuth payload")
  }
  console.log(
    `PASS [1/3]: Native macOS Keychain stored & verified ${payloadBytes}-byte synthetic OAuth credential (sha256:${actualSha256.slice(0, 16)}...)`,
  )

  // 4. Verify Keychain item update (-U) & deletion
  const rotatedDek = randomBytes(32).toString("hex")
  const updateRes = spawnSync(securityBin, ["-i"], {
    input: `add-generic-password -U -s ${SERVICE} -a ${testAccount} -w dk1:${rotatedDek}\n`,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
    timeout: 15_000,
  })
  if (updateRes.status !== 0) {
    throw new Error(`Keychain update (-U) exited ${updateRes.status}`)
  }
  cleanupKeychainItem()
  const afterDel = spawnSync(securityBin, ["find-generic-password", "-s", SERVICE, "-a", testAccount, "-w"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 10_000,
  })
  if (afterDel.status !== 44) {
    throw new Error(`Expected exit 44 (errSecItemNotFound) after delete, got ${afterDel.status}`)
  }
  console.log("PASS [2/3]: Native macOS Keychain rotation (-U) and clean item deletion verified")

  // 5. If compiled `chud` binary is present, verify end-to-end `chud auth import` + `chud auth list` + `chud auth logout`
  //    with a 16 KB synthetic OAuth credential in an isolated temporary XDG/DB directory!
  if (existsSync(chudBin)) {
    const isoHome = path.join(tmpRoot, "iso-home")
    const importFile = path.join(tmpRoot, "synthetic-import.json")
    const synthCredID = `cred_synthetic_e2e_${randomBytes(6).toString("hex")}`
    writeFileSync(
      importFile,
      JSON.stringify([
        {
          id: synthCredID,
          integrationID: "openai",
          label: "Synthetic E2E Test",
          active: true,
          value: JSON.parse(syntheticPayload),
        },
      ]),
      { mode: 0o600 },
    )
    const childEnv = {
      ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/(?:API_KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|^CHUD_|^OPENCODE_|^AWS_|^AZURE_|^GOOGLE_)/i.test(name))),
      // Keep native HOME so /usr/bin/security can discover the login Keychain.
      // Chud configuration, DB and envelope files remain isolated by XDG roots.
      HOME: process.env.HOME ?? os.homedir(),
      XDG_CONFIG_HOME: path.join(isoHome, ".config"),
      XDG_DATA_HOME: path.join(isoHome, ".local", "share"),
      XDG_STATE_HOME: path.join(isoHome, ".local", "state"),
      XDG_CACHE_HOME: path.join(isoHome, ".cache"),
      CODEX_HOME: path.join(isoHome, ".codex"),
      CHUD_USE_OPENCODE_CONFIG: "0",
      CHUD_CREDENTIAL_STORE: "native",
      CHUD_DISABLE_MODELS_FETCH: "1",
      CHUD_DISABLE_FILEWATCHER: "1",
    }
    try {
      const imp = spawnSync(chudBin, ["--standalone", "auth", "import", importFile], {
        env: childEnv,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 30_000,
      })
      if (imp.status !== 0) {
        throw new Error(`chud auth import exited ${imp.status}`)
      }
      const list = spawnSync(chudBin, ["--standalone", "auth", "list", "--format", "json"], {
        env: childEnv,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 30_000,
      })
      if (list.status !== 0 || !list.stdout.includes("Synthetic E2E Test")) {
        throw new Error(`chud auth list failed to read back native Keychain OAuth credential (exit ${list.status})`)
      }
      // The import stored the credential in the native vault: its Keychain item exists (attributes only; no secret printed).
      const keychainItemStatus = () =>
        spawnSync(securityBin, ["find-generic-password", "-s", SERVICE, "-a", synthCredID], {
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 10_000,
        }).status
      if (keychainItemStatus() !== 0) {
        throw new Error("chud auth import did not create a native Keychain item for the synthetic credential")
      }
      const logout = spawnSync(chudBin, ["--standalone", "auth", "logout", "openai", synthCredID], {
        env: childEnv,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 30_000,
      })
      if (logout.status !== 0) {
        throw new Error(`chud auth logout exited ${logout.status}`)
      }
      const afterLogout = keychainItemStatus()
      if (afterLogout !== 44) {
        throw new Error(`Expected exit 44 (errSecItemNotFound) after chud auth logout, got ${afterLogout}`)
      }
    } finally {
      spawnSync(securityBin, ["delete-generic-password", "-s", SERVICE, "-a", synthCredID], {
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 10_000,
      })
    }
    console.log(`PASS [3/3]: Compiled chud binary (${chudBin}) native Keychain import/readback/logout verified`)
  } else {
    console.log(`SKIP [3/3]: Compiled chud binary not found at ${chudBin} (pass --bin <path-to-chud> to include CLI check)`)
  }

  console.log("ALL NATIVE MACOS KEYCHAIN SYNTHETIC CHECKS PASSED.")
} finally {
  cleanupKeychainItem()
  rmSync(tmpRoot, { recursive: true, force: true })
}
