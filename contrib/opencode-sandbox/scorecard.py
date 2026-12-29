#!/usr/bin/env python3
"""Capability-map scorecard writer for opencode-sandbox.

`build_report` aggregates per-scenario records into a deterministic JSON
document; `render_markdown` renders the grouped capability matrix. Both are
pure functions so they can be unit-tested without Docker or OpenCode.
"""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
from typing import Any

from sandbox_paths import resolve_within

TIER_LABELS = {
    0: "Tier 0 Boot",
    1: "Tier 1 Contract/Tools",
    2: "Tier 2 Live Model Evals",
}
STATUSES = ("PASS", "DEGRADED", "FAIL", "SKIPPED")
PROVENANCE_FIELDS = (
    "opencode_version",
    "opencode_sha256",
    "bun_version",
    "plugin_sha256",
    "backend",
    "model",
    "upstream_model",
    "git_sha",
    "timestamp_utc",
)
SCENARIO_FIELDS = (
    "id",
    "tier",
    "capability",
    "status",
    "duration_ms",
    "turns",
    "prompt_tokens",
    "completion_tokens",
    "tools_called",
    "assertion_failures",
    "bundle_relpath",
)
SUMMARY_TABLE_HEADER = (
    "| Tier | Pass | Degraded | Fail | Skipped | Total | Duration (ms) | "
    "Turns | Prompt tokens | Completion tokens |"
)
SCENARIO_TABLE_HEADER = (
    "| Scenario | Capability | Status | Duration (ms) | Turns | Prompt tokens | "
    "Completion tokens | Tools | Failures |"
)


def normalize_status(status: Any) -> str:
    if not isinstance(status, str):
        raise ValueError(f"scenario status must be a string, got {status!r}")
    normalized = status.upper()
    if normalized not in STATUSES:
        raise ValueError(f"unknown scenario status {status!r}")
    return normalized


def normalize_tier(tier: Any) -> int:
    if isinstance(tier, bool) or not isinstance(tier, int) or tier not in TIER_LABELS:
        raise ValueError(f"scenario tier must be 0, 1, or 2, got {tier!r}")
    return tier


def normalize_count(value: Any) -> int:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return 0
    if value < 0:
        return 0
    return int(value)


def normalize_scenario(record: dict[str, Any]) -> dict[str, Any]:
    if not isinstance(record, dict):
        raise ValueError("scenario record must be an object")
    scenario_id = record.get("id")
    if not isinstance(scenario_id, str) or scenario_id.strip() == "":
        raise ValueError("scenario record id must be a non-empty string")
    tier = normalize_tier(record.get("tier"))
    capability = record.get("capability")
    if not isinstance(capability, str) or capability.strip() == "":
        capability = "uncategorized"
    tools_called = record.get("tools_called", [])
    if not isinstance(tools_called, list):
        tools_called = []
    failures = record.get("assertion_failures", [])
    if not isinstance(failures, list):
        failures = [str(failures)]
    normalized: dict[str, Any] = {
        "id": scenario_id,
        "tier": tier,
        "capability": capability,
        "status": normalize_status(record.get("status")),
        "duration_ms": normalize_count(record.get("duration_ms", 0)),
        "turns": normalize_count(record.get("turns", 0)),
        "prompt_tokens": normalize_count(record.get("prompt_tokens", 0)),
        "completion_tokens": normalize_count(record.get("completion_tokens", 0)),
        "tools_called": [str(tool) for tool in tools_called],
        "assertion_failures": [str(failure) for failure in failures],
        "bundle_relpath": str(record.get("bundle_relpath") or ""),
    }
    skip_reason = record.get("skip_reason")
    if skip_reason is not None:
        normalized["skip_reason"] = str(skip_reason)
    return normalized


def empty_tier_summary(tier: int) -> dict[str, Any]:
    return {
        "tier": tier,
        "label": TIER_LABELS[tier],
        "total": 0,
        "pass": 0,
        "degraded": 0,
        "fail": 0,
        "skipped": 0,
        "duration_ms": 0,
        "turns": 0,
        "prompt_tokens": 0,
        "completion_tokens": 0,
    }


def accumulate(summary: dict[str, Any], scenario: dict[str, Any]) -> None:
    summary["total"] += 1
    summary[scenario["status"].lower()] += 1
    for field in ("duration_ms", "turns", "prompt_tokens", "completion_tokens"):
        summary[field] += scenario[field]


def build_report(
    provenance: dict[str, Any], scenarios: list[dict[str, Any]]
) -> dict[str, Any]:
    if not isinstance(provenance, dict):
        raise ValueError("provenance must be an object")
    prov: dict[str, Any] = {}
    for field in PROVENANCE_FIELDS:
        value = provenance.get(field)
        prov[field] = None if value is None else str(value)
    normalized = sorted(
        (normalize_scenario(record) for record in scenarios),
        key=lambda record: (record["tier"], record["id"]),
    )
    tiers = {str(tier): empty_tier_summary(tier) for tier in sorted(TIER_LABELS)}
    totals = empty_tier_summary(0)
    totals["tier"] = None
    totals["label"] = "All tiers"
    for scenario in normalized:
        accumulate(tiers[str(scenario["tier"])], scenario)
        accumulate(totals, scenario)
    return {
        "schema_version": 1,
        "provenance": prov,
        "summary": {
            "total": totals["total"],
            "pass": totals["pass"],
            "degraded": totals["degraded"],
            "fail": totals["fail"],
            "skipped": totals["skipped"],
            "duration_ms": totals["duration_ms"],
            "turns": totals["turns"],
            "prompt_tokens": totals["prompt_tokens"],
            "completion_tokens": totals["completion_tokens"],
            "tiers": tiers,
        },
        "scenarios": normalized,
    }


def markdown_cell(value: Any) -> str:
    text = "" if value is None else str(value)
    text = text.replace("\r\n", " ").replace("\r", " ").replace("\n", " ")
    return text.replace("\\", "\\\\").replace("|", "\\|")


def summary_row(label: str, summary: dict[str, Any]) -> str:
    return (
        f"| {label} | {summary.get('pass', 0)} | {summary.get('degraded', 0)} | "
        f"{summary.get('fail', 0)} | {summary.get('skipped', 0)} | "
        f"{summary.get('total', 0)} | {summary.get('duration_ms', 0)} | "
        f"{summary.get('turns', 0)} | {summary.get('prompt_tokens', 0)} | "
        f"{summary.get('completion_tokens', 0)} |"
    )


def failure_text(scenario: dict[str, Any]) -> str:
    failures = "; ".join(str(item) for item in scenario.get("assertion_failures", []))
    skip_reason = scenario.get("skip_reason")
    if not skip_reason:
        return failures or "-"
    return f"{failures}; {skip_reason}" if failures else str(skip_reason)


def scenario_row(scenario: dict[str, Any]) -> str:
    tools = ", ".join(str(tool) for tool in scenario.get("tools_called", []))
    return (
        f"| {markdown_cell(scenario.get('id'))} | "
        f"{markdown_cell(scenario.get('capability'))} | "
        f"{markdown_cell(scenario.get('status'))} | "
        f"{scenario.get('duration_ms', 0)} | {scenario.get('turns', 0)} | "
        f"{scenario.get('prompt_tokens', 0)} | "
        f"{scenario.get('completion_tokens', 0)} | {markdown_cell(tools)} | "
        f"{markdown_cell(failure_text(scenario))} |"
    )


def summary_section(summary: dict[str, Any]) -> list[str]:
    lines = [
        "## Summary",
        "",
        SUMMARY_TABLE_HEADER,
        "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ]
    tiers = summary.get("tiers", {}) if isinstance(summary, dict) else {}
    for tier in sorted(TIER_LABELS):
        lines.append(
            summary_row(
                TIER_LABELS[tier], tiers.get(str(tier), empty_tier_summary(tier))
            )
        )
    lines.extend(
        [summary_row("All tiers", summary if isinstance(summary, dict) else {}), ""]
    )
    return lines


def tier_section(tier: int, tier_scenarios: list[dict[str, Any]]) -> list[str]:
    lines = [f"## {TIER_LABELS[tier]}", ""]
    if not tier_scenarios:
        lines.extend(["_No scenarios selected or run in this tier._", ""])
        return lines
    lines.extend(
        [
            SCENARIO_TABLE_HEADER,
            "| --- | --- | --- | ---: | ---: | ---: | ---: | --- | --- |",
        ]
    )
    lines.extend(scenario_row(scenario) for scenario in tier_scenarios)
    lines.append("")
    return lines


def render_markdown(report: dict[str, Any]) -> str:
    provenance = report.get("provenance", {})
    summary = report.get("summary", {})
    scenarios = report.get("scenarios", [])
    lines: list[str] = [
        "# opencode-sandbox capability report",
        "",
        "## Provenance",
        "",
        "| Field | Value |",
        "| --- | --- |",
    ]
    lines.extend(
        f"| `{field}` | {markdown_cell(provenance.get(field, ''))} |"
        for field in PROVENANCE_FIELDS
    )
    lines.append("")
    lines.extend(summary_section(summary))
    for tier in sorted(TIER_LABELS):
        tier_scenarios = [
            scenario for scenario in scenarios if scenario.get("tier") == tier
        ]
        lines.extend(tier_section(tier, tier_scenarios))
    return "\n".join(lines).rstrip() + "\n"


def safe_path(path: str | Path, label: str = "scorecard path") -> Path:
    candidate = Path(path)
    parent = Path(os.path.realpath(candidate.parent))
    return Path(resolve_within(str(parent / candidate.name), str(parent), label))


def write_text_file(path: str | Path, text: str) -> None:
    target = safe_path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    with open(target, "w", encoding="utf-8", newline="\n") as handle:
        handle.write(text)


def report_json_text(report: dict[str, Any]) -> str:
    return json.dumps(report, indent=2, ensure_ascii=False, sort_keys=True) + "\n"


def write_scorecard(
    output_dir: str | Path,
    provenance: dict[str, Any],
    scenarios: list[dict[str, Any]],
) -> dict[str, Any]:
    directory = Path(os.path.realpath(output_dir))
    directory.mkdir(parents=True, exist_ok=True)
    report = build_report(provenance, scenarios)
    write_text_file(directory / "report.json", report_json_text(report))
    write_text_file(directory / "report.md", render_markdown(report))
    return report


def read_json_file(path: str | Path) -> Any:
    with open(safe_path(path, "input file"), encoding="utf-8") as handle:
        return json.load(handle)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Build opencode-sandbox report.json/report.md"
    )
    parser.add_argument("--provenance", required=True)
    parser.add_argument("--scenarios", required=True)
    parser.add_argument("--out-json", required=True)
    parser.add_argument("--out-md", required=True)
    args = parser.parse_args(argv)
    report = build_report(
        read_json_file(args.provenance), read_json_file(args.scenarios)
    )
    write_text_file(os.path.realpath(args.out_json), report_json_text(report))
    write_text_file(os.path.realpath(args.out_md), render_markdown(report))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
