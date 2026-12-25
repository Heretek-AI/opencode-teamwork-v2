import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Deterministic repo-only guards for 2026-12-25 P2 docs-gt (#716 hidden root
 * flags, #717 env-gate inventory) on the live agy 1.6.4 pin
 * 043f28fe… (043f28fec0cb2dcf11e48e3789bef1c3588ed820a852bb0f02ddcd666132c9b9).
 *
 * These tests read only committed repository files (GROUND_TRUTH, NOTES) and
 * never access the installed binary or run agy. The live-pin offsets/counts
 * below were statically re-verified read-only at authoring time; keep this
 * file deterministic.
 */

const REPO_ROOT = join(import.meta.dir, "..", "..");
const PIN_PREFIX = "043f28fe";
const PIN_SHA =
  "043f28fec0cb2dcf11e48e3789bef1c3588ed820a852bb0f02ddcd666132c9b9";
const OLD_PIN_PREFIX = "a62a01d4";

function readRepo(rel: string): string {
  return readFileSync(join(REPO_ROOT, rel), "utf8");
}

const GT = readRepo("docs/GROUND_TRUTH.md");
const NOTES = readRepo("docs/NOTES.md");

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

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function tokenSegments(
  text: string,
  pattern: RegExp,
): Array<{ token: string; segment: string }> {
  const tokens = Array.from(text.matchAll(pattern), (match) => {
    const start = match.index ?? 0;
    return { token: match[0], start, end: start + match[0].length };
  });
  return tokens.map((token, index) => {
    const next = tokens[index + 1];
    return {
      token: token.token,
      segment: text.slice(token.end, next ? next.start : text.length),
    };
  });
}

function offsetPinProblems(section: string, label: string): string[] {
  const problems: string[] = [];
  for (const line of section.split("\n")) {
    if (/0x[0-9a-f]{5,}/i.test(line) && !line.includes(PIN_PREFIX)) {
      problems.push(
        `${label}: offset line lacks pin prefix ${PIN_PREFIX}: ${line.slice(0, 140)}`,
      );
    }
  }
  return problems;
}

function requiredOffsetProblems(
  section: string,
  offsets: readonly string[],
  label: string,
): string[] {
  const problems: string[] = [];
  const lines = section.split("\n");
  for (const offset of offsets) {
    const matches = lines.filter((line) => line.includes(offset));
    if (matches.length === 0) {
      problems.push(`${label}: offset ${offset} not found`);
    } else if (!matches.some((line) => line.includes(PIN_PREFIX))) {
      problems.push(
        `${label}: offset ${offset} found without same-line pin prefix ${PIN_PREFIX}`,
      );
    }
  }
  return problems;
}

interface HiddenFlagSpec {
  name: string;
  literalOffset: string;
  usageOffset: string;
  usageSnippet: string;
  registrationOffset: string;
  hiddenMarkOffset: string;
  extraOffsets?: readonly string[];
}

// Live 1.6.4 pin 043f28fe… (377484264 B): 12 hidden root flags registered in
// the root flag init function 0xfd3fe40–0xfd40c3a plus hide helpers
// 0xfd296c0–0xfd29965 (8 flags), 0xfd38dc0–0xfd38f18 (remote-control-name),
// and retired-flag wrapper 0xfc94240–0xfc942f6 (use_local_chrome).
const LIVE_HIDDEN_FLAGS: readonly HiddenFlagSpec[] = [
  {
    name: "disable-memory",
    literalOffset: "0x92a9aeb",
    usageOffset: "0x94257d9",
    usageSnippet: "Disable agent memory for this session",
    registrationOffset: "0xfd404a2",
    hiddenMarkOffset: "0xfd4050b",
    extraOffsets: ["0xfd40510"],
  },
  {
    name: "app_data_dir",
    literalOffset: "0x9275cc8",
    usageOffset: "0x94cddd0",
    usageSnippet: "Path where application data is stored, relative to GeminiDir",
    registrationOffset: "0xfd4089e",
    hiddenMarkOffset: "0xfd29716",
  },
  {
    name: "gemini_dir",
    literalOffset: "0x923cdbf",
    usageOffset: "0x955eb6c",
    usageSnippet: "Path where Gemini files are stored",
    registrationOffset: "0xfd40903",
    hiddenMarkOffset: "0xfd2975e",
  },
  {
    name: "bg-updater",
    literalOffset: "0x923cdb5",
    usageOffset: "0x93e3348",
    usageSnippet: "Run as background update worker",
    registrationOffset: "0xfd40942",
    hiddenMarkOffset: "0xfd297ab",
  },
  {
    name: "use_local_chrome",
    literalOffset: "0x92d848a",
    usageOffset: "0x9276bf8",
    usageSnippet: "retired flag",
    registrationOffset: "0xfd40998",
    hiddenMarkOffset: "0xfc942f1",
    extraOffsets: ["0xfc94240"],
  },
  {
    name: "release_base_url",
    literalOffset: "0x92d843a",
    usageOffset: "0x9498800",
    usageSnippet: "Base URL of the release server for the auto-updater",
    registrationOffset: "0xfd409e9",
    hiddenMarkOffset: "0xfd297f3",
  },
  {
    name: "csrf_token",
    literalOffset: "0x923cdc9",
    usageOffset: "0x93d70b9",
    usageSnippet: "CSRF token for language server",
    registrationOffset: "0xfd40aa6",
    hiddenMarkOffset: "0xfd2983d",
  },
  {
    name: "host_bridge_url",
    literalOffset: "0x92c11ea",
    usageOffset: "0x9541216",
    usageSnippet: "Loopback base URL of a host that serves HostBridgeService",
    registrationOffset: "0xfd40b06",
    hiddenMarkOffset: "0xfd29888",
  },
  {
    name: "read_host_bridge_token_from_stdin",
    literalOffset: "0x93fae5f",
    usageOffset: "0x9483664",
    usageSnippet: "Read bearer token for the host bridge from stdin",
    registrationOffset: "0xfd40b42",
    hiddenMarkOffset: "0xfd298d0",
  },
  {
    name: "use_host_auth",
    literalOffset: "0x9290623",
    usageOffset: "0x94f203d",
    usageSnippet:
      "Use HostAuthProvider via HostBridgeService for OAuth authentication",
    registrationOffset: "0xfd40b82",
    hiddenMarkOffset: "0xfd29918",
  },
  {
    name: "enable_product_api",
    literalOffset: "0x9303a4c",
    usageOffset: "0x93faf88",
    usageSnippet: "Whether to serve the Product API.",
    registrationOffset: "0xfd40bc2",
    hiddenMarkOffset: "0xfd40c2b",
  },
  {
    name: "remote-control-name",
    literalOffset: "0x931883f",
    usageOffset: "0x9425823",
    usageSnippet: "Instance name for remote control mode",
    registrationOffset: "0xfd40806",
    hiddenMarkOffset: "0xfd38f13",
  },
];

const NEW_HIDDEN_FLAG_NAMES = LIVE_HIDDEN_FLAGS.filter(
  (flag) => flag.name !== "disable-memory",
).map((flag) => flag.name);

const HIDDEN_FLAG_SECTION = GT_S2;

const HIDDEN_FLAG_TOKEN_PATTERN = new RegExp(
  `\\b(?:${LIVE_HIDDEN_FLAGS.map((flag) => escapeRegex(flag.name))
    .sort((a, b) => b.length - a.length)
    .join("|")})\\b`,
  "g",
);

interface EnvGateSpec {
  name: string;
  offsets: readonly string[];
  count: number;
}

// Live 1.6.4 pin 043f28fe…: 26 #717 env-gate literals (all byte-search counts
// unchanged from 1.6.3 a62a01d4…; offsets shifted).
const LIVE_ENV_GATES_717: readonly EnvGateSpec[] = [
  { name: "JETSKI_ALLOW_SANDBOX", offsets: ["0x932db3a"], count: 1 },
  {
    name: "JETSKI_DEV_FORCE_ADMIN_CONTROLS",
    offsets: ["0x93e32cc"],
    count: 1,
  },
  {
    name: "JETSKI_DEV_PRIVILEGED_PLUGINS",
    offsets: ["0x93cbd98"],
    count: 1,
  },
  {
    name: "JETSKI_ENABLE_RPC_SANDBOX_PROXY",
    offsets: ["0x93e72db"],
    count: 1,
  },
  { name: "JETSKI_RPC_AUDIT", offsets: ["0x92db2ca"], count: 1 },
  { name: "JETSKI_NONAUTO", offsets: ["0x92c0857"], count: 1 },
  {
    name: "AGY_CLI_DISABLE_ESCAPE_SEQUENCE_OPTIMIZATIONS",
    offsets: ["0x946e58e", "0x9ebc1ef"],
    count: 2,
  },
  {
    name: "AGY_CLI_FORCE_FILE_TOKEN_STORAGE",
    offsets: ["0x93ef7ff"],
    count: 1,
  },
  {
    name: "AGY_CLI_EXPERIMENTAL_RENDERING",
    offsets: ["0x93d853b"],
    count: 1,
  },
  {
    name: "AGY_CLI_DISABLE_INPUT_MODE_REASSERT",
    offsets: ["0x941235d"],
    count: 1,
  },
  {
    name: "AGY_LLM_GATEWAY_CLIENT_KEY",
    offsets: ["0x93a0c9f"],
    count: 1,
  },
  {
    name: "AGY_LLM_GATEWAY_CLIENT_CERT",
    offsets: ["0x93af8c4"],
    count: 1,
  },
  { name: "AGY_LLM_GATEWAY_CA_CERT", offsets: ["0x936b326"], count: 1 },
  {
    name: "AGY_LLM_GATEWAY_PROXY_URL",
    offsets: ["0x938fed5"],
    count: 1,
  },
  {
    name: "AGY_LLM_GATEWAY_WIRE_PROTOCOL",
    offsets: ["0x93cb519"],
    count: 1,
  },
  { name: "AGY_LLM_GATEWAY_HEADERS", offsets: ["0x936ff28"], count: 1 },
  { name: "AGY_PROXY_STRICT_SSL", offsets: ["0x932ce56"], count: 1 },
  {
    name: "AGY_REQUIRE_AUTHENTICATED_UI_BOOTSTRAP",
    offsets: ["0x942f9a8"],
    count: 1,
  },
  {
    name: "AGY_CUA_SUBAGENT_THINKING_LEVEL",
    offsets: ["0x93e610e"],
    count: 1,
  },
  {
    name: "AGY_REMOTE_CONTROL_VERSION_OVERRIDE",
    offsets: ["0x9414545"],
    count: 1,
  },
  { name: "AGY_DISABLE_IMG_SRC_CSP", offsets: ["0x936b9fa"], count: 1 },
  {
    name: "AGY_PLUGIN_AUTH_CALLBACK_PORT",
    offsets: ["0x93ca608"],
    count: 1,
  },
  {
    name: "AGY_CLI_AUTO_COMPACT_OVERRIDE",
    offsets: [
      "0x93cb692",
      "0x9469730",
      "0x9504904",
      "0x9e75cc4",
      "0x9e7994e",
      "0x9e8ece3",
    ],
    count: 6,
  },
  {
    name: "AGY_CLI_BACKGROUND_TASK_IDLE_NUDGE_SECONDS",
    offsets: ["0x945506f"],
    count: 1,
  },
  {
    name: "AGY_CLI_FAST_PROMPT_EDITOR",
    offsets: ["0x93a0be9"],
    count: 1,
  },
  { name: "AGY_CLI_EMBEDDED", offsets: ["0x92d84ca"], count: 1 },
];

// Existing #485/#570 inventory gates that must remain accurate on 043f28fe….
const EXISTING_ENV_GATES: readonly EnvGateSpec[] = [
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

// The wildcard substring AGY_LLM_GATEWAY_TIER_ occurs ×3 on 043f28fe… at the
// three distinct tier literals: PRO @0x9380ada, FLASH @0x93a0cb9,
// FLASH_LITE @0x93e4762. FLASH's byte-substring count is 2 because
// 0x93e4762 is also the FLASH_LITE prefix; the distinct FLASH gate is @0x93a0cb9.
const LIVE_TIER_LITERALS: readonly EnvGateSpec[] = [
  { name: "AGY_LLM_GATEWAY_TIER_PRO", offsets: ["0x9380ada"], count: 1 },
  { name: "AGY_LLM_GATEWAY_TIER_FLASH", offsets: ["0x93a0cb9"], count: 1 },
  {
    name: "AGY_LLM_GATEWAY_TIER_FLASH_LITE",
    offsets: ["0x93e4762"],
    count: 1,
  },
];

const OLD_STALE_OFFSETS: readonly string[] = [
  // 1.6.3 a62a01d4… hidden root flag literals / hidden marks from #716
  "0x91e8b20",
  "0x91b4da8",
  "0x917beb5",
  "0x917beab",
  "0x921734c",
  "0x921735c",
  "0x917bebf",
  "0x92001a1",
  "0x93394b4",
  "0x91cf71b",
  "0x9242825",
  "0x92de129",
  "0x9257540",
  "0xfbce556",
  "0xfbce59e",
  "0xfbce5eb",
  "0xfbce633",
  "0xfbce67d",
  "0xfbce6c8",
  "0xfbce710",
  "0xfbce758",
  "0xfbce7a0",
  "0xfbce7eb",
  "0xfbdde73",
  "0xfbe564b",
  "0xfbe5d8b",
  // 1.6.3 a62a01d4… env-gate literals / tier literals from #717
  "0x926c77c",
  "0x93219db",
  "0x930a521",
  "0x93259ea",
  "0x921a1bc",
  "0x91ff82a",
  "0x93ac87b",
  "0x9df220c",
  "0x932de54",
  "0x9316d1c",
  "0x9350861",
  "0x92df441",
  "0x92ee09c",
  "0x92a9cee",
  "0x92ce70f",
  "0x9309cbf",
  "0x92ae8c2",
  "0x926baac",
  "0x936dd1d",
  "0x93247df",
  "0x9352a6c",
  "0x92aa3ab",
  "0x9308d91",
  "0x9309e38",
  "0x93a7969",
  "0x9442540",
  "0x9dabce1",
  "0x9daf96b",
  "0x9dc4d00",
  "0x9393228",
  "0x92df38b",
  "0x92173dc",
  "0x92bf3a4",
  "0x92df45b",
  "0x9322e71",
];

const OLD_CONTEXT_PATTERN =
  /a62a01d4|1\.6\.3|predecessor|superseded|historical|old\b/i;

function envInventoryRegion(section: string): string {
  const lines = section.split("\n");
  const start = lines.findIndex((line) => line.includes("Undocumented env gates"));
  if (start < 0) return "";
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^#{1,6}\s/.test(lines[i] ?? "")) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join("\n");
}

const ENV_INVENTORY = envInventoryRegion(GT_S8);
const ENV_TOKEN_PATTERN = /\b(?:AGY|JETSKI|ANTIGRAVITY)_[A-Z0-9_]+\b/g;

function checkEnvGates(
  inventory: string,
  gates: readonly EnvGateSpec[],
  label: string,
  allowCountOneOrTwo = false,
): string[] {
  const problems: string[] = [];
  const segments = tokenSegments(inventory, ENV_TOKEN_PATTERN);
  for (const gate of gates) {
    const occurrences = segments.filter(
      (segment) => segment.token === gate.name,
    );
    if (occurrences.length === 0) {
      problems.push(`${label}: ${gate.name} missing from §8 env-gate inventory`);
      continue;
    }
    const matched = occurrences.some((occurrence) => {
      const segment = occurrence.segment;
      const hasAllOffsets = gate.offsets.every((offset) =>
        segment.includes(offset),
      );
      const countPattern = allowCountOneOrTwo
        ? /×\s*(?:1|2)(?!\d)/
        : new RegExp(`×\\s*${gate.count}(?!\\d)`);
      return hasAllOffsets && countPattern.test(segment);
    });
    if (!matched) {
      const countLabel = allowCountOneOrTwo
        ? "×1 or ×2"
        : `×${gate.count}`;
      problems.push(
        `${label}: ${gate.name} lacks adjacent offsets ${gate.offsets.join(", ")} and count ${countLabel} in §8 inventory`,
      );
    }
  }
  return problems;
}

describe("2026-12-25 P2 docs-gt #716 hidden root flags guards", () => {
  test("GT §2 pins 043f28fe and inventories all 12 hidden root flags with literal/usage/registration/hidden-mark offsets", () => {
    const problems: string[] = [];
    if (!GT_S1.includes(PIN_SHA)) {
      problems.push(`GT §1 lacks current pin sha256 ${PIN_SHA}`);
    }
    if (!GT_S2.includes(PIN_PREFIX)) {
      problems.push(`GT §2 lacks current pin prefix ${PIN_PREFIX}`);
    }
    const segments = tokenSegments(GT_S2, HIDDEN_FLAG_TOKEN_PATTERN);
    for (const flag of LIVE_HIDDEN_FLAGS) {
      const occurrences = segments.filter(
        (segment) => segment.token === flag.name,
      );
      if (occurrences.length === 0) {
        problems.push(
          `§2: hidden root flag literal ${flag.name} missing from GT §2`,
        );
        continue;
      }
      const allOffsets = [
        flag.literalOffset,
        flag.usageOffset,
        flag.registrationOffset,
        flag.hiddenMarkOffset,
        ...(flag.extraOffsets ?? []),
      ];
      const matched = occurrences.some((occurrence) =>
        allOffsets.every((offset) =>
          occurrence.segment.includes(offset),
        ) && occurrence.segment.includes(flag.usageSnippet),
      );
      if (!matched) {
        problems.push(
          `§2: ${flag.name} requires adjacent literal ${flag.literalOffset}, usage ${flag.usageOffset} (${flag.usageSnippet}), registration ${flag.registrationOffset}${
            flag.extraOffsets?.length
              ? ` (+ ${flag.extraOffsets.join(", ")})`
              : ""
          }, and hidden mark ${flag.hiddenMarkOffset}`,
        );
      }
      problems.push(
        ...requiredOffsetProblems(
          GT_S2,
          allOffsets,
          `§2 hidden ${flag.name}`,
        ),
      );
    }
    problems.push(...offsetPinProblems(GT_S2, "§2"));
    expect(
      problems,
      "GT §2 must inventory all 12 live hidden root flags with 043f28fe offsets and hidden marking",
    ).toEqual([]);
  });

  test("GT §2 records hidden mark bytes, --help omission and root parser acceptance for the hidden root flags", () => {
    const problems: string[] = [];
    if (!/c6\s*42\s*50\s*01/i.test(GT_S2)) {
      problems.push("§2 lacks hidden-mark bytes c6 42 50 01");
    }
    if (!/movb[^\n]{0,48}0x50\(%rdx\)/i.test(GT_S2)) {
      problems.push("§2 lacks movb $0x1,0x50(%rdx) hidden-mark instruction");
    }
    const newFlagPattern = new RegExp(
      `\\b(?:${NEW_HIDDEN_FLAG_NAMES.map(escapeRegex)
        .sort((a, b) => b.length - a.length)
        .join("|")})\\b`,
    );
    const helpLines = GT_S2.split("\n").filter((line) =>
      line.includes("--help"),
    );
    const covering = helpLines.filter(
      (line) =>
        (newFlagPattern.test(line) || /\bhidden root flags\b/i.test(line)) &&
        /omit|absent|not shown|not listed|0 matches|hidden/i.test(line) &&
        /\broot\b/i.test(line) &&
        /accept|parser/i.test(line),
    );
    if (covering.length === 0) {
      problems.push(
        "§2 lacks a --help line covering the added hidden root flags (by name or as 'hidden root flags') with omission, root parser acceptance and hidden wording",
      );
    }
    expect(
      problems,
      "GT §2 must record hidden mark bytes, --help omission and root-parser acceptance for hidden root flags",
    ).toEqual([]);
  });

  test("GT records the 1.6.3→1.6.4 enable_cli_builtin_browser removal delta and does not claim it present on 043f28fe", () => {
    const problems: string[] = [];
    const deltaSources: ReadonlyArray<readonly [string, string]> = [
      ["GT §2", GT_S2],
      ["NOTES", NOTES],
    ];
    let deltaOk = false;
    for (const [label, text] of deltaSources) {
      const windows = windowsAround(text, "enable_cli_builtin_browser", 600);
      if (
        windows.some(
          (window) =>
            OLD_CONTEXT_PATTERN.test(window) &&
            /present|existed|registered|literal|hidden mark|×\s*2|count\s*2/i.test(
              window,
            ) &&
            /043f28fe|1\.6\.4|current pin|live\b/i.test(window) &&
            /absent|×\s*0|count\s*(?:=|of\s*)?0|\b0\b|removed|gone|dropped|not present|no longer|eliminated|deleted/i.test(
              window,
            ),
        )
      ) {
        deltaOk = true;
        break;
      }
    }
    if (!deltaOk) {
      problems.push(
        "GT §2/NOTES lack the 1.6.3→1.6.4 delta: enable_cli_builtin_browser present on a62a01d4…/1.6.3 but absent (×0) on 043f28fe…/1.6.4",
      );
    }
    for (const line of GT_S2.split("\n")) {
      if (
        line.includes("enable_cli_builtin_browser") &&
        line.includes(PIN_PREFIX) &&
        !/absent|×\s*0|count\s*(?:=|of\s*)?0|\b0\b|removed|gone|dropped|not present|no longer|eliminated|deleted|1\.6\.3|a62a01d4|old\b/i.test(
          line,
        )
      ) {
        problems.push(
          `§2 line mentions enable_cli_builtin_browser with 043f28fe without absence/old delta context: ${line.slice(0, 160)}`,
        );
      }
    }
    expect(
      problems,
      "GT must record enable_cli_builtin_browser as present on old 1.6.3 a62a01d4… and absent ×0 on live 043f28fe…, never present on the live pin",
    ).toEqual([]);
  });

  test("GT §2 retains --disable-memory P1 offsets and no §2/§8 line presents stale 1.6.3 offsets as current", () => {
    const problems: string[] = [];
    const p1Window = windowsAround(GT_S2, "0x92a9aeb", 500);
    if (
      !p1Window.some(
        (window) =>
          window.includes("0x94257d9") &&
          window.includes("0xfd404a2") &&
          window.includes("0xfd40510") &&
          window.includes("0xfd4050b") &&
          window.includes(PIN_PREFIX) &&
          window.includes("Disable agent memory for this session"),
      )
    ) {
      problems.push(
        "§2 lost --disable-memory literal/usage/registration/hidden-mark P1 evidence",
      );
    }
    for (const [label, section] of [
      ["§2", GT_S2],
      ["§8", GT_S8],
    ] as const) {
      for (const line of section.split("\n")) {
        for (const offset of OLD_STALE_OFFSETS) {
          const pattern = new RegExp(`${offset}(?![0-9a-f])`, "i");
          if (pattern.test(line) && !OLD_CONTEXT_PATTERN.test(line)) {
            problems.push(
              `${label}: stale 1.6.3 offset ${offset} presented without old/a62a01d4/1.6.3 context: ${line.slice(0, 140)}`,
            );
          }
        }
      }
    }
    expect(
      problems,
      "GT §2 must retain --disable-memory evidence and must not cite stale 1.6.3 offsets as current-pin claims",
    ).toEqual([]);
  });
});

describe("2026-12-25 P2 docs-gt #717 env-gate inventory guards", () => {
  test("GT §8 keeps the existing #485/#570 env gates, wildcard tier, negative control and presence-only pin hedge", () => {
    const problems: string[] = [];
    if (ENV_INVENTORY === "") {
      problems.push("GT §8 lacks the 'Undocumented env gates' inventory bullet");
    } else {
      if (!/presence[ -]only/i.test(ENV_INVENTORY)) {
        problems.push("§8 env inventory lacks presence-only hedge");
      }
      if (!/no execution|not executed|unproven/i.test(ENV_INVENTORY)) {
        problems.push(
          "§8 env inventory lacks no-execution/unproven gate-effects hedge",
        );
      }
      if (!ENV_INVENTORY.includes(PIN_PREFIX)) {
        problems.push(`§8 env inventory lacks pin prefix ${PIN_PREFIX}`);
      }
      problems.push(
        ...checkEnvGates(
          ENV_INVENTORY,
          EXISTING_ENV_GATES,
          "§8 existing",
        ),
      );
      if (
        !windowsAround(ENV_INVENTORY, "AGY_MODEL", 200).some((window) =>
          /×\s*0|\b0\b/.test(window),
        )
      ) {
        problems.push("§8 env inventory lacks AGY_MODEL ×0 negative control");
      }
      problems.push(...offsetPinProblems(ENV_INVENTORY, "§8 env inventory"));
    }
    expect(
      problems,
      "GT §8 inventory must keep existing gates, wildcard tier, negative control, presence-only hedge and 043f28fe pin prefix",
    ).toEqual([]);
  });

  test("GT §8 inventory lists all 26 #717 env gates with live 1.6.4 offsets and counts adjacent", () => {
    const problems: string[] = [];
    if (ENV_INVENTORY === "") {
      problems.push("GT §8 lacks the 'Undocumented env gates' inventory bullet");
    } else {
      problems.push(
        ...checkEnvGates(ENV_INVENTORY, LIVE_ENV_GATES_717, "§8 #717"),
      );
      problems.push(...offsetPinProblems(ENV_INVENTORY, "§8 #717 inventory"));
    }
    expect(
      problems,
      "GT §8 env-gate inventory must list all 26 #717 gates with exact 043f28fe offsets/counts adjacent to each name",
    ).toEqual([]);
  });

  test("GT §8 inventory lists the three tier literals with live offsets/counts and the ×3 wildcard", () => {
    const problems: string[] = [];
    if (ENV_INVENTORY === "") {
      problems.push("GT §8 lacks the 'Undocumented env gates' inventory bullet");
    } else {
      const segments = tokenSegments(ENV_INVENTORY, ENV_TOKEN_PATTERN);
      const tierChecks: ReadonlyArray<{
        name: string;
        offset: string;
        countPattern: RegExp;
        countLabel: string;
      }> = [
        {
          name: "AGY_LLM_GATEWAY_TIER_PRO",
          offset: "0x9380ada",
          countPattern: /×\s*1(?!\d)/,
          countLabel: "×1",
        },
        {
          name: "AGY_LLM_GATEWAY_TIER_FLASH",
          offset: "0x93a0cb9",
          countPattern: /×\s*(?:1|2)(?!\d)/,
          countLabel: "×1 (distinct gate) or ×2 (substring incl. FLASH_LITE prefix)",
        },
        {
          name: "AGY_LLM_GATEWAY_TIER_FLASH_LITE",
          offset: "0x93e4762",
          countPattern: /×\s*1(?!\d)/,
          countLabel: "×1",
        },
      ];
      for (const check of tierChecks) {
        const occurrences = segments.filter(
          (segment) => segment.token === check.name,
        );
        const matched = occurrences.some(
          (occurrence) =>
            occurrence.segment.includes(check.offset) &&
            check.countPattern.test(occurrence.segment),
        );
        if (!matched) {
          problems.push(
            `§8 tier literal ${check.name} requires adjacent ${check.offset} and ${check.countLabel}`,
          );
        }
      }
      const wildcardOk = segments
        .filter((segment) => segment.token === "AGY_LLM_GATEWAY_TIER_")
        .some(
          (segment) =>
            segment.segment.includes("0x9380ada") &&
            /×\s*3(?!\d)/.test(segment.segment),
        );
      if (!wildcardOk) {
        problems.push(
          "§8 wildcard AGY_LLM_GATEWAY_TIER_ requires adjacent 0x9380ada and ×3",
        );
      }
      problems.push(...offsetPinProblems(ENV_INVENTORY, "§8 tier inventory"));
    }
    expect(
      problems,
      "GT §8 inventory must list PRO/FLASH/FLASH_LITE tier literals with live offsets/counts and preserve the ×3 wildcard",
    ).toEqual([]);
  });

  test("GT §8 env inventory presents no stale 1.6.3 a62a01d4 offsets without old context", () => {
    const problems: string[] = [];
    for (const line of GT_S8.split("\n")) {
      for (const offset of OLD_STALE_OFFSETS) {
        const pattern = new RegExp(`${offset}(?![0-9a-f])`, "i");
        if (pattern.test(line) && !OLD_CONTEXT_PATTERN.test(line)) {
          problems.push(
            `§8: stale 1.6.3 offset ${offset} presented without old/a62a01d4/1.6.3 context: ${line.slice(0, 140)}`,
          );
        }
      }
    }
    expect(
      problems,
      "GT §8 must not present stale 1.6.3 env/tier offsets as current-pin claims",
    ).toEqual([]);
  });
});
