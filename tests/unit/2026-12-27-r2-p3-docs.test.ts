import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Deterministic repo-only guards for remediation cycle 2026-12-27-r2 P3 docs
 * (batch B): #958, #976, #991, #994, #1000, #1001, #1006, #1027, #1038, #1058.
 *
 * Reads only committed repository files (docs + source); never touches host
 * ~/.gemini, the installed agy binary, or gitignored trace bundles.
 */

const REPO_ROOT = join(import.meta.dir, "..", "..");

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

function lineNumberContaining(lines: readonly string[], needle: string): number {
  const index = lines.findIndex((line) => line.includes(needle));
  return index < 0 ? 0 : index + 1;
}

const GT = readRepo("docs/GROUND_TRUTH.md");
const NOTES = readRepo("docs/NOTES.md");
const AGENTS = readRepo("AGENTS.md");
const README = readRepo("README.md");
const CHANGELOG = readRepo("CHANGELOG.md");
const SANDBOX_README = readRepo("contrib/agy-sandbox/README.md");
const DUMP_SH = readRepo("contrib/agy-sandbox/dump.sh");
const ENTRYPOINT_SH = readRepo("contrib/agy-sandbox/entrypoint.sh");
const COMPOSE_YAML = readRepo("contrib/agy-sandbox/compose.yaml");
const CORE = readRepo("src/core/index.ts");
const PLUGIN = readRepo("src/plugin/index.ts");
const CLI = readRepo("src/cli/index.ts");
const TRACE = readRepo(".audit-traces/bin/trace-agy.sh");

const GT_S1 = sectionBetween(GT, /^## 1\./, /^## 2\./);
const GT_S2 = sectionBetween(GT, /^## 2\./, /^## 3\./);
const GT_S41 = sectionBetween(GT, /^### 4\.1/, /^### 4\.2/);
const GT_S43 = sectionBetween(GT, /^### 4\.3/, /^## 5\./);
const GT_S11 = sectionBetween(GT, /^## 11\./, /^## /);

describe("2026-12-27-r2 P3 docs batch B", () => {
  test("#958 AGENTS cites documented M4 audit labels F1–F11 (15 findings), not F12–F16", () => {
    expect(AGENTS).toMatch(/M4\s+audit\s+\(F1[–-]F11/);
    expect(AGENTS).not.toMatch(/F1[–-]F16/);
    expect(AGENTS).not.toMatch(/\bF1[2-6]\b/);
    expect(NOTES).not.toMatch(/\bF1[2-6]\b/);

    const m4 = sectionBetween(NOTES, /^## M4/, /^## M5/);
    expect(m4).toContain("2 HIGH, 9 MEDIUM, 4 LOW");
    expect(m4).toContain("15 findings");
    expect(m4).toMatch(/F1[–-]F11/);
  });

  test("#976 GT §4.1/§11 document the shipped aged-working hung stall rule", () => {
    const monitorLine =
      GT_S41.split("\n").find((line) => line.includes("Standing roles:")) ?? "";
    expect(monitorLine).not.toBe("");
    expect(monitorLine).toContain("600000 ms");
    expect(monitorLine).toContain("hung");
    expect(monitorLine).toContain("updatedAt");
    expect(monitorLine).toContain("DETECT_STALL_WORKING_STALE_MS");
    expect(monitorLine).toMatch(/fresh `working` member still masks/i);

    expect(CORE).toContain("DETECT_STALL_WORKING_STALE_MS = 600_000");
    expect(CORE).toMatch(/StallCause = [^;]*"hung"/);

    expect(GT_S11).toContain("detectStall");
    expect(GT_S11).toContain("hung");
    expect(GT_S11).toContain("600000 ms");
    expect(GT_S11).not.toContain(
      "pure `detectStall` (stall def per §4.1 as corrected).",
    );
  });

  test("#991 NOTES kill-guard citations resolve to the current src/plugin/index.ts guard line", () => {
    const pluginLines = PLUGIN.split("\n");
    const guardLine = lineNumberContaining(
      pluginLines,
      'const hasRemovableWorkspace = workspace.mode !== "inherit"',
    );
    expect(guardLine).toBeGreaterThan(0);
    expect(pluginLines[guardLine - 1]).toContain('workspace.mode !== "inherit"');

    const seamLines = NOTES.split("\n").filter(
      (line) =>
        line.includes("#517") && line.includes("src/plugin/index.ts:"),
    );
    expect(seamLines.length).toBeGreaterThan(0);
    for (const line of seamLines) {
      expect(line).toContain(`src/plugin/index.ts:${guardLine}`);
    }
    expect(NOTES).not.toContain("src/plugin/index.ts:7719");
    expect(NOTES).not.toContain("src/plugin/index.ts:7743");
    expect(NOTES).not.toContain("`plugin:7719`");

    // The same refreshed seam line's core citations resolve to current symbols.
    const docsSeam =
      NOTES.split("\n").find((line) => line.includes("**Docs/guards seam:**")) ??
      "";
    expect(docsSeam).toContain(`src/plugin/index.ts:${guardLine}`);
    const coreLines = CORE.split("\n");
    const removeStart = lineNumberContaining(
      coreLines,
      "export function removeMemberWorkspace(",
    );
    const inheritGuard = lineNumberContaining(
      coreLines,
      'if (member.workspace.mode === "inherit") return;',
    );
    const parseStart = lineNumberContaining(
      coreLines,
      "function parseMembersFile(",
    );
    const versionCheck = lineNumberContaining(
      coreLines,
      'members.json version must be 1',
    );
    const citedRanges = Array.from(
      docsSeam.matchAll(/src\/core\/index\.ts:(\d+)-(\d+)/g),
      (match) => ({ start: Number(match[1]), end: Number(match[2]) }),
    );
    expect(
      citedRanges.some(
        (range) => range.start <= removeStart && range.end >= inheritGuard,
      ),
    ).toBe(true);
    expect(
      citedRanges.some(
        (range) => range.start <= parseStart && range.end >= versionCheck,
      ),
    ).toBe(true);
    expect(docsSeam).toContain(`:${inheritGuard}`);
  });

  test("#994 GT §1 records the dated manifest-valid live bundle on current pin 043f28fe", () => {
    expect(GT_S1).toContain("20261225T113809Z-558976");
    expect(GT_S1).toContain("manifest-valid");
    expect(GT_S1).toContain("59 files");
    expect(GT_S1).toContain("2026-12-25T11:38:09Z");
    expect(GT_S1).toContain("2026-12-25T11:40:57Z");
    expect(GT_S1).toContain("exit 0");
    expect(GT_S1).toContain("gemini-helium-medium");
    expect(GT_S1).toContain("agy_version_probe=1.6.4");
    expect(GT_S1).toContain("043f28fe");
    // Static pin evidence and changelog offsets stay intact.
    expect(GT_S1).toContain("377484264 B");
    expect(GT_S1).toContain("0x12be245f");
    expect(GT_S1).toContain("0x9e68e58");
    // Old false claims are gone.
    expect(GT_S1).not.toContain("no live bundle exists on this pin yet");
    expect(GT_S1).not.toContain("no live turn has been run on `043f28fe…`");
  });

  test("#1000 sandbox README/NOTES/dump.sh agree on default cache excludes and --include-caches", () => {
    const readme = SANDBOX_README.replace(/\s+/g, " ");
    expect(readme).toContain("home/.cache");
    expect(readme).toContain("home/.local");
    expect(readme).toContain("home/.npm");
    expect(readme).toContain("--include-caches");
    expect(readme).toContain("--skip-workspace");
    expect(readme).not.toContain(
      "containing `home/`, `workspace/` and `interactive-dump.meta.json`",
    );

    expect(DUMP_SH).toContain("--exclude=home/.cache");
    expect(DUMP_SH).toContain("--exclude=home/.local");
    expect(DUMP_SH).toContain("--exclude=home/.npm");
    expect(DUMP_SH).toContain("--include-caches");

    const notesDump =
      NOTES.split("\n").find((line) => line.includes("**Interactive TTY + dump:**")) ??
      "";
    expect(notesDump).toContain("home/.cache");
    expect(notesDump).toContain("home/.local");
    expect(notesDump).toContain("home/.npm");
    expect(notesDump).toContain("--include-caches");
    expect(notesDump).toContain("--skip-workspace");
  });

  test("#1001 NOTES trap line and CLI legacy citation resolve to current lines", () => {
    const traceLines = TRACE.split("\n");
    const trapLine =
      traceLines.findIndex(
        (line) => line.trim() === `trap 'rm -rf "$RAW_DIR"' EXIT`,
      ) + 1;
    expect(trapLine).toBeGreaterThan(0);
    expect(NOTES).toContain(`matching trap at line ${trapLine}`);
    expect(NOTES).not.toContain("matching trap at line 224");

    const cliLines = CLI.split("\n");
    const isDoneLine = lineNumberContaining(
      cliLines,
      "function isDonePost(text: string): boolean {",
    );
    const incompleteStart = lineNumberContaining(
      cliLines,
      "export function incompleteMembers(",
    );
    expect(isDoneLine).toBeGreaterThan(0);
    expect(incompleteStart).toBeGreaterThan(isDoneLine);
    let incompleteEnd = incompleteStart;
    let depth = 0;
    let started = false;
    for (let i = incompleteStart - 1; i < cliLines.length; i += 1) {
      for (const ch of cliLines[i] ?? "") {
        if (ch === "{") {
          depth += 1;
          started = true;
        } else if (ch === "}") {
          depth -= 1;
        }
      }
      if (started && depth === 0) {
        incompleteEnd = i + 1;
        break;
      }
    }
    expect(incompleteEnd).toBeGreaterThan(incompleteStart);

    const cliCitation = `src/cli/index.ts:${isDoneLine}-${incompleteEnd}`;
    expect(GT).toContain(cliCitation);
    expect(NOTES).toContain(cliCitation);
    expect(NOTES).not.toContain("src/cli/index.ts:1810-1881");
    expect(NOTES).not.toContain("src/cli/index.ts:1815-1886");
  });

  test("#1006 GT §4.3 Sentinel role sizes are UTF-8 byte counts, not character counts", () => {
    expect(GT_S43).toContain("UTF-8 byte lengths");
    const expected: ReadonlyArray<readonly [string, string]> = [
      ["`ROOT`", "14,346 B"],
      ["`teamwork` Coordinator / PROJECT SENTINEL", "47,980 B"],
      ["`teamwork_interviewer`", "24,515 B"],
      ["`teamwork_orchestrator`", "11,427 B"],
      ["`teamwork_spec_miner`", "8,095 B"],
    ];
    for (const [role, size] of expected) {
      const line =
        GT_S43.split("\n").find((candidate) => candidate.includes(role)) ??
        "";
      expect(line).not.toBe("");
      expect(line).toContain(size);
    }
    for (const stale of [
      "14,342 B",
      "47,773 B",
      "24,489 B",
      "11,403 B",
      "8,073 B",
    ]) {
      expect(GT).not.toContain(stale);
    }
  });

  test("#1027 GT §2 and NOTES use the 18 case-sensitive / 26 case-insensitive Sentinel split", () => {
    const s2PromptLine =
      GT_S2.split("\n").find((line) =>
        line.includes("Sentinel/teamwork system prompt"),
      ) ?? "";
    expect(s2PromptLine).toContain("18 case-sensitive `Sentinel`");
    expect(s2PromptLine).toContain("26 case-insensitive `sentinel`");
    expect(s2PromptLine).not.toContain("(26 `Sentinel` occurrences)");

    expect(GT).not.toContain("26 `Sentinel` occurrences");
    expect(NOTES).not.toContain("26 `Sentinel` occurrences");
    const notesVerify =
      NOTES.split("\n").find((line) => line.includes("- **Live verification.**")) ??
      "";
    expect(notesVerify).toContain("18 case-sensitive `Sentinel`");
    expect(notesVerify).toContain("26 case-insensitive `sentinel`");

    expect(GT_S43).toContain("`Sentinel` (case-sensitive): `18`");
    expect(GT_S43).toContain("`sentinel` (case-insensitive): `26`");
  });

  test("#1038 CHANGELOG [Unreleased] and README include the 2026-12-27 remediation cycle (PR #940 / Epic #939)", () => {
    const unreleased = sectionBetween(
      CHANGELOG,
      /^## \[Unreleased\]/,
      /^## \[1\.2\.0\]/,
    );
    expect(unreleased).toContain("2026-12-27");
    expect(unreleased).toContain("PR #940");
    expect(unreleased).toContain("Epic #939");
    expect(unreleased).toContain("Audit Epic #891");
    expect(unreleased).toContain("32/32");
    // At closeout the completed 2026-12-27-r2 cycle entry is recorded too.
    expect(unreleased).toContain("2026-12-27-r2");
    expect(unreleased).toContain("Epic #1093");
    expect(unreleased).toContain("Audit Epic #941");
    expect(unreleased).toContain("134/134");

    const readmeTop = README.split("\n").slice(0, 30).join("\n");
    expect(readmeTop).toContain("2026-12-27");
    expect(readmeTop).toContain("PR #940");
    expect(readmeTop).toContain("Epic #939");
    expect(readmeTop).toContain("2026-12-27-r2");
    expect(readmeTop).toContain("Epic #1093");

    const history = README.slice(README.indexOf("History:"));
    expect(history).toContain("2026-12-27");
    expect(history).toContain("PR #940");
    expect(history).toContain("Epic #939");
    expect(history).toContain("2026-12-27-r2");
    expect(history).toContain("Epic #1093");

    expect(NOTES).toContain(
      "## Cycle 2026-12-27 Remediation Summary (Audit Epic #891 / Remediation Epic #939)",
    );
  });

  test("#1058 gateway custom-model docs record the inline-listed 65535/thinkingBudget 4096 profile", () => {
    const gtGatewayLine =
      GT_S2.split("\n").find((line) => line.includes("AGY_LLM_GATEWAY_MODELS")) ??
      "";
    expect(gtGatewayLine).toContain("unrecognized (unlisted) custom model id");
    expect(gtGatewayLine).toContain("maxOutputTokens:65535");
    expect(gtGatewayLine).toContain("thinkingBudget:4096");
    expect(gtGatewayLine).toContain("20261227T075740Z-12");
    expect(gtGatewayLine).toContain("model_lock.mode=gateway-model");
    expect(GT_S2).not.toContain(
      "custom model ids are capped to 4096 output tokens",
    );

    const notesProfile =
      NOTES.split("\n").find((line) =>
        line.includes("**Model profile matters.**"),
      ) ?? "";
    expect(notesProfile).toContain("unrecognized (unlisted) custom gateway id");
    expect(notesProfile).toContain("maxOutputTokens:65535");
    expect(notesProfile).toContain("thinkingBudget:4096");
    expect(notesProfile).toContain("20261227T075740Z-12");
    expect(notesProfile).toContain("AGY_LLM_GATEWAY_MODELS");

    const sandboxReadme = SANDBOX_README.replace(/\s+/g, " ");
    expect(sandboxReadme).toContain("AGY_LLM_GATEWAY_MODELS");
    expect(sandboxReadme).toContain("maxOutputTokens: 65535");
    expect(sandboxReadme).toContain("thinkingBudget: 4096");
    expect(sandboxReadme).not.toContain(
      "instead of the custom-family 4096-token cap + no-thinking fallback",
    );

    expect(ENTRYPOINT_SH).toContain(
      'export AGY_LLM_GATEWAY_MODELS="${AGY_LLM_GATEWAY_MODELS:-$MODEL}"',
    );
    expect(COMPOSE_YAML).toContain(
      "AGY_LLM_GATEWAY_MODELS: ${AGY_SANDBOX_MODEL:-gemini-4-neon}",
    );
  });
});
