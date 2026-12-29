#!/usr/bin/env python3
"""Tiered evaluation runner for opencode-sandbox.

Tier 0 (no model): boot checks — plugin load + 19 tools + 2 hooks + 5 agents,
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
COMMAND_TIMEOUT_DEFAULT = 90
RUNTIME_TEST_TIMEOUT_DEFAULT = 1200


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


def run_command(
    argv: list[str],
    *,
    cwd: str | Path,
    env: dict[str, str],
    timeout: float,
) -> dict[str, Any]:
    started = time.monotonic()
    started_utc = utc_now()
    try:
        completed = subprocess.run(
            argv,
            cwd=str(cwd),
            env=env,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
            check=False,
        )
        duration_ms = int((time.monotonic() - started) * 1000)
        return {
            "argv": argv,
            "exit_code": completed.returncode,
            "stdout": completed.stdout or "",
            "stderr": completed.stderr or "",
            "duration_ms": duration_ms,
            "timed_out": False,
            "launch_error": None,
            "started_utc": started_utc,
        }
    except subprocess.TimeoutExpired as error:
        duration_ms = int((time.monotonic() - started) * 1000)
        stdout = (
            error.stdout
            if isinstance(error.stdout, str)
            else (error.stdout.decode("utf-8", "replace") if error.stdout else "")
        )
        stderr = (
            error.stderr
            if isinstance(error.stderr, str)
            else (error.stderr.decode("utf-8", "replace") if error.stderr else "")
        )
        return {
            "argv": argv,
            "exit_code": None,
            "stdout": stdout,
            "stderr": f"{stderr}\n[suite_runner] timed out after {timeout}s\n",
            "duration_ms": duration_ms,
            "timed_out": True,
            "launch_error": None,
            "started_utc": started_utc,
        }
    except OSError as error:
        duration_ms = int((time.monotonic() - started) * 1000)
        return {
            "argv": argv,
            "exit_code": 127,
            "stdout": "",
            "stderr": f"[suite_runner] failed to launch {argv!r}: {error}\n",
            "duration_ms": duration_ms,
            "timed_out": False,
            "launch_error": str(error),
            "started_utc": started_utc,
        }


def parse_opencode_jsonl(stdout: str) -> dict[str, Any]:
    events: list[dict[str, Any]] = []
    parse_errors = 0
    for line in stdout.splitlines():
        if not line.strip():
            continue
        try:
            parsed = json.loads(line)
        except json.JSONDecodeError:
            parse_errors += 1
            continue
        if isinstance(parsed, dict):
            events.append(parsed)
    tool_events: list[dict[str, Any]] = []
    unique_tools: list[str] = []
    tool_outputs: list[str] = []
    texts: list[str] = []
    turns = 0
    prompt_tokens = 0
    completion_tokens = 0
    session_ids: set[str] = set()
    for event in events:
        event_type = event.get("type")
        session_id = event.get("sessionID")
        if isinstance(session_id, str) and session_id:
            session_ids.add(session_id)
        part = event.get("part") if isinstance(event.get("part"), dict) else {}
        if event_type == "step_start":
            turns += 1
        elif event_type == "step_finish":
            tokens = part.get("tokens") if isinstance(part.get("tokens"), dict) else {}
            input_tokens = tokens.get("input")
            output_tokens = tokens.get("output")
            if (
                isinstance(input_tokens, int)
                and not isinstance(input_tokens, bool)
                and input_tokens > 0
            ):
                prompt_tokens += input_tokens
            if (
                isinstance(output_tokens, int)
                and not isinstance(output_tokens, bool)
                and output_tokens > 0
            ):
                completion_tokens += output_tokens
        elif event_type == "tool_use":
            state = part.get("state") if isinstance(part.get("state"), dict) else {}
            tool_name = str(part.get("tool") or "")
            output = state.get("output")
            output_text = (
                output
                if isinstance(output, str)
                else json.dumps(output, ensure_ascii=False)
            )
            error = state.get("error")
            error_text = (
                error
                if isinstance(error, str)
                else ("" if error is None else json.dumps(error, ensure_ascii=False))
            )
            tool_events.append(
                {
                    "tool": tool_name,
                    "status": state.get("status"),
                    "input": state.get("input"),
                    "output": output_text,
                    "error": error_text,
                }
            )
            tool_outputs.extend([output_text, error_text])
            if tool_name and tool_name not in unique_tools:
                unique_tools.append(tool_name)
        elif event_type == "text":
            text = part.get("text")
            if isinstance(text, str):
                texts.append(text)
    return {
        "events": events,
        "parse_errors": parse_errors,
        "tool_events": tool_events,
        "tools_called": unique_tools,
        "tool_outputs": "\n".join(item for item in tool_outputs if item),
        "texts": texts,
        "turns": turns,
        "prompt_tokens": prompt_tokens,
        "completion_tokens": completion_tokens,
        "session_ids": sorted(session_ids),
    }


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


def evaluate_assertions(
    *,
    scenario: dict[str, Any],
    run_result: dict[str, Any],
    parsed: dict[str, Any],
    workspace: Path,
    xdg_root: Path,
) -> tuple[list[str], bool]:
    """Return (assertion_failures, hard_failure)."""
    assertions = scenario.get("assertions", {})
    if not isinstance(assertions, dict):
        raise ValueError("scenario.assertions must be an object")
    failures: list[str] = []
    hard_failure = False
    expected_exit = assertions.get("exit_code", 0)
    if not isinstance(expected_exit, int) or isinstance(expected_exit, bool):
        raise ValueError("assertions.exit_code must be an integer")
    if run_result.get("timed_out"):
        failures.append("scenario timed out")
        hard_failure = True
    if run_result.get("launch_error"):
        failures.append(f"launch error: {run_result['launch_error']}")
        hard_failure = True
    actual_exit = run_result.get("exit_code")
    if actual_exit != expected_exit:
        failures.append(f"exit_code {actual_exit!r} != expected {expected_exit}")
        hard_failure = True

    tools_called = parsed.get("tools_called", [])
    tools_set = set(tools_called)
    required_tools = assertions.get("required_tools", [])
    if required_tools is not None:
        if not isinstance(required_tools, list):
            raise ValueError("assertions.required_tools must be a list")
        for tool in required_tools:
            if tool not in tools_set:
                failures.append(f"required tool not called: {tool}")
    ordered_tools = assertions.get("ordered_tools", [])
    if ordered_tools:
        if not isinstance(ordered_tools, list):
            raise ValueError("assertions.ordered_tools must be a list")
        indices: list[tuple[str, int]] = []
        tool_sequence = [event["tool"] for event in parsed.get("tool_events", [])]
        for tool in ordered_tools:
            try:
                indices.append((tool, tool_sequence.index(tool)))
            except ValueError:
                failures.append(f"ordered tool missing: {tool}")
        for previous, current in zip(indices, indices[1:]):
            if current[1] <= previous[1]:
                failures.append(
                    f"tool order violation: {previous[0]} (index {previous[1]}) must precede {current[0]} (index {current[1]})"
                )
    forbidden_tools = assertions.get("forbidden_tools", [])
    if forbidden_tools:
        if not isinstance(forbidden_tools, list):
            raise ValueError("assertions.forbidden_tools must be a list")
        for tool in forbidden_tools:
            if tool in tools_set:
                failures.append(f"forbidden tool called: {tool}")
                hard_failure = True

    for relative in assertions.get("expect_files", []) or []:
        if not isinstance(relative, str) or not relative:
            raise ValueError(
                "assertions.expect_files entries must be non-empty strings"
            )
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

    for pattern in assertions.get("expect_xdg_files", []) or []:
        if not isinstance(pattern, str) or not pattern:
            raise ValueError(
                "assertions.expect_xdg_files entries must be non-empty strings"
            )
        if not find_xdg_files(xdg_root, pattern):
            failures.append(f"expected XDG file missing: {pattern}")

    for pattern in assertions.get("expect_xdg_absent_files", []) or []:
        if not isinstance(pattern, str) or not pattern:
            raise ValueError(
                "assertions.expect_xdg_absent_files entries must be non-empty strings"
            )
        if find_xdg_files(xdg_root, pattern):
            failures.append(f"unexpected XDG file present: {pattern}")

    expect_board = assertions.get("expect_board_contains", []) or []
    if expect_board:
        if not isinstance(expect_board, list):
            raise ValueError("assertions.expect_board_contains must be a list")
        boards = find_xdg_files(xdg_root, "board.jsonl")
        if not boards:
            failures.append("expected board.jsonl missing")
        else:
            combined = "\n".join(
                path.read_text(encoding="utf-8", errors="replace") for path in boards
            )
            for needle in expect_board:
                if not isinstance(needle, str) or needle not in combined:
                    failures.append(f"board does not contain {needle!r}")

    stderr = run_result.get("stderr", "")
    for banned in assertions.get("expect_stderr_absent", []) or []:
        if not isinstance(banned, str) or not banned:
            raise ValueError(
                "assertions.expect_stderr_absent entries must be non-empty strings"
            )
        if banned in stderr:
            failures.append(f"stderr contains forbidden text: {banned}")
            hard_failure = True

    stdout = run_result.get("stdout", "")
    for required in assertions.get("expect_stdout_contains", []) or []:
        if not isinstance(required, str) or not required:
            raise ValueError(
                "assertions.expect_stdout_contains entries must be non-empty strings"
            )
        if required not in stdout:
            failures.append(f"stdout does not contain {required!r}")

    tool_outputs = parsed.get("tool_outputs", "")
    for required in assertions.get("expect_tool_output_contains", []) or []:
        if not isinstance(required, str) or not required:
            raise ValueError(
                "assertions.expect_tool_output_contains entries must be non-empty strings"
            )
        if required not in tool_outputs:
            failures.append(f"tool output does not contain {required!r}")
    return failures, hard_failure


def clear_directory(directory: Path) -> None:
    directory.mkdir(parents=True, exist_ok=True)
    for entry in list(directory.iterdir()):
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


def make_scenario_env(
    options: argparse.Namespace,
    scenario_id: str,
    *,
    home_dir: Path,
) -> tuple[dict[str, str], Path]:
    safe = bundle.validate_component(scenario_id, "scenario id")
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
    if options.backend == "mock":
        return Path(options.model_log_dir) / "mock-requests.jsonl"
    return Path(options.model_log_dir) / "proxy-requests.jsonl"


def log_size(path: Path) -> int:
    try:
        return path.stat().st_size
    except OSError:
        return 0


def log_slice(path: Path, offset: int) -> bytes:
    try:
        with open(path, "rb") as handle:
            handle.seek(offset)
            return handle.read()
    except OSError:
        return b""


def load_mock_scenario(port: int, scenario: dict[str, Any]) -> None:
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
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
    if run_result is not None:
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
        if encode_jsonl:
            bundle.write_text(bundle_dir / "stream.jsonl", run_result.get("stdout", ""))
    else:
        bundle.write_json(
            bundle_dir / "command.json",
            {"argv": [], "exit_code": record.get("exit_code"), "env": {}},
        )
        bundle.write_text(bundle_dir / "stdout.log", "")
        bundle.write_text(bundle_dir / "stderr.log", "")
    bundle.write_bytes(bundle_dir / "model-requests.jsonl", model_log_slice)
    if xdg_root is not None:
        tree_lines: list[str] = []
        if xdg_root.is_dir():
            for dirpath, dirnames, filenames in os.walk(xdg_root, followlinks=False):
                dirnames.sort()
                for name in sorted(filenames):
                    path = Path(dirpath) / name
                    try:
                        if path.is_symlink() or not path.is_file():
                            continue
                        rel = path.relative_to(xdg_root).as_posix()
                        tree_lines.append(f"{rel}\t{path.stat().st_size}\n")
                    except OSError:
                        continue
        bundle.write_text(bundle_dir / "xdg-tree.txt", "".join(tree_lines))
        teamwork_root = xdg_root / "data" / "opencode" / "teamwork"
        if teamwork_root.is_dir():
            bundle.copy_tree_regular_files(teamwork_root, bundle_dir / "xdg-teamwork")
    for name, content in (extra_files or {}).items():
        bundle.write_text(bundle_dir / name, content)
    bundle.seal_directory(bundle_dir)


def skipped_record(
    *,
    options: argparse.Namespace,
    run_dir: Path,
    scenario: dict[str, Any],
    reason: str,
) -> dict[str, Any]:
    scenario_id = bundle.validate_component(str(scenario["id"]), "scenario id")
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
    raw_commands = scenario.get("commands")
    if raw_commands is None:
        raw_commands = [scenario.get("command")]
    if not isinstance(raw_commands, list) or not raw_commands:
        raise ValueError(
            f"scenario {scenario_id}: command/commands must be a non-empty list"
        )
    timeout = float(scenario.get("timeout_seconds", options.timeout))
    commands: list[list[str]] = []
    for command in raw_commands:
        if (
            not isinstance(command, list)
            or not command
            or not all(isinstance(arg, str) for arg in command)
        ):
            raise ValueError(
                f"scenario {scenario_id}: each command must be a non-empty argv string list"
            )
        commands.append(list(command))
    stdout_parts: list[str] = []
    stderr_parts: list[str] = []
    command_results: list[dict[str, Any]] = []
    run_id: str | None = None
    started_utc = utc_now()
    total_duration = 0
    timed_out = False
    launch_error: str | None = None
    final_exit: int | None = 0
    for index, command in enumerate(commands):
        expanded = [
            arg.replace("{runId}", run_id) if run_id is not None else arg
            for arg in command
        ]
        if any("{runId}" in arg for arg in expanded) and run_id is None:
            raise ValueError(
                f"scenario {scenario_id}: {{runId}} used before any command produced one"
            )
        result = run_command(expanded, cwd=workspace, env=env, timeout=timeout)
        command_results.append(
            {
                "argv": expanded,
                "exit_code": result["exit_code"],
                "timed_out": result["timed_out"],
                "duration_ms": result["duration_ms"],
            }
        )
        stdout_parts.append(result["stdout"])
        stderr_parts.append(result["stderr"])
        total_duration += result["duration_ms"]
        final_exit = result["exit_code"]
        if result["timed_out"]:
            timed_out = True
        if result["launch_error"]:
            launch_error = result["launch_error"]
        match = re.search(r"runId:\s*([A-Za-z0-9._-]+)", result["stdout"])
        if match and run_id is None:
            run_id = match.group(1)
        if run_id is None and result["stdout"].strip().startswith("{"):
            try:
                payload = json.loads(result["stdout"])
                if isinstance(payload, dict) and isinstance(payload.get("runId"), str):
                    run_id = payload["runId"]
            except json.JSONDecodeError:
                pass
        if index == 0 and run_id is None and len(commands) > 1:
            # Let the final command's exit code drive assertions only when no
            # later command can run; still record the failing command.
            pass
    run_result: dict[str, Any] = {
        "argv": commands[0],
        "commands": commands,
        "cwd": str(workspace),
        "backend": options.backend,
        "model": options.model,
        "upstream_model": options.upstream_model
        if options.backend == "magpie"
        else None,
        "exit_code": final_exit,
        "stdout": "".join(stdout_parts),
        "stderr": "".join(stderr_parts),
        "duration_ms": total_duration,
        "timed_out": timed_out,
        "launch_error": launch_error,
        "started_utc": started_utc,
        "env": command_env_summary(env),
        "command_results": command_results,
    }
    parsed = parse_opencode_jsonl("")
    failures, hard_failure = evaluate_assertions(
        scenario=scenario,
        run_result=run_result,
        parsed=parsed,
        workspace=workspace,
        xdg_root=xdg_root,
    )
    for index, command_result in enumerate(command_results[:-1]):
        if command_result["exit_code"] != 0:
            failures.append(f"command[{index}] exited {command_result['exit_code']!r}")
            hard_failure = True
    status = finalize_status(
        tier=int(scenario["tier"]), failures=failures, hard_failure=hard_failure
    )
    record = {
        "id": scenario_id,
        "tier": int(scenario["tier"]),
        "capability": str(scenario.get("capability", "cli")),
        "status": status,
        "duration_ms": total_duration,
        "turns": 0,
        "prompt_tokens": 0,
        "completion_tokens": 0,
        "tools_called": [],
        "assertion_failures": failures,
        "bundle_relpath": f"scenarios/{scenario_id}",
    }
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
                command_results, indent=2, sort_keys=True
            )
            + "\n"
        },
    )
    return record


def run_opencode_scenario(
    options: argparse.Namespace,
    scenario: dict[str, Any],
    run_dir: Path,
    workspace: Path,
    env: dict[str, str],
    xdg_root: Path,
) -> dict[str, Any]:
    scenario_id = str(scenario["id"])
    tier = int(scenario["tier"])
    if tier == 1 and options.backend != "mock":
        return skipped_record(
            options=options,
            run_dir=run_dir,
            scenario=scenario,
            reason="Tier 1 scenarios require --backend mock",
        )
    if tier == 2 and options.backend != "magpie":
        return skipped_record(
            options=options,
            run_dir=run_dir,
            scenario=scenario,
            reason="Tier 2 scenarios require --backend magpie",
        )
    bundle_dir = bundle.scenario_bundle_dir(run_dir, scenario_id)
    log_path = model_log_path(options)
    if options.backend == "mock":
        mock_payload = {
            key: scenario[key]
            for key in ("id", "models", "responses", "routes", "fallback")
            if key in scenario
        }
        mock_payload.setdefault("models", [options.model])
        mock_openai_gateway.validate_scenario(mock_payload)
        load_mock_scenario(options.port, mock_payload)
    offset = log_size(log_path)
    agent = str(scenario.get("agent") or "coordinator")
    prompt = scenario.get("prompt")
    if not isinstance(prompt, str) or not prompt.strip():
        raise ValueError(f"scenario {scenario_id}: prompt must be a non-empty string")
    timeout = float(scenario.get("timeout_seconds", options.timeout))
    argv = [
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
        prompt,
    ]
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
    record = {
        "id": scenario_id,
        "tier": tier,
        "capability": str(scenario.get("capability", "uncategorized")),
        "status": status,
        "duration_ms": int(result["duration_ms"]),
        "turns": int(parsed["turns"]),
        "prompt_tokens": int(parsed["prompt_tokens"]),
        "completion_tokens": int(parsed["completion_tokens"]),
        "tools_called": list(parsed["tools_called"]),
        "assertion_failures": failures,
        "bundle_relpath": f"scenarios/{scenario_id}",
    }
    model_slice = log_slice(log_path, offset)
    write_bundle_files(
        bundle_dir=bundle_dir,
        scenario=scenario,
        record=record,
        run_result=result,
        model_log_slice=model_slice,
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


def write_runtime_mirror(
    repo: Path, mirror: Path, config_source: Path | None
) -> list[str]:
    notes: list[str] = []
    clear_directory(mirror)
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
    node_modules = repo / "node_modules"
    if node_modules.is_dir():
        os.symlink(node_modules, mirror / "node_modules")
    else:
        notes.append(
            "repo node_modules missing; `bun run build` inside runtime.test.ts may fail"
        )
    if config_source is not None and config_source.is_file():
        # runtime.test.ts projects only carry experimental config; the host
        # merges global config from XDG_CONFIG_HOME, so mirror opencode.json
        # into the scenario config dir for the bridged tests.
        shutil.copy2(config_source, mirror / "opencode.json")
    return notes


def run_runtime_bridge_scenario(
    options: argparse.Namespace,
    scenario: dict[str, Any],
    run_dir: Path,
    workspace: Path,
    env: dict[str, str],
    xdg_root: Path,
) -> dict[str, Any]:
    if options.backend != "magpie":
        return skipped_record(
            options=options,
            run_dir=run_dir,
            scenario=scenario,
            reason="runtime.test.ts bridge requires --backend magpie",
        )
    scenario_id = str(scenario["id"])
    bundle_dir = bundle.scenario_bundle_dir(run_dir, scenario_id)
    timeout = float(scenario.get("timeout_seconds", RUNTIME_TEST_TIMEOUT_DEFAULT))
    repo = Path(options.repo)
    mirror = xdg_root / "runtime-repo"
    config_dir = Path(env["XDG_CONFIG_HOME"]) / "opencode"
    config_dir.mkdir(parents=True, exist_ok=True)
    workspace_config = Path(options.template_dir) / "opencode.json"
    mirror_notes = write_runtime_mirror(repo, mirror, workspace_config)
    if workspace_config.is_file():
        shutil.copy2(workspace_config, config_dir / "opencode.json")
    offset = log_size(model_log_path(options))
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
    if result["timed_out"] or result["launch_error"]:
        status = "FAIL"
        failures = [
            "runtime.test.ts bridge timed out"
            if result["timed_out"]
            else f"launch error: {result['launch_error']}"
        ]
    elif result["exit_code"] == 0:
        status = "PASS"
        failures = []
    else:
        status = "DEGRADED"
        failures = [f"bun test tests/e2e/runtime.test.ts exited {result['exit_code']}"]
    record = {
        "id": scenario_id,
        "tier": int(scenario.get("tier", 2)),
        "capability": str(scenario.get("capability", "runtime-e2e")),
        "status": status,
        "duration_ms": int(result["duration_ms"]),
        "turns": 0,
        "prompt_tokens": 0,
        "completion_tokens": 0,
        "tools_called": [],
        "assertion_failures": failures,
        "bundle_relpath": f"scenarios/{scenario_id}",
    }
    model_slice = log_slice(model_log_path(options), offset)
    write_bundle_files(
        bundle_dir=bundle_dir,
        scenario=scenario,
        record=record,
        run_result=result,
        model_log_slice=model_slice,
        encode_jsonl=False,
        xdg_root=xdg_root,
        extra_files={
            "runtime-bridge.log": f"notes: {json.dumps(mirror_notes)}\n\nstdout:\n{result['stdout']}\n\nstderr:\n{result['stderr']}\n",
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


def check_agent_catalog(
    agents: list[dict[str, Any]], *, require_bodies: bool
) -> list[str]:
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
        if require_bodies:
            body = agent.get("system")
            if not isinstance(body, str) or AGENT_BODY_MARKERS[agent_id] not in body:
                failures.append(f"agent {agent_id} system prompt marker missing")
    return failures


def run_tier0_builtin(
    *,
    options: argparse.Namespace,
    run_dir: Path,
    workspace: Path,
    home_dir: Path,
    scenario_id: str,
    capability: str,
    description: str,
) -> dict[str, Any]:
    scenario = {
        "id": scenario_id,
        "tier": 0,
        "capability": capability,
        "description": description,
    }
    env, scenario_root = make_scenario_env(options, scenario_id, home_dir=home_dir)
    xdg_root = Path(env["XDG_DATA_HOME"]).parent
    log_path = model_log_path(options)
    offset = log_size(log_path)
    reset_workspace(workspace, Path(options.template_dir))
    failures: list[str] = []
    extra_files: dict[str, str] = {}
    result: dict[str, Any]
    parsed = parse_opencode_jsonl("")
    if scenario_id == "t0-plugin-load":
        timeout = min(float(options.timeout), 60.0)
        argv = [
            "opencode",
            "debug",
            "agents",
            "--standalone",
            "--log-level",
            "debug",
            "--print-logs",
        ]
        result = run_command(argv, cwd=workspace, env=env, timeout=timeout)
        result.update(
            {
                "cwd": str(workspace),
                "backend": options.backend,
                "model": options.model,
                "upstream_model": None,
                "env": command_env_summary(env),
            }
        )
        if result["exit_code"] != 0:
            failures.append(f"debug agents exited {result['exit_code']!r}")
        try:
            agents = load_agents_json(result["stdout"])
            failures.extend(check_agent_catalog(agents, require_bodies=True))
            extra_files["agents.json"] = (
                json.dumps(agents, indent=2, sort_keys=True) + "\n"
            )
        except ValueError as error:
            failures.append(str(error))
        stderr = result["stderr"]
        required_log_lines = [
            "loading plugin",
            "teamwork.js",
            "[teamwork] registered 19 tools",
            "[teamwork] registered hook: permission hook (evaluate)",
            "[teamwork] registered hook: tool hook (execute.before)",
        ]
        for line in required_log_lines:
            if line not in stderr:
                failures.append(f"plugin load log missing: {line}")
        for banned in (
            "failed to load plugin",
            "[teamwork] WARN: tool registration degraded",
            "[teamwork] WARN: agent registration degraded",
        ):
            if banned in stderr:
                failures.append(f"plugin load log contains forbidden text: {banned}")
        if not Path(workspace / ".opencode/agents").is_dir():
            failures.append(".opencode/agents directory missing")
        else:
            present = sorted(
                path.name for path in Path(workspace / ".opencode/agents").glob("*.md")
            )
            expected = sorted(f"{name}.md" for name in REQUIRED_AGENTS)
            if present != expected:
                failures.append(f"installed agent files {present!r} != {expected!r}")
        status = "PASS" if not failures else "FAIL"
        record = {
            "id": scenario_id,
            "tier": 0,
            "capability": capability,
            "status": status,
            "duration_ms": int(result["duration_ms"]),
            "turns": 0,
            "prompt_tokens": 0,
            "completion_tokens": 0,
            "tools_called": [],
            "assertion_failures": failures,
            "bundle_relpath": f"scenarios/{scenario_id}",
        }
    elif scenario_id == "t0-plugin-only-agents":
        project = scenario_root / "project"
        clear_directory(project)
        (project / ".opencode" / "plugins").mkdir(parents=True, exist_ok=True)
        shutil.copy2(
            Path(options.template_dir) / ".opencode/plugins/teamwork.js",
            project / ".opencode/plugins/teamwork.js",
        )
        shutil.copy2(
            Path(options.template_dir) / "opencode.json", project / "opencode.json"
        )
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
        result.update(
            {
                "cwd": str(project),
                "backend": options.backend,
                "model": options.model,
                "upstream_model": None,
                "env": command_env_summary(env),
            }
        )
        if result["exit_code"] != 0:
            failures.append(f"debug agents exited {result['exit_code']!r}")
        try:
            agents = load_agents_json(result["stdout"])
            failures.extend(check_agent_catalog(agents, require_bodies=True))
            extra_files["agents.json"] = (
                json.dumps(agents, indent=2, sort_keys=True) + "\n"
            )
        except ValueError as error:
            failures.append(str(error))
        for line in ("loading plugin", "[teamwork] registered 19 tools"):
            if line not in result["stderr"]:
                failures.append(f"plugin-only load log missing: {line}")
        for banned in (
            "failed to load plugin",
            "[teamwork] WARN: tool registration degraded",
            "[teamwork] WARN: agent registration degraded",
        ):
            if banned in result["stderr"]:
                failures.append(
                    f"plugin-only load log contains forbidden text: {banned}"
                )
        if (project / ".opencode" / "agents").exists():
            failures.append(
                "plugin-only project unexpectedly contains .opencode/agents"
            )
        status = "PASS" if not failures else "FAIL"
        record = {
            "id": scenario_id,
            "tier": 0,
            "capability": capability,
            "status": status,
            "duration_ms": int(result["duration_ms"]),
            "turns": 0,
            "prompt_tokens": 0,
            "completion_tokens": 0,
            "tools_called": [],
            "assertion_failures": failures,
            "bundle_relpath": f"scenarios/{scenario_id}",
        }
    elif scenario_id == "t0-cli-doctor":
        result = run_command(
            ["opencode-teamwork", "doctor"],
            cwd=workspace,
            env=env,
            timeout=min(float(options.timeout), 60.0),
        )
        result.update(
            {
                "cwd": str(workspace),
                "backend": options.backend,
                "model": options.model,
                "upstream_model": None,
                "env": command_env_summary(env),
            }
        )
        if result["exit_code"] != 0:
            failures.append(f"opencode-teamwork doctor exited {result['exit_code']!r}")
        if (
            "opencode-teamwork" not in result["stdout"]
            and "doctor" not in result["stdout"]
        ):
            failures.append("opencode-teamwork doctor produced no recognizable output")
        status = "PASS" if not failures else "FAIL"
        record = {
            "id": scenario_id,
            "tier": 0,
            "capability": capability,
            "status": status,
            "duration_ms": int(result["duration_ms"]),
            "turns": 0,
            "prompt_tokens": 0,
            "completion_tokens": 0,
            "tools_called": [],
            "assertion_failures": failures,
            "bundle_relpath": f"scenarios/{scenario_id}",
        }
    else:
        raise ValueError(f"unknown Tier 0 builtin: {scenario_id}")
    bundle_dir = bundle.scenario_bundle_dir(run_dir, scenario_id)
    model_slice = log_slice(log_path, offset)
    write_bundle_files(
        bundle_dir=bundle_dir,
        scenario=scenario,
        record=record,
        run_result=result,
        model_log_slice=model_slice,
        encode_jsonl=False,
        xdg_root=xdg_root,
        extra_files=extra_files,
    )
    return record


def scenario_sort_key(scenario: dict[str, Any]) -> tuple[int, str]:
    return int(scenario.get("tier", 0)), str(scenario.get("id", ""))


def validate_scenario_definition(scenario: Any, source: str) -> dict[str, Any]:
    if not isinstance(scenario, dict):
        raise ValueError(f"{source}: scenario must be an object")
    scenario_id = scenario.get("id")
    bundle.validate_component(str(scenario_id), "scenario id")
    tier = scenario.get("tier")
    if isinstance(tier, bool) or not isinstance(tier, int) or tier not in {1, 2}:
        raise ValueError(f"{source}: scenario tier must be 1 or 2")
    capability = scenario.get("capability")
    if not isinstance(capability, str) or not capability.strip():
        raise ValueError(f"{source}: capability must be a non-empty string")
    runner = scenario.get("runner")
    if runner == "runtime-test":
        return scenario
    if "command" not in scenario and "commands" not in scenario:
        prompt = scenario.get("prompt")
        if not isinstance(prompt, str) or not prompt.strip():
            raise ValueError(f"{source}: prompt must be a non-empty string")
        agent = scenario.get("agent", "coordinator")
        if not isinstance(agent, str) or not agent.strip():
            raise ValueError(f"{source}: agent must be a non-empty string")
    assertions = scenario.get("assertions", {})
    if not isinstance(assertions, dict):
        raise ValueError(f"{source}: assertions must be an object")
    if tier == 1:
        mock_openai_gateway.validate_scenario(
            {
                key: scenario[key]
                for key in ("id", "models", "responses", "routes", "fallback")
                if key in scenario
            },
            f"{source}",
        )
    return scenario


def load_scenarios(
    scenarios_dir: Path, tiers: list[int], filter_ids: list[str]
) -> list[dict[str, Any]]:
    scenarios: list[dict[str, Any]] = []
    if not scenarios_dir.is_dir():
        raise RuntimeError(f"scenarios directory not found: {scenarios_dir}")
    for path in sorted(scenarios_dir.glob("*.json")):
        try:
            payload = json.loads(path.read_text(encoding="utf-8"))
        except json.JSONDecodeError as error:
            raise ValueError(f"{path}: invalid JSON: {error}") from error
        scenario = validate_scenario_definition(payload, str(path))
        if int(scenario["tier"]) not in tiers:
            continue
        if filter_ids and str(scenario["id"]) not in filter_ids:
            continue
        scenarios.append(scenario)
    scenarios.sort(key=scenario_sort_key)
    return scenarios


def compute_provenance(
    options: argparse.Namespace,
    workspace: Path,
) -> dict[str, Any]:
    opencode_version = ""
    version_result = run_command(
        ["opencode", "--version"], cwd=workspace, env=os.environ.copy(), timeout=30
    )
    raw_version = version_result["stdout"].strip().splitlines()
    if raw_version:
        token = raw_version[0].strip().split()[-1]
        opencode_version = token
    opencode_sha256 = ""
    opencode_path = shutil.which("opencode")
    if opencode_path:
        try:
            opencode_sha256 = bundle.sha256_file(opencode_path)
        except OSError:
            opencode_sha256 = ""
    bun_version = ""
    bun_result = run_command(
        ["bun", "--version"], cwd=workspace, env=os.environ.copy(), timeout=30
    )
    if bun_result["exit_code"] == 0:
        bun_version = (
            bun_result["stdout"].strip().splitlines()[0]
            if bun_result["stdout"].strip()
            else ""
        )
    plugin_path = Path(options.template_dir) / ".opencode" / "plugins" / "teamwork.js"
    if not plugin_path.is_file():
        plugin_path = workspace / ".opencode" / "plugins" / "teamwork.js"
    plugin_sha256 = ""
    if plugin_path.is_file():
        plugin_sha256 = bundle.sha256_file(plugin_path)
    git_sha = ""
    git_result = run_command(
        ["git", "-C", str(options.repo), "rev-parse", "HEAD"],
        cwd=workspace,
        env=os.environ.copy(),
        timeout=30,
    )
    if git_result["exit_code"] == 0:
        git_sha = git_result["stdout"].strip()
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


def main(argv: list[str] | None = None) -> int:
    os.umask(0o077)
    options = build_parser().parse_args(argv)
    try:
        tiers = parse_tiers(options.tier)
        bundle.validate_team_id(options.team_id)
        workspace = Path(options.workspace)
        home_dir = Path(os.environ.get("HOME", "/sandbox/home"))
        template_dir = Path(options.template_dir)
        if not template_dir.is_dir():
            raise RuntimeError(f"workspace template missing: {template_dir}")
        workspace.mkdir(parents=True, exist_ok=True)
        run_id, run_dir = bundle.create_run_directory(
            options.audit_traces, options.team_id, options.run_id
        )
        provenance = compute_provenance(options, workspace)
        records: list[dict[str, Any]] = []
        if 0 in tiers:
            reset_workspace(workspace, template_dir)
            for scenario_id, capability, description in (
                (
                    "t0-plugin-load",
                    "plugin-load",
                    "debug agents: plugin loads, registers 19 tools + 2 hooks, 5 agents parse",
                ),
                (
                    "t0-plugin-only-agents",
                    "agent-registration",
                    "plugin alone (no .opencode/agents copy) registers the five agents",
                ),
                (
                    "t0-cli-doctor",
                    "cli-doctor",
                    "opencode-teamwork doctor exits 0 in the staged environment",
                ),
            ):
                records.append(
                    run_tier0_builtin(
                        options=options,
                        run_dir=run_dir,
                        workspace=workspace,
                        home_dir=home_dir,
                        scenario_id=scenario_id,
                        capability=capability,
                        description=description,
                    )
                )
        scenarios = load_scenarios(Path(options.scenarios_dir), tiers, options.scenario)
        for scenario in scenarios:
            if scenario.get("runner") == "runtime-test":
                env, scenario_root = make_scenario_env(
                    options, str(scenario["id"]), home_dir=home_dir
                )
                reset_workspace(workspace, template_dir)
                records.append(
                    run_runtime_bridge_scenario(
                        options, scenario, run_dir, workspace, env, scenario_root
                    )
                )
                continue
            env, scenario_root = make_scenario_env(
                options, str(scenario["id"]), home_dir=home_dir
            )
            reset_workspace(workspace, template_dir)
            if "command" in scenario or "commands" in scenario:
                records.append(
                    run_cli_scenario(
                        options, scenario, run_dir, workspace, env, scenario_root
                    )
                )
            else:
                records.append(
                    run_opencode_scenario(
                        options, scenario, run_dir, workspace, env, scenario_root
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
