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
    "signature",
    "credential",
    "credentials",
    "x-amz-signature",
    "x-goog-signature",
    "x-amz-credential",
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
    pairs: list[tuple[str, str]] = []
    for segment in parsed.query.split("&"):
        if not segment:
            continue
        parts = segment.split(";")
        credential_index = None
        for index, part in enumerate(parts):
            key = part.partition("=")[0]
            if is_redacted_query_param(urllib.parse.unquote_plus(key)):
                credential_index = index
                break
        if credential_index is not None:
            # Legacy semicolon-delimited credential params are ambiguous: the
            # suffix may be part of the secret (`?password=alpha;suffix`), so
            # conservatively keep only the prefix through the credential.
            parts = parts[: credential_index + 1]
        for index, part in enumerate(parts):
            for key, value in urllib.parse.parse_qsl(part, keep_blank_values=True):
                force_redact = (
                    credential_index is not None and index == credential_index
                )
                redacted = force_redact or is_redacted_query_param(key)
                pairs.append((key, "[REDACTED]" if redacted else value))
    query = urllib.parse.urlencode(pairs, safe="[]")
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
