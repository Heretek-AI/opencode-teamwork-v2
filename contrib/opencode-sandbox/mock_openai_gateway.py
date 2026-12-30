#!/usr/bin/env python3
"""Route-aware deterministic OpenAI-compatible mock gateway for opencode-sandbox.

Speaks the subset of the OpenAI Chat Completions protocol OpenCode's
`@opencode/ai/providers/openai-compatible` package uses:

  GET  /healthz
  GET  /v1/models
  POST /v1/chat/completions        (stream=true SSE and non-stream JSON)
  POST /__sandbox/scenario         (local scenario switch for suite_runner)

Responses come from a route-aware scenario file:

  * `routes[]` are matched top-to-bottom against the request messages
    (`match.systemContains`) and each route owns an independent sequential
    cursor, so concurrent coordinator/worker/subagent sessions never race a
    single global response index.
  * Flat `responses[]` remain supported (one global cursor) for simple
    single-session scenarios, followed by `fallback`.

No network calls are made; this process is the whole model backend.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import signal
import sys
import threading
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

from redaction import redact_log_line, redact_path_query
from request_body import read_request_body
from request_log import existing_max_seq
from sandbox_paths import resolve_within

SCENARIO_ROOT_ENV = "OPENCODE_SANDBOX_SCENARIO_ROOT"
DEFAULT_SCENARIO_ROOT = "/opt/opencode-sandbox/scenarios"
DEFAULT_FALLBACK: dict[str, Any] = {"text": "Mock fallback response."}
ALLOWED_MATCH_KEYS = {"systemContains", "userContains", "modelEquals"}
REDACTED_HEADERS = {
    "authorization",
    "proxy-authorization",
    "x-api-key",
    "x-goog-api-key",
    "api-key",
    "cookie",
    "set-cookie",
}


_JSON_ESCAPES = (
    ("&", "\\u0026"),
    ("<", "\\u003c"),
    (">", "\\u003e"),
    ("\u2028", "\\u2028"),
    ("\u2029", "\\u2029"),
)


def encode_json(payload: Any) -> bytes:
    text = json.dumps(payload, ensure_ascii=False)
    for char, escaped in _JSON_ESCAPES:
        text = text.replace(char, escaped)
    return text.encode("utf-8")


def estimate_tokens(value: Any) -> int:
    if isinstance(value, str):
        return max(1, len(value) // 4)
    return max(1, len(json.dumps(value, ensure_ascii=False)) // 4)


def require_string(value: Any, where: str, *, allow_empty: bool = False) -> str:
    if not isinstance(value, str):
        raise ValueError(f"{where} must be a string")
    if not allow_empty and not value.strip():
        raise ValueError(f"{where} must be a non-empty string")
    return value


def validate_tool_call(value: Any, where: str) -> None:
    if not isinstance(value, dict):
        raise ValueError(f"{where} must be an object")
    require_string(value.get("name"), f"{where}.name")
    if "id" in value:
        require_string(value.get("id"), f"{where}.id")
    arguments = value.get("arguments", {})
    if isinstance(arguments, str):
        try:
            parsed = json.loads(arguments)
        except json.JSONDecodeError as error:
            raise ValueError(
                f"{where}.arguments must be valid JSON when a string"
            ) from error
        if not isinstance(parsed, dict):
            raise ValueError(f"{where}.arguments must encode an object")
    elif not isinstance(arguments, dict):
        raise ValueError(f"{where}.arguments must be an object")


def validate_response_entry(entry: Any, where: str) -> None:
    if not isinstance(entry, dict):
        raise ValueError(f"{where} must be an object")
    if "text" in entry:
        require_string(entry["text"], f"{where}.text", allow_empty=True)
    if "tool_calls" in entry:
        calls = entry["tool_calls"]
        if not isinstance(calls, list):
            raise ValueError(f"{where}.tool_calls must be a list")
        for index, call in enumerate(calls):
            validate_tool_call(call, f"{where}.tool_calls[{index}]")
    if "finish_reason" in entry:
        reason = require_string(entry["finish_reason"], f"{where}.finish_reason")
        if reason not in {"stop", "length", "content_filter", "tool_calls"}:
            raise ValueError(f"{where}.finish_reason is not a supported finish reason")
    if (
        "text" not in entry
        and "tool_calls" not in entry
        and "finish_reason" not in entry
    ):
        raise ValueError(f"{where} must contain text or tool_calls")


def validate_match(match: Any, where: str) -> None:
    if not isinstance(match, dict) or not match:
        raise ValueError(f"{where} must be a non-empty object")
    for key, value in match.items():
        if key not in ALLOWED_MATCH_KEYS:
            raise ValueError(f"{where}.{key} is not a supported match key")
        require_string(value, f"{where}.{key}")


def validate_route(route: Any, where: str) -> None:
    if not isinstance(route, dict):
        raise ValueError(f"{where} must be an object")
    require_string(route.get("id"), f"{where}.id")
    validate_match(route.get("match"), f"{where}.match")
    responses = route.get("responses")
    if not isinstance(responses, list):
        raise ValueError(f"{where}.responses must be a list")
    for index, entry in enumerate(responses):
        validate_response_entry(entry, f"{where}.responses[{index}]")
    if "fallback" in route:
        validate_response_entry(route["fallback"], f"{where}.fallback")


def validate_scenario(scenario: Any, where: str = "scenario") -> dict[str, Any]:
    if not isinstance(scenario, dict):
        raise ValueError(f"{where} must be a JSON object")
    models = scenario.get("models", [])
    if not isinstance(models, list):
        raise ValueError(f"{where}.models must be a list")
    for index, model in enumerate(models):
        require_string(model, f"{where}.models[{index}]")
    responses = scenario.get("responses", [])
    if not isinstance(responses, list):
        raise ValueError(f"{where}.responses must be a list")
    for index, entry in enumerate(responses):
        validate_response_entry(entry, f"{where}.responses[{index}]")
    routes = scenario.get("routes", [])
    if not isinstance(routes, list):
        raise ValueError(f"{where}.routes must be a list")
    seen_route_ids: set[str] = set()
    for index, route in enumerate(routes):
        validate_route(route, f"{where}.routes[{index}]")
        route_id = route["id"]
        if route_id in seen_route_ids:
            raise ValueError(f"{where}.routes[{index}].id duplicates {route_id!r}")
        seen_route_ids.add(route_id)
    if "fallback" in scenario:
        validate_response_entry(scenario["fallback"], f"{where}.fallback")
    return scenario


def load_scenario(path: str, scenario_root: str | None = None) -> dict[str, Any]:
    root = scenario_root
    if root is None:
        root = os.environ.get(SCENARIO_ROOT_ENV)
    if root is None:
        # An explicit local path is trusted for the initial scenario; the
        # environment/CLI root confines later control-plane switches.
        root = os.path.dirname(os.path.abspath(path)) or os.curdir
    with open(resolve_within(path, root, "scenario path"), encoding="utf-8") as handle:
        scenario = json.load(handle)
    return validate_scenario(scenario)


def message_text(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts: list[str] = []
        for part in content:
            if isinstance(part, str):
                parts.append(part)
            elif isinstance(part, dict) and isinstance(part.get("text"), str):
                parts.append(part["text"])
            elif isinstance(part, dict) and isinstance(part.get("content"), str):
                parts.append(part["content"])
        return "\n".join(parts)
    return ""


def request_messages(body: Any) -> list[dict[str, Any]]:
    if not isinstance(body, dict):
        return []
    messages = body.get("messages")
    if not isinstance(messages, list):
        return []
    return [message for message in messages if isinstance(message, dict)]


def system_text(body: Any) -> str:
    parts = [
        message_text(message.get("content"))
        for message in request_messages(body)
        if message.get("role") in {"system", "developer"}
    ]
    return "\n".join(parts)


def user_text(body: Any) -> str:
    parts = [
        message_text(message.get("content"))
        for message in request_messages(body)
        if message.get("role") == "user"
    ]
    return "\n".join(parts)


def route_matches(route: dict[str, Any], body: Any) -> bool:
    match = route["match"]
    if "systemContains" in match and match["systemContains"] not in system_text(body):
        return False
    if "userContains" in match and match["userContains"] not in user_text(body):
        return False
    if "modelEquals" in match:
        model = body.get("model") if isinstance(body, dict) else None
        if model != match["modelEquals"]:
            return False
    return True


class Cursor:
    """Thread-safe sequential response cursor for one route or the flat list."""

    def __init__(self, responses: list[Any], fallback: Any):
        self.responses = responses
        self.fallback = fallback
        self.index = 0
        self.lock = threading.Lock()

    def next(self) -> tuple[int, dict[str, Any]]:
        with self.lock:
            index = self.index
            self.index += 1
        if index < len(self.responses):
            entry = self.responses[index]
            if not isinstance(entry, dict):
                raise ValueError(f"responses[{index}] must be an object")
            return index, entry
        fallback = self.fallback
        if isinstance(fallback, str):
            fallback = {"text": fallback}
        if not isinstance(fallback, dict):
            fallback = dict(DEFAULT_FALLBACK)
        return index, fallback


class ScenarioState:
    def __init__(self, scenario: dict[str, Any]):
        self.lock = threading.Lock()
        self.scenario = validate_scenario(scenario)
        self.inference_index = 0
        self.route_cursors: dict[str, Cursor] = {}
        self.flat_cursor: Cursor | None = None
        self._load(scenario)

    def _load(self, scenario: dict[str, Any]) -> None:
        fallback = scenario.get("fallback", DEFAULT_FALLBACK)
        routes = scenario.get("routes", [])
        self.route_cursors = {
            route["id"]: Cursor(
                route.get("responses", []), route.get("fallback", fallback)
            )
            for route in routes
        }
        responses = scenario.get("responses")
        self.flat_cursor = (
            Cursor(responses, fallback) if isinstance(responses, list) else None
        )

    def replace(self, scenario: dict[str, Any]) -> str:
        validated = validate_scenario(scenario)
        with self.lock:
            self.scenario = validated
            self._load(validated)
            self.inference_index = 0
        return str(validated.get("id", ""))

    def models(self) -> list[str]:
        with self.lock:
            scenario = self.scenario
        models = [str(model) for model in scenario.get("models", [])]
        for model in getattr(self, "extra_models", []):
            if model not in models:
                models.append(model)
        return models

    def next_response(self, body: Any) -> tuple[str | None, int, dict[str, Any]]:
        with self.lock:
            scenario = self.scenario
            routes = scenario.get("routes", [])
            matched = next(
                (route for route in routes if route_matches(route, body)), None
            )
            if matched is not None:
                cursor = self.route_cursors[matched["id"]]
                route_id: str | None = str(matched["id"])
            elif self.flat_cursor is not None:
                cursor = self.flat_cursor
                route_id = None
            else:
                fallback = scenario.get("fallback", DEFAULT_FALLBACK)
                self.inference_index += 1
                return (
                    None,
                    self.inference_index - 1,
                    (
                        fallback
                        if isinstance(fallback, dict)
                        else {"text": str(fallback)}
                    ),
                )
            index, entry = cursor.next()
            self.inference_index += 1
            return route_id, index, entry

    def snapshot(self) -> dict[str, Any]:
        with self.lock:
            scenario = self.scenario
            return {
                "scenario_id": str(scenario.get("id", "")),
                "inference_requests": self.inference_index,
                "routes": [
                    {"id": route["id"], "cursor": self.route_cursors[route["id"]].index}
                    for route in scenario.get("routes", [])
                ],
            }


def openai_tool_calls(
    entry: dict[str, Any], route_id: str | None, index: int
) -> list[dict[str, Any]]:
    calls = entry.get("tool_calls")
    if calls is None:
        return []
    prefix = re.sub(r"\W", "_", route_id or "flat")
    result: list[dict[str, Any]] = []
    for part_index, call in enumerate(calls):
        if not isinstance(call, dict):
            raise ValueError(f"tool_calls[{part_index}] must be an object")
        name = call.get("name")
        if not isinstance(name, str) or not name.strip():
            raise ValueError(f"tool_calls[{part_index}].name must be a non-empty string")
        arguments = call.get("arguments", {})
        encoded = (
            arguments
            if isinstance(arguments, str)
            else json.dumps(arguments, ensure_ascii=False)
        )
        result.append(
            {
                "id": str(call.get("id") or f"call_mock_{prefix}_{index}_{part_index}"),
                "type": "function",
                "function": {"name": name, "arguments": encoded},
            }
        )
    return result


def normalize_entry(
    entry: dict[str, Any],
) -> tuple[str, list[dict[str, Any]], dict[str, Any]]:
    validate_response_entry(entry, "response")
    text = entry.get("text", "")
    if not isinstance(text, str):
        raise ValueError("response text must be a string")
    calls = entry.get("tool_calls", [])
    return text, calls if isinstance(calls, list) else [], entry


PLACEHOLDER_PATTERN = re.compile(r"\{\{([^{}]+)\}\}")
PROMPT_RUN_ID_PATTERN = re.compile(r"runId:\s*([a-z0-9-]{1,40})")
PROMPT_MEMBER_PATTERN = re.compile(r"memberName:\s*([a-z0-9][a-z0-9_-]{0,23})")


def parse_json_maybe(value: Any) -> Any:
    if not isinstance(value, str):
        return value
    text = value.strip()
    if text == "" or text[0] not in '[{"':
        return None
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        return None


def collect_fields(value: Any, output: dict[str, Any]) -> None:
    if isinstance(value, dict):
        for key, item in value.items():
            if isinstance(key, str):
                output[key] = item
            collect_fields(item, output)
    elif isinstance(value, list):
        for item in value:
            collect_fields(item, output)


def record_call_names(message: dict[str, Any], call_names: dict[str, str]) -> None:
    calls = message.get("tool_calls")
    if not isinstance(calls, list):
        return
    for call in calls:
        if not isinstance(call, dict):
            continue
        call_id = call.get("id")
        function = call.get("function")
        name = function.get("name") if isinstance(function, dict) else None
        if isinstance(call_id, str) and isinstance(name, str):
            call_names[call_id] = name


def record_tool_result(
    message: dict[str, Any],
    call_names: dict[str, str],
    by_tool: dict[str, Any],
    latest_by_field: dict[str, Any],
) -> None:
    call_id = message.get("tool_call_id")
    name = call_names.get(str(call_id)) if isinstance(call_id, str) else None
    parsed = parse_json_maybe(message.get("content"))
    if not isinstance(parsed, (dict, list)):
        return
    if name is not None:
        by_tool[name] = parsed
    collect_fields(parsed, latest_by_field)


def record_prompt_metadata(messages: list[dict[str, Any]], latest_by_field: dict[str, Any]) -> None:
    prompt_text = "\n".join(message_text(message.get("content")) for message in messages)
    run_match = PROMPT_RUN_ID_PATTERN.search(prompt_text)
    if run_match:
        latest_by_field.setdefault("runId", run_match.group(1))
    member_match = PROMPT_MEMBER_PATTERN.search(prompt_text)
    if member_match:
        latest_by_field.setdefault("memberName", member_match.group(1))


def collect_tool_context(body: Any) -> dict[str, Any]:
    """Collect tool outputs and prompt metadata for {{placeholder}} resolution."""
    call_names: dict[str, str] = {}
    by_tool: dict[str, Any] = {}
    latest_by_field: dict[str, Any] = {}
    messages = request_messages(body)
    for message in messages:
        if message.get("role") == "assistant":
            record_call_names(message, call_names)
        elif message.get("role") == "tool":
            record_tool_result(message, call_names, by_tool, latest_by_field)
    record_prompt_metadata(messages, latest_by_field)
    return {"by_tool": by_tool, "latest_by_field": latest_by_field}


def lookup_path(value: Any, path: str) -> Any:
    current = value
    if path == "":
        return current
    for part in path.split("."):
        if isinstance(current, dict) and part in current:
            current = current[part]
        elif isinstance(current, list) and part.isdigit() and int(part) < len(current):
            current = current[int(part)]
        else:
            raise ValueError(f"placeholder path not found: {path}")
    return current


def resolve_placeholder(token: str, context: dict[str, Any]) -> Any:
    if token.startswith("tool:"):
        remainder = token[len("tool:") :]
        tool_name, _, path = remainder.partition(":")
        by_tool = context["by_tool"]
        if tool_name not in by_tool:
            raise ValueError(f"placeholder tool result unavailable: {tool_name}")
        return lookup_path(by_tool[tool_name], path)
    latest = context["latest_by_field"]
    if token in latest:
        return latest[token]
    raise ValueError(f"placeholder unavailable: {token}")


def resolve_value(value: Any, context: dict[str, Any]) -> Any:
    if isinstance(value, dict):
        return {key: resolve_value(item, context) for key, item in value.items()}
    if isinstance(value, list):
        return [resolve_value(item, context) for item in value]
    if not isinstance(value, str) or "{{" not in value:
        return value
    exact = PLACEHOLDER_PATTERN.fullmatch(value)
    if exact:
        return resolve_placeholder(exact.group(1).strip(), context)

    def replace(match: re.Match[str]) -> str:
        resolved = resolve_placeholder(match.group(1).strip(), context)
        return resolved if isinstance(resolved, str) else json.dumps(resolved, ensure_ascii=False)

    return PLACEHOLDER_PATTERN.sub(replace, value)


def resolve_tool_calls(entry: dict[str, Any], body: Any) -> list[dict[str, Any]]:
    calls = entry.get("tool_calls") or []
    if not calls:
        return []
    context = collect_tool_context(body)
    resolved: list[dict[str, Any]] = []
    for call in calls:
        if not isinstance(call, dict):
            raise ValueError("tool_calls entries must be objects")
        arguments = call.get("arguments", {})
        if isinstance(arguments, str):
            decoded = parse_json_maybe(arguments)
            if not isinstance(decoded, dict):
                raise ValueError("tool_calls arguments string must encode an object")
            arguments = decoded
        copy = dict(call)
        copy["arguments"] = resolve_value(arguments, context)
        resolved.append(copy)
    return resolved


class MockHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "opencode-sandbox-mock/1"

    def log_message(self, fmt: str, *args: Any) -> None:
        message = fmt % args if args else fmt
        sys.stderr.write("%s %s\n" % (self.address_string(), redact_log_line(message)))

    @property
    def state(self) -> ScenarioState:
        return self.server.state  # type: ignore[attr-defined]

    @property
    def log_path(self) -> str:
        return self.server.log_path  # type: ignore[attr-defined]

    def redacted_headers(self) -> dict[str, str]:
        return {
            key: ("[REDACTED]" if key.lower() in REDACTED_HEADERS else value)
            for key, value in self.headers.items()
        }

    def append_log(self, entry: dict[str, Any]) -> None:
        with self.append_lock:
            self.server.log_seq += 1  # type: ignore[attr-defined]
            entry = {"seq": self.server.log_seq, **entry}  # type: ignore[attr-defined]
            line = json.dumps(entry, ensure_ascii=False) + "\n"
            with open(self.log_path, "a", encoding="utf-8") as handle:
                handle.write(line)

    @property
    def append_lock(self) -> threading.Lock:
        return self.server.append_lock  # type: ignore[attr-defined]

    def read_body(self) -> Any:
        raw = read_request_body(self.headers, self.rfile)
        if not raw:
            return None
        try:
            return json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            return {"_raw": raw.decode("utf-8", "replace")}

    def refuse_unreadable_body(self, safe_path: str, error: ValueError) -> None:
        """A body the gateway cannot read must not get a normal answer."""
        self.append_log(
            {
                "ts": time.time(),
                "kind": "error",
                "method": "POST",
                "path": safe_path,
                "headers": self.redacted_headers(),
                "error": str(error),
            }
        )
        self.close_connection = True
        self.send_json({"error": {"code": 400, "message": str(error)}}, 400)

    def send_json(self, payload: Any, status: int = 200) -> None:
        text = json.dumps(payload, ensure_ascii=False)
        text = (
            text.replace("&", "\\u0026")
            .replace("<", "\\u003c")
            .replace(">", "\\u003e")
            .replace("\u2028", "\\u2028")
            .replace("\u2029", "\\u2029")
        )
        data = text.encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def send_sse_headers(self) -> None:
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "close")
        self.close_connection = True
        self.end_headers()

    def write_sse(self, payload: Any) -> None:
        data = "data: " + json.dumps(payload, ensure_ascii=False) + "\n\n"
        self.wfile.write(data.encode("utf-8"))
        self.wfile.flush()

    def do_GET(self) -> None:
        route_path = urllib.parse.urlsplit(self.path).path
        safe_path = redact_path_query(self.path)
        if route_path == "/healthz":
            snapshot = self.state.snapshot()
            self.send_json(
                {
                    "ok": True,
                    "backend": "mock",
                    "scenario_id": snapshot["scenario_id"],
                    "inference_requests": snapshot["inference_requests"],
                    "log_seq": self.server.log_seq,  # type: ignore[attr-defined]
                }
            )
            return
        if route_path == "/v1/models":
            self.append_log(
                {
                    "ts": time.time(),
                    "kind": "models",
                    "method": "GET",
                    "path": safe_path,
                    "headers": self.redacted_headers(),
                }
            )
            self.send_json(
                {
                    "object": "list",
                    "data": [
                        {
                            "id": model,
                            "object": "model",
                            "owned_by": "opencode-sandbox-mock",
                        }
                        for model in self.state.models()
                    ],
                }
            )
            return
        self.append_log(
            {
                "ts": time.time(),
                "kind": "other",
                "method": "GET",
                "path": safe_path,
                "headers": self.redacted_headers(),
            }
        )
        self.send_json({"error": {"code": 404, "message": "not found"}}, 404)

    def do_POST(self) -> None:
        route_path = urllib.parse.urlsplit(self.path).path
        safe_path = redact_path_query(self.path)
        try:
            body = self.read_body()
        except ValueError as error:
            self.refuse_unreadable_body(safe_path, error)
            return
        if route_path == "/__sandbox/scenario":
            self.handle_control(safe_path, body)
            return
        if route_path != "/v1/chat/completions":
            self.append_log(
                {
                    "ts": time.time(),
                    "kind": "other",
                    "method": "POST",
                    "path": safe_path,
                    "headers": self.redacted_headers(),
                    "body": body,
                }
            )
            self.send_json({"error": {"code": 404, "message": "not found"}}, 404)
            return
        if not isinstance(body, dict):
            self.append_log(
                {
                    "ts": time.time(),
                    "kind": "error",
                    "method": "POST",
                    "path": safe_path,
                    "headers": self.redacted_headers(),
                    "body": body,
                    "error": "request body must be a JSON object",
                }
            )
            self.send_json(
                {
                    "error": {
                        "code": 400,
                        "message": "request body must be a JSON object",
                    }
                },
                400,
            )
            return
        try:
            self.handle_chat_completion(body)
        except ValueError as error:
            message = f"invalid scenario response: {error}"
            sys.stderr.write(f"scenario error: {message}\n")
            sys.stderr.flush()
            self.append_log(
                {
                    "ts": time.time(),
                    "kind": "error",
                    "method": "POST",
                    "path": safe_path,
                    "headers": self.redacted_headers(),
                    "body": body,
                    "error": str(error),
                }
            )
            try:
                self.send_json({"error": {"code": 500, "message": message}}, 500)
            except OSError:
                self.close_connection = True

    def handle_control(self, safe_path: str, body: Any) -> None:
        scenario: Any = None
        try:
            if isinstance(body, dict) and "path" in body:
                root = getattr(self.server, "scenario_root", DEFAULT_SCENARIO_ROOT)
                path = resolve_within(str(body["path"]), root, "scenario path")
                with open(path, encoding="utf-8") as handle:
                    scenario = json.load(handle)
            elif isinstance(body, dict) and isinstance(body.get("scenario"), dict):
                scenario = body["scenario"]
            else:
                scenario = body
            scenario_id = self.state.replace(scenario)
        except (OSError, ValueError) as error:
            self.append_log(
                {
                    "ts": time.time(),
                    "kind": "control",
                    "method": "POST",
                    "path": safe_path,
                    "status": 400,
                    "error": str(error),
                }
            )
            self.send_json({"error": {"code": 400, "message": str(error)}}, 400)
            return
        self.append_log(
            {
                "ts": time.time(),
                "kind": "control",
                "method": "POST",
                "path": safe_path,
                "status": 200,
                "scenario_id": scenario_id,
            }
        )
        self.send_json({"ok": True, "id": scenario_id})

    def handle_chat_completion(self, body: dict[str, Any]) -> None:
        route_id, index, entry = self.state.next_response(body)
        model = str(body.get("model") or "mock-swarm")
        stream = bool(body.get("stream"))
        text, raw_calls, entry = normalize_entry(entry)
        resolved_calls = resolve_tool_calls({"tool_calls": raw_calls}, body) if raw_calls else []
        tool_calls = (
            openai_tool_calls({"tool_calls": resolved_calls}, route_id, index)
            if resolved_calls
            else []
        )
        finish_reason = finish_reason_for(entry, tool_calls)
        prompt_tokens = estimate_tokens(body)
        completion_tokens = estimate_tokens(
            {"text": text, "tool_calls": tool_calls} if tool_calls else text
        )
        usage = {
            "prompt_tokens": prompt_tokens,
            "completion_tokens": completion_tokens,
            "total_tokens": prompt_tokens + completion_tokens,
        }
        self.append_log(
            {
                "ts": time.time(),
                "kind": "inference",
                "protocol": "openai",
                "method": "POST",
                "path": redact_path_query(self.path),
                "route_id": route_id,
                "response_index": index,
                "response_kind": "tool_calls" if tool_calls else "text",
                "model": model,
                "headers": self.redacted_headers(),
                "body": body,
                "usage": usage,
            }
        )
        created = int(time.time())
        response_id = f"chatcmpl-mock-{index}"
        if stream:
            self.send_sse_chat(
                response_id, created, model, text, tool_calls, finish_reason, usage
            )
        else:
            self.send_json_chat(
                response_id, created, model, text, tool_calls, finish_reason, usage
            )

    def send_json_chat(
        self,
        response_id: str,
        created: int,
        model: str,
        text: str,
        tool_calls: list[dict[str, Any]],
        finish_reason: str,
        usage: dict[str, int],
    ) -> None:
        message: dict[str, Any] = {
            "role": "assistant",
            "content": text if text or not tool_calls else None,
        }
        if tool_calls:
            message["tool_calls"] = tool_calls
        self.send_json(
            {
                "id": response_id,
                "object": "chat.completion",
                "created": created,
                "model": model,
                "choices": [
                    {"index": 0, "message": message, "finish_reason": finish_reason}
                ],
                "usage": usage,
            }
        )

    def send_sse_chat(
        self,
        response_id: str,
        created: int,
        model: str,
        text: str,
        tool_calls: list[dict[str, Any]],
        finish_reason: str,
        usage: dict[str, int],
    ) -> None:
        self.send_sse_headers()

        def chunk(
            delta: dict[str, Any], reason: str | None = None, *, use_usage: bool = False
        ) -> None:
            payload: dict[str, Any] = {
                "id": response_id,
                "object": "chat.completion.chunk",
                "created": created,
                "model": model,
                "choices": [{"index": 0, "delta": delta, "finish_reason": reason}],
            }
            if use_usage:
                payload["usage"] = usage
            self.write_sse(payload)

        if text or not tool_calls:
            chunk({"role": "assistant", "content": text})
        else:
            chunk({"role": "assistant", "content": ""})
        if tool_calls:
            chunk(
                {
                    "tool_calls": [
                        {"index": position, **call}
                        for position, call in enumerate(tool_calls)
                    ]
                }
            )
        chunk({}, finish_reason, use_usage=True)
        self.wfile.write(b"data: [DONE]\n\n")
        self.wfile.flush()


def finish_reason_for(entry: dict[str, Any], tool_calls: list[dict[str, Any]]) -> str:
    if tool_calls:
        return "tool_calls"
    reason = entry.get("finish_reason", "stop")
    if isinstance(reason, str) and reason in {"stop", "length", "content_filter"}:
        return reason
    return "stop"


class MockServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True

    def __init__(
        self,
        server_address: tuple[str, int],
        handler: type[BaseHTTPRequestHandler],
        state: ScenarioState,
        log_path: str,
        scenario_root: str = DEFAULT_SCENARIO_ROOT,
    ):
        super().__init__(server_address, handler)
        self.state = state
        self.log_path = log_path
        self.scenario_root = scenario_root
        self.append_lock = threading.Lock()
        self.log_seq = existing_max_seq(log_path)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Deterministic OpenAI mock gateway for opencode-sandbox"
    )
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8787)
    parser.add_argument("--log", required=True)
    parser.add_argument("--scenario", default="", help="Initial scenario JSON file")
    parser.add_argument(
        "--scenario-root",
        default=None,
        help="Allowed root for /__sandbox/scenario path switches",
    )
    parser.add_argument(
        "--model",
        action="append",
        default=[],
        help="Extra model id to advertise (repeatable)",
    )
    args = parser.parse_args(argv)
    scenario_root = (
        args.scenario_root
        or os.environ.get(SCENARIO_ROOT_ENV)
        or (
            os.path.dirname(os.path.abspath(args.scenario))
            if args.scenario
            else DEFAULT_SCENARIO_ROOT
        )
    )
    if args.scenario:
        scenario = load_scenario(args.scenario, scenario_root)
    else:
        scenario = {"id": "", "models": [], "responses": [], "routes": []}
    state = ScenarioState(scenario)
    state.extra_models = [model for model in args.model if model]
    server = MockServer(
        (args.host, args.port),
        MockHandler,
        state,
        args.log,
        scenario_root,
    )
    actual_port = server.server_address[1]
    print(f"MOCK_LISTENING {actual_port}", flush=True)

    def stop(_signum: int, _frame: Any) -> None:
        raise KeyboardInterrupt

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    try:
        server.serve_forever(poll_interval=0.2)
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
