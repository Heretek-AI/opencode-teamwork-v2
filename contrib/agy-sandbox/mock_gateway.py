#!/usr/bin/env python3
"""Deterministic Gemini/OpenAI-compatible mock gateway for agy-sandbox.

Speaks the subset of the gateway wire protocols agy needs in Enterprise
Gateway mode:
  GET  /healthz
  GET  /v1beta/models[/<model>]
  POST /v1beta/models/<model>:generateContent
  POST /v1beta/models/<model>:streamGenerateContent[?alt=sse]
  POST /v1beta/models/<model>:countTokens
  POST /v1/chat/completions[?stream]
  GET  /v1/models

Every request is appended as one JSON object per line to --log (full body,
credential headers redacted). Responses come from the scenario file's
`responses` sequence (one entry per generation request), then `fallback`.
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

from redaction import (
    REDACTED_QUERY_PARAMS,
    is_redacted_query_param,
    redact_log_line,
    redact_path_query,
)
from request_body import read_request_body
from sandbox_paths import resolve_within

MODEL_PATH = re.compile(
    r"^/v1beta/models/(?P<model>[^:/?#]+):(?P<method>streamGenerateContent|generateContent|countTokens)$"
)
SCENARIO_ROOT_ENV = "AGY_SANDBOX_SCENARIO_ROOT"
DEFAULT_SCENARIO_ROOT = "/opt/agy-sandbox/scenarios"
SSE_DATA_PREFIX = "data: "
_JSON_ESCAPES = (
    ("&", "\\u0026"),
    ("<", "\\u003c"),
    (">", "\\u003e"),
    ("\u2028", "\\u2028"),
    ("\u2029", "\\u2029"),
)
REDACTED_HEADERS = {
    "authorization",
    "proxy-authorization",
    "x-api-key",
    "x-goog-api-key",
    "api-key",
    "cookie",
    "set-cookie",
}


def estimate_tokens(value: Any) -> int:
    if isinstance(value, str):
        return max(1, len(value) // 4)
    return max(1, len(json.dumps(value, ensure_ascii=False)) // 4)


def validate_function_call(value: Any, where: str) -> None:
    if not isinstance(value, dict):
        raise ValueError(f"{where} must be an object")
    name = value.get("name")
    if not isinstance(name, str) or not name.strip():
        raise ValueError(f"{where}.name must be a non-empty string")
    if "args" in value and not isinstance(value["args"], dict):
        raise ValueError(f"{where}.args must be an object")


def validate_part(part: Any, where: str) -> None:
    if not isinstance(part, dict):
        raise ValueError(f"{where} must be an object")
    if "text" in part and not isinstance(part["text"], str):
        raise ValueError(f"{where}.text must be a string")
    if "functionCall" in part:
        validate_function_call(part["functionCall"], f"{where}.functionCall")


def validate_response_entry(entry: Any, where: str) -> None:
    if not isinstance(entry, dict):
        raise ValueError(f"{where} must be an object")
    if "parts" in entry:
        parts = entry["parts"]
        if not isinstance(parts, list):
            raise ValueError(f"{where}.parts must be a list")
        for index, part in enumerate(parts):
            validate_part(part, f"{where}.parts[{index}]")
    if "functionCall" in entry:
        validate_function_call(entry["functionCall"], f"{where}.functionCall")
    if "text" in entry and not isinstance(entry["text"], str):
        raise ValueError(f"{where}.text must be a string")


def encode_json(payload: Any) -> bytes:
    text = json.dumps(payload, ensure_ascii=False)
    for char, escaped in _JSON_ESCAPES:
        text = text.replace(char, escaped)
    return text.encode("utf-8")


def load_scenario(path: str, scenario_root: str | None = None) -> dict[str, Any]:
    root = (
        scenario_root
        if scenario_root is not None
        else os.environ.get(SCENARIO_ROOT_ENV, DEFAULT_SCENARIO_ROOT)
    )
    with open(resolve_within(path, root, "scenario path"), encoding="utf-8") as handle:
        scenario = json.load(handle)
    if not isinstance(scenario, dict):
        raise ValueError("scenario must be a JSON object")
    responses = scenario.get("responses", [])
    if not isinstance(responses, list):
        raise ValueError("scenario.responses must be a list")
    for index, entry in enumerate(responses):
        validate_response_entry(entry, f"scenario.responses[{index}]")
    models = scenario.get("models", [])
    if not isinstance(models, list):
        raise ValueError("scenario.models must be a list")
    for index, model in enumerate(models):
        if not isinstance(model, str) or not model.strip():
            raise ValueError(f"scenario.models[{index}] must be a non-empty string")
    if "fallback" in scenario:
        fallback = scenario["fallback"]
        if not isinstance(fallback, str):
            validate_response_entry(fallback, "scenario.fallback")
    return scenario


def normalize_parts(entry: dict[str, Any], fallback_text: str) -> list[dict[str, Any]]:
    if "parts" in entry and not isinstance(entry["parts"], list):
        raise ValueError("scenario response parts must be a list")
    if isinstance(entry.get("parts"), list):
        parts: list[dict[str, Any]] = []
        for index, part in enumerate(entry["parts"]):
            validate_part(part, f"scenario response parts[{index}]")
            parts.append(part)
        if parts:
            return parts
    if "functionCall" in entry:
        validate_function_call(entry["functionCall"], "scenario response functionCall")
        return [{"functionCall": entry["functionCall"]}]
    if "text" in entry and not isinstance(entry["text"], str):
        raise ValueError("scenario response text must be a string")
    text = entry.get("text", fallback_text)
    if not isinstance(text, str):
        raise ValueError("scenario response text must be a string")
    return [{"text": text}]


def model_entry(model_id: str) -> dict[str, Any]:
    display = model_id.rsplit("/", 1)[-1].replace("-", " ").title()
    return {
        "name": "models/" + model_id,
        "displayName": display,
        "supportedGenerationMethods": [
            "generateContent",
            "streamGenerateContent",
            "countTokens",
        ],
    }


class ScenarioState:
    def __init__(self, scenario: dict[str, Any]):
        self.scenario = scenario
        self.lock = threading.Lock()
        self.inference_index = 0

    def next_response(self) -> tuple[int, dict[str, Any]]:
        with self.lock:
            index = self.inference_index
            self.inference_index += 1
        responses = self.scenario.get("responses", [])
        if index < len(responses):
            entry = responses[index]
            if not isinstance(entry, dict):
                raise ValueError(f"scenario.responses[{index}] must be an object")
            return index, entry
        fallback = self.scenario.get("fallback", {})
        if isinstance(fallback, str):
            fallback = {"text": fallback}
        if not isinstance(fallback, dict):
            fallback = {}
        return index, fallback


class MockHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "agy-sandbox-mock/1"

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
        out: dict[str, str] = {}
        for key, value in self.headers.items():
            out[key] = "[REDACTED]" if key.lower() in REDACTED_HEADERS else value
        return out

    def append_log(self, entry: dict[str, Any]) -> None:
        line = json.dumps(entry, ensure_ascii=False) + "\n"
        with self.state.lock, open(self.log_path, "a", encoding="utf-8") as handle:
            handle.write(line)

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
        data = encode_json(payload)
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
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

    def write_event(
        self, payload: Any, prefix: str = SSE_DATA_PREFIX, suffix: str = "\r\n\r\n"
    ) -> None:
        self.wfile.write(
            (prefix + json.dumps(payload, ensure_ascii=False) + suffix).encode("utf-8")
        )
        self.wfile.flush()

    def do_GET(self) -> None:
        route_path = urllib.parse.urlsplit(self.path).path
        safe_path = redact_path_query(self.path)
        if route_path == "/healthz":
            body = {
                "ok": True,
                "backend": "mock",
                "inference_requests": self.state.inference_index,
            }
            self.send_json(body)
            return
        if route_path == "/v1beta/models" or route_path.startswith("/v1beta/models/"):
            self.append_log(
                {
                    "ts": time.time(),
                    "kind": "models",
                    "method": "GET",
                    "path": safe_path,
                    "headers": self.redacted_headers(),
                }
            )
            models = [str(m) for m in self.state.scenario.get("models", [])]
            if route_path == "/v1beta/models":
                self.send_json({"models": [model_entry(m) for m in models]})
                return
            requested = route_path[len("/v1beta/models/") :]
            if "/" not in requested and requested and requested in models:
                self.send_json(model_entry(requested))
            else:
                self.send_json(
                    {"error": {"code": 404, "message": "unknown model"}},
                    404,
                )
            return
        if route_path == "/v1/models":
            models = [str(m) for m in self.state.scenario.get("models", [])]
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
                        {"id": m, "object": "model", "owned_by": "agy-sandbox-mock"}
                        for m in models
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
        self.send_json(
            {"error": {"code": 404, "message": "not found"}}, 404
        )

    def do_POST(self) -> None:
        route_path = urllib.parse.urlsplit(self.path).path
        safe_path = redact_path_query(self.path)
        try:
            body = self.read_body()
        except ValueError as error:
            self.refuse_unreadable_body(safe_path, error)
            return
        match = MODEL_PATH.match(route_path)
        if match:
            model = match.group("model")
            method = match.group("method")
            models = [str(m) for m in self.state.scenario.get("models", [])]
            if model not in models:
                self.append_log(
                    {
                        "ts": time.time(),
                        "kind": "other",
                        "method": "POST",
                        "path": safe_path,
                        "model": model,
                        "headers": self.redacted_headers(),
                        "body": body,
                    }
                )
                self.send_json(
                    {"error": {"code": 404, "message": "unknown model"}},
                    404,
                )
                return
            if method == "countTokens":
                self.append_log(
                    {
                        "ts": time.time(),
                        "kind": "count_tokens",
                        "method": "POST",
                        "path": safe_path,
                        "model": model,
                        "headers": self.redacted_headers(),
                        "body": body,
                    }
                )
                self.send_json({"totalTokens": estimate_tokens(body)})
                return
            try:
                self.handle_genai_inference(model, method, body)
            except ValueError as error:
                self.handle_scenario_error("genai", model, body, error)
            return
        if route_path == "/v1/chat/completions":
            models = [str(m) for m in self.state.scenario.get("models", [])]
            model = body.get("model") if isinstance(body, dict) else None
            if model not in models:
                self.append_log(
                    {
                        "ts": time.time(),
                        "kind": "other",
                        "method": "POST",
                        "path": safe_path,
                        "model": model,
                        "headers": self.redacted_headers(),
                        "body": body,
                    }
                )
                self.send_json({"error": {"code": 404, "message": "unknown model"}}, 404)
                return
            try:
                self.handle_openai_inference(body)
            except ValueError as error:
                self.handle_scenario_error("openai", None, body, error)
            return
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
        self.send_json(
            {"error": {"code": 404, "message": "not found"}}, 404
        )

    def handle_scenario_error(
        self, protocol: str, model: str | None, body: Any, error: ValueError
    ) -> None:
        message = f"invalid scenario response: {error}"
        sys.stderr.write(f"scenario error: {message}\n")
        sys.stderr.flush()
        self.append_log(
            {
                "ts": time.time(),
                "kind": "error",
                "protocol": protocol,
                "method": "POST",
                "path": redact_path_query(self.path),
                "model": model,
                "headers": self.redacted_headers(),
                "body": body,
                "error": str(error),
            }
        )
        try:
            self.send_json(
                {"error": {"code": 500, "message": message}},
                500,
            )
        except OSError:
            self.close_connection = True

    def handle_genai_inference(self, model: str, method: str, body: Any) -> None:
        index, entry = self.state.next_response()
        parts = normalize_parts(entry, f"Mock response {index}.")
        finish_reason = str(entry.get("finishReason", "STOP"))
        response_id = f"mock-resp-{index}"
        prompt_tokens = estimate_tokens(body)
        reply_text = "".join(
            str(part.get("text", "")) for part in parts if isinstance(part, dict)
        )
        candidate_tokens = max(1, estimate_tokens(reply_text))
        usage = {
            "promptTokenCount": prompt_tokens,
            "candidatesTokenCount": candidate_tokens,
            "totalTokenCount": prompt_tokens + candidate_tokens,
        }
        response_kind = (
            "functionCall" if any("functionCall" in p for p in parts) else "text"
        )
        self.append_log(
            {
                "ts": time.time(),
                "kind": "inference",
                "protocol": "genai",
                "seq": index + 1,
                "method": "POST",
                "path": redact_path_query(self.path),
                "model": model,
                "headers": self.redacted_headers(),
                "body": body,
                "response_index": index,
                "response_kind": response_kind,
            }
        )
        if method == "generateContent":
            self.send_json(
                {
                    "candidates": [
                        {
                            "content": {"role": "model", "parts": parts},
                            "finishReason": finish_reason,
                            "index": 0,
                        }
                    ],
                    "usageMetadata": usage,
                    "modelVersion": model,
                    "responseId": response_id,
                }
            )
            return
        self.send_sse_headers()
        self.write_event(
            {
                "candidates": [
                    {
                        "content": {"role": "model", "parts": parts},
                        "index": 0,
                    }
                ],
                "modelVersion": model,
                "responseId": response_id,
            }
        )
        self.write_event(
            {
                "candidates": [
                    {
                        "content": {"role": "model", "parts": []},
                        "finishReason": finish_reason,
                        "index": 0,
                    }
                ],
                "usageMetadata": usage,
                "modelVersion": model,
                "responseId": response_id,
            }
        )

    @staticmethod
    def _openai_options(body: Any) -> tuple[str, bool]:
        model = "mock"
        stream = False
        if isinstance(body, dict):
            model = str(body.get("model") or model)
            stream = bool(body.get("stream"))
        return model, stream

    @staticmethod
    def _openai_parts(parts: list[Any], index: int) -> tuple[list[dict[str, Any]], str]:
        tool_calls: list[dict[str, Any]] = []
        texts: list[str] = []
        for part_index, part in enumerate(parts):
            if not isinstance(part, dict):
                continue
            if "functionCall" in part and isinstance(part["functionCall"], dict):
                call = part["functionCall"]
                tool_calls.append(
                    {
                        "id": f"call_mock_{index}_{part_index}",
                        "type": "function",
                        "function": {
                            "name": call.get("name", ""),
                            "arguments": json.dumps(
                                call.get("args", {}), ensure_ascii=False
                            ),
                        },
                    }
                )
            elif "text" in part:
                texts.append(str(part["text"]))
        return tool_calls, "".join(texts)

    @staticmethod
    def _openai_finish_reason(
        entry: dict[str, Any], tool_calls: list[dict[str, Any]]
    ) -> str:
        finish_reason = str(entry.get("finishReason", "STOP")).lower()
        if tool_calls:
            return "tool_calls"
        if finish_reason not in {"stop", "length", "content_filter"}:
            return "stop"
        return finish_reason

    @staticmethod
    def _openai_usage(body: Any, text: str) -> dict[str, int]:
        prompt_tokens = estimate_tokens(body)
        completion_tokens = max(1, estimate_tokens(text))
        return {
            "prompt_tokens": prompt_tokens,
            "completion_tokens": completion_tokens,
            "total_tokens": prompt_tokens + completion_tokens,
        }

    def _send_openai_completion(
        self,
        index: int,
        model: str,
        created: int,
        text: str,
        tool_calls: list[dict[str, Any]],
        finish_reason: str,
        usage: dict[str, int],
    ) -> None:
        message: dict[str, Any] = {"role": "assistant", "content": text}
        if tool_calls:
            message["tool_calls"] = tool_calls
        self.send_json(
            {
                "id": f"chatcmpl-mock-{index}",
                "object": "chat.completion",
                "created": created,
                "model": model,
                "choices": [
                    {"index": 0, "message": message, "finish_reason": finish_reason}
                ],
                "usage": usage,
            }
        )

    def _send_openai_stream(
        self,
        index: int,
        model: str,
        created: int,
        text: str,
        tool_calls: list[dict[str, Any]],
        finish_reason: str,
        usage: dict[str, int],
    ) -> None:
        self.send_sse_headers()
        delta: dict[str, Any] = {"role": "assistant"}
        if text:
            delta["content"] = text
        if tool_calls:
            delta["tool_calls"] = [
                {"index": i, **call} for i, call in enumerate(tool_calls)
            ]
        self.write_event(
            {
                "id": f"chatcmpl-mock-{index}",
                "object": "chat.completion.chunk",
                "created": created,
                "model": model,
                "choices": [{"index": 0, "delta": delta, "finish_reason": None}],
            },
            prefix=SSE_DATA_PREFIX,
            suffix="\n\n",
        )
        self.write_event(
            {
                "id": f"chatcmpl-mock-{index}",
                "object": "chat.completion.chunk",
                "created": created,
                "model": model,
                "choices": [{"index": 0, "delta": {}, "finish_reason": finish_reason}],
                "usage": usage,
            },
            prefix=SSE_DATA_PREFIX,
            suffix="\n\n",
        )
        self.wfile.write(b"data: [DONE]\n\n")
        self.wfile.flush()

    def handle_openai_inference(self, body: Any) -> None:
        index, entry = self.state.next_response()
        parts = normalize_parts(entry, f"Mock response {index}.")
        model, stream = self._openai_options(body)
        tool_calls, text = self._openai_parts(parts, index)
        finish_reason = self._openai_finish_reason(entry, tool_calls)
        usage = self._openai_usage(body, text)
        response_kind = "functionCall" if tool_calls else "text"
        self.append_log(
            {
                "ts": time.time(),
                "kind": "inference",
                "protocol": "openai",
                "seq": index + 1,
                "method": "POST",
                "path": redact_path_query(self.path),
                "model": model,
                "headers": self.redacted_headers(),
                "body": body,
                "response_index": index,
                "response_kind": response_kind,
            }
        )
        created = int(time.time())
        if stream:
            self._send_openai_stream(
                index, model, created, text, tool_calls, finish_reason, usage
            )
        else:
            self._send_openai_completion(
                index, model, created, text, tool_calls, finish_reason, usage
            )


class MockServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True

    def __init__(
        self,
        server_address: tuple[str, int],
        handler: type[BaseHTTPRequestHandler],
        state: ScenarioState,
        log_path: str,
    ):
        super().__init__(server_address, handler)
        self.state = state
        self.log_path = log_path


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Deterministic mock gateway for agy-sandbox"
    )
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8787)
    parser.add_argument("--log", required=True)
    parser.add_argument("--scenario", required=True)
    parser.add_argument(
        "--model",
        action="append",
        default=[],
        help="Extra model id to advertise (repeatable)",
    )
    args = parser.parse_args(argv)
    scenario = load_scenario(args.scenario)
    models = [str(m) for m in scenario.get("models", [])]
    for model in args.model:
        if model and model not in models:
            models.append(model)
    scenario["models"] = models
    state = ScenarioState(scenario)
    server = MockServer((args.host, args.port), MockHandler, state, args.log)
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
