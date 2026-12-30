"""Shared HTTP request body reader for the sandbox gateways."""

from __future__ import annotations

from email.message import Message
from typing import Any, BinaryIO

MAX_BODY_BYTES = 64 * 1024 * 1024
_MAX_LINE_BYTES = 8192


def unreadable_body_error(
    ts: float,
    safe_path: str,
    headers: dict[str, Any],
    error: ValueError,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Build the log entry and 400 JSON payload for an unreadable POST body."""
    message = str(error)
    entry = {
        "ts": ts,
        "kind": "error",
        "method": "POST",
        "path": safe_path,
        "headers": headers,
        "error": message,
    }
    return entry, {"error": {"code": 400, "message": message}}


def _chunk_size(line: bytes) -> int:
    if not line:
        raise ValueError("truncated chunked request body")
    if not line.endswith(b"\n"):
        raise ValueError("chunk size line too long")
    token = line.strip().split(b";", 1)[0].strip()
    if not token:
        raise ValueError("empty chunk size")
    try:
        size = int(token, 16)
    except ValueError as error:
        raise ValueError(f"invalid chunk size: {token!r}") from error
    if size < 0:
        raise ValueError("negative chunk size")
    return size


def _skip_trailers(stream: BinaryIO) -> None:
    while True:
        trailer = stream.readline(_MAX_LINE_BYTES)
        if trailer == b"":
            raise ValueError("truncated chunked request trailer")
        if not trailer.endswith(b"\n"):
            raise ValueError("chunked request trailer line too long")
        if trailer in {b"\r\n", b"\n"}:
            return


def _read_chunked(stream: BinaryIO) -> bytes:
    chunks: list[bytes] = []
    total = 0
    while True:
        size = _chunk_size(stream.readline(_MAX_LINE_BYTES))
        if size == 0:
            _skip_trailers(stream)
            return b"".join(chunks)
        total += size
        if total > MAX_BODY_BYTES:
            raise ValueError("chunked request body too large")
        chunk = stream.read(size)
        if len(chunk) != size:
            raise ValueError("truncated chunk data")
        if stream.read(2) != b"\r\n":
            raise ValueError("missing CRLF after chunk data")
        chunks.append(chunk)


def read_request_body(headers: Message, stream: BinaryIO) -> bytes:
    """Return the whole request body; ValueError when its framing is unusable."""
    encoding = headers.get("Transfer-Encoding")
    if encoding:
        codings = [token.strip().lower() for token in encoding.split(",") if token.strip()]
        if codings != ["chunked"]:
            raise ValueError(f"unsupported Transfer-Encoding: {encoding}")
        return _read_chunked(stream)
    raw_length = headers.get("Content-Length")
    if not raw_length:
        return b""
    try:
        length = int(raw_length)
    except ValueError as error:
        raise ValueError(f"invalid Content-Length: {raw_length}") from error
    if length < 0:
        raise ValueError(f"negative Content-Length: {raw_length}")
    if length > MAX_BODY_BYTES:
        raise ValueError("request body too large")
    body = stream.read(length)
    if len(body) != length:
        raise ValueError("truncated request body")
    return body
