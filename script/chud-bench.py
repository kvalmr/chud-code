#!/usr/bin/env python3
"""Deterministic Chud runtime benchmark: compares runtime profiles through the compiled `chud` binary.

Every model response comes from a scripted, local OpenAI-compatible mock. The mock records each request
the real runtime sends, so the measurements are of actual request payloads, tool execution and session
persistence. They say nothing about how a real model would perform: the "model" here follows a script.

Measured per run: model requests, tool calls, task completion against a fixture check, and per-request
composition (system / tool-schema / history / tool-result characters and chars/4 token estimates).
Optionally verifies that the classic profile sends byte-identical requests to a baseline binary.

Usage:
  python3 script/chud-bench.py [--binary PATH] [--baseline PATH] [--out report.json] [--profiles classic,lean,experimental]

No network beyond 127.0.0.1, no real credentials, isolated HOME/XDG/TMPDIR per run, bounded timeouts.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_BINARY = ROOT / "packages/cli/dist/chud-linux-x64/bin/chud"
MODEL = "chud-mock-1"
BIG_FILE_CHARS = 30_000

# ---------------------------------------------------------------- scripted tasks
# Each step is ("tools", [(name, args), ...]) or ("text", "..."). The mock picks the step from how many
# tool results the conversation already holds, so the script is independent of the runtime profile.
# "enable" steps call chud_tools only when the named tool is not offered, so classic skips them.

TASKS: dict[str, dict[str, Any]] = {
    "explore": {
        "prompt": "BENCH_EXPLORE: where is status defined? Report the value.",
        "steps": [
            ("tools", [("grep", {"pattern": "status", "path": "."})]),
            ("tools", [("read", {"path": "src/app.ts"})]),
            ("text", "status is defined in src/app.ts as \"broken\"."),
        ],
        "check": lambda repo: True,
    },
    "fix": {
        "prompt": "BENCH_FIX: make src/app.ts export status \"compiles\" and verify it.",
        "steps": [
            ("tools", [("read", {"path": "src/app.ts"})]),
            (
                "tools",
                [
                    (
                        "edit",
                        {
                            "path": "src/app.ts",
                            "oldString": 'export const status = "broken"',
                            "newString": 'export const status = "compiles"',
                        },
                    )
                ],
            ),
            ("tools", [("shell", {"command": "cat src/app.ts", "description": "Show the fixed file"})]),
            ("text", "Fixed: status now compiles."),
        ],
        "check": lambda repo: 'export const status = "compiles"' in (repo / "src/app.ts").read_text(),
    },
    "deferred": {
        "prompt": "BENCH_DEFERRED: get ready to fetch a web page, then stop.",
        "steps": [
            ("enable", "webfetch"),
            ("text", "webfetch is available."),
        ],
        "check": lambda repo: True,
        # Completion: the final request offers webfetch under every profile.
        "offered": "webfetch",
    },
    "long": {
        "prompt": "BENCH_LONG: read the four large logs and summarize them.",
        "steps": [
            ("tools", [("read", {"path": f"logs/part{i}.log"})]) for i in range(4)
        ]
        + [("text", "Summary: four logs read.")],
        "check": lambda repo: True,
    },
}


def task_of(payload: dict[str, Any]) -> str | None:
    for message in payload.get("messages", []):
        if message.get("role") != "user":
            continue
        content = message.get("content")
        text = content if isinstance(content, str) else json.dumps(content)
        for name, task in TASKS.items():
            if task["prompt"].split(":")[0] in text:
                return name
    return None


def text_of(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "".join(part.get("text", "") if isinstance(part, dict) else str(part) for part in content)
    return json.dumps(content)


def composition(payload: dict[str, Any]) -> dict[str, Any]:
    messages = payload.get("messages", [])
    tools = payload.get("tools", []) or []
    system = sum(len(text_of(m.get("content"))) for m in messages if m.get("role") == "system")
    tool_results = sum(len(text_of(m.get("content"))) for m in messages if m.get("role") == "tool")
    history = 0
    for m in messages:
        if m.get("role") in ("user", "assistant"):
            history += len(text_of(m.get("content")))
            for call in m.get("tool_calls") or []:
                history += len(call.get("function", {}).get("name", "")) + len(call.get("function", {}).get("arguments", ""))
    tool_chars = len(json.dumps(tools))
    chars = {"system": system, "tools": tool_chars, "history": history, "toolResults": tool_results}
    return {
        "chars": chars,
        "tokens": {k: -(-v // 4) for k, v in chars.items()} | {"total": sum(-(-v // 4) for v in chars.values())},
        "bodyChars": len(json.dumps(payload)),
        "toolCount": len(tools),
        "toolNames": sorted(t.get("function", {}).get("name", "") for t in tools),
        "messageCount": len(messages),
    }


class Recorder:
    def __init__(self) -> None:
        self.requests: list[dict[str, Any]] = []
        self.lock = threading.Lock()


def make_handler(recorder: Recorder):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args: Any) -> None:
            return

        def do_GET(self) -> None:
            body = json.dumps({"object": "list", "data": [{"id": MODEL, "object": "model"}]}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def sse(self, delta: dict[str, Any], finish: str) -> None:
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            chunk = {"id": "bench", "object": "chat.completion.chunk", "model": MODEL,
                     "choices": [{"index": 0, "delta": {"role": "assistant", **delta}, "finish_reason": None}]}
            self.wfile.write(f"data: {json.dumps(chunk)}\n\n".encode())
            chunk["choices"][0]["delta"] = {}
            chunk["choices"][0]["finish_reason"] = finish
            self.wfile.write(f"data: {json.dumps(chunk)}\n\ndata: [DONE]\n\n".encode())
            self.wfile.flush()

        def do_POST(self) -> None:
            length = int(self.headers.get("Content-Length", "0"))
            payload = json.loads(self.rfile.read(length))
            system = text_of((payload.get("messages") or [{}])[0].get("content"))
            if system.startswith("You name conversations"):
                self.sse({"content": "Bench session"}, "stop")
                return
            name = task_of(payload)
            offered = {t.get("function", {}).get("name") for t in payload.get("tools", []) or []}
            with recorder.lock:
                recorder.requests.append({"task": name, "payload": payload})
            if name is None:
                self.sse({"content": "unknown task"}, "stop")
                return
            steps = list(TASKS[name]["steps"])
            done = sum(1 for m in payload.get("messages", []) if m.get("role") == "tool")
            # An enable step is skipped when its tool was offered from the start (classic); once taken, it
            # counts as one consumed tool result like any other step.
            enabled = any(
                call.get("function", {}).get("name") == "chud_tools"
                for m in payload.get("messages", [])
                if m.get("role") == "assistant"
                for call in m.get("tool_calls") or []
            )
            index = 0
            consumed = 0
            while index < len(steps):
                kind, value = steps[index]
                if kind == "enable" and value in offered and not enabled:
                    index += 1
                    continue
                if consumed == done:
                    break
                consumed += 1
                index += 1
            if index >= len(steps):
                self.sse({"content": "done"}, "stop")
                return
            kind, value = steps[index]
            if kind == "text":
                self.sse({"content": value}, "stop")
                return
            calls = [("chud_tools", {"enable": [value]})] if kind == "enable" else value
            tool_calls = [
                {"index": i, "id": f"call_{name}_{done}_{i}", "type": "function",
                 "function": {"name": tool, "arguments": json.dumps(args)}}
                for i, (tool, args) in enumerate(calls)
            ]
            self.sse({"tool_calls": tool_calls}, "tool_calls")

    return Handler


def setup_repo(root: Path) -> Path:
    repo = root / "repo"
    (repo / "src").mkdir(parents=True)
    (repo / "logs").mkdir()
    (repo / "src/app.ts").write_text('export const status = "broken"\n')
    for i in range(4):
        line = f"part{i} log line with deterministic content for the long-context fixture\n"
        (repo / f"logs/part{i}.log").write_text((line * (BIG_FILE_CHARS // len(line) + 1))[:BIG_FILE_CHARS])
    subprocess.run(["git", "init", "-q", "-b", "main"], cwd=repo, check=True)
    return repo


def environment(root: Path, port: int) -> dict[str, str]:
    cfg = root / "config"
    cfg.mkdir()
    (cfg / "chud.json").write_text(json.dumps({
        "model": f"mock-lab/{MODEL}",
        "providers": {"mock-lab": {
            "name": "Mock Lab",
            "package": "@opencode/ai/providers/openai-compatible",
            "settings": {"baseURL": f"http://127.0.0.1:{port}/v1", "apiKey": "mock-not-a-secret"},
            "models": {MODEL: {"name": "Chud Mock 1",
                               "capabilities": {"tools": True, "input": ["text"], "output": ["text"]},
                               "limit": {"context": 128000, "output": 8192}}},
        }},
    }))
    env = {
        "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
        "HOME": str(root / "home"),
        "TMPDIR": str(root / "tmp"),
        "CHUD_CONFIG_DIR": str(cfg),
        "XDG_CONFIG_HOME": str(root / "xdg/config"),
        "XDG_DATA_HOME": str(root / "xdg/data"),
        "XDG_CACHE_HOME": str(root / "xdg/cache"),
        "XDG_STATE_HOME": str(root / "xdg/state"),
        "OPENCODE_DISABLE_MODELS_FETCH": "true",
        "OPENCODE_DISABLE_FILEWATCHER": "true",
    }
    for key in ("HOME", "TMPDIR"):
        Path(env[key]).mkdir(parents=True, exist_ok=True)
    return env


def normalize(payload: dict[str, Any], root: Path) -> str:
    text = json.dumps({k: payload.get(k) for k in ("messages", "tools", "tool_choice")}, sort_keys=True)
    text = text.replace(str(root), "<ROOT>")
    return re.sub(r"\d{4}-\d{2}-\d{2}|[A-Z][a-z]{2} [A-Z][a-z]{2} \d{1,2} \d{4}", "<DATE>", text)


def run_one(binary: Path, task: str, profile: str | None, timeout: int) -> dict[str, Any]:
    recorder = Recorder()
    server = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(recorder))
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    root = Path(tempfile.mkdtemp(prefix=f"chud-bench-{task}-"))
    try:
        repo = setup_repo(root)
        env = environment(root, server.server_address[1])
        args = [str(binary), "run", "--standalone", "--dangerously-skip-permissions", "--model", f"mock-lab/{MODEL}"]
        if profile is not None:
            args += ["--profile", profile]
        started = time.monotonic()
        result = subprocess.run(args + [TASKS[task]["prompt"]], cwd=repo, env=env, capture_output=True,
                                text=True, timeout=timeout)
        elapsed = time.monotonic() - started
        sessions = subprocess.run([str(binary), "session", "list", "--format", "json", "--standalone"], cwd=repo,
                                  env=env, capture_output=True, text=True, timeout=timeout)
        session_id = None
        try:
            listed = json.loads(sessions.stdout)
            items = listed if isinstance(listed, list) else listed.get("data", [])
            session_id = items[0]["id"] if items else None
        except (json.JSONDecodeError, KeyError, IndexError, TypeError):
            pass
        report = None
        if session_id:
            rep = subprocess.run([str(binary), "runtime", "report", session_id, "--json", "--standalone"], cwd=repo,
                                 env=env, capture_output=True, text=True, timeout=timeout)
            if rep.returncode == 0:
                report = json.loads(rep.stdout)
        primary = [r for r in recorder.requests if r["task"] == task]
        compositions = [composition(r["payload"]) for r in primary]
        tool_calls = sum(
            len(m.get("tool_calls") or [])
            for m in (primary[-1]["payload"].get("messages", []) if primary else [])
            if m.get("role") == "assistant"
        )
        offered = TASKS[task].get("offered")
        completed = (
            result.returncode == 0
            and TASKS[task]["check"](repo)
            and (offered is None or (bool(compositions) and offered in compositions[-1]["toolNames"]))
        )
        # Telemetry must reflect what the provider actually saw: same request and tool-call counts.
        telemetry_matches = (
            report is not None
            and report["requests"] == len(primary)
            and report["tools"]["calls"] + report["tools"]["failures"] == tool_calls
        )
        return {
            "task": task,
            "profile": profile or "classic",
            "telemetryMatches": telemetry_matches,
            "exitCode": result.returncode,
            "completed": completed,
            "wallSeconds": round(elapsed, 2),
            "requests": len(primary),
            "toolCalls": tool_calls,
            "first": compositions[0] if compositions else None,
            "last": compositions[-1] if compositions else None,
            "sentTokensTotal": sum(c["tokens"]["total"] for c in compositions),
            "sentCharsTotal": sum(c["bodyChars"] for c in compositions),
            "runtimeReport": report,
            "normalized": [normalize(r["payload"], root) for r in primary],
            "stderrTail": result.stderr[-600:] if result.returncode != 0 else "",
        }
    finally:
        server.shutdown()
        subprocess.run(["rm", "-rf", str(root)], check=False)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--binary", type=Path, default=DEFAULT_BINARY)
    parser.add_argument("--baseline", type=Path, help="Pre-runtime chud binary for classic byte-parity")
    parser.add_argument("--profiles", default="classic,lean,experimental")
    parser.add_argument("--tasks", default=",".join(TASKS))
    parser.add_argument("--out", type=Path)
    parser.add_argument("--timeout", type=int, default=90)
    args = parser.parse_args()
    profiles = args.profiles.split(",")
    tasks = args.tasks.split(",")
    runs = [run_one(args.binary, task, profile, args.timeout) for task in tasks for profile in profiles]
    parity = []
    if args.baseline:
        for task in tasks:
            base = run_one(args.baseline, task, None, args.timeout)
            classic = next(r for r in runs if r["task"] == task and r["profile"] == "classic")
            parity.append({
                "task": task,
                "baselineRequests": base["requests"],
                "classicRequests": classic["requests"],
                "identical": base["normalized"] == classic["normalized"],
                "baselineCompleted": base["completed"],
            })
    report = {
        "kind": "chud-runtime-benchmark",
        "nature": "deterministic mock: scripted model, real runtime; token figures are chars/4 estimates",
        "date": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "binary": os.path.relpath(args.binary, ROOT) if args.binary.resolve().is_relative_to(ROOT) else args.binary.name,
        "baseline": "pre-runtime build of 99a80777" if args.baseline else None,
        "runs": [{k: v for k, v in r.items() if k != "normalized"} for r in runs],
        "classicParity": parity,
    }
    text = json.dumps(report, indent=2)
    if args.out:
        args.out.write_text(text + "\n")
    print(f"{'task':9} {'profile':13} {'ok':3} {'req':>3} {'calls':>5} {'first tok':>9} {'last tok':>8} {'sum tok':>8} {'tools':>5}")
    for r in runs:
        first = r["first"]["tokens"]["total"] if r["first"] else 0
        last = r["last"]["tokens"]["total"] if r["last"] else 0
        tools = r["first"]["toolCount"] if r["first"] else 0
        print(f"{r['task']:9} {r['profile']:13} {'yes' if r['completed'] else 'NO':3} {r['requests']:>3} "
              f"{r['toolCalls']:>5} {first:>9} {last:>8} {r['sentTokensTotal']:>8} {tools:>5}")
    for p in parity:
        print(f"classic parity {p['task']}: {'identical' if p['identical'] else 'DIFFERENT'} "
              f"({p['baselineRequests']} vs {p['classicRequests']} requests)")
    for r in runs:
        if not r["telemetryMatches"]:
            print(f"telemetry mismatch: {r['task']} {r['profile']}")
    failed = (
        [r for r in runs if not r["completed"] or not r["telemetryMatches"]]
        + [p for p in parity if not p["identical"]]
    )
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
