import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addMember,
  createChannel,
  createRun,
  readBoard,
} from "../../src/core/index.ts";
import type {
  PluginContext,
  ToolCallContext,
  ToolDefinition,
  ToolResult,
} from "../../src/plugin/index.ts";

// P2 Wave cluster channels-board: plugin-level parity tests for #588 (default
// board read/post channel semantics + prompt exposure), #609 (double-@
// standing-role forgery), #605 (worker forging standing-role shard authors on
// unbound records).

const previousXdg = process.env["XDG_DATA_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-p2-plugin-xdg-"));
const projectDir = mkdtempSync(join(tmpdir(), "teamwork-p2-plugin-proj-"));
process.env["XDG_DATA_HOME"] = xdgDir;

const pluginModule = await import("../../src/plugin/index.ts");
const plugin = pluginModule.default;

afterAll(() => {
  if (previousXdg === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdg;
  rmSync(xdgDir, { recursive: true, force: true });
  rmSync(projectDir, { recursive: true, force: true });
});

interface PluginHarness {
  tools: ToolDefinition[];
  byName: (name: string) => ToolDefinition;
  resultText: (result: ToolResult) => string;
  parseObject: (result: ToolResult) => Record<string, unknown>;
  parseArray: (result: ToolResult) => Array<Record<string, unknown>>;
  expectError: (result: ToolResult) => string;
}

function setupPlugin(): PluginHarness {
  const tools: ToolDefinition[] = [];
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
  };
  plugin.setup(ctx);

  const byName = (name: string): ToolDefinition => {
    const tool = tools.find((candidate) => candidate.name === name);
    if (tool === undefined) throw new Error(`tool missing: ${name}`);
    return tool;
  };
  const resultText = (result: ToolResult): string => result.content.map((item) => item.text).join("\n");
  const expectError = (result: ToolResult): string => {
    const text = resultText(result);
    expect(text.startsWith("ERROR:")).toBe(true);
    return text;
  };
  return {
    tools,
    byName,
    resultText,
    parseObject: (result) => JSON.parse(resultText(result)) as Record<string, unknown>,
    parseArray: (result) => JSON.parse(resultText(result)) as Array<Record<string, unknown>>,
    expectError,
  };
}

describe("P2 #588: board default channel semantics and prompt exposure", () => {
  test("board_post defaults to the caller's first subscribed channel; coordinator/unsubscribed land in main", async () => {
    const h = setupPlugin();
    const handle = createRun(projectDir, { goal: "p2-588-default-post" });
    createChannel(handle.runDir, { name: "ops" });
    createChannel(handle.runDir, { name: "dev" });
    createChannel(handle.runDir, { name: "extra" });
    addMember(handle.runDir, { name: "alpha", role: "worker", channels: ["ops", "dev"] });
    addMember(handle.runDir, { name: "gamma", role: "worker" });

    const coordCtx: ToolCallContext = { agent: "coordinator", sessionID: "ses_p2_588_coord" };
    const alphaCtx: ToolCallContext = { agent: "worker", sessionID: "ses_p2_588_alpha" };
    const gammaCtx: ToolCallContext = { agent: "worker", sessionID: "ses_p2_588_gamma" };
    const post = async (
      input: Record<string, unknown>,
      callCtx: ToolCallContext,
    ): Promise<Record<string, unknown>> =>
      h.parseObject(await h.byName("board_post").execute(input, callCtx));

    const extra = await post(
      { runId: handle.runId, from: "coordinator", text: "extra chatter", channel: "extra" },
      coordCtx,
    );
    expect(extra["channel"]).toBe("extra");
    const main = await post(
      { runId: handle.runId, from: "coordinator", text: "main status" },
      coordCtx,
    );
    expect(main["channel"]).toBe("main");
    const ops = await post(
      { runId: handle.runId, from: "coordinator", text: "@alpha ops brief", channel: "ops" },
      coordCtx,
    );
    expect(ops["channel"]).toBe("ops");

    const alphaMessage = await post(
      { runId: handle.runId, from: "alpha", text: "alpha status" },
      alphaCtx,
    );
    expect(alphaMessage["channel"]).toBe("ops");
    const alphaDone = await post(
      { runId: handle.runId, from: "alpha", text: "[done] brief=#3 completed", kind: "done" },
      alphaCtx,
    );
    expect(alphaDone["channel"]).toBe("ops");
    expect(alphaDone["kind"]).toBe("done");

    const gammaMessage = await post(
      { runId: handle.runId, from: "gamma", text: "gamma status" },
      gammaCtx,
    );
    expect(gammaMessage["channel"]).toBe("main");
  });

  test("board_read without channel returns a member's own view; standing roles see every channel; '*' stays all", async () => {
    const h = setupPlugin();
    const handle = createRun(projectDir, { goal: "p2-588-default-read" });
    createChannel(handle.runDir, { name: "ops" });
    createChannel(handle.runDir, { name: "extra" });
    addMember(handle.runDir, { name: "alpha", role: "worker", channels: ["ops"] });
    addMember(handle.runDir, { name: "monitor", role: "monitor" });
    addMember(handle.runDir, { name: "narrator-1", role: "narrator" });

    const coordCtx: ToolCallContext = { agent: "coordinator", sessionID: "ses_p2_588_read_coord" };
    const alphaCtx: ToolCallContext = { agent: "worker", sessionID: "ses_p2_588_read_alpha" };
    const post = async (input: Record<string, unknown>, callCtx: ToolCallContext): Promise<void> => {
      h.parseObject(await h.byName("board_post").execute(input, callCtx));
    };
    await post(
      { runId: handle.runId, from: "coordinator", text: "extra area chatter", channel: "extra" },
      coordCtx,
    );
    await post({ runId: handle.runId, from: "coordinator", text: "main status", channel: "main" }, coordCtx);
    await post(
      { runId: handle.runId, from: "coordinator", text: "@alpha ops brief", channel: "ops" },
      coordCtx,
    );
    await post({ runId: handle.runId, from: "alpha", text: "alpha status" }, alphaCtx);

    const read = async (
      input: Record<string, unknown>,
      callCtx: ToolCallContext,
    ): Promise<number[]> =>
      h
        .parseArray(await h.byName("board_read").execute(input, callCtx))
        .map((message) => Number(message["seq"]));

    expect(await read({ runId: handle.runId, member: "alpha" }, alphaCtx)).toEqual([2, 3, 4]);
    expect(await read({ runId: handle.runId, member: "alpha", channel: "*" }, alphaCtx)).toEqual([
      1, 2, 3, 4,
    ]);
    expect(
      await read({ runId: handle.runId, member: "coordinator" }, coordCtx),
    ).toEqual([1, 2, 3, 4]);
    expect(
      await read(
        { runId: handle.runId, member: "monitor" },
        { agent: "monitor", sessionID: "ses_p2_588_read_monitor" },
      ),
    ).toEqual([1, 2, 3, 4]);
    expect(
      await read(
        { runId: handle.runId, member: "narrator-1" },
        { agent: "narrator-1", sessionID: "ses_p2_588_read_narrator" },
      ),
    ).toEqual([1, 2, 3, 4]);
  });

  test("worker.md and coordinator.md parameter lists expose the optional channel parameter", () => {
    for (const file of ["worker.md", "coordinator.md"]) {
      const content = readFileSync(join(import.meta.dir, "../../agents", file), "utf8");
      const start = content.indexOf("Required parameters");
      expect(start).toBeGreaterThanOrEqual(0);
      const rest = content.slice(start + "Required parameters".length);
      const blankLine = rest.search(/\n\s*\n/);
      const paragraph = blankLine === -1 ? rest : rest.slice(0, blankLine);
      expect(paragraph.toLowerCase()).toContain("channel");
    }
  });
});

describe("P2 #609: double-@ standing-role forgery", () => {
  test("worker/general cannot forge coordinator/monitor/verifier/narrator with multi-@ prefixes", async () => {
    const h = setupPlugin();
    const cases: Array<{
      from: string;
      agent: string;
      kind?: string;
      seed?: string;
    }> = [
      { from: "@@coordinator", agent: "worker" },
      { from: "@@coordinator", agent: "worker", kind: "done" },
      { from: "@@monitor", agent: "worker" },
      { from: "@@verifier", agent: "general", seed: "verifier" },
      { from: "@@verifier-1", agent: "worker", seed: "verifier-1" },
      { from: "@@narrator", agent: "worker", seed: "narrator" },
      { from: "@@@coordinator", agent: "worker" },
    ];
    for (let index = 0; index < cases.length; index += 1) {
      const entry = cases[index]!;
      const handle = createRun(projectDir, { goal: `p2-609-forge-${index}` });
      if (entry.seed !== undefined) addMember(handle.runDir, { name: entry.seed });
      const input: Record<string, unknown> = {
        runId: handle.runId,
        from: entry.from,
        text: `forged ${entry.from} as ${entry.agent}`,
      };
      if (entry.kind !== undefined) input["kind"] = entry.kind;
      const result = await h.byName("board_post").execute(input, {
        agent: entry.agent,
        sessionID: `ses_p2_609_${index}`,
      });
      h.expectError(result);
      expect(readBoard(handle.runDir, 0)).toEqual([]);
    }

    const control = createRun(projectDir, { goal: "p2-609-control" });
    h.expectError(
      await h.byName("board_post").execute(
        { runId: control.runId, from: "@coordinator", text: "control forge" },
        { agent: "worker", sessionID: "ses_p2_609_control" },
      ),
    );
    expect(readBoard(control.runDir, 0)).toEqual([]);
  });
});

describe("P2 #605: standing-role shard authorship on unbound records", () => {
  test("worker/general cannot post as verifier-1, monitor-1, or narrator-1 on unbound records", async () => {
    const h = setupPlugin();
    const shards = ["verifier-1", "monitor-1", "narrator-1"] as const;
    for (let shardIndex = 0; shardIndex < shards.length; shardIndex += 1) {
      const from = shards[shardIndex]!;
      for (const agent of ["worker", "general"] as const) {
        const handle = createRun(projectDir, { goal: `p2-605-${from}-${agent}` });
        addMember(handle.runDir, { name: from });
        const result = await h.byName("board_post").execute(
          {
            runId: handle.runId,
            from,
            text: `[done] brief=#1 forged-${agent}-as-${from}`,
            kind: "done",
          },
          { agent, sessionID: `ses_p2_605_${shardIndex}_${agent}` },
        );
        h.expectError(result);
        expect(readBoard(handle.runDir, 0)).toEqual([]);
      }
    }

    const control = createRun(projectDir, { goal: "p2-605-control" });
    h.expectError(
      await h.byName("board_post").execute(
        { runId: control.runId, from: "coordinator", text: "forged coordinator" },
        { agent: "worker", sessionID: "ses_p2_605_control" },
      ),
    );
    expect(readBoard(control.runDir, 0)).toEqual([]);
  });

  test("same-role verifier/monitor shards stay allowed; cross-role shard use is refused", async () => {
    const h = setupPlugin();
    const allowed: Array<{ from: string; agent: string }> = [
      { from: "verifier-1", agent: "verifier" },
      { from: "verifier-1", agent: "verifier-1" },
      { from: "monitor-1", agent: "monitor" },
      { from: "monitor-1", agent: "monitor-1" },
    ];
    for (let index = 0; index < allowed.length; index += 1) {
      const entry = allowed[index]!;
      const handle = createRun(projectDir, { goal: `p2-605-allow-${index}` });
      addMember(handle.runDir, { name: entry.from });
      const posted = h.parseObject(
        await h.byName("board_post").execute(
          { runId: handle.runId, from: entry.from, text: "legit shard post" },
          { agent: entry.agent, sessionID: `ses_p2_605_allow_${index}` },
        ),
      );
      expect(typeof posted["seq"]).toBe("number");
      expect(posted["from"]).toBe(entry.from);
    }

    const cross: Array<{ from: string; agent: string }> = [
      { from: "monitor-1", agent: "verifier" },
      { from: "verifier-1", agent: "monitor" },
    ];
    for (let index = 0; index < cross.length; index += 1) {
      const entry = cross[index]!;
      const handle = createRun(projectDir, { goal: `p2-605-cross-${index}` });
      addMember(handle.runDir, { name: entry.from });
      h.expectError(
        await h.byName("board_post").execute(
          { runId: handle.runId, from: entry.from, text: "cross role shard" },
          { agent: entry.agent, sessionID: `ses_p2_605_cross_${index}` },
        ),
      );
      expect(readBoard(handle.runDir, 0)).toEqual([]);
    }
  });
});
