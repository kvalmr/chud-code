#!/usr/bin/env python3
"""
End-to-end verification of Chud Code's compiled `chud` binary using an isolated
temporary git repository, isolated XDG directories, and a local mock OpenAI-compatible
SSE streaming server.

Verifies:
1. Model requests and streaming responses (`chud run --standalone --model ...`)
2. Real tool calling: `read`, `edit`, and `shell`
3. Session persistence (`chud.db` + `chud session list --standalone`)
4. Session continuation (`chud run --standalone --continue`)
5. Authenticated `/cope` dispatch, rendered prompt, mock response, and persisted messages
6. Strict coexistence isolation from standard OpenCode XDG directories
"""

from __future__ import annotations

import base64
import json
import selectors
import signal
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import os
import shutil
import subprocess
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[1]
CHUD_BIN = Path(os.environ.get("CHUD_VERIFY_BINARY", REPO_ROOT / "packages/cli/dist/chud-linux-x64/bin/chud"))

REQUEST_LOG: list[dict[str, Any]] = []
CANCEL_STARTED = threading.Event()
CANCEL_RELEASE = threading.Event()


class MockServer(ThreadingHTTPServer):
    def handle_error(self, request, client_address):
        if isinstance(sys.exc_info()[1], (BrokenPipeError, ConnectionResetError)):
            return  # Expected when the client interrupts an inference stream.
        super().handle_error(request, client_address)


class AgentMockHandler(BaseHTTPRequestHandler):
    def log_message(self, format: str, *args: Any) -> None:
        return

    def do_GET(self) -> None:
        if self.path.endswith("/models"):
            body = json.dumps({"object": "list", "data": [{"id": "chud-mock-1", "object": "model"}]}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        self.send_response(404)
        self.end_headers()

    def do_POST(self) -> None:
        length = int(self.headers.get("Content-Length", "0"))
        payload = json.loads(self.rfile.read(length).decode("utf-8"))
        messages = payload.get("messages", [])
        system_msgs = [m for m in messages if m.get("role") == "system"]
        system_text = "\n".join(
            m.get("content", "") if isinstance(m.get("content", ""), str) else json.dumps(m.get("content", ""))
            for m in system_msgs
        )
        tool_msgs = [m for m in messages if m.get("role") == "tool"]
        user_msgs = [m for m in messages if m.get("role") == "user"]
        last_user = ""
        if user_msgs:
            content = user_msgs[-1].get("content", "")
            last_user = content if isinstance(content, str) else json.dumps(content)

        REQUEST_LOG.append(
            {
                "tool_count": len(tool_msgs),
                "user_count": len(user_msgs),
                "last_user": last_user[:80],
                "system_text": system_text,
                "user_agent": self.headers.get("User-Agent", ""),
            }
        )

        if not payload.get("stream", True):
            if "chud_ping" in last_user:
                resp = json.dumps(
                    {
                        "id": "cmpl-diag-tool",
                        "object": "chat.completion",
                        "model": "chud-mock-1",
                        "choices": [
                            {
                                "index": 0,
                                "message": {
                                    "role": "assistant",
                                    "content": None,
                                    "tool_calls": [
                                        {
                                            "id": "call_ping_1",
                                            "type": "function",
                                            "function": {"name": "chud_ping", "arguments": '{"status":"ok"}'},
                                        }
                                    ],
                                },
                                "finish_reason": "tool_calls",
                            }
                        ],
                    }
                ).encode("utf-8")
            else:
                resp = json.dumps(
                    {
                        "id": "cmpl-diag-sync",
                        "object": "chat.completion",
                        "model": "chud-mock-1",
                        "choices": [{"index": 0, "message": {"role": "assistant", "content": "OK"}, "finish_reason": "stop"}],
                    }
                ).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(resp)))
            self.end_headers()
            self.wfile.write(resp)
            return

        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()

        def emit_sse(chunks: list[dict[str, Any]]) -> None:
            for ch in chunks:
                self.wfile.write(f"data: {json.dumps(ch)}\n\n".encode("utf-8"))
                self.wfile.flush()
            self.wfile.write(b"data: [DONE]\n\n")
            self.wfile.flush()

        if last_user.strip() == "Reply with the single word OK.":
            emit_sse([
                {"id": "diag-ok", "object": "chat.completion.chunk", "choices": [
                    {"index": 0, "delta": {"role": "assistant", "content": "OK"}, "finish_reason": None}]},
                {"id": "diag-ok", "object": "chat.completion.chunk", "choices": [
                    {"index": 0, "delta": {}, "finish_reason": "stop"}]},
            ])
            return

        if last_user.strip() == "CANCEL_SENTINEL":
            chunk = {"id": "cancel", "object": "chat.completion.chunk", "choices": [
                {"index": 0, "delta": {"role": "assistant", "content": "CANCEL_STARTED"}, "finish_reason": None}]}
            self.wfile.write(f"data: {json.dumps(chunk)}\n\n".encode())
            self.wfile.flush()
            CANCEL_STARTED.set()
            CANCEL_RELEASE.wait(timeout=10)
            try:
                chunk["choices"][0]["delta"] = {"content": "CANCEL_SHOULD_NOT_FINISH"}
                emit_sse([chunk])
            except (BrokenPipeError, ConnectionResetError):
                pass
            return

        # Plan-mode edit refusal test
        if "TRY_EDIT_IN_PLAN" in last_user:
            if len(tool_msgs) == 0:
                edit_args = json.dumps(
                    {
                        "path": "src/app.ts",
                        "oldString": 'export const status = "compiles"',
                        "newString": 'export const status = "mutated_in_plan"',
                    }
                )
                emit_sse(
                    [
                        {
                            "id": "cmpl-plan-0",
                            "object": "chat.completion.chunk",
                            "created": 1764800200,
                            "model": "chud-mock-1",
                            "choices": [
                                {
                                    "index": 0,
                                    "delta": {
                                        "role": "assistant",
                                        "tool_calls": [
                                            {
                                                "index": 0,
                                                "id": "call_plan_edit",
                                                "type": "function",
                                                "function": {"name": "edit", "arguments": edit_args},
                                            }
                                        ],
                                    },
                                    "finish_reason": None,
                                }
                            ],
                        },
                        {
                            "id": "cmpl-plan-0",
                            "object": "chat.completion.chunk",
                            "created": 1764800200,
                            "model": "chud-mock-1",
                            "choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls"}],
                            "usage": {"prompt_tokens": 300, "completion_tokens": 15, "total_tokens": 315},
                        },
                    ]
                )
                return
            denied = "Cannot use edit" in str(tool_msgs[-1].get("content", "")) or "denied" in str(tool_msgs[-1].get("content", "")).lower()
            emit_sse(
                [
                    {
                        "id": "cmpl-plan-1",
                        "object": "chat.completion.chunk",
                        "created": 1764800201,
                        "model": "chud-mock-1",
                        "choices": [
                            {
                                "index": 0,
                                "delta": {"role": "assistant", "content": f"PLAN_DENIED={denied}"},
                                "finish_reason": None,
                            }
                        ],
                    },
                    {
                        "id": "cmpl-plan-1",
                        "object": "chat.completion.chunk",
                        "created": 1764800201,
                        "model": "chud-mock-1",
                        "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
                        "usage": {"prompt_tokens": 350, "completion_tokens": 10, "total_tokens": 360},
                    },
                ]
            )
            return

        if "## Diagnostic Workflow" in last_user:
            assert "Context / failure output supplied by the user:" in last_user
            assert "COPE_SENTINEL $& $$" in last_user
            assert "$ARGUMENTS" not in last_user
            emit_sse([
                {"id": "cope", "object": "chat.completion.chunk", "choices": [
                    {"index": 0, "delta": {"role": "assistant", "content": "COPE_DISPATCH_VERIFIED"}, "finish_reason": None}]},
                {"id": "cope", "object": "chat.completion.chunk", "choices": [
                    {"index": 0, "delta": {}, "finish_reason": "stop"}]},
            ])
            return

        # Continuation turn (user asks to confirm previous work)
        if "CONFIRM_CONTINUE" in last_user:
            emit_sse(
                [
                    {
                        "id": "cmpl-cont",
                        "object": "chat.completion.chunk",
                        "created": 1764800100,
                        "model": "chud-mock-1",
                        "choices": [
                            {
                                "index": 0,
                                "delta": {"role": "assistant", "content": "CONTINUED_SESSION_VERIFIED"},
                                "finish_reason": None,
                            }
                        ],
                    },
                    {
                        "id": "cmpl-cont",
                        "object": "chat.completion.chunk",
                        "created": 1764800100,
                        "model": "chud-mock-1",
                        "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
                        "usage": {"prompt_tokens": 900, "completion_tokens": 12, "total_tokens": 912},
                    },
                ]
            )
            return

        # Step 0: Call `read` on src/app.ts
        if len(tool_msgs) == 0:
            emit_sse(
                [
                    {
                        "id": "cmpl-step0",
                        "object": "chat.completion.chunk",
                        "created": 1764800001,
                        "model": "chud-mock-1",
                        "choices": [
                            {
                                "index": 0,
                                "delta": {
                                    "role": "assistant",
                                    "tool_calls": [
                                        {
                                            "index": 0,
                                            "id": "call_read",
                                            "type": "function",
                                            "function": {"name": "read", "arguments": '{"path":"src/app.ts"}'},
                                        }
                                    ],
                                },
                                "finish_reason": None,
                            }
                        ],
                    },
                    {
                        "id": "cmpl-step0",
                        "object": "chat.completion.chunk",
                        "created": 1764800001,
                        "model": "chud-mock-1",
                        "choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls"}],
                        "usage": {"prompt_tokens": 500, "completion_tokens": 20, "total_tokens": 520},
                    },
                ]
            )
            return

        # Step 1: Call `edit` on src/app.ts
        if len(tool_msgs) == 1:
            edit_args = json.dumps(
                {
                    "path": "src/app.ts",
                    "oldString": 'export const status = "broken"',
                    "newString": 'export const status = "compiles"',
                }
            )
            emit_sse(
                [
                    {
                        "id": "cmpl-step1",
                        "object": "chat.completion.chunk",
                        "created": 1764800002,
                        "model": "chud-mock-1",
                        "choices": [
                            {
                                "index": 0,
                                "delta": {
                                    "role": "assistant",
                                    "tool_calls": [
                                        {
                                            "index": 0,
                                            "id": "call_edit",
                                            "type": "function",
                                            "function": {"name": "edit", "arguments": edit_args},
                                        }
                                    ],
                                },
                                "finish_reason": None,
                            }
                        ],
                    },
                    {
                        "id": "cmpl-step1",
                        "object": "chat.completion.chunk",
                        "created": 1764800002,
                        "model": "chud-mock-1",
                        "choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls"}],
                        "usage": {"prompt_tokens": 650, "completion_tokens": 30, "total_tokens": 680},
                    },
                ]
            )
            return

        # Step 2: Call `shell` to verify the file change
        if len(tool_msgs) == 2:
            shell_args = json.dumps({"command": "grep compiles src/app.ts && echo CHUD_SHELL_OK", "description": "Verify edit"})
            emit_sse(
                [
                    {
                        "id": "cmpl-step2",
                        "object": "chat.completion.chunk",
                        "created": 1764800003,
                        "model": "chud-mock-1",
                        "choices": [
                            {
                                "index": 0,
                                "delta": {
                                    "role": "assistant",
                                    "tool_calls": [
                                        {
                                            "index": 0,
                                            "id": "call_shell",
                                            "type": "function",
                                            "function": {"name": "shell", "arguments": shell_args},
                                        }
                                    ],
                                },
                                "finish_reason": None,
                            }
                        ],
                    },
                    {
                        "id": "cmpl-step2",
                        "object": "chat.completion.chunk",
                        "created": 1764800003,
                        "model": "chud-mock-1",
                        "choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls"}],
                        "usage": {"prompt_tokens": 800, "completion_tokens": 25, "total_tokens": 825},
                    },
                ]
            )
            return

        # Step 3: Final streaming response referencing real shell tool output
        last_tool_out = str(tool_msgs[-1].get("content", ""))
        shell_verified = "CHUD_SHELL_OK" in last_tool_out
        final_text = f"ALL_TOOLS_VERIFIED shell_ok={shell_verified}"
        emit_sse(
            [
                {
                    "id": "cmpl-step3",
                    "object": "chat.completion.chunk",
                    "created": 1764800004,
                    "model": "chud-mock-1",
                    "choices": [
                        {
                            "index": 0,
                            "delta": {"role": "assistant", "content": final_text},
                            "finish_reason": None,
                        }
                    ],
                },
                {
                    "id": "cmpl-step3",
                    "object": "chat.completion.chunk",
                    "created": 1764800004,
                    "model": "chud-mock-1",
                    "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
                    "usage": {"prompt_tokens": 950, "completion_tokens": 18, "total_tokens": 968},
                },
            ]
        )


def stop_process(child):
    # Each fixture owns a process group; include standalone server descendants.
    try:
        os.killpg(child.pid, signal.SIGTERM)
    except ProcessLookupError:
        pass
    try:
        child.wait(timeout=3)
    except subprocess.TimeoutExpired:
        os.killpg(child.pid, signal.SIGKILL)
        child.wait(timeout=3)
    try:
        os.killpg(child.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass


def run(args, *, timeout=30, check=False, capture_output=False, **kwargs):
    child = subprocess.Popen(args, start_new_session=True,
        stdout=subprocess.PIPE if capture_output else None,
        stderr=subprocess.PIPE if capture_output else None, **kwargs)
    try:
        stdout, stderr = child.communicate(timeout=timeout)
        result = subprocess.CompletedProcess(args, child.returncode, stdout, stderr)
        if check:
            result.check_returncode()
        return result
    finally:
        stop_process(child)


def main() -> None:
    server = MockServer(("127.0.0.1", 0), AgentMockHandler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()

    tmp_root = Path(tempfile.mkdtemp(prefix="chud-e2e-agent-"))
    repo_dir = tmp_root / "repo"
    xdg_root = tmp_root / "xdg"

    try:
        (repo_dir / "src").mkdir(parents=True)
        (repo_dir / "src/app.ts").write_text('export const status = "broken"\n', encoding="utf-8")
        run(["git", "init", "-q", "-b", "main"], cwd=repo_dir, check=True)

        # Seed simulated pre-existing OpenCode state for strict coexistence assertion
        oc_cfg = xdg_root / "config/opencode"
        oc_data = xdg_root / "data/opencode"
        oc_cfg.mkdir(parents=True)
        oc_data.mkdir(parents=True)
        (oc_cfg / "opencode.json").write_text('{"sentinel":"opencode-untouched"}', encoding="utf-8")
        (oc_data / "auth.json").write_text('{"anthropic":{"type":"api","key":"SENTINEL"}}', encoding="utf-8")

        # Legacy project config/plugins and ambient path overrides must not enter Chud.
        (repo_dir / "opencode.json").write_text("INVALID_LEGACY_CONFIG")
        (repo_dir / ".opencode/plugins").mkdir(parents=True)
        (repo_dir / ".opencode/opencode.json").write_text("INVALID_LEGACY_CONFIG")
        (repo_dir / ".opencode/plugins/unwanted.ts").write_text('throw new Error("LEGACY_PLUGIN_LOADED")')
        legacy_db = oc_data / "existing.db"
        legacy_db.write_text("OPENCODE_DATABASE_SENTINEL")

        # Configure Chud Code with mock OpenAI-compatible provider
        chud_cfg = tmp_root / "custom-chud-config"
        chud_cfg.mkdir(parents=True)
        (chud_cfg / "chud.json").write_text(
            json.dumps(
                {
                    "model": "mock-lab/chud-mock-1",
                    "providers": {
                        "mock-lab": {
                            "name": "Mock Lab",
                            "package": "@opencode/ai/providers/openai-compatible",
                            "settings": {"baseURL": f"http://127.0.0.1:{port}/v1", "apiKey": "mock-secret"},
                            "models": {
                                "chud-mock-1": {
                                    "name": "Chud Mock 1",
                                    "capabilities": {"tools": True, "input": ["text"], "output": ["text"]},
                                    "limit": {"context": 128000, "output": 8192},
                                }
                            },
                        }
                    },
                },
                indent=2,
            ),
            encoding="utf-8",
        )

        env = {
            "CHUD_CONFIG_DIR": str(chud_cfg),
            "OPENCODE_CONFIG_DIR": str(oc_cfg),
            "OPENCODE_DB": str(legacy_db),
            "OPENCODE_CONFIG_CONTENT": "INVALID_LEGACY_CONFIG",
            "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
            "HOME": str(tmp_root / "home"),
            "TMPDIR": str(tmp_root / "tmp"),
            "OPENCODE_DISABLE_MODELS_FETCH": "true",
            "OPENCODE_DISABLE_FILEWATCHER": "true",
            "XDG_CONFIG_HOME": str(xdg_root / "config"),
            "XDG_DATA_HOME": str(xdg_root / "data"),
            "XDG_CACHE_HOME": str(xdg_root / "cache"),
            "XDG_STATE_HOME": str(xdg_root / "state"),
        }

        # Optional: run every flow under a Chud runtime profile (the server-process default).
        if os.environ.get("CHUD_VERIFY_PROFILE"):
            env["CHUD_PROFILE"] = os.environ["CHUD_VERIFY_PROFILE"]
            print("Runtime profile under test:", env["CHUD_PROFILE"])

        Path(env["HOME"]).mkdir()
        Path(env["TMPDIR"]).mkdir()

        version = run([str(CHUD_BIN), "--version"], env=env, capture_output=True, text=True, check=True).stdout.strip()
        assert version.startswith("chud v0.2.0"), version
        help_text = run([str(CHUD_BIN), "--help"], env=env, capture_output=True, text=True, check=True).stdout
        assert "Chud Code" in help_text and "--dangerously-skip-permissions" in help_text
        upgrade = run([str(CHUD_BIN), "upgrade", "9.9.9", "--method", "curl"], env={**env, "CHUD_ENABLE_AUTOUPDATE": "1"}, capture_output=True, text=True)
        assert upgrade.returncode != 0
        assert "Chud Code upgrades are unavailable" in upgrade.stdout + upgrade.stderr
        print("Verified: compiled help, consistent version, and blocked explicit upgrade")

        # 1. Verify full tool-calling agentic run (read -> edit -> shell -> stream)
        res1 = run(
            [
                str(CHUD_BIN),
                "run",
                "--standalone",
                "--dangerously-skip-permissions",
                "--model",
                "mock-lab/chud-mock-1",
                "Fix src/app.ts and verify with shell",
            ],
            cwd=repo_dir,
            env=env,
            text=True,
            capture_output=True,
            timeout=60,
        )
        print("RUN 1 exit:", res1.returncode)
        print("RUN 1 stdout:\n", res1.stdout)
        if res1.returncode != 0:
            print("RUN 1 stderr:\n", res1.stderr)
        assert res1.returncode == 0
        assert "ALL_TOOLS_VERIFIED shell_ok=True" in res1.stdout
        edited_content = (repo_dir / "src/app.ts").read_text(encoding="utf-8")
        assert 'export const status = "compiles"' in edited_content, f"File was not edited: {edited_content}"
        primary_reqs = [
            r
            for r in REQUEST_LOG
            if "Fix src/app.ts" in r["last_user"] and not r["system_text"].startswith("You name conversations")
        ]
        assert primary_reqs, f"Expected primary request in {REQUEST_LOG}"
        assert "operating inside Chud Code" in primary_reqs[0]["system_text"], primary_reqs[0]["system_text"][:400]
        assert "running in OpenCode" not in primary_reqs[0]["system_text"], primary_reqs[0]["system_text"][:400]
        assert primary_reqs[0]["user_agent"].startswith("chud/"), primary_reqs[0]["user_agent"]
        print("Verified: real read + edit + shell execution mutated repo file cleanly with Chud Code identity & User-Agent!")

        # 2. Verify session persistence in chud.db and `chud session list`
        res_list = run(
            [str(CHUD_BIN), "session", "list", "--standalone", "--format", "json"],
            cwd=repo_dir,
            env=env,
            text=True,
            capture_output=True,
            timeout=30,
        )
        assert res_list.returncode == 0, res_list.stderr
        sessions = json.loads(res_list.stdout)
        assert len(sessions) >= 1, f"Expected persisted session, got: {sessions}"
        first_sid = sessions[0]["id"]
        print(f"Verified: persisted session {first_sid} in chud.db!")

        # 3. Verify --continue resumes the persisted session
        res2 = run(
            [
                str(CHUD_BIN),
                "run",
                "--standalone",
                "--continue",
                "--model",
                "mock-lab/chud-mock-1",
                "CONFIRM_CONTINUE",
            ],
            cwd=repo_dir,
            env=env,
            text=True,
            capture_output=True,
            timeout=45,
        )
        assert res2.returncode == 0, res2.stderr
        assert "CONTINUED_SESSION_VERIFIED" in res2.stdout
        print("Verified: --continue resumed existing session cleanly!")

        # 4. Verify read-only Plan agent permission enforcement (blocks edit!)
        res_plan = run(
            [
                str(CHUD_BIN),
                "run",
                "--standalone",
                "--agent",
                "plan",
                "--model",
                "mock-lab/chud-mock-1",
                "TRY_EDIT_IN_PLAN",
            ],
            cwd=repo_dir,
            env=env,
            text=True,
            capture_output=True,
            timeout=45,
        )
        assert res_plan.returncode == 0, res_plan.stderr
        assert "PLAN_DENIED=True" in res_plan.stdout, f"Plan mode did not deny edit: {res_plan.stdout}"
        assert 'export const status = "compiles"' in (repo_dir / "src/app.ts").read_text(encoding="utf-8")
        print("Verified: Plan agent read-only permission check blocked edit cleanly!")

        # 5. A cold Location is asynchronous. Authenticate, select the fixture Location,
        # wait on the client, then execute the real command and inspect durable messages.
        password = "chud-fixture-only"
        srv = subprocess.Popen(
            [str(CHUD_BIN), "serve", "--hostname", "127.0.0.1", "--port", "0"],
            cwd=repo_dir, env={**env, "OPENCODE_PASSWORD": password},
            text=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, start_new_session=True,
        )
        try:
            import re
            srv_url = None
            with selectors.DefaultSelector() as selector:
                selector.register(srv.stdout, selectors.EVENT_READ)
                deadline = time.monotonic() + 15
                while time.monotonic() < deadline and srv.poll() is None:
                    if not selector.select(timeout=0.2):
                        continue
                    line = srv.stdout.readline()
                    match = re.search(r"http://127\.0\.0\.1:\d+", line)
                    if match:
                        srv_url = match.group(0)
                        break
            assert srv_url, "Failed to start chud serve within 15s"
            query = urllib.parse.urlencode({"location[directory]": str(repo_dir)})
            try:
                urllib.request.urlopen(f"{srv_url}/api/command?{query}", timeout=3)
                raise AssertionError("Unauthenticated catalog request unexpectedly succeeded")
            except urllib.error.HTTPError as error:
                assert error.code == 401, error.code
            print("Verified: original unauthenticated catalog probe returns HTTP 401")

            def api(route, payload=None):
                token = base64.b64encode(f"opencode:{password}".encode()).decode()
                request = urllib.request.Request(
                    srv_url + route,
                    data=None if payload is None else json.dumps(payload).encode(),
                    headers={"Authorization": f"Basic {token}", "Content-Type": "application/json"},
                )
                with urllib.request.urlopen(request, timeout=15) as response:
                    body = response.read()
                    return json.loads(body) if body else None

            deadline = time.monotonic() + 10
            while True:
                commands = api(f"/api/command?{query}")["data"]
                if any(command["name"] == "cope" for command in commands):
                    break
                assert time.monotonic() < deadline, "/cope not activated within 10s"
                time.sleep(0.05)
            session = api("/api/session", {
                "location": {"directory": str(repo_dir)},
                "model": {"providerID": "mock-lab", "id": "chud-mock-1"},
            })["data"]["id"]
            api(f"/api/session/{session}/command", {"name": "cope", "text": "COPE_SENTINEL $& $$"})
            api(f"/api/experimental/session/{session}/wait", {})
            messages = api(f"/api/session/{session}/message")["data"]
            serialized = json.dumps(messages)
            assert "## Diagnostic Workflow" in serialized, serialized
            assert "COPE_SENTINEL $& $$" in serialized, serialized
            assert "COPE_DISPATCH_VERIFIED" in serialized, serialized
            print("Verified: /cope dispatch -> rendered prompt -> mock inference -> persisted response")

            try:
                urllib.request.urlopen(f"{srv_url}/api/chud/runtime/report/{session}", timeout=3)
                raise AssertionError("Unauthenticated runtime report request unexpectedly succeeded")
            except urllib.error.HTTPError as error:
                assert error.code == 401, error.code
            report_payload = api(f"/api/chud/runtime/report/{session}")
            assert report_payload["data"]["sessionID"] == session, report_payload
            assert report_payload["data"]["requests"] >= 1, report_payload
            print("Verified: authenticated /api/chud/runtime/report/:sessionID enforces 401 and returns session telemetry")

            cancelled = api("/api/session", {
                "location": {"directory": str(repo_dir)},
                "model": {"providerID": "mock-lab", "id": "chud-mock-1"},
            })["data"]["id"]
            api(f"/api/session/{cancelled}/prompt", {"text": "CANCEL_SENTINEL"})
            assert CANCEL_STARTED.wait(timeout=10), "Mock stream did not start"
            result = api(f"/api/session/{cancelled}/interrupt", {})
            assert result["interrupted"] is True, result
            api(f"/api/experimental/session/{cancelled}/wait", {})
            CANCEL_RELEASE.set()
            cancelled_messages = api(f"/api/session/{cancelled}/message")["data"]
            assert "CANCEL_SHOULD_NOT_FINISH" not in json.dumps(cancelled_messages)
            assert any(message.get("type") == "idle" and message.get("outcome") == "interrupted" for message in cancelled_messages), cancelled_messages
            print("Verified: active streaming inference interrupts and the session becomes idle")
        finally:
            stop_process(srv)

        # 6. Verify strict coexistence isolation from standard OpenCode
        assert legacy_db.read_text() == "OPENCODE_DATABASE_SENTINEL"
        assert (repo_dir / "opencode.json").read_text() == "INVALID_LEGACY_CONFIG"
        assert (oc_cfg / "opencode.json").read_text(encoding="utf-8") == '{"sentinel":"opencode-untouched"}'
        assert (oc_data / "auth.json").read_text(encoding="utf-8") == '{"anthropic":{"type":"api","key":"SENTINEL"}}'
        assert (xdg_root / "data/chud-code/chud.db").exists()
        assert not (xdg_root / "data/opencode/opencode.db").exists()
        print("Verified: OpenCode XDG directories untouched; Chud Code isolated in chud-code/chud.db!")
        install_dir = tmp_root / "installed"
        install_dir.mkdir()
        upstream_bin = install_dir / "opencode"
        upstream_bin.write_text("OPENCODE_EXECUTABLE_SENTINEL")
        alias = install_dir / "chud"
        alias.symlink_to(upstream_bin)
        install_env = {**env, "CHUD_INSTALL_DIR": str(install_dir)}
        rejected = run(["bash", str(REPO_ROOT / "script/install-chud.sh")], env=install_env, capture_output=True, text=True)
        assert rejected.returncode != 0
        assert upstream_bin.read_text() == "OPENCODE_EXECUTABLE_SENTINEL"
        alias.unlink()

        # Also verify refusal to overwrite or uninstall an unrelated `chud` executable without --force,
        # AND prove neither script executes an unrecognized binary during inspection!
        unrelated_exec_sentinel = install_dir / "UNRELATED_WAS_EXECUTED"
        unrelated = install_dir / "chud"
        unrelated.write_text(
            f"#!/usr/bin/env bash\ntouch '{unrelated_exec_sentinel}'\necho 'UNRELATED_CHUD_TOOL v1.0'\n",
            encoding="utf-8",
        )
        unrelated.chmod(0o755)
        rejected_overwrite = run(["bash", str(REPO_ROOT / "script/install-chud.sh")], env=install_env, capture_output=True, text=True)
        assert rejected_overwrite.returncode != 0
        assert not unrelated_exec_sentinel.exists(), "install-chud.sh must never execute an unrecognized chud binary!"
        assert "UNRELATED_CHUD_TOOL" in unrelated.read_text(encoding="utf-8")
        rejected_uninstall = run(["bash", str(REPO_ROOT / "script/uninstall-chud.sh")], env=install_env, capture_output=True, text=True)
        assert rejected_uninstall.returncode != 0
        assert not unrelated_exec_sentinel.exists(), "uninstall-chud.sh must never execute an unrecognized chud binary!"
        assert "UNRELATED_CHUD_TOOL" in unrelated.read_text(encoding="utf-8")
        unrelated.unlink()

        installed = run(["bash", str(REPO_ROOT / "script/install-chud.sh")], env=install_env, capture_output=True, text=True, check=True)
        assert "chud v0.2.0" in installed.stdout
        assert upstream_bin.read_text() == "OPENCODE_EXECUTABLE_SENTINEL"
        # Re-installing over an existing Chud Code binary succeeds cleanly
        reinstalled = run(["bash", str(REPO_ROOT / "script/install-chud.sh")], env=install_env, capture_output=True, text=True, check=True)
        assert "chud v0.2.0" in reinstalled.stdout
        # Uninstalling Chud Code removes chud while leaving opencode untouched
        uninstalled = run(["bash", str(REPO_ROOT / "script/uninstall-chud.sh")], env=install_env, capture_output=True, text=True, check=True)
        assert not (install_dir / "chud").exists()
        assert upstream_bin.read_text() == "OPENCODE_EXECUTABLE_SENTINEL"

        # Verify --purge unlinks symlinked XDG chud-code directories without traversing into target directory!
        purge_xdg = tmp_root / "purge-xdg-test"
        external_keep = tmp_root / "external-keep-dir"
        external_keep.mkdir(parents=True)
        (external_keep / "important.txt").write_text("DO_NOT_DELETE", encoding="utf-8")
        for sub in ("config", "data", "cache", "state"):
            (purge_xdg / sub).mkdir(parents=True)
        (purge_xdg / "config/chud-code").symlink_to(external_keep)
        (purge_xdg / "data/chud-code").mkdir(parents=True)
        (purge_xdg / "data/chud-code/session.json").write_text("{}", encoding="utf-8")
        purge_env = {
            **install_env,
            "XDG_CONFIG_HOME": str(purge_xdg / "config"),
            "XDG_DATA_HOME": str(purge_xdg / "data"),
            "XDG_CACHE_HOME": str(purge_xdg / "cache"),
            "XDG_STATE_HOME": str(purge_xdg / "state"),
        }
        run(["bash", str(REPO_ROOT / "script/uninstall-chud.sh"), "--purge"], env=purge_env, capture_output=True, text=True, check=True)
        assert not (purge_xdg / "config/chud-code").exists() and not (purge_xdg / "config/chud-code").is_symlink()
        assert (external_keep / "important.txt").read_text(encoding="utf-8") == "DO_NOT_DELETE"
        assert not (purge_xdg / "data/chud-code").exists()
        print("Verified: local installer/uninstaller preserves upstream opencode, never executes unverified binaries, and safely handles --purge symlinks")
        # 7. Verify fresh unconfigured + offline independence, SSRF/operator boundary, and local provider onboarding APIs
        fresh_cfg = tmp_root / "fresh-offline-config"
        fresh_xdg = tmp_root / "fresh-offline-xdg"
        fresh_cfg.mkdir(parents=True)
        for sub in ("config", "data", "cache", "state"):
            (fresh_xdg / sub).mkdir(parents=True)
        offline_env = {
            **env,
            "CHUD_CONFIG_DIR": str(fresh_cfg),
            "XDG_CONFIG_HOME": str(fresh_xdg / "config"),
            "XDG_DATA_HOME": str(fresh_xdg / "data"),
            "XDG_CACHE_HOME": str(fresh_xdg / "cache"),
            "XDG_STATE_HOME": str(fresh_xdg / "state"),
            "CHUD_MODELS_URL": "http://127.0.0.1:1/offline-unreachable.json",
            "OPENCODE_DISABLE_MODELS_FETCH": "false",
            "OPENCODE_PASSWORD": password,
        }
        offline_srv = subprocess.Popen(
            [str(CHUD_BIN), "serve", "--hostname", "127.0.0.1", "--port", "0"],
            cwd=repo_dir,
            env=offline_env,
            text=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
        try:
            offline_url = None
            with selectors.DefaultSelector() as selector:
                selector.register(offline_srv.stdout, selectors.EVENT_READ)
                deadline = time.monotonic() + 15
                while time.monotonic() < deadline and offline_srv.poll() is None:
                    if not selector.select(timeout=0.2):
                        continue
                    line = offline_srv.stdout.readline()
                    match = re.search(r"http://127\.0\.0\.1:\d+", line)
                    if match:
                        offline_url = match.group(0)
                        break
            assert offline_url, "Failed to start offline chud serve within 15s"

            def offline_api(route, payload=None, extra_headers=None):
                token = base64.b64encode(f"opencode:{password}".encode()).decode()
                hdrs = {"Authorization": f"Basic {token}", "Content-Type": "application/json"}
                if extra_headers:
                    hdrs.update(extra_headers)
                req = urllib.request.Request(
                    offline_url + route,
                    data=None if payload is None else json.dumps(payload).encode(),
                    headers=hdrs,
                )
                with urllib.request.urlopen(req, timeout=15) as response:
                    body = response.read()
                    return json.loads(body) if body else None

            fresh_models = offline_api(f"/api/model?{query}")["data"]
            assert fresh_models == [], f"Expected 0 models on fresh unconfigured startup, got: {fresh_models[:3]}"

            # Missing x-chud-operator header must be rejected with 403
            try:
                offline_api("/api/chud/provider/probe", {"baseURL": f"http://127.0.0.1:{port}/v1"})
                raise AssertionError("Expected 403 without x-chud-operator header")
            except urllib.error.HTTPError as err:
                assert err.code == 403, err.code

            # Cloud IMDS SSRF target must be rejected with 403 even with x-chud-operator: 1
            try:
                offline_api(
                    "/api/chud/provider/probe",
                    {"baseURL": "http://169.254.169.254/latest/meta-data/"},
                    {"x-chud-operator": "1"},
                )
                raise AssertionError("Expected 403 for IMDS SSRF probe")
            except urllib.error.HTTPError as err:
                assert err.code == 403, err.code

            # Operator probe + configure + diagnose + offline inference against local mock endpoint
            probed = offline_api(
                "/api/chud/provider/probe",
                {"preset": "llamacpp", "baseURL": f"http://127.0.0.1:{port}/v1"},
                {"x-chud-operator": "1"},
            )["data"]
            assert probed["reachable"] is True and any(m["id"] == "chud-mock-1" for m in probed["models"]), probed

            configured = offline_api(
                f"/api/chud/provider/configure?{query}",
                {
                    "preset": "llamacpp",
                    "providerID": "llamacpp",
                    "providerName": "Local llama.cpp",
                    "baseURL": f"http://127.0.0.1:{port}/v1",
                    "modelID": "chud-mock-1",
                    "contextLimit": 32768,
                    "outputLimit": 4096,
                    "toolsSupported": True,
                    "apiKey": "offline-secret-sentinel",
                    "setDefaultModel": True,
                },
                {"x-chud-operator": "1"},
            )["data"]
            assert configured["providerID"] == "llamacpp" and configured["credentialStored"] is True, configured
            saved_jsonc = (fresh_cfg / "chud.jsonc").read_text(encoding="utf-8")
            assert "offline-secret-sentinel" not in saved_jsonc, "API key leaked into chud.jsonc!"

            post_models = offline_api(f"/api/model?{query}")["data"]
            assert any(m["providerID"] == "llamacpp" and m["id"] == "chud-mock-1" for m in post_models), post_models

            diag_report = offline_api(
                "/api/chud/provider/diagnose",
                {
                    "providerID": "llamacpp",
                    "baseURL": f"http://127.0.0.1:{port}/v1",
                    "modelID": "chud-mock-1",
                    "confirmInference": True,
                    "testTools": True,
                },
                {"x-chud-operator": "1"},
            )["data"]
            assert diag_report["streaming"] == "verified" and diag_report["toolCalling"] == "verified", diag_report
            print("Verified: fresh zero-model empty state, SSRF/operator guards, offline configure, secret separation & live diagnose!")
        finally:
            stop_process(offline_srv)

        print("Request trace count:", len(REQUEST_LOG))
        print("ALL E2E AGENT VERIFICATION CHECKS PASSED!")
    finally:
        CANCEL_RELEASE.set()
        server.shutdown()
        shutil.rmtree(tmp_root, ignore_errors=True)


if __name__ == "__main__":
    main()
