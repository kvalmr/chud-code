# Chud Code — Credential Vaults, File ACLs & Secret Scrubbing

Chud Code protects provider API keys, OAuth tokens, and server control-plane secrets across four layers: **OS-native credential vaults**, **strict owner-only file permissions/ACLs**, **origin-bound HTTP & Code Mode isolation**, and **child-process environment scrubbing**.

---

## 1. Storage Modes (`CHUD_CREDENTIAL_STORE`)

`Credential.Service` (`packages/core/src/credential.ts` + `packages/core/src/credential/vault.ts`) supports three storage modes controlled by `CHUD_CREDENTIAL_STORE`:

| Mode | Configuration | Behavior |
| --- | --- | --- |
| `auto` **(Default)** | Unset or `CHUD_CREDENTIAL_STORE=auto` | Uses the platform's native OS credential vault when available and unlocked; falls back cleanly to owner-restricted SQLite (`chud.db`) on headless SSH/container hosts where no OS keyring session exists |
| `native` | `CHUD_CREDENTIAL_STORE=native` (`keychain` / `vault`) | **Requires** the native OS vault; **fails closed** (`VaultUnavailableError`) if unavailable or locked rather than writing plaintext secrets to `chud.db` |
| `sqlite` | `CHUD_CREDENTIAL_STORE=sqlite` (`db` / `file`) | Stores credentials directly in `~/.local/share/chud-code/chud.db` protected by owner-only permissions (`0600` on POSIX; explicit user-only `icacls` ACL on Windows) |

---

## 2. Native OS Vault Backends

When storing a secret in a native vault, Chud Code writes only an `External` pointer record (`methodID: "__chud_vault__"`) into `chud.db` and stores the secret payload in the OS vault under service `ai.chud-code.credentials`:

| Platform | Backend Identifier | Underlying OS Mechanism | Secret Passing & Disclosure Hygiene |
| --- | --- | --- | --- |
| **macOS** (`darwin-arm64` **Verified Primary**; `darwin-x64` Experimental) | `macos-keychain` | Per-credential 256-bit CSPRNG Data Encryption Key (`dk1:<64-hex>`) in Login Keychain (`/usr/bin/security -i`) + AES-256-GCM authenticated ciphertext (`AAD = "ai.chud-code.credentials:" + credentialID`) in owner-only (`0600`) `vault-keychain.json` | Fixed-length `<= 180`-byte DEK command passed over **`stdin`** (avoiding Apple's 4,096-byte `BUFSIZ` `security -i` truncation on multi-KB OAuth tokens; natively verified on Apple Silicon M3 with `CHUD_CREDENTIAL_STORE=native` & OpenAI OAuth); user tokens/emails never touch `argv` or `/usr/bin/security` |
| **Linux / WSL2** (`linux-x64` Verified Primary; `linux-arm64` Experimental) | `linux-secret-service` | Freedesktop Secret Service (`gnome-keyring` / `kwallet`) via `secret-tool` when `DBUS_SESSION_BUS_ADDRESS` is active | Secret payload piped over **`stdin`** — never passed in `argv`; subprocess `stdout`/`stderr` never propagated on failure |
| **Windows** (`windows-x64` & `windows-arm64` Experimental until natively verified) | `windows-dpapi` | Current-user Windows Data Protection API (`[System.Security.Cryptography.ProtectedData]::Protect(..., CurrentUser)`) stored in `%LOCALAPPDATA%\...` / `~/.local/share/chud-code/vault-dpapi.json` with owner-only `icacls` ACL | Base64 secret piped over **`stdin`** to `powershell.exe -NoProfile -NonInteractive` — never passed in `argv`; subprocess `stdout`/`stderr` never propagated on failure |

### Large OAuth Token Persistence, Verified Readback & Zero-Disclosure Error Boundary

1. **Unlimited-Size macOS Keychain Envelope (`dk1:<64-hex>` + `vault-keychain.json`)**: Apple's `/usr/bin/security -i` reads interactive commands with a fixed 4,096-byte (`BUFSIZ`) buffer, which previously truncated multi-kilobyte OAuth payloads (`refresh` + JWT `access` + `metadata`). Chud Code generates a fresh 256-bit CSPRNG DEK per credential write/rotation, stores only `dk1:<64-hex>` in the Login Keychain (`< 180` bytes on `stdin`), encrypts the full JSON credential with **AES-256-GCM** (96-bit IV, 128-bit authentication tag, credential-bound `AAD`) in atomic `0600` `vault-keychain.json`, zeroizes `dek` buffers in `finally`, and retains read compatibility with the short hex Keychain entries written by releases before 0.2.0-rc5.
2. **Write-Then-Verify (`putVerified`)**: Every vault write immediately reads back and decrypts the stored entry, verifying byte-for-byte equality before `chud.db` replaces or deletes any existing SQLite secret (`VaultVerificationError` rolls back and restores any prior secret on mismatch so credentials are never lost).
3. **Plaintext Compaction (`migrateToNativeVault`)**: Migrating legacy plaintext rows in `chud.db` replaces each row with an `External` `__chud_vault__` pointer, checkpoints the WAL (`PRAGMA wal_checkpoint(TRUNCATE)`), and runs **`VACUUM`** so residual plaintext pages are purged from `chud.db` and `chud.db-wal`.
4. **Zero-Disclosure Vault Error Boundary (`CHUD-SEC-015`)**: All OS vault backends classify subprocess failures into allowlisted `VaultDiagnostic` categories (`keychain_locked`, `access_denied`, `timeout`, `nonzero_exit`, etc.) with an opaque correlation ID (`vault_<8hex>`) without ever copying subprocess `stdout` or `stderr` into errors, logs (`--print-logs --log-level debug`), HTTP responses, CLI output, TUI notifications, or runtime telemetry. `Schema.decodeUnknownSync` and `JSON.parse` on credential payloads are wrapped in `decodeSafely` so Effect `ParseError` messages never embed raw credential objects, and authentication flows report stage-specific errors distinguishing OAuth authorization, token exchange, and post-authorization vault persistence failures.

---

## 3. Cross-Platform Owner-Only File Permissions & ACLs

`FileSecurity` (`packages/util/src/file-security.ts`) enforces owner-only access on all sensitive Chud Code state files (`chud.db`, `chud.db-wal`, `chud.db-shm`, `vault-keychain.json`, `vault-dpapi.json`, `chud.jsonc`, `workspace-trust.json`, and `service.json`):

- **Linux & macOS (POSIX)**: Directories created/clamped to `0700`; files written atomically via `0600` temporary sibling file + `rename` (eliminating default-umask `0644` race windows).
- **Native Windows (NTFS)**: Strips inherited directory ACEs and grants access exclusively to `NT AUTHORITY\SYSTEM` (`*S-1-5-18`), `BUILTIN\Administrators` (`*S-1-5-32-544`), and the current user via `%SystemRoot%\System32\icacls.exe <path> /inheritance:r /grant:r ...` (using well-known SIDs so localized non-English Windows installations work identically).

> **Important Threat-Model Honesty**: Neither POSIX `0600`, Windows DPAPI (`CurrentUser`), nor unlocked login keyrings stop malicious code already executing unsandboxed under **the same OS user account**. That is why Chud Code pairs credential storage with **Workspace Trust** (blocking untrusted plugins/MCPs) and **OS Shell Sandboxing** (`--sandbox` hiding Chud Code's configuration, data and state directories from shell commands, except the current project's shell-output directory and a workspace located inside them; see [SANDBOXING.md](SANDBOXING.md)).

---

## 4. Subprocess Environment Secret Scrubbing

`EnvSanitize.sanitizeChildEnv` (`packages/core/src/shell/env-sanitize.ts`) filters the environment passed to `shell` tool commands (`shell.ts`) and local `stdio` MCP servers (`mcp/stdio.ts`). Matching is by exact variable name:

1. **Always scrubbed:** `CHUD_PASSWORD`, `CHUD_SERVER_PASSWORD`, `OPENCODE_PASSWORD`, `OPENCODE_SERVER_PASSWORD`, `OPENCODE_PTY_HANDOFF`.
2. **Scrubbed by default:** common provider API keys: `OPENAI_API_KEY`, `AZURE_OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_API_KEY`, `GEMINI_API_KEY`, `GOOGLE_GENERATIVE_AI_API_KEY`, `VERTEX_API_KEY`, `OPENROUTER_API_KEY`, `DEEPSEEK_API_KEY`, `XAI_API_KEY`, `GROQ_API_KEY`, `MISTRAL_API_KEY`, `TOGETHER_API_KEY`, `FIREWORKS_API_KEY`, `PERPLEXITY_API_KEY`, `COHERE_API_KEY`, `CEREBRAS_API_KEY`, `SAMBANOVA_API_KEY`, `REPLICATE_API_TOKEN`, `HUGGINGFACE_HUB_TOKEN`, `HF_TOKEN`, `OPENCODE_API_KEY`, `CHUD_API_KEY`. Set `CHUD_PASSTHROUGH_PROVIDER_ENV=1` only when a trusted script run inside `chud` needs one of them.
3. **Forwarded:** every other variable, so `git` and developer tools keep working. This includes credential-bearing variables such as `GITHUB_TOKEN`, `AWS_*`, `SSH_AUTH_SOCK` and any gateway key not listed above (for example a `LITELLM_API_KEY` you reference with `{env:LITELLM_API_KEY}`). The OS shell sandbox does not change the environment. MCP `server.environment` entries configured in trusted configuration are passed as configured.

If a variable must not reach model-run commands, don't export it in the shell that starts `chud`. Store provider keys through `/connect`, `/local` or `chud auth login` instead.

---

## 5. Additional Credential Protections

- **Zero Secrets in `chud.jsonc` or Telemetry**: `/connect`, `/local`, and `/providers` never write API keys to `chud.jsonc`, runtime `.jsonl` journals, or diagnostic logs.
- **Origin-Bound Custom Provider Keys (`CHUD-SEC-001`)**: Stored custom provider keys are bound to `URL.origin` (`protocol + host + port`) and are never sent when probing or diagnosing a different origin.
- **Code Mode Isolation (`CHUD-SEC-002`)**: Model-generated Code Mode scripts (`opencode:///api/...`) receive `403 Forbidden` on `/api/credential*`, `/api/chud/provider/*`, and `/api/chud/workspace/trust*`.
- **Masked Terminal Buffers**: TUI API key inputs render `•` bullets in the terminal cell buffer while keeping raw characters internal.

![Chud Code — wizard masked key](../screenshots/tui-wizard-masked-key.png)
