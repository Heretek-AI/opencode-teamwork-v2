import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Deterministic repo-only guards for 2026-12-25 P1 docs-gt (#687):
 * agy silently auto-updated to 043f28fe… (1.6.4, embedded changelog top
 * ## 1.6.3), superseding the a62a01d4… (1.6.3) pin recorded in
 * docs/GROUND_TRUTH.md and README.md.
 *
 * These tests read only committed repository files (GT, NOTES, README) so
 * they run without the installed target binary or live home state. The
 * live-pin ledger figures below were statically re-verified read-only at
 * authoring time (no agy execution); keep this file deterministic.
 */

const REPO_ROOT = join(import.meta.dir, "..", "..");
const PIN_PREFIX = "043f28fe";
const PIN_SHA =
  "043f28fec0cb2dcf11e48e3789bef1c3588ed820a852bb0f02ddcd666132c9b9";
const OLD_PIN_SHA =
  "a62a01d46bbcd45ddc9a22cb67c187fcf1691158fb0a8eeb4b445146943c7feb";
const NEW_BUILD_ID = "0126f00704f1aedf9f2f981c2bc42a18";
const OLD_BUILD_ID = "6499625b34a19c1f0b7415431ed20842";

function readRepo(rel: string): string {
  return readFileSync(join(REPO_ROOT, rel), "utf8");
}

const GT = readRepo("docs/GROUND_TRUTH.md");
const NOTES = readRepo("docs/NOTES.md");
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

const GT_S1 = sectionBetween(GT, /^## 1\./, /^## 2\./);
const GT_S2 = sectionBetween(GT, /^## 2\./, /^## 3\./);
const GT_S3 = sectionBetween(GT, /^## 3\./, /^## 4\./);
const GT_S41 = sectionBetween(GT, /^### 4\.1/, /^### 4\.2/);
const GT_S5 = sectionBetween(GT, /^## 5\./, /^## 6\./);
const GT_S6 = sectionBetween(GT, /^## 6\./, /^## 7\./);
const GT_S7 = sectionBetween(GT, /^## 7\./, /^## 8\./);
const GT_S8 = sectionBetween(GT, /^## 8\./, /^## 9\./);

function windowsAround(text: string, needle: string, radius: number): string[] {
  const windows: string[] = [];
  let from = 0;
  while (from <= text.length) {
    const index = text.indexOf(needle, from);
    if (index < 0) break;
    windows.push(
      text.slice(
        Math.max(0, index - radius),
        Math.min(text.length, index + needle.length + radius),
      ),
    );
    from = index + needle.length;
  }
  return windows;
}

function offsetPinProblems(
  section: string,
  offsets: readonly string[],
): string[] {
  const problems: string[] = [];
  const lines = section.split("\n");
  for (const offset of offsets) {
    const matches = lines.filter((line) => line.includes(offset));
    if (matches.length === 0) {
      problems.push(`${offset} not found`);
    } else if (!matches.some((line) => line.includes(PIN_PREFIX))) {
      problems.push(
        `${offset} found without same-line pin prefix ${PIN_PREFIX}`,
      );
    }
  }
  return problems;
}

describe("2026-12-25 P1 docs-gt #687 pin re-audit guards", () => {
  test("GT §1 pins agy 1.6.4 (043f28fe…) with static literal/changelog and dated .old predecessor", () => {
    const problems: string[] = [];
    const lines = GT_S1.split("\n");
    const pinLine =
      lines.find((line) => line.includes("Current on-disk pin")) ?? "";
    if (pinLine === "") {
      problems.push("GT §1 lacks a 'Current on-disk pin' line");
    } else {
      if (!pinLine.includes(PIN_SHA)) {
        problems.push(`§1 current pin line lacks full sha256 ${PIN_SHA}`);
      }
      if (!pinLine.includes("377484264 B")) {
        problems.push("§1 current pin line lacks size 377484264 B");
      }
      if (!/2026-12-25 06:34:21(?:\.\d+)? -0500/.test(pinLine)) {
        problems.push(
          "§1 current pin line lacks mtime 2026-12-25 06:34:21 -0500",
        );
      }
      if (!pinLine.includes(NEW_BUILD_ID)) {
        problems.push(`§1 current pin line lacks BuildID ${NEW_BUILD_ID}`);
      }
      if (!/Version attribution:\s*\*\*1\.6\.4\b/.test(pinLine)) {
        problems.push("§1 current pin line lacks Version attribution 1.6.4");
      }
      const rest = pinLine.slice(pinLine.indexOf("Current on-disk pin"));
      const predecessorMarker =
        /a62a01d4|375415784|6499625b|agy\.1798198457780161992\.old|predecessor|superseded|\.old\b/i.exec(
          rest,
        );
      const currentClause = predecessorMarker
        ? rest.slice(0, predecessorMarker.index)
        : rest;
      if (
        currentClause.includes(OLD_PIN_SHA) ||
        currentClause.includes("375415784 B") ||
        currentClause.includes(OLD_BUILD_ID)
      ) {
        problems.push(
          "§1 current-pin clause retains old pin sha/size/BuildID",
        );
      }
      const firstSha = currentClause.match(/\b[0-9a-f]{64}\b/)?.[0] ?? "";
      const firstSize = currentClause.match(/\b\d+ B\b/)?.[0] ?? "";
      const firstBuild =
        currentClause.match(/\b[0-9a-f]{32}\b/)?.[0] ?? "";
      if (firstSha !== PIN_SHA) {
        problems.push(
          `§1 first pin sha256 after 'Current on-disk pin' is ${firstSha || "(none)"}, expected ${PIN_SHA}`,
        );
      }
      if (firstSize !== "377484264 B") {
        problems.push(
          `§1 first byte size after 'Current on-disk pin' is ${firstSize || "(none)"}, expected 377484264 B`,
        );
      }
      if (firstBuild !== NEW_BUILD_ID) {
        problems.push(
          `§1 first BuildID after 'Current on-disk pin' is ${firstBuild || "(none)"}, expected ${NEW_BUILD_ID}`,
        );
      }
    }
    const staticWindows = windowsAround(GT_S1, "0x12be245f", 240);
    if (
      !staticWindows.some(
        (window) =>
          window.includes("1.6.4") && /static|byte-search/i.test(window),
      )
    ) {
      problems.push("GT §1 lacks static 1.6.4 literal @0x12be245f");
    }
    const changelogEntries: ReadonlyArray<readonly [string, string]> = [
      ["0x9e68e58", "## 1.6.3"],
      ["0x9e6a5ff", "## 1.6.2"],
      ["0x9e6dabf", "## 1.6.1"],
    ];
    for (const [offset, heading] of changelogEntries) {
      if (
        !windowsAround(GT_S1, offset, 240).some((window) =>
          window.includes(heading),
        )
      ) {
        problems.push(`GT §1 lacks embedded changelog ${heading} @${offset}`);
      }
    }
    if (!GT_S1.includes("agy.1798198457780161992.old")) {
      problems.push(
        "GT §1 lacks preserved .old backup name agy.1798198457780161992.old",
      );
    }
    if (!GT_S1.includes(OLD_BUILD_ID)) {
      problems.push(
        `GT §1 lacks old BuildID ${OLD_BUILD_ID} as dated predecessor`,
      );
    }
    if (
      !windowsAround(GT_S1, "agy.1798198457780161992.old", 600).some((window) =>
        /preserved|backup|predecessor|superseded|dated|previous|old/i.test(window),
      )
    ) {
      problems.push(
        "GT §1 does not frame agy.1798198457780161992.old as dated predecessor",
      );
    }
    expect(
      problems,
      "GT §1 must pin agy 1.6.4 043f28fe… with re-audited evidence and dated predecessor backup",
    ).toEqual([]);
  });

  test("README attributes agy 1.6.4 and carries no stale 1.6.3 attribution", () => {
    const problems: string[] = [];
    const matches = Array.from(
      README.matchAll(/`agy`\s+(\d+\.\d+\.\d+)/g),
      (match) => match[1] ?? "",
    );
    if (matches.length === 0) {
      problems.push("README must attribute `agy` with a version");
    }
    for (const version of matches) {
      if (version !== "1.6.4") {
        problems.push(`README attributes \`agy\` ${version}, expected 1.6.4`);
      }
    }
    if (README.includes("1.6.3")) {
      problems.push("README still contains stale 1.6.3 text");
    }
    if (README.includes("mirrors the `agy` 1.6.3")) {
      problems.push("README retains 'mirrors the `agy` 1.6.3'");
    }
    if (README.includes("current `agy` 1.6.3 pin")) {
      problems.push("README retains 'current `agy` 1.6.3 pin'");
    }
    expect(
      problems,
      "README must attribute agy 1.6.4 and drop all 1.6.3 text",
    ).toEqual([]);
  });

  test("GT §§2–8/§4.1 cite only 043f28fe… lines with the re-audited live offsets", () => {
    const required: Array<{
      label: string;
      section: string;
      offsets: readonly string[];
    }> = [
      {
        label: "§2",
        section: GT_S2,
        offsets: [
          "0x94c2c4e",
          "0x9426672",
          "0x945e33e",
          "0x9484924",
          "0x94b2d78",
          "0x9471699",
          "0x92a9aeb",
          "0x94257d9",
          "0xfd404a2",
          "0xfd40510",
          "0xfd4050b",
          "0x9359ca6",
          "0x9525d70",
          "0x947928f",
          "0x9e6dabf",
          "0x93f495f",
          "0x93e4fbd",
          "0x94085b8",
        ],
      },
      {
        label: "§3",
        section: GT_S3,
        offsets: [
          "0x946c926",
          "0x946bc42",
          "0x3146a2b",
          "0x452c95a",
          "0xcf318b4",
          "0xcf318f7",
          "0xeec3bcb",
          "0xeec3c0d",
          "0x12d7cb22",
        ],
      },
      {
        label: "§4.1",
        section: GT_S41,
        offsets: [
          "0x95d1eac",
          "0x95bd093",
          "0x95c95e7",
          "0x95c96f5",
          "0x95c97af",
        ],
      },
      {
        label: "§5",
        section: GT_S5,
        offsets: ["0x92ee75a", "0x932cbea", "0x9303b36", "0x93189bb"],
      },
      {
        label: "§6",
        section: GT_S6,
        offsets: [
          "0x9e6dabf",
          "0x9e6dbe6",
          "0x9e6a5ff",
          "0x9e6b1da",
          "0x9e6a873",
          "0x9e68e58",
          "0x9e69359",
          "0x9e6a236",
          "0x9e6a3ad",
          "0x447fc12",
          "0x9536704",
        ],
      },
      {
        label: "§7",
        section: GT_S7,
        offsets: ["0x9e6a6cc", "0x92dbf1e", "0x92769e8"],
      },
      {
        label: "§8",
        section: GT_S8,
        offsets: [
          "0x9e6d7c8",
          "0x93af858",
          "0x92f28c3",
          "0x9332cf2",
          "0x93749d1",
          "0x937f9fa",
          "0x9359a54",
          "0x9380ada",
          "0x937f9e2",
          "0x935a11e",
          "0x93f03df",
          "0x946e20a",
          "0x936ff11",
          "0x93187f3",
          "0x93bd838",
          "0x950833c",
          "0x93e3329",
          "0x93caede",
          "0x93ef67f",
          "0x93bd2f8",
          "0x93e426b",
          "0x937fce2",
          "0x9318daa",
          "0x937d444",
          "0x966cf2a",
        ],
      },
    ];
    const problems: string[] = [];
    for (const { label, section, offsets } of required) {
      problems.push(
        ...offsetPinProblems(section, offsets).map(
          (problem) => `${label}: ${problem}`,
        ),
      );
    }
    const offsetSections: ReadonlyArray<readonly [string, string]> = [
      ["§2", GT_S2],
      ["§3", GT_S3],
      ["§4.1", GT_S41],
      ["§5", GT_S5],
      ["§6", GT_S6],
      ["§7", GT_S7],
      ["§8", GT_S8],
    ];
    for (const [label, section] of offsetSections) {
      for (const line of section.split("\n")) {
        if (/0x[0-9a-f]{5,}/i.test(line) && !line.includes(PIN_PREFIX)) {
          problems.push(
            `${label}: offset line lacks pin prefix ${PIN_PREFIX}: ${line.slice(0, 140)}`,
          );
        }
      }
    }
    const registrationWindows = windowsAround(GT_S2, "0xfd404a2", 320);
    if (
      !registrationWindows.some(
        (window) =>
          window.includes("0xfd40510") &&
          window.includes("0xfd4050b") &&
          window.includes(PIN_PREFIX),
      )
    ) {
      problems.push(
        "§2 must cite hidden --disable-memory registration range 0xfd404a2–0xfd40510 and hidden mark 0xfd4050b on a pin-prefixed line",
      );
    }
    expect(
      problems,
      "GT §§2–8/§4.1 must cite new-pin 043f28fe… offsets on every offset line",
    ).toEqual([]);
  });

  test("GT §3 records Count 1..10 and current 1.6.4 nesting fallback 5, not stale 10/mov $0xa", () => {
    const problems: string[] = [];
    const countWindows = [
      ...windowsAround(GT_S3, "Subagents[%d].Count", 280),
      ...windowsAround(GT_S3, "Subagents[].Count", 280),
    ];
    if (countWindows.length === 0) {
      problems.push("GT §3 omits Subagents[%d].Count");
    } else if (
      !countWindows.some((window) =>
        /between\s+1\s+and\s+10\b|1\s*(?:\.{2,3}|…|–|-|to)\s*10\b/.test(
          window,
        ),
      )
    ) {
      problems.push("GT §3 does not record Subagents[%d].Count bounded 1..10");
    }
    const codeRanges: ReadonlyArray<readonly [string, string]> = [
      ["0xcf318b4", "0xcf318f7"],
      ["0xeec3bcb", "0xeec3c0d"],
    ];
    for (const [low, high] of codeRanges) {
      const ok = GT_S3.split("\n").some(
        (line) =>
          line.includes(low) &&
          line.includes(high) &&
          line.includes(PIN_PREFIX),
      );
      if (!ok) {
        problems.push(
          `GT §3 lacks current-pin code range ${low}–${high} with pin prefix ${PIN_PREFIX} on same line`,
        );
      }
    }
    const depthWindows = windowsAround(GT_S3, "nesting depth", 380);
    const currentFallback5 = depthWindows.some(
      (window) =>
        /maximum|max/i.test(window) &&
        /mov\s+\$0x5\b/i.test(window) &&
        /cmove/i.test(window) &&
        /fallback|default|unset/i.test(window) &&
        (/max(?:imum)?\s+nesting\s+depth[^.\n]{0,24}\b5\b/i.test(window) ||
          /fallback[^.\n]{0,50}\b5\b/i.test(window) ||
          /\b5\b[^.\n]{0,30}fallback/i.test(window)),
    );
    if (!currentFallback5) {
      problems.push(
        "GT §3 must record current max subagent nesting depth fallback 5 via mov $0x5/cmove when unset",
      );
    }
    if (/mov\s+\$0xa\b/i.test(GT_S3)) {
      problems.push("GT §3 retains stale mov $0xa");
    }
    if (
      depthWindows.some((window) =>
        /max(?:imum)?\s+nesting\s+depth[^.\n]{0,30}\b10\b|fallback[^.\n]{0,50}\b10\b/i.test(
          window,
        ),
      )
    ) {
      problems.push(
        "GT §3 still claims max nesting depth 10 / fallback 10 as current",
      );
    }
    expect(
      problems,
      "GT §3 must record Subagents[%d].Count 1..10 and current max nesting fallback 5 (mov $0x5/cmove), not 10",
    ).toEqual([]);
  });

  test("GT §6/§7/§8 record re-audited counts, env gates and attribution anchors", () => {
    const problems: string[] = [];
    const featureFlagMatch = /FeatureFlag[^×]{0,160}×\s*(\d+)/.exec(GT_S6);
    if (featureFlagMatch?.[1] !== "42") {
      problems.push(
        `§6 FeatureFlag count is ${featureFlagMatch?.[1] ?? "(missing)"}, expected ×42 (not ×43)`,
      );
    }
    const tryAcquireWindows = windowsAround(GT_S6, "TryAcquire", 200);
    if (!tryAcquireWindows.some((window) => /×\s*9\b/.test(window))) {
      problems.push("§6 lacks generic TryAcquire ×9");
    }
    const gateTryAcquireWindows = windowsAround(
      GT_S6,
      "Gate.TryAcquire",
      220,
    );
    if (
      gateTryAcquireWindows.length === 0 ||
      !gateTryAcquireWindows.some((window) =>
        /\b0\b|zero|withdrawn/i.test(window),
      )
    ) {
      problems.push("§6 lacks Gate.TryAcquire withdrawn/×0 evidence");
    }
    if (
      !windowsAround(GT_S6, "0x447fc12", 260).some(
        (window) =>
          window.includes("UserPromptSubmit") && /×\s*18\b/.test(window),
      )
    ) {
      problems.push("§6 lacks UserPromptSubmit ×18 @0x447fc12");
    }
    if (
      !windowsAround(GT_S6, "0x9536704", 260).some(
        (window) =>
          window.includes("Agent Plugins 1.1.0") && /×\s*4\b/.test(window),
      )
    ) {
      problems.push("§6 lacks Agent Plugins 1.1.0 ×4 @0x9536704");
    }
    if (
      !windowsAround(GT_S6, "BeforeTool", 220).some(
        (window) =>
          window.includes("BeforeAgent") && /×\s*0\b/.test(window),
      )
    ) {
      problems.push("§6 lacks BeforeTool/BeforeAgent ×0");
    }
    if (
      !windowsAround(GT_S7, "0x92dbf1e", 240).some(
        (window) =>
          window.includes("needs review") && /×\s*2\b/.test(window),
      )
    ) {
      problems.push("§7 lacks `needs review` ×2 first @0x92dbf1e");
    }
    if (
      !windowsAround(GT_S7, "0x92769e8", 240).some(
        (window) =>
          window.includes("needs_review") && /×\s*1\b/.test(window),
      )
    ) {
      problems.push("§7 lacks `needs_review` ×1 @0x92769e8");
    }
    const distinctWindows = windowsAround(GT_S8, "enable-*", 260).filter(
      (window) => /distinct/i.test(window),
    );
    if (distinctWindows.length === 0) {
      problems.push("§8 lacks distinct enable-* count");
    } else {
      if (!distinctWindows.some((window) => /\b278\b/.test(window))) {
        problems.push("§8 distinct enable-* count is not 278");
      }
      if (distinctWindows.some((window) => /\b282\b/.test(window))) {
        problems.push("§8 distinct enable-* window still cites stale 282");
      }
    }
    const envGates: Array<{
      name: string;
      offsets: readonly string[];
      count: number;
    }> = [
      {
        name: "AGY_CLI_DISABLE_AUTO_UPDATE",
        offsets: ["0x93af858"],
        count: 2,
      },
      { name: "AGY_CLI_SWARM_BEE", offsets: ["0x92f28c3"], count: 1 },
      { name: "JETSKI_SWARM_BACKEND", offsets: ["0x9332cf2"], count: 1 },
      { name: "JETSKI_SWARM_NODE_LABEL", offsets: ["0x93749d1"], count: 1 },
      { name: "AGY_ENABLE_SHARED_SERVER", offsets: ["0x937f9fa"], count: 1 },
      { name: "AGY_LLM_GATEWAY_MODELS", offsets: ["0x9359a54"], count: 2 },
      { name: "AGY_LLM_GATEWAY_TIER_", offsets: ["0x9380ada"], count: 3 },
      { name: "AGY_CLI_VERSION_OVERRIDE", offsets: ["0x937f9e2"], count: 1 },
      { name: "ANTIGRAVITY_LS_ADDRESS", offsets: ["0x935a11e"], count: 26 },
      {
        name: "AGY_CLI_DISABLE_SAFETY_FILTERING",
        offsets: ["0x93f03df"],
        count: 1,
      },
      {
        name: "AGY_CLI_ALLOW_AUTO_AGENT_MODE_WITHOUT_SANDBOX",
        offsets: ["0x946e20a"],
        count: 1,
      },
      { name: "AGY_LLM_GATEWAY_API_KEY", offsets: ["0x936ff11"], count: 1 },
      { name: "AGY_LLM_GATEWAY_URL", offsets: ["0x93187f3"], count: 1 },
      {
        name: "AGY_LLM_GATEWAY_EXTRA_MODELS",
        offsets: ["0x93bd838", "0x950833c"],
        count: 2,
      },
      {
        name: "AGY_CLI_MODEL_MAX_OUTPUT_TOKENS",
        offsets: ["0x93e3329"],
        count: 1,
      },
      {
        name: "AGY_CLI_MODEL_API_MAX_RETRIES",
        offsets: ["0x93caede"],
        count: 1,
      },
      {
        // #738: singular literal (trailing S is the adjacent Server exited string)
        name: "AGY_CLI_MODEL_EXPERIMENT_PROFILE",
        offsets: ["0x93ef67f"],
        count: 1,
      },
      {
        name: "AGY_CLI_INTERACTIVE_HEADLESS",
        offsets: ["0x93bd2f8"],
        count: 1,
      },
      {
        name: "AGY_CLI_NONINTERACTIVE_HEADLESS",
        offsets: ["0x93e426b"],
        count: 1,
      },
      { name: "AGY_REMOTE_AGENT_BACKEND", offsets: ["0x937fce2"], count: 1 },
      { name: "AGY_ALLOWED_DOMAINS", offsets: ["0x9318daa"], count: 1 },
      {
        name: "AGY_BUSINESS_PAYGO_TIER",
        offsets: ["0x937d444", "0x966cf2a"],
        count: 2,
      },
    ];
    for (const gate of envGates) {
      for (const offset of gate.offsets) {
        const countPattern = new RegExp(`×\\s*${gate.count}\\b`);
        if (
          !windowsAround(GT_S8, offset, 260).some(
            (window) =>
              window.includes(gate.name) && countPattern.test(window),
          )
        ) {
          problems.push(
            `§8 env gate ${gate.name} lacks ${offset} with ×${gate.count}`,
          );
        }
      }
    }
    if (
      !windowsAround(GT_S8, "AGY_MODEL", 200).some((window) =>
        /×\s*0\b|\b0\b/.test(window),
      )
    ) {
      problems.push("§8 lacks AGY_MODEL ×0 negative control");
    }
    expect(
      problems,
      "GT §6/§7/§8 must record the #687 re-audited counts and env-gate inventory",
    ).toEqual([]);
  });

  test("GT §6 records embedded 1.6.3 changelog items with static-only hedge", () => {
    const problems: string[] = [];
    const combined = `${GT_S1}\n${GT_S6}`;
    if (
      !windowsAround(combined, "0x9e68e58", 260).some((window) =>
        /## 1\.6\.3|1\.6\.3[^.\n]{0,40}changelog|embedded[^.\n]{0,60}1\.6\.3/i.test(
          window,
        ),
      )
    ) {
      problems.push(
        "GT §1/§6 lack embedded 1.6.3 changelog top ## 1.6.3 @0x9e68e58",
      );
    }
    const sentenceChecks: Array<{
      offset: string;
      label: string;
      patterns: readonly RegExp[];
    }> = [
      {
        offset: "0x9e6a236",
        label: "1.6.3 plugin metadata/MCP config comments/trailing commas",
        patterns: [
          /plugin/i,
          /mcp/i,
          /comment/i,
          /trailing[- ]comma/i,
          /static/i,
          /changelog|embedded/i,
        ],
      },
      {
        offset: "0x9e6a3ad",
        label: "1.6.3 nested-untracked-repo worktree skip",
        patterns: [
          /nested/i,
          /untracked/i,
          /worktree/i,
          /subagent/i,
          /swarm/i,
          /run_workflow/i,
          /static/i,
          /changelog|embedded/i,
        ],
      },
    ];
    for (const check of sentenceChecks) {
      const windows = windowsAround(GT_S6, check.offset, 360);
      if (windows.length === 0) {
        problems.push(`§6 omits ${check.label} offset ${check.offset}`);
        continue;
      }
      if (
        !windows.some((window) =>
          check.patterns.every((pattern) => pattern.test(window)),
        )
      ) {
        problems.push(
          `§6 ${check.offset} does not record ${check.label} as static embedded-changelog evidence`,
        );
      }
      if (
        !windows.some(
          (window) =>
            /static/i.test(window) &&
            /only|unproven|not .*proven|no runtime|semantics/i.test(window),
        )
      ) {
        problems.push(
          `§6 ${check.offset} lacks static-only/hedged wording (no runtime semantics claimed)`,
        );
      }
    }
    if (/startup[- ]race/i.test(GT_S6)) {
      const windows = windowsAround(GT_S6, "0x9e69359", 340);
      if (
        !windows.some(
          (window) =>
            /startup[- ]race/i.test(window) &&
            /admin|sandbox|remote permission/i.test(window),
        )
      ) {
        problems.push(
          "§6 references the 1.6.3 startup race but lacks its changelog sentence @0x9e69359",
        );
      }
      if (
        !windows.some(
          (window) => /static|embedded|changelog/i.test(window),
        )
      ) {
        problems.push(
          "§6 1.6.3 startup-race evidence is not hedged as static/embedded changelog",
        );
      }
    }
    expect(
      problems,
      "GT §6 must record issue #687 1.6.3 changelog items with static-only hedge",
    ).toEqual([]);
  });

  test("GT no longer cites the superseded a62a01d4… pin offsets", () => {
    const staleOffsets = [
      "0x9400db0",
      "0x9364a55",
      "0x932ea74",
      "0x9da061c",
      "0x9da3adc",
      "0x9dd60d6",
      "0x95038c3",
      "0x950c188",
      "0x922d5cc",
      "0x926b840",
      "0x924290f",
      "0x92576bc",
      "0x9332fb4",
      "0x93236cc",
      "0x9346b23",
      "0x93a9ed3",
      "0x93aab5f",
      "0x12be2631",
      "0xce132f4",
      "0xeda9bcb",
      "0x921add0",
      "0x91b5ad4",
    ];
    const retained = staleOffsets.filter((offset) =>
      new RegExp(`${offset}(?![0-9a-f])`, "i").test(GT),
    );
    expect(
      retained,
      "GT must not retain stale a62a01d4… pin offsets (keep old→new recount in NOTES)",
    ).toEqual([]);
  });

  test("docs/NOTES.md carries a dated #687 recount with identity, table rows and provenance", () => {
    const problems: string[] = [];
    const lines = NOTES.split("\n");
    const start = lines.findIndex((line) => /^#{2,3}\s+.*#687\b/.test(line));
    if (start < 0) {
      problems.push("NOTES lacks a heading mentioning #687");
      expect(
        problems,
        "NOTES must add a dated #687 recount section",
      ).toEqual([]);
      return;
    }
    let end = lines.length;
    for (let i = start + 1; i < lines.length; i += 1) {
      if (/^##\s/.test(lines[i] ?? "")) {
        end = i;
        break;
      }
    }
    const section = lines.slice(start, end).join("\n");
    if (!section.slice(0, 500).includes("2026-12-25")) {
      problems.push("#687 NOTES section is not dated 2026-12-25");
    }
    const requiredText: Array<readonly [string, string]> = [
      ["new full sha256", PIN_SHA],
      ["old full sha256", OLD_PIN_SHA],
      ["new BuildID", NEW_BUILD_ID],
      ["old BuildID", OLD_BUILD_ID],
      ["new byte size", "377484264"],
      ["old byte size", "375415784"],
      ["new mtime", "2026-12-25 06:34:21"],
      ["old mtime", "2026-12-23 02:43:12"],
      ["old backup filename", "agy.1798198457780161992.old"],
      ["static 1.6.4 literal offset", "0x12be245f"],
      ["embedded changelog top 1.6.3 offset", "0x9e68e58"],
      ["old historical bundle pin d44ab3fb", "d44ab3fb"],
      ["old live-observation pin a62a01d4", "a62a01d4"],
      ["old subagent fallback immediate mov $0xa", "mov $0xa"],
      ["new subagent fallback immediate mov $0x5", "mov $0x5"],
    ];
    for (const [label, needle] of requiredText) {
      if (!section.includes(needle)) {
        problems.push(`NOTES #687 section lacks ${label} (${needle})`);
      }
    }
    if (!/1\.6\.4/.test(section)) {
      problems.push("NOTES #687 section lacks 1.6.4");
    }
    if (!/1\.6\.3/.test(section)) {
      problems.push("NOTES #687 section lacks 1.6.3");
    }
    if (
      !/static/i.test(section) ||
      !/live\s+binary|byte-search|re-?audit/i.test(section)
    ) {
      problems.push(
        "NOTES #687 section must describe static re-audit on the live binary",
      );
    }
    if (
      !/no\s+`?agy`?\s+(?:execution|executed|run|invocation|model turn)|without\s+(?:executing|running)\s+`?agy`?|`?agy`?\s+(?:was\s+)?not\s+(?:executed|run|invoked)/i.test(
        section,
      )
    ) {
      problems.push("NOTES #687 section must state no agy execution");
    }
    const provenanceWindows = [
      ...windowsAround(section, "d44ab3fb", 400),
      ...windowsAround(section, "a62a01d4", 400),
    ];
    if (
      !provenanceWindows.some((window) =>
        /dated|historical|provenance/i.test(window),
      )
    ) {
      problems.push(
        "NOTES #687 section does not mark old d44ab3fb/a62a01d4 evidence as dated historical provenance",
      );
    }
    if (
      !provenanceWindows.some((window) =>
        /not\s+(?:re-?executed|re-?run|re-?audited|re-?proven)/i.test(window),
      )
    ) {
      problems.push(
        "NOTES #687 section must state old d44ab3fb/a62a01d4 bundles were not re-executed",
      );
    }
    const rowChecks: Array<{
      label: string;
      labelPattern: RegExp;
      oldPattern: RegExp;
      newPattern: RegExp;
    }> = [
      {
        label: "--settings 0x9400db0 -> 0x94c2c4e",
        labelPattern: /--settings/,
        oldPattern: /0x9400db0(?![0-9a-f])/i,
        newPattern: /0x94c2c4e(?![0-9a-f])/i,
      },
      {
        label: "--model 0x9364a55 -> 0x9426672",
        labelPattern: /--model/,
        oldPattern: /0x9364a55(?![0-9a-f])/i,
        newPattern: /0x9426672(?![0-9a-f])/i,
      },
      {
        label: "FeatureFlag 43 -> 42",
        labelPattern: /featureflag/i,
        oldPattern: /\b43\b/,
        newPattern: /\b42\b/,
      },
      {
        label: "distinct enable-* 282 -> 278",
        labelPattern: /enable-\*|distinct/i,
        oldPattern: /\b282\b/,
        newPattern: /\b278\b/,
      },
      {
        label: "AGY_CLI_DISABLE_SAFETY_FILTERING 0x932ea74 -> 0x93f03df",
        labelPattern: /AGY_CLI_DISABLE_SAFETY_FILTERING/,
        oldPattern: /0x932ea74(?![0-9a-f])/i,
        newPattern: /0x93f03df(?![0-9a-f])/i,
      },
      {
        label: "subagent nesting fallback mov $0xa/10 -> mov $0x5/5",
        labelPattern: /nesting|fallback|subagent|mov\s+\$0x/i,
        oldPattern:
          /mov\s+\$0xa\b|fallback[^|\n]{0,40}\b10\b|nesting[^|\n]{0,40}\b10\b/i,
        newPattern:
          /mov\s+\$0x5\b|fallback[^|\n]{0,40}\b5\b|nesting[^|\n]{0,40}\b5\b/i,
      },
    ];
    const sectionLines = section.split("\n");
    for (const row of rowChecks) {
      const found = sectionLines.some(
        (line) =>
          row.labelPattern.test(line) &&
          row.oldPattern.test(line) &&
          row.newPattern.test(line),
      );
      if (!found) {
        problems.push(
          `NOTES #687 section lacks old→new recount row: ${row.label}`,
        );
      }
    }
    const retainedPattern =
      /(?:historical|history|prior|earlier|existing|previous|older)[\s\S]{0,260}(?:retain|preserved|kept|intact|unchanged|as[- ]is|not (?:rewritten|deleted|removed|falsified))/i;
    const retainedReverse =
      /(?:retain|preserved|kept|intact|unchanged|as[- ]is|not (?:rewritten|deleted|removed|falsified))[\s\S]{0,260}(?:historical|history|prior|earlier|existing|previous|older)/i;
    if (!retainedPattern.test(section) && !retainedReverse.test(section)) {
      problems.push(
        "NOTES #687 section does not note historical sections retained",
      );
    }
    expect(
      problems,
      "NOTES #687 recount section must record old/new pin evidence, recount rows and provenance",
    ).toEqual([]);
  });
});
