import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addMember,
  appendBoardMessage,
  createRun,
  readBoard,
  updateMember,
} from "../../src/core/index.ts";
import type { PluginContext, ToolDefinition, ToolResult } from "../../src/plugin/index.ts";

// Isolate the XDG store in a temp dir BEFORE importing the plugin, mirroring
// tests/unit/plugin.test.ts.
const previousXdg = process.env["XDG_DATA_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-p2-monitor-xdg-"));
const projectDir = mkdtempSync(join(tmpdir(), "teamwork-p2-monitor-proj-"));
process.env["XDG_DATA_HOME"] = xdgDir;

const pluginModule = await import("../../src/plugin/index.ts");
const plugin = pluginModule.default;

afterAll(() => {
  if (previousXdg === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdg;
  rmSync(xdgDir, { recursive: true, force: true });
  rmSync(projectDir, { recursive: true, force: true });
});

interface P2Host {
  getCalls: unknown[];
  get: (arg?: unknown) => Promise<unknown>;
}

interface Captured {
  tools: ToolDefinition[];
  host: P2Host;
}

/** Minimal fake host: only `ctx.session.get` is needed by monitor_wait. */
function createCaptured(getImpl: (arg?: unknown) => Promise<unknown>): Captured {
  const tools: ToolDefinition[] = [];
  const host: P2Host = {
    getCalls: [],
    get: async (arg?: unknown) => {
      host.getCalls.push(arg);
      return getImpl(arg);
    },
  };
  const ctx: PluginContext = {
    location: { directory: projectDir },
    tool: {
      transform: (fn) => {
        fn({
          namespace: () => {},
          add: (tool) => {
            tools.push(tool);
          },
        });
      },
      execute: { before: () => {} },
    },
    permission: { hook: () => {} },
    session: { get: host.get },
  };
  plugin.setup(ctx);
  return { tools, host };
}

function toolByName(tools: ToolDefinition[], name: string): ToolDefinition {
  const tool = tools.find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`tool missing: ${name}`);
  return tool;
}

function resultText(result: ToolResult): string {
  return result.content.map((item) => item.text).join("\n");
}

interface MonitorOutcome {
  outcome: string;
  reason?: string;
  seq?: number;
  report?: {
    stalled?: boolean;
    cause?: string;
    waitingOn?: string[];
    citeSeqs?: number[];
    sinceSeq?: number | null;
    summary?: string;
  };
}

function parseMonitor(result: ToolResult): MonitorOutcome {
  return JSON.parse(resultText(result)) as MonitorOutcome;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Set TEAMWORK_HOST_TIMEOUT_MS for one test and always restore it. */
async function withHostTimeoutEnv<T>(value: string, fn: () => Promise<T>): Promise<T> {
  const previous = process.env["TEAMWORK_HOST_TIMEOUT_MS"];
  process.env["TEAMWORK_HOST_TIMEOUT_MS"] = value;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env["TEAMWORK_HOST_TIMEOUT_MS"];
    else process.env["TEAMWORK_HOST_TIMEOUT_MS"] = previous;
  }
}

/** Capture console.warn lines emitted while the scan reports best-effort failures. */
async function withCapturedWarns<T>(fn: () => Promise<T>): Promise<{ value: T; warnings: string[] }> {
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map((arg) => String(arg)).join(" "));
  };
  try {
    return { value: await fn(), warnings };
  } finally {
    console.warn = original;
  }
}

const monitorCtx = { agent: "monitor", sessionID: "ses_p2_monitor" };

function addQuotaMembers(
  runDir: string,
  names: readonly string[],
  sessionPrefix: string,
  state?: "working",
): void {
  for (const name of names) {
    addMember(runDir, {
      name,
      sessionID: `${sessionPrefix}${name}`,
      agent: "worker",
      quotaRemaining: 100,
    });
    if (state !== undefined) updateMember(runDir, name, { state });
  }
}

function quotaPosts(runDir: string): ReturnType<typeof readBoard> {
  return readBoard(runDir, 0).filter(
    (message) => message.from === "monitor" && message.text.includes("[quota]"),
  );
}

function stallPosts(runDir: string): ReturnType<typeof readBoard> {
  return readBoard(runDir, 0).filter(
    (message) => message.from === "monitor" && message.text.includes("[stall]"),
  );
}

describe("P2 plugin-monitor regressions (#560, #603)", () => {
  test("monitor_wait enforces per-call timeoutMs budget when hung session.get stalls quota scan (#560)", async () => {
    const { tools, host } = createCaptured(() => new Promise<never>(() => {}));
    const run = createRun(projectDir, { goal: "p2-560-hung-budget" });
    addQuotaMembers(run.runDir, ["alpha", "beta", "gamma"], "ses_p2_hung_", "working");
    const wait = toolByName(tools, "monitor_wait").execute;
    const timeoutMs = 150;

    const measured = await withHostTimeoutEnv("500", async () =>
      withCapturedWarns(async () => {
        const started = Date.now();
        const outcome = parseMonitor(
          await wait({ runId: run.runId, timeoutMs }, monitorCtx),
        );
        return { outcome, elapsed: Date.now() - started };
      }),
    );
    const { outcome, elapsed } = measured.value;

    expect(outcome.outcome).toBe("timeout");
    expect(outcome.report?.stalled).toBe(false);
    expect(host.getCalls.length).toBeGreaterThan(0);
    // Pre-fix: serial scan awaits 3 * TEAMWORK_HOST_TIMEOUT_MS = ~1500ms.
    expect(elapsed).toBeLessThan(timeoutMs + 300);
  }, 10_000);

  test("monitor_wait quota scan is bounded/parallel and still delivers every [quota] alert (#560)", async () => {
    const names = ["alpha", "beta", "gamma", "delta"];
    const { tools, host } = createCaptured(async () => {
      await sleep(150);
      return {
        tokens: { input: 80, output: 30, reasoning: 5, cache: { read: 999, write: 999 } },
        outcome: "succeeded",
      };
    });
    const run = createRun(projectDir, { goal: "p2-560-parallel-scan" });
    addQuotaMembers(run.runDir, names, "ses_p2_slow_");

    const wait = toolByName(tools, "monitor_wait").execute;
    const started = Date.now();
    const outcome = parseMonitor(await wait({ runId: run.runId, timeoutMs: 1000 }, monitorCtx));
    const elapsed = Date.now() - started;

    expect(outcome.outcome).toBe("alerted");
    expect(outcome.report?.stalled).toBe(true);
    expect(host.getCalls).toHaveLength(4);
    // Pre-fix: 4 serial 150ms gets = ~600ms+ before the alert can return.
    expect(elapsed).toBeLessThan(500);
    const posted = quotaPosts(run.runDir);
    expect(posted).toHaveLength(4);
    for (const name of names) {
      expect(posted.some((message) => message.text.startsWith(`@${name} [quota]`))).toBe(true);
    }
    expect(stallPosts(run.runDir)).toHaveLength(1);
  }, 10_000);

  test("monitor_wait timeoutMs=0 bounds hung quota scan to one immediate slice (#560)", async () => {
    const { tools, host } = createCaptured(() => new Promise<never>(() => {}));
    const run = createRun(projectDir, { goal: "p2-560-timeout0-hung" });
    addQuotaMembers(run.runDir, ["alpha", "beta", "gamma"], "ses_p2_zero_hung_", "working");
    const wait = toolByName(tools, "monitor_wait").execute;

    const measured = await withHostTimeoutEnv("1000", async () =>
      withCapturedWarns(async () => {
        const started = Date.now();
        const outcome = parseMonitor(await wait({ runId: run.runId, timeoutMs: 0 }, monitorCtx));
        return { outcome, elapsed: Date.now() - started };
      }),
    );
    const { outcome, elapsed } = measured.value;

    expect(outcome.outcome).toBe("timeout");
    expect(outcome.report?.stalled).toBe(false);
    expect(host.getCalls.length).toBeGreaterThan(0);
    // Pre-fix: serial scan awaits 3 * TEAMWORK_HOST_TIMEOUT_MS = ~3000ms.
    expect(elapsed).toBeLessThan(700);
  }, 10_000);

  test("monitor_wait timeoutMs=0 still posts quota alerts with instant session.get (#560)", async () => {
    const { tools } = createCaptured(async () => ({
      tokens: { input: 80, output: 30, reasoning: 5, cache: { read: 999, write: 999 } },
      outcome: "succeeded",
    }));
    const run = createRun(projectDir, { goal: "p2-560-timeout0-instant" });
    addQuotaMembers(run.runDir, ["alpha", "beta"], "ses_p2_zero_instant_", "working");
    const wait = toolByName(tools, "monitor_wait").execute;

    const outcome = parseMonitor(await wait({ runId: run.runId, timeoutMs: 0 }, monitorCtx));
    expect(outcome.outcome).toBe("timeout");
    const posted = quotaPosts(run.runDir);
    expect(posted).toHaveLength(2);
    expect(posted.some((message) => message.text.startsWith("@alpha [quota]"))).toBe(true);
    expect(posted.some((message) => message.text.startsWith("@beta [quota]"))).toBe(true);
  });

  test("monitor_wait stays active across 6 quiet slices while a member is working (#603)", async () => {
    const { tools } = createCaptured(async () => ({
      tokens: { input: 1, output: 1, reasoning: 0 },
      outcome: "succeeded",
    }));
    const run = createRun(projectDir, { goal: "p2-603-working-quiet" });
    addMember(run.runDir, { name: "alice" });
    updateMember(run.runDir, "alice", { state: "working" });
    const wait = toolByName(tools, "monitor_wait").execute;

    for (let slice = 1; slice <= 6; slice += 1) {
      const outcome = parseMonitor(await wait({ runId: run.runId, timeoutMs: 0 }, monitorCtx));
      // Pre-fix: slice 5 returns {outcome:"dormant", reason:"quiet-ticks"}.
      expect(outcome.outcome).toBe("timeout");
      expect(outcome.reason).toBeUndefined();
      expect(outcome.report?.stalled).toBe(false);
    }
  }, 10_000);

  test("queued [stall] alert still delivers after several working monitor slices (#603)", async () => {
    const { tools } = createCaptured(async () => ({
      tokens: { input: 1, output: 1, reasoning: 0 },
      outcome: "succeeded",
    }));
    const run = createRun(projectDir, { goal: "p2-603-working-then-stall" });
    addMember(run.runDir, { name: "alice" });
    updateMember(run.runDir, "alice", { state: "working" });
    const wait = toolByName(tools, "monitor_wait").execute;

    for (let slice = 1; slice <= 6; slice += 1) {
      const quiet = parseMonitor(await wait({ runId: run.runId, timeoutMs: 0 }, monitorCtx));
      expect(quiet.outcome).toBe("timeout");
      expect(quiet.report?.stalled).toBe(false);
    }

    updateMember(run.runDir, "alice", { state: "waiting" });
    appendBoardMessage(run.runDir, {
      from: "coordinator",
      text: "@alice finish the build and report",
    });

    const alerted = parseMonitor(await wait({ runId: run.runId, timeoutMs: 0 }, monitorCtx));
    expect(alerted.outcome).toBe("alerted");
    expect(alerted.report?.stalled).toBe(true);
    const posted = stallPosts(run.runDir);
    expect(posted).toHaveLength(1);
    expect(posted[0]?.text.startsWith("@coordinator [stall] ")).toBe(true);
  }, 10_000);

  test("#603: monitor prompt and agents index document the nobody-working quiet-ticks carveout", () => {
    const agentsDir = join(import.meta.dir, "../../agents");
    const normalized = (file: string) =>
      readFileSync(join(agentsDir, file), "utf8").replace(/\s+/g, " ");
    const monitor = normalized("monitor.md");
    expect(monitor).toContain("5 quiet ticks only when nobody is `working`");
    expect(monitor).toContain("anyone working keeps it ticking");
    expect(monitor).toContain("#603");
    expect(monitor).toContain("receipt churn resets the quiet count");
    // Pre-existing prompt contract phrases stay intact alongside the carveout.
    expect(monitor).toContain("no coordinator state is synthesized from board evidence (#370)");
    expect(monitor).toContain("`swarm_kill` refuses");
    expect(monitor).toContain("a board post alone does not wake");
    expect(monitor).toContain("teamwork_swarm_prompt");
    expect(monitor).toContain("under a fresh name");
    expect(monitor).toContain("`timeoutMs` (integer 0–55000, default 25000; 0 = one slice)");
    const readme = normalized("README.md");
    expect(readme).toContain("5 quiet ticks only when nobody is `working`");
    expect(readme).toContain("a working member keeps it ticking");
    expect(readme).toContain("#603");
    expect(readme).toContain("needs the coordinator record killed too");
    expect(readme).not.toContain("dormant on `[done]`/no live members/5 quiet ticks");
  });
});
