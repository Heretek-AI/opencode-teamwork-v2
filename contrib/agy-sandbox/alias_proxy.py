#!/usr/bin/env python3
"""Recording model-alias proxy for the agy-sandbox magpie profile.

agy's gateway mode sends model ids straight through in the URL:
  POST /v1beta/models/<model>:streamGenerateContent?alt=sse

This proxy maps one or more agy-side model ids (e.g. the recognised builtin
`gemini-4-neon`) onto magpie model ids (e.g. a routing group
`group/agy-teamwork`), swaps in the magpie bearer key, streams the SSE
response back unchanged, and records each request as JSONL so the trace
bundle still contains the exact prompt/tool payloads.
"""

from __future__ import annotations

import argparse
import http.client
import json
import os
import re
import signal
import sys
import tempfile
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

MODEL_PATH = re.compile(
    r"^(?P<prefix>/v1beta/models/)(?P<model>[^:/?#]+)(?P<rest>(?::[^/?#]+)?(?:[/?#].*)?)$"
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
# Hop-by-hop / framing headers are reconstructed from the decoded body instead
# of forwarded verbatim.
SKIP_FORWARD_HEADERS = REDACTED_HEADERS | {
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
MAX_CHUNKED_BODY_BYTES = 64 * 1024 * 1024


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
        self.seq = 0
        self.pending_logs: dict[int, dict[str, Any]] = {}
        self.log_records: dict[int, dict[str, Any]] = {}

    def next_seq(self) -> int:
        with self.lock:
            self.seq += 1
            return self.seq

    def _write_line_locked(self, entry: dict[str, Any]) -> None:
        line = json.dumps(entry, ensure_ascii=False) + "\n"
        with open(self.log_path, "a", encoding="utf-8") as handle:
            handle.write(line)

    def rewrite_log_locked(self) -> None:
        if not self.log_records:
            return
        data = "".join(
            json.dumps(entry, ensure_ascii=False) + "\n"
            for entry in self.log_records.values()
        )
        directory = os.path.dirname(os.path.abspath(self.log_path)) or "."
        fd, tmp_path = tempfile.mkstemp(
            prefix=f".{os.path.basename(self.log_path)}.tmp.", dir=directory
        )
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                handle.write(data)
            os.replace(tmp_path, self.log_path)
        except BaseException:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass
            raise

    def register_pending_log(self, entry: dict[str, Any]) -> None:
        # Persist the request record immediately so an in-flight request (for
        # example one still waiting on a slow upstream when the trace bundle is
        # sealed after an agy timeout) is already present in the JSONL log.
        with self.lock:
            self.pending_logs[entry["seq"]] = entry
            self.log_records[entry["seq"]] = entry
            self._write_line_locked(entry)

    def update_pending_log(self, entry: dict[str, Any], **fields: Any) -> None:
        with self.lock:
            target = self.pending_logs.get(entry["seq"])
            if target is None:
                target = self.log_records.get(entry["seq"])
            if target is not None:
                target.update(fields)
            if entry is not target:
                entry.update(fields)

    def finish_pending_log(self, entry: dict[str, Any]) -> None:
        with self.lock:
            pending = self.pending_logs.pop(entry["seq"], None)
            target = (
                pending if pending is not None else self.log_records.get(entry["seq"])
            )
            if target is not None:
                self.log_records[entry["seq"]] = target
                self.rewrite_log_locked()

    def flush_pending_logs(self) -> None:
        with self.lock:
            if not self.pending_logs:
                return
            self.pending_logs.clear()
            self.rewrite_log_locked()

    def append_log_locked(self, entry: dict[str, Any]) -> None:
        seq = entry.get("seq")
        if isinstance(seq, int) and seq not in self.log_records:
            self.log_records[seq] = entry
        self._write_line_locked(entry)


class ProxyHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "agy-sandbox-alias-proxy/1"

    def log_message(self, fmt: str, *args: Any) -> None:
        message = fmt % args if args else fmt
        sys.stderr.write("%s %s\n" % (self.address_string(), redact_log_line(message)))

    @property
    def state(self) -> ProxyState:
        return self.server.state  # type: ignore[attr-defined]

    def _read_chunked_body(self) -> bytes:
        chunks: list[bytes] = []
        total = 0
        while True:
            size_line = self.rfile.readline(8192)
            if not size_line:
                raise ValueError("truncated chunked request body")
            if not size_line.endswith(b"\n"):
                raise ValueError("chunk size line too long")
            size_token = size_line.strip().split(b";", 1)[0].strip()
            if not size_token:
                raise ValueError("empty chunk size")
            try:
                size = int(size_token, 16)
            except ValueError as error:
                raise ValueError(f"invalid chunk size: {size_token!r}") from error
            if size < 0:
                raise ValueError("negative chunk size")
            if size == 0:
                while True:
                    trailer = self.rfile.readline(8192)
                    if trailer == b"":
                        raise ValueError("truncated chunked request trailer")
                    if not trailer.endswith(b"\n"):
                        raise ValueError("chunked request trailer line too long")
                    if trailer in {b"\r\n", b"\n"}:
                        break
                break
            total += size
            if total > MAX_CHUNKED_BODY_BYTES:
                raise ValueError("chunked request body too large")
            chunk = self.rfile.read(size)
            if len(chunk) != size:
                raise ValueError("truncated chunk data")
            chunks.append(chunk)
            delimiter = self.rfile.read(2)
            if delimiter != b"\r\n":
                raise ValueError("missing CRLF after chunk data")
        return b"".join(chunks)

    def read_body(self) -> bytes:
        transfer_encoding = self.headers.get("Transfer-Encoding")
        if transfer_encoding:
            codings = [
                token.strip().lower()
                for token in transfer_encoding.split(",")
                if token.strip()
            ]
            if codings != ["chunked"]:
                raise ValueError(f"unsupported Transfer-Encoding: {transfer_encoding}")
            return self._read_chunked_body()
        raw_length = self.headers.get("Content-Length")
        if raw_length is None or raw_length == "":
            return b""
        try:
            length = int(raw_length)
        except ValueError as error:
            raise ValueError(f"invalid Content-Length: {raw_length}") from error
        if length < 0:
            raise ValueError(f"negative Content-Length: {raw_length}")
        return self.rfile.read(length) if length > 0 else b""

    def redacted_headers(self) -> dict[str, str]:
        out: dict[str, str] = {}
        for key, value in self.headers.items():
            out[key] = "[REDACTED]" if key.lower() in REDACTED_HEADERS else value
        return out

    def append_log(self, entry: dict[str, Any]) -> None:
        with self.state.lock:
            self.state.append_log_locked(entry)

    def send_json(self, payload: Any, status: int = 200) -> None:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def mapped_path(self) -> tuple[str, str | None, str | None]:
        match = MODEL_PATH.match(self.path)
        if not match:
            return self.path, None, None
        original_model = match.group("model")
        mapped_model = self.state.model_map.get(original_model, original_model)
        path = match.group("prefix") + mapped_model + match.group("rest")
        return path, original_model, mapped_model

    def do_GET(self) -> None:
        if self.path == "/healthz":
            self.send_json(
                {
                    "ok": True,
                    "backend": "magpie",
                    "proxy_requests": self.state.seq,
                }
            )
            return
        self.forward("GET", b"")

    def do_POST(self) -> None:
        try:
            body = self.read_body()
        except ValueError as error:
            self.close_connection = True
            self.send_json(
                {"error": {"code": 400, "message": f"invalid request body: {error}"}},
                400,
            )
            return
        self.forward("POST", body)

    def forward(self, method: str, body: bytes) -> None:
        mapped_path, original_model, mapped_model = self.mapped_path()
        seq = self.state.next_seq()
        parsed_body: Any = None
        if body:
            try:
                parsed_body = json.loads(body.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError):
                parsed_body = {"_raw": body.decode("utf-8", "replace")}
        headers: dict[str, str] = {}
        for key, value in self.headers.items():
            if key.lower() in SKIP_FORWARD_HEADERS:
                continue
            headers[key] = value
        if self.state.upstream_key:
            headers["Authorization"] = f"Bearer {self.state.upstream_key}"
        headers["Accept-Encoding"] = "identity"
        upstream_path = self.state.base_path + mapped_path
        log_entry: dict[str, Any] = {
            "ts": time.time(),
            "seq": seq,
            "method": method,
            "path": redact_path_query(self.path),
            "upstream_path": redact_path_query(upstream_path),
            "original_model": original_model,
            "mapped_model": mapped_model,
            "headers": self.redacted_headers(),
            "body": parsed_body,
        }
        self.state.register_pending_log(log_entry)
        conn: http.client.HTTPConnection | None = None
        headers_sent = False
        try:
            if self.state.scheme == "https":
                conn = http.client.HTTPSConnection(
                    self.state.host, self.state.port, timeout=600
                )
            else:
                conn = http.client.HTTPConnection(
                    self.state.host, self.state.port, timeout=600
                )
            conn.request(
                method, upstream_path, body=body if body else None, headers=headers
            )
            response = conn.getresponse()
            status = response.status
            content_type = response.getheader("Content-Type") or ""
            media_type = content_type.split(";", 1)[0].strip().lower()
            self.state.update_pending_log(log_entry, upstream_status=status)
            if media_type == "text/event-stream":
                headers_sent = True
                self.send_response(status)
                for key, value in response.getheaders():
                    lower = key.lower()
                    if lower in {"transfer-encoding", "content-length", "connection"}:
                        continue
                    self.send_header(key, value)
                self.send_header("Connection", "close")
                self.close_connection = True
                self.end_headers()
                self.wfile.flush()
                while True:
                    # read1 returns whatever upstream bytes are available now
                    # instead of blocking until a full read buffer accumulates.
                    chunk = response.read1(65536)
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    self.wfile.flush()
            else:
                data = response.read()
                headers_sent = True
                self.send_response(status)
                for key, value in response.getheaders():
                    lower = key.lower()
                    if lower in {"transfer-encoding", "content-length", "connection"}:
                        continue
                    self.send_header(key, value)
                self.send_header("Content-Length", str(len(data)))
                self.send_header("Connection", "close")
                self.close_connection = True
                self.end_headers()
                self.wfile.write(data)
        except Exception as error:  # noqa: BLE001 - request failure must surface as 502 before headers
            self.state.update_pending_log(log_entry, error=str(error))
            if not headers_sent:
                try:
                    self.send_json(
                        {
                            "error": {
                                "code": 502,
                                "message": f"alias proxy upstream error: {error}",
                            }
                        },
                        502,
                    )
                except OSError:
                    pass
            else:
                self.close_connection = True
        finally:
            if conn is not None:
                conn.close()
            self.state.finish_pending_log(log_entry)


class ProxyServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True

    def __init__(
        self,
        server_address: tuple[str, int],
        handler: type[BaseHTTPRequestHandler],
        state: ProxyState,
    ):
        super().__init__(server_address, handler)
        self.state = state

    def shutdown(self) -> None:
        super().shutdown()
        self.state.flush_pending_logs()

    def server_close(self) -> None:
        try:
            self.state.flush_pending_logs()
        finally:
            super().server_close()


def parse_map(values: list[str]) -> dict[str, str]:
    mapping: dict[str, str] = {}
    for value in values:
        if "=" not in value:
            raise ValueError(f"--map must be AGY_MODEL=MAGPIE_MODEL, got {value!r}")
        left, right = value.split("=", 1)
        if not left or not right:
            raise ValueError(f"--map must have non-empty sides, got {value!r}")
        mapping[left] = right
    return mapping


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Alias/recording proxy for the agy-sandbox magpie profile"
    )
    parser.add_argument("--listen-host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8787)
    parser.add_argument("--upstream", required=True)
    parser.add_argument(
        "--map",
        action="append",
        default=[],
        help="AGY_MODEL=UPSTREAM_MODEL (repeatable)",
    )
    parser.add_argument(
        "--upstream-key-stdin",
        action="store_true",
        help=(
            "read the upstream bearer key from the first stdin line "
            "(keeps secrets out of argv/environ)"
        ),
    )
    parser.add_argument("--log", required=True)
    args = parser.parse_args(argv)
    upstream_key = ""
    if args.upstream_key_stdin:
        upstream_key = sys.stdin.readline().rstrip("\r\n")
    state = ProxyState(args.upstream, parse_map(args.map), upstream_key, args.log)
    server = ProxyServer((args.listen_host, args.port), ProxyHandler, state)
    actual_port = server.server_address[1]
    print(f"PROXY_LISTENING {actual_port}", flush=True)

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
