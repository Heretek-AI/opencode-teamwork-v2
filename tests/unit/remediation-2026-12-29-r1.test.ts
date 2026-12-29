import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..", "..");
const read = (rel: string): string => readFileSync(join(ROOT, rel), "utf8");

function extractQuotedList(text: string, startMarker: string, endMarker: string, label: string): string[] {
  const start = text.indexOf(startMarker);
  if (start < 0) throw new Error(`${label}: missing start marker ${startMarker}`);
  const end = text.indexOf(endMarker, start + startMarker.length);
  if (end < 0) throw new Error(`${label}: missing end marker ${endMarker}`);
  const block = text.slice(start + startMarker.length, end);
  const values = Array.from(block.matchAll(/"([a-z_]+)"/g), (match) => match[1] ?? "");
  return values.map((value) => value.replace(/^teamwork_/, "")).sort();
}

describe("2026-12-29-r1 remediation contract pins", () => {
  test("#1403 four hardcoded 26-tool inventories stay identical sets", () => {
    const pluginExpect = extractQuotedList(read("tests/unit/plugin.test.ts"), "const EXPECTED_TOOLS = [", "] as const;", "plugin.test");
    const e2eExpect = extractQuotedList(
      read("tests/e2e/e2e.test.ts"),
      "expect(new Set(registeredNames)).toEqual(\n        new Set([",
      "]),\n      );",
      "e2e.test",
    );
    const packagingExpect = extractQuotedList(
      read("tests/unit/packaging.test.ts"),
      "expect(new Set(bundledNames)).toEqual(\n      new Set([",
      "]),\n    );",
      "packaging.test",
    );
    const sandboxExpect = extractQuotedList(
      read("tests/unit/opencode-sandbox.test.ts"),
      "const EXPECTED_TOOLS = [",
      "];",
      "opencode-sandbox.test",
    );
    expect(pluginExpect).toHaveLength(26);
    expect(e2eExpect).toEqual(pluginExpect);
    expect(packagingExpect).toEqual(pluginExpect);
    expect(sandboxExpect).toEqual(pluginExpect);
  });

  test("#1400 scaffold runs in bun run check and runtime titles reflect 22 agents", () => {
    const pkg = JSON.parse(read("package.json")) as { scripts?: Record<string, string> };
    expect(pkg.scripts?.["test:e2e:scaffold"]).toBe("bun test tests/e2e/e2e.test.ts");
    expect(pkg.scripts?.["check"] ?? "").toContain("bun run test:e2e:scaffold");
    const runtime = read("tests/e2e/runtime.test.ts");
    expect(runtime).toContain("twenty-two shipped agents");
    expect(runtime).not.toContain("five shipped agents");
  });

  test("#1394 control queue auth and same-UID boundary are documented", () => {
    const security = read("SECURITY.md");
    expect(security).toContain("HMAC-SHA256");
    expect(security).toContain("#1394");
    expect(security).toContain("same-UID process");
  });

  test("#1396/#1397/#1405/#1408/#1409/#1410/#1422/#1424/#1427 GT divergence ledger pins", () => {
    const gt = read("docs/GROUND_TRUTH.md");
    expect(gt).toContain("PORT_DECISION");
    expect(gt).toContain("Python script engine");
    expect(gt).toContain("finish` tool");
    expect(gt).toContain("repo aliases");
    expect(gt).toContain("teamwork_dependency` is a blocking preflight specialist");
    expect(gt).toContain("narrator is an ordinary worker with role `narrator`");
    expect(gt).toContain("ALL_BY_ROLE = new Set(['coordinator', 'narrator', 'monitor'])");
    expect(gt).toContain("/swarm join <id>` conversation-join is not implemented");
    expect(gt).toContain("0x9bb6a04");
    expect(gt).toContain("appDataDir scratch");
    expect(gt).toContain("~/.gemini/antigravity-cli/scratch/teamwork/<run_id>/.agents/teamwork/");
    expect(gt).toContain("effda63696d55f797d5035dcbb36337b02d74ac627c1d01ea2919feef2007056");
    expect(gt).toContain("1.6.5");
    expect(gt).toContain("AGY_CLI_DISABLE_AUTO_UPDATE=true");
    expect(gt).toContain("cache_read_tokens");
  });

  test("#1408/#1409/#1410/#1422/#1424 agent prompts explicitly label deviations", () => {
    const narrator = read("agents/narrator.md");
    expect(narrator).toContain("OpenCode-host expansion");
    expect(narrator).not.toContain("GROUND_TRUTH §4.1");
    const verifier = read("agents/verifier.md");
    expect(verifier).toContain("OpenCode-host expansion");
    expect(verifier).not.toContain("GROUND_TRUTH §4.1");
    const teamwork = read("agents/teamwork.md");
    expect(teamwork).toContain("repo alias");
    expect(teamwork).toContain("32-spawn");
    expect(teamwork).toContain("0x9bb6a04");
    expect(teamwork).toContain("document_victory_auditor");
    const interviewer = read("agents/teamwork-interviewer.md");
    expect(interviewer).toContain("appDataDir scratch");
    expect(interviewer).toContain("OpenCode-native deviation");
    const coordinator = read("agents/coordinator.md");
    expect(coordinator).toContain("PORT_DECISION");
    expect(coordinator).toContain("ToolError");
    expect(coordinator).toContain("local-files-only");
    const orchestrator = read("agents/teamwork-orchestrator.md");
    expect(orchestrator).toContain("BINARY VETO");
    expect(orchestrator).toContain("deviation");
  });

  test("#1410/#1408/#1409/#1405 source labels remove agy-parity claims", () => {
    const source = read("src/plugin/index.ts");
    expect(source).toContain("Host limitations (PORT_DECISION #1410)");
    expect(source).toContain("local-files-only");
    expect(source).toContain("OpenCode-host expansion");
    expect(source).toContain("ToolError");
    expect(source).not.toContain("ToolDeniedError");
    expect(source).not.toContain("#346 finish gate (agy parity)");
    expect(source).not.toContain("narrator is files-only (GT §4.1)");
    const core = read("src/core/index.ts");
    expect(core).toContain("OpenCode-native per-milestone deviation");
    expect(core).toContain("#1424 deliberate OpenCode-native deviation");
  });

  test("#1402 trace harness carry INCOMPLETE marker and >=120s timeout prescription", () => {
    const trace = read(".audit-traces/bin/trace-agy.sh");
    expect(trace).toContain("INCOMPLETE.txt");
    expect(trace).toContain("TERM");
    expect(trace).toContain("INT");
    expect(trace).toContain("--timeout >= 120");
    expect(trace).toContain("MUST NOT run concurrently with");
  });
});
