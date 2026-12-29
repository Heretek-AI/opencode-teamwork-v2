"""Shared sequence-resumption helper for opencode-sandbox request logs."""

from __future__ import annotations

import json


def existing_max_seq(path: str) -> int:
    """Return the highest integer ``seq`` already persisted in a JSONL log."""
    maximum = 0
    try:
        with open(path, encoding="utf-8") as handle:
            for line in handle:
                try:
                    entry = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if not isinstance(entry, dict):
                    continue
                seq = entry.get("seq")
                if isinstance(seq, int) and not isinstance(seq, bool) and seq > maximum:
                    maximum = seq
    except OSError:
        return 0
    return maximum
