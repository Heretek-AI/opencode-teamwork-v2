#!/usr/bin/env python3
"""Recording OpenAI-compatible model-alias proxy for the opencode-sandbox magpie profile.

OpenCode's OpenAI-compatible provider posts JSON bodies with a top-level
`model` field:
  POST /v1/chat/completions   {"model": "mock-swarm", ...}

This proxy rewrites the JSON body `model` from the sandbox model id to the
host Magpie group/model, swaps in the Magpie bearer key (read from stdin so
it never appears in argv or the environment), streams SSE responses back
unchanged with prompt first-byte delivery, and records each request as
JSONL so every scenario bundle can include the exact prompt/tool payloads.
"""

from __future__ import annotations

import argparse
import http.client
import json
import os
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
from sandbox_paths import resolve_within

LOG_ROOT_ENV = "OPENCODE_SANDBOX_LOG_ROOT"
DEFAULT_LOG_ROOT = "/sandbox/home/model"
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


def sanitize_upstream_path(path: str) -> str:
    """Validate and percent-encode the client-derived upstream request path."""
    parsed = urllib.parse.urlsplit(path)
    if not parsed.path.startswith("/"):
        raise ValueError("upstream path must be absolute")
    decoded_path = urllib.parse.unquote(parsed.path)
    if any(segment in {".", ".."} for segment in decoded_path.split("/")):
        raise ValueError("upstream path must not contain dot segments")
    encoded_path = urllib.parse.quote(decoded_path, safe="/:@!$&'()*+,;=-._~")
    if parsed.query:
        return f"{encoded_path}?{parsed.query}"
    return encoded_path


class ProxyState:
    def __init__(
        self,
        upstream: str,
        model_map: dict[str, str],
        upstream_key: str,
        log_path: str,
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
        self.log_last_seq: int | None = None
        self.log_last_span: tuple[int, int] | None = None
        self._load_existing_log()

    @property
    def _replace_journal_path(self) -> str:
        return f"{self.log_path}.replace-journal"

    @staticmethod
    def _sync_handle(handle: Any) -> None:
        flush = getattr(handle, "flush", None)
        if callable(flush):
            flush()
        fileno = getattr(handle, "fileno", None)
        if callable(fileno):
            try:
                os.fsync(fileno())
            except OSError:
                pass

    @staticmethod
    def _fsync_directory(directory: str) -> None:
        try:
            fd = os.open(directory, os.O_RDONLY)
        except OSError:
            return
        try:
            try:
                os.fsync(fd)
            except OSError:
                pass
        finally:
            os.close(fd)

    def _discard_replace_journal(self) -> None:
        try:
            os.unlink(self._replace_journal_path)
        except OSError:
            return
        self._fsync_directory(
            os.path.dirname(os.path.abspath(self._replace_journal_path))
        )

    def _write_replace_journal(
        self, seq: int, start: int, end: int, data: bytes, original: bytes = b""
    ) -> None:
        header = (
            json.dumps(
                {
                    "seq": seq,
                    "start": start,
                    "end": end,
                    "length": len(data),
                    "original_length": len(original),
                },
                separators=(",", ":"),
            )
            + "\n"
        ).encode("utf-8")
        with open(self._replace_journal_path, "wb") as handle:
            handle.write(header)
            handle.write(data)
            handle.write(original)
            self._sync_handle(handle)
        self._fsync_directory(
            os.path.dirname(os.path.abspath(self._replace_journal_path))
        )

    def _recover_replace_journal(self) -> None:
        # A leftover journal means an in-place replacement was interrupted
        # after the journal was synced but before it was discarded. The
        # journal payload is the complete intended line, so re-applying it
        # (truncate at the recorded span start, rewrite, sync) restores a
        # whole record instead of a torn tail. A journal that does not
        # parse is stale and discarded without touching the log. Replay is
        # also refused unless the log tail at the recorded span is still a
        # prefix of the intended line or of the original line captured in
        # the journal: a retained journal whose discard failed after a
        # successful rollback must not replay over records appended since.
        try:
            with open(self._replace_journal_path, "rb") as handle:
                raw = handle.read()
        except OSError:
            return
        header_line, sep, rest = raw.partition(b"\n")
        start = end = length = -1
        payload = original = b""
        try:
            meta = json.loads(header_line.decode("utf-8"))
            if not isinstance(meta, dict) or not sep:
                raise ValueError("bad replace journal")
            for key in ("seq", "start", "end", "length", "original_length"):
                value = meta.get(key)
                if not isinstance(value, int) or isinstance(value, bool) or value < 0:
                    raise ValueError("bad replace journal field")
            start = meta["start"]
            end = meta["end"]
            length = meta["length"]
            original_length = meta["original_length"]
            if (
                end < start
                or original_length != end - start
                or len(rest) != length + original_length
            ):
                raise ValueError("bad replace journal span")
            payload = rest[:length]
            original = rest[length:]
        except ValueError:
            self._discard_replace_journal()
            return
        try:
            size = os.path.getsize(self.log_path)
        except OSError:
            self._discard_replace_journal()
            return
        if size < start or size > max(end, start + length):
            self._discard_replace_journal()
            return
        with open(self.log_path, "r+b") as handle:
            handle.seek(start)
            tail = handle.read()
            if tail != original[: len(tail)] and tail != payload[: len(tail)]:
                self._discard_replace_journal()
                return
            handle.seek(start)
            handle.truncate(start)
            handle.write(payload)
            self._sync_handle(handle)
        self._discard_replace_journal()

    def _replace_last_line_locked(
        self, seq: int, start: int, end: int, data: bytes
    ) -> None:
        # Bounded in-place replacement of the last line, made failure-safe:
        # the replacement is journaled (and synced) before the log is
        # touched; if the in-place write then fails, the original line
        # bytes (captured first) are restored and the journal discarded,
        # so the record saved by register_pending_log survives unless the
        # replacement completes. If restoring also fails, the journal is
        # kept so the next startup recovers a complete (new) record.
        with open(self.log_path, "r+b") as handle:
            handle.seek(start)
            original = handle.read(end - start)
        if len(original) != end - start:
            raise OSError(f"log record at {start} changed before replacement")
        self._write_replace_journal(seq, start, end, data, original)
        try:
            with open(self.log_path, "r+b") as handle:
                handle.seek(start)
                handle.truncate(start)
                handle.write(data)
                self._sync_handle(handle)
        except BaseException:
            restored = False
            try:
                with open(self.log_path, "r+b") as handle:
                    handle.seek(start)
                    handle.truncate(start)
                    handle.write(original)
                    self._sync_handle(handle)
                restored = True
            except OSError:
                restored = False
            if restored:
                self._discard_replace_journal()
            raise
        self._discard_replace_journal()

    def _load_existing_log(self) -> None:
        """Preserve history on workspace re-open and continue seq numbering."""
        self._recover_replace_journal()
        try:
            with open(self.log_path, "rb") as handle:
                for raw in handle:
                    try:
                        entry = json.loads(raw.decode("utf-8"))
                    except (UnicodeDecodeError, json.JSONDecodeError):
                        continue
                    if not isinstance(entry, dict):
                        continue
                    seq = entry.get("seq")
                    if (
                        isinstance(seq, int)
                        and not isinstance(seq, bool)
                        and seq > self.seq
                    ):
                        self.seq = seq
        except FileNotFoundError:
            return

    def next_seq(self) -> int:
        with self.lock:
            self.seq += 1
            return self.seq

    def _append_entry_locked(self, entry: dict[str, Any]) -> None:
        data = self._encode_entry(entry)
        try:
            start = os.path.getsize(self.log_path)
        except OSError:
            start = 0
        with open(self.log_path, "ab") as handle:
            handle.write(data)
        seq = entry.get("seq")
        if isinstance(seq, int) and not isinstance(seq, bool):
            self.log_last_seq = seq
            self.log_last_span = (start, start + len(data))

    @staticmethod
    def _entry_seq(raw: bytes) -> Any:
        try:
            parsed = json.loads(raw.decode("utf-8"))
        except ValueError:
            return None
        return parsed.get("seq") if isinstance(parsed, dict) else None

    @staticmethod
    def _encode_entry(entry: dict[str, Any]) -> bytes:
        return (json.dumps(entry, ensure_ascii=False) + "\n").encode("utf-8")

    def _copy_rewritten_entries(
        self,
        out: Any,
        updates: dict[int, dict[str, Any]],
    ) -> None:
        seen: set[int] = set()
        try:
            inp = open(self.log_path, "rb")
        except FileNotFoundError:
            inp = None
        if inp is not None:
            with inp:
                for raw in inp:
                    seq = self._entry_seq(raw)
                    if (
                        isinstance(seq, int)
                        and not isinstance(seq, bool)
                        and seq in updates
                    ):
                        raw = self._encode_entry(updates[seq])
                        seen.add(seq)
                    out.write(raw)
        for seq, entry in updates.items():
            if seq not in seen:
                out.write(self._encode_entry(entry))

    def _rewrite_entries_locked(self, updates: dict[int, dict[str, Any]]) -> None:
        directory = os.path.dirname(os.path.abspath(self.log_path)) or "."
        fd, tmp_path = tempfile.mkstemp(
            prefix=f".{os.path.basename(self.log_path)}.tmp.", dir=directory
        )
        try:
            with os.fdopen(fd, "wb") as out:
                self._copy_rewritten_entries(out, updates)
            os.replace(tmp_path, self.log_path)
        except BaseException:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass
            raise
        self.log_last_seq = None
        self.log_last_span = None

    def _replace_entry_locked(self, entry: dict[str, Any]) -> None:
        seq = entry.get("seq")
        if not isinstance(seq, int) or isinstance(seq, bool):
            self._append_entry_locked(entry)
            return
        # Fast path: the record is the last line (normal sequential case):
        # rewrite only that line in place, O(record), not O(history).
        if self.log_last_seq == seq and self.log_last_span is not None:
            start, end = self.log_last_span
            try:
                size = os.path.getsize(self.log_path)
            except OSError:
                size = -1
            if size == end:
                data = (json.dumps(entry, ensure_ascii=False) + "\n").encode("utf-8")
                self._replace_last_line_locked(seq, start, end, data)
                self.log_last_seq = seq
                self.log_last_span = (start, start + len(data))
                return
        self._rewrite_entries_locked({seq: entry})

    def register_pending_log(self, entry: dict[str, Any]) -> None:
        # Persist the request record immediately so an in-flight request (for
        # example one still waiting on a slow upstream when the trace bundle is
        # sealed after a scenario timeout) is already present in the JSONL log.
        with self.lock:
            self.pending_logs[entry["seq"]] = entry
            self._append_entry_locked(entry)

    def update_pending_log(self, entry: dict[str, Any], **fields: Any) -> None:
        with self.lock:
            target = self.pending_logs.get(entry["seq"])
            if target is not None:
                target.update(fields)
            if entry is not target:
                entry.update(fields)

    def finish_pending_log(self, entry: dict[str, Any]) -> None:
        with self.lock:
            target = self.pending_logs.pop(entry["seq"], None)
            if target is not None:
                try:
                    self._replace_entry_locked(target)
                except BaseException:
                    # Keep the pending record for a later retry/flush; the
                    # on-disk original line is preserved by the replacement.
                    self.pending_logs[target["seq"]] = target
                    raise

    def flush_pending_logs(self) -> None:
        with self.lock:
            if not self.pending_logs:
                return
            updates = dict(self.pending_logs)
            self.pending_logs.clear()
            self._rewrite_entries_locked(updates)

    def append_log_locked(self, entry: dict[str, Any]) -> None:
        self._replace_entry_locked(entry)


class ProxyHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "opencode-sandbox-alias-proxy/1"

    def log_message(self, fmt: str, *args: Any) -> None:
        message = fmt % args if args else fmt
        sys.stderr.write("%s %s\n" % (self.address_string(), redact_log_line(message)))

    @property
    def state(self) -> ProxyState:
        return self.server.state  # type: ignore[attr-defined]

    @staticmethod
    def _parse_chunk_size(size_line: bytes) -> int:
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
        return size

    def _read_chunk_trailers(self) -> None:
        while True:
            trailer = self.rfile.readline(8192)
            if trailer == b"":
                raise ValueError("truncated chunked request trailer")
            if not trailer.endswith(b"\n"):
                raise ValueError("chunked request trailer line too long")
            if trailer in {b"\r\n", b"\n"}:
                return

    def _read_chunked_body(self) -> bytes:
        chunks: list[bytes] = []
        total = 0
        while True:
            size = self._parse_chunk_size(self.rfile.readline(8192))
            if size == 0:
                self._read_chunk_trailers()
                break
            total += size
            if total > MAX_CHUNKED_BODY_BYTES:
                raise ValueError("chunked request body too large")
            chunk = self.rfile.read(size)
            if len(chunk) != size:
                raise ValueError("truncated chunk data")
            chunks.append(chunk)
            if self.rfile.read(2) != b"\r\n":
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

    def rewrite_model_body(self, body: bytes) -> tuple[bytes, Any, str | None, str | None]:
        """Rewrite the top-level JSON `model`; returns (upstream_body, logged_body, original, mapped)."""
        parsed = self._parsed_body(body)
        if not body or not isinstance(parsed, dict):
            return body, parsed, None, None
        original_model = parsed.get("model")
        if not isinstance(original_model, str):
            return body, parsed, None, None
        mapped_model = self.state.model_map.get(original_model, original_model)
        if mapped_model == original_model:
            return body, parsed, original_model, mapped_model
        rewritten = dict(parsed)
        rewritten["model"] = mapped_model
        try:
            encoded = json.dumps(rewritten, ensure_ascii=False).encode("utf-8")
        except (TypeError, ValueError) as error:
            raise ValueError(f"request body is not JSON-serializable: {error}") from error
        return encoded, parsed, original_model, mapped_model

    def do_GET(self) -> None:
        route_path = urllib.parse.urlsplit(self.path).path
        if route_path == "/healthz":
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

    def _upstream_headers(self) -> dict[str, str]:
        headers: dict[str, str] = {}
        for key, value in self.headers.items():
            if key.lower() in SKIP_FORWARD_HEADERS:
                continue
            headers[key] = value
        if self.state.upstream_key:
            headers["Authorization"] = f"Bearer {self.state.upstream_key}"
        headers["Accept-Encoding"] = "identity"
        return headers

    @staticmethod
    def _parsed_body(body: bytes) -> Any:
        if not body:
            return None
        try:
            return json.loads(body.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            return {"_raw": body.decode("utf-8", "replace")}

    def _open_upstream(self) -> http.client.HTTPConnection:
        if self.state.scheme == "https":
            return http.client.HTTPSConnection(
                self.state.host, self.state.port, timeout=600
            )
        return http.client.HTTPConnection(self.state.host, self.state.port, timeout=600)

    def _copy_upstream_headers(self, response: http.client.HTTPResponse) -> None:
        for key, value in response.getheaders():
            if key.lower() in {"transfer-encoding", "content-length", "connection"}:
                continue
            self.send_header(key, value)

    def _relay_stream(self, response: http.client.HTTPResponse) -> None:
        self.send_response(response.status)
        self._copy_upstream_headers(response)
        self.send_header("Connection", "close")
        self.close_connection = True
        self.end_headers()
        self.wfile.flush()
        while True:
            # read1 returns whatever upstream bytes are available now
            # instead of blocking until a full read buffer accumulates.
            chunk = response.read1(65536)
            if not chunk:
                return
            self.wfile.write(chunk)
            self.wfile.flush()

    def _send_body(self, response: http.client.HTTPResponse, data: bytes) -> None:
        self.send_response(response.status)
        self._copy_upstream_headers(response)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Connection", "close")
        self.close_connection = True
        self.end_headers()
        self.wfile.write(data)

    def _handle_forward_error(
        self, log_entry: dict[str, Any], error: Exception, headers_sent: bool
    ) -> None:
        self.state.update_pending_log(log_entry, error=str(error))
        if headers_sent:
            self.close_connection = True
            return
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

    def forward(self, method: str, body: bytes) -> None:
        try:
            upstream_path = self.state.base_path + sanitize_upstream_path(self.path)
        except ValueError as error:
            self.send_json(
                {"error": {"code": 400, "message": f"invalid upstream path: {error}"}},
                400,
            )
            return
        try:
            upstream_body, logged_body, original_model, mapped_model = self.rewrite_model_body(body)
        except ValueError as error:
            self.send_json(
                {"error": {"code": 400, "message": f"invalid request JSON: {error}"}},
                400,
            )
            return
        seq = self.state.next_seq()
        log_entry: dict[str, Any] = {
            "ts": time.time(),
            "seq": seq,
            "method": method,
            "path": redact_path_query(self.path),
            "upstream_path": redact_path_query(upstream_path),
            "original_model": original_model,
            "mapped_model": mapped_model,
            "headers": self.redacted_headers(),
            "body": logged_body,
        }
        self.state.register_pending_log(log_entry)
        conn: http.client.HTTPConnection | None = None
        headers_sent = False
        try:
            conn = self._open_upstream()
            conn.request(
                method,
                upstream_path,
                body=upstream_body if upstream_body else None,
                headers=self._upstream_headers(),
            )
            response = conn.getresponse()
            self.state.update_pending_log(log_entry, upstream_status=response.status)
            content_type = response.getheader("Content-Type") or ""
            media_type = content_type.split(";", 1)[0].strip().lower()
            if media_type == "text/event-stream":
                headers_sent = True
                self._relay_stream(response)
            else:
                data = response.read()
                headers_sent = True
                self._send_body(response, data)
        except Exception as error:  # noqa: BLE001 - request failure must surface as 502 before headers
            self._handle_forward_error(log_entry, error, headers_sent)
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
            raise ValueError(f"--map must be SANDBOX_MODEL=UPSTREAM_MODEL, got {value!r}")
        left, right = value.split("=", 1)
        if not left or not right:
            raise ValueError(f"--map must have non-empty sides, got {value!r}")
        mapping[left] = right
    return mapping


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
    log_root = os.environ.get(LOG_ROOT_ENV)
    if log_root is None:
        log_path = os.path.abspath(args.log)
    else:
        log_path = resolve_within(args.log, log_root, "log path")
    state = ProxyState(args.upstream, parse_map(args.map), upstream_key, log_path)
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
