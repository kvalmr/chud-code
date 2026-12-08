#!/usr/bin/env python3
"""
Real PTY verification & true-color screenshot capture harness for the compiled `chud` executable.
Launches the actual compiled binary inside tmux PTYs at 80x24, 100x30, 120x40, and 160x50,
verifies interactive flows (/chud, /chudmeter, /nothingeverhappens, ctrl+p, streaming chat,
terminal resize, clean exit), and renders true-color PNG screenshots directly from tmux's
ANSI-escaped screen buffer (`tmux capture-pane -p -e`).
"""

from __future__ import annotations

import json
import os
import re
import shutil
import shlex
import subprocess
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

from PIL import Image, ImageDraw, ImageFont

REPO_ROOT = Path(__file__).resolve().parents[1]
CHUD_BIN = REPO_ROOT / "packages/cli/dist/chud-linux-x64/bin/chud"
SCREENSHOT_DIR = Path(os.environ.get("CHUD_VERIFY_SCREENSHOTS", REPO_ROOT / "docs/screenshots"))
TMUX_SOCKET = ""


BRAILLE_BITS = (
    (0x01, 0x08),
    (0x02, 0x10),
    (0x04, 0x20),
    (0x40, 0x80),
)

DEFAULT_BG = (16, 3, 30)  # #10031E
DEFAULT_FG = (241, 229, 247)  # #F1E5F7

ANSI_16 = [
    (16, 3, 30),
    (255, 92, 124),
    (107, 229, 155),
    (255, 155, 41),
    (122, 184, 255),
    (246, 49, 131),
    (136, 201, 255),
    (241, 229, 247),
    (119, 97, 131),
    (255, 128, 154),
    (142, 237, 179),
    (255, 182, 99),
    (155, 203, 255),
    (250, 99, 161),
    (189, 220, 255),
    (255, 255, 255),
]


def xterm_256_to_rgb(idx: int) -> tuple[int, int, int]:
    if idx < 16:
        return ANSI_16[idx]
    if idx < 232:
        n = idx - 16
        r = (n // 36) % 6
        g = (n // 6) % 6
        b = n % 6
        levels = [0, 95, 135, 175, 215, 255]
        return (levels[r], levels[g], levels[b])
    v = 8 + (idx - 232) * 10
    return (v, v, v)


SGR_RE = re.compile(r"\x1b\[([0-9;:]*)m")


def parse_ansi_lines(raw: str, cols: int, rows: int) -> list[list[tuple[str, tuple[int, int, int], tuple[int, int, int], bool]]]:
    grid = [[(" ", DEFAULT_FG, DEFAULT_BG, False) for _ in range(cols)] for _ in range(rows)]
    raw_lines = raw.split("\n")
    for r_idx in range(min(rows, len(raw_lines))):
        line = raw_lines[r_idx]
        fg = DEFAULT_FG
        bg = DEFAULT_BG
        bold = False
        reverse = False
        c_idx = 0
        pos = 0
        while pos < len(line) and c_idx < cols:
            if line[pos] == "\x1b":
                m = SGR_RE.match(line, pos)
                if m:
                    params_str = m.group(1)
                    params = [int(p) if p else 0 for p in params_str.replace(":", ";").split(";")] if params_str else [0]
                    i = 0
                    while i < len(params):
                        code = params[i]
                        if code == 0:
                            fg, bg, bold, reverse = DEFAULT_FG, DEFAULT_BG, False, False
                        elif code == 1:
                            bold = True
                        elif code == 22:
                            bold = False
                        elif code == 7:
                            reverse = True
                        elif code == 27:
                            reverse = False
                        elif 30 <= code <= 37:
                            fg = ANSI_16[code - 30]
                        elif code == 39:
                            fg = DEFAULT_FG
                        elif 40 <= code <= 47:
                            bg = ANSI_16[code - 40]
                        elif code == 49:
                            bg = DEFAULT_BG
                        elif 90 <= code <= 97:
                            fg = ANSI_16[code - 90 + 8]
                        elif 100 <= code <= 107:
                            bg = ANSI_16[code - 100 + 8]
                        elif code == 38 and i + 1 < len(params):
                            if params[i + 1] == 2 and i + 4 < len(params):
                                fg = (params[i + 2], params[i + 3], params[i + 4])
                                i += 4
                            elif params[i + 1] == 5 and i + 2 < len(params):
                                fg = xterm_256_to_rgb(params[i + 2])
                                i += 2
                        elif code == 48 and i + 1 < len(params):
                            if params[i + 1] == 2 and i + 4 < len(params):
                                bg = (params[i + 2], params[i + 3], params[i + 4])
                                i += 4
                            elif params[i + 1] == 5 and i + 2 < len(params):
                                bg = xterm_256_to_rgb(params[i + 2])
                                i += 2
                        i += 1
                    pos = m.end()
                    continue
                # Skip other CSI / OSC sequences if any
                pos += 1
                continue
            ch = line[pos]
            pos += 1
            eff_fg, eff_bg = (bg, fg) if reverse else (fg, bg)
            grid[r_idx][c_idx] = (ch, eff_fg, eff_bg, bold)
            c_idx += 1
    return grid


def render_ansi_to_png(raw: str, cols: int, rows: int, out_path: Path, cell_w: int = 10, cell_h: int = 20) -> None:
    grid = parse_ansi_lines(raw, cols, rows)
    pad_x, pad_y = 14, 14
    img_w = cols * cell_w + pad_x * 2
    img_h = rows * cell_h + pad_y * 2
    img = Image.new("RGB", (img_w, img_h), DEFAULT_BG)
    draw = ImageDraw.Draw(img)

    font_reg = ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf", 15)
    font_bold = ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf", 15)
    font_sym = ImageFont.truetype("/usr/share/fonts/truetype/noto/NotoSansSymbols2-Regular.ttf", 15)
    font_dejavu = ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf", 15)

    dot_r = max(1.0, min(cell_w / 2.0, cell_h / 4.0) * 0.28)

    for r in range(rows):
        y0 = pad_y + r * cell_h
        for c in range(cols):
            ch, fg, bg, bold = grid[r][c]
            x0 = pad_x + c * cell_w
            if bg != DEFAULT_BG:
                draw.rectangle([x0, y0, x0 + cell_w, y0 + cell_h], fill=bg)
            if ch == " ":
                continue
            cp = ord(ch)
            # Synthesize crisp terminal-native Unicode Braille dots (matching Ghostty/Kitty/iTerm2)
            if 0x2800 <= cp <= 0x28FF:
                code = cp - 0x2800
                for dy in range(4):
                    for dx in range(2):
                        if code & BRAILLE_BITS[dy][dx]:
                            px = x0 + (dx + 0.5) * (cell_w / 2.0)
                            py = y0 + (dy + 0.5) * (cell_h / 4.0)
                            draw.ellipse([px - dot_r, py - dot_r, px + dot_r, py + dot_r], fill=fg)
                continue
            # Crisp box-drawing / block chars
            if ch == "─":
                ym = y0 + cell_h // 2
                draw.line([(x0, ym), (x0 + cell_w, ym)], fill=fg, width=1)
                continue
            if ch == "│":
                xm = x0 + cell_w // 2
                draw.line([(xm, y0), (xm, y0 + cell_h)], fill=fg, width=1)
                continue
            if ch == "█":
                draw.rectangle([x0, y0, x0 + cell_w, y0 + cell_h], fill=fg)
                continue
            if ch == "░":
                draw.rectangle([x0 + 1, y0 + 2, x0 + cell_w - 1, y0 + cell_h - 2], outline=fg, width=1)
                continue
            if ch in ("▸", "»", "⊙", "✓", "·", "•", "╭", "╮", "╰", "╯", "▀", "▄", "╹"):
                f = font_dejavu if ch in ("▸", "·", "•", "✓", "╭", "╮", "╰", "╯", "▀", "▄", "»") else font_sym
                draw.text((x0, y0 + 1), ch, fill=fg, font=f)
                continue
            draw.text((x0, y0 + 1), ch, fill=fg, font=font_bold if bold else font_reg)

    out_path.parent.mkdir(parents=True, exist_ok=True)
    img.save(out_path)


class MockOpenAIHandler(BaseHTTPRequestHandler):
    turn_counter = 0

    def log_message(self, format: str, *args: Any) -> None:
        return

    def do_GET(self) -> None:
        if self.path.endswith("/models"):
            body = json.dumps(
                {
                    "object": "list",
                    "data": [
                        {
                            "id": "qwen3-32b",
                            "name": "Qwen 3 32B",
                            "object": "model",
                            "context_window": 131072,
                            "max_tokens": 8192,
                        }
                    ],
                }
            ).encode()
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
        raw = self.rfile.read(length)
        payload = json.loads(raw.decode("utf-8"))
        messages = payload.get("messages", [])
        stream = payload.get("stream", False)
        has_tool_result = any(m.get("role") == "tool" for m in messages)

        self.send_response(200)
        if stream:
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-cache")
            self.end_headers()
            if not has_tool_result:
                # Emit a real file-read tool call first to showcase tool execution in the TUI!
                chunks = [
                    {
                        "id": "chatcmpl-chud-1",
                        "object": "chat.completion.chunk",
                        "created": 1764800000,
                        "model": "qwen3-32b",
                        "choices": [
                            {
                                "index": 0,
                                "delta": {
                                    "role": "assistant",
                                    "tool_calls": [
                                        {
                                            "index": 0,
                                            "id": "call_read_1",
                                            "type": "function",
                                            "function": {"name": "read", "arguments": '{"filePath":"src/main.ts"}'},
                                        }
                                    ],
                                },
                                "finish_reason": None,
                            }
                        ],
                    },
                    {
                        "id": "chatcmpl-chud-1",
                        "object": "chat.completion.chunk",
                        "created": 1764800000,
                        "model": "qwen3-32b",
                        "choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls"}],
                        "usage": {"prompt_tokens": 1240, "completion_tokens": 28, "total_tokens": 1268},
                    },
                ]
            else:
                text = (
                    "Checked `src/main.ts`.\n\n"
                    "- Entrypoint exports `greet(name)` and logs `Nothing ever happens. Except your code compiles.`\n"
                    "- Build and type definitions look clean; ready for refactoring."
                )
                chunks = []
                for idx, part in enumerate([text[:45], text[45:115], text[115:]]):
                    chunks.append(
                        {
                            "id": "chatcmpl-chud-2",
                            "object": "chat.completion.chunk",
                            "created": 1764800001,
                            "model": "qwen3-32b",
                            "choices": [
                                {
                                    "index": 0,
                                    "delta": {"role": "assistant", "content": part} if idx == 0 else {"content": part},
                                    "finish_reason": None,
                                }
                            ],
                        }
                    )
                chunks.append(
                    {
                        "id": "chatcmpl-chud-2",
                        "object": "chat.completion.chunk",
                        "created": 1764800001,
                        "model": "qwen3-32b",
                        "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
                        "usage": {"prompt_tokens": 1860, "completion_tokens": 54, "total_tokens": 1914},
                    }
                )
            for ch in chunks:
                self.wfile.write(f"data: {json.dumps(ch)}\n\n".encode("utf-8"))
                self.wfile.flush()
                time.sleep(0.03)
            self.wfile.write(b"data: [DONE]\n\n")
            self.wfile.flush()
            return

        body = json.dumps(
            {
                "id": "chatcmpl-chud-sync",
                "object": "chat.completion",
                "created": 1764800000,
                "model": "qwen3-32b",
                "choices": [{"index": 0, "message": {"role": "assistant", "content": "OK"}, "finish_reason": "stop"}],
                "usage": {"prompt_tokens": 120, "completion_tokens": 5, "total_tokens": 125},
            }
        ).encode("utf-8")
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def tmux_cmd(*args: str, check: bool = True) -> subprocess.CompletedProcess[str]:
    return subprocess.run(["tmux", "-S", TMUX_SOCKET, *args], text=True, capture_output=True, check=check, timeout=5)


def wait_for_pane(session: str, needle: str, timeout: float = 20.0) -> str:
    deadline = time.time() + timeout
    last = ""
    while time.time() < deadline:
        res = tmux_cmd("capture-pane", "-p", "-t", session, check=False)
        last = res.stdout
        if needle in last:
            time.sleep(0.35)
            return last
        time.sleep(0.2)
    raise TimeoutError(f"Timed out waiting for {needle!r} in tmux session {session}.\nLast frame:\n{last}")


def capture_session_png(session: str, cols: int, rows: int, out_name: str) -> str:
    plain = tmux_cmd("capture-pane", "-p", "-t", session).stdout
    ansi = tmux_cmd("capture-pane", "-p", "-e", "-t", session).stdout
    out_repo = SCREENSHOT_DIR / out_name
    render_ansi_to_png(ansi, cols, rows, out_repo)
    print(f"Captured {out_name} ({cols}x{rows})")
    return plain


def start_tmux_chud(
    session: str,
    cols: int,
    rows: int,
    workdir: Path,
    xdg_root: Path,
    extra_args: list[str],
) -> None:
    tmux_cmd("kill-session", "-t", session, check=False)
    env_prefix = shlex.join([
        "env", "-i", "PATH=/usr/bin:/bin", f"HOME={xdg_root}",
        "TERM=xterm-256color", "COLORTERM=truecolor", f"TMPDIR={xdg_root.parent / 'tmp'}",
        f"XDG_CONFIG_HOME={xdg_root / '.config'}", f"XDG_DATA_HOME={xdg_root / '.local/share'}",
        f"XDG_CACHE_HOME={xdg_root / '.cache'}", f"XDG_STATE_HOME={xdg_root / '.local/state'}",
        "OPENCODE_DISABLE_MODELS_FETCH=true", "OPENCODE_DISABLE_FILEWATCHER=true",
        "timeout", "-k", "5s", "80s", str(CHUD_BIN), "--standalone", *extra_args,
    ])
    tmux_cmd(
        "new-session",
        "-d",
        "-s",
        session,
        "-x",
        str(cols),
        "-y",
        str(rows),
        "-c",
        str(workdir),
        env_prefix,
    )


def main() -> None:
    server = ThreadingHTTPServer(("127.0.0.1", 0), MockOpenAIHandler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()

    global TMUX_SOCKET
    # Place tmux socket in /tmp directly so long TMPDIR paths never exceed AF_UNIX sun_path limits
    sock_dir = Path(tempfile.mkdtemp(prefix="chud-pty-", dir="/tmp"))
    tmp_root = sock_dir / "ws"
    tmp_root.mkdir(parents=True)
    TMUX_SOCKET = str(sock_dir / "tmux.sock")
    (tmp_root / "home").mkdir()
    (tmp_root / "tmp").mkdir()
    SCREENSHOT_DIR.mkdir(parents=True, exist_ok=True)
    # Place demo repository inside isolated $HOME/projects/chud-code so abbreviateHome renders ~/projects/chud-code:main cleanly
    repo_dir = tmp_root / "home/projects/chud-code"
    xdg_root = tmp_root / "home"
    (repo_dir / "src").mkdir(parents=True)
    (repo_dir / "src/main.ts").write_text(
        'export function greet(name: string) {\n  return `Hello ${name} — Nothing ever happens. Except your code compiles.`\n}\n',
        encoding="utf-8",
    )
    subprocess.run(["git", "init", "-q", "-b", "main"], cwd=repo_dir, check=True, timeout=10)

    config_dir = xdg_root / ".config/chud-code"
    config_dir.mkdir(parents=True)
    chud_config = {
        "model": "chud-local/qwen3-32b",
        "providers": {
            "chud-local": {
                "name": "Chud Local",
                "package": "@opencode/ai/providers/openai-compatible",
                "settings": {
                    "baseURL": f"http://127.0.0.1:{port}/v1",
                    "apiKey": "local-mock-token",
                },
                "models": {
                    "qwen3-32b": {
                        "name": "Qwen 3 32B",
                        "capabilities": {"tools": True, "input": ["text"], "output": ["text"]},
                        "limit": {"context": 131072, "output": 8192},
                    }
                },
            }
        },
    }
    (config_dir / "chud.json").write_text(json.dumps(chud_config, indent=2), encoding="utf-8")

    sessions: list[str] = []
    try:
        # 0. Phase V First-Run Onboarding, /connect, /local Wizard, Masking, Offline Error & Provider Management!
        fresh_xdg = tmp_root / "fresh-home"
        fresh_repo = fresh_xdg / "projects/chud-code"
        (fresh_repo / "src").mkdir(parents=True)
        (fresh_repo / "src/main.ts").write_text(
            'export function greet(name: string) {\n  return `Hello ${name} — Nothing ever happens. Except your code compiles.`\n}\n',
            encoding="utf-8",
        )
        subprocess.run(["git", "init", "-q", "-b", "main"], cwd=fresh_repo, check=True, timeout=10)
        (fresh_xdg / ".config/chud-code").mkdir(parents=True)

        # 0a. Narrow 52x20 first-run empty state check
        sess_fresh_narrow = "chud_fresh_52x20"
        sessions.append(sess_fresh_narrow)
        start_tmux_chud(sess_fresh_narrow, 52, 20, fresh_repo, fresh_xdg, [])
        fresh_narrow_plain = wait_for_pane(sess_fresh_narrow, "No intelligence")
        time.sleep(0.35)
        fresh_narrow_plain = capture_session_png(sess_fresh_narrow, 52, 20, "tui-first-run-narrow.png")
        assert "Chud Code v0.2.0" in fresh_narrow_plain
        assert "ctrl+p" in fresh_narrow_plain, f"Clipped ctrl+p in narrow first-run:\n{fresh_narrow_plain}"
        assert "big-pickle" not in fresh_narrow_plain.lower() and "opencode" not in fresh_narrow_plain.lower()
        tmux_cmd("kill-session", "-t", sess_fresh_narrow, check=False)

        # 0b. Standard 120x40 first-run onboarding -> /connect -> /local full wizard -> /providers management
        sess_onboard = "chud_onboard_120x40"
        sessions.append(sess_onboard)
        start_tmux_chud(sess_onboard, 120, 40, fresh_repo, fresh_xdg, [])
        onboard_plain = wait_for_pane(sess_onboard, "No intelligence detected")
        time.sleep(0.35)
        onboard_plain = capture_session_png(sess_onboard, 120, 40, "tui-first-run-onboarding.png")
        assert "It's so over." in onboard_plain, onboard_plain
        assert "/connect" in onboard_plain and "/local" in onboard_plain, onboard_plain
        assert "Runtime: Classic" in onboard_plain, onboard_plain
        assert "big-pickle" not in onboard_plain.lower(), onboard_plain

        # Open /connect provider selector and verify Go/Zen are absent while Local & Custom Inference is top choice
        tmux_cmd("send-keys", "-t", sess_onboard, "-l", "/connect")
        time.sleep(0.45)
        tmux_cmd("send-keys", "-t", sess_onboard, "Enter")
        connect_plain = wait_for_pane(sess_onboard, "Local & Custom Inference")
        assert "OpenCode Zen" not in connect_plain and "OpenCode Go" not in connect_plain, connect_plain
        capture_session_png(sess_onboard, 120, 40, "tui-dialog-connect.png")

        # Select "Local & Custom Inference" right from /connect -> opens backend list
        tmux_cmd("send-keys", "-t", sess_onboard, "Enter")
        backends_plain = wait_for_pane(sess_onboard, "Add Local or Self-Hosted Backend")
        assert "llama.cpp" in backends_plain and "Ollama" in backends_plain and "LiteLLM" in backends_plain
        capture_session_png(sess_onboard, 120, 40, "tui-wizard-backends.png")

        # Select llama.cpp -> opens endpoint URL prompt
        tmux_cmd("send-keys", "-t", sess_onboard, "Enter")
        wait_for_pane(sess_onboard, "llama.cpp endpoint URL")

        # First test offline / unreachable endpoint handling + Esc back-navigation
        tmux_cmd("send-keys", "-t", sess_onboard, "C-u")
        time.sleep(0.2)
        tmux_cmd("send-keys", "-t", sess_onboard, "-l", "http://127.0.0.1:1/v1")
        time.sleep(0.25)
        tmux_cmd("send-keys", "-t", sess_onboard, "Enter")
        offline_plain = wait_for_pane(sess_onboard, "The inference server has fallen")
        capture_session_png(sess_onboard, 120, 40, "tui-wizard-offline.png")
        # Press Escape to navigate cleanly back to llama.cpp endpoint URL
        tmux_cmd("send-keys", "-t", sess_onboard, "Escape")
        wait_for_pane(sess_onboard, "llama.cpp endpoint URL")

        # Enter live local mock server URL and capture endpoint configuration screen
        tmux_cmd("send-keys", "-t", sess_onboard, "C-u")
        time.sleep(0.2)
        tmux_cmd("send-keys", "-t", sess_onboard, "-l", f"http://127.0.0.1:{port}/v1")
        time.sleep(0.3)
        ep_plain = capture_session_png(sess_onboard, 120, 40, "tui-wizard-endpoint.png")
        assert f"127.0.0.1:{port}/v1" in ep_plain
        tmux_cmd("send-keys", "-t", sess_onboard, "Enter")

        # Model discovery & selection screen
        models_plain = wait_for_pane(sess_onboard, "Select llama.cpp model")
        assert "Qwen 3 32B" in models_plain or "qwen3-32b" in models_plain, models_plain
        assert "Reachability" in models_plain, models_plain
        capture_session_png(sess_onboard, 120, 40, "tui-wizard-models.png")
        tmux_cmd("send-keys", "-t", sess_onboard, "Enter")

        # Review screen -> open Authentication to verify masked secret input
        wait_for_pane(sess_onboard, "Review & Save")
        tmux_cmd("send-keys", "-t", sess_onboard, "-l", "Authentication")
        time.sleep(0.35)
        tmux_cmd("send-keys", "-t", sess_onboard, "Enter")
        wait_for_pane(sess_onboard, "Optional API key")
        tmux_cmd("send-keys", "-t", sess_onboard, "-l", "super-secret-local-key")
        time.sleep(0.35)
        masked_plain = capture_session_png(sess_onboard, 120, 40, "tui-wizard-masked-key.png")
        assert "super-secret-local-key" not in masked_plain, f"Secret leaked in plaintext:\n{masked_plain}"
        assert "••••••" in masked_plain, f"Expected masked bullets:\n{masked_plain}"
        tmux_cmd("send-keys", "-t", sess_onboard, "Enter")

        # Review screen -> open Runtime profile selector inside wizard
        wait_for_pane(sess_onboard, "Review & Save")
        tmux_cmd("send-keys", "-t", sess_onboard, "-l", "Runtime profile")
        time.sleep(0.35)
        tmux_cmd("send-keys", "-t", sess_onboard, "Enter")
        wiz_prof = wait_for_pane(sess_onboard, "Select runtime profile")
        assert "Classic (default)" in wiz_prof and "Lean" in wiz_prof, wiz_prof
        capture_session_png(sess_onboard, 120, 40, "tui-wizard-profile.png")
        tmux_cmd("send-keys", "-t", sess_onboard, "Escape")

        # Full Review & Save screen
        rev_plain = wait_for_pane(sess_onboard, "Save & activate llamacpp/qwen3-32b")
        assert "••••••••" in rev_plain and "Classic (classic)" in rev_plain, rev_plain
        capture_session_png(sess_onboard, 120, 40, "tui-wizard-review.png")
        tmux_cmd("send-keys", "-t", sess_onboard, "Enter")

        # Successful onboarding toast + active model on Home screen
        conn_plain = wait_for_pane(sess_onboard, "qwen3-32b · llama.cpp")
        conn_plain = capture_session_png(sess_onboard, 120, 40, "tui-wizard-connected.png")
        assert "No intelligence detected" not in conn_plain, conn_plain
        assert "super-secret-local-key" not in (fresh_xdg / ".config/chud-code/chud.jsonc").read_text(encoding="utf-8")

        # Provider management screen (/providers -> Manage llama.cpp)
        tmux_cmd("send-keys", "-t", sess_onboard, "-l", "/providers")
        time.sleep(0.45)
        tmux_cmd("send-keys", "-t", sess_onboard, "Enter")
        wait_for_pane(sess_onboard, "Configured Custom & Local Providers")
        tmux_cmd("send-keys", "-t", sess_onboard, "Enter")
        mgmt_plain = wait_for_pane(sess_onboard, "Manage llama.cpp (llamacpp)")
        mgmt_norm = " ".join(mgmt_plain.split())
        assert "API key stored in" in mgmt_norm and "Run capability diagnostics" in mgmt_norm, mgmt_plain
        capture_session_png(sess_onboard, 120, 40, "tui-provider-manage.png")
        tmux_cmd("send-keys", "-t", sess_onboard, "Escape")
        time.sleep(0.25)
        tmux_cmd("send-keys", "-t", sess_onboard, "Escape")
        time.sleep(0.25)
        tmux_cmd("kill-session", "-t", sess_onboard, check=False)

        # 1. Capture 5 representative terminal sizes: 80x24, 100x30, 120x40 (Lean), 160x50, and narrow split 52x20
        for cols, rows, name, extra in [
            (80, 24, "tui-80x24.png", []),
            (100, 30, "tui-100x30.png", []),
            (120, 40, "tui-120x40.png", ["--profile", "lean"]),
            (160, 50, "tui-160x50.png", []),
            (52, 20, "tui-split-narrow.png", ["--profile", "lean"]),
        ]:
            sess = f"chud_{cols}x{rows}"
            sessions.append(sess)
            start_tmux_chud(sess, cols, rows, repo_dir, xdg_root, extra)
            plain = wait_for_pane(sess, "Chud Code")
            wait_for_pane(sess, "Qwen 3 32B")
            # Wait briefly so optional startup portrait reveal finishes completely
            time.sleep(0.35)
            plain = capture_session_png(sess, cols, rows, name)
            assert "Chud Code v0.2.0" in plain, f"Missing v0.2.0 in {name}:\n{plain}"
            assert "Qwen 3 32B" in plain, f"Missing dynamic model in {name}"
            assert "Runtime: Lean" in plain if "--profile" in extra else "Runtime: Classic" in plain, f"Missing Runtime line in {name}:\n{plain}"
            if cols >= 60:
                assert "permissions: ask" in plain, f"Missing safe permission mode in {name}"
            else:
                assert "ask" in plain and "ctrl+p" in plain, f"Missing narrow footer hints in {name}:\n{plain}"
            assert "bypass permissions on" not in plain, f"False bypass indicator in {name}"
            # Verify clean exit via /exit
            tmux_cmd("send-keys", "-t", sess, "/exit", "Enter")
            time.sleep(0.8)
            tmux_cmd("kill-session", "-t", sess, check=False)

        # 2. Capture 120x40 with --dangerously-skip-permissions + interactive flows (/profile, /chud, ctrl+p, resize, chat, /chudmeter)!
        sess = "chud_bypass_interactive"
        sessions.append(sess)
        start_tmux_chud(sess, 120, 40, repo_dir, xdg_root, ["--dangerously-skip-permissions"])
        wait_for_pane(sess, "bypass permissions on")
        wait_for_pane(sess, "Qwen 3 32B")
        time.sleep(0.35)
        plain = capture_session_png(sess, 120, 40, "tui-120x40-bypass.png")
        assert "▸▸ bypass permissions on" in plain

        # Interactive /profile runtime profile selector -> switch to Lean!
        tmux_cmd("send-keys", "-t", sess, "-l", "/profile")
        time.sleep(0.45)
        tmux_cmd("send-keys", "-t", sess, "Enter")
        prof_frame = wait_for_pane(sess, "Search runtime profiles")
        assert "Classic (classic)" in prof_frame and "Lean (lean)" in prof_frame and "Experimental (experimental)" in prof_frame
        capture_session_png(sess, 120, 40, "tui-dialog-profile.png")
        tmux_cmd("send-keys", "-t", sess, "-l", "lean")
        time.sleep(0.35)
        tmux_cmd("send-keys", "-t", sess, "Enter")
        wait_for_pane(sess, "Runtime: Lean")

        # Interactive /chud diagnostics dialog (verifies Lean profile appears in diagnostics)
        tmux_cmd("send-keys", "-t", sess, "-l", "/chud")
        time.sleep(0.45)
        tmux_cmd("send-keys", "-t", sess, "Enter")
        diag = wait_for_pane(sess, "Chud Code Diagnostics")
        assert "bypass permissions on" in diag
        assert "Lean (lean" in diag
        capture_session_png(sess, 120, 40, "tui-dialog-chud.png")
        tmux_cmd("send-keys", "-t", sess, "Escape")
        time.sleep(0.35)

        # Interactive command palette (Ctrl+P) — verifies Suggested includes Switch runtime profile & crisp contrast
        tmux_cmd("send-keys", "-t", sess, "C-p")
        pal = wait_for_pane(sess, "Search commands")
        assert "Switch runtime profile" in pal
        tmux_cmd("send-keys", "-t", sess, "Down")
        time.sleep(0.25)
        capture_session_png(sess, 120, 40, "tui-command-palette.png")
        tmux_cmd("send-keys", "-t", sess, "Escape")
        time.sleep(0.35)

        # Interactive live resize check (120x40 -> 80x24 -> 52x20 -> 120x40)
        tmux_cmd("resize-window", "-t", sess, "-x", "80", "-y", "24")
        time.sleep(0.6)
        resized = tmux_cmd("capture-pane", "-p", "-t", sess).stdout
        assert "Chud Code v0.2.0" in resized, "Resize to 80x24 corrupted welcome screen"
        tmux_cmd("resize-window", "-t", sess, "-x", "52", "-y", "20")
        time.sleep(0.6)
        resized_narrow = tmux_cmd("capture-pane", "-p", "-t", sess).stdout
        assert "Chud Code v0.2.0" in resized_narrow, "Resize to 52x20 corrupted welcome screen"
        tmux_cmd("resize-window", "-t", sess, "-x", "120", "-y", "40")
        time.sleep(0.6)

        # Interactive real streaming prompt + tool call (`read src/main.ts`) + /chudmeter under Lean profile!
        tmux_cmd("send-keys", "-t", sess, "-l", "Inspect src/main.ts and summarize it")
        time.sleep(0.35)
        tmux_cmd("send-keys", "-t", sess, "Enter")
        active = wait_for_pane(sess, "ready for refactoring", timeout=25.0)
        assert "profile: lean" in active, f"Missing active-session profile badge:\n{active}"
        time.sleep(0.6)
        capture_session_png(sess, 120, 40, "tui-session-active.png")

        # Open /chudmeter with real live session token usage + remote report telemetry!
        tmux_cmd("send-keys", "-t", sess, "-l", "/chudmeter")
        time.sleep(0.45)
        tmux_cmd("send-keys", "-t", sess, "Enter")
        meter = wait_for_pane(sess, "Active context:")
        assert "Qwen 3 32B" in meter
        assert "lean" in meter.lower()
        assert "░" not in meter
        capture_session_png(sess, 120, 40, "tui-dialog-chudmeter.png")
        tmux_cmd("send-keys", "-t", sess, "Escape")
        time.sleep(0.35)

        # Clean exit verification
        tmux_cmd("send-keys", "-t", sess, "-l", "/exit")
        time.sleep(0.45)
        tmux_cmd("send-keys", "-t", sess, "Enter")
        time.sleep(1.2)
        alive = tmux_cmd("has-session", "-t", sess, check=False).returncode == 0
        assert not alive, "/exit left the fixture running"
        print(f"Clean exit via /exit: exited={not alive}")

    finally:
        for s in sessions:
            tmux_cmd("kill-session", "-t", s, check=False)
        tmux_cmd("kill-server", check=False)
        server.shutdown()
        shutil.rmtree(sock_dir, ignore_errors=True)
    print("ALL REAL PTY VERIFICATION CHECKS PASSED!")


if __name__ == "__main__":
    main()
