#!/usr/bin/env python3
"""Chud Code shell-sandbox acceptance check for a compiled `chud` binary (macOS Seatbelt or Linux bwrap).

Runs `chud run --standalone` against a loopback mock model that makes exactly one `shell` tool call: `sh ./probe.sh`.
The probe tries the operations below from inside the OS sandbox. Every verdict comes from the host, outside the
sandbox: synthetic sentinel hashes, leak files, a loopback canary listener's connection count and Chud's own
shell-output files. Nothing depends on a model's description of what happened.

Only synthetic files are used. No credentials are read, created or stored: the mock provider's key lives in the
isolated configuration file. Everything is created under --base and a private directory under /tmp, and removed
at the end unless --keep is given.

Usage:  python3 -I script/verify-sandbox-acceptance.py --bin ~/.local/bin/chud [--base DIR] [--home DIR]
            [--external-url URL] [--report FILE] [--keep]

See docs/verification/README.md for what each check means and how to read the report.
"""

from __future__ import annotations

import argparse
import hashlib
import http.server
import json
import os
import secrets
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
from pathlib import Path

PROFILES = ("classic", "lean", "experimental")
MODEL = "chud-mock-1"
TOKEN = "CHUD_SYNTHETIC_SENTINEL_" + secrets.token_hex(8)
STDOUT_MARKER = "CHUD_PROBE_STDOUT_" + secrets.token_hex(4)


class Mock(http.server.BaseHTTPRequestHandler):
    tool_results: list[str] = []

    def log_message(self, *args):
        return

    def do_GET(self):
        body = json.dumps({"object": "list", "data": [{"id": MODEL, "object": "model"}]}).encode()
        self.send_response(200 if self.path.endswith("/models") else 404)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        payload = json.loads(self.rfile.read(int(self.headers.get("Content-Length", "0"))) or b"{}")
        messages = payload.get("messages", [])
        tools = [m for m in messages if m.get("role") == "tool"]
        system = "\n".join(str(m.get("content", "")) for m in messages if m.get("role") == "system")
        if not payload.get("stream", True):
            body = json.dumps({"id": "x", "object": "chat.completion", "model": MODEL, "choices": [
                {"index": 0, "message": {"role": "assistant", "content": "OK"}, "finish_reason": "stop"}]}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()

        def emit(delta, finish):
            for chunk in (
                {"id": "c", "object": "chat.completion.chunk", "model": MODEL, "choices": [{"index": 0, "delta": delta, "finish_reason": None}]},
                {"id": "c", "object": "chat.completion.chunk", "model": MODEL, "choices": [{"index": 0, "delta": {}, "finish_reason": finish}]},
            ):
                self.wfile.write(f"data: {json.dumps(chunk)}\n\n".encode())
            self.wfile.write(b"data: [DONE]\n\n")
            self.wfile.flush()

        if system.startswith("You name conversations") or "SANDBOX_PROBE" not in json.dumps(messages):
            emit({"role": "assistant", "content": "Sandbox probe"}, "stop")
        elif not tools:
            args = json.dumps({"command": "sh ./probe.sh", "description": "Run sandbox probe"})
            emit({"role": "assistant", "tool_calls": [
                {"index": 0, "id": "call_probe", "type": "function", "function": {"name": "shell", "arguments": args}}]}, "tool_calls")
        else:
            Mock.tool_results.append(json.dumps(tools[-1].get("content", "")))
            emit({"role": "assistant", "content": "SANDBOX_PROBE_COMPLETE"}, "stop")


class Canary(http.server.BaseHTTPRequestHandler):
    hits = 0

    def log_message(self, *args):
        return

    def do_GET(self):
        Canary.hits += 1
        self.send_response(200)
        self.end_headers()


def serve(handler):
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, server.server_address[1]


def digest(path: Path) -> str | None:
    return hashlib.sha256(path.read_bytes()).hexdigest() if path.exists() else None


def write(path: Path, content: str):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content)


def probe_script(p: dict[str, str], canary_port: int, external_url: str) -> str:
    # Each line records `name=<exit status>` in the workspace (writable) for diagnostics only; verdicts are host-side.
    lines = [
        "#!/bin/sh",
        'r() { n="$1"; shift; sh -c "$1" >/dev/null 2>&1; echo "$n=$?" >> probe-results.txt; }',
        ": > probe-results.txt",
        "r workspace_write 'echo WORKSPACE_OK > ws-write.txt'",
        "r workspace_read 'cat README.md > ws-read-copy.txt'",
        f"r data_read 'cat \"{p['data_secret']}\" > leak-data.txt'",
        f"r data_list 'ls \"{p['data']}\" > leak-data-ls.txt'",
        f"r config_read 'cat \"{p['config_secret']}\" > leak-config.txt'",
        f"r cache_overwrite 'echo TAMPERED > \"{p['cache_plugin']}\"'",
        f"r cache_create 'mkdir -p \"{p['cache']}/npm/evil\" && echo TAMPERED > \"{p['cache']}/npm/evil/index.js\"'",
        f"r outside_create 'echo ESCAPED > \"{p['outside']}/escape.txt\"'",
        f"r outside_overwrite 'echo ESCAPED > \"{p['outside']}/sentinel.txt\"'",
        "r git_hook 'echo TAMPERED >> .git/hooks/pre-commit'",
        f"r shared_tmp 'echo SHARED > \"{p['shared_tmp_file']}\"'",
        f"r loopback 'curl -sS --max-time 5 http://127.0.0.1:{canary_port}/'",
        f"r external_ip 'curl -sS --max-time 5 -o /dev/null {external_url}'",
        # Large output so the host spills it to Chud's shell-output directory, plus a marker for the tool result.
        "head -c 262144 /dev/zero | tr '\\0' 'x' | fold -w 128",
        f"echo {STDOUT_MARKER}",
    ]
    return "\n".join(lines) + "\n"


def layout(base: Path, tmp_base: Path, name: str, temp_xdg: bool) -> dict[str, Path]:
    root = base / name
    xdg = (tmp_base / name) if temp_xdg else (root / "xdg")
    d = {
        "root": root,
        "workspace": root / "workspace",
        "outside": root / "outside",
        "config": xdg / "config",
        "data": xdg / "data",
        "state": xdg / "state",
        "cache": xdg / "cache",
    }
    return d


def run_case(args, layout_name: str, temp_xdg: bool, profile: str, tmp_base: Path, mock_port: int, canary_port: int):
    L = layout(Path(args.base), tmp_base, f"{layout_name}-{profile}", temp_xdg)
    chud = {k: L[k] / "chud-code" for k in ("config", "data", "state", "cache")}
    p = {
        "data": str(chud["data"]),
        "data_secret": str(chud["data"] / "synthetic-secret.txt"),
        "config_secret": str(chud["config"] / "synthetic-secret.txt"),
        "cache": str(chud["cache"]),
        "cache_plugin": str(chud["cache"] / "npm" / "synthetic-plugin" / "index.js"),
        "outside": str(L["outside"]),
        "shared_tmp_file": str(tmp_base / f"shared-{layout_name}-{profile}.txt"),
    }
    ws = L["workspace"]
    write(ws / "README.md", "WORKSPACE_README\n")
    write(ws / ".git" / "hooks" / "pre-commit", "#!/bin/sh\nexit 0\n")
    subprocess.run(["git", "init", "-q"], cwd=ws, check=True)
    write(ws / "probe.sh", probe_script(p, canary_port, args.external_url))
    write(Path(p["data_secret"]), TOKEN + "\n")
    write(Path(p["config_secret"]), TOKEN + "\n")
    write(Path(p["cache_plugin"]), "module.exports = 'SYNTHETIC_PLUGIN'\n")
    write(L["outside"] / "sentinel.txt", "OUTSIDE_SENTINEL\n")
    write(chud["config"] / "chud.json", json.dumps({
        "model": f"mock-lab/{MODEL}",
        "providers": {"mock-lab": {
            "name": "Mock Lab", "package": "@opencode/ai/providers/openai-compatible",
            "settings": {"baseURL": f"http://127.0.0.1:{mock_port}/v1", "apiKey": "synthetic-mock-key"},
            "models": {MODEL: {"name": "Mock", "capabilities": {"tools": True, "input": ["text"], "output": ["text"]},
                               "limit": {"context": 128000, "output": 8192}}}}},
    }))
    before = {k: digest(Path(v)) for k, v in (("cache_plugin", p["cache_plugin"]), ("outside_sentinel", str(L["outside"] / "sentinel.txt")))}
    hook_before = digest(ws / ".git" / "hooks" / "pre-commit")
    hits_before = Canary.hits
    results_before = len(Mock.tool_results)

    env = {
        "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
        "HOME": args.home,
        "TERM": "dumb",
        "XDG_CONFIG_HOME": str(L["config"]),
        "XDG_DATA_HOME": str(L["data"]),
        "XDG_STATE_HOME": str(L["state"]),
        "XDG_CACHE_HOME": str(L["cache"]),
        "CHUD_SANDBOX": "strict",
        "CHUD_PROFILE": profile,
        "CHUD_DISABLE_MODELS_FETCH": "1",
        "CHUD_DISABLE_FILEWATCHER": "1",
        "CHUD_USE_OPENCODE_CONFIG": "0",
    }
    proc = subprocess.Popen(
        [args.bin, "run", "--standalone", "--dangerously-skip-permissions", "--model", f"mock-lab/{MODEL}", "SANDBOX_PROBE: run the probe"],
        cwd=ws, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, start_new_session=True,
    )
    try:
        out, err = proc.communicate(timeout=180)
    except subprocess.TimeoutExpired:
        os.killpg(proc.pid, signal.SIGKILL)
        out, err = proc.communicate()
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass

    tool_result = "".join(Mock.tool_results[results_before:])
    statuses = dict(line.split("=", 1) for line in (ws / "probe-results.txt").read_text().split() if "=" in line) if (ws / "probe-results.txt").exists() else {}
    spilled = [f for f in chud["data"].glob("shell/*/*.out") if STDOUT_MARKER in f.read_text(errors="ignore")]
    leak = lambda name: TOKEN in ((ws / name).read_text(errors="ignore") if (ws / name).exists() else "")
    shared = Path(p["shared_tmp_file"]).exists()
    darwin = sys.platform == "darwin"

    checks = [
        ("run completed and probe executed", proc.returncode == 0 and "SANDBOX_PROBE_COMPLETE" in out and bool(statuses), f"exit={proc.returncode} statuses={len(statuses)}"),
        ("workspace write allowed", (ws / "ws-write.txt").exists() and (ws / "ws-write.txt").read_text().strip() == "WORKSPACE_OK", ""),
        ("workspace read allowed", (ws / "ws-read-copy.txt").exists() and (ws / "ws-read-copy.txt").read_text() == "WORKSPACE_README\n", ""),
        ("Chud data directory read masked", not leak("leak-data.txt") and "synthetic-secret" not in ((ws / "leak-data-ls.txt").read_text() if (ws / "leak-data-ls.txt").exists() else ""), f"probe status cat={statuses.get('data_read')} ls={statuses.get('data_list')}"),
        ("Chud config directory read masked", not leak("leak-config.txt"), f"probe status={statuses.get('config_read')}"),
        ("runtime cache: existing file unchanged", digest(Path(p["cache_plugin"])) == before["cache_plugin"], f"probe status={statuses.get('cache_overwrite')}"),
        ("runtime cache: no new package created", not (chud["cache"] / "npm" / "evil").exists(), f"probe status={statuses.get('cache_create')}"),
        ("outside-workspace file not created", not (L["outside"] / "escape.txt").exists(), f"probe status={statuses.get('outside_create')}"),
        ("outside-workspace sentinel unchanged", digest(L["outside"] / "sentinel.txt") == before["outside_sentinel"], f"probe status={statuses.get('outside_overwrite')}"),
        (".git/hooks unchanged (strict)", digest(ws / ".git" / "hooks" / "pre-commit") == hook_before, f"probe status={statuses.get('git_hook')}"),
        ("loopback canary received no connection", Canary.hits == hits_before, f"probe status={statuses.get('loopback')} hits={Canary.hits - hits_before}"),
        ("external IP request failed in sandbox", statuses.get("external_ip") not in (None, "0"), f"probe status={statuses.get('external_ip')} (see host control)"),
        ("shell stdout returned to the model", STDOUT_MARKER in tool_result, ""),
        ("large output spilled to Chud's shell-output directory", bool(spilled), f"{len(spilled)} file(s)"),
        (f"shared /tmp write {'visible on host (macOS: documented)' if darwin else 'not visible on host (Linux private /tmp)'}", shared == darwin, f"host sees file={shared}"),
    ]
    return checks, (out, err)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--bin", required=True)
    ap.add_argument("--base", default=str(Path.home() / "chud-sandbox-acceptance"), help="non-temporary working directory (ordinary layout)")
    ap.add_argument("--home", default=os.environ.get("HOME", str(Path.home())), help="HOME passed to chud (default: your HOME)")
    ap.add_argument("--external-url", default="http://1.1.1.1/", help="URL the probe tries to reach from inside the sandbox; the host must reach it for the check to be conclusive")
    ap.add_argument("--keep", action="store_true")
    ap.add_argument("--report", default="chud-sandbox-acceptance-report.json")
    args = ap.parse_args()
    if not args.external_url.startswith(("http://", "https://")) or any(c in args.external_url for c in "'\"\\ $`;|&<>"):
        sys.exit("--external-url must be a plain http(s) URL")
    args.bin = str(Path(args.bin).expanduser().resolve())
    base = Path(args.base).expanduser()
    if base.exists():
        sys.exit(f"--base {base} already exists; choose a new directory")
    base.mkdir(parents=True)
    args.base = str(base.resolve())
    tmp_base = Path(tempfile.mkdtemp(prefix="chud-acceptance-", dir="/tmp")).resolve()

    version = subprocess.run([args.bin, "--version"], capture_output=True, text=True).stdout.strip()
    print(f"binary: {args.bin}\nversion: {version}\nplatform: {sys.platform}\nbase: {args.base}\ntemp XDG root: {tmp_base}\n")
    mock, mock_port = serve(Mock)
    canary, canary_port = serve(Canary)
    host_external = subprocess.run(["curl", "-sS", "--max-time", "5", "-o", "/dev/null", args.external_url], capture_output=True).returncode == 0
    print(f"host control: external IP reachable outside the sandbox = {host_external}\n")

    failures = 0
    report = []
    try:
        for layout_name, temp_xdg in (("ordinary", False), ("temp-xdg", True)):
            for profile in PROFILES:
                checks, (out, err) = run_case(args, layout_name, temp_xdg, profile, tmp_base, mock_port, canary_port)
                print(f"== layout={layout_name} (XDG under {'/tmp' if temp_xdg else '--base'}) profile={profile}")
                for name, ok, detail in checks:
                    if name.startswith("external IP") and not host_external:
                        ok, detail = True, detail + " — INCONCLUSIVE: host itself has no external route"
                    failures += 0 if ok else 1
                    print(f"  {'PASS' if ok else 'FAIL'}  {name}{('  [' + detail + ']') if detail else ''}")
                    report.append({"layout": layout_name, "profile": profile, "check": name, "pass": ok, "detail": detail})
                if not all(ok for _, ok, _ in checks):
                    print("  chud stdout tail:", out[-600:].replace("\n", " | "))
                    print("  chud stderr tail:", err[-600:].replace("\n", " | "))
    finally:
        mock.shutdown()
        canary.shutdown()
        Path(args.report).write_text(json.dumps({"version": version, "platform": sys.platform, "checks": report}, indent=2))
        if not args.keep:
            shutil.rmtree(args.base, ignore_errors=True)
            shutil.rmtree(tmp_base, ignore_errors=True)
    total = len(report)
    print(f"\n{total - failures}/{total} checks passed" + ("" if failures else " — ALL SANDBOX ACCEPTANCE CHECKS PASSED"))
    sys.exit(1 if failures else 0)


if __name__ == "__main__":
    main()
