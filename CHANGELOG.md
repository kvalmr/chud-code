# Changelog

## 0.2.0-rc7 (2026-12-08)

First release candidate built from this repository.

- **macOS shell sandbox:** in `--sandbox sandbox` and `strict` modes, sandboxed commands can no longer read Chud Code's data directory (session database and credential envelopes), apart from the current project's shell output, or write to Chud Code's cache, including when `XDG_*` directories are under a temporary directory. The sandboxing documentation now describes how macOS and Linux differ in temporary-directory access.
- **Plugins:** restored the root `@opencode/plugin` workspace dependency so TUI plugins resolve host modules directly instead of through asynchronous loaders.
- **Home screen:** the welcome header keeps the current model visible while a newly selected directory's model catalog loads, instead of briefly reporting that no model is available.
- **Tests and CI:** CI verifies release-channel (`rc`) builds. A nightly workflow runs every workspace's full test suite. Inherited test expectations were updated to match current behavior.
- **Repository:** removed internal planning notes and an unused benchmark harness, and restored maintainer guidance for the tool registry and system prompts.
- **Documentation:** rewrote the installation, development, testing, benchmarking and security documents for this release.

## 0.2.0-rc5 (2026-12-07)

### Highlights

- **Native Credentials:** Persist multi-kilobyte OAuth credentials in the macOS Keychain envelope without exposing subprocess secrets.
- **Workspace Trust:** Review repository extensions before they run, with fingerprint drift checks and authoritative deny rules.
- **Context Profiles:** Choose Classic, Lean or Experimental and inspect context use with Chudmeter.

See the [security advisories](docs/security/ADVISORIES.md) for the hardening included in these releases.
