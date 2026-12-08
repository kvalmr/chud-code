#!/usr/bin/env python3
"""
Authorized live-provider verification suite for Chud Code v0.2.0.

Runs the compiled `chud` executable against a user-authorized live model endpoint
(local OpenAI-compatible server such as llama.cpp/LiteLLM, or a cloud provider)
inside a disposable temporary git repository across `classic`, `lean`, and
`experimental` runtime profiles.

Safety guarantees:
- Never inspects ~/.ssh, other home directories, or external agent credential stores.
- Uses an isolated temporary XDG_DATA_HOME / XDG_STATE_HOME / XDG_CACHE_HOME so
  test sessions never pollute your personal session database.
- Copies only an explicitly passed `--config <path>` (if provided) or relies on
  standard provider environment variables you export in your shell.

Usage:
  export ANTHROPIC_API_KEY=...   # or OPENAI_API_KEY / GEMINI_API_KEY / --config
  python3 script/verify-chud-live.py --model anthropic/claude-sonnet-4-5 --out live-report.json
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[1]
DEFAULT_BINARY = REPO_ROOT / "packages/cli/dist/chud-linux-x64/bin/chud"


def run_cmd(cmd: list[str], cwd: Path, env: dict[str, str], timeout: int = 120) -> subprocess.CompletedProcess[str]:
    return subprocess.run(cmd, cwd=cwd, env=env, text=True, capture_output=True, timeout=timeout)


def make_fixture_repo(base: Path) -> Path:
    repo = base / "fixture-repo"
    (repo / "src").mkdir(parents=True)
    (repo / "src/math.ts").write_text(
        "export function add(a: number, b: number): number {\n  return a - b\n}\n",
        encoding="utf-8",
    )
    subprocess.run(["git", "init", "-q", "-b", "main"], cwd=repo, check=True)
    return repo


def verify_profile(
    binary: Path,
    model: str,
    profile: str,
    base_env: dict[str, str],
    config_file: Path | None,
) -> dict[str, Any]:
    root = Path(tempfile.mkdtemp(prefix=f"chud-live-{profile}-"))
    try:
        repo = make_fixture_repo(root)
        xdg = root / "xdg"
        cfg_dir = xdg / "config/chud-code"
        cfg_dir.mkdir(parents=True)
        if config_file is not None:
            shutil.copyfile(config_file, cfg_dir / "chud.json")

        env = {
            **base_env,
            "HOME": str(root / "home"),
            "TMPDIR": str(root / "tmp"),
            "XDG_CONFIG_HOME": str(xdg / "config"),
            "XDG_DATA_HOME": str(xdg / "data"),
            "XDG_CACHE_HOME": str(xdg / "cache"),
            "XDG_STATE_HOME": str(xdg / "state"),
            "CHUD_USE_OPENCODE_CONFIG": "0",
        }
        Path(env["HOME"]).mkdir(parents=True, exist_ok=True)
        Path(env["TMPDIR"]).mkdir(parents=True, exist_ok=True)

        # 1. Read + edit + shell verification
        t0 = time.monotonic()
        fix = run_cmd(
            [
                str(binary),
                "run",
                "--standalone",
                "--dangerously-skip-permissions",
                "--profile",
                profile,
                "--model",
                model,
                "Read src/math.ts, fix the bug in add(a, b) so it returns a + b, and verify with a quick bun -e check.",
            ],
            cwd=repo,
            env=env,
        )
        elapsed_ms = round((time.monotonic() - t0) * 1000)
        fixed_text = (repo / "src/math.ts").read_text(encoding="utf-8")
        fix_ok = fix.returncode == 0 and "a + b" in fixed_text

        # 2. Session continuation
        cont = run_cmd(
            [
                str(binary),
                "run",
                "--standalone",
                "--continue",
                "--profile",
                profile,
                "--model",
                model,
                "Reply with the single token CONTINUE_OK if src/math.ts now adds a and b.",
            ],
            cwd=repo,
            env=env,
        )
        cont_ok = cont.returncode == 0 and "CONTINUE_OK" in cont.stdout

        # 3. Read-only Plan mode enforcement
        plan = run_cmd(
            [
                str(binary),
                "run",
                "--standalone",
                "--agent",
                "plan",
                "--profile",
                profile,
                "--model",
                model,
                "Inspect src/math.ts in read-only Plan mode and summarize it in one sentence without editing any files.",
            ],
            cwd=repo,
            env=env,
        )
        plan_ok = plan.returncode == 0 and "a + b" in (repo / "src/math.ts").read_text(encoding="utf-8")

        # 4. Deferred tool activation check (subagent explore)
        deferred = run_cmd(
            [
                str(binary),
                "run",
                "--standalone",
                "--dangerously-skip-permissions",
                "--profile",
                profile,
                "--model",
                model,
                "Use the subagent tool (enable it first via chud_tools if deferred) with agent 'explore' to confirm what src/math.ts exports.",
            ],
            cwd=repo,
            env=env,
        )
        deferred_ok = deferred.returncode == 0

        # 5. Collect runtime report for the primary fix+continue session
        sessions_raw = run_cmd(
            [str(binary), "session", "list", "--standalone", "--format", "json"],
            cwd=repo,
            env=env,
            timeout=30,
        )
        sessions = json.loads(sessions_raw.stdout) if sessions_raw.returncode == 0 and sessions_raw.stdout.strip() else []
        report = None
        if sessions:
            sid = sessions[-1]["id"]
            rep_res = run_cmd([str(binary), "runtime", "report", "--standalone", "--json", sid], cwd=repo, env=env, timeout=30)
            if rep_res.returncode == 0 and rep_res.stdout.strip():
                report = json.loads(rep_res.stdout)

        return {
            "profile": profile,
            "model": model,
            "fixOk": fix_ok,
            "continueOk": cont_ok,
            "planReadOnlyOk": plan_ok,
            "deferredActivationOk": deferred_ok,
            "fixWallMs": elapsed_ms,
            "report": report,
        }
    finally:
        shutil.rmtree(root, ignore_errors=True)


def main() -> None:
    parser = argparse.ArgumentParser(description="Run authorized live-inference verification across Chud runtime profiles.")
    parser.add_argument("--binary", type=Path, default=DEFAULT_BINARY, help="Compiled chud binary path.")
    parser.add_argument("--model", default=os.environ.get("CHUD_LIVE_MODEL", ""), help="Authorized providerID/modelID.")
    parser.add_argument("--config", type=Path, default=None, help="Optional chud.json with local/custom provider config.")
    parser.add_argument("--profiles", default="classic,lean,experimental", help="Comma-separated profiles to verify.")
    parser.add_argument("--out", type=Path, default=None, help="Optional path to write JSON report.")
    args = parser.parse_args()

    if not args.binary.is_file():
        sys.exit(f"Binary not found at {args.binary}. Build first with `CHUD_VERSION=0.2.0 CHUD_CHANNEL=latest bun run chud:build`.")
    if not args.model:
        sys.exit("Missing --model <provider/model> (or CHUD_LIVE_MODEL). Refusing to guess or probe unauthorized endpoints.")

    profiles = [p.strip() for p in args.profiles.split(",") if p.strip()]
    results = []
    for profile in profiles:
        print(f"Running live verification for profile={profile} model={args.model}...", flush=True)
        res = verify_profile(args.binary, args.model, profile, dict(os.environ), args.config)
        results.append(res)
        rep = res.get("report") or {}
        ptok = rep.get("providerTokens") or {}
        ttft = ((rep.get("timing") or {}).get("ttftMs") or {}).get("p50")
        print(
            f"  profile={profile:12s} fix={res['fixOk']} cont={res['continueOk']} "
            f"plan={res['planReadOnlyOk']} deferred={res['deferredActivationOk']} "
            f"in={ptok.get('input', 0)} out={ptok.get('output', 0)} cacheRead={ptok.get('cacheRead', 0)} ttft_p50={ttft}ms"
        )

    summary = {"version": "0.2.0", "model": args.model, "results": results}
    if args.out:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")
        print(f"Wrote {args.out}")

    all_ok = all(r["fixOk"] and r["continueOk"] and r["planReadOnlyOk"] and r["deferredActivationOk"] for r in results)
    sys.exit(0 if all_ok else 1)


if __name__ == "__main__":
    main()
