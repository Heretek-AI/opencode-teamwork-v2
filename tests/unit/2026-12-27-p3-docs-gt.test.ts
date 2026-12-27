import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Deterministic repo-only guards for Wave P3 docs-gt (2026-12-27):
 * #919 (GT §6 MCP multi-surface counts 1->8, 3->8, 39->41, dated/volatile),
 * #920 (GT §7 ~/.gemini/config/skills/ standalone count 1->5 dirs + sidecar path),
 * #921 (GT §1 stale predecessor backup agy.1798198457780161992.old absent from disk),
 * #938 (GT §2/§4/§11 Enterprise Gateway /teamwork Sentinel topology & caveats).
 *
 * Reads only committed repository files so it runs in CI without the
 * installed target binary, live home state, or trace bundles.
 */

const REPO_ROOT = join(import.meta.dir, "..", "..");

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

const GT = readFileSync(join(REPO_ROOT, "docs/GROUND_TRUTH.md"), "utf8");
const GT_S1 = sectionBetween(GT, /^## 1\./, /^## 2\./);
const GT_S2 = sectionBetween(GT, /^## 2\./, /^## 3\./);
const GT_S4 = sectionBetween(GT, /^## 4\./, /^## 5\./);
const GT_S6 = sectionBetween(GT, /^## 6\./, /^## 7\./);
const GT_S7 = sectionBetween(GT, /^## 7\./, /^## 8\./);
const GT_S11 = sectionBetween(GT, /^## 11\./, /^## /);

describe("2026-12-27 P3 docs-gt (#919/#920/#921/#938)", () => {
  test("#919 GT §6 updates MCP multi-surface counts (8, 8, 41) and marks them dated/volatile while keeping #465 provenance", () => {
    const line =
      GT_S6.split("\n").find((candidate) =>
        candidate.includes("MCP configuration is **multi-surface**"),
      ) ?? "";
    expect(line, "GT §6 must keep the multi-surface MCP line").not.toBe("");
    expect(line).toContain("#465");
    expect(line).toContain("#919");
    expect(line).toMatch(/2026-12-27/);
    expect(line).toMatch(/`~\/\.gemini\/settings\.json`[^)]*`mcpServers`:\s*8\b/);
    expect(line).toMatch(
      /`~\/\.gemini\/config\/mcp_config\.json`[^)]*`mcpServers`:\s*8\b/,
    );
    expect(line).toMatch(
      /`~\/\.gemini\/antigravity\/mcp_config\.json`[^)]*`mcpServers`:\s*19\b/,
    );
    expect(line).toMatch(
      /`~\/\.gemini\/antigravity-cli\/mcp\/`\s*\(41\s+immediate cached-server entries/,
    );
    expect(line).toMatch(/volatile|dated/i);
    expect(line).toMatch(/epistemic-swarm[^;)]*4/);
    expect(line).toMatch(/openviking-memory[^;)]*1/);
    expect(line).toMatch(/android-cli-plugin[^;)]*absent|does not/i);
  });

  test("#920 GT §7 updates ~/.gemini/config/skills/ standalone count to 5 dirs, marks host counts volatile, and notes exact sidecar path", () => {
    const problems: string[] = [];
    if (!/\b5 standalone skills?\b/.test(GT_S7)) {
      problems.push("GT §7 must record 5 standalone skills");
    }
    if (!/config\/skills\/`?\s*\(5 dirs/.test(GT_S7)) {
      problems.push("GT §7 must record ~/.gemini/config/skills/ (5 dirs)");
    }
    if (!/#920/.test(GT_S7)) {
      problems.push("GT §7 must cite #920");
    }
    if (!/dated\/volatile|volatile snapshot/i.test(GT_S7)) {
      problems.push("GT §7 must mark host-installed skill counts as dated/volatile snapshots");
    }
    if (
      !GT_S7.includes(
        "~/.gemini/antigravity-cli/builtin/plugins/swarm/sidecars/swarm_board/sidecar.json",
      )
    ) {
      problems.push(
        "GT §7 must record the exact builtin swarm_board sidecar.json path",
      );
    }
    if (/\b1 standalone skill\b/.test(GT_S7)) {
      problems.push("GT §7 retains stale '1 standalone skill'");
    }
    expect(problems).toEqual([]);
  });

  test("#921 GT §1 records agy.1798198457780161992.old as absent from disk while preserving dated predecessor provenance", () => {
    const windows = windowsAround(GT_S1, "agy.1798198457780161992.old", 500);
    expect(windows.length).toBeGreaterThan(0);
    expect(
      GT_S1.includes(
        "only `agy` and `agy.1798198457780161992.old` remain on disk",
      ),
      "GT §1 must not claim agy.1798198457780161992.old remains on disk",
    ).toBe(false);
    expect(
      windows.some(
        (window) =>
          /#921/.test(window) &&
          /2026-12-27/.test(window) &&
          /absent from disk/i.test(window) &&
          /only `~\/\.local\/bin\/agy`[^.]*remains on disk/i.test(window),
      ),
      "GT §1 must note #921 (2026-12-27) that agy.1798198457780161992.old is absent from disk and only ~/.local/bin/agy remains",
    ).toBe(true);
    // Preserve predecessor provenance for existing p1-docs-gt guard.
    expect(GT_S1).toContain("a62a01d4");
    expect(GT_S1).toContain("6499625b34a19c1f0b7415431ed20842");
  });

  test("#938 GT §2 documents common.go:387 vs model_config_manager.go:507 and upstream 32k output-cap mismatch", () => {
    const text = GT_S2;
    expect(text).toContain("common.go:387");
    expect(text).toContain("model_config_manager.go:507");
    expect(text).toContain("Gemini 4 Neon (High)");
    expect(text).toMatch(/32,000|32000/);
    expect(text).toContain("teamwork_spec_miner");
    expect(text).toContain("65536");
  });

  test("#938 GT §4 and §11 document Enterprise Gateway /teamwork Sentinel multi-agent topology as distinct and not ported", () => {
    const problems: string[] = [];
    if (!/^### 4\.3\b/m.test(GT_S4)) {
      problems.push("GT §4 must add ### 4.3 for Enterprise Gateway /teamwork Sentinel topology");
    }
    for (const token of [
      "PROJECT SENTINEL",
      "teamwork_interviewer",
      "teamwork_orchestrator",
      "teamwork_spec_miner",
      "47980",
      "49183",
      "mock-requests.jsonl",
      "#938",
    ]) {
      if (!GT_S4.includes(token)) {
        problems.push(`GT §4 omits ${token}`);
      }
    }
    if (!/distinct/i.test(GT_S4) || !/native `\/swarm`/.test(GT_S4)) {
      problems.push("GT §4 must state /teamwork Sentinel is distinct from native /swarm");
    }
    for (const token of ["Sentinel", "teamwork_interviewer", "teamwork_orchestrator", "teamwork_spec_miner"]) {
      if (!GT_S11.includes(token)) {
        problems.push(`GT §11 omits ${token}`);
      }
    }
    if (!/not ported|does \*\*not\*\* port|not port/i.test(GT_S11)) {
      problems.push("GT §11 must state Enterprise Gateway /teamwork Sentinel is not ported");
    }
    expect(problems).toEqual([]);
  });
});
