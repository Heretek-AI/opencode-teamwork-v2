#!/usr/bin/env python3
"""Capability-map scorecard writer for opencode-sandbox.

`build_report` aggregates per-scenario records into a deterministic JSON
document; `render_markdown` renders the grouped capability matrix. Both are
pure functions so they can be unit-tested without Docker or OpenCode.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any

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


def normalize_nonnegative_int(value: Any) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            return 0
        if value < 0:
            return 0
        return int(value)
    return value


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
    status = normalize_status(record.get("status"))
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
        "status": status,
        "duration_ms": normalize_nonnegative_int(record.get("duration_ms", 0)),
        "turns": normalize_nonnegative_int(record.get("turns", 0)),
        "prompt_tokens": normalize_nonnegative_int(record.get("prompt_tokens", 0)),
        "completion_tokens": normalize_nonnegative_int(
            record.get("completion_tokens", 0)
        ),
        "tools_called": [str(tool) for tool in tools_called],
        "assertion_failures": [str(failure) for failure in failures],
        "bundle_relpath": str(record.get("bundle_relpath") or ""),
    }
    if "skip_reason" in record and record["skip_reason"] is not None:
        normalized["skip_reason"] = str(record["skip_reason"])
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
    return text.replace("\\", "\\\\").replace("|", "\\|").replace("\n", " ")


def render_markdown(report: dict[str, Any]) -> str:
    provenance = report.get("provenance", {})
    summary = report.get("summary", {})
    scenarios = report.get("scenarios", [])
    lines: list[str] = ["# opencode-sandbox capability report", ""]
    lines.append("## Provenance")
    lines.append("")
    lines.append("| Field | Value |")
    lines.append("| --- | --- |")
    for field in PROVENANCE_FIELDS:
        lines.append(f"| `{field}` | {markdown_cell(provenance.get(field, ''))} |")
    lines.append("")
    lines.append("## Summary")
    lines.append("")
    lines.append(
        "| Tier | Pass | Degraded | Fail | Skipped | Total | Duration (ms) | Turns | Prompt tokens | Completion tokens |"
    )
    lines.append(
        "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |"
    )
    tiers = summary.get("tiers", {}) if isinstance(summary, dict) else {}
    for tier in sorted(TIER_LABELS):
        tier_summary = tiers.get(str(tier), empty_tier_summary(tier))
        lines.append(
            "| {label} | {pass_} | {degraded} | {fail} | {skipped} | {total} | {duration} | {turns} | {prompt} | {completion} |".format(
                label=TIER_LABELS[tier],
                pass_=tier_summary.get("pass", 0),
                degraded=tier_summary.get("degraded", 0),
                fail=tier_summary.get("fail", 0),
                skipped=tier_summary.get("skipped", 0),
                total=tier_summary.get("total", 0),
                duration=tier_summary.get("duration_ms", 0),
                turns=tier_summary.get("turns", 0),
                prompt=tier_summary.get("prompt_tokens", 0),
                completion=tier_summary.get("completion_tokens", 0),
            )
        )
    totals = summary if isinstance(summary, dict) else {}
    lines.append(
        "| All tiers | {pass_} | {degraded} | {fail} | {skipped} | {total} | {duration} | {turns} | {prompt} | {completion} |".format(
            pass_=totals.get("pass", 0),
            degraded=totals.get("degraded", 0),
            fail=totals.get("fail", 0),
            skipped=totals.get("skipped", 0),
            total=totals.get("total", 0),
            duration=totals.get("duration_ms", 0),
            turns=totals.get("turns", 0),
            prompt=totals.get("prompt_tokens", 0),
            completion=totals.get("completion_tokens", 0),
        )
    )
    lines.append("")
    for tier in sorted(TIER_LABELS):
        lines.append(f"## {TIER_LABELS[tier]}")
        lines.append("")
        tier_scenarios = [
            scenario for scenario in scenarios if scenario.get("tier") == tier
        ]
        if not tier_scenarios:
            lines.append("_No scenarios selected or run in this tier._")
            lines.append("")
            continue
        lines.append(
            "| Scenario | Capability | Status | Duration (ms) | Turns | Prompt tokens | Completion tokens | Tools | Failures |"
        )
        lines.append("| --- | --- | --- | ---: | ---: | ---: | ---: | --- | --- |")
        for scenario in tier_scenarios:
            tools = ", ".join(str(tool) for tool in scenario.get("tools_called", []))
            failures = scenario.get("assertion_failures", [])
            failure_text = "; ".join(str(item) for item in failures)
            if scenario.get("skip_reason"):
                failure_text = (
                    f"{failure_text}; {scenario['skip_reason']}"
                    if failure_text
                    else str(scenario["skip_reason"])
                )
            lines.append(
                "| {id} | {capability} | {status} | {duration} | {turns} | {prompt} | {completion} | {tools} | {failures} |".format(
                    id=markdown_cell(scenario.get("id")),
                    capability=markdown_cell(scenario.get("capability")),
                    status=markdown_cell(scenario.get("status")),
                    duration=scenario.get("duration_ms", 0),
                    turns=scenario.get("turns", 0),
                    prompt=scenario.get("prompt_tokens", 0),
                    completion=scenario.get("completion_tokens", 0),
                    tools=markdown_cell(tools),
                    failures=markdown_cell(failure_text or "-"),
                )
            )
        lines.append("")
    return "\n".join(lines).rstrip() + "\n"


def write_scorecard(
    output_dir: str | Path,
    provenance: dict[str, Any],
    scenarios: list[dict[str, Any]],
) -> dict[str, Any]:
    directory = Path(output_dir)
    directory.mkdir(parents=True, exist_ok=True)
    report = build_report(provenance, scenarios)
    (directory / "report.json").write_text(
        json.dumps(report, indent=2, ensure_ascii=False, sort_keys=True) + "\n",
        encoding="utf-8",
        newline="\n",
    )
    (directory / "report.md").write_text(
        render_markdown(report), encoding="utf-8", newline="\n"
    )
    return report


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Build opencode-sandbox report.json/report.md"
    )
    parser.add_argument("--provenance", required=True)
    parser.add_argument("--scenarios", required=True)
    parser.add_argument("--out-json", required=True)
    parser.add_argument("--out-md", required=True)
    args = parser.parse_args(argv)
    with open(args.provenance, encoding="utf-8") as handle:
        provenance = json.load(handle)
    with open(args.scenarios, encoding="utf-8") as handle:
        scenarios = json.load(handle)
    report = build_report(provenance, scenarios)
    Path(args.out_json).write_text(
        json.dumps(report, indent=2, ensure_ascii=False, sort_keys=True) + "\n",
        encoding="utf-8",
        newline="\n",
    )
    Path(args.out_md).write_text(
        render_markdown(report), encoding="utf-8", newline="\n"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
