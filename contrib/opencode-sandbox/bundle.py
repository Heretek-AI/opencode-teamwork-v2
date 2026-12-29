#!/usr/bin/env python3
"""Trace-bundle helpers for opencode-sandbox.

Each scenario gets a directory under `<run-dir>/scenarios/<scenario-id>/`;
the run root gets `report.json`, `report.md` and a `MANIFEST.sha256` that
covers every file in the bundle (verifiable with `sha256sum -c`).
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import secrets
import shutil
import time
from pathlib import Path
from typing import Any

from sandbox_paths import resolve_within

TEAM_ID_PATTERN = re.compile(r"^[a-z0-9-]+$")
COMPONENT_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
RUN_ID_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")


def sha256_file(path: str | os.PathLike[str]) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def validate_team_id(team_id: str) -> str:
    if not isinstance(team_id, str) or TEAM_ID_PATTERN.fullmatch(team_id) is None:
        raise ValueError(f"bad team-id {team_id!r} (lowercase a-z, 0-9, - only)")
    return team_id


def validate_component(value: str, label: str = "component") -> str:
    if not isinstance(value, str) or COMPONENT_PATTERN.fullmatch(value) is None:
        raise ValueError(f"bad {label} {value!r}")
    return value


def validate_run_id(run_id: str) -> str:
    if not isinstance(run_id, str) or RUN_ID_PATTERN.fullmatch(run_id) is None:
        raise ValueError(f"bad run-id {run_id!r}")
    return run_id


def write_text_file(path: str | os.PathLike[str], text: str) -> str:
    """Write UTF-8 text with LF newlines (Python 3.9 compatible helper)."""
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    with open(target, "w", encoding="utf-8", newline="\n") as handle:
        handle.write(text)
    return str(target)


def write_json(path: str | os.PathLike[str], payload: Any) -> str:
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    text = json.dumps(payload, indent=2, ensure_ascii=False, sort_keys=True) + "\n"
    tmp = target.with_name(f".{target.name}.tmp.{os.getpid()}.{secrets.token_hex(4)}")
    write_text_file(tmp, text)
    os.replace(tmp, target)
    return str(target)


def write_text(path: str | os.PathLike[str], text: str) -> str:
    return write_text_file(path, text)


def write_bytes(path: str | os.PathLike[str], data: bytes) -> str:
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(data)
    return str(target)


def generate_run_id() -> str:
    return time.strftime("%Y%m%dT%H%M%SZ", time.gmtime()) + "-" + secrets.token_hex(3)


def create_run_directory(
    audit_traces: str | os.PathLike[str],
    team_id: str,
    run_id: str | None = None,
) -> tuple[str, Path]:
    """Create `<audit-traces>/<team-id>/<run-id>/` atomically, owner-only."""
    validate_team_id(team_id)
    root = Path(os.path.realpath(audit_traces))
    root.mkdir(parents=True, exist_ok=True)
    team_dir = Path(resolve_within(str(root / team_id), str(root), "team directory"))
    team_dir.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(team_dir, 0o700)
    except OSError:
        pass
    attempts = 0
    while True:
        attempts += 1
        candidate = run_id if run_id is not None else generate_run_id()
        validate_run_id(candidate)
        run_dir = Path(
            resolve_within(str(team_dir / candidate), str(team_dir), "run directory")
        )
        try:
            run_dir.mkdir(parents=False, exist_ok=False)
            break
        except FileExistsError:
            if run_id is not None or attempts >= 20:
                raise
    os.chmod(run_dir, 0o700)
    return candidate, run_dir


def scenario_bundle_dir(run_dir: Path, scenario_id: str) -> Path:
    safe = validate_component(scenario_id, "scenario id")
    root = Path(os.path.realpath(run_dir))
    directory = Path(
        resolve_within(str(root / "scenarios" / safe), str(root), "scenario bundle")
    )
    directory.mkdir(parents=True, exist_ok=True)
    return directory


def copy_file_into_bundle(
    source: str | os.PathLike[str], target: str | os.PathLike[str]
) -> str:
    dst = Path(target)
    dst.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(source, dst)
    return str(dst)


def copy_tree_regular_files(
    source: str | os.PathLike[str],
    target: str | os.PathLike[str],
    *,
    max_file_bytes: int = 1024 * 1024,
) -> list[str]:
    """Copy small regular files from source into target; return relative paths copied."""
    copied: list[str] = []
    source_path = Path(source)
    if not source_path.is_dir():
        return copied
    target_path = Path(target)
    for dirpath, dirnames, filenames in os.walk(source_path, followlinks=False):
        dirnames.sort()
        for name in sorted(filenames):
            src = Path(dirpath) / name
            try:
                if src.is_symlink() or not src.is_file():
                    continue
                if src.stat().st_size > max_file_bytes:
                    continue
            except OSError:
                continue
            rel = src.relative_to(source_path)
            dst = target_path / rel
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(src, dst)
            copied.append(rel.as_posix())
    return copied


def seal_directory(directory: str | os.PathLike[str]) -> Path:
    """Write `MANIFEST.sha256` covering every regular file under `directory`."""
    root = Path(os.path.realpath(directory))
    manifest = Path(
        resolve_within(str(root / "MANIFEST.sha256"), str(root), "manifest")
    )
    entries: list[tuple[str, str]] = []
    for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
        dirnames.sort()
        for name in sorted(filenames):
            path = Path(
                resolve_within(str(Path(dirpath) / name), str(root), "bundle file")
            )
            if path == manifest:
                continue
            try:
                if path.is_symlink() or not path.is_file():
                    continue
            except OSError:
                continue
            rel = path.relative_to(root).as_posix()
            entries.append((rel, sha256_file(path)))
    entries.sort(key=lambda item: item[0])
    lines = [f"{digest}  {rel}\n" for rel, digest in entries]
    tmp = manifest.with_name(
        f".MANIFEST.sha256.tmp.{os.getpid()}.{secrets.token_hex(4)}"
    )
    write_text_file(tmp, "".join(lines))
    os.replace(tmp, manifest)
    return manifest


def verify_manifest(directory: str | os.PathLike[str]) -> tuple[bool, list[str]]:
    """Verify `MANIFEST.sha256` in `directory`; returns (ok, problems)."""
    root = Path(os.path.realpath(directory))
    manifest = Path(
        resolve_within(str(root / "MANIFEST.sha256"), str(root), "manifest")
    )
    problems: list[str] = []
    if not manifest.is_file():
        return False, ["MANIFEST.sha256 missing"]
    for line_number, line in enumerate(
        manifest.read_text(encoding="utf-8").splitlines(), 1
    ):
        if not line.strip():
            continue
        digest, sep, rel = line.partition("  ")
        if not sep or len(digest) != 64 or rel == "":
            problems.append(f"line {line_number}: malformed manifest entry")
            continue
        try:
            target = Path(resolve_within(str(root / rel), str(root), "manifest entry"))
        except ValueError as error:
            problems.append(f"line {line_number}: {error}")
            continue
        if not target.is_file():
            problems.append(f"{rel}: missing")
            continue
        actual = sha256_file(target)
        if actual != digest:
            problems.append(f"{rel}: sha256 mismatch")
    return len(problems) == 0, problems
