# Developing Chud Code

Use Bun 1.4.4. The default branch is `main`.

- Install with `bun install --frozen-lockfile`; develop with `bun run dev --standalone`.
- Run `bun --bun run check` for lint and typechecks (`--bun` lets oxlint load its TypeScript plugins), `bun run typecheck:tsc`, and `bun run test` for the standard regression gate. Run focused tests from their package directory.
- Compile verification builds with `CHUD_VERSION=<version> CHUD_CHANNEL=rc bun run build`. The `local` and `dev` channels turn on experimental flags by default (`local` also uses a separate `chud-local.db`), so they are for development only. Build outputs belong in ignored directories.
- Use isolated HOME/XDG roots and the mock-provider harnesses for automated verification. Never attach to an installed OpenCode service or read existing credentials.
- Preserve the Braille portrait, amber and purple theme, Chud commands, runtime profiles, and trust and permission boundaries. Use semantic theme tokens.
- Keep package boundaries: Schema → Core/Protocol → Server; Client depends on Schema/Protocol, not Core/Server. Preserve the `@opencode/*` identifiers that plugins and protocols depend on.
- After changing Protocol or Server HTTP contracts, regenerate the client with `bun run generate:client`; do not hand-edit generated clients.
- Keep dependency versions pinned. Do not upgrade dependencies as part of unrelated changes.
- Keep changes focused, document security implications, and include the checks that support the change. Use conventional commit messages.

See [CONTRIBUTING.md](CONTRIBUTING.md), [development](docs/DEVELOPMENT.md) and [testing](docs/TESTING.md).
