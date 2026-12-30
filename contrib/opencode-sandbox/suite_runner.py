#!/usr/bin/env python3
"""Tiered evaluation runner for opencode-sandbox.

Tier 0 (no model): boot checks — plugin load + 26 tools + 2 hooks + the 5 swarm agents,
plugin-only agent registration, and `opencode-teamwork doctor`.
Tier 1 (mock backend): deterministic scenario matrix covering the shipped
tools, workspaces, denials, workflows and CLI against the offline route-aware
mock gateway.
Tier 2 (magpie backend): live model eval scenarios plus the containerized
`tests/e2e/runtime.test.ts` bridge.

Every scenario emits a self-contained trace bundle under
`<audit-traces>/<team-id>/<run-id>/scenarios/<scenario-id>/`; the run root gets
`report.json`, `report.md` and `MANIFEST.sha256`.
"""

from __future__ import annotations

import argparse
import http.client
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import bundle
import mock_openai_gateway
import scorecard
from sandbox_paths import resolve_within

DEFAULT_SCENARIOS_DIR = "/opt/opencode-sandbox/scenarios"
DEFAULT_MODEL_LOG_DIR = "/sandbox/home/model"
DEFAULT_AUDIT_TRACES = "/audit/.audit-traces"
DEFAULT_WORKSPACE = "/workspace"
DEFAULT_TEMPLATE_DIR = "/sandbox/template/workspace"
DEFAULT_REPO = "/repo"
DEFAULT_PORT = 8787
SCENARIO_LABEL = "scenario id"
OPENCODE_DIR = ".opencode"
PLUGIN_FILENAME = "teamwork.js"
OPENCODE_CONFIG = "opencode.json"
TIER0_DEFINITIONS = (
    ("t0-plugin-load", "plugin-load"),
    ("t0-plugin-only-agents", "agent-registration"),
    ("t0-cli-doctor", "cli-doctor"),
)
REQUIRED_AGENTS = {
    "coordinator": "primary",
    "worker": "subagent",
    "narrator": "subagent",
    "monitor": "subagent",
    "verifier": "subagent",
}
AGENT_BODY_MARKERS = {
    "coordinator": "You are the swarm **coordinator**",
    "worker": "You are a swarm **worker**",
    "narrator": "You are the swarm **narrator**",
    "monitor": "You are the swarm **monitor**",
    "verifier": "You are a swarm **verifier**",
}
PLUGIN_LOAD_LOG_LINES = (
    "loading plugin",
    PLUGIN_FILENAME,
    "[teamwork] registered 26 tools",
    "[teamwork] registered hook: permission hook (evaluate)",
    "[teamwork] registered hook: tool hook (execute.before)",
)
PLUGIN_DEGRADED_LINES = (
    "failed to load plugin",
    "[teamwork] WARN: tool registration degraded",
    "[teamwork] WARN: agent registration degraded",
)
SCENARIO_ASSERTION_KEYS = (
    "exit_code",
    "required_tools",
    "ordered_tools",
    "forbidden_tools",
    "expect_files",
    "expect_xdg_files",
    "expect_board_contains",
    "expect_stderr_absent",
)


def utc_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def parse_tiers(raw: str) -> list[int]:
    values: list[int] = []
    for token in raw.split(","):
        token = token.strip()
        if token not in {"0", "1", "2"}:
            raise ValueError(f"invalid tier {token!r} (expected comma list of 0,1,2)")
        tier = int(token)
        if tier not in values:
            values.append(tier)
    if not values:
        raise ValueError("--tier must select at least one tier")
    return values


def decode_output(value: Any) -> str:
    if isinstance(value, str):
        return value
    if isinstance(value, (bytes, bytearray)):
        return bytes(value).decode("utf-8", "replace")
    return ""


def terminate_process_group(process: subprocess.Popen[str]) -> None:
    try:
        os.killpg(process.pid, signal.SIGTERM)
    except (ProcessLookupError, PermissionError):
        pass
    try:
        process.wait(timeout=2)
    except subprocess.TimeoutExpired:
        pass
    try:
        os.killpg(process.pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass
    try:
        process.wait(timeout=2)
    except subprocess.TimeoutExpired:
        pass


def command_result(
    argv: list[str],
    *,
    exit_code: int | None,
    stdout: str,
    stderr: str,
    duration_ms: int,
    started_utc: str,
    timed_out: bool = False,
    launch_error: str | None = None,
) -> dict[str, Any]:
    return {
        "argv": argv,
        "exit_code": exit_code,
        "stdout": stdout,
        "stderr": stderr,
        "duration_ms": duration_ms,
        "timed_out": timed_out,
        "launch_error": launch_error,
        "started_utc": started_utc,
    }


def run_command(
    argv: list[str],
    *,
    cwd: str | Path,
    env: dict[str, str],
    timeout: float,
) -> dict[str, Any]:
    started = time.monotonic()
    started_utc = utc_now()
    if not argv or not all(isinstance(arg, str) and "\x00" not in arg for arg in argv):
        return command_result(
            argv,
            exit_code=127,
            stdout="",
            stderr="[suite_runner] invalid argv\n",
            duration_ms=0,
            started_utc=started_utc,
            launch_error="invalid argv",
        )
    try:
        process = subprocess.Popen(
            argv,
            cwd=str(cwd),
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            start_new_session=True,
        )
    except OSError as error:
        return command_result(
            argv,
            exit_code=127,
            stdout="",
            stderr=f"[suite_runner] failed to launch {argv!r}: {error}\n",
            duration_ms=int((time.monotonic() - started) * 1000),
            started_utc=started_utc,
            launch_error=str(error),
        )
    try:
        stdout, stderr = process.communicate(timeout=timeout)
        return command_result(
            argv,
            exit_code=process.returncode,
            stdout=stdout or "",
            stderr=stderr or "",
            duration_ms=int((time.monotonic() - started) * 1000),
            started_utc=started_utc,
        )
    except subprocess.TimeoutExpired as error:
        terminate_process_group(process)
        stdout_part = decode_output(error.stdout)
        stderr_part = decode_output(error.stderr)
        try:
            stdout_full, stderr_full = process.communicate(timeout=1)
            stdout_part = decode_output(stdout_full)
            stderr_part = decode_output(stderr_full)
        except (subprocess.TimeoutExpired, ValueError, OSError):
            pass
        return command_result(
            argv,
            exit_code=None,
            stdout=stdout_part,
            stderr=f"{stderr_part}\n[suite_runner] timed out after {timeout}s\n",
            duration_ms=int((time.monotonic() - started) * 1000),
            started_utc=started_utc,
            timed_out=True,
        )


def parse_event_lines(stdout: str) -> tuple[list[dict[str, Any]], int]:
    events: list[dict[str, Any]] = []
    errors = 0
    for line in stdout.splitlines():
        if not line.strip():
            continue
        try:
            parsed = json.loads(line)
        except json.JSONDecodeError:
            errors += 1
            continue
        if isinstance(parsed, dict):
            events.append(parsed)
    return events, errors


def positive_int(value: Any) -> int:
    if isinstance(value, int) and not isinstance(value, bool) and value > 0:
        return value
    return 0


def as_dict(value: Any) -> dict[str, Any]:
    return value if isinstance(value, dict) else {}


def text_of_json(value: Any) -> str:
    return value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)


def tool_event_from_part(part: dict[str, Any]) -> dict[str, Any]:
    state = as_dict(part.get("state"))
    error = state.get("error")
    error_text = "" if error is None else text_of_json(error)
    return {
        "tool": str(part.get("tool") or ""),
        "status": state.get("status"),
        "input": state.get("input"),
        "output": text_of_json(state.get("output")),
        "error": error_text,
    }


def summarize_events(events: list[dict[str, Any]]) -> dict[str, Any]:
    tool_events: list[dict[str, Any]] = []
    tools_called: list[str] = []
    tool_outputs: list[str] = []
    texts: list[str] = []
    session_ids: set[str] = set()
    turns = 0
    prompt_tokens = 0
    completion_tokens = 0
    for event in events:
        session_id = event.get("sessionID")
        if isinstance(session_id, str) and session_id:
            session_ids.add(session_id)
        part = as_dict(event.get("part"))
        kind = event.get("type")
        if kind == "step_start":
            turns += 1
        elif kind == "step_finish":
            tokens = as_dict(part.get("tokens"))
            prompt_tokens += positive_int(tokens.get("input"))
            completion_tokens += positive_int(tokens.get("output"))
        elif kind == "tool_use":
            item = tool_event_from_part(part)
            tool_events.append(item)
            tool_outputs.extend([item["output"], item["error"]])
            if item["tool"] and item["tool"] not in tools_called:
                tools_called.append(item["tool"])
        elif kind == "text" and isinstance(part.get("text"), str):
            texts.append(part["text"])
    return {
        "events": events,
        "tool_events": tool_events,
        "tools_called": tools_called,
        "tool_outputs": "\n".join(item for item in tool_outputs if item),
        "texts": texts,
        "turns": turns,
        "prompt_tokens": prompt_tokens,
        "completion_tokens": completion_tokens,
        "session_ids": sorted(session_ids),
    }


def parse_opencode_jsonl(stdout: str) -> dict[str, Any]:
    events, parse_errors = parse_event_lines(stdout)
    summary = summarize_events(events)
    summary["parse_errors"] = parse_errors
    return summary


def path_matches_xdg(file_path: Path, xdg_root: Path, pattern: str) -> bool:
    try:
        rel = file_path.relative_to(xdg_root).as_posix()
    except ValueError:
        rel = file_path.as_posix()
    normalized = pattern.strip("/")
    return (
        rel == normalized
        or rel.endswith("/" + normalized)
        or file_path.name == normalized
    )


def find_xdg_files(xdg_root: Path, pattern: str) -> list[Path]:
    matches: list[Path] = []
    if not xdg_root.is_dir():
        return matches
    for dirpath, dirnames, filenames in os.walk(xdg_root, followlinks=False):
        dirnames.sort()
        for name in sorted(filenames):
            candidate = Path(dirpath) / name
            try:
                if candidate.is_symlink() or not candidate.is_file():
                    continue
            except OSError:
                continue
            if path_matches_xdg(candidate, xdg_root, pattern):
                matches.append(candidate)
    return matches


def list_assertion(
    assertions: dict[str, Any], key: str, failures: list[str]
) -> list[Any]:
    value = assertions.get(key, [])
    if value is None:
        return []
    if not isinstance(value, list):
        failures.append(f"assertions.{key} must be a list")
        return []
    return value


def string_assertion_list(
    assertions: dict[str, Any], key: str, failures: list[str]
) -> list[str]:
    values = list_assertion(assertions, key, failures)
    result: list[str] = []
    for value in values:
        if not isinstance(value, str) or not value:
            failures.append(f"assertions.{key} entries must be non-empty strings")
            continue
        result.append(value)
    return result


def check_exit(
    assertions: dict[str, Any], run_result: dict[str, Any], failures: list[str]
) -> bool:
    hard = False
    expected = assertions.get("exit_code", 0)
    if not isinstance(expected, int) or isinstance(expected, bool):
        raise ValueError("assertions.exit_code must be an integer")
    if run_result.get("timed_out"):
        failures.append("scenario timed out")
        hard = True
    if run_result.get("launch_error"):
        failures.append(f"launch error: {run_result['launch_error']}")
        hard = True
    actual = run_result.get("exit_code")
    if actual != expected:
        failures.append(f"exit_code {actual!r} != expected {expected}")
        hard = True
    return hard


def tool_sequence(parsed: dict[str, Any]) -> list[str]:
    return [str(event.get("tool") or "") for event in parsed.get("tool_events", [])]


def check_required_and_forbidden(
    assertions: dict[str, Any], parsed: dict[str, Any], failures: list[str]
) -> bool:
    hard = False
    tools_set = set(parsed.get("tools_called", []))
    for tool in string_assertion_list(assertions, "required_tools", failures):
        if tool not in tools_set:
            failures.append(f"required tool not called: {tool}")
    for tool in string_assertion_list(assertions, "forbidden_tools", failures):
        if tool in tools_set:
            failures.append(f"forbidden tool called: {tool}")
            hard = True
    return hard


def check_ordered_tools(
    assertions: dict[str, Any], parsed: dict[str, Any], failures: list[str]
) -> None:
    ordered = string_assertion_list(assertions, "ordered_tools", failures)
    sequence = tool_sequence(parsed)
    indices: list[tuple[str, int]] = []
    cursor = 0
    for tool in ordered:
        try:
            position = sequence.index(tool, cursor)
        except ValueError:
            failures.append(f"ordered tool missing: {tool}")
            continue
        indices.append((tool, position))
        cursor = position + 1
    for previous, current in zip(indices, indices[1:]):
        if current[1] <= previous[1]:
            failures.append(
                f"tool order violation: {previous[0]} (index {previous[1]}) must precede {current[0]} (index {current[1]})"
            )


def check_expected_files(
    assertions: dict[str, Any], workspace: Path, failures: list[str]
) -> None:
    for relative in string_assertion_list(assertions, "expect_files", failures):
        try:
            target = Path(
                resolve_within(
                    str(workspace / relative), str(workspace), "expected file"
                )
            )
        except ValueError as error:
            failures.append(f"expected file escaped workspace: {relative} ({error})")
            continue
        if not target.exists():
            failures.append(f"expected file missing: {relative}")


def check_xdg_files(
    assertions: dict[str, Any], xdg_root: Path, failures: list[str]
) -> None:
    for pattern in string_assertion_list(assertions, "expect_xdg_files", failures):
        if not find_xdg_files(xdg_root, pattern):
            failures.append(f"expected XDG file missing: {pattern}")
    for pattern in string_assertion_list(
        assertions, "expect_xdg_absent_files", failures
    ):
        if find_xdg_files(xdg_root, pattern):
            failures.append(f"unexpected XDG file present: {pattern}")


def check_board(
    assertions: dict[str, Any], xdg_root: Path, failures: list[str]
) -> None:
    expected = string_assertion_list(assertions, "expect_board_contains", failures)
    if not expected:
        return
    boards = find_xdg_files(xdg_root, "board.jsonl")
    if not boards:
        failures.append("expected board.jsonl missing")
        return
    combined = "\n".join(
        path.read_text(encoding="utf-8", errors="replace") for path in boards
    )
    for needle in expected:
        if needle not in combined:
            failures.append(f"board does not contain {needle!r}")


def check_text_assertions(
    assertions: dict[str, Any],
    run_result: dict[str, Any],
    parsed: dict[str, Any],
    failures: list[str],
) -> bool:
    hard = False
    stderr = run_result.get("stderr", "")
    stdout = run_result.get("stdout", "")
    for banned in string_assertion_list(assertions, "expect_stderr_absent", failures):
        if banned in stderr:
            failures.append(f"stderr contains forbidden text: {banned}")
            hard = True
    for required in string_assertion_list(
        assertions, "expect_stdout_contains", failures
    ):
        if required not in stdout:
            failures.append(f"stdout does not contain {required!r}")
    for required in string_assertion_list(
        assertions, "expect_last_command_stdout_contains", failures
    ):
        last_stdout = str(run_result.get("last_command_stdout", stdout))
        if required not in last_stdout:
            failures.append(f"last command stdout does not contain {required!r}")
    tool_outputs = str(parsed.get("tool_outputs", ""))
    for required in string_assertion_list(
        assertions, "expect_tool_output_contains", failures
    ):
        if required not in tool_outputs:
            failures.append(f"tool output does not contain {required!r}")
    return hard


def tool_succeeded(event: dict[str, Any]) -> bool:
    if event.get("status") != "completed":
        return False
    if event.get("error"):
        return False
    return not str(event.get("output") or "").lstrip().startswith("ERROR:")


def check_successful_tools(
    assertions: dict[str, Any], parsed: dict[str, Any], failures: list[str]
) -> None:
    for tool in string_assertion_list(assertions, "expect_successful_tools", failures):
        events = [
            event
            for event in parsed.get("tool_events", [])
            if event.get("tool") == tool
        ]
        if not any(tool_succeeded(event) for event in events):
            failures.append(f"tool did not succeed: {tool}")


def check_tool_outputs(
    assertions: dict[str, Any], parsed: dict[str, Any], failures: list[str]
) -> None:
    expected_map = assertions.get("expect_tool_outputs", {})
    if not isinstance(expected_map, dict):
        failures.append("assertions.expect_tool_outputs must be an object")
        return
    for tool, needles in expected_map.items():
        if not isinstance(tool, str) or not isinstance(needles, list):
            failures.append(
                "assertions.expect_tool_outputs must map tool names to string lists"
            )
            continue
        events = [
            event
            for event in parsed.get("tool_events", [])
            if event.get("tool") == tool
        ]
        if not events:
            failures.append(f"tool output assertion had no call for {tool}")
            continue
        latest = events[-1]
        combined = f"{latest.get('output', '')}\n{latest.get('error', '')}"
        for needle in needles:
            if not isinstance(needle, str) or needle not in combined:
                failures.append(f"tool {tool} output does not contain {needle!r}")


def lookup_dotted(value: Any, path: str) -> Any:
    current = value
    for part in path.split("."):
        if isinstance(current, dict) and part in current:
            current = current[part]
        elif isinstance(current, list) and part.isdigit() and int(part) < len(current):
            current = current[int(part)]
        else:
            raise KeyError(path)
    return current


def latest_tool_json(parsed: dict[str, Any], tool: str) -> Any:
    events = [
        event for event in parsed.get("tool_events", []) if event.get("tool") == tool
    ]
    for event in reversed(events):
        try:
            return json.loads(str(event.get("output") or ""))
        except json.JSONDecodeError:
            continue
    return None


def check_tool_paths_absent(
    assertions: dict[str, Any], parsed: dict[str, Any], failures: list[str]
) -> None:
    expected_map = assertions.get("expect_tool_paths_absent", {})
    if not isinstance(expected_map, dict):
        failures.append("assertions.expect_tool_paths_absent must be an object")
        return
    for tool, path in expected_map.items():
        if not isinstance(path, str) or not path:
            failures.append(
                "assertions.expect_tool_paths_absent values must be dotted paths"
            )
            continue
        payload = latest_tool_json(parsed, str(tool))
        try:
            resolved_path = lookup_dotted(payload, path)
        except KeyError:
            failures.append(f"path {path!r} not found in {tool} output")
            continue
        if not isinstance(resolved_path, str) or not resolved_path:
            failures.append(f"path {path!r} in {tool} output is not a string")
            continue
        if os.path.lexists(resolved_path):
            failures.append(f"expected path removed by {tool}: {resolved_path}")


def evaluate_assertions(
    *,
    scenario: dict[str, Any],
    run_result: dict[str, Any],
    parsed: dict[str, Any],
    workspace: Path,
    xdg_root: Path,
) -> tuple[list[str], bool]:
    assertions = scenario.get("assertions", {})
    if not isinstance(assertions, dict):
        raise ValueError("scenario.assertions must be an object")
    failures: list[str] = []
    hard = check_exit(assertions, run_result, failures)
    hard = check_required_and_forbidden(assertions, parsed, failures) or hard
    check_ordered_tools(assertions, parsed, failures)
    check_expected_files(assertions, workspace, failures)
    check_xdg_files(assertions, xdg_root, failures)
    check_board(assertions, xdg_root, failures)
    hard = check_text_assertions(assertions, run_result, parsed, failures) or hard
    check_successful_tools(assertions, parsed, failures)
    check_tool_outputs(assertions, parsed, failures)
    check_tool_paths_absent(assertions, parsed, failures)
    return failures, hard


def clear_directory(directory: Path) -> None:
    if directory == directory.parent:
        raise ValueError(f"refusing to clear filesystem root: {directory}")
    resolved = Path(resolve_within(str(directory), str(directory.parent), "clear directory"))
    resolved.mkdir(parents=True, exist_ok=True)
    for entry in resolved.iterdir():
        if entry.is_symlink() or entry.is_file():
            entry.unlink()
        elif entry.is_dir():
            shutil.rmtree(entry)


def reset_workspace(workspace: Path, template_dir: Path) -> None:
    if not template_dir.is_dir():
        raise RuntimeError(f"workspace template missing: {template_dir}")
    clear_directory(workspace)
    for entry in template_dir.iterdir():
        target = workspace / entry.name
        if entry.is_symlink():
            os.symlink(os.readlink(entry), target)
        elif entry.is_dir():
            shutil.copytree(entry, target, symlinks=True)
        else:
            shutil.copy2(entry, target)


def make_scenario_env(scenario_id: str, home_dir: Path) -> tuple[dict[str, str], Path]:
    safe = bundle.validate_component(scenario_id, SCENARIO_LABEL)
    scenario_root = home_dir / "scenarios" / safe
    if scenario_root.exists():
        shutil.rmtree(scenario_root)
    paths = {
        "config": scenario_root / "config",
        "data": scenario_root / "data",
        "state": scenario_root / "state",
        "cache": scenario_root / "cache",
        "tmp": scenario_root / "tmp",
    }
    for path in paths.values():
        path.mkdir(parents=True, exist_ok=True)
    env = os.environ.copy()
    env["HOME"] = str(home_dir)
    env["XDG_CONFIG_HOME"] = str(paths["config"])
    env["XDG_DATA_HOME"] = str(paths["data"])
    env["XDG_STATE_HOME"] = str(paths["state"])
    env["XDG_CACHE_HOME"] = str(paths["cache"])
    env["TMPDIR"] = str(paths["tmp"])
    env.pop("OPENCODE_SANDBOX_MAGPIE_KEY", None)
    return env, scenario_root


def model_log_path(options: argparse.Namespace) -> Path:
    filename = (
        "mock-requests.jsonl" if options.backend == "mock" else "proxy-requests.jsonl"
    )
    root = Path(os.path.realpath(options.model_log_dir))
    return Path(resolve_within(str(root / filename), str(root), "model log"))


def read_log_entries(path: Path) -> list[dict[str, Any]]:
    entries: list[dict[str, Any]] = []
    try:
        with open(path, encoding="utf-8") as handle:
            for line in handle:
                try:
                    parsed = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if isinstance(parsed, dict):
                    entries.append(parsed)
    except OSError:
        return []
    return entries


def max_log_seq(path: Path) -> int:
    maximum = 0
    for entry in read_log_entries(path):
        seq = entry.get("seq")
        if isinstance(seq, int) and not isinstance(seq, bool) and seq > maximum:
            maximum = seq
    return maximum


def health_log_seq(options: argparse.Namespace) -> int:
    connection: http.client.HTTPConnection | None = None
    payload: Any = None
    try:
        connection = http.client.HTTPConnection("127.0.0.1", int(options.port), timeout=5)
        connection.request("GET", "/healthz")
        raw = connection.getresponse().read()
        payload = json.loads(raw.decode("utf-8"))
    except (OSError, ValueError):
        payload = None
    finally:
        if connection is not None:
            connection.close()
    if isinstance(payload, dict):
        for key in ("log_seq", "proxy_requests"):
            value = payload.get(key)
            if isinstance(value, int) and not isinstance(value, bool):
                return value
    return max_log_seq(model_log_path(options))


def log_slice_since(path: Path, start_seq: int) -> bytes:
    selected: list[str] = []
    for entry in read_log_entries(path):
        seq = entry.get("seq")
        if isinstance(seq, int) and not isinstance(seq, bool) and seq > start_seq:
            selected.append(json.dumps(entry, ensure_ascii=False) + "\n")
    return "".join(selected).encode("utf-8")


def load_mock_scenario(port: int, scenario: dict[str, Any]) -> None:
    connection = http.client.HTTPConnection("127.0.0.1", int(port), timeout=10)
    try:
        body = json.dumps(scenario, ensure_ascii=False).encode("utf-8")
        connection.request(
            "POST",
            "/__sandbox/scenario",
            body=body,
            headers={"Content-Type": "application/json"},
        )
        response = connection.getresponse()
        payload = response.read().decode("utf-8", "replace")
        if response.status != 200:
            raise RuntimeError(
                f"mock scenario load failed ({response.status}): {payload}"
            )
    finally:
        connection.close()


def command_env_summary(env: dict[str, str]) -> dict[str, str]:
    keys = (
        "HOME",
        "XDG_CONFIG_HOME",
        "XDG_DATA_HOME",
        "XDG_STATE_HOME",
        "XDG_CACHE_HOME",
        "PATH",
    )
    return {key: env[key] for key in keys if key in env}


def xdg_tree_line(path: Path, xdg_root: Path) -> str | None:
    try:
        if path.is_symlink() or not path.is_file():
            return None
        rel = path.relative_to(xdg_root).as_posix()
        return f"{rel}\t{path.stat().st_size}\n"
    except OSError:
        return None


def write_xdg_artifacts(bundle_dir: Path, xdg_root: Path) -> None:
    tree_lines: list[str] = []
    for dirpath, dirnames, filenames in os.walk(xdg_root, followlinks=False):
        dirnames.sort()
        for name in sorted(filenames):
            line = xdg_tree_line(Path(dirpath) / name, xdg_root)
            if line is not None:
                tree_lines.append(line)
    bundle.write_text(bundle_dir / "xdg-tree.txt", "".join(tree_lines))
    teamwork_root = xdg_root / "data" / "opencode" / "teamwork"
    if teamwork_root.is_dir():
        bundle.copy_tree_regular_files(teamwork_root, bundle_dir / "xdg-teamwork")


def write_command_artifacts(
    bundle_dir: Path, run_result: dict[str, Any] | None
) -> None:
    if run_result is None:
        bundle.write_json(
            bundle_dir / "command.json",
            {"argv": [], "exit_code": None, "env": {}},
        )
        bundle.write_text(bundle_dir / "stdout.log", "")
        bundle.write_text(bundle_dir / "stderr.log", "")
        return
    command = {
        "argv": run_result.get("argv"),
        "commands": run_result.get("commands"),
        "cwd": run_result.get("cwd"),
        "backend": run_result.get("backend"),
        "model": run_result.get("model"),
        "upstream_model": run_result.get("upstream_model"),
        "exit_code": run_result.get("exit_code"),
        "timed_out": run_result.get("timed_out"),
        "duration_ms": run_result.get("duration_ms"),
        "started_utc": run_result.get("started_utc"),
        "env": run_result.get("env"),
    }
    bundle.write_json(bundle_dir / "command.json", command)
    bundle.write_text(bundle_dir / "stdout.log", run_result.get("stdout", ""))
    bundle.write_text(bundle_dir / "stderr.log", run_result.get("stderr", ""))


def write_bundle_files(
    *,
    bundle_dir: Path,
    scenario: dict[str, Any],
    record: dict[str, Any],
    run_result: dict[str, Any] | None,
    model_log_slice: bytes,
    encode_jsonl: bool,
    xdg_root: Path | None,
    extra_files: dict[str, str] | None = None,
) -> None:
    bundle.write_json(bundle_dir / "scenario.json", scenario)
    bundle.write_json(bundle_dir / "result.json", record)
    write_command_artifacts(bundle_dir, run_result)
    if run_result is not None and encode_jsonl:
        bundle.write_text(bundle_dir / "stream.jsonl", run_result.get("stdout", ""))
    bundle.write_bytes(bundle_dir / "model-requests.jsonl", model_log_slice)
    if xdg_root is not None:
        write_xdg_artifacts(bundle_dir, xdg_root)
    for name, content in (extra_files or {}).items():
        bundle.write_text(bundle_dir / name, content)
    bundle.seal_directory(bundle_dir)


def skipped_record(
    *,
    run_dir: Path,
    scenario: dict[str, Any],
    reason: str,
) -> dict[str, Any]:
    scenario_id = bundle.validate_component(str(scenario["id"]), SCENARIO_LABEL)
    bundle_dir = bundle.scenario_bundle_dir(run_dir, scenario_id)
    record = {
        "id": scenario_id,
        "tier": int(scenario.get("tier", 0)),
        "capability": str(scenario.get("capability", "uncategorized")),
        "status": "SKIPPED",
        "duration_ms": 0,
        "turns": 0,
        "prompt_tokens": 0,
        "completion_tokens": 0,
        "tools_called": [],
        "assertion_failures": [],
        "bundle_relpath": f"scenarios/{scenario_id}",
        "skip_reason": reason,
    }
    write_bundle_files(
        bundle_dir=bundle_dir,
        scenario=scenario,
        record=record,
        run_result=None,
        model_log_slice=b"",
        encode_jsonl=False,
        xdg_root=None,
    )
    return record


def finalize_status(*, tier: int, failures: list[str], hard_failure: bool) -> str:
    if not failures:
        return "PASS"
    if tier == 2 and not hard_failure:
        return "DEGRADED"
    return "FAIL"


def extract_run_id(stdout: str) -> str | None:
    match = re.search(r"runId:\s*([A-Za-z0-9._-]+)", stdout)
    if match:
        return match.group(1)
    if stdout.strip().startswith("{"):
        try:
            payload = json.loads(stdout)
        except json.JSONDecodeError:
            return None
        if isinstance(payload, dict) and isinstance(payload.get("runId"), str):
            return payload["runId"]
    return None


def expand_cli_command(command: list[str], run_id: str | None) -> list[str]:
    if run_id is None:
        return list(command)
    return [arg.replace("{runId}", run_id) for arg in command]


def skipped_cli_result(command: list[str]) -> dict[str, Any]:
    return {
        "argv": command,
        "exit_code": None,
        "timed_out": False,
        "duration_ms": 0,
        "skipped": True,
        "error": "runId unavailable",
    }


def executed_cli_result(result: dict[str, Any]) -> dict[str, Any]:
    return {
        "argv": result["argv"],
        "exit_code": result["exit_code"],
        "timed_out": result["timed_out"],
        "duration_ms": result["duration_ms"],
    }


def earlier_cli_failures(command_results: list[dict[str, Any]]) -> list[str]:
    executed_positions = [
        pos for pos, item in enumerate(command_results) if not item.get("skipped")
    ]
    last_position = executed_positions[-1] if executed_positions else None
    failures: list[str] = []
    for position, item in enumerate(command_results):
        if position != last_position and item.get("exit_code") not in {0, None}:
            failures.append(f"command[{position}] exited {item['exit_code']!r}")
    return failures


def run_cli_commands(
    commands: list[list[str]],
    *,
    workspace: Path,
    env: dict[str, str],
    timeout: float,
) -> dict[str, Any]:
    stdout_parts: list[str] = []
    stderr_parts: list[str] = []
    command_results: list[dict[str, Any]] = []
    failures: list[str] = []
    run_id: str | None = None
    total_duration = 0
    timed_out = False
    launch_error: str | None = None
    final_exit: int | None = 0
    started_utc = utc_now()
    for index, command in enumerate(commands):
        needs_run = any("{runId}" in arg for arg in command)
        if needs_run and run_id is None:
            command_results.append(skipped_cli_result(command))
            failures.append(f"command[{index}] skipped: runId unavailable")
            continue
        result = run_command(
            expand_cli_command(command, run_id), cwd=workspace, env=env, timeout=timeout
        )
        command_results.append(executed_cli_result(result))
        stdout_parts.append(result["stdout"])
        stderr_parts.append(result["stderr"])
        total_duration += result["duration_ms"]
        final_exit = result["exit_code"]
        timed_out = timed_out or result["timed_out"]
        launch_error = launch_error or result["launch_error"]
        if run_id is None:
            run_id = extract_run_id(result["stdout"])
    failures.extend(earlier_cli_failures(command_results))
    return {
        "argv": commands[0],
        "commands": commands,
        "cwd": str(workspace),
        "exit_code": final_exit,
        "stdout": "".join(stdout_parts),
        "last_command_stdout": stdout_parts[-1] if stdout_parts else "",
        "stderr": "".join(stderr_parts),
        "duration_ms": total_duration,
        "timed_out": timed_out,
        "launch_error": launch_error,
        "started_utc": started_utc,
        "env": command_env_summary(env),
        "command_results": command_results,
        "cli_failures": failures,
    }


def normalize_cli_commands(
    scenario: dict[str, Any], scenario_id: str
) -> list[list[str]]:
    raw = scenario.get("commands")
    if raw is None:
        raw = [scenario.get("command")]
    if not isinstance(raw, list) or not raw:
        raise ValueError(
            f"scenario {scenario_id}: command/commands must be a non-empty list"
        )
    commands: list[list[str]] = []
    for command in raw:
        valid = isinstance(command, list) and bool(command)
        valid = valid and all(isinstance(arg, str) for arg in command)
        if not valid:
            raise ValueError(
                f"scenario {scenario_id}: each command must be a non-empty argv string list"
            )
        commands.append(list(command))
    return commands


def run_cli_scenario(
    options: argparse.Namespace,
    scenario: dict[str, Any],
    run_dir: Path,
    workspace: Path,
    env: dict[str, str],
    xdg_root: Path,
) -> dict[str, Any]:
    scenario_id = str(scenario["id"])
    bundle_dir = bundle.scenario_bundle_dir(run_dir, scenario_id)
    commands = normalize_cli_commands(scenario, scenario_id)
    timeout = float(scenario.get("timeout_seconds", options.timeout))
    run_result = run_cli_commands(commands, workspace=workspace, env=env, timeout=timeout)
    run_result.update(
        {
            "backend": options.backend,
            "model": options.model,
            "upstream_model": options.upstream_model
            if options.backend == "magpie"
            else None,
        }
    )
    parsed = parse_opencode_jsonl("")
    failures, hard_failure = evaluate_assertions(
        scenario=scenario,
        run_result=run_result,
        parsed=parsed,
        workspace=workspace,
        xdg_root=xdg_root,
    )
    failures.extend(run_result.get("cli_failures", []))
    if run_result["cli_failures"]:
        hard_failure = True
    status = finalize_status(
        tier=int(scenario["tier"]), failures=failures, hard_failure=hard_failure
    )
    record = scenario_record(
        scenario,
        status=status,
        duration_ms=int(run_result["duration_ms"]),
        failures=failures,
        bundle_relpath=f"scenarios/{scenario_id}",
    )
    write_bundle_files(
        bundle_dir=bundle_dir,
        scenario=scenario,
        record=record,
        run_result=run_result,
        model_log_slice=b"",
        encode_jsonl=False,
        xdg_root=xdg_root,
        extra_files={
            "command-results.json": json.dumps(
                run_result.get("command_results", []), indent=2, sort_keys=True
            )
            + "\n"
        },
    )
    return record


def scenario_record(
    scenario: dict[str, Any],
    *,
    status: str,
    duration_ms: int,
    failures: list[str],
    bundle_relpath: str,
    parsed: dict[str, Any] | None = None,
) -> dict[str, Any]:
    parsed = parsed or {}
    scenario_id = str(scenario["id"])
    return {
        "id": scenario_id,
        "tier": int(scenario["tier"]),
        "capability": str(scenario.get("capability", "uncategorized")),
        "status": status,
        "duration_ms": duration_ms,
        "turns": int(parsed.get("turns", 0)),
        "prompt_tokens": int(parsed.get("prompt_tokens", 0)),
        "completion_tokens": int(parsed.get("completion_tokens", 0)),
        "tools_called": list(parsed.get("tools_called", [])),
        "assertion_failures": failures,
        "bundle_relpath": bundle_relpath,
    }


def skip_reason_for(scenario: dict[str, Any], backend: str) -> str | None:
    tier = int(scenario.get("tier", 0))
    if tier == 1 and backend != "mock":
        return "Tier 1 scenarios require --backend mock"
    if tier == 2 and backend != "magpie":
        return "Tier 2 scenarios require --backend magpie"
    return None


def mock_payload_for(scenario: dict[str, Any], model: str) -> dict[str, Any]:
    payload = {
        key: scenario[key]
        for key in ("id", "models", "responses", "routes", "fallback")
        if key in scenario
    }
    payload.setdefault("models", [model])
    mock_openai_gateway.validate_scenario(payload)
    return payload


def opencode_argv(scenario: dict[str, Any], scenario_id: str) -> list[str]:
    agent = str(scenario.get("agent") or "coordinator")
    prompt = scenario.get("prompt")
    if not isinstance(prompt, str) or not prompt.strip():
        raise ValueError(f"scenario {scenario_id}: prompt must be a non-empty string")
    return [
        "opencode",
        "run",
        "--standalone",
        "--auto",
        "--agent",
        agent,
        "--format",
        "json",
        "--title",
        scenario_id,
        "--",
        prompt,
    ]


def oc_scenario_skip(
    options: argparse.Namespace, scenario: dict[str, Any], run_dir: Path
) -> dict[str, Any] | None:
    reason = skip_reason_for(scenario, options.backend)
    if reason is None:
        return None
    return skipped_record(run_dir=run_dir, scenario=scenario, reason=reason)


def run_opencode_scenario(
    options: argparse.Namespace,
    scenario: dict[str, Any],
    run_dir: Path,
    workspace: Path,
    env: dict[str, str],
    xdg_root: Path,
) -> dict[str, Any]:
    scenario_id = str(scenario["id"])
    skipped = oc_scenario_skip(options, scenario, run_dir)
    if skipped is not None:
        return skipped
    bundle_dir = bundle.scenario_bundle_dir(run_dir, scenario_id)
    tier = int(scenario["tier"])
    if options.backend == "mock":
        load_mock_scenario(options.port, mock_payload_for(scenario, options.model))
    log_path = model_log_path(options)
    start_seq = health_log_seq(options)
    argv = opencode_argv(scenario, scenario_id)
    timeout = float(scenario.get("timeout_seconds", options.timeout))
    result = run_command(argv, cwd=workspace, env=env, timeout=timeout)
    result.update(
        {
            "cwd": str(workspace),
            "backend": options.backend,
            "model": options.model,
            "upstream_model": options.upstream_model
            if options.backend == "magpie"
            else None,
            "env": command_env_summary(env),
        }
    )
    parsed = parse_opencode_jsonl(result["stdout"])
    failures, hard_failure = evaluate_assertions(
        scenario=scenario,
        run_result=result,
        parsed=parsed,
        workspace=workspace,
        xdg_root=xdg_root,
    )
    if parsed["parse_errors"] > 0:
        failures.append(f"stdout contained {parsed['parse_errors']} non-JSON line(s)")
    status = finalize_status(tier=tier, failures=failures, hard_failure=hard_failure)
    record = scenario_record(
        scenario,
        status=status,
        duration_ms=int(result["duration_ms"]),
        failures=failures,
        bundle_relpath=f"scenarios/{scenario_id}",
        parsed=parsed,
    )
    write_bundle_files(
        bundle_dir=bundle_dir,
        scenario=scenario,
        record=record,
        run_result=result,
        model_log_slice=log_slice_since(log_path, start_seq),
        encode_jsonl=True,
        xdg_root=xdg_root,
        extra_files={
            "tool-events.json": json.dumps(
                parsed["tool_events"], indent=2, sort_keys=True
            )
            + "\n"
        },
    )
    return record


def copy_repo_inputs(repo: Path, mirror: Path, notes: list[str]) -> None:
    for name in ("package.json", "tsconfig.json", "tsconfig.build.json"):
        source = repo / name
        if source.is_file():
            shutil.copy2(source, mirror / name)
    for name in ("scripts", "src", "agents"):
        source = repo / name
        if source.is_dir():
            shutil.copytree(source, mirror / name, symlinks=True)
    test_source = repo / "tests" / "e2e" / "runtime.test.ts"
    if test_source.is_file():
        target = mirror / "tests" / "e2e" / "runtime.test.ts"
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(test_source, target)
    else:
        notes.append("tests/e2e/runtime.test.ts missing from repo")


def link_repo_node_modules(repo: Path, mirror: Path, notes: list[str]) -> None:
    node_modules = Path(
        resolve_within(str(repo / "node_modules"), str(repo), "repo node_modules")
    )
    if node_modules.is_dir():
        link_path = Path(
            resolve_within(str(mirror / "node_modules"), str(mirror), "mirror node_modules")
        )
        os.symlink(node_modules, link_path)
    else:
        notes.append(
            "repo node_modules missing; `bun run build` inside runtime.test.ts may fail"
        )


def write_runtime_mirror(
    repo: Path, mirror: Path, config_source: Path | None
) -> list[str]:
    notes: list[str] = []
    clear_directory(mirror)
    copy_repo_inputs(repo, mirror, notes)
    link_repo_node_modules(repo, mirror, notes)
    if config_source is not None and config_source.is_file():
        shutil.copy2(config_source, mirror / OPENCODE_CONFIG)
    return notes


def install_runtime_config(env: dict[str, str], config_source: Path) -> None:
    config_dir = Path(env["XDG_CONFIG_HOME"]) / "opencode"
    config_dir.mkdir(parents=True, exist_ok=True)
    if config_source.is_file():
        shutil.copy2(config_source, config_dir / OPENCODE_CONFIG)


def runtime_bridge_status(result: dict[str, Any]) -> tuple[str, list[str]]:
    if result["timed_out"]:
        return "FAIL", ["runtime.test.ts bridge timed out"]
    if result["launch_error"]:
        return "FAIL", [f"launch error: {result['launch_error']}"]
    if result["exit_code"] == 0:
        return "PASS", []
    return "FAIL", [f"bun test tests/e2e/runtime.test.ts exited {result['exit_code']}"]


def run_runtime_bridge_scenario(
    options: argparse.Namespace,
    scenario: dict[str, Any],
    run_dir: Path,
    env: dict[str, str],
    xdg_root: Path,
) -> dict[str, Any]:
    scenario_id = str(scenario["id"])
    skipped = oc_scenario_skip(options, scenario, run_dir)
    if skipped is not None:
        return skipped
    bundle_dir = bundle.scenario_bundle_dir(run_dir, scenario_id)
    timeout = float(scenario.get("timeout_seconds", 1200))
    workspace_config = Path(options.template_dir) / OPENCODE_CONFIG
    mirror = Path(env["HOME"]) / "runtimes" / scenario_id
    mirror_notes = write_runtime_mirror(Path(options.repo), mirror, workspace_config)
    install_runtime_config(env, workspace_config)
    log_path = model_log_path(options)
    start_seq = health_log_seq(options)
    argv = ["bun", "test", "tests/e2e/runtime.test.ts"]
    result = run_command(argv, cwd=mirror, env=env, timeout=timeout)
    result.update(
        {
            "cwd": str(mirror),
            "backend": options.backend,
            "model": options.model,
            "upstream_model": options.upstream_model,
            "env": command_env_summary(env),
            "mirror_notes": mirror_notes,
        }
    )
    status, failures = runtime_bridge_status(result)
    record = scenario_record(
        scenario,
        status=status,
        duration_ms=int(result["duration_ms"]),
        failures=failures,
        bundle_relpath=f"scenarios/{scenario_id}",
    )
    write_bundle_files(
        bundle_dir=bundle_dir,
        scenario=scenario,
        record=record,
        run_result=result,
        model_log_slice=log_slice_since(log_path, start_seq),
        encode_jsonl=False,
        xdg_root=xdg_root,
        extra_files={
            "runtime-bridge.log": (
                f"notes: {json.dumps(mirror_notes)}\n\nstdout:\n{result['stdout']}\n\nstderr:\n{result['stderr']}\n"
            ),
        },
    )
    return record


def load_agents_json(stdout: str) -> list[dict[str, Any]]:
    try:
        parsed = json.loads(stdout)
    except json.JSONDecodeError as error:
        raise ValueError(f"debug agents output is not JSON: {error}") from error
    if not isinstance(parsed, list):
        raise ValueError("debug agents output must be a JSON list")
    return [agent for agent in parsed if isinstance(agent, dict)]


def check_agent_catalog(agents: list[dict[str, Any]]) -> list[str]:
    failures: list[str] = []
    by_id = {str(agent.get("id")): agent for agent in agents}
    if "README" in by_id:
        failures.append("bogus README agent present in catalog")
    for agent_id, mode in REQUIRED_AGENTS.items():
        agent = by_id.get(agent_id)
        if agent is None:
            failures.append(f"agent missing from catalog: {agent_id}")
            continue
        if agent.get("mode") != mode:
            failures.append(f"agent {agent_id} mode {agent.get('mode')!r} != {mode!r}")
        body = agent.get("system")
        if not isinstance(body, str) or AGENT_BODY_MARKERS[agent_id] not in body:
            failures.append(f"agent {agent_id} system prompt marker missing")
    return failures


def check_plugin_log(stderr: str, *, required: tuple[str, ...]) -> list[str]:
    failures: list[str] = []
    for line in required:
        if line not in stderr:
            failures.append(f"plugin load log missing: {line}")
    for banned in PLUGIN_DEGRADED_LINES:
        if banned in stderr:
            failures.append(f"plugin load log contains forbidden text: {banned}")
    return failures


def check_installed_agents(workspace: Path) -> list[str]:
    agents_dir = workspace / OPENCODE_DIR / "agents"
    if not agents_dir.is_dir():
        return [f"{OPENCODE_DIR}/agents directory missing"]
    present = sorted(path.name for path in agents_dir.glob("*.md"))
    expected = sorted(f"{name}.md" for name in REQUIRED_AGENTS)
    if present != expected:
        return [f"installed agent files {present!r} != {expected!r}"]
    return []


def tier0_plugin_load(
    options: argparse.Namespace, workspace: Path, env: dict[str, str]
) -> tuple[dict[str, Any], list[str], dict[str, str]]:
    argv = [
        "opencode",
        "debug",
        "agents",
        "--standalone",
        "--log-level",
        "debug",
        "--print-logs",
    ]
    result = run_command(
        argv, cwd=workspace, env=env, timeout=min(float(options.timeout), 60.0)
    )
    failures: list[str] = []
    extra: dict[str, str] = {}
    if result["exit_code"] != 0:
        failures.append(f"debug agents exited {result['exit_code']!r}")
    try:
        agents = load_agents_json(result["stdout"])
        failures.extend(check_agent_catalog(agents))
        extra["agents.json"] = json.dumps(agents, indent=2, sort_keys=True) + "\n"
    except ValueError as error:
        failures.append(str(error))
    failures.extend(check_plugin_log(result["stderr"], required=PLUGIN_LOAD_LOG_LINES))
    failures.extend(check_installed_agents(workspace))
    return result, failures, extra


def tier0_plugin_only_agents(
    options: argparse.Namespace,
    scenario_root: Path,
    template_dir: Path,
    env: dict[str, str],
) -> tuple[dict[str, Any], list[str], dict[str, str]]:
    project = scenario_root / "project"
    clear_directory(project)
    (project / OPENCODE_DIR / "plugins").mkdir(parents=True, exist_ok=True)
    shutil.copy2(
        template_dir / OPENCODE_DIR / "plugins" / PLUGIN_FILENAME,
        project / OPENCODE_DIR / "plugins" / PLUGIN_FILENAME,
    )
    shutil.copy2(template_dir / OPENCODE_CONFIG, project / OPENCODE_CONFIG)
    failures: list[str] = []
    init = run_command(["git", "init", "-q"], cwd=project, env=env, timeout=30)
    if init["exit_code"] != 0:
        failures.append(f"git init failed in plugin-only project: {init['stderr']}")
    argv = [
        "opencode",
        "debug",
        "agents",
        "--standalone",
        "--log-level",
        "debug",
        "--print-logs",
    ]
    result = run_command(
        argv, cwd=project, env=env, timeout=min(float(options.timeout), 60.0)
    )
    extra: dict[str, str] = {}
    if result["exit_code"] != 0:
        failures.append(f"debug agents exited {result['exit_code']!r}")
    try:
        agents = load_agents_json(result["stdout"])
        failures.extend(check_agent_catalog(agents))
        extra["agents.json"] = json.dumps(agents, indent=2, sort_keys=True) + "\n"
    except ValueError as error:
        failures.append(str(error))
    failures.extend(
        check_plugin_log(
            result["stderr"],
            required=("loading plugin", "[teamwork] registered 26 tools"),
        )
    )
    if (project / OPENCODE_DIR / "agents").exists():
        failures.append("plugin-only project unexpectedly contains .opencode/agents")
    return result, failures, extra


def tier0_cli_doctor(
    options: argparse.Namespace, workspace: Path, env: dict[str, str]
) -> tuple[dict[str, Any], list[str], dict[str, str]]:
    result = run_command(
        ["opencode-teamwork", "doctor"],
        cwd=workspace,
        env=env,
        timeout=min(float(options.timeout), 60.0),
    )
    failures: list[str] = []
    if result["exit_code"] != 0:
        failures.append(f"opencode-teamwork doctor exited {result['exit_code']!r}")
    if "opencode-teamwork" not in result["stdout"] and "doctor" not in result["stdout"]:
        failures.append("opencode-teamwork doctor produced no recognizable output")
    return result, failures, {}


def tier0_result_record(
    *,
    scenario_id: str,
    capability: str,
    result: dict[str, Any],
    failures: list[str],
) -> dict[str, Any]:
    return {
        "id": scenario_id,
        "tier": 0,
        "capability": capability,
        "status": "PASS" if not failures else "FAIL",
        "duration_ms": int(result["duration_ms"]),
        "turns": 0,
        "prompt_tokens": 0,
        "completion_tokens": 0,
        "tools_called": [],
        "assertion_failures": failures,
        "bundle_relpath": f"scenarios/{scenario_id}",
    }


def run_tier0_builtin(
    *,
    options: argparse.Namespace,
    run_dir: Path,
    workspace: Path,
    home_dir: Path,
    scenario_id: str,
    capability: str,
) -> dict[str, Any]:
    scenario = {"id": scenario_id, "tier": 0, "capability": capability}
    env, scenario_root = make_scenario_env(scenario_id, home_dir)
    xdg_root = Path(env["XDG_DATA_HOME"]).parent
    reset_workspace(workspace, Path(options.template_dir))
    if scenario_id == "t0-plugin-load":
        result, failures, extra = tier0_plugin_load(options, workspace, env)
    elif scenario_id == "t0-plugin-only-agents":
        result, failures, extra = tier0_plugin_only_agents(
            options, scenario_root, Path(options.template_dir), env
        )
    elif scenario_id == "t0-cli-doctor":
        result, failures, extra = tier0_cli_doctor(options, workspace, env)
    else:
        raise ValueError(f"unknown Tier 0 builtin: {scenario_id}")
    result.update(
        {
            "cwd": str(workspace),
            "backend": options.backend,
            "model": options.model,
            "upstream_model": None,
            "env": command_env_summary(env),
        }
    )
    record = tier0_result_record(
        scenario_id=scenario_id, capability=capability, result=result, failures=failures
    )
    bundle_dir = bundle.scenario_bundle_dir(run_dir, scenario_id)
    write_bundle_files(
        bundle_dir=bundle_dir,
        scenario=scenario,
        record=record,
        run_result=result,
        model_log_slice=b"",
        encode_jsonl=False,
        xdg_root=xdg_root,
        extra_files=extra,
    )
    return record


def validate_mock_scenario_fields(scenario: dict[str, Any], source: str) -> None:
    payload = {
        key: scenario[key]
        for key in ("id", "models", "responses", "routes", "fallback")
        if key in scenario
    }
    mock_openai_gateway.validate_scenario(payload, source)


def validate_prompt_fields(scenario: dict[str, Any], source: str) -> None:
    if "command" in scenario or "commands" in scenario:
        return
    prompt = scenario.get("prompt")
    if not isinstance(prompt, str) or not prompt.strip():
        raise ValueError(f"{source}: prompt must be a non-empty string")
    agent = scenario.get("agent", "coordinator")
    if not isinstance(agent, str) or not agent.strip():
        raise ValueError(f"{source}: agent must be a non-empty string")


def validate_scenario_header(scenario: Any, source: str) -> int:
    if not isinstance(scenario, dict):
        raise ValueError(f"{source}: scenario must be an object")
    bundle.validate_component(str(scenario.get("id")), SCENARIO_LABEL)
    tier = scenario.get("tier")
    if isinstance(tier, bool) or not isinstance(tier, int) or tier not in {1, 2}:
        raise ValueError(f"{source}: scenario tier must be 1 or 2")
    capability = scenario.get("capability")
    if not isinstance(capability, str) or not capability.strip():
        raise ValueError(f"{source}: capability must be a non-empty string")
    return tier


def validate_scenario_definition(scenario: Any, source: str) -> dict[str, Any]:
    tier = validate_scenario_header(scenario, source)
    if not isinstance(scenario, dict):
        return scenario
    if scenario.get("runner") == "runtime-test":
        return scenario
    validate_prompt_fields(scenario, source)
    if not isinstance(scenario.get("assertions", {}), dict):
        raise ValueError(f"{source}: assertions must be an object")
    if tier == 1:
        validate_mock_scenario_fields(scenario, source)
    return scenario


def read_scenario_catalog(scenarios_dir: Path) -> list[dict[str, Any]]:
    if not scenarios_dir.is_dir():
        raise RuntimeError(f"scenarios directory not found: {scenarios_dir}")
    catalog: list[dict[str, Any]] = []
    for path in sorted(scenarios_dir.glob("*.json")):
        try:
            payload = json.loads(path.read_text(encoding="utf-8"))
        except json.JSONDecodeError as error:
            raise ValueError(f"{path}: invalid JSON: {error}") from error
        catalog.append(validate_scenario_definition(payload, str(path)))
    return catalog


def tier0_catalog() -> list[dict[str, Any]]:
    return [
        {"id": scenario_id, "tier": 0, "capability": capability}
        for scenario_id, capability in TIER0_DEFINITIONS
    ]


def validate_scenario_filters(
    catalog: list[dict[str, Any]], filter_ids: list[str], tiers: list[int]
) -> None:
    if not filter_ids:
        return
    by_id = {str(scenario["id"]): scenario for scenario in catalog}
    for scenario_id in filter_ids:
        scenario = by_id.get(scenario_id)
        if scenario is None:
            raise ValueError(f"--scenario unknown id: {scenario_id}")
        if int(scenario["tier"]) not in tiers:
            raise ValueError(
                f"--scenario {scenario_id} is tier {scenario['tier']}, not selected by --tier"
            )


def filter_scenarios(
    catalog: list[dict[str, Any]], tiers: list[int], filter_ids: list[str]
) -> list[dict[str, Any]]:
    selected = [
        scenario
        for scenario in catalog
        if int(scenario["tier"]) in tiers
        and (not filter_ids or str(scenario["id"]) in filter_ids)
    ]
    selected.sort(
        key=lambda scenario: (int(scenario.get("tier", 0)), str(scenario.get("id", "")))
    )
    return selected


def select_scenarios(
    catalog: list[dict[str, Any]], tiers: list[int], filter_ids: list[str]
) -> list[dict[str, Any]]:
    validate_scenario_filters(catalog, filter_ids, tiers)
    return filter_scenarios(catalog, tiers, filter_ids)


def load_scenarios(
    scenarios_dir: Path, tiers: list[int], filter_ids: list[str]
) -> list[dict[str, Any]]:
    return select_scenarios(read_scenario_catalog(scenarios_dir), tiers, filter_ids)


def version_output(command: list[str], cwd: Path) -> str:
    result = run_command(command, cwd=cwd, env=os.environ.copy(), timeout=30)
    first = result["stdout"].strip().splitlines()
    return first[0].strip() if first else ""


def compute_provenance(options: argparse.Namespace, workspace: Path) -> dict[str, Any]:
    raw_opencode = version_output(["opencode", "--version"], workspace)
    opencode_version = raw_opencode.split()[-1] if raw_opencode else ""
    opencode_sha256 = ""
    opencode_path = shutil.which("opencode")
    if opencode_path:
        try:
            opencode_sha256 = bundle.sha256_file(opencode_path)
        except OSError:
            opencode_sha256 = ""
    bun_version = version_output(["bun", "--version"], workspace)
    plugin_path = (
        Path(options.template_dir) / OPENCODE_DIR / "plugins" / PLUGIN_FILENAME
    )
    if not plugin_path.is_file():
        plugin_path = workspace / OPENCODE_DIR / "plugins" / PLUGIN_FILENAME
    plugin_sha256 = bundle.sha256_file(plugin_path) if plugin_path.is_file() else ""
    git_result = run_command(
        ["git", "-C", str(options.repo), "rev-parse", "HEAD"],
        cwd=workspace,
        env=os.environ.copy(),
        timeout=30,
    )
    git_sha = git_result["stdout"].strip() if git_result["exit_code"] == 0 else ""
    return {
        "opencode_version": opencode_version,
        "opencode_sha256": opencode_sha256,
        "bun_version": bun_version,
        "plugin_sha256": plugin_sha256,
        "backend": options.backend,
        "model": options.model,
        "upstream_model": options.upstream_model
        if options.backend == "magpie"
        else None,
        "git_sha": git_sha,
        "timestamp_utc": utc_now(),
    }


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="opencode-sandbox tiered suite runner")
    parser.add_argument(
        "--tier", default=os.environ.get("OPENCODE_SANDBOX_TIER", "0,1")
    )
    parser.add_argument(
        "--backend",
        choices=["mock", "magpie"],
        default=os.environ.get("OPENCODE_SANDBOX_BACKEND", "mock"),
    )
    parser.add_argument(
        "--model", default=os.environ.get("OPENCODE_SANDBOX_MODEL", "mock-swarm")
    )
    parser.add_argument(
        "--upstream-model",
        default=os.environ.get(
            "OPENCODE_SANDBOX_MAGPIE_MODEL", "group/opencode-teamwork"
        ),
    )
    parser.add_argument(
        "--team-id", default=os.environ.get("OPENCODE_SANDBOX_TEAM_ID", "sandbox")
    )
    parser.add_argument("--run-id", default=None)
    parser.add_argument(
        "--timeout",
        type=float,
        default=float(os.environ.get("OPENCODE_SANDBOX_TIMEOUT", "90")),
    )
    parser.add_argument(
        "--workspace",
        default=os.environ.get("OPENCODE_SANDBOX_WORKSPACE", DEFAULT_WORKSPACE),
    )
    parser.add_argument("--template-dir", default=DEFAULT_TEMPLATE_DIR)
    parser.add_argument("--scenarios-dir", default=DEFAULT_SCENARIOS_DIR)
    parser.add_argument(
        "--model-log-dir",
        default=os.environ.get("OPENCODE_SANDBOX_LOG_ROOT", DEFAULT_MODEL_LOG_DIR),
    )
    parser.add_argument("--audit-traces", default=DEFAULT_AUDIT_TRACES)
    parser.add_argument("--repo", default=DEFAULT_REPO)
    parser.add_argument(
        "--port",
        type=int,
        default=int(os.environ.get("OPENCODE_SANDBOX_MOCK_PORT", str(DEFAULT_PORT))),
    )
    parser.add_argument(
        "--scenario",
        action="append",
        default=[],
        help="Run only these scenario ids (repeatable)",
    )
    return parser


def run_tier0_group(
    options: argparse.Namespace,
    run_dir: Path,
    workspace: Path,
    home_dir: Path,
    filter_ids: list[str] | None = None,
) -> list[dict[str, Any]]:
    records: list[dict[str, Any]] = []
    wanted = set(filter_ids or [])
    reset_workspace(workspace, Path(options.template_dir))
    for scenario_id, capability in TIER0_DEFINITIONS:
        if wanted and scenario_id not in wanted:
            continue
        records.append(
            run_tier0_builtin(
                options=options,
                run_dir=run_dir,
                workspace=workspace,
                home_dir=home_dir,
                scenario_id=scenario_id,
                capability=capability,
            )
        )
    return records


def run_scenario_entry(
    options: argparse.Namespace,
    scenario: dict[str, Any],
    run_dir: Path,
    workspace: Path,
    home_dir: Path,
    template_dir: Path,
) -> dict[str, Any]:
    env, scenario_root = make_scenario_env(str(scenario["id"]), home_dir)
    reset_workspace(workspace, template_dir)
    if scenario.get("runner") == "runtime-test":
        return run_runtime_bridge_scenario(
            options, scenario, run_dir, env, scenario_root
        )
    if "command" in scenario or "commands" in scenario:
        return run_cli_scenario(
            options, scenario, run_dir, workspace, env, scenario_root
        )
    return run_opencode_scenario(
        options, scenario, run_dir, workspace, env, scenario_root
    )


def validate_options(options: argparse.Namespace) -> tuple[list[int], Path, Path, Path]:
    tiers = parse_tiers(options.tier)
    bundle.validate_team_id(options.team_id)
    if options.port < 1 or options.port > 65535:
        raise ValueError("--port must be between 1 and 65535")
    return (
        tiers,
        Path(os.path.realpath(options.workspace)),
        Path(os.path.realpath(options.template_dir)),
        Path(os.path.realpath(options.repo)),
    )


def main(argv: list[str] | None = None) -> int:
    os.umask(0o077)
    options = build_parser().parse_args(argv)
    try:
        tiers, workspace, template_dir, repo = validate_options(options)
        options.template_dir = str(template_dir)
        options.repo = str(repo)
        if not template_dir.is_dir():
            raise RuntimeError(f"workspace template missing: {template_dir}")
        workspace.mkdir(parents=True, exist_ok=True)
        catalog = read_scenario_catalog(Path(options.scenarios_dir))
        validate_scenario_filters(
            tier0_catalog() + catalog, options.scenario, tiers
        )
        home_dir = Path(os.environ.get("HOME", "/sandbox/home"))
        _, run_dir = bundle.create_run_directory(
            options.audit_traces, options.team_id, options.run_id
        )
        provenance = compute_provenance(options, workspace)
        records: list[dict[str, Any]] = []
        if 0 in tiers:
            records.extend(
                run_tier0_group(
                    options, run_dir, workspace, home_dir, options.scenario
                )
            )
        scenarios = filter_scenarios(catalog, tiers, options.scenario)
        for scenario in scenarios:
            records.append(
                run_scenario_entry(
                    options, scenario, run_dir, workspace, home_dir, template_dir
                )
            )
        report = scorecard.write_scorecard(run_dir, provenance, records)
        bundle.seal_directory(run_dir)
        summary = report["summary"]
        print(
            "opencode-sandbox: scenarios="
            f"{summary['total']} pass={summary['pass']} degraded={summary['degraded']} "
            f"fail={summary['fail']} skipped={summary['skipped']}"
        )
        print(f"opencode-sandbox: bundle={run_dir}")
        print(f"opencode-sandbox: report={run_dir / 'report.md'}")
        return 0 if summary["fail"] == 0 else 1
    except Exception as error:  # noqa: BLE001 - runner must report setup failures clearly
        print(f"ERROR: opencode-sandbox suite failed: {error}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
