import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  PluginContext,
  SetupCleanup,
  ToolCallContext,
  ToolDefinition,
  ToolEditor,
  ToolResult,
} from "../../src/plugin/index.ts";

// 2026-12-27 R2 cluster P3 agents (batch B):
// #1011 monitor/README claimed the coordinator record is killable via CLI kill
//       for no-live-members; both swarm_kill and CLI kill refuse coordinator.
// #1012 monitor/coordinator/README required coordinator [done] at the raw board
//       head; runtime uses the non-monitor head (trailing monitor posts ignored).
// #1013 worker.md stall definition omitted the stale-working `hung` rule.
// #1014 monitor.md/README said only monitor-role members are excluded from
//       stalls; detectStall also excludes monitor/monitor-N names by any role.

// Isolate XDG store/config BEFORE dynamically importing core/plugin.
const previousXdgData = process.env["XDG_DATA_HOME"];
const previousXdgConfig = process.env["XDG_CONFIG_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-r2-p3-agents-xdg-"));
const configDir = mkdtempSync(join(tmpdir(), "teamwork-r2-p3-agents-config-"));
const tempDirs: string[] = [xdgDir, configDir];
process.env["XDG_DATA_HOME"] = xdgDir;
process.env["XDG_CONFIG_HOME"] = configDir;

const core = await import("../../src/core/index.ts");
const plugin = (await import("../../src/plugin/index.ts")).default;
const { addMember, appendBoardMessage, createRun, detectStall, doneMessage, markMemberKilled, readBoard } = core;

const REPO_ROOT = join(import.meta.dir, "../..");
const CLI_ENTRY = join(REPO_ROOT, "src/cli/index.ts");

afterAll(() => {
  if (previousXdgData === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdgData;
  if (previousXdgConfig === undefined) delete process.env["XDG_CONFIG_HOME"];
  else process.env["XDG_CONFIG_HOME"] = previousXdgConfig;
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function freshProjectDir(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `teamwork-r2-p3-agents-${label}-`));
  tempDirs.push(dir);
  return dir;
}

function readPrompt(relativePath: string): string {
  return readFileSync(join(REPO_ROOT, relativePath), "utf8");
}

function normalize(text: string): string {
  return text.replace(/\s+/g, " ");
}

type HostFn = (arg?: unknown) => Promise<unknown> | unknown;

interface CapturedPlugin {
  tools: Map<string, ToolDefinition>;
  cleanup: SetupCleanup;
}

function setupPlugin(projectDir: string): CapturedPlugin {
  const tools = new Map<string, ToolDefinition>();
  const session: Record<string, HostFn> = {
    create: async () => ({ id: "ses_default" }),
    prompt: async () => ({}),
    wait: async () => ({}),
    get: async (arg?: unknown) => ({
      id: String(
        arg !== null && typeof arg === "object" && !Array.isArray(arg)
          ? ((arg as Record<string, unknown>)["sessionID"] ?? "")
          : "",
      ),
      agent: "worker",
      model: { id: "m", providerID: "p" },
      outcome: "succeeded",
      tokens: { input: 1, output: 1, reasoning: 0 },
      time: {},
    }),
    context: async () => [],
    interrupt: async () => ({ interrupted: true }),
    remove: async () => ({}),
  };
  const model: Record<string, HostFn> = {
    list: async () => ({ data: [{ id: "m", providerID: "p", variants: [] }] }),
    default: async () => ({ data: { id: "m", providerID: "p" } }),
  };
  const ctx = {
    location: { directory: projectDir },
    log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    tool: {
      transform: (fn: (editor: ToolEditor) => void) => {
        fn({
          namespace: () => {},
          add: (tool: ToolDefinition) => {
            tools.set(tool.name, tool);
          },
        });
      },
      hook: () => ({ dispose: () => {} }),
    },
    permission: { evaluate: () => {}, hook: () => ({ dispose: () => {} }) },
    session,
    model,
  };
  const cleanup = plugin.setup(ctx as unknown as PluginContext);
  return { tools, cleanup };
}

function tool(captured: CapturedPlugin, name: string): ToolDefinition {
  const found = captured.tools.get(name);
  if (found === undefined) throw new Error(`tool missing: ${name}`);
  return found;
}

function resultText(result: ToolResult): string {
  return result.content.map((item) => item.text).join("\n");
}

function parseJsonResult(result: ToolResult): Record<string, unknown> {
  const text = resultText(result);
  expect(text.startsWith("ERROR:")).toBe(false);
  return JSON.parse(text) as Record<string, unknown>;
}

describe("#1011 prompts align with coordinator-kill refusal", () => {
  test("runtime: swarm_kill and CLI kill both refuse the trusted coordinator record", async () => {
    const projectDir = freshProjectDir("1011");
    const run = createRun(projectDir, { goal: "1011 probe" });
    const captured = setupPlugin(projectDir);
    try {
      const coordCtx: ToolCallContext = { agent: "coordinator", sessionID: "ses_coord_1011" };
      const kill = tool(captured, "swarm_kill").execute;
      const killText = resultText(await kill({ runId: run.runId, name: "coordinator" }, coordCtx));
      expect(killText).toContain("swarm_kill denied: the coordinator cannot be killed");

      const cli = spawnSync(
        "bun",
        [CLI_ENTRY, "kill", run.runId, "coordinator", "--project", projectDir],
        {
          cwd: projectDir,
          encoding: "utf8",
          timeout: 60_000,
          env: { ...process.env, XDG_DATA_HOME: xdgDir, XDG_CONFIG_HOME: configDir },
        },
      );
      expect(cli.status, `stdout=${cli.stdout} stderr=${cli.stderr}`).toBe(1);
      expect(cli.stderr).toContain(
        "cannot kill coordinator: the trusted coordinator record cannot be killed",
      );
    } finally {
      captured.cleanup();
    }
  }, 60_000);

  test("monitor.md and README state the refusal and legacy-only reachability, not via CLI kill", () => {
    const monitor = normalize(readPrompt("agents/monitor.md"));
    const readme = normalize(readPrompt("agents/README.md"));

    expect(monitor).not.toMatch(/via CLI kill/i);
    expect(monitor).toContain("`swarm_kill` refuses it, CLI `kill` too");
    expect(monitor).toMatch(/legacy runs without one[^.]{0,160}zero members/i);
    expect(monitor).toMatch(/records killed outside shipped tools/i);

    expect(readme).toContain("both `swarm_kill` and CLI `kill` refuse the coordinator record");
    expect(readme).toMatch(/unreachable in normal operation/i);
    expect(readme).toMatch(/legacy coordinator-less runs only/i);
  });
});

describe("#1012 prompts align with non-monitor board head for dormant(done)", () => {
  test("runtime: trailing monitor post after coordinator done still yields dormant(done)", async () => {
    const projectDir = freshProjectDir("1012");
    const run = createRun(projectDir, { goal: "1012 probe" });
    const captured = setupPlugin(projectDir);
    try {
      const done = appendBoardMessage(run.runDir, doneMessage("[done] all work finished", "coordinator"));
      const monitorPost = appendBoardMessage(run.runDir, {
        from: "monitor",
        text: "@coordinator [stall] status after done",
      });
      const board = readBoard(run.runDir, 0);
      expect(board.at(-1)?.seq).toBe(monitorPost.seq);
      expect(monitorPost.seq).toBeGreaterThan(done.seq);

      const wait = tool(captured, "monitor_wait").execute;
      const out = parseJsonResult(
        await wait({ runId: run.runId, timeoutMs: 0 }, { agent: "monitor", sessionID: "ses_mon_1012" }),
      );
      expect(out["outcome"]).toBe("dormant");
      expect(out["reason"]).toBe("done");
    } finally {
      captured.cleanup();
    }
  });

  test("monitor/coordinator/README describe newest non-monitor board post, not raw head", () => {
    const monitor = normalize(readPrompt("agents/monitor.md"));
    const coordinator = normalize(readPrompt("agents/coordinator.md"));
    const readme = normalize(readPrompt("agents/README.md"));

    for (const [label, text] of [
      ["monitor.md", monitor],
      ["coordinator.md", coordinator],
      ["README.md", readme],
    ] as const) {
      expect(text, `${label} must state the non-monitor head predicate`).toContain(
        "newest non-monitor",
      );
    }
    for (const [label, text] of [
      ["monitor.md", monitor],
      ["README.md", readme],
    ] as const) {
      expect(text, `${label} must state trailing monitor posts are ignored`).toMatch(
        /trailing monitor(?:\/monitor-N)? posts (?:are ignored|do not count|ignored)/i,
      );
      expect(text, `${label} must state a later non-monitor post breaks finish`).toMatch(
        /(?:later|subsequent) non-monitor post (?:breaks|prevents|spoils)/i,
      );
    }
    expect(coordinator).toContain("structured done as newest non-monitor post");
    expect(coordinator).toContain("final non-monitor post");

    expect(monitor).not.toContain('with `kind:"done"` at the board head');
    expect(coordinator).not.toContain("structured done at the board head");
    expect(readme).not.toContain("dormant on coordinator `[done]` at head");
  });
});

describe("#1013 worker.md stall definition includes stale-working hung rule", () => {
  test("runtime: stale working non-monitor watcher is hung; fresh working masks", () => {
    const base = {
      role: "worker",
      parentMember: "coordinator",
      sessionID: "s",
      agent: "worker",
      model: null,
      workspace: { mode: "inherit" as const },
      channels: [],
      mentionsOnly: true,
      createdSeq: 1,
      lastReadSeq: 0,
      lastPostSeq: null,
      parkedSinceSeq: null,
      createdAt: "2026-12-27T00:00:00.000Z",
      updatedAt: "2026-12-27T00:00:00.000Z",
    };
    const members = [
      {
        ...base,
        name: "coordinator",
        role: "coordinator",
        state: "waiting" as const,
        parentMember: null,
        sessionID: "sc",
      },
      { ...base, name: "alice-1", state: "working" as const },
    ];
    const stale = detectStall(
      { members, board: [], doneSeq: null },
      { now: "2026-12-27T00:11:00.000Z" },
    );
    expect(stale.stalled).toBe(true);
    expect(stale.cause).toBe("hung");
    expect(stale.waitingOn).toEqual(["alice-1"]);

    const fresh = detectStall(
      { members, board: [], doneSeq: null },
      { now: "2026-12-27T00:00:00.000Z" },
    );
    expect(fresh.stalled).toBe(false);
  });

  test("worker.md states stale-working hung rule alongside waiting/stopped/error", () => {
    const worker = normalize(readPrompt("agents/worker.md"));
    expect(worker).toContain("`waiting|stopped|error`");
    expect(worker).toMatch(
      /`working` with stale registry receipts older than 600000ms\/10 minutes \(`hung`\)/,
    );
    expect(worker).toMatch(/fresh `working` masks/i);
    expect(worker).not.toMatch(
      /stall needs every live non-monitor member \(coordinator included\) `waiting\|stopped\|error`, so a parked worker alone is normal, not a stall/i,
    );
  });
});

describe("#1014 prompts match monitor-name exclusion in detectStall", () => {
  test("runtime: monitor-1 worker shard is excluded by name just like monitor-role", () => {
    const projectDir = freshProjectDir("1014");
    const run = createRun(projectDir, { goal: "1014 repro" });
    markMemberKilled(run.runDir, "coordinator");
    addMember(run.runDir, { name: "monitor-1", role: "worker" });
    const reg = core.loadMembers(run.runDir);
    const report = detectStall({
      members: reg.members,
      board: readBoard(run.runDir, 0),
      doneSeq: null,
      channels: reg.channels,
    });
    expect(report.stalled).toBe(false);
    expect(report.summary).toBe("not stalled: no live non-monitor members");
  });

  test("monitor.md and README state role-or-name exclusion (monitor/monitor-N any role)", () => {
    const monitor = normalize(readPrompt("agents/monitor.md"));
    const readme = normalize(readPrompt("agents/README.md"));

    expect(monitor).not.toContain("Monitor-role members are excluded only; everyone else counts.");
    expect(monitor).toContain(
      "except monitor-role members and monitor/monitor-N names (any role; coordinator included)",
    );
    expect(monitor).toContain(
      "except monitor-role/monitor-named members (coordinator included)",
    );
    expect(readme).toMatch(
      /except monitor-role members and `monitor`\/`monitor-N` names \(any role\), coordinator included/,
    );
  });
});

describe("#1011-#1014 prompt word budget", () => {
  test("installed prompts and coordinator stay within 6200 words", () => {
    let totalWords = 0;
    let coordinatorWords = 0;
    for (const file of ["coordinator.md", "worker.md", "verifier.md", "monitor.md", "narrator.md"]) {
      const words = readPrompt(join("agents", file)).split(/\s+/).filter(Boolean).length;
      totalWords += words;
      if (file === "coordinator.md") coordinatorWords = words;
    }
    expect(coordinatorWords).toBeLessThanOrEqual(6200);
    expect(totalWords).toBeLessThanOrEqual(6200);
  });
});
