"""Shared sequence-resumption helper for opencode-sandbox request logs."""

from __future__ import annotations

import json
import os
from pathlib import Path

from sandbox_paths import resolve_within


def existing_max_seq(path: str) -> int:
    """Return the highest integer ``seq`` already persisted in a JSONL log."""
    candidate = Path(path)
    parent = Path(os.path.realpath(candidate.parent))
    safe_path = resolve_within(str(parent / candidate.name), str(parent), "request log")
    maximum = 0
    try:
        with open(safe_path, encoding="utf-8") as handle:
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
