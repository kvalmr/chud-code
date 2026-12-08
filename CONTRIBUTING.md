# Contributing to Chud Code

Chud Code is an independent terminal coding harness. Work against `main`, using Bun 1.4.4 and a frozen dependency installation.

1. Explain the concrete problem and keep the change focused.
2. Preserve terminal branding, plugin/protocol compatibility, local inference and supported platforms.
3. Run `bun --bun run check` and `bun run test`. Add focused tests for meaningful behavior changes; use isolated HOME/XDG state and mock inference.
4. For runtime or build changes, compile and run all three mock-runtime profiles as described in [testing](docs/TESTING.md).
5. Describe the change, verification results, compatibility implications and known limits in the pull request.

Never put real credentials, personal configuration, recordings of private inference, or generated binaries in a pull request. Report suspected vulnerabilities through [SECURITY.md](SECURITY.md).

Internal `@opencode/*` package names and protocol identifiers remain compatibility interfaces. Renaming them is not a cosmetic cleanup. Preserve MIT and third-party notices when moving or removing code.

Upstream improvements are welcome when they serve Chud Code. Review and import focused changes using [UPSTREAM_SYNC.md](docs/UPSTREAM_SYNC.md); upstream mergeability does not govern the product architecture.
