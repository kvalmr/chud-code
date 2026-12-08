import { mkdtemp, mkdir, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

const root = path.resolve(import.meta.dirname, "..")
const home = await mkdtemp(path.join(os.tmpdir(), "chud-tests-"))
const env = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key]) => !/(?:API_KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|^CHUD_|^OPENCODE_|^AWS_|^AZURE_|^GOOGLE_)/i.test(key),
  ),
)
const isolated = {
  ...env,
  HOME: home,
  XDG_CONFIG_HOME: path.join(home, "config"),
  XDG_DATA_HOME: path.join(home, "data"),
  XDG_CACHE_HOME: path.join(home, "cache"),
  XDG_STATE_HOME: path.join(home, "state"),
  CHUD_DISABLE_MODELS_FETCH: "1",
  CHUD_DISABLE_FILEWATCHER: "1",
}
const suites: [string, string[]][] = [
  ["schema", []],
  ["util", []],
  ["theme", []],
  ["protocol", []],
  ["client", []],
  ["ai", []],
  ["http-recorder", []],
  ["httpapi-codegen", []],
  ["plugin-browser", []],
  [
    "core",
    [
      "test/preload.test.ts",
      "test/command.test.ts",
      "test/plugin/command.test.ts",
      "test/plugin/chud.test.ts",
      "test/chud-runtime.test.ts",
      "test/plugin/chud-runtime.test.ts",
      "test/chud-independence.test.ts",
      "test/chud-security-hardening.test.ts",
      "test/shell-sandbox-policy.test.ts",
      "test/chud-vault-disclosure.test.ts",
      "test/tool-webfetch.test.ts",
      "test/codemode.test.ts",
      "test/config/discovery.test.ts",
      "test/config/command.test.ts",
      "test/config/agent.test.ts",
      "test/permission.test.ts",
      "test/plugin/plan.test.ts",
      "test/plugin/supervisor.test.ts",
      "test/plugin/models-dev.test.ts",
      "test/plugin/provider-opencode.test.ts",
      "test/credential.test.ts",
      "test/credential-refresh.test.ts",
      "test/integration.test.ts",
      "test/integration-refresh.test.ts",
      "test/plugin/provider-chatgpt.test.ts",
      "test/storage-failure.test.ts",
    ],
  ],
  ["server", []],
  [
    "cli",
    [
      "test/flag.test.ts",
      "test/config.test.ts",
      "test/debug-paths.test.ts",
      "test/env.test.ts",
      "test/service-config.test.ts",
      "test/chud-isolation.test.ts",
      "test/chud-serve-security.test.ts",
      "test/chud-installer-security.test.ts",
      "test/upgrade.test.ts",
      "test/updater-install.test.ts",
      "test/web-ui.test.ts",
      "test/acp/permission.test.ts",
      "test/import-boundaries.test.ts",
    ],
  ],
  [
    "tui",
    [
      "test/chud.test.tsx",
      "test/chud-onboarding.test.tsx",
      "test/theme.test.ts",
      "test/plugin-discovery.test.ts",
      "test/plugin-source.test.ts",
      "test/command-selection.test.tsx",
      "test/session-interrupt-rearm.test.tsx",
      "test/session-permission-order.test.tsx",
    ],
  ],
  ["latex", []],
  ["merman", []],
  ["codemode", []],
  ["plugin", []],
  ["simulation", []],
  ["script", []],
]
const all = process.argv.includes("--all")
const failed: string[] = []
try {
  await mkdir(isolated.XDG_DATA_HOME, { recursive: true })
  const pkg = await Bun.file(path.join(root, "package.json")).json()
  const selected = all
    ? (
        await Promise.all(
          pkg.workspaces.packages.map(async (directory: string) => ({
            directory,
            pkg: await Bun.file(path.join(root, directory, "package.json")).json(),
          })),
        )
      )
        .filter((p) => p.pkg.scripts?.test)
        .map((p) => [p.directory.slice("packages/".length), []] as [string, string[]])
    : suites.filter(([name]) => process.argv.length === 2 || process.argv.slice(2).includes(name))
  for (const [name, files] of selected) {
    console.log(`\nTesting Chud Code ${name}`)
    const result = Bun.spawn([process.execPath, "run", "test", ...files], {
      cwd: path.join(root, "packages", name),
      env: isolated,
      stdout: "inherit",
      stderr: "inherit",
    })
    const code = await result.exited
    if (code === 0) continue
    process.exitCode = code
    failed.push(name)
    // The standard gate stops at the first failing suite; --all runs every suite and reports them together.
    if (!all) break
  }
  if (failed.length > 0) console.error(`\nFailing Chud Code suites: ${failed.join(", ")}`)
} finally {
  await rm(home, { recursive: true })
}
