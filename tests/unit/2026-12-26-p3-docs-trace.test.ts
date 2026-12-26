import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";

/**
 * Regression guards for Wave P3 docs/trace cycle 2026-12-26:
 * #826 (GT §9 v2.6.7 runtime drift), #835 (GT §4.1 MemberRecord/MembersFile
 * citation + trace shred comment), #838 (trace-agy model/effort pre-flight
 * lock), #849 (GT §8 view.goal divergence), #863 (stale CLI citation),
 * #876 (GT §4.1 remote-board literals + core 1.6.4 comment), #885
 * (with_budget validation parity gap), #886 (GT §3 protobuf distinction +
 * GT §8 _add_tokens anchor).
 *
 * All checks are deterministic and repo-only: no real `agy` execution, no
 * host home state, and no trace bundles are committed.
 */

const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const HARNESS = join(REPO_ROOT, ".audit-traces", "bin", "trace-agy.sh");
const TEAM_ID = "p3-trace-1226";
const LOCKED_MODEL = "gemini-helium-medium";

function readRepo(rel: string): string {
  return readFileSync(join(REPO_ROOT, rel), "utf8");
}

const GT = readRepo("docs/GROUND_TRUTH.md");
const NOTES = readRepo("docs/NOTES.md");
const TRACE = readRepo(".audit-traces/bin/trace-agy.sh");
const CORE_SOURCE = readRepo("src/core/index.ts");
const CLI_SOURCE = readRepo("src/cli/index.ts");
const PLUGIN_SOURCE = readRepo("src/plugin/index.ts");
const NARRATOR = readRepo("agents/narrator.md");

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
const GT_S41 = sectionBetween(GT, /^### 4\.1/, /^### 4\.2/);
const GT_S42 = sectionBetween(GT, /^### 4\.2/, /^## 5\./);
const GT_S8 = sectionBetween(GT, /^## 8\./, /^## 9\./);
const GT_S9 = sectionBetween(GT, /^## 9\./, /^## 10\./);
const GT_S11 = sectionBetween(GT, /^## 11\./, /^## /);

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

function lineNumberContaining(source: string, needle: string): number {
  const index = source.split("\n").findIndex((line) => line.includes(needle));
  return index + 1;
}

// --- #838 fake-agy fixtures -----------------------------------------------

interface ModelLock {
  decision: string;
  locked_model: string;
  mode: string;
  reason: string;
}

interface CommandJson {
  exit_code: number | string;
  agy_argv: string[];
  model_lock: ModelLock;
}

interface Fixture {
  root: string;
  auditedRoot: string;
  workspace: string;
  home: string;
  binDir: string;
  harness: string;
  markerPath: string;
}

interface RunOutcome {
  status: number | null;
  stdout: string;
  stderr: string;
  spawned: boolean;
  bundle: string;
  command: CommandJson;
  stdoutLog: string;
  stderrLog: string;
}

function createFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "p3-docs-trace-1226-"));
  const auditedRoot = join(root, "audited");
  const workspace = join(root, "workspace");
  const home = join(root, "home");
  const binDir = join(root, "bin");
  const scriptDir = join(auditedRoot, ".audit-traces", "bin");
  mkdirSync(scriptDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  try {
    const init = spawnSync("git", ["init", "-q"], {
      cwd: auditedRoot,
      encoding: "utf8",
    });
    if (init.status !== 0) {
      throw new Error(`git init -q failed: ${init.error?.message ?? init.stderr}`);
    }
    const harness = join(scriptDir, "trace-agy.sh");
    copyFileSync(HARNESS, harness);
    chmodSync(harness, 0o755);
    const stubPath = join(binDir, "agy");
    writeFileSync(
      stubPath,
      [
        "#!/usr/bin/env bash",
        'if [ "${1:-}" = "--version" ]; then',
        "  printf '1.9.9-fake\\n'",
        "  exit 0",
        "fi",
        'if [ -n "${STUB_INVOKED_MARKER:-}" ]; then',
        '  printf \'invoked\\n\' > "$STUB_INVOKED_MARKER"',
        "fi",
        'printf \'FAKEAGY_ARGS: %s\\n\' "$*"',
        "exit 0",
        "",
      ].join("\n"),
    );
    chmodSync(stubPath, 0o755);
    return {
      root,
      auditedRoot,
      workspace,
      home,
      binDir,
      harness,
      markerPath: join(root, "agy-invoked.marker"),
    };
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

function withFixture(body: (fixture: Fixture) => void): void {
  const fixture = createFixture();
  try {
    body(fixture);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
}

function bundlesUnder(repoRoot: string, teamId: string): string[] {
  const teamDir = join(repoRoot, ".audit-traces", teamId);
  if (!existsSync(teamDir)) return [];
  return readdirSync(teamDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(teamDir, entry.name))
    .sort();
}

function runHarness(
  fixture: Fixture,
  agyArgs: string[],
  harnessOptions: string[] = [],
): RunOutcome {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${fixture.binDir}${delimiter}${process.env.PATH ?? ""}`,
    HOME: fixture.home,
    QUIESCE_SECS: "0",
    STUB_INVOKED_MARKER: fixture.markerPath,
  };
  delete env.AGY_MODEL;
  delete env.ANTIGRAVITY_MODEL;
  delete env.GEMINI_MODEL;
  rmSync(fixture.markerPath, { force: true });
  const before = new Set(bundlesUnder(fixture.auditedRoot, TEAM_ID));
  const res = spawnSync(
    "bash",
    [
      fixture.harness,
      TEAM_ID,
      "--workspace",
      fixture.workspace,
      "--timeout",
      "20",
      ...harnessOptions,
      "--",
      ...agyArgs,
    ],
    {
      cwd: fixture.root,
      env,
      encoding: "utf8",
      timeout: 30_000,
    },
  );
  const newBundles = bundlesUnder(fixture.auditedRoot, TEAM_ID).filter(
    (bundle) => !before.has(bundle),
  );
  const bundle = newBundles.at(-1) ?? "";
  if (bundle === "") {
    throw new Error(
      `trace-agy.sh produced no bundle (status=${String(res.status)}, stderr=${res.stderr.trim()})`,
    );
  }
  const commandPath = join(bundle, "command.json");
  if (!existsSync(commandPath)) {
    throw new Error(
      `trace-agy.sh bundle missing command.json (status=${String(res.status)})`,
    );
  }
  const command = JSON.parse(readFileSync(commandPath, "utf8")) as CommandJson;
  return {
    status: res.status,
    stdout: res.stdout,
    stderr: res.stderr,
    spawned: existsSync(fixture.markerPath),
    bundle,
    command,
    stdoutLog: existsSync(join(bundle, "stdout.log"))
      ? readFileSync(join(bundle, "stdout.log"), "utf8")
      : "",
    stderrLog: existsSync(join(bundle, "stderr.log"))
      ? readFileSync(join(bundle, "stderr.log"), "utf8")
      : "",
  };
}

describe("2026-12-26 P3 trace-agy #838 model/effort lock pre-flight", () => {
  test("discordant --effort with tier-suffixed --model rejects before spawn", () => {
    const rejectedCases: Array<{
      label: string;
      args: string[];
      harnessOptions?: string[];
      expectedEffort: string;
    }> = [
      {
        label: "medium model + low effort (issue repro)",
        args: ["--model", LOCKED_MODEL, "--effort", "low", "--print=hi"],
        expectedEffort: "low",
      },
      {
        label: "attached medium model + max effort",
        args: ["--model=" + LOCKED_MODEL, "--effort=max", "--print=hi"],
        expectedEffort: "max",
      },
      {
        label: "effort before model (order-independent)",
        args: ["--effort", "high", "--model", LOCKED_MODEL, "--print=hi"],
        expectedEffort: "high",
      },
      {
        label: "allowed helium tier with discordant effort",
        args: ["--model", "gemini-helium-high", "--effort", "low", "--print=hi"],
        harnessOptions: ["--allow-helium-tier"],
        expectedEffort: "low",
      },
    ];
    withFixture((fixture) => {
      for (const testCase of rejectedCases) {
        const result = runHarness(
          fixture,
          testCase.args,
          testCase.harnessOptions ?? [],
        );
        expect(result.status, testCase.label).toBe(2);
        expect(result.spawned, `${testCase.label} must not spawn agy`).toBe(false);
        expect(result.command.model_lock.decision, testCase.label).toBe("reject");
        expect(result.command.model_lock.mode, testCase.label).toBe("locked");
        expect(result.command.model_lock.reason, testCase.label).toContain(
          `--effort=${testCase.expectedEffort}`,
        );
        expect(result.command.model_lock.reason, testCase.label).toMatch(
          /conflicts/i,
        );
        expect(result.stderr, testCase.label).toContain(
          "TRACE-AGY REJECTED (model lock):",
        );
        expect(result.stdoutLog, testCase.label).not.toContain("FAKEAGY_ARGS");
        expect(result.stderrLog, testCase.label).toContain(
          "--effort=" + testCase.expectedEffort,
        );
      }
    });
  }, 60_000);

  test("matching --effort preserves valid locked and helium-tier-allowed modes", () => {
    withFixture((fixture) => {
      const locked = runHarness(fixture, [
        "--model",
        LOCKED_MODEL,
        "--effort",
        "medium",
        "--print=matching-effort",
      ]);
      expect(locked.status).toBe(0);
      expect(locked.spawned).toBe(true);
      expect(locked.command.model_lock.decision).toBe("accept");
      expect(locked.command.model_lock.mode).toBe("locked");
      expect(locked.command.model_lock.reason).toBe(`exact ${LOCKED_MODEL}`);
      expect(locked.stdoutLog).toContain("FAKEAGY_ARGS:");

      const heliumTier = runHarness(
        fixture,
        ["--model", "gemini-helium-high", "--effort=high", "--print=matching-tier"],
        ["--allow-helium-tier"],
      );
      expect(heliumTier.status).toBe(0);
      expect(heliumTier.spawned).toBe(true);
      expect(heliumTier.command.model_lock.decision).toBe("accept");
      expect(heliumTier.command.model_lock.mode).toBe("helium-tier-allowed");
      expect(heliumTier.command.model_lock.reason).toBe(
        "--allow-helium-tier: gemini-helium-high",
      );

      const meta = runHarness(fixture, ["--version"]);
      expect(meta.status).toBe(0);
      expect(meta.command.model_lock.decision).toBe("accept");
      expect(meta.command.model_lock.mode).toBe("meta-no-model");

      const modelOnly = runHarness(fixture, [
        "--model",
        LOCKED_MODEL,
        "--print=no-effort",
      ]);
      expect(modelOnly.status).toBe(0);
      expect(modelOnly.command.model_lock.decision).toBe("accept");
      expect(modelOnly.command.model_lock.mode).toBe("locked");
    });
  }, 60_000);
});

// --- #835 GT §4.1 MemberRecord/MembersFile citation + trace comment --------

describe("2026-12-26 P3 #835 citation and trace comment accuracy", () => {
  test("GT §4.1 registry citation spans live MemberRecord and MembersFile declarations", () => {
    const memberRecordLine = lineNumberContaining(
      CORE_SOURCE,
      "export interface MemberRecord {",
    );
    const membersFileLine = lineNumberContaining(
      CORE_SOURCE,
      "export interface MembersFile {",
    );
    expect(memberRecordLine).toBeGreaterThan(0);
    expect(membersFileLine).toBeGreaterThan(memberRecordLine);

    const line = GT_S41.split("\n").find(
      (candidate) =>
        candidate.includes("MemberRecord") &&
        candidate.includes("MembersFile") &&
        candidate.includes("src/core/index.ts:"),
    );
    expect(
      line,
      "GT §4.1 must cite MemberRecord/MembersFile with a src/core/index.ts line range",
    ).toBeDefined();
    const match = /src\/core\/index\.ts:(\d+)-(\d+)/.exec(line ?? "");
    expect(match, "GT §4.1 citation must carry an explicit start-end range").not.toBeNull();
    const start = Number(match?.[1]);
    const end = Number(match?.[2]);
    expect(start, "citation must reach MemberRecord declaration").toBeLessThanOrEqual(
      memberRecordLine,
    );
    expect(end, "citation must include MembersFile declaration").toBeGreaterThanOrEqual(
      membersFileLine,
    );
    expect(GT_S41).not.toContain("src/core/index.ts:5632-5675");
  });

  test("trace-agy header describes rm -rf cleanup, not shredding", () => {
    const header = TRACE.split("\n").slice(0, 60).join("\n");
    expect(header.toLowerCase()).not.toContain("shred");
    expect(header).toContain("rm -rf");
    expect(header).toMatch(/raw captures|mktemp/);
  });
});

// --- #863 stale CLI citation ------------------------------------------------

describe("2026-12-26 P3 #863 CLI legacy citation accuracy", () => {
  test("GT §4.1 and NOTES cite current isDonePost..incompleteMembers symbols", () => {
    const isDonePostLine = lineNumberContaining(
      CLI_SOURCE,
      "function isDonePost(text: string): boolean {",
    );
    const incompleteMembersLine = lineNumberContaining(
      CLI_SOURCE,
      "export function incompleteMembers(messages: readonly BoardMessage[]): string[] {",
    );
    expect(isDonePostLine).toBeGreaterThan(0);
    expect(incompleteMembersLine).toBeGreaterThan(isDonePostLine);

    const cliLines = CLI_SOURCE.split("\n");
    let incompleteEnd = incompleteMembersLine;
    let depth = 0;
    let started = false;
    for (let i = incompleteMembersLine - 1; i < cliLines.length; i += 1) {
      const text = cliLines[i] ?? "";
      for (const ch of text) {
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
    expect(incompleteEnd).toBeGreaterThan(incompleteMembersLine);

    for (const [label, doc] of [
      ["GT §4.1", GT_S41],
      ["docs/NOTES.md", NOTES],
    ] as const) {
      const line = doc.split("\n").find(
        (candidate) =>
          candidate.includes("src/cli/index.ts:") &&
          /legacy|unbound|\[done\]|sequence/i.test(candidate),
      );
      expect(line, `${label} must keep the CLI legacy citation`).toBeDefined();
      const matches = Array.from(
        (line ?? "").matchAll(/src\/cli\/index\.ts:(\d+)-(\d+)/g),
      );
      expect(matches.length, `${label} must cite an explicit CLI range`).toBeGreaterThan(0);
      const spans = matches.map((match) => ({
        start: Number(match[1]),
        end: Number(match[2]),
      }));
      const covers = spans.some(
        (span) =>
          span.start <= isDonePostLine && span.end >= incompleteEnd,
      );
      expect(
        covers,
        `${label} CLI citation must span isDonePost (${isDonePostLine})..incompleteMembers end (${incompleteEnd})`,
      ).toBe(true);
      expect(line ?? "", `${label} must not keep stale 1806-1845`).not.toContain(
        "src/cli/index.ts:1806-1845",
      );
    }
  });
});

// --- #826 GT §9 v2.6.7 runtime contract ------------------------------------

describe("2026-12-26 P3 #826 GT §9 OpenCode v2.6.7 runtime contract", () => {
  test("records v2.6.7 session.hook, location.workspaceID, Promise<{dispose}> and print-logs WARN while preserving v2.6.6 provenance", () => {
    const problems: string[] = [];
    if (!/v2\.6\.6/.test(GT_S9)) {
      problems.push("GT §9 must preserve the dated v2.6.6 spike provenance");
    }
    if (!/v2\.6\.7/.test(GT_S9)) {
      problems.push("GT §9 must record v2.6.7 runtime evidence");
    }
    if (!/\bhook\b/.test(GT_S9) || !/session[^\n]{0,120}\bhook\b/.test(GT_S9)) {
      problems.push("GT §9 omits ctx.session.hook (19 session keys)");
    }
    if (!GT_S9.includes("workspaceID")) {
      problems.push("GT §9 omits ctx.location.workspaceID");
    }
    if (!/Promise/.test(GT_S9) || !/\{dispose/.test(GT_S9)) {
      problems.push(
        "GT §9 omits the Promise<{dispose}> registrar return shape",
      );
    }
    if (!/resolves? before|pre-fire|fires=[0-9]|before its callback fires|fire count/i.test(GT_S9)) {
      problems.push(
        "GT §9 omits transform resolution-before-fire behavior",
      );
    }
    const callableWindows = windowsAround(GT_S9, "Callable function default", 500);
    if (
      callableWindows.length === 0 ||
      !callableWindows.some(
        (window) =>
          window.includes("--print-logs") &&
          /alone|without[^\n]{0,40}--log-level debug|no[^\n]{0,30}--log-level debug/i.test(
            window,
          ),
      )
    ) {
      problems.push(
        "GT §9 must state v2.6.7 callable-default WARN emits under --print-logs alone (no --log-level debug required)",
      );
    }
    if (
      !callableWindows.some(
        (window) =>
          /without `?--print-logs`?|silent otherwise|omitted/i.test(window),
      )
    ) {
      problems.push(
        "GT §9 must retain that callable-default validation stays silent without --print-logs",
      );
    }
    expect(
      problems,
      "GT §9 must record v2.6.7 runtime drift while preserving v2.6.6 provenance",
    ).toEqual([]);
  });

  test("GT §9 recorded key/shape claims agree with the committed plugin contract", () => {
    // The repo plugin remains a plain-object default export (GT §9); this
    // repo-side check is deterministic and does not need a live OpenCode run.
    const plugin = readRepo("src/plugin/index.ts");
    expect(plugin).toMatch(/const plugin = \{/);
    expect(plugin).toMatch(/export default plugin;/);
    expect(plugin).not.toMatch(/export default\s*(?:async\s*)?function/);
  });
});

// --- #849 GT §8 view.goal divergence ---------------------------------------

describe("2026-12-26 P3 #849 GT §8 view.goal divergence", () => {
  test("documents plain-string goal and rejection of builtin {title,line} object", () => {
    const problems: string[] = [];
    const goalWindows = windowsAround(GT_S8, "view.goal", 500);
    const skillWindows = windowsAround(GT_S8, "swarm_narrator", 500);
    if (!GT_S8.includes("goal")) problems.push("GT §8 omits view goal key");
    if (
      !goalWindows.some(
        (window) =>
          /string/i.test(window) &&
          /\{title[^\n]{0,20}line\}|title.*line/i.test(window) &&
          /reject|invalid_view|never/i.test(window),
      )
    ) {
      problems.push(
        "GT §8 lacks view.goal string-vs-{title,line} divergence wording",
      );
    }
    if (
      !skillWindows.some(
        (window) =>
          window.includes("swarm_narrator") &&
          /SKILL\.md|builtin/i.test(window) &&
          /title/i.test(window) &&
          /line/i.test(window),
      )
    ) {
      problems.push(
        "GT §8 does not attribute the {title,line} shape to builtin swarm_narrator SKILL.md",
      );
    }
    expect(problems).toEqual([]);

    // Repo enforcement still rejects an object goal and requires a string.
    expect(CORE_SOURCE).toMatch(
      /requireString\("invalid_view",\s*view\["goal"\],\s*"view\.goal"\)/,
    );
    expect(PLUGIN_SOURCE).toMatch(
      /goal:\s*\{\s*type:\s*"string",\s*description:\s*"Run goal as a plain string \(never a \{title,line\} object\)\."/,
    );
    expect(NARRATOR).toMatch(/goal[^\n]{0,80}string/i);
  });
});

// --- #876 GT §4.1 remote-board literals + core pin comment -----------------

describe("2026-12-26 P3 #876 agy 1.6.4 remote-board literals and core comment", () => {
  test("GT §4.1 records remote-board swarm.json/channels.json anchors as binary-only presence with current pin", () => {
    const problems: string[] = [];
    const remoteWindows = windowsAround(GT_S41, "remote_board", 650);
    if (remoteWindows.length === 0) {
      problems.push("GT §4.1 omits the remote_board anchor context");
    }
    const union = remoteWindows.join("\n");
    if (!union.includes("043f28fe")) {
      problems.push("GT §4.1 remote-board anchors lack current pin prefix");
    }
    if (!GT_S41.includes("channels.json")) {
      problems.push("GT §4.1 omits channels.json literal");
    }
    if (!GT_S41.includes("0x92921a9")) {
      problems.push("GT §4.1 omits channels.json offset 0x92921a9");
    }
    if (!GT_S41.includes("0x9a160b3")) {
      problems.push("GT §4.1 omits remote swarm.json offset 0x9a160b3");
    }
    if (
      !windowsAround(GT_S41, "0x9a160b3", 500).some(
        (window) =>
          window.includes("backend") &&
          window.includes("swarm_id") &&
          window.includes("db") &&
          /binary|static|presence/i.test(window),
      )
    ) {
      problems.push(
        "GT §4.1 remote swarm.json anchor lacks {backend,swarm_id,db} binary-presence wording",
      );
    }
    expect(problems).toEqual([]);
  });

  test("src/core/index.ts MEMBER_PATTERN/CHANNEL_PATTERN comment names agy 1.6.4 parity", () => {
    const line =
      CORE_SOURCE.split("\n").find((candidate) =>
        candidate.includes("MEMBER_PATTERN / CHANNEL_PATTERN"),
      ) ?? "";
    expect(line, "core parity comment missing").not.toBe("");
    expect(line).toContain("agy 1.6.4 parity bound");
    expect(line).not.toContain("agy 1.6.3");
  });
});

// --- #885 with_budget validation parity gap --------------------------------

describe("2026-12-26 P3 #885 GT with_budget validation parity gap", () => {
  test("GT §4.2 and §11 document relaxed repo limits vs agy 1.6.4 with_budget", () => {
    const problems: string[] = [];
    const s42Windows = windowsAround(GT_S42, "with_budget", 900);
    const s11Windows = windowsAround(GT_S11, "wfWithBudget", 900);
    if (s42Windows.length === 0) {
      problems.push("GT §4.2 omits with_budget");
    }
    const s42 = s42Windows.join("\n");
    if (!s42.includes("0x9a68dd8")) {
      problems.push("GT §4.2 omits agy 1.6.4 with_budget anchor 0x9a68dd8");
    }
    if (!s42.includes("2147483.647") || !s42.includes("2,147,483,647")) {
      problems.push(
        "GT §4.2 omits the 2147483.647-second (2,147,483,647 ms) max_seconds/timeout ceiling",
      );
    }
    if (!/positive integer|int[^\n]{0,30}>=?\s*1|≥\s*1/i.test(s42)) {
      problems.push(
        "GT §4.2 omits agy positive-integer requirement for max_tokens/max_agents",
      );
    }
    if (!/max_seconds[^\n]{0,120}timeout[^\n]{0,160}(?:always|even when equal|equal)/i.test(s42) && !/both[^\n]{0,80}max_seconds[^\n]{0,80}timeout/i.test(s42)) {
      problems.push(
        "GT §4.2 omits unconditional max_seconds+timeout mutual exclusion",
      );
    }
    if (s11Windows.length === 0) {
      problems.push("GT §11 omits the wfWithBudget shipped parity-gap note");
    }
    const s11 = s11Windows.join("\n");
    if (!s11.includes("2147483.647") || !s11.includes("2,147,483,647")) {
      problems.push(
        "GT §11 omits the 2147483.647-second (2,147,483,647 ms) max_seconds/timeout ceiling",
      );
    }
    if (!/max_tokens:\s*0|0\b/.test(s11)) {
      problems.push("GT §11 omits zero-limit acceptance");
    }
    if (!/fractional/i.test(s11) || !/max_agents/i.test(s11)) {
      problems.push("GT §11 omits fractional max_agents/max_tokens acceptance");
    }
    if (!/equal/i.test(s11) || !/max_seconds/.test(s11) || !/timeout/.test(s11)) {
      problems.push(
        "GT §11 omits equal max_seconds+timeout acceptance",
      );
    }
    if (!/parity gap|parity divergence|relaxed/i.test(`${s42}\n${s11}`)) {
      problems.push("GT §4.2/§11 lacks explicit relaxed/parity-gap wording");
    }
    expect(problems).toEqual([]);

    // Repo implementation remains relaxed (no fake shipped fix).
    expect(PLUGIN_SOURCE).toMatch(
      /typeof value !== "number" \|\| !Number\.isFinite\(value\) \|\| value < 0/,
    );
    expect(PLUGIN_SOURCE).toMatch(
      /if \(maxSeconds !== undefined && timeout !== undefined && maxSeconds !== timeout\)/,
    );
  });
});

// --- #886 GT §3 protobuf distinction + GT §8 _add_tokens anchor ------------

describe("2026-12-26 P3 #886 GT §3 protobuf distinction and GT §8 _add_tokens anchor", () => {
  test("GT §3 distinguishes SubagentsConfig proto2 def=1 from InvokeSubagentToolConfig proto3 oneof", () => {
    const problems: string[] = [];
    const text = GT_S3;
    if (!text.includes("SubagentsConfig")) {
      problems.push("GT §3 omits SubagentsConfig");
    }
    if (!text.includes("InvokeSubagentToolConfig")) {
      problems.push("GT §3 omits InvokeSubagentToolConfig");
    }
    if (!/proto2/.test(text) || !/def=1/.test(text)) {
      problems.push("GT §3 omits proto2 def=1 detail");
    }
    if (!/proto3/.test(text) || !/oneof/.test(text)) {
      problems.push("GT §3 omits proto3 oneof detail");
    }
    for (const offset of [
      "0x9a38ad9",
      "0x11a9ec55",
      "0x9d5ad8c",
      "0x11d0e848",
    ]) {
      if (!text.includes(offset)) {
        problems.push(`GT §3 omits protobuf anchor offset ${offset}`);
      }
    }
    const pinLines = text
      .split("\n")
      .filter((line) =>
        ["0x9a38ad9", "0x11a9ec55", "0x9d5ad8c", "0x11d0e848"].some((offset) =>
          line.includes(offset),
        ),
      );
    if (!pinLines.every((line) => line.includes("043f28fe"))) {
      problems.push("GT §3 protobuf offset lines must carry current pin prefix 043f28fe");
    }
    expect(problems).toEqual([]);
  });

  test("GT §8 records _add_tokens @0x9a65421 cache-read total fallback", () => {
    const problems: string[] = [];
    const windows = windowsAround(GT_S8, "_add_tokens", 700);
    if (windows.length === 0) {
      problems.push("GT §8 omits _add_tokens anchor");
    }
    const combined = windows.join("\n");
    if (!combined.includes("0x9a65421")) {
      problems.push("GT §8 omits _add_tokens offset 0x9a65421");
    }
    if (!/cache_read_tokens|cache_tok/.test(combined)) {
      problems.push("GT §8 _add_tokens note omits cache_read_tokens");
    }
    if (!/fallback|in_tok \+ out_tok \+ cache_tok|total_tokens/.test(combined)) {
      problems.push("GT §8 _add_tokens note omits total_tokens fallback semantics");
    }
    if (
      !GT_S8
        .split("\n")
        .some(
          (line) => line.includes("0x9a65421") && line.includes("043f28fe"),
        )
    ) {
      problems.push("GT §8 _add_tokens line lacks current pin prefix 043f28fe");
    }
    expect(problems).toEqual([]);
  });
});

// --- General doc hygiene for new P3 notes ----------------------------------

describe("2026-12-26 P3 docs notes record", () => {
  test("NOTES records the 2026-12-26 P3 docs/trace sync and issues", () => {
    for (const marker of [
      "2026-12-26",
      "#826",
      "#835",
      "#838",
      "#849",
      "#863",
      "#876",
      "#885",
      "#886",
    ]) {
      expect(NOTES, `docs/NOTES.md missing ${marker}`).toContain(marker);
    }
  });

  test("GT §2 #482 conflict rule stays aligned with harness pre-flight wording", () => {
    expect(GT_S2).toMatch(/conflicts with --effort/);
    expect(TRACE).toMatch(/conflicts with --effort=/);
  });
});
