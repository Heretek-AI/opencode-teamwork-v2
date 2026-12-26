import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main, type CliIO } from "../../src/cli/index.ts";
import { addMember, createRun, readBoard, wakesMember } from "../../src/core/index.ts";

const REPO_ROOT = join(import.meta.dir, "../..");

function readRepo(rel: string): string {
  return readFileSync(join(REPO_ROOT, rel), "utf8");
}

function normalize(text: string): string {
  return text.replace(/\s+/g, " ");
}

function captureIO(extra: CliIO = {}): { io: CliIO; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: {
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
      ...extra,
    },
    out,
    err,
  };
}

function extractNoLocalPathsRunScript(lefthook: string): string {
  const lines = lefthook.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === "- name: no-local-paths");
  if (start === -1) throw new Error("lefthook.yml missing no-local-paths job");
  let runIndex = -1;
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (/^\s*- name:/.test(line)) break;
    if (/^\s*run:\s*\|\s*$/.test(line)) {
      runIndex = i;
      break;
    }
  }
  if (runIndex === -1) throw new Error("no-local-paths job missing run: | block");
  const runIndent = (lines[runIndex] ?? "").match(/^ */)?.[0].length ?? 0;
  const bodyLines: string[] = [];
  for (let i = runIndex + 1; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (line.trim() === "") {
      bodyLines.push("");
      continue;
    }
    const indent = line.match(/^ */)?.[0].length ?? 0;
    if (indent <= runIndent) break;
    bodyLines.push(line);
  }
  while (bodyLines.length > 0 && (bodyLines[bodyLines.length - 1] ?? "").trim() === "") {
    bodyLines.pop();
  }
  const indents = bodyLines
    .filter((line) => line.trim() !== "")
    .map((line) => line.match(/^ */)?.[0].length ?? 0);
  const baseIndent = indents.length > 0 ? Math.min(...indents) : 0;
  return bodyLines
    .map((line) => (line.trim() === "" ? "" : line.slice(baseIndent)))
    .join("\n");
}

test("#6 CLI wake --text keeps the @member doorbell mention", async () => {
  const xdg = mkdtempSync(join(tmpdir(), "tw-cr-wake-"));
  try {
    const env = { ...process.env, XDG_DATA_HOME: xdg, XDG_CONFIG_HOME: xdg };
    const handle = createRun(xdg, { goal: "wake text mention", xdgDataHome: xdg });
    addMember(handle.runDir, { name: "alpha" }, { xdgDataHome: xdg });

    const custom = captureIO({ env, projectDir: xdg });
    expect(await main(["wake", handle.runId, "alpha", "--text", "retry"], custom.io)).toBe(0);
    expect(custom.out).toEqual(["#1 coordinator: @alpha retry"]);
    const firstBoard = readBoard(handle.runDir, 0, { xdgDataHome: xdg });
    expect(firstBoard.map((message) => message.text)).toEqual(["@alpha retry"]);
    const firstMessage = firstBoard[0];
    if (firstMessage === undefined) throw new Error("wake --text posted no board message");
    expect(wakesMember(firstMessage, "alpha", { subscribedChannels: ["main"] })).toBe(true);

    const fallback = captureIO({ env, projectDir: xdg });
    expect(await main(["wake", handle.runId, "alpha"], fallback.io)).toBe(0);
    expect(fallback.out).toEqual(["#2 coordinator: @alpha wake"]);
    const board = readBoard(handle.runDir, 0, { xdgDataHome: xdg });
    expect(board.map((message) => message.text)).toEqual(["@alpha retry", "@alpha wake"]);
    const fallbackMessage = board[1];
    if (fallbackMessage === undefined) throw new Error("wake posted no board message");
    expect(wakesMember(fallbackMessage, "alpha", { subscribedChannels: ["main"] })).toBe(true);
  } finally {
    rmSync(xdg, { recursive: true, force: true });
  }
});

test("#0 coordinator.md documents non-atomic swarm_add partial state and recovery", () => {
  const coordinator = normalize(readRepo("agents/coordinator.md"));
  expect(coordinator).not.toContain("atomically");
  expect(coordinator).not.toContain("atomic post + `[teamwork brief]`");
  expect(coordinator).toContain("never pre-post the brief or predict its `#seq`");
  expect(coordinator).toMatch(/partial/i);
  expect(coordinator).toMatch(/retry/i);
  expect(coordinator).toMatch(
    /member.{0,240}(surviv|remain)|(surviv|remain).{0,240}member/i,
  );
  expect(coordinator).toMatch(
    /session.{0,240}(surviv|remain)|(surviv|remain).{0,240}session/i,
  );
  expect(coordinator).toMatch(
    /(?:retry|retried|retrying|resume|resuming|recover|recovery|re-run|rerun).{0,300}swarm_add|swarm_add.{0,300}(?:retry|retried|retrying|resume|resuming|recover|recovery|re-run|rerun)/i,
  );
});

test("#1 monitor.md revival timeout, own-post exclusion, and standing all-channel scope", () => {
  const rawMonitor = readRepo("agents/monitor.md");
  expect(rawMonitor).not.toMatch(/^#\s*321/m);
  expect(rawMonitor).toContain("dormant-revival park, #321).");
  const monitor = normalize(rawMonitor);
  expect(monitor).toContain("a board post alone does not wake");
  expect(monitor).toContain("re-enter `teamwork_monitor_wait`");
  expect(monitor).not.toContain(
    "On a `timeout` from that park, re-park with the returned `headSeq`",
  );
  expect(monitor).not.toContain("ANY new post");
  expect(monitor).toMatch(/own posts? (are )?excluded/i);
  expect(monitor).toMatch(/visible|subscribed/i);
  expect(monitor).toMatch(/all channels/i);
});

test("#22 land wording records clean/dirty landings and dirty veto on non-force kill", () => {
  const agents = normalize(readRepo("AGENTS.md"));
  const coordinator = normalize(readRepo("agents/coordinator.md"));
  expect(agents).not.toContain("marks a clean merged workspace landed");
  expect(coordinator).not.toContain("(dirty vetoes)");
  for (const [label, text] of [
    ["AGENTS.md", agents],
    ["agents/coordinator.md", coordinator],
  ] as const) {
    expect(
      text,
      `${label} must state land records a landing for clean or dirty trees`,
    ).toMatch(/records? (a )?landing.*clean or dirty trees/i);
    expect(text, `${label} must state dirty edits veto non-force kill (CLI broad; plugin share/branch-only)`).toMatch(
      /dirty (share\/branch )?edits (still )?veto(s)? (a )?non-force (CLI )?kill/i,
    );
    expect(text, `${label} must scope the plugin exception to dirty share/branch`).toMatch(
      /plugin[^)]*dirty share\/branch only/i,
    );
  }
  const cleanOrDirtyOccurrences = coordinator.match(/clean or dirty/gi) ?? [];
  expect(cleanOrDirtyOccurrences.length).toBeGreaterThanOrEqual(2);
});

test("#23 verifier.md documents board_read channel scope and wildcard", () => {
  const verifier = normalize(readRepo("agents/verifier.md"));
  expect(verifier).toContain(
    "`member` annotates `wakes`; without `channel` it selects that member's view (`main`+subscriptions; all-channel: only coordinator/narrator/monitor (incl. `narrator-N`/`monitor-N` shards); `verifier` is not all-channel; `\"*\"` all)",
  );
  expect(verifier).toMatch(
    /channel`?\s*(?::|=)\s*`?"\*"`?|channel`?\s+`?"\*"`?/i,
  );
  expect(verifier).toMatch(/every channel/i);

  const paramsStart = verifier.indexOf("Required parameters");
  expect(paramsStart).toBeGreaterThanOrEqual(0);
  const identityStart = verifier.indexOf("Your own member identity", paramsStart);
  const paramsBlock = verifier.slice(
    paramsStart,
    identityStart > paramsStart ? identityStart : undefined,
  );
  const readStart = paramsBlock.indexOf("teamwork_board_read");
  expect(readStart).toBeGreaterThanOrEqual(0);
  const waitStart = paramsBlock.indexOf("teamwork_board_wait", readStart + 1);
  const readClause = paramsBlock.slice(
    readStart,
    waitStart > readStart ? waitStart : readStart + 500,
  );
  expect(readClause).toMatch(/optional/i);
  expect(readClause).toMatch(/channel/i);

  expect(verifier).toContain("memberName:");
  expect(verifier).toContain("singleton spawn");
});

test("#24 lefthook no-local-paths rejects a mixed fixture/real-path line", () => {
  const lefthook = readRepo("lefthook.yml");
  const script = extractNoLocalPathsRunScript(lefthook);
  expect(script).toContain("{staged_files}");
  expect(script).toContain("Machine-local paths found");

  // Assembled at runtime so this test file carries no literal home path.
  const fixture = '"/ho' + 'me/x/.config/opencode/opencode.json"';
  const realHome = "/ho" + "me/alice/Projects/repo";

  const dir = mkdtempSync(join(tmpdir(), "tw-cr-lefthook-"));
  try {
    const git = (args: string[]) =>
      spawnSync("git", args, { cwd: dir, encoding: "utf8" });
    expect(git(["init", "-q"]).status).toBe(0);
    const fixtureOnly = "fixture-only.ts";
    const mixed = "mixed.ts";
    writeFileSync(join(dir, fixtureOnly), `const p = ${fixture};\n`);
    writeFileSync(
      join(dir, mixed),
      `const fixture = ${fixture}; const real = "${realHome}";\n`,
    );
    const add = git(["add", "--", fixtureOnly, mixed]);
    expect(add.status, String(add.stderr ?? "")).toBe(0);

    const runJob = (file: string) => {
      const jobScript = script.replaceAll("{staged_files}", file);
      return spawnSync("bash", ["-c", jobScript], { cwd: dir, encoding: "utf8" });
    };

    const clean = runJob(fixtureOnly);
    expect(
      clean.status,
      `fixture-only file must pass: ${String(clean.stdout ?? "")}${String(clean.stderr ?? "")}`,
    ).toBe(0);

    const bad = runJob(mixed);
    const badOutput = `${bad.stdout ?? ""}${bad.stderr ?? ""}`;
    expect(
      bad.status,
      `mixed fixture+real-path line must fail: ${badOutput}`,
    ).toBe(1);
    expect(badOutput).toContain(mixed);
    expect(badOutput).toContain("Machine-local paths");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
