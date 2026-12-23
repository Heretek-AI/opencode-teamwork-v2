import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main, type CliIO } from "../../src/cli/index.ts";
import {
  createRun,
  getMember,
  listMembers,
  loadRun,
  readBoard,
} from "../../src/core/index.ts";
import type { PluginContext, ToolDefinition, ToolResult } from "../../src/plugin/index.ts";

// Isolate the shared store/config before importing the plugin, mirroring
// tests/unit/plugin.test.ts. CLI tests pass the same env through CliIO.
const previousXdgData = process.env["XDG_DATA_HOME"];
const previousXdgConfig = process.env["XDG_CONFIG_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "tw-p3-cli-run-ops-xdg-"));
const configDir = mkdtempSync(join(tmpdir(), "tw-p3-cli-run-ops-config-"));
process.env["XDG_DATA_HOME"] = xdgDir;
process.env["XDG_CONFIG_HOME"] = configDir;

const pluginModule = await import("../../src/plugin/index.ts");
const plugin = pluginModule.default;

afterAll(() => {
  if (previousXdgData === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdgData;
  if (previousXdgConfig === undefined) delete process.env["XDG_CONFIG_HOME"];
  else process.env["XDG_CONFIG_HOME"] = previousXdgConfig;
  rmSync(xdgDir, { recursive: true, force: true });
  rmSync(configDir, { recursive: true, force: true });
});

function captureIO(extra: CliIO = {}): { io: CliIO; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { stdout: (line) => out.push(line), stderr: (line) => err.push(line), ...extra }, out, err };
}

function cliEnv(): Record<string, string | undefined> {
  return { ...process.env, XDG_DATA_HOME: xdgDir, XDG_CONFIG_HOME: configDir };
}

function makeProject(tag: string): string {
  return mkdtempSync(join(tmpdir(), `tw-p3-cli-run-ops-${tag}-`));
}

interface PluginHarness {
  tools: ToolDefinition[];
  promptTexts: Map<string, string>;
  cleanup: () => string[];
}

let fakeSessionCounter = 0;

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function setupPlugin(projectDir: string): PluginHarness {
  const tools: ToolDefinition[] = [];
  const promptTexts = new Map<string, string>();
  const session: Record<string, (arg?: unknown) => Promise<unknown>> = {
    create: async (arg?: unknown) => {
      fakeSessionCounter += 1;
      const input = asRecord(arg);
      const id = `ses_p3_${fakeSessionCounter}`;
      return { id, agent: input["agent"], location: input["location"] };
    },
    prompt: async (arg?: unknown) => {
      const input = asRecord(arg);
      const sessionID = String(input["sessionID"] ?? "");
      promptTexts.set(sessionID, typeof input["text"] === "string" ? input["text"] : "");
      return { id: `msg_${sessionID}`, sessionID };
    },
    get: async (arg?: unknown) => {
      const input = asRecord(arg);
      return {
        id: String(input["sessionID"] ?? ""),
        model: { id: "m", providerID: "p" },
      };
    },
    context: async () => [],
    wait: async () => ({}),
    interrupt: async () => ({ interrupted: true }),
    remove: async () => ({}),
  };
  const model: Record<string, (arg?: unknown) => Promise<unknown>> = {
    list: async () => ({ data: [] }),
    default: async () => ({ data: { id: "m", providerID: "p" } }),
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
    session,
    model,
  };
  const cleanup = plugin.setup(ctx);
  return { tools, promptTexts, cleanup };
}

function toolByName(tools: ToolDefinition[], name: string): ToolDefinition {
  const tool = tools.find((candidate) => candidate.name === name);
  if (tool === undefined) throw new Error(`tool missing: ${name}`);
  return tool;
}

function resultText(result: ToolResult): string {
  return result.content.map((item) => item.text).join("\n");
}

describe("P3 cli-run-ops regressions (#547 #546 #593 #592 #648)", () => {
  test("#547 kill fails closed on a missing board.jsonl with no member mutation", async () => {
    const projectDir = makeProject("547-kill");
    try {
      const handle = createRun(projectDir, { goal: "#547 kill missing board", xdgDataHome: xdgDir });
      rmSync(join(handle.runDir, "board.jsonl"));

      const kill = captureIO({ env: cliEnv(), projectDir });
      expect(await main(["kill", handle.runId, "coordinator"], kill.io)).toBe(1);
      const err = kill.err.join("\n");
      expect(err).toMatch(/^ERROR:/m);
      expect(err.toLowerCase()).toContain("board");
      expect(getMember(handle.runDir, "coordinator", { xdgDataHome: xdgDir }).state).toBe("waiting");
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  test("#547 tiers fails closed on a missing board.jsonl with no run.json mutation", async () => {
    const projectDir = makeProject("547-tiers");
    try {
      const handle = createRun(projectDir, { goal: "#547 tiers missing board", xdgDataHome: xdgDir });
      rmSync(join(handle.runDir, "board.jsonl"));

      const tiers = captureIO({ env: cliEnv(), projectDir });
      expect(await main(["tiers", handle.runId, "fast", "p/m"], tiers.io)).toBe(1);
      const err = tiers.err.join("\n");
      expect(err).toMatch(/^ERROR:/m);
      expect(err.toLowerCase()).toContain("board");
      expect(loadRun(handle.runDir, { xdgDataHome: xdgDir }).workflowTiers ?? {}).toEqual({});
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  test("#546 add fails closed on a corrupt run.json and writes no member", async () => {
    const projectDir = makeProject("546-add");
    try {
      const handle = createRun(projectDir, { goal: "#546 add corrupt run", xdgDataHome: xdgDir });
      writeFileSync(join(handle.runDir, "run.json"), "{broken");

      const add = captureIO({ env: cliEnv(), projectDir });
      expect(await main(["add", handle.runId, "beta"], add.io)).toBe(1);
      const err = add.err.join("\n");
      expect(err).toMatch(/^ERROR:/m);
      expect(err).toContain("invalid JSON");
      expect(
        listMembers(handle.runDir, { xdgDataHome: xdgDir }).map((member) => member.name),
      ).not.toContain("beta");
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  test("#593 CLI monitor and plugin monitor_wait agree on legacy @Coordinator done author", async () => {
    const projectDir = makeProject("593-monitor-parity");
    try {
      const handle = createRun(projectDir, { goal: "#593 legacy @Coordinator done", xdgDataHome: xdgDir });
      writeFileSync(
        join(handle.runDir, "board.jsonl"),
        `${JSON.stringify({
          seq: 1,
          from: "@Coordinator",
          text: "[done] all done",
          mentions: [],
          channel: "main",
          channels: [],
          kind: "done",
        })}\n`,
      );

      const harness = setupPlugin(projectDir);
      try {
        const waitResult = await toolByName(harness.tools, "monitor_wait").execute(
          { runId: handle.runId, timeoutMs: 0 },
          { agent: "monitor", sessionID: "ses_p3_monitor_593" },
        );
        const waitText = resultText(waitResult);
        expect(waitText.startsWith("ERROR:")).toBe(false);
        const outcome = JSON.parse(waitText) as { outcome: string; reason?: string };
        expect(outcome.outcome).toBe("dormant");
        expect(outcome.reason).toBe("done");

        const monitor = captureIO({ env: cliEnv(), projectDir });
        expect(await main(["monitor", handle.runId], monitor.io)).toBe(0);
        expect(monitor.out).toEqual(["stall: none"]);
        expect(monitor.err).toEqual([]);
      } finally {
        harness.cleanup();
      }
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  test("#592 CLI add --brief then swarm_add resume reuses the existing brief post", async () => {
    const projectDir = makeProject("592-brief-reuse");
    try {
      const handle = createRun(projectDir, { goal: "#592 brief reuse", xdgDataHome: xdgDir });
      const add = captureIO({ env: cliEnv(), projectDir });
      expect(await main(["add", handle.runId, "w14", "--brief", "do work"], add.io)).toBe(4);
      expect(add.out[0]).toContain("added-unbound w14");

      const initialBoard = readBoard(handle.runDir, 0, { xdgDataHome: xdgDir });
      expect(initialBoard.map((message) => `${message.from}: ${message.text}`)).toEqual([
        "coordinator: @w14 do work",
      ]);
      expect(getMember(handle.runDir, "w14", { xdgDataHome: xdgDir }).sessionID).toBeNull();

      const harness = setupPlugin(projectDir);
      try {
        const result = await toolByName(harness.tools, "swarm_add").execute(
          { runId: handle.runId, name: "w14", brief: "do work" },
          { agent: "coordinator", sessionID: "ses_p3_coord_592" },
        );
        const text = resultText(result);
        expect(text.startsWith("ERROR:")).toBe(false);
        const parsed = JSON.parse(text) as { members?: Array<Record<string, unknown>> };
        const member = parsed.members?.[0];
        expect(member?.["createdSeq"]).toBe(1);

        const board = readBoard(handle.runDir, 0, { xdgDataHome: xdgDir });
        expect(board.map((message) => `${message.from}: ${message.text}`)).toEqual([
          "coordinator: @w14 do work",
        ]);

        const bound = getMember(handle.runDir, "w14", { xdgDataHome: xdgDir });
        expect(bound.sessionID).not.toBeNull();
        expect(harness.promptTexts.get(bound.sessionID ?? "") ?? "").toContain("briefSeq: 1");
      } finally {
        harness.cleanup();
      }
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  test("#648 CLI status strips all leading @ from legacy done authors in incompleteMembers", async () => {
    const projectDir = makeProject("648-status-at");
    try {
      for (const author of ["alice", "@@alice"] as const) {
        const handle = createRun(projectDir, {
          goal: `#648 status ${author}`,
          xdgDataHome: xdgDir,
        });
        writeFileSync(
          join(handle.runDir, "board.jsonl"),
          `${JSON.stringify({
            seq: 1,
            from: "coordinator",
            text: "@alice brief one",
            mentions: ["alice"],
            kind: "message",
          })}\n${JSON.stringify({
            seq: 2,
            from: author,
            text: "@coordinator [done] brief=#1",
            kind: "done",
          })}\n`,
        );

        const status = captureIO({ env: cliEnv(), projectDir });
        expect(await main(["status"], status.io)).toBe(0);
        const line = status.out.find((candidate) => candidate.startsWith(`${handle.runId} `));
        expect(line).toBeDefined();
        expect(line).toContain("messages=2 incomplete=none");
        expect(line).not.toContain("incomplete=alice");
      }
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  });
});
