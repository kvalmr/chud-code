# Provider Configuration & Precedence

Chud Code supports independent cloud providers, self-hosted OpenAI-compatible gateways, and local inference backends without any dependency on hosted OpenCode services (`opencode.ai` / OpenCode Zen / OpenCode Go).

## 1. Interactive Setup vs. Declarative Config

- **TUI setup:** Run `/connect` for cloud API keys and OAuth sign-ins, `/local` for local or custom OpenAI-compatible endpoints (`llama.cpp`, `Ollama`, `LM Studio`, `LiteLLM`, `vLLM`, `SGLang`), and `/providers` to edit, diagnose, or remove custom providers.
- **CLI setup:** Run `chud auth login` (cloud/gateway integrations) or `chud auth login local` (local/custom OpenAI-compatible wizard).
- **Config files:** Place JSON or JSONC configuration in `~/.config/chud-code/chud.jsonc` (or `chud.json`), project `chud.json(c)`, or `.chud/chud.json(c)`. System roots are `/etc/chud-code` on Linux, `/Library/Application Support/chud-code` on macOS, and `%ProgramData%\chud-code` on Windows.
- **Secret separation:** Interactive flows store API keys and OAuth tokens in the operating system's credential store (macOS Keychain, Linux Secret Service or Windows DPAPI), with only a pointer in `~/.local/share/chud-code/chud.db`. Where no credential store is available, they fall back to the owner-only `chud.db` unless `CHUD_CREDENTIAL_STORE=native` is set. Secrets are never written to `chud.jsonc` or OpenCode's database. See [credentials](security/CREDENTIALS.md). Newly created config files default to mode `0600`, and JSONC comments/unrelated settings are preserved across `/local` and `/providers` updates.

## 2. Example Custom / Local Provider Entry

```jsonc
{
  "model": "llamacpp/qwen3-coder-30b",
  "providers": {
    "llamacpp": {
      "name": "Local llama.cpp",
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {
        "baseURL": "http://127.0.0.1:8080/v1",
        "timeout": 300000
      },
      "models": {
        "qwen3-coder-30b": {
          "name": "Qwen3 Coder 30B",
          "capabilities": { "tools": true, "input": ["text"], "output": ["text"] },
          "limit": { "context": 65536, "output": 8192 }
        }
      }
    }
  }
}
```

If an endpoint requires authentication and you configure it manually instead of via `/local`, reference an environment variable (`"apiKey": "{env:LOCAL_MODEL_API_KEY}"`) rather than committing plaintext keys. Such a variable is forwarded to shell commands the agent runs unless it is on the [scrub list](security/CREDENTIALS.md#4-subprocess-environment-secret-scrubbing); storing the key through `/local` avoids that. See [LOCAL_INFERENCE.md](LOCAL_INFERENCE.md) for backend-specific tool-calling flags and diagnostics.

## 3. Model Catalog & Environment Controls

- **Model metadata catalog:** Public provider/model metadata is fetched from `https://models.dev` (`/api.json`), backed by a bundled offline snapshot so Chud Code starts and runs offline without network access.
- **Catalog overrides:**
  - `CHUD_DISABLE_MODELS_FETCH=1`: Never fetch external catalog metadata; use only the bundled snapshot and local config.
  - `CHUD_MODELS_URL=<url>` / `CHUD_MODELS_PATH=<file>`: Override the catalog URL or local JSON snapshot path.
- **Config & isolation overrides:**
  - `CHUD_CONFIG_DIR`, `CHUD_CONFIG`, `CHUD_CONFIG_CONTENT`, `CHUD_CLI_CONFIG_CONTENT`, `CHUD_DB`, `CHUD_RUNTIME_DIR`.
  - Legacy `opencode.json` / `.opencode/` files and `OPENCODE_CONFIG_*` overrides are ignored unless `CHUD_USE_OPENCODE_CONFIG=1` is explicitly set.
  - Standard provider SDK environment variables (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, AWS/Vertex ADC) remain supported when present in the process environment.
