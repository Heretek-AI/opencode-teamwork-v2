import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Deterministic repo-only guards for remediation cycle 2026-12-27-r2 docs-gt:
 * #1005 (29 agy 1.6.4 auth/app-data/sidecar/MCP/terminal env literals) and
 * #1061 (94 xref-referenced env literals across AICODE_/BAICODE_/GOOGLE_/
 * _EXEBOX_/ANTIGRAVITY_OTEL families, disjoint from #1005).
 *
 * Static byte-search evidence on the pinned agy 1.6.4 binary
 * 043f28fec0cb2dcf11e48e3789bef1c3588ed820a852bb0f02ddcd666132c9b9.
 * These tests read only committed repository files and never access the
 * installed binary or run agy; presence/offset/count only, no runtime
 * semantics are claimed.
 */

const REPO_ROOT = join(import.meta.dir, "..", "..");
const PIN_PREFIX = "043f28fe";
const PIN_SHA =
  "043f28fec0cb2dcf11e48e3789bef1c3588ed820a852bb0f02ddcd666132c9b9";

function readRepo(rel: string): string {
  return readFileSync(join(REPO_ROOT, rel), "utf8");
}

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

const GT = readRepo("docs/GROUND_TRUTH.md");
const GT_S1 = sectionBetween(GT, /^## 1\./, /^## 2\./);
const GT_S8 = sectionBetween(GT, /^## 8\./, /^## 9\./);

const ENV_INVENTORY_LINE =
  GT_S8.split("\n").find((line) => line.includes("Undocumented env gates")) ??
  "";

interface EnvGateSpec {
  name: string;
  offset: string;
  count: number;
}

// #1005: 29 additional agy 1.6.4 env-name literals absent from §8 inventory.
// Offsets/counts are raw binary byte-search results on pin 043f28fe….
const ENV_GATES_1005: readonly EnvGateSpec[] = [
  { name: "AGY_ACCOUNT", offset: "0x925b797", count: 8 },
  {
    name: "AGY_ACP_ENABLE_GATEWAY_AUTH",
    offset: "0x93afeac",
    count: 1,
  },
  { name: "AGY_CDE_SEAMLESS_AUTH", offset: "0x9340b3b", count: 1 },
  { name: "AGY_CLI_GRAPHICS", offset: "0x92d90ba", count: 4 },
  { name: "AGY_CLI_OSC7501", offset: "0x92c4dbd", count: 6 },
  {
    name: "AGY_CLI_OSC7501_MESSAGES",
    offset: "0x938df1a",
    count: 3,
  },
  { name: "AGY_CLI_OSC94", offset: "0x92910f4", count: 5 },
  { name: "AGY_CLI_THEME", offset: "0x953b678", count: 1 },
  {
    name: "AGY_GZIP_REQUEST_MIN_BYTES",
    offset: "0x939fc5f",
    count: 1,
  },
  { name: "ANTIGRAVITY_AGENTAPI_EXE", offset: "0x93810aa", count: 4 },
  { name: "ANTIGRAVITY_AI_MODE", offset: "0x931b0c5", count: 2 },
  { name: "ANTIGRAVITY_APP_DATA_DIR", offset: "0x937fe1a", count: 2 },
  {
    name: "ANTIGRAVITY_CONVERSATION_ID",
    offset: "0x93b1d5d",
    count: 5,
  },
  {
    name: "ANTIGRAVITY_EXECUTABLE_DATA_DIR",
    offset: "0x93e71c4",
    count: 7,
  },
  { name: "ANTIGRAVITY_NODE_PATH", offset: "0x93449bd", count: 1 },
  {
    name: "ANTIGRAVITY_PLUGIN_CLI_CONFIG_DIR",
    offset: "0x93fef15",
    count: 1,
  },
  {
    name: "ANTIGRAVITY_PLUGIN_CLI_TOKEN",
    offset: "0x93c021c",
    count: 3,
  },
  { name: "ANTIGRAVITY_PROJECT_ID", offset: "0x935414c", count: 5 },
  { name: "ANTIGRAVITY_PYTHON", offset: "0x93042aa", count: 1 },
  {
    name: "ANTIGRAVITY_SIDECAR_APP_DATA_DIR",
    offset: "0x9a15594",
    count: 4,
  },
  {
    name: "ANTIGRAVITY_SIDECAR_UI_TOKEN",
    offset: "0x93e71e3",
    count: 2,
  },
  {
    name: "ANTIGRAVITY_SIDECAR_WEB_PORT",
    offset: "0x93c0238",
    count: 5,
  },
  { name: "JETSKI_APP_DATA_DIR", offset: "0x931b0b2", count: 2 },
  {
    name: "JETSKI_EVAL_CHROME_DEVTOOLS_MCP_COMMAND",
    offset: "0x943b3e0",
    count: 1,
  },
  {
    name: "JETSKI_EVAL_CHROME_EXECUTABLE_PATH",
    offset: "0x9409630",
    count: 1,
  },
  { name: "JETSKI_GRPC_MAX_MESSAGE_SIZE", offset: "0x93be034", count: 1 },
  {
    name: "JETSKI_MCP_ENV_RESTORE_PREFIX",
    offset: "0x93cb8b9",
    count: 1,
  },
  {
    name: "JETSKI_MCP_ENV_RESTORE_VARS",
    offset: "0x93afc75",
    count: 1,
  },
  { name: "JETSKI_SERVICE_ENDPOINT_URL", offset: "0x93ae81a", count: 1 },
];

// #1061: 94 xref-referenced env literals absent from §8 inventory, disjoint
// from #1005 and from the pre-existing §8 inventory names.
const ENV_GATES_1061: readonly EnvGateSpec[] = [
  { name: "AGY_CDE_ENTERPRISE_AUTH", offset: "0x936fe2b", count: 1 },
  { name: "AGY_CLI_VARIANTS", offset: "0x92dc1ca", count: 1 },
  { name: "AGY_UNIFIED_LOGIN", offset: "0x92ee5a0", count: 1 },
  { name: "AICODE_DEV_PROJECT", offset: "0x9303bb4", count: 1 },
  { name: "AICODE_ENDPOINT_URL", offset: "0x9318bcf", count: 3 },
  { name: "AICODE_WEBCHANNEL_URL", offset: "0x9341288", count: 1 },
  { name: "ANTIGRAVITY_AUTH_SUCCESS_APP", offset: "0x93bc990", count: 1 },
  { name: "ANTIGRAVITY_CDE", offset: "0x92c1262", count: 1 },
  { name: "ANTIGRAVITY_CONFIG_REL_DIR", offset: "0x93a3079", count: 1 },
  { name: "ANTIGRAVITY_CREDENTIAL_SCOPE", offset: "0x93be868", count: 1 },
  { name: "ANTIGRAVITY_EDITOR_APP_ROOT", offset: "0x93ba60d", count: 1 },
  { name: "ANTIGRAVITY_GEMINI_DIR", offset: "0x935c0d4", count: 1 },
  { name: "ANTIGRAVITY_LOCALE", offset: "0x9304286", count: 1 },
  { name: "ANTIGRAVITY_LOCAL_MEDIA_CAS", offset: "0x93aeabd", count: 1 },
  { name: "ANTIGRAVITY_MEDIA_CAS_DIR", offset: "0x9390114", count: 1 },
  { name: "ANTIGRAVITY_MIC", offset: "0x92c1efb", count: 3 },
  {
    name: "ANTIGRAVITY_MULTICALL_DESTINATION",
    offset: "0x93fe042",
    count: 2,
  },
  { name: "ANTIGRAVITY_OTEL_ENABLED", offset: "0x93838b2", count: 1 },
  {
    name: "ANTIGRAVITY_OTEL_EXPORTER_OTLP_COMPRESSION",
    offset: "0x94583f3",
    count: 1,
  },
  {
    name: "ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS",
    offset: "0x9433898",
    count: 1,
  },
  {
    name: "ANTIGRAVITY_OTEL_EXPORTER_OTLP_INSECURE",
    offset: "0x943cbcb",
    count: 3,
  },
  {
    name: "ANTIGRAVITY_OTEL_EXPORTER_OTLP_LOGS_COMPRESSION",
    offset: "0x94802fa",
    count: 1,
  },
  {
    name: "ANTIGRAVITY_OTEL_EXPORTER_OTLP_LOGS_ENDPOINT",
    offset: "0x94691fa",
    count: 1,
  },
  {
    name: "ANTIGRAVITY_OTEL_EXPORTER_OTLP_LOGS_INSECURE",
    offset: "0x9469252",
    count: 1,
  },
  {
    name: "ANTIGRAVITY_OTEL_EXPORTER_OTLP_LOGS_PROTOCOL",
    offset: "0x9469226",
    count: 1,
  },
  {
    name: "ANTIGRAVITY_OTEL_EXPORTER_OTLP_LOGS_TIMEOUT",
    offset: "0x9460ebf",
    count: 1,
  },
  {
    name: "ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL",
    offset: "0x943cba4",
    count: 1,
  },
  {
    name: "ANTIGRAVITY_OTEL_EXPORTER_OTLP_TIMEOUT",
    offset: "0x94338be",
    count: 1,
  },
  {
    name: "ANTIGRAVITY_OTEL_EXPORTER_OTLP_TRACES_COMPRESSION",
    offset: "0x948e5fd",
    count: 1,
  },
  {
    name: "ANTIGRAVITY_OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
    offset: "0x9478b8d",
    count: 1,
  },
  {
    name: "ANTIGRAVITY_OTEL_EXPORTER_OTLP_TRACES_INSECURE",
    offset: "0x9478be9",
    count: 1,
  },
  {
    name: "ANTIGRAVITY_OTEL_EXPORTER_OTLP_TRACES_PROTOCOL",
    offset: "0x9478bbb",
    count: 1,
  },
  {
    name: "ANTIGRAVITY_OTEL_EXPORTER_OTLP_TRACES_TIMEOUT",
    offset: "0x9470e83",
    count: 1,
  },
  {
    name: "ANTIGRAVITY_OTEL_LOGS_EXPORTER",
    offset: "0x93db619",
    count: 1,
  },
  {
    name: "ANTIGRAVITY_OTEL_RESOURCE_ATTRIBUTES",
    offset: "0x941ff19",
    count: 1,
  },
  { name: "ANTIGRAVITY_OTEL_SERVICE_NAME", offset: "0x93ce8c1", count: 1 },
  {
    name: "ANTIGRAVITY_OTEL_TRACES_EXPORTER",
    offset: "0x93f3ebf",
    count: 1,
  },
  { name: "ANTIGRAVITY_SAFECLIS_SOURCE", offset: "0x93b11c3", count: 2 },
  {
    name: "ANTIGRAVITY_SERVER_CSRF_TOKEN",
    offset: "0x93ca951",
    count: 1,
  },
  { name: "ANTIGRAVITY_SOURCE_METADATA", offset: "0x93b0077", count: 1 },
  { name: "ANTIGRAVITY_VSCODE_HOST", offset: "0x936afbc", count: 1 },
  { name: "BAICODE_ENDPOINT_URL", offset: "0x932cd8e", count: 2 },
  {
    name: "BAICODE_MANAGEMENT_ENDPOINT_URL",
    offset: "0x93e3595",
    count: 1,
  },
  {
    name: "BAICODE_MANAGEMENT_RESOURCE_LOCATION",
    offset: "0x941b6d1",
    count: 1,
  },
  {
    name: "BAICODE_PREDICTION_ENDPOINT_URL",
    offset: "0x93e3576",
    count: 2,
  },
  {
    name: "BAICODE_REMOTE_AGENT_API_VERSION",
    offset: "0x93ef87f",
    count: 1,
  },
  {
    name: "BAICODE_REMOTE_AGENT_ENDPOINT_URL",
    offset: "0x93fb156",
    count: 1,
  },
  {
    name: "BAICODE_TELEMETRY_ENDPOINT_URL",
    offset: "0x93d72d5",
    count: 1,
  },
  { name: "BAICODE_USER_TIER", offset: "0x92ee87b", count: 1 },
  { name: "CLOUD_CODE_URL", offset: "0x92a9a27", count: 4 },
  { name: "CLOUD_SHELL", offset: "0x9259214", count: 3 },
  { name: "CLOUD_WORKSTATIONS", offset: "0x9303a28", count: 3 },
  { name: "CODEIUM_DEV_VFS", offset: "0x92c2fbd", count: 1 },
  {
    name: "EXPERIMENTAL_GOOGLE_API_USE_S2A",
    offset: "0x93ea15b",
    count: 1,
  },
  { name: "GEMINI_API_KEY", offset: "0x92a9ac1", count: 35 },
  { name: "GEMINI_HOME", offset: "0x925c696", count: 1 },
  {
    name: "GOOGLE_API_CERTIFICATE_CONFIG",
    offset: "0x93d5e00",
    count: 1,
  },
  {
    name: "GOOGLE_API_GO_EXPERIMENTAL_DISABLE_NEW_AUTH_LIB",
    offset: "0x9481a7a",
    count: 1,
  },
  {
    name: "GOOGLE_API_GO_EXPERIMENTAL_ENABLE_NEW_AUTH_LIB",
    offset: "0x947a739",
    count: 1,
  },
  { name: "GOOGLE_API_KEY", offset: "0x92aadf3", count: 3 },
  {
    name: "GOOGLE_API_USE_CLIENT_CERTIFICATE",
    offset: "0x9402011",
    count: 1,
  },
  { name: "GOOGLE_API_USE_MTLS", offset: "0x931f734", count: 2 },
  { name: "GOOGLE_API_USE_MTLS_ENDPOINT", offset: "0x93c3434", count: 1 },
  {
    name: "GOOGLE_APPLICATION_CREDENTIALS",
    offset: "0x93d75ff",
    count: 2,
  },
  {
    name: "GOOGLE_AUTH_TRUST_BOUNDARY_ENABLED",
    offset: "0x94100b4",
    count: 1,
  },
  { name: "GOOGLE_CLOUD_LOCATION", offset: "0x93418d9", count: 2 },
  { name: "GOOGLE_CLOUD_PROJECT", offset: "0x932db4e", count: 2 },
  {
    name: "GOOGLE_CLOUD_QUOTA_PROJECT",
    offset: "0x93a0b67",
    count: 1,
  },
  { name: "GOOGLE_CLOUD_REGION", offset: "0x931bbfa", count: 1 },
  { name: "GOOGLE_CLOUD_SHELL", offset: "0x9307cf4", count: 1 },
  {
    name: "GOOGLE_CLOUD_UNIVERSE_DOMAIN",
    offset: "0x93c31cc",
    count: 1,
  },
  {
    name: "GOOGLE_CLOUD_WORKSTATIONS",
    offset: "0x938fbce",
    count: 1,
  },
  {
    name: "GOOGLE_EXTERNAL_ACCOUNT_ALLOW_EXECUTABLES",
    offset: "0x9450a75",
    count: 3,
  },
  { name: "GOOGLE_GEMINI_BASE_URL", offset: "0x9359a12", count: 3 },
  { name: "GOOGLE_GENAI_API_VERSION", offset: "0x9382c52", count: 1 },
  { name: "GOOGLE_GENAI_USE_ENTERPRISE", offset: "0x93b1b92", count: 3 },
  { name: "GOOGLE_GENAI_USE_VERTEXAI", offset: "0x93930ee", count: 2 },
  { name: "GOOGLE_LOG_DIR", offset: "0x92aa3b9", count: 3 },
  { name: "GOOGLE_MLOCK_HINT", offset: "0x91ba6bb", count: 7 },
  {
    name: "GOOGLE_SDK_GO_LOGGING_LEVEL",
    offset: "0x93bb7fb",
    count: 1,
  },
  { name: "GOOGLE_STATUS_DIR", offset: "0x93033b7", count: 3 },
  { name: "GOOGLE_STDERRTHRESHOLD", offset: "0x935494a", count: 6 },
  { name: "GOOGLE_VERTEX_BASE_URL", offset: "0x935bef0", count: 1 },
  { name: "JETSKI_BROWSER_PORT", offset: "0x9318f26", count: 1 },
  {
    name: "JETSKI_BROWSER_USER_DATA_DIR",
    offset: "0x93bca70",
    count: 1,
  },
  { name: "JETSKI_OAUTH_TOKEN", offset: "0x9303c56", count: 1 },
  { name: "JETSKI_TEST_GAIA_TOKEN", offset: "0x9353f52", count: 1 },
  { name: "JETSKI_VOICE_ADDR", offset: "0x92f184b", count: 1 },
  { name: "VERTEX_AI_MODEL", offset: "0x92c159b", count: 1 },
  { name: "_EXEBOX_EXPOSE_LISTENERS", offset: "0x93848a2", count: 1 },
  { name: "_EXEBOX_LINUX_PROFILE", offset: "0x9346340", count: 2 },
  { name: "_EXEBOX_SBOXSERVE", offset: "0x92f2baf", count: 3 },
  { name: "_EXEBOX_TRACE", offset: "0x9293e67", count: 1 },
  { name: "_EXEBOX_TRAMPOLINE", offset: "0x930812c", count: 1 },
];

const PRE_1005_MARKER = "Omitted-inventory #1005";
const PRE_1061_MARKER = "Omitted-inventory #1061";

function entryFormat(spec: EnvGateSpec): string {
  return `\`${spec.name}\` @\`${spec.offset}\` (×${spec.count})`;
}

function inventoryBlock(
  line: string,
  startMarker: string,
  endMarker?: string,
): string {
  const start = line.indexOf(startMarker);
  if (start < 0) return "";
  const end =
    endMarker === undefined ? line.length : line.indexOf(endMarker, start);
  if (end < 0) return line.slice(start);
  return line.slice(start, end);
}

function missingEntries(
  block: string,
  specs: readonly EnvGateSpec[],
): string[] {
  const problems: string[] = [];
  for (const spec of specs) {
    const expected = entryFormat(spec);
    if (!block.includes(expected)) {
      problems.push(`missing ${expected}`);
    }
  }
  return problems;
}

const INVENTORY_ENTRY_PATTERN =
  /`([A-Z_][A-Z0-9_]*)` @`(0x[0-9a-f]+)` \(×(\d+)\)/g;

interface ParsedEntry {
  name: string;
  offset: string;
  count: number;
}

function parseEntries(text: string): ParsedEntry[] {
  const entries: ParsedEntry[] = [];
  for (const match of text.matchAll(INVENTORY_ENTRY_PATTERN)) {
    entries.push({
      name: match[1] ?? "",
      offset: match[2] ?? "",
      count: Number(match[3] ?? "0"),
    });
  }
  return entries;
}

const PRE_1005_NAMES = new Set(
  parseEntries(
    ENV_INVENTORY_LINE.slice(
      0,
      Math.max(0, ENV_INVENTORY_LINE.indexOf(PRE_1005_MARKER)),
    ),
  ).map((entry) => entry.name),
);

describe("2026-12-27-r2 P2 docs-gt (#1005/#1061 env-gate inventory)", () => {
  test("GT §1 pin identity is unchanged at 043f28fe… and §8 inventory carries the same pin prefix", () => {
    expect(GT_S1).toContain(PIN_SHA);
    expect(ENV_INVENTORY_LINE).toContain(PIN_PREFIX);
    expect(ENV_INVENTORY_LINE).not.toBe("");
  });

  test("GT §8 Omitted-inventory #1005 block lists all 29 env literals with exact offsets/counts and presence-only hedge", () => {
    const block = inventoryBlock(
      ENV_INVENTORY_LINE,
      PRE_1005_MARKER,
      PRE_1061_MARKER,
    );
    expect(
      block,
      "GT §8 env-gate inventory must include an 'Omitted-inventory #1005' block",
    ).not.toBe("");
    expect(block).toContain(PIN_PREFIX);
    expect(block).toMatch(/presence[ -]only/i);
    expect(block).toMatch(/no execution|not executed|unproven/i);
    expect(block).toMatch(/no semantics claimed/i);
    expect(block).toMatch(/disjoint/i);
    expect(ENV_GATES_1005).toHaveLength(29);
    expect(missingEntries(block, ENV_GATES_1005)).toEqual([]);
  });

  test("GT §8 Omitted-inventory #1061 block lists all 94 env literals with exact offsets/counts and presence-only hedge", () => {
    const block = inventoryBlock(ENV_INVENTORY_LINE, PRE_1061_MARKER);
    expect(
      block,
      "GT §8 env-gate inventory must include an 'Omitted-inventory #1061' block",
    ).not.toBe("");
    expect(block).toContain(PIN_PREFIX);
    expect(block).toMatch(/presence[ -]only/i);
    expect(block).toMatch(/no execution|not executed|unproven/i);
    expect(block).toMatch(/no semantics claimed/i);
    expect(block).toMatch(/disjoint/i);
    expect(ENV_GATES_1061).toHaveLength(94);
    expect(missingEntries(block, ENV_GATES_1061)).toEqual([]);
  });

  test("GT §8 #1005/#1061 sets are disjoint from pre-existing inventory names and from each other with no contradictory duplicates", () => {
    const names1005 = new Set(ENV_GATES_1005.map((spec) => spec.name));
    const names1061 = new Set(ENV_GATES_1061.map((spec) => spec.name));
    expect(names1005.size).toBe(29);
    expect(names1061.size).toBe(94);
    expect(names1005.size + names1061.size).toBe(123);

    const problems: string[] = [];
    for (const name of names1005) {
      if (names1061.has(name)) {
        problems.push(`${name} appears in both #1005 and #1061`);
      }
      if (PRE_1005_NAMES.has(name)) {
        problems.push(`${name} duplicates a pre-existing §8 inventory name`);
      }
    }
    for (const name of names1061) {
      if (PRE_1005_NAMES.has(name)) {
        problems.push(`${name} duplicates a pre-existing §8 inventory name`);
      }
    }

    const block1005 = inventoryBlock(
      ENV_INVENTORY_LINE,
      PRE_1005_MARKER,
      PRE_1061_MARKER,
    );
    const block1061 = inventoryBlock(ENV_INVENTORY_LINE, PRE_1061_MARKER);
    const entries1005 = parseEntries(block1005).filter((entry) =>
      names1005.has(entry.name),
    );
    const entries1061 = parseEntries(block1061).filter((entry) =>
      names1061.has(entry.name),
    );

    for (const [label, entries, specs] of [
      ["#1005", entries1005, ENV_GATES_1005],
      ["#1061", entries1061, ENV_GATES_1061],
    ] as const) {
      const expectedByName = new Map(
        specs.map((spec) => [spec.name, spec] as const),
      );
      for (const entry of entries) {
        const expected = expectedByName.get(entry.name);
        if (
          expected &&
          (entry.offset !== expected.offset || entry.count !== expected.count)
        ) {
          problems.push(
            `${label}: ${entry.name} contradictory entry @${entry.offset} ×${entry.count} vs expected @${expected.offset} ×${expected.count}`,
          );
        }
      }
      for (const spec of specs) {
        const occurrences = entries.filter(
          (entry) => entry.name === spec.name,
        );
        if (occurrences.length !== 1) {
          problems.push(
            `${label}: ${spec.name} expected exactly 1 inventory entry, found ${occurrences.length}`,
          );
        }
      }
    }

    expect(
      problems,
      "GT §8 #1005/#1061 names must be disjoint and each appear once with the verified offset/count",
    ).toEqual([]);
  });
});
