import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addMember,
  appendBoardMessage,
  createRun,
  isAllChannelMember,
  loadMembers,
  readBoard,
} from "../../src/core/index.ts";
import plugin from "../../src/plugin/index.ts";

interface ToolLike {
  name: string;
  execute(
    input: unknown,
    callCtx: unknown,
  ): Promise<{ content: Array<{ type: string; text: string }> }>;
}

async function setupPluginTools(projectDir: string): Promise<{
  tools: Map<string, ToolLike>;
  cleanup: () => Promise<void>;
}> {
  const tools = new Map<string, ToolLike>();
  const dispose = await plugin.setup({
    location: {
      directory: projectDir,
      project: { id: "p-narrator-test", directory: projectDir, canonical: projectDir },
    },
    app: { name: "cli", version: "2.6.7", channel: "stable" },
    tool: {
      transform: async (fn: (editor: { namespace: () => void; add: (t: ToolLike) => void }) => void) => {
        fn({
          namespace: () => undefined,
          add: (tool: ToolLike) => {
            tools.set(tool.name, tool);
          },
        });
        return { dispose: () => undefined };
      },
      hook: async () => ({ dispose: () => undefined }),
    },
    permission: { hook: async () => ({ dispose: () => undefined }) },
    storage: { get: async () => undefined, set: async () => undefined },
    session: {},
    model: { list: async () => ({ data: [] }), default: async () => undefined },
  } as never);
  return {
    tools,
    cleanup: async () => {
      if (typeof dispose === "function") await dispose();
    },
  };
}

function makeCallCtx(sessionID: string, agent: string, id: string) {
  return {
    sessionID,
    agent,
    messageID: `msg-${id}`,
    id: `call-${id}`,
    tool: {},
    progress: () => undefined,
    signal: new AbortController().signal,
  };
}

function withTempWorkspace(fn: (ctx: { proj: string; xdg: string; prevXdg: string | undefined }) => Promise<void> | void) {
  return async () => {
    const tmp = mkdtempSync(join(tmpdir(), "tw-p2-narrator-"));
    const proj = join(tmp, "proj");
    const xdg = join(tmp, "xdg");
    mkdirSync(proj, { recursive: true });
    mkdirSync(xdg, { recursive: true });
    const prevXdg = process.env.XDG_DATA_HOME;
    process.env.XDG_DATA_HOME = xdg;
    try {
      await fn({ proj, xdg, prevXdg });
    } finally {
      if (prevXdg === undefined) {
        delete process.env.XDG_DATA_HOME;
      } else {
        process.env.XDG_DATA_HOME = prevXdg;
      }
      rmSync(tmp, { recursive: true, force: true });
    }
  };
}

describe("#937 narrator files-only refusal by member role", () => {
  test(
    "core appendBoardMessage refuses role='narrator' regardless of member name",
    withTempWorkspace(({ proj }) => {
      const run = createRun(proj, { goal: "narrator role check core" });
      const scribe = addMember(run.runDir, { name: "scribe", role: "narrator" });
      const chronicler = addMember(run.runDir, { name: "chronicler", role: "narrator" });
      const narratorShard = addMember(run.runDir, { name: "narrator-1", role: "narrator" });
      const worker = addMember(run.runDir, { name: "worker-1", role: "worker" });

      expect(isAllChannelMember(scribe)).toBe(true);
      expect(isAllChannelMember(chronicler)).toBe(true);
      expect(isAllChannelMember(narratorShard)).toBe(true);

      expect(() => appendBoardMessage(run.runDir, { from: "scribe", text: "from-core" })).toThrow(
        /narrator is files-only/i,
      );
      expect(() => appendBoardMessage(run.runDir, { from: "chronicler", text: "from-core-2" })).toThrow(
        /narrator is files-only/i,
      );
      expect(() => appendBoardMessage(run.runDir, { from: "narrator-1", text: "from-shard" })).toThrow(
        /narrator is files-only/i,
      );
      expect(readBoard(run.runDir)).toHaveLength(0);

      // Control: non-narrator member still posts normally.
      const msg = appendBoardMessage(run.runDir, { from: worker.name, text: "hello" });
      expect(msg.seq).toBe(1);
      expect(msg.from).toBe("worker-1");
    }),
  );

  test(
    "CLI post refuses role='narrator' regardless of member name",
    withTempWorkspace(({ proj, xdg }) => {
      const run = createRun(proj, { goal: "narrator role check cli" });
      addMember(run.runDir, { name: "scribe", role: "narrator" });
      addMember(run.runDir, { name: "worker-1", role: "worker" });

      const denied = Bun.spawnSync(
        ["bun", "run", "src/cli/index.ts", "post", run.runId, "scribe", "from-cli", "--project", proj],
        { env: { ...process.env, XDG_DATA_HOME: xdg } },
      );
      expect(denied.exitCode).not.toBe(0);
      expect(denied.stderr.toString()).toMatch(/narrator is files-only/i);
      expect(readBoard(run.runDir)).toHaveLength(0);

      // Control: worker-1 posts normally via CLI.
      const allowed = Bun.spawnSync(
        ["bun", "run", "src/cli/index.ts", "post", run.runId, "worker-1", "cli-ok", "--project", proj],
        { env: { ...process.env, XDG_DATA_HOME: xdg } },
      );
      expect(allowed.exitCode).toBe(0);
      expect(allowed.stdout.toString().trim()).toBe("#1 worker-1: cli-ok");
    }),
  );

  test(
    "plugin board_post and board_wait refuse role='narrator' without first-touch binding",
    withTempWorkspace(async ({ proj }) => {
      const run = createRun(proj, { goal: "narrator role check plugin" });
      addMember(run.runDir, { name: "scribe", role: "narrator" });
      addMember(run.runDir, { name: "chronicler", role: "narrator" });
      addMember(run.runDir, { name: "worker-1", role: "worker" });

      const { tools, cleanup } = await setupPluginTools(proj);
      try {
        const boardPost = tools.get("board_post");
        const boardWait = tools.get("board_wait");
        expect(boardPost).toBeDefined();
        expect(boardWait).toBeDefined();

        const postScribe = await boardPost!.execute(
          { runId: run.runId, from: "scribe", text: "from-plugin" },
          makeCallCtx("sess-scribe-post", "worker", "1"),
        );
        expect(postScribe.content[0]?.text ?? "").toMatch(/^ERROR:.*narrator is files-only/i);

        const postDoneScribe = await boardPost!.execute(
          { runId: run.runId, from: "scribe", text: "done-plugin", kind: "done" },
          makeCallCtx("sess-scribe-done", "worker", "2"),
        );
        expect(postDoneScribe.content[0]?.text ?? "").toMatch(/^ERROR:.*narrator is files-only/i);

        const postChronicler = await boardPost!.execute(
          { runId: run.runId, from: "chronicler", text: "from-chronicler" },
          makeCallCtx("sess-chronicler-post", "worker", "3"),
        );
        expect(postChronicler.content[0]?.text ?? "").toMatch(/^ERROR:.*narrator is files-only/i);

        const waitScribe = await boardWait!.execute(
          { runId: run.runId, member: "scribe", sinceSeq: 0, timeoutMs: 0 },
          makeCallCtx("sess-scribe-wait", "worker", "4"),
        );
        expect(waitScribe.content[0]?.text ?? "").toMatch(/^ERROR:.*narrator is files-only/i);

        const waitChronicler = await boardWait!.execute(
          { runId: run.runId, member: "chronicler", sinceSeq: 0, timeoutMs: 0 },
          makeCallCtx("sess-chronicler-wait", "worker", "5"),
        );
        expect(waitChronicler.content[0]?.text ?? "").toMatch(/^ERROR:.*narrator is files-only/i);

        // Neither narrator member should have been posted to the board or first-touch bound.
        expect(readBoard(run.runDir)).toHaveLength(0);
        const members = loadMembers(run.runDir).members;
        expect(members.find((m) => m.name === "scribe")?.sessionID).toBeNull();
        expect(members.find((m) => m.name === "chronicler")?.sessionID).toBeNull();

        // Control: worker-1 can still board_post and board_wait normally.
        const workerPost = await boardPost!.execute(
          { runId: run.runId, from: "worker-1", text: "worker-ok" },
          makeCallCtx("sess-worker-1", "worker", "6"),
        );
        expect(workerPost.content[0]?.text ?? "").toContain('"from":"worker-1"');

        const workerWait = await boardWait!.execute(
          { runId: run.runId, member: "worker-1", sinceSeq: 1, timeoutMs: 0 },
          makeCallCtx("sess-worker-1", "worker", "7"),
        );
        expect(workerWait.content[0]?.text ?? "").toContain('"outcome":"timeout"');
      } finally {
        await cleanup();
      }
    }),
  );
});
