"""Standalone isolated Hermes Agent v0.23.6 child worker entry point.

Executed under Hermes's own runtime Python with isolated HERMES_HOME, LOCALAPPDATA,
USERPROFILE, HOME and HERMES_SAFE_MODE=1 / HERMES_IGNORE_USER_CONFIG=1 /
HERMES_IGNORE_RULES=1 / HERMES_DISABLE_LAZY_INSTALLS=1.

Communicates strictly via UTF-8 JSONL over stdin/stdout; any stray library stdout
is redirected to stderr so the RPC stream stays clean.
"""
from __future__ import annotations

import json
import os
from pathlib import Path
import shutil
import sys
import time
from typing import Any

# Reserve original stdout strictly for JSONL RPC frames.
_RPC_OUT = sys.stdout
sys.stdout = sys.stderr

for _stream in (sys.stdin, sys.stderr, _RPC_OUT):
    reconfigure = getattr(_stream, "reconfigure", None)
    if callable(reconfigure):
        try:
            reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass


def _emit(payload: dict[str, Any]) -> None:
    _RPC_OUT.write(json.dumps(payload, ensure_ascii=False) + "\n")
    _RPC_OUT.flush()


def _is_within(child: Path, parent: Path) -> bool:
    child_norm = Path(os.path.normcase(str(child.resolve(strict=False))))
    parent_norm = Path(os.path.normcase(str(parent.resolve(strict=False))))
    try:
        child_norm.relative_to(parent_norm)
        return True
    except ValueError:
        return False


def _detect_hermes_version(repo_path: str | None) -> str:
    if not repo_path:
        return "unknown"
    repo = Path(repo_path)
    head_file = repo / ".git" / "HEAD"
    try:
        head = head_file.read_text(encoding="utf-8").strip()
    except OSError:
        return "unknown"
    if head.startswith("a6d60eda2aa6"):
        return "v0.23.6"
    packed = repo / ".git" / "packed-refs"
    if packed.exists():
        try:
            for line in packed.read_text(encoding="utf-8").splitlines():
                if line.startswith(head) and "refs/tags/" in line:
                    tag = line.split("refs/tags/", 1)[1].strip()
                    if tag.startswith("v"):
                        return tag
        except OSError:
            pass
    return head[:12] if head else "unknown"


def _attached_tool_names(agent: Any) -> list[str]:
    tools = getattr(agent, "tools", None) or []
    names: list[str] = []
    for entry in tools:
        if isinstance(entry, dict):
            fn = entry.get("function")
            if isinstance(fn, dict) and fn.get("name"):
                names.append(str(fn["name"]))
                continue
        names.append(str(entry))
    return names


def _redact(text: str, secret: str) -> str:
    if secret and secret in text:
        return text.replace(secret, "[REDACTED]")
    return text


def _build_agent(
    *,
    base_url: str,
    api_key: str,
    model: str,
    run_budget_seconds: float,
) -> tuple[Any, str, list[str]]:
    from hermes_constants import get_hermes_home
    from run_agent import AIAgent
    try:
        from tools.toolsets import TOOLSETS
    except ModuleNotFoundError as exc:
        if exc.name not in ("tools", "tools.toolsets"):
            raise
        from toolsets import TOOLSETS

    hermes_home = Path(str(get_hermes_home())).resolve(strict=False)
    isolated_root_raw = os.environ.get("JARVIS_HERMES_ISOLATED_ROOT", "").strip()
    if not isolated_root_raw:
        raise RuntimeError(
            "HERMES_ISOLATION_FAILED: JARVIS_HERMES_ISOLATED_ROOT is unset or empty."
        )
    isolated_root = Path(isolated_root_raw).resolve(strict=False)
    if not _is_within(hermes_home, isolated_root):
        raise RuntimeError(
            f"HERMES_ISOLATION_FAILED: HERMES_HOME {hermes_home} escaped {isolated_root}"
        )

    agent = AIAgent(
        base_url=base_url,
        api_key=api_key,
        provider="custom",
        model=model,
        max_iterations=1,
        enabled_toolsets=[],
        disabled_toolsets=list(TOOLSETS.keys()),
        save_trajectories=False,
        quiet_mode=True,
        skip_context_files=True,
        load_soul_identity=False,
        skip_memory=True,
        skip_background_review=True,
        run_budget_seconds=float(run_budget_seconds),
    )
    agent._persist_disabled = True
    attached = _attached_tool_names(agent)
    return agent, str(hermes_home), attached


def _purge_isolated_dirs() -> tuple[int, list[str]]:
    isolated_root_raw = os.environ.get("JARVIS_HERMES_ISOLATED_ROOT", "").strip()
    if not isolated_root_raw:
        return 0, []
    root = Path(isolated_root_raw).resolve(strict=False)
    removed = 0
    remaining: list[str] = []
    for name in (
        "hermes_home",
        "localappdata",
        "appdata",
        "userprofile",
        "xdg_config",
        "xdg_data",
        "xdg_cache",
    ):
        target = root / name
        if not target.exists():
            continue
        for child in list(target.iterdir()):
            try:
                if child.is_dir() and not child.is_symlink():
                    shutil.rmtree(child)
                else:
                    child.unlink()
                removed += 1
            except OSError:
                remaining.append(str(child))
    return removed, remaining


def main() -> int:
    agent: Any = None
    agent_key: tuple[str, str, str] | None = None
    previous_prompt: str | None = None
    hermes_home_str = ""
    repo_path = os.environ.get("JARVIS_HERMES_REPO_PATH", "")
    hermes_version = _detect_hermes_version(repo_path)

    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except json.JSONDecodeError as exc:
            _emit({"id": "", "ok": False, "error_code": "INVALID_RPC", "error": str(exc)})
            continue

        req_id = str(msg.get("id") or "")
        method = str(msg.get("method") or "")
        params = msg.get("params") or {}
        if not isinstance(params, dict):
            _emit({"id": req_id, "ok": False, "error_code": "INVALID_RPC", "error": "params must be object"})
            continue

        if method == "shutdown":
            _emit({"id": req_id, "ok": True})
            return 0

        if method == "purge":
            removed, remaining = _purge_isolated_dirs()
            _emit(
                {
                    "id": req_id,
                    "ok": len(remaining) == 0,
                    "removed_count": removed,
                    "remaining_files": remaining,
                }
            )
            continue

        if method == "probe":
            t0 = time.perf_counter()
            base_url = str(params.get("base_url") or "http://127.0.0.1:4000/v1")
            api_key = str(params.get("api_key") or "jarvis-probe-placeholder")
            model = str(params.get("model") or "probe-model")
            budget = float(params.get("run_budget_seconds") or 25.0)
            try:
                agent, hermes_home_str, attached = _build_agent(
                    base_url=base_url,
                    api_key=api_key,
                    model=model,
                    run_budget_seconds=budget,
                )
                agent_key = (base_url, model, api_key)
                previous_prompt = None
                cold_init_ms = (time.perf_counter() - t0) * 1000.0
                if attached:
                    _emit(
                        {
                            "id": req_id,
                            "ok": False,
                            "error_code": "HERMES_ISOLATION_FAILED",
                            "error": f"Unexpected attached tools: {attached}",
                            "attached_tools": attached,
                            "hermes_home": hermes_home_str,
                            "hermes_version": hermes_version,
                            "cold_init_ms": round(cold_init_ms, 2),
                        }
                    )
                    continue
                _emit(
                    {
                        "id": req_id,
                        "ok": True,
                        "hermes_version": hermes_version,
                        "hermes_home": hermes_home_str,
                        "attached_tools": [],
                        "cold_init_ms": round(cold_init_ms, 2),
                    }
                )
            except Exception as exc:
                err_text = _redact(str(exc), api_key)
                code = (
                    "HERMES_ISOLATION_FAILED"
                    if "HERMES_ISOLATION_FAILED" in err_text
                    else "HERMES_UNAVAILABLE"
                )
                _emit(
                    {
                        "id": req_id,
                        "ok": False,
                        "error_code": code,
                        "error": err_text,
                    }
                )
            continue

        if method == "run":
            t0 = time.perf_counter()
            base_url = str(params.get("base_url") or "")
            api_key = str(params.get("api_key") or "jarvis-local-key")
            model = str(params.get("model") or "")
            budget = float(params.get("run_budget_seconds") or 30.0)
            system_prompt = str(params.get("system_prompt") or "")
            user_message = str(params.get("user_message") or "")
            want_stream = bool(params.get("stream"))
            try:
                desired_key = (base_url, model, api_key)
                reused = False
                # Hermes v0.23.6 retains the assembled system message across session resets.
                # Keep the process warm, but rebuild the agent when skill or role text changes.
                prompt_changed = previous_prompt is not None and previous_prompt != system_prompt
                if agent is None or agent_key != desired_key or prompt_changed:
                    agent, hermes_home_str, attached = _build_agent(
                        base_url=base_url,
                        api_key=api_key,
                        model=model,
                        run_budget_seconds=budget,
                    )
                    agent_key = desired_key
                else:
                    reused = True
                    agent.reset_session_state()
                    agent.run_budget_seconds = float(budget)
                    attached = _attached_tool_names(agent)

                if attached:
                    _emit(
                        {
                            "id": req_id,
                            "ok": False,
                            "error_code": "HERMES_ISOLATION_FAILED",
                            "error": f"Unexpected attached tools before run: {attached}",
                            "tools_attached": attached,
                        }
                    )
                    continue

                # Ensure zero session carryover and no duplicate system prompt.
                previous_prompt = system_prompt
                agent.ephemeral_system_prompt = None
                agent._persist_disabled = True
                streamed_any = False

                def _stream_cb(chunk: Any) -> None:
                    nonlocal streamed_any
                    if isinstance(chunk, str) and chunk:
                        streamed_any = True
                        _emit({"id": req_id, "event": "delta", "text": chunk})

                result = agent.run_conversation(
                    user_message=user_message,
                    system_message=system_prompt,
                    conversation_history=[],
                    task_id=req_id or None,
                    stream_callback=_stream_cb if want_stream else None,
                )
                duration_ms = (time.perf_counter() - t0) * 1000.0

                if result.get("failed") or result.get("interrupted"):
                    raw_err = _redact(str(result.get("error") or result.get("final_response") or "Run failed"), api_key)
                    lower_err = raw_err.lower()
                    if "401" in lower_err or "403" in lower_err or "unauthorized" in lower_err:
                        err_code = "AI_AUTHENTICATION_FAILED"
                    elif "404" in lower_err or "model not found" in lower_err:
                        err_code = "AI_MODEL_UNAVAILABLE"
                    elif result.get("interrupted"):
                        err_code = "REQUEST_CANCELLED"
                    else:
                        err_code = "HERMES_RUN_FAILED"
                    _emit(
                        {
                            "id": req_id,
                            "ok": False,
                            "error_code": err_code,
                            "error": raw_err,
                            "duration_ms": round(duration_ms, 2),
                            "reused": reused,
                        }
                    )
                    continue

                in_tok = int(result.get("input_tokens") or result.get("prompt_tokens") or 0)
                out_tok = int(result.get("output_tokens") or result.get("completion_tokens") or 0)
                tot_tok = int(result.get("total_tokens") or (in_tok + out_tok))
                _emit(
                    {
                        "id": req_id,
                        "ok": True,
                        "text": str(result.get("final_response") or ""),
                        "model": str(result.get("model") or model),
                        "usage": {
                            "input_tokens": in_tok,
                            "output_tokens": out_tok,
                            "total_tokens": tot_tok,
                        },
                        "tools_attached": _attached_tool_names(agent),
                        "streamed": streamed_any,
                        "reused": reused,
                        "duration_ms": round(duration_ms, 2),
                    }
                )
            except Exception as exc:
                duration_ms = (time.perf_counter() - t0) * 1000.0
                err_text = _redact(str(exc), api_key)
                code = (
                    "HERMES_ISOLATION_FAILED"
                    if "HERMES_ISOLATION_FAILED" in err_text
                    else "HERMES_RUN_FAILED"
                )
                _emit(
                    {
                        "id": req_id,
                        "ok": False,
                        "error_code": code,
                        "error": err_text,
                        "duration_ms": round(duration_ms, 2),
                    }
                )
            continue

        _emit(
            {
                "id": req_id,
                "ok": False,
                "error_code": "INVALID_RPC",
                "error": f"Unknown method: {method!r}",
            }
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
