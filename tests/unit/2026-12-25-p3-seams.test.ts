import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addMember,
  appendBoardMessage,
  createChannel,
  createRun,
} from "../../src/core/index.ts";
import { main } from "../../src/cli/index.ts";
import plugin from "../../src/plugin/index.ts";

interface CapturedIO {
  io: { stdout: (line: string) => void; stderr: (line: string) => void; env: Record<string, string | undefined>; projectDir: string };
  out: string[];
  err: string[];
}

function captureIO(env: Record<string, string | undefined>, projectDir: string): CapturedIO {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: { stdout: (line) => out.push(line), stderr: (line) => err.push(line), env, projectDir },
    out,
    err,
  };
}

function freshBase(label: string): { root: string; project: string; xdg: string; opts: { dataDir: string } } {
  const root = mkdtempSync(join(tmpdir(), `teamwork-p3-seam-${label}-`));
  const project = join(root, "project");
  const xdg = join(root, "xdg");
  mkdirSync(project, { recursive: true });
  mkdirSync(xdg, { recursive: true });
  return { root, project, xdg, opts: { dataDir: xdg } };
}

describe("Wave P3 seam: detectStall registry channels forwarded by shipped surfaces (#747)", () => {
  test("CLI monitor forwards registry channels so valid open @#channel post is an unanswered-mention", async () => {
    const base = freshBase("cli-monitor-channels");
    const previousXdg = process.env["XDG_DATA_HOME"];
    const previousConfig = process.env["XDG_CONFIG_HOME"];
    try {
      process.env["XDG_DATA_HOME"] = base.xdg;
      process.env["XDG_CONFIG_HOME"] = base.xdg;
      const run = createRun(base.project, { goal: "seam monitor", ...base.opts });
      addMember(run.runDir, { name: "bob", role: "worker", workspace: { mode: "inherit" } }, base.opts);
      createChannel(run.runDir, { name: "ops", creator: "coordinator" }, base.opts);
      const post = appendBoardMessage(
        run.runDir,
        { from: "bob", text: "@#ops all hands" },
        base.opts,
      );
      const env = {
        ...process.env,
        XDG_DATA_HOME: base.xdg,
        XDG_CONFIG_HOME: base.xdg,
      };
      const captured = captureIO(env, base.project);
      const code = await main(["monitor", run.runId, "--project", base.project], captured.io);
      expect(captured.err).toEqual([]);
      expect(code).toBe(3);
      expect(captured.out[0]).toBe(
        `stall: unanswered-mention waitingOn=coordinator cite=#${post.seq} since=${post.seq}`,
      );
    } finally {
      if (previousXdg === undefined) delete process.env["XDG_DATA_HOME"];
      else process.env["XDG_DATA_HOME"] = previousXdg;
      if (previousConfig === undefined) delete process.env["XDG_CONFIG_HOME"];
      else process.env["XDG_CONFIG_HOME"] = previousConfig;
      rmSync(base.root, { recursive: true, force: true });
    }
  });

  test("plugin monitor_wait forwards registry channels so valid open @#channel post is an unanswered-mention", async () => {
    const base = freshBase("plugin-monitor-channels");
    const previousXdg = process.env["XDG_DATA_HOME"];
    try {
      process.env["XDG_DATA_HOME"] = base.xdg;
      const run = createRun(base.project, { goal: "seam monitor_wait", ...base.opts });
      addMember(run.runDir, { name: "bob", role: "worker", workspace: { mode: "inherit" } }, base.opts);
      createChannel(run.runDir, { name: "ops", creator: "coordinator" }, base.opts);
      const post = appendBoardMessage(
        run.runDir,
        { from: "bob", text: "@#ops all hands" },
        base.opts,
      );
      const tools: Array<{ name: string; execute: (input: unknown, ctx: unknown) => Promise<{ content: Array<{ text: string }> }> }> = [];
      const ctx = {
        location: { directory: base.project },
        tool: {
          transform: (fn: (editor: { namespace: () => void; add: (tool: unknown) => void }) => void) =>
            fn({ namespace: () => {}, add: (tool: unknown) => tools.push(tool as (typeof tools)[number]) }),
          execute: { before: () => {} },
        },
        permission: { hook: () => {} },
        log: { info: () => {}, debug: () => {}, warn: () => {}, error: () => {} },
      };
      const cleanup = plugin.setup(ctx);
      try {
        const monitorWait = tools.find((tool) => tool.name === "monitor_wait");
        expect(monitorWait).toBeDefined();
        if (monitorWait === undefined) return;
        const result = await monitorWait.execute(
          { runId: run.runId, timeoutMs: 0 },
          { agent: "coordinator", sessionID: "ses_coord", signal: { aborted: false } },
        );
        const parsed = JSON.parse(result.content[0]?.text ?? "{}") as {
          outcome?: string;
          report?: { cause?: string; waitingOn?: string[]; citeSeqs?: number[] };
        };
        expect(parsed.report?.cause).toBe("unanswered-mention");
        expect(parsed.report?.waitingOn).toContain("coordinator");
        expect(parsed.report?.citeSeqs).toContain(post.seq);
      } finally {
        cleanup();
      }
    } finally {
      if (previousXdg === undefined) delete process.env["XDG_DATA_HOME"];
      else process.env["XDG_DATA_HOME"] = previousXdg;
      rmSync(base.root, { recursive: true, force: true });
    }
  });
});
