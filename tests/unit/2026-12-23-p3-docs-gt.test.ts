import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Deterministic repo-only guards for 2026-12-23 P3 docs-gt cycle:
 * #660 (GT §3 handler names are not literal byte strings) and
 * #667 (host-drift probe docs/pin stale vs the v2.6.7 verified baseline).
 *
 * These read only committed repository files so they run without the
 * installed target binaries or live host state. The issue repro evidence
 * was verified in #660/#667 (Wave 1 + Wave 2); these guards keep the
 * documented contract from regressing.
 */

const REPO_ROOT = join(import.meta.dir, "..", "..");
const PIN_PREFIX = "043f28fe";
// GitHub release asset digest for opencode v2.6.7 linux-x64 tarball
// (linux tarball digest published with the v2.6.7 release).
const OPCODE_267_SHA256 =
  "528ca8f31e1260ac12e3a1898227637fec5254fd0286f0b56dbe740b8ba87217";

function readRepo(rel: string): string {
  return readFileSync(join(REPO_ROOT, rel), "utf8");
}

const GT = readRepo("docs/GROUND_TRUTH.md");
const CHANGELOG = readRepo("CHANGELOG.md");
const WORKFLOW = readRepo(".github/workflows/host-drift.yml");
const CLI = readRepo("src/cli/index.ts");
const README = readRepo("README.md");

function sectionBetween(
  text: string,
  startHeading: RegExp,
  endHeading: RegExp,
): string {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => startHeading.test(line));
  if (start < 0) return "";
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (endHeading.test(lines[i] ?? "")) {
      end = i;
      break;
    }
  }
  return lines.slice(start + 1, end).join("\n");
}

const GT_S3 = sectionBetween(GT, /^## 3\./, /^## 4\./);

function flat(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function workflowPin(): string {
  const match = /^\s*open_code_version\s*=\s*"([^"]+)"/m.exec(WORKFLOW);
  return match?.[1] ?? "";
}

describe("2026-12-23 P3 docs-gt (#660 §3 handler notation, #667 host-drift pin)", () => {
  test("#660 GT §3 does not present dotted handler names as literal byte strings", () => {
    const problems: string[] = [];
    // The pre-fix §3 wrote the handlers as backticked dotted labels
    // anchored to code ranges, indistinguishable from the literal
    // byte-string anchors used in neighbouring sections. Both the
    // tool and handler forms occur 0x as literal strings in the
    // pinned binary (verified #660 Wave 1 + Wave 2).
    for (const literal of [
      "`InvokeSubagentTool.Execute`",
      "`InvokeSubagentHandler.Handle`",
    ]) {
      if (GT_S3.includes(literal)) {
        problems.push(
          `GT §3 still presents ${literal} as a literal string claim`,
        );
      }
    }
    expect(
      problems,
      "GT §3 must not present dotted handler names as literal byte strings",
    ).toEqual([]);
  });

  test("#660 GT §3 spells honest symbol-table forms with reconstructed-label caveat", () => {
    const problems: string[] = [];
    // Real pclntab symbol spellings (#660 evidence).
    for (const symbol of [
      "tools.(*InvokeSubagentTool).Execute",
      "handlers.(*InvokeSubagentHandler).Handle",
    ]) {
      if (!GT_S3.includes(symbol)) {
        problems.push(`GT §3 omits symbol-table form ${symbol}`);
      }
    }
    // Honest-limit markers: labels are reconstructed from symbols +
    // code ranges, not literal strings; code-range to symbol identity
    // is not re-proven on the stripped binary.
    if (!/symbol[- ]table|pclntab/i.test(GT_S3)) {
      problems.push("GT §3 omits symbol-table/pclntab provenance");
    }
    if (!/not literal|never literal|no literal/i.test(GT_S3)) {
      problems.push(
        "GT §3 omits explicit not-literal-string caveat for handler labels",
      );
    }
    if (!/reconstruct/i.test(GT_S3)) {
      problems.push("GT §3 omits reconstructed-label wording");
    }
    if (!/not (?:re-)?proven|not re-proven|unproven/i.test(GT_S3)) {
      problems.push(
        "GT §3 omits code-range-to-symbol identity not-proven caveat",
      );
    }
    // Code ranges and the mov/cmove fallback stay, with pin prefix
    // on the same line (existing #564 contract).
    for (const offset of ["0xcf318b4", "0xeec3bcb"]) {
      const ok = GT_S3.split("\n").some(
        (line) => line.includes(offset) && line.includes(PIN_PREFIX),
      );
      if (!ok) {
        problems.push(
          `GT §3 code range ${offset} missing or lacks pin prefix ${PIN_PREFIX} on same line`,
        );
      }
    }
    if (!GT_S3.includes("mov $0x5") || !GT_S3.includes("cmove")) {
      problems.push("GT §3 omits mov $0x5/cmove fallback evidence");
    }
    expect(
      problems,
      "GT §3 must spell symbol-table handler forms as reconstructed labels, not literal strings",
    ).toEqual([]);
  });

  test("#667 CHANGELOG host-drift entry describes pinned install, not floating latest", () => {
    const flatChangelog = flat(CHANGELOG);
    const problems: string[] = [];
    if (/installs the latest release CLI/i.test(flatChangelog)) {
      problems.push("CHANGELOG still claims installs the latest release CLI");
    }
    if (/latest release CLI/i.test(flatChangelog)) {
      problems.push("CHANGELOG still claims a latest-release CLI install");
    }
    // The host-drift bullet must describe the pinned, sha-verified
    // install actually shipped in the workflow.
    const driftIndex = flatChangelog.indexOf("Host-drift probe");
    if (driftIndex < 0) {
      problems.push("CHANGELOG omits the Host-drift probe entry");
    } else {
      const chunk = flatChangelog.slice(driftIndex, driftIndex + 420);
      if (!/\bpinned\b/i.test(chunk)) {
        problems.push("CHANGELOG host-drift entry does not say pinned");
      }
      if (!/sha256/i.test(chunk)) {
        problems.push("CHANGELOG host-drift entry does not say sha256-verified");
      }
      if (!chunk.includes("v2.6.7")) {
        problems.push(
          "CHANGELOG host-drift entry does not mention pinned v2.6.7",
        );
      }
    }
    expect(
      problems,
      "CHANGELOG must describe the pinned sha256-verified v2.6.7 host-drift install",
    ).toEqual([]);
  });

  test("#667 workflow pin-policy is v2.6.7 sha-verified and matches CHANGELOG/README", () => {
    const problems: string[] = [];
    const pin = workflowPin();
    if (pin !== "2.6.7") {
      problems.push(
        `host-drift workflow pin is "${pin}", expected the v2.6.7 verified baseline`,
      );
    }
    if (!WORKFLOW.includes(`expected_sha256="${OPCODE_267_SHA256}"`)) {
      problems.push(
        "host-drift workflow expected_sha256 is not the v2.6.7 release tarball digest",
      );
    }
    // Stale pin-policy text (header, job name, step name, install
    // comments). Smoke-section probe-history comments are a separate
    // plugin-hooks seam and are not asserted here.
    for (const stale of [
      "repo-tested CLI (v2.6.6 per GROUND_TRUTH",
      "Probe pinned OpenCode host v2.6.6",
      "Install pinned opencode CLI v2.6.6",
      "repo-tested v2.6.6 (GROUND_TRUTH",
      'open_code_version="2.6.6"',
      "releases/tags/v2.6.6",
      'release v2.6.6 asset digest',
    ]) {
      if (WORKFLOW.includes(stale)) {
        problems.push(`host-drift workflow still carries stale text: ${stale}`);
      }
    }
    // Pin-policy text must name the v2.6.7 baseline consistently.
    if (!/v2\.6\.7/.test(WORKFLOW.split('id: install')[0] ?? "")) {
      problems.push("host-drift workflow header does not mention v2.6.7");
    }
    // CHANGELOG + README host-drift descriptions must match the pin.
    if (!flat(CHANGELOG).includes(`v${pin}`)) {
      problems.push(`CHANGELOG does not mention pinned v${pin}`);
    }
    const readmeDriftLines = README.split("\n").filter((line) =>
      /host-drift|Host drift/i.test(line),
    );
    if (
      readmeDriftLines.length === 0 ||
      !readmeDriftLines.some((line) => line.includes("v2.6.7"))
    ) {
      problems.push("README host-drift descriptions do not mention v2.6.7");
    }
    expect(
      problems,
      "host-drift pin must be v2.6.7 sha-verified, consistent across workflow/CHANGELOG/README",
    ).toEqual([]);
  });

  test("#667 GT §9 heading and CLI verified baseline agree on v2.6.7", () => {
    const problems: string[] = [];
    const heading =
      GT.split("\n").find((line) => line.startsWith("## 9.")) ?? "";
    if (!heading.includes("v2.6.7")) {
      problems.push(`GT §9 heading does not claim v2.6.7: ${heading}`);
    }
    if (!/VERIFIED_OPENCODE_VERSION\s*=\s*"2\.6\.7"/.test(CLI)) {
      problems.push("CLI VERIFIED_OPENCODE_VERSION is not 2.6.7");
    }
    const commentWindow = CLI.slice(
      Math.max(0, CLI.indexOf("VERIFIED_OPENCODE_VERSION") - 220),
      CLI.indexOf("VERIFIED_OPENCODE_VERSION"),
    );
    if (!/verified host baseline/i.test(commentWindow)) {
      problems.push(
        "CLI verified-baseline comment above VERIFIED_OPENCODE_VERSION is stale/missing",
      );
    }
    expect(
      problems,
      "GT §9 heading and CLI verified baseline must agree on v2.6.7",
    ).toEqual([]);
  });
});
