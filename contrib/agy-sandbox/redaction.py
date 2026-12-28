"""Shared query-string/log redaction helpers for agy-sandbox gateways."""

from __future__ import annotations

import re
import urllib.parse

REDACTED_QUERY_PARAMS = {
    "key",
    "api_key",
    "api-key",
    "apikey",
    "access_token",
    "auth_token",
    "token",
    "auth",
    "password",
    "refresh_token",
    "id_token",
    "sig",
    "secret",
    "x-goog-api-key",
    "client_secret",
}


def is_redacted_query_param(name: str) -> bool:
    normalized = name.lower()
    while normalized.endswith("[]"):
        normalized = normalized[:-2]
    return normalized in REDACTED_QUERY_PARAMS


def redact_path_query(path: str) -> str:
    parsed = urllib.parse.urlsplit(path)
    if not parsed.query:
        return path
    # Split legacy semicolon-delimited parameters the same way as '&' so
    # credential values in `?alt=json;key=SECRET` cannot bypass redaction.
    normalized_query = parsed.query.replace(";", "&")
    pairs = urllib.parse.parse_qsl(normalized_query, keep_blank_values=True)
    redacted = [
        (k, "[REDACTED]" if is_redacted_query_param(k) else v) for k, v in pairs
    ]
    query = urllib.parse.urlencode(redacted, safe="[]")
    return urllib.parse.urlunsplit(
        (parsed.scheme, parsed.netloc, parsed.path, query, parsed.fragment)
    )


_LOG_TOKEN = re.compile(r"\S+")


def redact_log_line(line: str) -> str:
    """Redact credential query params in URL/path tokens (single scan)."""
    return _LOG_TOKEN.sub(
        lambda match: (
            redact_path_query(match.group(0))
            if "?" in match.group(0)
            else match.group(0)
        ),
        line,
    )
