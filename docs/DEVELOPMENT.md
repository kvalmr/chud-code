# Development

Use Bun **1.4.4**, Git and the committed lockfile. Python 3 is used by the verification and packaging scripts, not by the installed executable.

```bash
bun install --frozen-lockfile
bun run dev --standalone
bun --bun run check
bun run typecheck:tsc
bun run test
CHUD_VERSION=0.2.0-dev CHUD_CHANNEL=rc bun run build
```

`bun --bun run check` runs oxlint and the TypeScript typechecks under Bun, which oxlint needs to load its TypeScript plugins.

The build writes `packages/cli/dist/chud-<platform>-<arch>/bin/chud` (`chud.exe` on Windows), replacing that ignored output directory. To keep other builds, call `packages/cli/script/build.ts` directly with `--outdir=<path>`.

## Build channels

`CHUD_CHANNEL` selects release behavior at build time:

| Channel        | Experimental flags                                      | Database        |
| -------------- | ------------------------------------------------------- | --------------- |
| `latest`, `rc` | Off unless enabled in configuration or `OPENCODE_FLAGS` | `chud.db`       |
| `dev`          | On by default                                           | `chud.db`       |
| `local`        | On by default                                           | `chud-local.db` |

Use `rc` or `latest` for anything that verifies release behavior, including `script/verify-chud-runtime.py`. Use `local` when you want every experimental feature on and a database separate from your regular sessions.

## Release builds

For all six release targets, install every platform's optional native packages, compile and package:

```bash
bun install --frozen-lockfile --os='*' --cpu='*' --libc='*'
CHUD_VERSION=0.2.0-dev CHUD_CHANNEL=rc bun run build:all
python3 script/package-release.py --version 0.2.0-dev
```

Packaging writes `release-artifacts/<version>/` with six archives, both installers, a CycloneDX SBOM and `SHA256SUMS`. `CHUD_TARGET` accepts `linux-x64`, `linux-arm64`, `darwin-arm64`, `darwin-x64`, `windows-x64` and `windows-arm64` for focused builds. Cross-compiling a target does not test it; native testing is a separate step.

Compiled binaries embed the absolute path of the build directory. Build releases from a neutral directory such as `/var/tmp/chud-build` so the binaries do not contain a personal path.

## Notes

The internal `@opencode/*` package names preserve plugin and client compatibility. Product versions and repository metadata belong to Chud Code. The CLI build is terminal-only; no desktop or web application build is needed.

After HTTP contract changes, run `bun run generate:protocol` and `bun run generate:client`, and review the generated diffs. Native PTY preparation runs automatically after installation.

Use `bun run chud:install` only for a build you intend to install. For automated checks, isolate HOME/XDG and the install directory, and never attach development verification to an installed OpenCode service. See [TESTING.md](TESTING.md).
