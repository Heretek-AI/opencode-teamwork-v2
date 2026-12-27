import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Deterministic repo-only guard for Wave P2 docs-gt (2026-12-27):
 * #922: docs/GROUND_TRUTH.md §8 env-gate inventory omits 26 additional
 * agy 1.6.4 auth/control/display env literals (presence-only).
 *
 * Reads only committed repository files so it runs in CI without the
 * installed target binary, live home state, or trace bundles.
 */

const REPO_ROOT = join(import.meta.dir, "..", "..");
const PIN_PREFIX = "043f28fe";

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

const GT = readFileSync(join(REPO_ROOT, "docs/GROUND_TRUTH.md"), "utf8");
const GT_S8 = sectionBetween(GT, /^## 8\./, /^## 9\./);

const EXPECTED_922_ENV_GATES: ReadonlyArray<
  readonly [name: string, offset: string, count: number]
> = [
  ["AGY_ADC_AUTH", "0x9275cec", 26],
  ["AGY_CA_CERT", "0x92593ed", 2],
  ["AGY_CLI_CDE_AUTH_ACTION", "0x936b0b9", 2],
  ["AGY_CLI_DISABLE_INLINE_MERMAID", "0x93d9b07", 1],
  ["AGY_CLI_DISABLE_LATEX", "0x9342440", 2],
  ["AGY_CLI_DISABLE_MERMAID_ASCII", "0x93cb3bd", 1],
  ["AGY_CLI_CMD_OUTPUT_PERCENTAGE", "0x93cb3da", 2],
  ["AGY_CLI_FORCE_OSC8", "0x93048c8", 1],
  ["AGY_CLI_HIDE_ACCOUNT_INFO", "0x9390cfe", 2],
  ["AGY_CLI_HIDE_LOGO", "0x92ef5d4", 2],
  ["AGY_CLI_LOGO_STYLE", "0x93048da", 1],
  ["AGY_CLI_MAC_OPTION_AS_ALT", "0x9390ce5", 2],
  ["AGY_CLI_REMOTE_CONTROL_WEB_VERSION", "0x9406990", 1],
  ["AGY_CLI_TOKEN_SEEDED", "0x932cb36", 2],
  ["AGY_CLI_WORK_EFFICIENTLY", "0x937f99a", 1],
  ["AGY_DEV_UI_URL", "0x93a01fd", 2],
  ["ANTIGRAVITY_CSRF_TOKEN", "0x935a134", 22],
  ["ANTIGRAVITY_DISABLE_EMBEDDED_RIPGREP", "0x941fb71", 2],
  ["ANTIGRAVITY_DISABLE_LEGACY_PLUGIN_OAUTH_FALLBACK", "0x9486454", 1],
  ["ANTIGRAVITY_DISABLE_TELEMETRY", "0x93cdd16", 1],
  ["ANTIGRAVITY_LS_VERSION", "0x935a14a", 1],
  ["ANTIGRAVITY_PERM_GRANTS", "0x937169b", 2],
  ["ANTIGRAVITY_REMOTE_OOB_AUTH", "0x93afbd3", 1],
  ["JETSKI_CLI_LOGO_STYLE", "0x9342455", 1],
  ["JETSKI_PROXY_SOCKET", "0x931be0e", 1],
  ["JETSKI_REMOTE_CONTROL_USE_FASTPUSH", "0x9409e28", 1],
];

describe("2026-12-27 P2 docs-gt (#922 agy 1.6.4 env-gate inventory)", () => {
  test("GT §8 Undocumented env gates line records all 26 #922 literals with offsets, counts, pin prefix, and presence-only hedge", () => {
    const line =
      GT_S8.split("\n").find((candidate) =>
        candidate.includes("Undocumented env gates"),
      ) ?? "";
    expect(
      line,
      "GT §8 must keep a line containing 'Undocumented env gates'",
    ).not.toBe("");

    const markerIdx = line.indexOf("Omitted-inventory #922");
    expect(
      markerIdx,
      "GT §8 env-gate inventory must include an 'Omitted-inventory #922' block",
    ).toBeGreaterThanOrEqual(0);

    const block = line.slice(markerIdx);
    expect(block).toContain(PIN_PREFIX);
    expect(block).toMatch(/presence only/i);
    expect(block).toMatch(/no semantics claimed|gate effects unproven/i);

    const problems: string[] = [];
    for (const [name, offset, count] of EXPECTED_922_ENV_GATES) {
      const expected = `\`${name}\` @\`${offset}\` (×${count})`;
      if (!block.includes(expected)) {
        problems.push(`missing ${expected}`);
      }
    }
    expect(
      problems,
      "GT §8 #922 block must record all 26 env-gate literals with exact offsets and counts",
    ).toEqual([]);
  });

  test("GT §8 keeps older #485/#570/#717 provenance intact", () => {
    const line =
      GT_S8.split("\n").find((candidate) =>
        candidate.includes("Undocumented env gates"),
      ) ?? "";
    expect(line).toContain("(#485;");
    expect(line).toContain("Omitted-inventory #570");
    expect(line).toContain("Omitted-inventory #717");
    expect(line).toContain("Omitted-inventory #922");
    expect(line).toContain("AGY_MODEL");
  });
});
