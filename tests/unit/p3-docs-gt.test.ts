import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Deterministic repo-only guards for P3 docs-gt (Epic #649):
 * #635 #571 #569 #568 #567 #564 #522 #521 #520 #519 #518 #517.
 *
 * These read only committed repository files (docs + source) so they run in
 * CI without the installed target binary, live home state, or trace bundles.
 * The issue repro evidence was statically re-verified at authoring time (see
 * the worker report); these guards keep the documented contract from
 * regressing once the doc fixes land.
 */

const REPO_ROOT = join(import.meta.dir, "..", "..");
const PIN_PREFIX = "043f28fe";
const PIN_SHA =
  "043f28fec0cb2dcf11e48e3789bef1c3588ed820a852bb0f02ddcd666132c9b9";

function readRepo(rel: string): string {
  return readFileSync(join(REPO_ROOT, rel), "utf8");
}

const GT = readRepo("docs/GROUND_TRUTH.md");
const NOTES = readRepo("docs/NOTES.md");
const SOURCE_FILES: Record<string, string> = {
  "src/core/index.ts": readRepo("src/core/index.ts"),
  "src/cli/index.ts": readRepo("src/cli/index.ts"),
  "src/plugin/index.ts": readRepo("src/plugin/index.ts"),
};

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

const GT_S2 = sectionBetween(GT, /^## 2\./, /^## 3\./);
const GT_S3 = sectionBetween(GT, /^## 3\./, /^## 4\./);
const GT_S4 = sectionBetween(GT, /^## 4\./, /^## 5\./);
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

function anyWindow(
  text: string,
  needle: string,
  radius: number,
  predicate: (window: string) => boolean,
): boolean {
  return windowsAround(text, needle, radius).some(predicate);
}

function offsetPinProblems(section: string, offsets: readonly string[]): string[] {
  const problems: string[] = [];
  const lines = section.split("\n");
  for (const offset of offsets) {
    const matches = lines.filter((line) => line.includes(offset));
    if (matches.length === 0) {
      problems.push(`${offset} not found`);
    } else if (!matches.some((line) => line.includes(PIN_PREFIX))) {
      problems.push(`${offset} found without same-line pin prefix ${PIN_PREFIX}`);
    }
  }
  return problems;
}

describe("P3 docs-gt regressions (#635/#571/#569/#568/#567/#564/#522/#521/#520/#519/#518/#517)", () => {
  test("#635 GT §4.1 models agy 1.6.3 swarm join action with backend/brief_seq/swarm params and offsets", () => {
    const problems: string[] = [];
    const section = GT_S41;
    if (!/\bjoin\b/.test(section)) {
      problems.push("GT §4.1 does not mention the swarm `join` action");
    }
    if (!section.includes("brief_seq")) {
      problems.push("GT §4.1 omits the `brief_seq` join parameter");
    }
    if (!section.includes("backend")) {
      problems.push("GT §4.1 omits the `backend` parameter");
    }
    const backendWindows = windowsAround(section, "backend", 220);
    if (
      !backendWindows.some(
        (window) =>
          /\bauto\b/.test(window) &&
          /\bspanner\b/.test(window) &&
          /\blocal\b/.test(window),
      )
    ) {
      problems.push("GT §4.1 does not record backend enum auto|spanner|local");
    }
    const joinWindows = windowsAround(section, "join", 500);
    if (
      !joinWindows.some(
        (window) =>
          window.includes("brief_seq") &&
          window.includes("backend") &&
          /\bswarm\b/.test(window),
      )
    ) {
      problems.push(
        "join action is not documented with its backend/brief_seq/swarm parameters",
      );
    }
    problems.push(
      ...offsetPinProblems(section, [
        "0x95c95e7",
        "0x95c96f5",
        "0x95c97af",
      ]),
    );
    const joinEvidenceWithPin = ["0x95d1eac", "0x95bd093"].some((offset) =>
      section
        .split("\n")
        .some((line) => line.includes(offset) && line.includes(PIN_PREFIX)),
    );
    if (!joinEvidenceWithPin) {
      problems.push(
        "GT §4.1 lacks join description/skill offset (0x95bd093/0x95d1eac) with pin prefix",
      );
    }
    expect(
      problems,
      "GT §4.1 must model agy 1.6.3 swarm join action and params with offsets",
    ).toEqual([]);
  });

  test("#635 GT/NOTES flag repo schema omission as needs-code (no fake shipped schema)", () => {
    const contexts = [
      ...windowsAround(GT_S41, "join", 300),
      ...windowsAround(GT_S41, "brief_seq", 300),
      ...windowsAround(GT_S41, "0x95c95e7", 300),
      ...windowsAround(NOTES, "join", 300),
      ...windowsAround(NOTES, "brief_seq", 300),
    ];
    const flagged = contexts.some((window) =>
      /needs[- ]code|needs? (?:a )?code|requires? (?:a )?code|not shipped|omitted (?:from|in) (?:repo|src)|repo[^.]{0,90}(?:omits?|lacks?|has no)|schema change (?:not planned|deferred)/i.test(
        window,
      ),
    );
    expect(
      flagged,
      "GT §4.1/NOTES must flag repo tools omitting join/backend/brief_seq as needs-code (shipped schema change not planned)",
    ).toBe(true);
  });

  test("#571 GT §2 documents hidden --disable-memory root flag with usage, hidden mark, parser acceptance and offsets", () => {
    const problems: string[] = [];
    const section = GT_S2;
    if (!section.includes("Disable agent memory for this session")) {
      problems.push(
        "GT §2 omits the --disable-memory usage string 'Disable agent memory for this session'",
      );
    }
    if (!section.includes("--disable-memory")) {
      problems.push("GT §2 omits --disable-memory");
    }
    problems.push(
      ...offsetPinProblems(section, ["0x92a9aeb", "0x94257d9"]),
    );
    const registrationLines = section
      .split("\n")
      .filter((line) => /0xfd40[0-9a-f]{3}/i.test(line));
    if (
      !registrationLines.some((line) => line.includes(PIN_PREFIX))
    ) {
      problems.push(
        "GT §2 lacks registration/hidden-mark offset in 0xfd404a2-0xfd40510 range with pin prefix",
      );
    }
    const usageWindows = windowsAround(
      section,
      "Disable agent memory for this session",
      550,
    );
    if (!usageWindows.some((window) => /\bhidden\b/i.test(window))) {
      problems.push("GT §2 does not mark --disable-memory as hidden");
    }
    if (!usageWindows.some((window) => window.includes("--help"))) {
      problems.push("GT §2 does not record that --help omits --disable-memory");
    }
    if (
      !usageWindows.some(
        (window) => /\broot\b/i.test(window) && /accept|parser/i.test(window),
      )
    ) {
      problems.push(
        "GT §2 does not record root-parser acceptance of --disable-memory",
      );
    }
    if (
      !anyWindow(section, "--disable-memory", 450, (window) =>
        window.includes("--remote-agent"),
      )
    ) {
      problems.push("GT §2 lacks --disable-memory --remote-agent conflict");
    }
    expect(
      problems,
      "GT §2 must model hidden root flag --disable-memory with usage and offsets",
    ).toEqual([]);
  });

  test("#569 GT §2/§6 records 1.6.3 admin-control and remote permission preset precedence over skip/sandbox flags", () => {
    const text = `${GT_S2}\n${GT_S6}`;
    const problems: string[] = [];
    if (!/admin\s+(?:control|controls|policy|policies)/i.test(text)) {
      problems.push("GT §2/§6 omits admin controls/policy");
    }
    if (!/remote\s+permission\s+preset|permission\s+preset/i.test(text)) {
      problems.push("GT §2/§6 omits the remote permission preset");
    }
    const adminOk = windowsAround(text, "admin", 450).some(
      (window) =>
        /--dangerously-skip-permissions|--sandbox/.test(window) &&
        /precedence|wins|outweigh|override/i.test(window) &&
        /1\.6\.3|changelog|startup race/i.test(window),
    );
    if (!adminOk) {
      problems.push(
        "GT §2/§6 does not record 1.6.3 precedence of admin controls over --dangerously-skip-permissions/--sandbox",
      );
    }
    const presetOk = windowsAround(text, "permission preset", 450).some(
      (window) =>
        /--dangerously-skip-permissions|--sandbox/.test(window) &&
        /precedence|wins|outweigh|override/i.test(window),
    );
    if (!presetOk) {
      problems.push(
        "GT §2/§6 does not record remote permission preset precedence over both flags",
      );
    }
    expect(
      problems,
      "GT §2/§6 must record 1.6.3 admin-control + remote-permission-preset precedence",
    ).toEqual([]);
  });

  test("#568 GT §5 scopes skill-alias defaults per surface (workflow inherit vs conversations/automation flash)", () => {
    const problems: string[] = [];
    const section = GT_S5;
    for (const alias of ["inherit", "flash_lite", "flash", "pro"]) {
      if (!section.includes(alias)) {
        problems.push(`GT §5 omits skill alias ${alias}`);
      }
    }
    if (/Skill aliases:[^\n]*\(default `flash`\)/.test(section)) {
      problems.push(
        "GT §5 keeps the unqualified 'Skill aliases ... (default `flash`)' contradiction",
      );
    }
    const workflowWindows = [
      ...windowsAround(section, "workflow", 350),
      ...windowsAround(section, "run-workflow", 350),
      ...windowsAround(section, "agent()", 350),
    ];
    if (
      !workflowWindows.some(
        (window) => window.includes("inherit") && /default/i.test(window),
      )
    ) {
      problems.push(
        "GT §5 does not scope workflow agent() model default to inherit",
      );
    }
    const surfaceWindows = [
      ...windowsAround(section, "conversations", 350),
      ...windowsAround(section, "automation", 350),
    ];
    if (
      !surfaceWindows.some(
        (window) => /flash/.test(window) && /default/i.test(window),
      )
    ) {
      problems.push(
        "GT §5 does not scope conversations/automation model default to flash",
      );
    }
    expect(
      problems,
      "GT §5 must scope skill-alias defaults per surface",
    ).toEqual([]);
  });

  test("#567 GT §2 plugin uninstall --help anomaly updated to 1.6.3 not-installed error", () => {
    const problems: string[] = [];
    const section = GT_S2;
    const windows = windowsAround(section, "plugin uninstall --help", 600);
    if (windows.length === 0) {
      problems.push("GT §2 omits the plugin uninstall --help anomaly");
    } else {
      const combined = windows.join("\n");
      if (!combined.includes('plugin "--help" is not installed')) {
        problems.push(
          'GT §2 anomaly lacks the 1.6.3 error text plugin "--help" is not installed',
        );
      }
      if (!/\bexit 1\b|\bexit code 1\b/.test(combined)) {
        problems.push("GT §2 anomaly lacks exit 1");
      }
      if (
        !/0[- ]byte|0 B|empty stdout|stdout[^.\n]{0,30}(?:0|empty)|stdout 0/i.test(
          combined,
        )
      ) {
        problems.push("GT §2 anomaly lacks 0-byte stdout");
      }
      if (!/1\.6\.2|changelog/i.test(combined)) {
        problems.push("GT §2 anomaly lacks the 1.6.2 changelog fix evidence");
      }
    }
    if (section.includes('Uninstalled plugin "--help"')) {
      problems.push(
        'GT §2 retains the stale `Uninstalled plugin "--help"` anomaly',
      );
    }
    expect(
      problems,
      "GT §2 must update plugin uninstall --help anomaly to 1.6.3 exit 1 not-installed error",
    ).toEqual([]);
  });

  test("#564 GT §3/§4 records binary subagent tool surface and nesting depth default 5 with offsets", () => {
    const problems: string[] = [];
    const text = `${GT_S3}\n${GT_S4}`;
    for (const tool of [
      "invoke_subagent",
      "define_subagent",
      "manage_subagents",
    ]) {
      if (!text.includes(tool)) {
        problems.push(`GT §3/§4 omits binary subagent tool ${tool}`);
      }
    }
    if (!/Subagents\[\]\.Count|Subagents\[%d\]\.Count/.test(text)) {
      problems.push("GT §3/§4 omits Subagents[].Count validation");
    }
    if (
      !/(?:between\s+1\s+and\s+10|1\s*(?:\.{2,3}|…|–|-|to)\s*10)/.test(text)
    ) {
      problems.push("GT §3/§4 does not record Subagents[].Count bounded 1..10");
    }
    const depthWindows = windowsAround(text, "nesting depth", 340);
    const currentFallback5 = depthWindows.some(
      (window) =>
        /maximum|max/i.test(window) &&
        /fallback|default|unset|cmove/i.test(window) &&
        (/mov\s+\$0x5\b/i.test(window) ||
          /fallback[^.\n]{0,40}\b5\b|max(?:imum)?\s+nesting\s+depth\s+5\b/i.test(
            window,
          )) &&
        /cmove|mov\s+\$0x5\b/i.test(window),
    );
    if (!currentFallback5) {
      problems.push(
        "GT §3/§4 does not record max subagent nesting depth fallback/default 5 (mov $0x5/cmove)",
      );
    }
    const staleFallback10 = depthWindows.some((window) =>
      /mov\s+\$0xa\b|max(?:imum)?\s+nesting\s+depth\s+10\b|fallback[^.\n]{0,40}\b10\b/i.test(
        window,
      ),
    );
    if (staleFallback10) {
      problems.push(
        "GT §3/§4 retains stale max subagent nesting depth fallback 10 / mov $0xa",
      );
    }
    if (!text.includes("invoke-subagent-config")) {
      problems.push("GT §3/§4 omits invoke-subagent-config default blob");
    }
    const configWindows = windowsAround(text, "invoke-subagent-config", 320);
    if (
      !configWindows.some(
        (window) =>
          window.includes("always_inherit_model") &&
          window.includes("enabled") &&
          /\btrue\b/.test(window) &&
          /\bfalse\b/.test(window),
      )
    ) {
      problems.push(
        "GT §3/§4 lacks invoke-subagent-config enabled/always_inherit_model defaults",
      );
    }
    problems.push(
      ...offsetPinProblems(text, ["0x946bc42", "0x946c926", "0x12d7cb22"]),
    );
    const codeOffsetWithPin = [
      "0xcf318b4",
      "0xcf318d4",
      "0xeec3bcb",
      "0xeec3bee",
    ].some((offset) =>
      text
        .split("\n")
        .some((line) => line.includes(offset) && line.includes(PIN_PREFIX)),
    );
    if (!codeOffsetWithPin) {
      problems.push(
        "GT §3/§4 lacks the subagent nesting code offsets (0xcf318b4/0xeec3bcb/...) with pin prefix",
      );
    }
    expect(
      problems,
      "GT §3/§4 must record binary subagent tools, Count 1..10 and max nesting fallback 5 with offsets",
    ).toEqual([]);
  });

  test("#564 GT clarifies repo host depth-2 is distinct and config-gated", () => {
    const text = `${GT_S3}\n${GT_S4}`;
    const depthWindows = windowsAround(text, "depth", 420);
    const ok = depthWindows.some(
      (window) =>
        /\b2\b/.test(window) &&
        /host/i.test(window) &&
        /config[- ]gated|subagent_depth|config/i.test(window) &&
        /distinct|separate|different|not\b|versus|vs\.?/i.test(window),
    );
    expect(
      ok,
      "GT §3/§4 must clarify repo host depth-2 is distinct from agy's depth cap and config-gated",
    ).toBe(true);
  });

  test("#522 GT §6/§7/§8 syncs embedded 1.6.2 changelog semantics", () => {
    const problems: string[] = [];
    const s6 = GT_S6;
    const s7 = GT_S7;
    const s8 = GT_S8;
    const text = `${s6}\n${s7}\n${s8}`;
    if (!/1\.6\.2/.test(text)) {
      problems.push("GT §§6-8 do not cite the embedded 1.6.2 changelog");
    }
    const hooksReadOnly = windowsAround(text, "/hooks", 320).some(
      (window) =>
        /read[- ]only/i.test(window) &&
        /Agent Plugins/i.test(window) &&
        /list/i.test(window),
    );
    if (!hooksReadOnly) {
      problems.push(
        "GT §§6-7 do not record /hooks now listing Agent Plugins hooks marked read-only",
      );
    }
    if (
      /spec-format `hooks\.json` entries are not listed in `\/hooks`/.test(s6)
    ) {
      problems.push(
        "GT §6 still states the stale spec-format hooks.json entries are not listed in /hooks claim",
      );
    }
    const askWins = windowsAround(text, "ask", 300).some(
      (window) =>
        /allow/i.test(window) &&
        /no longer overrides|always wins|wins|precedence/i.test(window) &&
        /current conversation/i.test(window),
    );
    if (!askWins) {
      problems.push(
        "GT §§6-8 do not record saved allow no longer overriding ask (ask wins unless approved for the current conversation)",
      );
    }
    const browserDownloads = windowsAround(text, "browser download", 320).some(
      (window) => /strict/i.test(window) && /allow/i.test(window),
    );
    if (!browserDownloads) {
      problems.push(
        "GT §§6-8 do not record strict permission mode prompting for browser downloads with saved allow",
      );
    }
    const needsReview = windowsAround(text, "needs review", 350).some(
      (window) => /plugin/i.test(window),
    );
    const reviewState = /needs_review|needs-review|review[- ]gated|awaiting review/i.test(
      text,
    );
    if (!needsReview || !reviewState) {
      problems.push(
        "GT §§6-7 do not record the /plugin review step and needs review badge/needs_review state",
      );
    }
    const pluginReview = windowsAround(text, "/plugin", 350).some(
      (window) => /review/i.test(window) && /hooks/i.test(window),
    );
    if (!pluginReview) {
      problems.push(
        "GT §§6-7 do not record the /plugin review step showing a plugin's hooks",
      );
    }
    const autoUpdateTruthy = windowsAround(
      s8,
      "AGY_CLI_DISABLE_AUTO_UPDATE",
      650,
    ).some(
      (window) =>
        /changelog|1\.6\.2/i.test(window) &&
        /true\b[^A-Za-z0-9]{0,8}(?:(?:and|or)\s+)?[^A-Za-z0-9]{0,8}1\b[^A-Za-z0-9]{0,8}(?:(?:and|or)\s+)?[^A-Za-z0-9]{0,8}on\b/i.test(
          window,
        ),
    );
    if (!autoUpdateTruthy) {
      problems.push(
        "GT §8 does not record 1.6.2 changelog truthy values true/1/on for AGY_CLI_DISABLE_AUTO_UPDATE",
      );
    }
    expect(
      problems,
      "GT §§6-8 must sync embedded 1.6.2 changelog hooks/permissions/review/auto-update semantics",
    ).toEqual([]);
  });

  test("#522 §8 env-gate inventory preserves #570 presence-only pin hedge and 13 gates", () => {
    const line =
      GT_S8.split("\n").find((candidate) =>
        candidate.includes("Undocumented env gates"),
      ) ?? "";
    expect(
      line,
      "GT §8 must keep a line containing 'Undocumented env gates'",
    ).not.toBe("");
    expect(line).toContain("presence only");
    expect(line).toMatch(/043f28fe(?:…|\.\.\.)/);
    const gates = [
      "AGY_CLI_DISABLE_SAFETY_FILTERING",
      "AGY_CLI_ALLOW_AUTO_AGENT_MODE_WITHOUT_SANDBOX",
      "AGY_LLM_GATEWAY_API_KEY",
      "AGY_LLM_GATEWAY_URL",
      "AGY_LLM_GATEWAY_EXTRA_MODELS",
      "AGY_CLI_MODEL_MAX_OUTPUT_TOKENS",
      "AGY_CLI_MODEL_API_MAX_RETRIES",
      // #738: singular literal (trailing S is the adjacent Server exited string)
      "AGY_CLI_MODEL_EXPERIMENT_PROFILE",
      "AGY_CLI_INTERACTIVE_HEADLESS",
      "AGY_CLI_NONINTERACTIVE_HEADLESS",
      "AGY_REMOTE_AGENT_BACKEND",
      "AGY_ALLOWED_DOMAINS",
      "AGY_BUSINESS_PAYGO_TIER",
    ];
    const missing = gates.filter((gate) => !line.includes(gate));
    expect(
      missing,
      "GT §8 env-gate inventory bullet must keep all 13 #570 gate segments",
    ).toEqual([]);
  });

  test("#521 GT §7 android-cli-plugin has 3 skill dirs and 17 config-plugin-internal skills", () => {
    const section = GT_S7;
    const problems: string[] = [];
    if (
      !/android-cli-plugin`?[^.\n]{0,30}\b3\b[^.\n]{0,20}skills?/i.test(section)
    ) {
      problems.push("GT §7 does not report android-cli-plugin: 3 skills");
    }
    if (
      !/\b17\b[^.\n]{0,80}config-plugin-internal|config-plugin-internal[^.\n]{0,80}\b17\b/i.test(
        section,
      )
    ) {
      problems.push(
        "GT §7 does not report 17 config-plugin-internal skills",
      );
    }
    if (/android-cli-plugin`?[^.\n]{0,30}\b2\b[^.\n]{0,20}skills?/i.test(section)) {
      problems.push("GT §7 retains stale android-cli-plugin: 2 skills");
    }
    if (/\b16\b\s+config-plugin-internal/i.test(section)) {
      problems.push("GT §7 retains stale 16 config-plugin-internal skills");
    }
    expect(
      problems,
      "GT §7 must report android-cli-plugin 3 skills and 17 config-plugin-internal skills",
    ).toEqual([]);
  });

  test("#520 GT §4.1 member-key enumeration includes optional added_by string key with live counts", () => {
    const problems: string[] = [];
    const windows = windowsAround(GT_S41, "added_by", 400);
    if (windows.length === 0) {
      problems.push("GT §4.1 member-key enumeration omits added_by");
    } else if (
      !windows.some(
        (window) =>
          /optional/i.test(window) &&
          /string/i.test(window) &&
          /\b1\b/.test(window) &&
          /\b19\b/.test(window) &&
          /\b7\b/.test(window) &&
          /file/i.test(window),
      )
    ) {
      problems.push(
        "GT §4.1 added_by record lacks optional/string + 1 of 19 members across 7 files evidence",
      );
    }
    expect(
      problems,
      "GT §4.1 must record optional added_by string key on live member objects",
    ).toEqual([]);
  });

  test("#519 GT §2/§7 models companion antigravity-cli/bin agentapi shim and webm_encoder ELF with offsets", () => {
    const problems: string[] = [];
    const text = `${GT_S2}\n${GT_S7}`;
    if (!/antigravity-cli\/bin/.test(text)) {
      problems.push("GT §2/§7 omits antigravity-cli/bin companion directory");
    }
    if (!text.includes("agentapi")) {
      problems.push("GT §2/§7 omits agentapi companion shim");
    }
    if (!text.includes("webm_encoder")) {
      problems.push("GT §2/§7 omits webm_encoder companion binary");
    }
    const agentApiWindows = windowsAround(text, "agentapi", 380);
    if (
      !agentApiWindows.some(
        (window) =>
          /shim|#!\/bin\/sh|exec/i.test(window) &&
          /script|shell|template|exec/i.test(window),
      )
    ) {
      problems.push(
        "GT §2/§7 does not describe agentapi as a shell exec shim/script",
      );
    }
    if (
      !windowsAround(text, "webm_encoder", 380).some((window) =>
        /\bELF\b/i.test(window),
      )
    ) {
      problems.push("GT §2/§7 does not identify webm_encoder as an ELF binary");
    }
    problems.push(
      ...offsetPinProblems(text, ["0x93f495f", "0x93e4fbd", "0x94085b8"]),
    );
    expect(
      problems,
      "GT §2/§7 must model companion antigravity-cli/bin agentapi shim and webm_encoder ELF with offsets",
    ).toEqual([]);
  });

  test("#518 GT §6/§7 model enabled openviking-memory hooks.json and config.json enablement store", () => {
    const problems: string[] = [];
    const text = `${GT_S6}\n${GT_S7}`;
    const openvikingWindows = windowsAround(text, "openviking-memory", 520);
    const hooksOk = openvikingWindows.some(
      (window) =>
        /enabled/i.test(window) &&
        window.includes("hooks.json") &&
        window.includes("PreInvocation") &&
        window.includes("PreToolUse") &&
        window.includes("SessionStart") &&
        /\bStop\b/.test(window) &&
        /matcher/i.test(window) &&
        window.includes("*"),
    );
    if (!hooksOk) {
      problems.push(
        "GT §6/§7 does not model enabled openviking-memory hooks.json events (PreInvocation/PreToolUse/SessionStart/Stop, matcher *)",
      );
    }
    const configWindows = windowsAround(text, "config/config.json", 650);
    const storeOk = configWindows.some(
      (window) =>
        window.includes("plugins") &&
        window.includes("userSettings") &&
        /\b4\b/.test(window) &&
        /enabled/i.test(window) &&
        /\bswarm\b/.test(window) &&
        /(?:android-cli-plugin|epistemic-swarm|openviking-memory)/.test(window),
    );
    if (!storeOk) {
      problems.push(
        "GT §6/§7 does not model config/config.json enablement store (plugins/userSettings, 4 entries incl swarm, enabled booleans)",
      );
    }
    expect(
      problems,
      "GT §6/§7 must model enabled openviking-memory hooks.json and config.json plugin-enablement store",
    ).toEqual([]);
  });

  test("#517 GT §4.1 and NOTES source citations resolve to the claimed symbols at HEAD", () => {
    interface DocCitation {
      file: string;
      startLine: number;
      endLine: number;
      before: string;
      after: string;
    }
    type CitationCategory =
      | "missing_kind"
      | "cli_legacy"
      | "request_time"
      | "tolerance_combined"
      | "core_inherit"
      | "plugin_kill"
      | "registry"
      | "version_check";

    function extractCitations(scope: string): DocCitation[] {
      const out: DocCitation[] = [];
      const pattern =
        /src\/([a-z/]+\.ts):(\d+)(?:-(\d+))?|`:(\d+)(?:-(\d+))?`|`(\d+)-(\d+)`/g;
      for (const line of scope.split("\n")) {
        let lastFile = "";
        pattern.lastIndex = 0;
        let match: RegExpExecArray | null = pattern.exec(line);
        while (match !== null) {
          let file = "";
          let startText = "";
          let endText = "";
          if (match[1] !== undefined) {
            file = `src/${match[1]}`;
            startText = match[2] ?? "";
            endText = match[3] ?? match[2] ?? "";
            lastFile = file;
          } else if (match[4] !== undefined && lastFile !== "") {
            file = lastFile;
            startText = match[4];
            endText = match[5] ?? match[4];
          } else if (match[6] !== undefined && lastFile !== "") {
            file = lastFile;
            startText = match[6];
            endText = match[7] ?? match[6];
          }
          if (file !== "" && startText !== "" && endText !== "") {
            const index = match.index;
            const matchLength = match[0].length;
            out.push({
              file,
              startLine: Number(startText),
              endLine: Number(endText),
              before: line.slice(Math.max(0, index - 160), index),
              after: line.slice(
                index + matchLength,
                Math.min(line.length, index + matchLength + 160),
              ),
            });
          }
          match = pattern.exec(line);
        }
      }
      return out;
    }

    function classifyCitation(citation: DocCitation): CitationCategory | null {
      const { before, after, file } = citation;
      if (file === "src/core/index.ts") {
        if (/version check|version must be 1/i.test(before)) {
          return "version_check";
        }
        if (
          /repo registry|registry is a different shape|MemberRecord|MembersFile/i.test(
            before,
          )
        ) {
          return "registry";
        }
        if (
          /removeMemberWorkspace|no-op success for `inherit`|`inherit` kill|kill deletes nothing|repo guards/i.test(
            before,
          )
        ) {
          return "core_inherit";
        }
        if (
          /missing `?kind|missing kind|`brief`\s*(?:alias|→|->)|→\s*`?message/i.test(
            before,
          )
        ) {
          return "missing_kind";
        }
        if (/request_id|tolerates and ignores|idempotency/i.test(before)) {
          return "request_time";
        }
        if (/version check|version must be 1/i.test(after)) {
          return "version_check";
        }
        if (
          /repo registry|registry is a different shape|MemberRecord|MembersFile/i.test(
            after,
          )
        ) {
          return "registry";
        }
        if (
          /removeMemberWorkspace|no-op success for `inherit`/i.test(after)
        ) {
          return "core_inherit";
        }
        if (
          /missing `?kind|missing kind|`brief`\s*(?:alias|→|->)/i.test(after)
        ) {
          return "missing_kind";
        }
        if (/request_id|tolerates and ignores/i.test(after)) {
          return "request_time";
        }
        if (/parser tolerance|tolerance/i.test(`${before} ${after}`)) {
          return "tolerance_combined";
        }
        return null;
      }
      if (file === "src/cli/index.ts") {
        if (
          /legacy|unbound|sequence|\[done\]|incompleteMembers|unboundDoneSeq/i.test(
            `${before} ${after}`,
          )
        ) {
          return "cli_legacy";
        }
        return null;
      }
      if (file === "src/plugin/index.ts") {
        if (
          /mode !== "inherit"|swarm_kill|kill path|repo guards|`inherit` kill|kill deletes nothing/i.test(
            `${before} ${after}`,
          )
        ) {
          return "plugin_kill";
        }
        return null;
      }
      return null;
    }

    const expectations: Record<
      CitationCategory,
      { regex: RegExp; label: string }
    > = {
      missing_kind: {
        regex: /rawKind|record\["kind"\]|"brief"/,
        label: "rawKind / brief->message mapping",
      },
      cli_legacy: {
        regex: /incompleteMembers|unboundDoneSeq/,
        label: "incompleteMembers / unboundDoneSeq legacy path",
      },
      request_time: {
        regex: /request_id/,
        label: "request_id/time tolerance comment",
      },
      tolerance_combined: {
        regex: /request_id|rawKind|record\["kind"\]|"brief"/,
        label: "request_id/time or brief/missing-kind tolerance",
      },
      core_inherit: {
        regex: /removeMemberWorkspace|mode === "inherit"/,
        label: "removeMemberWorkspace inherit guard",
      },
      plugin_kill: {
        regex: /mode !== "inherit"/,
        label: "plugin kill workspace mode !== inherit guard",
      },
      registry: {
        regex: /MemberRecord|MembersFile/,
        label: "MemberRecord / MembersFile registry shape",
      },
      version_check: {
        regex: /raw\["version"\] !== 1|version must be 1|members must be an array/,
        label: "members.json version/members check",
      },
    };

    const targets: Array<{
      label: string;
      scope: string;
      required: CitationCategory[];
      requiredAny: CitationCategory[][];
    }> = [
      {
        label: "GT §4.1",
        scope: GT_S41,
        required: [
          "missing_kind",
          "cli_legacy",
          "request_time",
          "core_inherit",
          "plugin_kill",
          "registry",
          "version_check",
        ],
        requiredAny: [],
      },
      {
        label: "docs/NOTES.md",
        scope: NOTES,
        required: [
          "missing_kind",
          "cli_legacy",
          "core_inherit",
          "plugin_kill",
          "version_check",
        ],
        requiredAny: [["request_time", "tolerance_combined"]],
      },
    ];

    const failures: string[] = [];
    for (const target of targets) {
      const citations = extractCitations(target.scope);
      const counts = new Map<CitationCategory, number>();
      for (const citation of citations) {
        const category = classifyCitation(citation);
        if (category === null) continue;
        counts.set(category, (counts.get(category) ?? 0) + 1);
        const source = SOURCE_FILES[citation.file];
        if (source === undefined) {
          failures.push(
            `${target.label}: unknown cited source ${citation.file}`,
          );
          continue;
        }
        const lines = source.split("\n");
        if (
          citation.startLine < 1 ||
          citation.endLine < citation.startLine ||
          citation.endLine > lines.length
        ) {
          failures.push(
            `${target.label}: citation ${citation.file}:${citation.startLine}-${citation.endLine} out of range (${lines.length} lines)`,
          );
          continue;
        }
        const citedText = lines
          .slice(citation.startLine - 1, citation.endLine)
          .join("\n");
        const expectation = expectations[category];
        if (!expectation.regex.test(citedText)) {
          failures.push(
            `${target.label}: ${citation.file}:${citation.startLine}-${citation.endLine} (${category}) lacks ${expectation.label}`,
          );
        }
      }
      for (const category of target.required) {
        if ((counts.get(category) ?? 0) < 1) {
          failures.push(`${target.label}: missing ${category} citation`);
        }
      }
      for (const group of target.requiredAny) {
        if (!group.some((category) => (counts.get(category) ?? 0) > 0)) {
          failures.push(`${target.label}: missing citation for ${group.join(" or ")}`);
        }
      }
    }
    expect(
      failures,
      "GT §4.1 / NOTES source citations must resolve to the claimed symbols at HEAD",
    ).toEqual([]);
  });

  test("P3 docs-gt recount records current pin sha256 and docs-gt section in NOTES", () => {
    expect(NOTES).toContain(PIN_SHA);
    expect(NOTES).toContain("docs-gt");
  });
});
