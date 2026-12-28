import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Deterministic repo-only guards for remediation cycle 2026-12-27-r3 docs-gt:
 * #1207 (23 pinned agy 1.6.4 env literals in GT §8) and #1260 (branch-mode
 * parity divergence: agy 1.6.4 fork code uses git-worktree + WIP seeding
 * while the prompt/schema text still says isolated clone; shipped repo
 * branch mode stays an isolated clone without parent WIP seeding).
 *
 * These tests read only committed repository files and never access the
 * installed binary or run agy. Env names/offsets/counts are presence-only;
 * no gate semantics are claimed.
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

function textBetween(text: string, start: string, end: string): string {
  const from = text.indexOf(start);
  if (from < 0) return "";
  const to = text.indexOf(end, from + start.length);
  if (to < 0) return text.slice(from);
  return text.slice(from, to);
}

const GT = readRepo("docs/GROUND_TRUTH.md");
const GT_S1 = sectionBetween(GT, /^## 1\./, /^## 2\./);
const GT_S8 = sectionBetween(GT, /^## 8\./, /^## 9\./);
const TIER3 = readRepo("docs/TIER3_DESIGN.md");
const CORE = readRepo("src/core/index.ts");
const CORE_LINES = CORE.split("\n");

const ENV_INVENTORY_LINE =
  GT_S8.split("\n").find((line) => line.includes("Undocumented env gates")) ??
  "";
const MARKER_1207 = "Omitted-inventory #1207";

interface CodeLoadedEnvGate {
  name: string;
  offset: string;
  calls: string;
}

interface LiteralEnvGate {
  name: string;
  offset: string;
  count: number;
}

// #1207: 10 agy 1.6.4 env names loaded at decode-validated call sites.
// Offsets/calls are static byte-search/instruction results on pin 043f28fe….
const CODE_LOADED_1207: readonly CodeLoadedEnvGate[] = [
  { name: "AUTO_UPDATER_TEST_MODE", offset: "0x9353d2c", calls: "2/2" },
  { name: "USER_INFO_OVERRIDE_URL", offset: "0x9353e08", calls: "1/1" },
  {
    name: "FORCE_AICODE_MODELS_SHADOW_DIFF",
    offset: "0x93e3557",
    calls: "1/1",
  },
  { name: "USE_AICODE", offset: "0x923cff9", calls: "1/1" },
  { name: "CHROME_DEVTOOLS_MCP_JS", offset: "0x935b41c", calls: "1/1" },
  { name: "CLI_CLIPBOARD_FILE", offset: "0x9304b1a", calls: "3/3" },
  { name: "CIDER_SHELL_INTEGRATION", offset: "0x936fe42", calls: "2/2" },
  { name: "IS_DEMO", offset: "0x91f1e1d", calls: "2/2" },
  {
    name: "ANTIGRAVITY_USE_REMOTE_PLUGIN_OAUTH",
    offset: "0x9414a54",
    calls: "1/1",
  },
  {
    name: "ANTIGRAVITY_PLUGIN_SHIM_DIR",
    offset: "0x93b1d27",
    calls: "1/1",
  },
];

// #1207: 13 agy 1.6.4 literal env-name strings absent from GT §8.
const LITERAL_1207: readonly LiteralEnvGate[] = [
  { name: "GOOGLE_ALLOW_KERNEL_COREDUMPS", offset: "0xa1e1545", count: 2 },
  {
    name: "GOOGLE_ALLOW_USERSPACE_COREDUMPS",
    offset: "0xa1d636e",
    count: 2,
  },
  { name: "GOOGLE_ALSOLOGTOSTDERR", offset: "0x9354960", count: 3 },
  { name: "GOOGLE_DEBUG_ON_FAILURE", offset: "0xa1c26e6", count: 2 },
  {
    name: "GOOGLE_DISABLE_EXEC_MEMORY_HARDENING",
    offset: "0xa1bb741",
    count: 1,
  },
  { name: "GOOGLE_DISABLE_SECCOMP_POLICY", offset: "0xa1b9e61", count: 1 },
  { name: "GOOGLE_EXIT_TIMEOUT_SECONDS", offset: "0xa1d7619", count: 1 },
  { name: "GOOGLE_HUGEPAGE_DATA_HINT", offset: "0xa1c097a", count: 1 },
  { name: "GOOGLE_LOGTOSTDERR", offset: "0x930450e", count: 3 },
  { name: "GOOGLE_MAX_LOG_MB", offset: "0x92ef271", count: 3 },
  { name: "GOOGLE_SYNCH_DEADLOCK_DETECTION", offset: "0xa1c3f87", count: 1 },
  { name: "SSL_CERT_DIR", offset: "0x9277348", count: 2 },
  { name: "SSL_CERT_FILE", offset: "0x92911b7", count: 3 },
];

const TIER3_WORKSPACE_SEMANTICS = textBetween(
  TIER3,
  "**Workspace semantics",
  "**projectKey v2",
);
const CORE_DOC_START = CORE.indexOf(" * Create (or idempotently return) a member's workspace");
const CORE_DOC_END = CORE.indexOf("export function createMemberWorkspace(", CORE_DOC_START);
const CORE_CREATE_DOC =
  CORE_DOC_START >= 0 && CORE_DOC_END > CORE_DOC_START
    ? CORE.slice(CORE_DOC_START, CORE_DOC_END)
    : "";
const CLONE_IMPL_LINE_INDEX = CORE_LINES.findIndex((line) =>
  line.includes(
    'const cloneResult = runGit(["clone", "--no-local", "--no-hardlinks", canonicalProject, wsDir]);',
  ),
);

describe("2026-12-27-r3 P2 docs-gt (#1207 agy 1.6.4 env-gate inventory)", () => {
  test("GT §8 Omitted-inventory #1207 block lists all 23 env literals with exact offsets/calls/counts", () => {
    const markerIndex = ENV_INVENTORY_LINE.indexOf(MARKER_1207);
    expect(
      markerIndex,
      "GT §8 env-gate inventory must include an 'Omitted-inventory #1207' block",
    ).toBeGreaterThanOrEqual(0);
    const block = ENV_INVENTORY_LINE.slice(markerIndex);
    expect(block).toContain(PIN_PREFIX);
    expect(block).toMatch(/presence[ -]only/i);
    expect(block).toMatch(/no execution|not executed|unproven/i);
    expect(block).toMatch(/no semantics claimed/i);
    expect(block).toMatch(/disjoint/i);
    expect(block).toMatch(/code-loaded/i);
    expect(block).toMatch(/literal/i);

    expect(CODE_LOADED_1207).toHaveLength(10);
    expect(LITERAL_1207).toHaveLength(13);

    const problems: string[] = [];
    for (const spec of CODE_LOADED_1207) {
      const expected = `\`${spec.name}\` @\`${spec.offset}\` (calls ${spec.calls})`;
      if (!block.includes(expected)) {
        problems.push(`missing ${expected}`);
      }
    }
    for (const spec of LITERAL_1207) {
      const expected = `\`${spec.name}\` @\`${spec.offset}\` (×${spec.count})`;
      if (!block.includes(expected)) {
        problems.push(`missing ${expected}`);
      }
    }
    expect(
      problems,
      "GT §8 #1207 block must record all 23 env literals with exact offsets and call/literal counts",
    ).toEqual([]);
  });

  test("GT §8 #1207 names are disjoint from pre-existing inventory and each appears once with older provenance intact", () => {
    expect(GT_S1).toContain(PIN_SHA);
    expect(ENV_INVENTORY_LINE).toContain("(#485;");
    expect(ENV_INVENTORY_LINE).toContain("Omitted-inventory #570");
    expect(ENV_INVENTORY_LINE).toContain("Omitted-inventory #717");
    expect(ENV_INVENTORY_LINE).toContain("Omitted-inventory #922");
    expect(ENV_INVENTORY_LINE).toContain("Omitted-inventory #1005");
    expect(ENV_INVENTORY_LINE).toContain("Omitted-inventory #1061");
    expect(ENV_INVENTORY_LINE).toContain("AGY_CLI_VERSION_OVERRIDE");
    expect(ENV_INVENTORY_LINE).toContain("AGY_CLI_DISABLE_AUTO_UPDATE");

    const markerIndex = ENV_INVENTORY_LINE.indexOf(MARKER_1207);
    expect(
      markerIndex,
      "GT §8 env-gate inventory must include an 'Omitted-inventory #1207' block",
    ).toBeGreaterThanOrEqual(0);
    const before1207 = ENV_INVENTORY_LINE.slice(0, markerIndex);
    const block = ENV_INVENTORY_LINE.slice(markerIndex);

    const allNames = [
      ...CODE_LOADED_1207.map((spec) => spec.name),
      ...LITERAL_1207.map((spec) => spec.name),
    ];
    expect(new Set(allNames).size).toBe(23);

    const problems: string[] = [];
    for (const name of allNames) {
      if (before1207.includes(`\`${name}\``)) {
        problems.push(`${name} already appears in the pre-#1207 §8 inventory`);
      }
      const occurrences = block.split(`\`${name}\``).length - 1;
      if (occurrences !== 1) {
        problems.push(`${name} expected once in #1207 block, found ${occurrences}`);
      }
    }
    expect(
      problems,
      "GT §8 #1207 names must be disjoint from older inventory and each appear exactly once",
    ).toEqual([]);
  });
});

describe("2026-12-27-r3 P2 docs-gt (#1260 branch-mode parity divergence)", () => {
  test("docs/TIER3_DESIGN.md records the agy 1.6.4 worktree+WIP branch divergence, repo isolated-clone behavior, and workaround", () => {
    expect(
      TIER3_WORKSPACE_SEMANTICS,
      "docs/TIER3_DESIGN.md must keep a Workspace semantics section",
    ).not.toBe("");
    expect(TIER3_WORKSPACE_SEMANTICS).toContain("#1260");
    expect(TIER3_WORKSPACE_SEMANTICS).toMatch(/parity divergence/i);
    expect(TIER3_WORKSPACE_SEMANTICS).toContain("git-worktree backend");
    expect(TIER3_WORKSPACE_SEMANTICS).toContain("WIP seeding");
    expect(TIER3_WORKSPACE_SEMANTICS).toMatch(/prompt\/schema/i);
    expect(TIER3_WORKSPACE_SEMANTICS).toMatch(/without parent WIP seeding/i);
    expect(TIER3_WORKSPACE_SEMANTICS).toMatch(/workaround/i);
    expect(TIER3_WORKSPACE_SEMANTICS).toContain("share");
    expect(TIER3_WORKSPACE_SEMANTICS).toMatch(/commit parent WIP first/i);

    // The old unqualified claim grounded branch solely in the quote must be gone.
    expect(
      TIER3_WORKSPACE_SEMANTICS,
      "docs/TIER3_DESIGN.md must not present branch as solely grounded in the isolated-clone quote",
    ).not.toContain('per "branch is a fully isolated clone"');

    const sketchComment = textBetween(
      TIER3,
      "// branch  → git clone --no-local --no-hardlinks",
      "export function refreshMemberWorkspace",
    );
    expect(sketchComment).toContain("#1260");
    expect(sketchComment).toMatch(/parity divergence/i);
  });

  test("src/core/index.ts branch doc/contract and clone impl comments record the deliberate divergence while line numbers stay stable", () => {
    expect(
      CORE_CREATE_DOC,
      "createMemberWorkspace doc comment must exist",
    ).not.toBe("");
    expect(CORE_CREATE_DOC).toContain("#1260");
    expect(CORE_CREATE_DOC).toMatch(/parity divergence/i);
    expect(CORE_CREATE_DOC).toContain("git-worktree backend");
    expect(CORE_CREATE_DOC).toContain("WIP seeding");
    expect(CORE_CREATE_DOC).toMatch(/without parent WIP seeding/i);
    expect(CORE_CREATE_DOC).toMatch(/workaround/i);
    expect(CORE_CREATE_DOC).toContain("share");
    expect(CORE_CREATE_DOC).toMatch(/commit parent WIP first/i);

    expect(
      CLONE_IMPL_LINE_INDEX,
      "branch clone implementation line must exist",
    ).toBeGreaterThanOrEqual(0);
    // Pre-existing pinned citation: clone impl at src/core/index.ts:8366.
    expect(CLONE_IMPL_LINE_INDEX + 1).toBe(8366);
    const implComments = CORE_LINES.slice(
      CLONE_IMPL_LINE_INDEX - 2,
      CLONE_IMPL_LINE_INDEX,
    ).join("\n");
    expect(implComments).toContain("#1260");
    expect(implComments).toMatch(/parity divergence/i);
    expect(implComments).toContain("git-worktree backend");
    expect(implComments).toContain("WIP seeding");
    expect(implComments).toMatch(/without parent WIP seeding/i);
    expect(implComments).toMatch(/workaround/i);
    expect(implComments).toMatch(/commit parent WIP first/i);

    // Pre-existing pinned citation: branch doc bullet starts at line 7934.
    expect(CORE_LINES[7933]).toContain(
      "`branch`: `git clone --no-local --no-hardlinks <project> <wsDir>`",
    );
  });
});
