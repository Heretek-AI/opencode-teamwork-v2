import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Deterministic repo-only doc/agent guards for remediation cycle
 * 2026-12-27-r3 cluster p3-docs-agents:
 * #1134, #1180, #1181, #1182, #1189, #1209, #1210, #1212, #1213,
 * #1235, #1236, #1237, #1238, #1239, #1241.
 *
 * Reads only committed repository files (GT, TIER3 design, shipped agent
 * prompts/README, sandbox README); never executes agy or touches host state.
 */

const REPO_ROOT = join(import.meta.dir, "..", "..");
const PIN_PREFIX = "043f28fe";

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

function normalize(text: string): string {
  return text.replace(/\s+/g, " ");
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

const GT = readRepo("docs/GROUND_TRUTH.md");
const TIER3 = readRepo("docs/TIER3_DESIGN.md");
const SANDBOX_README = readRepo("contrib/agy-sandbox/README.md");
const AGENTS_README = readRepo("agents/README.md");
const COORDINATOR = readRepo("agents/coordinator.md");
const MONITOR = readRepo("agents/monitor.md");
const VERIFIER = readRepo("agents/verifier.md");
const NARRATOR = readRepo("agents/narrator.md");

const GT_S1 = sectionBetween(GT, /^## 1\./, /^## 2\./);
const GT_S2 = sectionBetween(GT, /^## 2\./, /^## 3\./);
const GT_S3 = sectionBetween(GT, /^## 3\./, /^## 4\./);
const GT_S41 = sectionBetween(GT, /^### 4\.1/, /^### 4\.2/);
const GT_S42 = sectionBetween(GT, /^### 4\.2/, /^## 5\./);
const GT_S6 = sectionBetween(GT, /^## 6\./, /^## 7\./);
const GT_S7 = sectionBetween(GT, /^## 7\./, /^## 8\./);
const GT_S8 = sectionBetween(GT, /^## 8\./, /^## 9\./);
const GT_S11 = sectionBetween(GT, /^## 11\./, /^## /);
const TIER3_S2 = sectionBetween(TIER3, /^## 2\./, /^## 3\./);

describe("2026-12-27-r3 P3 docs/agents (#1134 agy vs shipped monitor attribution)", () => {
  test("#1134 GT §4.1 attributes only waiting|stopped + working-not-stall to agy and labels #344 hung/error/monitor exclusions shipped-repo", () => {
    const monitorLine =
      GT_S41.split("\n").find((line) => line.includes("Standing roles:")) ??
      "";
    expect(monitorLine).not.toBe("");
    expect(monitorLine).toMatch(/swarm_monitor/i);
    expect(monitorLine).toContain("`waiting` or `stopped`");
    expect(monitorLine).toContain("If anyone is `working`, it is not a stall");
    expect(monitorLine).toMatch(/shipped[- ]repo/i);
    expect(monitorLine).toMatch(/not agy monitor behavior/i);
    expect(monitorLine).toContain("DETECT_STALL_WORKING_STALE_MS");
    expect(monitorLine).toContain("hung");
    expect(monitorLine).not.toContain(
      "stall = every live member except monitor-role members",
    );
    expect(monitorLine).not.toContain(
      "cf. `swarm_monitor` SKILL in TIER3_DESIGN §2",
    );
    expect(monitorLine).not.toContain("waiting|stopped|error` with the job unfinished");
  });

  test("#1134 TIER3_DESIGN §2 quote is accurate and Q7 separates agy base rule from shipped #344/#868/#884/#1237 extensions", () => {
    expect(TIER3_S2).toContain(
      "The swarm is stalled when every live member except you, the coordinator included, is `waiting` or `stopped`, and the job is not finished. If anyone is `working`, it is not a stall.",
    );
    const stallWindows = windowsAround(TIER3, "Stall definition", 1400);
    expect(stallWindows.length).toBeGreaterThan(0);
    expect(
      stallWindows.some(
        (window) =>
          /shipped[- ]repo/i.test(window) &&
          /#344/.test(window) &&
          /#1134/.test(window) &&
          /hung/.test(window) &&
          /not agy monitor behavior/i.test(window),
      ),
      "TIER3 Q7 stall definition must label #344 hung/error rules as shipped-repo extensions, not agy monitor behavior",
    ).toBe(true);
  });
});

describe("2026-12-27-r3 P3 docs/agents (#1180/#1181/#1182 GT §§6-7)", () => {
  test("#1180 GT §6 identifies ~/.gemini/settings.json as legacy Gemini CLI surface and all five hook entries incl SessionStart non-firing under agy", () => {
    const hooksLine =
      GT_S6.split("\n").find((line) => line.includes("Hooks (split surfaces")) ??
      "";
    expect(hooksLine).not.toBe("");
    expect(hooksLine).toContain(PIN_PREFIX);
    expect(hooksLine).toMatch(/legacy\*\* Gemini CLI surface|legacy Gemini CLI surface|Gemini CLI\*\* surface/i);
    expect(hooksLine).not.toContain("plus a valid `SessionStart`");
    expect(hooksLine).toMatch(/all five/i);
    expect(hooksLine).toMatch(/non-firing/i);
    expect(hooksLine).toContain("SessionStart");
    for (const offset of [
      "0x968676d",
      "0x968678a",
      "0x987976b",
      "0x987977b",
      "0x94847d4",
      "0x94b556e",
      "0x94bac90",
    ]) {
      expect(hooksLine, `GT §6 hooks line must cite ${offset}`).toContain(offset);
    }
    expect(hooksLine).toMatch(/antigravity-cli\/settings\.json/);
    expect(hooksLine).toMatch(/hooks\.json/);

    const mcpLine =
      GT_S6.split("\n").find((line) =>
        line.includes("MCP configuration is **multi-surface**"),
      ) ?? "";
    expect(mcpLine).not.toBe("");
    expect(mcpLine).toContain(PIN_PREFIX);
    expect(mcpLine).toContain("0x987976b");
    expect(mcpLine).toMatch(/legacy Gemini CLI surface/i);
  });

  test("#1181 GT §6 MCP multi-surface inventory includes extension gemini-extension.json mcpServers surface", () => {
    const mcpLine =
      GT_S6.split("\n").find((line) =>
        line.includes("MCP configuration is **multi-surface**"),
      ) ?? "";
    expect(mcpLine).not.toBe("");
    expect(mcpLine).toContain(
      "~/.gemini/extensions/context-mode/gemini-extension.json",
    );
    expect(mcpLine).toContain("`mcpServers`");
    expect(mcpLine).toMatch(/1 server/i);
    expect(mcpLine).toMatch(/`args`\/`command`|`args`.*`command`/);
    expect(mcpLine).toMatch(/§7/);
    expect(mcpLine).toMatch(/unverified/i);
  });

  test("#1182 GT §7 describes android-cli-plugin actual layout (2 skill dirs + root SKILL.md; references non-skill) while keeping 3-skill/17 total", () => {
    const line =
      GT_S7.split("\n").find((candidate) =>
        candidate.includes("Additional skill roots present on this host"),
      ) ?? "";
    expect(line).not.toBe("");
    expect(line).toContain("compose-preview");
    expect(line).toContain("device-hub");
    expect(line).toContain("skills/SKILL.md");
    expect(line).toContain("references/");
    expect(line).toMatch(/non-skill/i);
    expect(line).toMatch(/android-cli-plugin`?[^.\n]{0,30}\b3\b[^.\n]{0,20}skills?/i);
    expect(line).not.toContain("android-cli-plugin`: 3 skill dirs");
    expect(line).toMatch(/\b17\b[^.\n]{0,80}config-plugin-internal/i);
  });
});

describe("2026-12-27-r3 P3 docs/agents (#1189/#1210/#1212/#1213/#1238/#1239/#1241 GT)", () => {
  test("#1189 GT §11 shipped CLI list includes land verb and landing/land-guard semantics", () => {
    const cliIndex = GT_S11.indexOf("CLI: ");
    expect(cliIndex).toBeGreaterThanOrEqual(0);
    const cliList = GT_S11.slice(cliIndex);
    expect(cliList).toContain("`land`");
    expect(cliList).toMatch(/clean or dirty trees/i);
    expect(cliList).toMatch(
      /dirty (?:share\/branch )?edits (?:still )?veto(?:es)? a non-force CLI kill/i,
    );
    expect(cliList).toMatch(/plugins?[^)]*dirty[- ]veto[^)]*share\/branch only|plugin[^)]*dirty[^)]*share\/branch only/i);
    expect(cliList).toContain("`tiers`");
  });

  test("#1209 GT §8 quotes 1.6.2 AGY_CLI_DISABLE_AUTO_UPDATE changelog exactly (1 and on newly honored, not true)", () => {
    const line =
      GT_S8.split("\n").find(
        (candidate) =>
          candidate.includes("AGY_CLI_DISABLE_AUTO_UPDATE") &&
          candidate.includes("0x9e6d7c8"),
      ) ?? "";
    expect(line).not.toBe("");
    expect(line).toContain(
      "Fixed `AGY_CLI_DISABLE_AUTO_UPDATE` being ignored unless set to exactly `true`; `1` and `on` now also disable automatic updates.",
    );
    expect(line).not.toContain("`true`, `1`, and `on` now also disable");
  });

  test("#1210 GT §2 enumerates 9 visible root flags and --disable-slash-commands suppressing gateway /teamwork expansion", () => {
    const text = normalize(GT_S2);
    for (const flag of [
      "--agent",
      "--continue",
      "-c",
      "--conversation",
      "--disable-slash-commands",
      "--log-file",
      "--new-project",
      "--project",
      "--prompt",
      "--resume",
      "-r",
    ]) {
      expect(text, `GT §2 omits ${flag}`).toContain(flag);
    }
    expect(text).toMatch(/`--prompt` \(alias for `--print`\)/);
    expect(text).toMatch(/`--continue`\/`-c`/);
    expect(text).toMatch(/`--resume`\/`-r`/);
    expect(text).toMatch(
      /--disable-slash-commands[^.]{0,240}slash-command\/skill expansion in print mode/i,
    );
    expect(text).toMatch(
      /no `expanded_commands`|no expanded_commands|without `expanded_commands`/i,
    );
    expect(text).toContain("<TEAMWORK>");
    expect(text).toContain("<USER_REQUEST>");
    expect(text).toMatch(/literal `\/teamwork/);
    expect(text).toContain("20261227T222457Z-12-lUEotD");
    expect(text).toContain("20261227T222429Z-11-8uG0gG");
  });

  test("#1212 GT §1 drift check lists §4.2 and §11 as sections with pinned binary offsets", () => {
    const driftLine =
      GT_S1.split("\n").find((line) => line.includes("Operator drift check")) ??
      "";
    expect(driftLine).not.toBe("");
    expect(driftLine).toContain("re-audit the binary offsets/counts in");
    expect(driftLine).toContain("§§2/3/4.1/4.2/5/6/7/8/10/11");
    expect(driftLine).toContain("§11");
    expect(driftLine).toContain("update §1/§2–§8/§11 + NOTES");
    expect(GT_S42).toContain("0x9a68dd8");
    expect(GT_S11).toContain("0x9a68dd8");
  });

  test("#1213 GT §4.1 records Enterprise Gateway /swarm reduced 6-action tool surface and missing board tools/join", () => {
    const gatewayWindows = windowsAround(GT_S41, "Gateway", 900);
    expect(gatewayWindows.length).toBeGreaterThan(0);
    const gatewayText = gatewayWindows.join("\n");
    expect(gatewayText).toContain("#1213");
    expect(gatewayText).toMatch(/6-action|6-value|six-action/i);
    expect(gatewayText).toContain("status|models|add|model|kill|title");
    expect(gatewayText).toMatch(/no `join`/);
    expect(gatewayText).toContain("read_board");
    expect(gatewayText).toContain("post_message");
    expect(gatewayText).toContain("swarm_wait");
    expect(gatewayText).toMatch(/unknown tool/i);
    expect(gatewayText).toContain("20261227T222525Z-12-xBrEK1");
    expect(gatewayText).toContain("20261227T222541Z-13-ojTa3x");
    // Existing native/static join provenance stays preserved.
    expect(GT_S41).toContain("0x95d1eac");
    expect(GT_S41).toContain("brief_seq");
    expect(GT_S41).toMatch(/needs-code \/ not shipped/i);
  });

  test("#1238 GT §3 documents agy 1.6.4 workspace Markdown custom-agent loader/schema and scopes the disabled-plugin sentence", () => {
    const lines = GT_S3.split("\n");
    expect(GT_S3).not.toContain(
      "Named agents observable only from a **disabled** config plugin",
    );
    const loader = lines.find((line) => line.includes("#1238")) ?? "";
    expect(loader).not.toBe("");
    expect(loader).toContain(PIN_PREFIX);
    for (const token of [
      ".agents/agents/<name>/agent.md",
      "agents/*.md",
      "AgentFrontmatter",
      "mainAgent",
      "subagent",
      "hidden",
      "inheritMcp",
      "commandExecutionPolicy",
      "tools",
      "Markdown agent at %s is missing name or description in frontmatter",
      "unknown component: tool \"teamwork_board_read\" not found in registry",
      "send_message,read_file,search_web,schedule,generate_image,manage_task",
      "0x9ec4700",
      "0x944260c",
      "0x92f260a",
      "0x925c3cb",
      "0x94ef192",
      "0x114bfe17",
      "0x11500268",
      "0x1147e434",
      "0x1168cba9",
    ]) {
      expect(loader, `GT §3 #1238 loader bullet omits ${token}`).toContain(token);
    }
    // Wave-2 correction: both nested and flat workspace Markdown layouts load;
    // flat .agents/agents/<name>.md must NOT be documented as ignored.
    expect(loader).toContain(".agents/agents/<name>.md");
    expect(loader).toMatch(
      /both[^.]*nested `?\.agents\/agents\/<name>\/agent\.md`?[^.]*flat `?\.agents\/agents\/<name>\.md`?|nested `?\.agents\/agents\/<name>\/agent\.md`?[^.]*and flat `?\.agents\/agents\/<name>\.md`?/i,
    );
    expect(loader).toMatch(/flat[^\n]{0,160}\bloads?\b/i);
    expect(loader).toContain("BODY_MARKER_FLAT_991");
    expect(loader).toContain("flatprobe");
    expect(loader).toContain("20261227T224937Z-12-qyHB3C");
    expect(loader).toContain("20261227T225048Z-12-PJcNVd");
    expect(loader).toContain("20261227T224839Z-12-C5aM47");
    expect(loader).not.toContain("flat `.agents/agents/*.md` is ignored");
    expect(loader).not.toMatch(/\.agents\/agents\/\*\.md[^.\n]{0,60}ignored/i);
    expect(loader).not.toMatch(/flat[^.\n]{0,80}\bignored\b/i);
    expect(loader).toContain('yaml:"permissions');
    expect(loader).toMatch(/occurs 0 times/i);
    expect(loader).toMatch(/mode`\/`permissions`|`mode`\/`permissions`/);
    expect(loader).toMatch(/ignored/i);
    expect(loader).toMatch(/20261227T220955Z-12-2q2te9|20261227T223153Z-12-uLeASj/);
    // Every cited offset in §3 must be on a pin-prefixed line (existing guard).
    for (const line of lines) {
      if (/0x[0-9a-f]{5,}/i.test(line)) {
        expect(line).toContain(PIN_PREFIX);
      }
    }
    const configPluginLine =
      lines.find((line) => line.includes("epistemic-swarm")) ?? "";
    expect(configPluginLine).toMatch(/config[- ]plugin/i);
    expect(configPluginLine).toMatch(/Markdown|below|#1238/);
    expect(AGENTS_README).toMatch(/\.agents\/agents\/<name>\/agent\.md/);
    expect(AGENTS_README).toContain(".agents/agents/<name>.md");
    expect(AGENTS_README).toMatch(/both[^.]*`?\.agents\/agents\/<name>\/agent\.md`?[^.]*`?\.agents\/agents\/<name>\.md`?/i);
    expect(AGENTS_README).toMatch(/frontmatter `name` selects the agent id/i);
    expect(AGENTS_README).not.toMatch(/flat[^.\n]{0,80}\bignored\b/i);
  });

  test("#1239 GT §4.1 wake rule states shipped structured kind:done [done] brief=#<N> completion, not unbound @coordinator form", () => {
    const wakeLine =
      GT_S41.split("\n").find((line) => line.includes("Wake rule (shipped port contract)")) ??
      "";
    expect(wakeLine).not.toBe("");
    expect(wakeLine).not.toContain("completion post `@coordinator [done] <summary>`");
    expect(wakeLine).toContain('kind:"done"');
    expect(wakeLine).toContain("[done] brief=#<N>");
    expect(wakeLine).toMatch(/bound to the brief/i);
    expect(wakeLine).not.toContain("@coordinator [done] <summary>");
    const divergenceLine =
      GT_S41.split("\n").find((line) => line.includes("Unbound-done divergence")) ??
      "";
    expect(divergenceLine).toContain("bare `@coordinator [done] <summary>`");
    expect(divergenceLine).toMatch(/no `brief=#<N>` binding and no `kind` field/);
  });

  test("#1241 GT §2 limits 65,535 profile to recognized-family inline custom ids and documents acme-custom 4096/no-thinking fallback", () => {
    const line =
      GT_S2.split("\n").find((candidate) =>
        candidate.includes("AGY_LLM_GATEWAY_MODELS"),
      ) ?? "";
    expect(line).not.toBe("");
    expect(line).toMatch(/recognized[- ]family/i);
    expect(line).toContain("gemini-custom-probe");
    expect(line).toContain("maxOutputTokens:65535");
    expect(line).toContain("thinkingBudget:4096");
    expect(line).toContain("20261227T075740Z-12");
    expect(line).toContain("model_lock.mode=gateway-model");
    expect(line).toContain("acme-custom");
    expect(line).toContain("20261227T223254Z-12-Qd8klE");
    expect(line).toContain("maxOutputTokens: 4096");
    expect(line).toContain("includeThoughts: false");
    expect(line).toContain("thinkingBudget: 0");
    expect(line).toContain("Resolving models from Tier 1 (Inline models.list)");
    expect(line).toContain("is not a recognized model family");
    expect(line).not.toContain(
      "applies only to an unrecognized/unlisted custom id, not the sandbox `--model` inline-list path",
    );
    expect(GT_S2).not.toContain(
      "custom model ids are capped to 4096 output tokens",
    );

    const sandbox = normalize(SANDBOX_README);
    expect(sandbox).toMatch(/recognized[- ]family/i);
    expect(sandbox).toContain("acme-custom");
    expect(sandbox).toContain("AGY_LLM_GATEWAY_MODELS");
    expect(sandbox).toContain("maxOutputTokens: 65535");
    expect(sandbox).toContain("thinkingBudget: 4096");
    expect(sandbox).toContain("includeThoughts: false");
    expect(sandbox).toContain("thinkingBudget: 0");
    expect(sandbox).toContain("is not a recognized model family");
    expect(sandbox).not.toContain(
      "instead of the custom-family 4096-token cap + no-thinking fallback",
    );
  });
});

describe("2026-12-27-r3 P3 docs/agents (#1235/#1236 prompts + budget)", () => {
  test("#1235 coordinator.md cancel:true authority includes workflow-owning session exception", () => {
    const coordinator = normalize(COORDINATOR);
    expect(coordinator).not.toContain("(coordinator-only; cancels runaways)");
    expect(coordinator).toContain("optional `cancel:true`");
    expect(coordinator).toMatch(
      /coordinator or workflow-owning session|coordinator or the workflow-owning session/i,
    );
    expect(coordinator).toMatch(/workflow-owning session/i);
  });

  test("#1236 monitor/verifier/narrator parameter blocks declare optional channel for every board tool they transcribe", () => {
    const paramsBlock = (text: string, endMarker: string): string => {
      const start = text.indexOf("Required parameters");
      const end = text.indexOf(endMarker, start);
      expect(start, "missing Required parameters block").toBeGreaterThanOrEqual(0);
      expect(end, `missing params end marker ${endMarker}`).toBeGreaterThan(start);
      return text.slice(start, end);
    };
    const monitorParams = paramsBlock(normalize(MONITOR), "Your own member identity");
    const postStart = monitorParams.indexOf("`teamwork_board_post` — required");
    const readStart = monitorParams.indexOf("`teamwork_board_read` — required", postStart);
    const waitStart = monitorParams.indexOf("`teamwork_board_wait` — required", readStart);
    expect(postStart).toBeGreaterThanOrEqual(0);
    expect(readStart).toBeGreaterThan(postStart);
    expect(waitStart).toBeGreaterThan(readStart);
    expect(monitorParams.slice(postStart, readStart)).toContain("`channel`");
    expect(monitorParams.slice(readStart, waitStart)).toContain("`channel`");
    expect(monitorParams.slice(waitStart)).toContain("`channel`");

    const verifierParams = paramsBlock(normalize(VERIFIER), "Your own member identity");
    const vPost = verifierParams.indexOf("`teamwork_board_post` — required");
    const vRead = verifierParams.indexOf("`teamwork_board_read` — required", vPost);
    const vWait = verifierParams.indexOf("`teamwork_board_wait` — required", vRead);
    expect(vPost).toBeGreaterThanOrEqual(0);
    expect(vRead).toBeGreaterThan(vPost);
    expect(vWait).toBeGreaterThan(vRead);
    expect(verifierParams.slice(vPost, vRead)).toContain("`channel`");
    expect(verifierParams.slice(vRead, vWait)).toContain("`channel`");
    expect(verifierParams.slice(vWait)).toContain("`channel`");

    const narratorParams = paramsBlock(normalize(NARRATOR), "`teamwork_view_write` — required");
    const nRead = narratorParams.indexOf("`teamwork_board_read` — required");
    expect(nRead).toBeGreaterThanOrEqual(0);
    expect(narratorParams.slice(nRead)).toContain("`channel`");
  });

  test("#1235/#1236 prompt word budgets stay <= 6200 total and coordinator <= 6200", () => {
    let total = 0;
    let coordinatorWords = 0;
    for (const file of [
      "coordinator.md",
      "worker.md",
      "verifier.md",
      "monitor.md",
      "narrator.md",
    ]) {
      const words = readRepo(join("agents", file))
        .split(/\s+/)
        .filter(Boolean).length;
      total += words;
      if (file === "coordinator.md") coordinatorWords = words;
    }
    expect(coordinatorWords).toBeLessThanOrEqual(6200);
    expect(total).toBeLessThanOrEqual(6200);
  });
});

describe("2026-12-27-r3 P3 docs/agents (#1237 monitor name exclusion)", () => {
  test("#1237 GT §4.1/§11 and TIER3_DESIGN describe monitor/monitor-N name exclusion (any role; coordinator included)", () => {
    const plain = (text: string): string => text.replace(/`/g, "");
    const gtMonitorLine =
      GT_S41.split("\n").find((line) => line.includes("Standing roles:")) ??
      "";
    expect(plain(gtMonitorLine)).toContain("monitor/monitor-N names");
    expect(gtMonitorLine).toMatch(/any role/i);
    expect(gtMonitorLine).toMatch(/coordinator included/i);

    const gtCoreLine =
      GT_S11.split("\n").find((line) => line.includes("detectStall")) ?? "";
    expect(plain(gtCoreLine)).toContain("monitor/monitor-N names");
    expect(gtCoreLine).toMatch(/any role/i);
    expect(gtCoreLine).toMatch(/coordinator/i);

    const tierStall = plain(
      normalize(windowsAround(TIER3, "Stall definition", 1400).join(" ")),
    );
    expect(tierStall).toContain("monitor/monitor-N");
    expect(tierStall).toMatch(/any role/i);
    const tierDetect = plain(
      normalize(windowsAround(TIER3, "detectStall` rules", 600).join(" ")),
    );
    expect(tierDetect).toContain("monitor/monitor-N");
    expect(tierDetect).toMatch(/any role/i);
  });
});
