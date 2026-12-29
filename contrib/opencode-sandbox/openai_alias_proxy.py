#!/usr/bin/env python3
"""Recording OpenAI-compatible alias proxy for the opencode-sandbox magpie profile.

OpenCode posts JSON bodies with a top-level `model` field to
`/v1/chat/completions`. This proxy maps the sandbox model id to a host Magpie
group/model, injects the Magpie bearer key read from stdin (never argv or
environment), relays JSON/SSE responses, and records each request's pending and
completed entries as redacted JSONL for the scenario bundle.
"""

from __future__ import annotations

import argparse
import http.client
import json
import os
import signal
import sys
import threading
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

from redaction import redact_log_line, redact_path_query
from request_log import existing_max_seq
from sandbox_paths import resolve_within

LOG_ROOT_ENV = "OPENCODE_SANDBOX_LOG_ROOT"
DEFAULT_LOG_ROOT = "/sandbox/home/model"
MAX_BODY_BYTES = 64 * 1024 * 1024
CREDENTIAL_HEADERS = {
    "authorization",
    "proxy-authorization",
    "x-api-key",
    "x-goog-api-key",
    "api-key",
    "cookie",
    "set-cookie",
}
HOP_BY_HOP_HEADERS = {
    "host",
    "content-length",
    "connection",
    "accept-encoding",
    "transfer-encoding",
    "te",
    "trailer",
    "keep-alive",
    "upgrade",
    "proxy-connection",
}


def clean_upstream_path(path: str) -> str:
    """Validate/encode the client-derived upstream path (reject dot segments)."""
    split = urllib.parse.urlsplit(path)
    if not split.path.startswith("/"):
        raise ValueError("upstream path must be absolute")
    decoded = urllib.parse.unquote(split.path)
    if any(segment in {".", ".."} for segment in decoded.split("/")):
        raise ValueError("upstream path must not contain dot segments")
    encoded = urllib.parse.quote(decoded, safe="/:@!$&'()*+,;=-._~")
    return f"{encoded}?{split.query}" if split.query else encoded


def parse_model_map(values: list[str]) -> dict[str, str]:
    mapping: dict[str, str] = {}
    for value in values:
        if "=" not in value:
            raise ValueError(
                f"--map must be SANDBOX_MODEL=UPSTREAM_MODEL, got {value!r}"
            )
        source, target = value.split("=", 1)
        if not source or not target:
            raise ValueError(f"--map must have non-empty sides, got {value!r}")
        mapping[source] = target
    return mapping


class ProxyState:
    def __init__(
        self, upstream: str, model_map: dict[str, str], upstream_key: str, log_path: str
    ):
        parsed = urllib.parse.urlparse(upstream)
        if parsed.scheme not in {"http", "https"} or not parsed.hostname:
            raise ValueError(f"invalid upstream URL: {upstream}")
        self.scheme = parsed.scheme
        self.host = parsed.hostname
        self.port = parsed.port or (443 if parsed.scheme == "https" else 80)
        self.base_path = parsed.path.rstrip("/")
        self.model_map = model_map
        self.upstream_key = upstream_key
        self.log_path = log_path
        self.lock = threading.Lock()
        self.seq = existing_max_seq(log_path)

    def next_seq(self) -> int:
        with self.lock:
            self.seq += 1
            return self.seq

    def append_log(self, entry: dict[str, Any]) -> None:
        line = json.dumps(entry, ensure_ascii=False) + "\n"
        with self.lock, open(self.log_path, "a", encoding="utf-8") as handle:
            handle.write(line)


class ProxyHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "opencode-sandbox-alias-proxy/1"

    def log_message(self, fmt: str, *args: Any) -> None:
        message = fmt % args if args else fmt
        sys.stderr.write("%s %s\n" % (self.address_string(), redact_log_line(message)))

    @property
    def state(self) -> ProxyState:
        return self.server.state  # type: ignore[attr-defined]

    def _header_map(self) -> dict[str, str]:
        return {key.lower(): value for key, value in self.headers.items()}

    def _logged_headers(self) -> dict[str, str]:
        return {
            key: ("[REDACTED]" if key.lower() in CREDENTIAL_HEADERS else value)
            for key, value in self.headers.items()
        }

    def _chunk_size(self) -> int:
        line = self.rfile.readline(8192)
        if not line or not line.endswith(b"\n"):
            raise ValueError("bad chunk size line")
        token = line.strip().split(b";", 1)[0].strip()
        try:
            size = int(token, 16)
        except ValueError as error:
            raise ValueError(f"bad chunk size: {token!r}") from error
        if size < 0:
            raise ValueError("negative chunk size")
        return size

    def _chunk_trailers(self) -> None:
        while True:
            trailer = self.rfile.readline(8192)
            if trailer in {b"\r\n", b"\n"}:
                return
            if not trailer or not trailer.endswith(b"\n"):
                raise ValueError("bad chunk trailer")

    def _chunk_data(self, size: int) -> bytes:
        data = self.rfile.read(size)
        if len(data) != size or self.rfile.read(2) != b"\r\n":
            raise ValueError("truncated chunk")
        return data

    def _chunked_body(self) -> bytes:
        chunks: list[bytes] = []
        total = 0
        while True:
            size = self._chunk_size()
            if size == 0:
                self._chunk_trailers()
                return b"".join(chunks)
            total += size
            if total > MAX_BODY_BYTES:
                raise ValueError("request body too large")
            chunks.append(self._chunk_data(size))

    def _read_request_body(self) -> bytes:
        encoding = self.headers.get("Transfer-Encoding")
        if encoding:
            if encoding.strip().lower() != "chunked":
                raise ValueError(f"unsupported Transfer-Encoding: {encoding}")
            return self._chunked_body()
        length_header = self.headers.get("Content-Length")
        if not length_header:
            return b""
        try:
            length = int(length_header)
        except ValueError as error:
            raise ValueError(f"bad Content-Length: {length_header}") from error
        if length < 0 or length > MAX_BODY_BYTES:
            raise ValueError("invalid Content-Length")
        return self.rfile.read(length) if length else b""

    def _send_json(self, payload: Any, status: int = 200) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _rewrite_body(self, body: bytes) -> tuple[bytes, Any, str | None, str | None]:
        if not body:
            return body, None, None, None
        try:
            parsed = json.loads(body.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            return body, {"_raw": body.decode("utf-8", "replace")}, None, None
        if not isinstance(parsed, dict) or not isinstance(parsed.get("model"), str):
            return body, parsed, None, None
        original = str(parsed["model"])
        mapped = self.state.model_map.get(original, original)
        if mapped == original:
            return body, parsed, original, mapped
        rewritten = dict(parsed)
        rewritten["model"] = mapped
        return (
            json.dumps(rewritten, ensure_ascii=False).encode("utf-8"),
            parsed,
            original,
            mapped,
        )

    def _upstream_headers(self) -> dict[str, str]:
        headers = {
            key: value
            for key, value in self.headers.items()
            if key.lower() not in CREDENTIAL_HEADERS
            and key.lower() not in HOP_BY_HOP_HEADERS
        }
        if self.state.upstream_key:
            headers["Authorization"] = f"Bearer {self.state.upstream_key}"
        headers["Accept-Encoding"] = "identity"
        return headers

    def _open_upstream(self) -> http.client.HTTPConnection:
        if self.state.scheme == "https":
            return http.client.HTTPSConnection(
                self.state.host, self.state.port, timeout=600
            )
        return http.client.HTTPConnection(self.state.host, self.state.port, timeout=600)

    def _start_response(self, response: http.client.HTTPResponse) -> None:
        self.send_response(response.status)
        for key, value in response.getheaders():
            if key.lower() not in {"transfer-encoding", "content-length", "connection"}:
                self.send_header(key, value)

    def _send_complete(self, response: http.client.HTTPResponse, data: bytes) -> None:
        self._start_response(response)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Connection", "close")
        self.close_connection = True
        self.end_headers()
        self.wfile.write(data)

    def _send_stream(self, response: http.client.HTTPResponse) -> None:
        self._start_response(response)
        self.send_header("Connection", "close")
        self.close_connection = True
        self.end_headers()
        self.wfile.flush()
        while True:
            chunk = response.read1(65536)
            if not chunk:
                return
            self.wfile.write(chunk)
            self.wfile.flush()

    def _forward(self, method: str, body: bytes) -> None:
        try:
            upstream_path = self.state.base_path + clean_upstream_path(self.path)
        except ValueError as error:
            self._send_json(
                {"error": {"code": 400, "message": f"invalid upstream path: {error}"}},
                400,
            )
            return
        upstream_body, logged_body, original_model, mapped_model = self._rewrite_body(
            body
        )
        seq = self.state.next_seq()
        started = time.monotonic()
        entry: dict[str, Any] = {
            "ts": time.time(),
            "seq": seq,
            "phase": "pending",
            "method": method,
            "path": redact_path_query(self.path),
            "upstream_path": redact_path_query(upstream_path),
            "original_model": original_model,
            "mapped_model": mapped_model,
            "headers": self._logged_headers(),
            "body": logged_body,
        }
        # Persist the pending request before waiting on upstream so timeout
        # snapshots include the in-flight request, then append its completion.
        self.state.append_log(entry)
        connection: http.client.HTTPConnection | None = None
        headers_sent = False
        try:
            connection = self._open_upstream()
            connection.request(
                method,
                upstream_path,
                body=upstream_body if upstream_body else None,
                headers=self._upstream_headers(),
            )
            response = connection.getresponse()
            entry["upstream_status"] = response.status
            content_type = (
                (response.getheader("Content-Type") or "")
                .split(";", 1)[0]
                .strip()
                .lower()
            )
            if content_type == "text/event-stream":
                headers_sent = True
                self._send_stream(response)
            else:
                data = response.read()
                headers_sent = True
                self._send_complete(response, data)
        except Exception as error:  # noqa: BLE001 - request failure must surface cleanly
            safe_error = redact_log_line(str(error))
            entry["error"] = safe_error
            if not headers_sent:
                try:
                    self._send_json(
                        {
                            "error": {
                                "code": 502,
                                "message": f"alias proxy upstream error: {safe_error}",
                            }
                        },
                        502,
                    )
                except OSError:
                    pass
            else:
                self.close_connection = True
        finally:
            if connection is not None:
                connection.close()
            if not headers_sent:
                self.close_connection = True
            entry["phase"] = "completed"
            entry["duration_ms"] = int((time.monotonic() - started) * 1000)
            self.state.append_log(entry)

    def do_GET(self) -> None:
        route_path = urllib.parse.urlsplit(self.path).path
        if route_path == "/healthz":
            self._send_json(
                {"ok": True, "backend": "magpie", "proxy_requests": self.state.seq}
            )
            return
        self._forward("GET", b"")

    def do_POST(self) -> None:
        try:
            body = self._read_request_body()
        except ValueError as error:
            self.close_connection = True
            self._send_json(
                {"error": {"code": 400, "message": f"invalid request body: {error}"}},
                400,
            )
            return
        self._forward("POST", body)


class ProxyServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True

    def __init__(
        self,
        address: tuple[str, int],
        handler: type[BaseHTTPRequestHandler],
        state: ProxyState,
    ):
        super().__init__(address, handler)
        self.state = state


def resolve_log_path(raw_path: str) -> str:
    root = os.environ.get(LOG_ROOT_ENV)
    if root is None:
        return os.path.realpath(raw_path)
    return resolve_within(raw_path, root, "log path")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="OpenAI alias/recording proxy for the opencode-sandbox magpie profile"
    )
    parser.add_argument("--listen-host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8787)
    parser.add_argument("--upstream", required=True)
    parser.add_argument(
        "--map",
        action="append",
        default=[],
        help="SANDBOX_MODEL=UPSTREAM_MODEL (repeatable)",
    )
    parser.add_argument(
        "--upstream-key-stdin",
        action="store_true",
        help="read the upstream bearer key from the first stdin line (keeps secrets out of argv/environ)",
    )
    parser.add_argument("--log", required=True)
    args = parser.parse_args(argv)
    upstream_key = (
        sys.stdin.readline().rstrip("\r\n") if args.upstream_key_stdin else ""
    )
    log_path = resolve_log_path(args.log)
    state = ProxyState(args.upstream, parse_model_map(args.map), upstream_key, log_path)
    server = ProxyServer((args.listen_host, args.port), ProxyHandler, state)
    print(f"PROXY_LISTENING {server.server_address[1]}", flush=True)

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
