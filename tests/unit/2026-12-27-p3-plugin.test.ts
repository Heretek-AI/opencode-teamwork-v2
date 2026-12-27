import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import plugin from "../../src/plugin/index.ts";
import { addMember, appendBoardMessage, listRuns } from "../../src/core/index.ts";

type ToolDef = {
  name: string;
  execute: (input: unknown, ctx: unknown) => Promise<{ content: Array<{ text: string }> }>;
};

let root = "";
let prevXdg: string | undefined;

function setupPlugin(opts?: {
  onSessionGet?: (input: unknown) => Promise<unknown>;
}) {
  const projDir = join(root, "proj");
  const tools = new Map<string, ToolDef>();
  const ctx = {
    location: { directory: projDir },
    tool: {
      transform(fn: (editor: { namespace: () => void; add: (def: ToolDef) => void }) => void) {
        fn({
          namespace() {},
          add(def: ToolDef) {
            tools.set(def.name, def);
          },
        });
      },
    },
    permission: { evaluate: () => {} },
    session: opts?.onSessionGet ? { get: opts.onSessionGet } : {},
  };
  plugin.setup(ctx as never);
  return { projDir, tools };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tw-p3-plugin-"));
  prevXdg = process.env["XDG_DATA_HOME"];
  process.env["XDG_DATA_HOME"] = join(root, "xdg");
  mkdirSync(join(root, "xdg"), { recursive: true });
  mkdirSync(join(root, "proj"), { recursive: true });
});

afterEach(() => {
  if (prevXdg === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = prevXdg;
  rmSync(root, { recursive: true, force: true });
});

describe("monitor_wait dormant(done) excludes monitor posts (#916)", () => {
  test("returns dormant(done) when a monitor post follows coordinator [done]", async () => {
    const { projDir, tools } = setupPlugin();
    const created = JSON.parse(
      (await tools.get("run_create")!.execute({}, { agent: "coordinator", sessionID: "ses_coord" }))
        .content[0]!.text,
    ) as { runId: string };
    const runDir = listRuns(projDir)[0]!.runDir;

    appendBoardMessage(runDir, { from: "coordinator", kind: "done", text: "[done] @coordinator" });
    appendBoardMessage(runDir, { from: "monitor", text: "@coordinator [stall] prior alert" });

    const res = await tools.get("monitor_wait")!.execute(
      { runId: created.runId, timeoutMs: 0 },
      { agent: "monitor", sessionID: "ses_mon" },
    );
    expect(JSON.parse(res.content[0]!.text)).toEqual({
      outcome: "dormant",
      reason: "done",
    });
  });

  test("returns dormant(done) when monitor-N or role=monitor posts follow coordinator [done]", async () => {
    const { projDir, tools } = setupPlugin();
    const created = JSON.parse(
      (await tools.get("run_create")!.execute({}, { agent: "coordinator", sessionID: "ses_coord" }))
        .content[0]!.text,
    ) as { runId: string };
    const runDir = listRuns(projDir)[0]!.runDir;

    addMember(runDir, {
      name: "monitor-1",
      role: "worker",
      sessionID: "ses_m1",
      workspace: { mode: "inherit" },
    });
    addMember(runDir, {
      name: "watchdog",
      role: "monitor",
      sessionID: "ses_watch",
      workspace: { mode: "inherit" },
    });
    appendBoardMessage(runDir, { from: "coordinator", kind: "done", text: "[done] @coordinator" });
    appendBoardMessage(runDir, { from: "monitor-1", text: "@coordinator [stall] numbered monitor" });
    appendBoardMessage(runDir, { from: "watchdog", text: "@coordinator [stall] role monitor" });

    const res = await tools.get("monitor_wait")!.execute(
      { runId: created.runId, timeoutMs: 0 },
      { agent: "monitor", sessionID: "ses_mon" },
    );
    expect(JSON.parse(res.content[0]!.text)).toEqual({
      outcome: "dormant",
      reason: "done",
    });
  });

  test("returns dormant(done) on fresh post-scan check when [done] then monitor post land during quota scan", async () => {
    let runDir = "";
    let injected = false;
    const { projDir, tools } = setupPlugin({
      onSessionGet: async () => {
        if (!injected && runDir !== "") {
          injected = true;
          appendBoardMessage(runDir, {
            from: "coordinator",
            kind: "done",
            text: "[done] @coordinator",
          });
          appendBoardMessage(runDir, {
            from: "monitor",
            text: "@coordinator [stall] mid-scan alert",
          });
        }
        return { data: {} };
      },
    });
    const created = JSON.parse(
      (await tools.get("run_create")!.execute({}, { agent: "coordinator", sessionID: "ses_coord" }))
        .content[0]!.text,
    ) as { runId: string };
    runDir = listRuns(projDir)[0]!.runDir;

    addMember(runDir, {
      name: "worker-1",
      role: "worker",
      sessionID: "ses_w1",
      workspace: { mode: "inherit" },
    });

    const res = await tools.get("monitor_wait")!.execute(
      { runId: created.runId, timeoutMs: 0 },
      { agent: "monitor", sessionID: "ses_mon" },
    );
    expect(injected).toBe(true);
    expect(JSON.parse(res.content[0]!.text)).toEqual({
      outcome: "dormant",
      reason: "done",
    });
  });

  test("does not return dormant(done) when a non-monitor member posts after coordinator [done]", async () => {
    const { projDir, tools } = setupPlugin();
    const created = JSON.parse(
      (await tools.get("run_create")!.execute({}, { agent: "coordinator", sessionID: "ses_coord" }))
        .content[0]!.text,
    ) as { runId: string };
    const runDir = listRuns(projDir)[0]!.runDir;

    addMember(runDir, {
      name: "worker-1",
      role: "worker",
      sessionID: "ses_w1",
      workspace: { mode: "inherit" },
    });
    appendBoardMessage(runDir, { from: "coordinator", kind: "done", text: "[done] @coordinator" });
    appendBoardMessage(runDir, { from: "worker-1", text: "follow-up question after done" });

    const res = await tools.get("monitor_wait")!.execute(
      { runId: created.runId, timeoutMs: 0 },
      { agent: "monitor", sessionID: "ses_mon" },
    );
    const parsed = JSON.parse(res.content[0]!.text) as { outcome: string; reason?: string };
    expect(parsed.outcome).not.toBe("dormant");
  });
});
