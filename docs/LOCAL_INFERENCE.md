# Local & Self-Hosted Inference Guide

Chud Code is built around a **Bring Your Own Intelligence** model: you can run completely local or self-hosted models without relying on any hosted OpenCode services or external accounts.

![Local Inference Wizard — Backends](screenshots/tui-wizard-backends.png)

## 1. Interactive Setup (`/local` & CLI)

From a fresh or existing installation, launch the interactive setup wizard in the TUI or CLI:

```sh
# Inside the TUI:
/local          # Open Local & Custom Inference setup wizard
/connect        # Select "Local & Custom Inference" at the top of the list
/providers      # Inspect, edit, diagnose, or remove configured custom providers

# From the CLI (headless / scriptable interactive wizard):
chud auth login local
```

The wizard performs **metadata-only discovery** (`GET /v1/models` or `/api/tags`), displays honest capability provenance (`provider-declared` vs. `user-override` vs. `unknown`), keeps **`Classic`** as the default runtime profile unless you choose **`Lean`** or **`Experimental`**, masks API keys with `•` bullets in the terminal buffer, and writes non-destructively to `~/.config/chud-code/chud.jsonc`. API keys go to your operating system's credential store (macOS Keychain, Linux Secret Service or Windows DPAPI). Where none is available, they fall back to the owner-only `chud.db` database unless `CHUD_CREDENTIAL_STORE=native` is set ([credentials](security/CREDENTIALS.md)).

![Local Inference Wizard — Review & Save](screenshots/tui-wizard-review.png)

> **What Chud Code does not do:** Chud Code never downloads multi-gigabyte model weights, installs CUDA/ROCm drivers, or spawns background model servers behind your back. Start your inference server first, then point `/local` at its HTTP endpoint.

---

## 2. Supported Backends & Server Flags

| Backend | Default Wizard URL | Verification Status | Notes for Agentic Coding |
| --- | --- | --- | --- |
| **llama.cpp (`llama-server`)** | `http://127.0.0.1:8080/v1` | **Verified (controlled OpenAI-compatible SSE + tool-call fixtures)** | Pass `--jinja` so `llama-server` parses model chat templates and emits structured `tool_calls`. Size `-c` (for example `-c 32768` or `-c 65536`) to match your VRAM KV-cache budget. |
| **Ollama** | `http://127.0.0.1:11434/v1` | **Verified (auto-discovery & OpenAI `/v1` fixtures)** | Built-in auto-discovery queries `/api/tags` and `/api/show` on `127.0.0.1:11434`, or configure custom hosts via `/local`. Ensure `num_ctx` in your Modelfile/server is at least `16384`–`32768` for coding sessions. |
| **LM Studio** | `http://127.0.0.1:1234/v1` | **Verified (auto-discovery & OpenAI `/v1` fixtures)** | Built-in auto-discovery queries `/api/v0/models` on `127.0.0.1:1234`, or configure LAN/Tailscale hosts via `/local`. |
| **LiteLLM** | `http://127.0.0.1:4000/v1` | **Verified (authenticated gateway + `/model/info` fixtures)** | Supports Bearer API keys (stored in `chud.db`) and reads extended context/tool metadata from `/v1/model/info` when exposed. |
| **vLLM** | `http://127.0.0.1:8000/v1` | **Verified (auto-discovery & OpenAI `/v1` fixtures)** | Start `vllm serve` with `--enable-auto-tool-choice` and an appropriate `--tool-call-parser` (e.g. `hermes`, `qwen3_xml`, `llama3_json`). |
| **SGLang** | `http://127.0.0.1:30000/v1` | **Supported via OpenAI-compatible preset (live GPU server unverified locally)** | Start `sglang.launch_server` with `--tool-call-parser` matching your model family. |
| **Generic OpenAI-Compatible** | Custom `http(s)://.../v1` | **Verified (SSE + `tool_calls` + custom limits/timeouts)** | Works with any localhost, RFC1918 LAN, Tailscale (`100.64.0.0/10`), or HTTPS endpoint implementing `/chat/completions`. |

### Example `llama.cpp` Startup

```sh
llama-server \
  -m /path/to/qwen3-coder-30b-a3b-q4_k_m.gguf \
  --host 127.0.0.1 \
  --port 8080 \
  --jinja \
  -c 65536 \
  -ngl 99
```

---

## 3. Manual `chud.jsonc` Configuration Examples

If you prefer editing `~/.config/chud-code/chud.jsonc` (or project `chud.jsonc`) directly, JSONC comments and unrelated keys are preserved when you later use `/providers`:

```jsonc
{
  // Set active default model
  "model": "llamacpp/qwen3-coder-30b",
  "providers": {
    "llamacpp": {
      "name": "Local llama.cpp",
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {
        "baseURL": "http://127.0.0.1:8080/v1",
        "timeout": 600000
      },
      "models": {
        "qwen3-coder-30b": {
          "name": "Qwen3 Coder 30B",
          "capabilities": {
            "tools": true,
            "input": ["text"],
            "output": ["text"]
          },
          "limit": {
            "context": 65536,
            "output": 8192
          }
        }
      }
    }
  }
}
```

For authenticated gateways (such as **LiteLLM** on a LAN or Tailscale host), store the key via `/local` / `chud auth login local` (saved in the credential store, or the owner-only `chud.db` fallback), or reference an environment variable (`"{env:LITELLM_API_KEY}"`) so plaintext secrets never sit in config files. Environment variables not on Chud Code's scrub list, including `LITELLM_API_KEY`, are forwarded to shell commands the agent runs; the credential store avoids that ([credentials](security/CREDENTIALS.md#4-subprocess-environment-secret-scrubbing)).

---

## 4. Capability Diagnostics & Runtime Profiles

- **Reachability ≠ tool calling:** Many OpenAI-compatible servers list models on `/v1/models` even when `--jinja` or a `--tool-call-parser` was omitted, causing agentic coding turns (`read`, `edit`, `shell`) to fail or emit raw JSON text.
- **Explicit opt-in diagnostics:** From the `/local` Review screen or `/providers` → `Manage`, choose **Run capability diagnostics**. Because this sends a tiny (~50-token) completion and `chud_ping` tool-call test, Chud Code always asks for explicit confirmation first (preventing unexpected token charges on paid gateways). If chat streaming succeeds while `tool_calls` fails, you can switch the model to chat-only (`tools: false`) or restart your server with tool-parsing flags.
- **`Classic` vs. `Lean` on local VRAM:** `Classic` remains the global default profile and sends all permitted tool schemas up front. If your local KV cache is constrained (e.g. `16k`–`32k` context), switching to **`Lean`** (`/profile` or inside `/local` Review) sends only core coding tools (`read`, `edit`, `glob`, `grep`, `shell`, `chud_tools`) initially and lets capable models enable optional tools on demand.

---

## 5. Offline Operation, Remote Servers & Endpoint Security

- **Offline and independent operation:** Set `CHUD_DISABLE_MODELS_FETCH=1` to skip refreshing the model catalog from `https://models.dev` and use the bundled snapshot. Chud Code ships without OpenCode's keyless hosted model defaults (Zen/Go), and its inherited updater is disabled. Model requests go only to providers you configure. Tools you allow (`webfetch`, `websearch`), plugins and MCP servers can still use the network.
- **Remote Chud servers (`chud serve`):** When a TUI attaches to a remote `chud serve` instance, `127.0.0.1` and `localhost` resolve on the **Chud server host**, not the client terminal machine. The `/local` wizard displays an explicit remote-server warning when attached remotely.
- **SSRF & operator boundaries:** Provider probe, configure, remove, and diagnose endpoints (`/api/chud/provider/*`) require server authentication, enforce CSRF origin checks, require explicit operator intent (`x-chud-operator: 1`), block cloud instance-metadata/link-local addresses (`169.254.0.0/16`, `fd00:ec2::254`, `100.100.100.200`, `metadata.google.internal`) and sensitive service ports (`22`, `6379`, `2375`, `5432`, etc.), refuse cross-origin redirects (`redirect: "manual"`), cap probe responses at `512 KiB`, and redact Bearer tokens from diagnostic messages.

---

## 6. Sessions That Used Removed Hosted Models

Since `v0.2.0-rc2`, Chud Code does not include OpenCode Zen/Go keyless defaults (such as `opencode/big-pickle`). Existing sessions in `chud.db` remain intact: if you resume an older session that referenced `opencode/*`, Chud Code preserves the full conversation history, explains why the hosted model is unavailable, and opens the model/provider selector without silently routing your prompt to another provider.

![Chud Code — wizard backends](screenshots/tui-wizard-backends.png)

![Chud Code — wizard review](screenshots/tui-wizard-review.png)
