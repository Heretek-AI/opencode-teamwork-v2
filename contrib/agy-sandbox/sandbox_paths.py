"""Filesystem path confinement helpers for agy-sandbox CLI tools."""

from __future__ import annotations

import os


def resolve_within(path: str, base_dir: str, label: str = "path") -> str:
    """Return the canonical form of ``path`` if it stays inside ``base_dir``.

    ``base_dir`` must come from trusted configuration (environment or a
    constant), never from the same untrusted CLI argument as ``path``.
    Resolving both paths canonicalizes ``..`` components and symlinks before
    containment is checked, so neither can escape the allowed directory.
    """
    resolved = os.path.realpath(path)
    base_dir = os.path.realpath(base_dir)
    prefix = os.sep if base_dir == os.sep else base_dir + os.sep
    if resolved != base_dir and not resolved.startswith(prefix):
        raise ValueError(f"{label} {path!r} is outside allowed directory")
    return resolved
