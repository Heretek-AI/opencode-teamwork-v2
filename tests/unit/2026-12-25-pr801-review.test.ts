import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import * as core from "../../src/core/index.ts";
import plugin from "../../src/plugin/index.ts";
import { hasEmptyCatch, hasFocusedOrSkippedTest } from "../../scripts/lint.mjs";
import { isDirectRunPath, normalizeBuiltinSpecifierText } from "../../scripts/build.mjs";

const repoRoot = resolve(import.meta.dir, "..", "..");
const tempRoots: string[] = [];

function mkTemp(label: string): string {
  const root = mkdtempSync(join(tmpdir(), `teamwork-pr801-review-${label}-`));
  tempRoots.push(root);
  return root;
}

function cleanTempRoots(): void {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
}

afterAll(cleanTempRoots);

function git(cwd: string, args: readonly string[]): string {
  const r = spawnSync("git", [...args], { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return String(r.stdout ?? "").trim();
}

interface GitBase {
  root: string;
  xdg: string;
  project: string;
  opts: { dataDir: string };
}

function gitBase(label: string): GitBase {
  const root = mkTemp("core-" + label);
  const xdg = join(root, "xdg");
  const project = join(root, "proj");
  mkdirSync(xdg, { recursive: true });
  mkdirSync(project, { recursive: true });
  git(project, ["init", "-q", "-b", "main", "."]);
  git(project, ["config", "user.email", "t@example.com"]);
  git(project, ["config", "user.name", "T"]);
  writeFileSync(join(project, "seed.txt"), "seed\n");
  git(project, ["add", "seed.txt"]);
  git(project, ["-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-qm", "seed"]);
  return { root, xdg, project, opts: { dataDir: xdg } };
}

function toolText(result: { content: Array<{ text: string }> }): string {
  return result.content.map((item) => item.text).join("\n");
}

function pluginTools(project: string): {
  tools: Array<{ name: string; execute: (input: unknown, ctx: unknown) => Promise<{ content: Array<{ text: string }> }> }>;
  cleanup: () => void;
  createdSessions: string[];
} {
  const tools: Array<{
    name: string;
    execute: (input: unknown, ctx: unknown) => Promise<{ content: Array<{ text: string }> }>;
  }> = [];
  const createdSessions: string[] = [];
  let sequence = 0;
  let created = 0;
  const host = {
    location: { directory: project },
    tool: {
      transform: (
        fn: (editor: { namespace: () => void; add: (tool: unknown) => void }) => void,
      ) => fn({ namespace: () => {}, add: (tool: unknown) => tools.push(tool as (typeof tools)[number]) }),
      execute: { before: () => {} },
    },
    permission: { hook: () => {} },
    log: { info: () => {}, debug: () => {}, warn: () => {}, error: () => {} },
    session: {
      create: async () => {
        created += 1;
        sequence += 1;
        const id = `ses_review_${sequence}`;
        createdSessions.push(id);
        return { id, agent: "worker" };
      },
      prompt: async () => ({}),
      get: async (arg: { sessionID?: string }) => ({
        id: arg.sessionID ?? "ses",
        agent: "worker",
        model: { id: "m", providerID: "p" },
        tokens: {},
        outcome: "succeeded",
        time: { idle: 1 },
      }),
      context: async () => [],
      wait: async () => ({}),
      interrupt: async () => ({ interrupted: true }),
      remove: async () => ({}),
      switchModel: async () => ({}),
    },
    model: {
      list: async () => ({ data: [{ id: "m", providerID: "p", variants: [] }] }),
      default: async () => ({ data: { id: "m", providerID: "p" } }),
    },
  };
  const cleanup = plugin.setup(host);
  return { tools, cleanup: () => void cleanup(), createdSessions };
}

describe("PR #801 review — build/lint scanner fixes", () => {
  test("build scanner treats `of` as keyword only in for headers and preserves regex context through call fast paths and object braces", () => {
    expect(
      normalizeBuiltinSpecifierText('const of = 1; const q = of / require("fs") / 2;'),
    ).toBe('const of = 1; const q = of / require("node:fs") / 2;');
    expect(
      normalizeBuiltinSpecifierText('if (require("fs")) /require?.("os")/.test(x);'),
    ).toBe('if (require("node:fs")) /require?.("os")/.test(x);');
    expect(
      normalizeBuiltinSpecifierText('const q = {} / require("fs") / 2;'),
    ).toBe('const q = {} / require("node:fs") / 2;');
  });

  test("build direct-run guard resolves a symlinked entry path", () => {
    const root = mkTemp("build-link");
    const real = join(repoRoot, "scripts", "build.mjs");
    const link = join(root, "build-link.mjs");
    symlinkSync(real, link);
    expect(isDirectRunPath(link, pathToFileURL(real).href)).toBe(true);
    expect(isDirectRunPath(join(root, "other.mjs"), pathToFileURL(real).href)).toBe(false);
  });

  test("lint noop handler alias keeps source-binding checks through grouping parens", () => {
    expect(
      hasEmptyCatch(
        "function noop() {}\nfunction attach(noop, p) { const handler = (noop); p.catch(handler); }",
      ),
    ).toBe(false);
    expect(hasEmptyCatch("function noop() {}\nconst handler = (noop); p.catch(handler);")).toBe(true);
  });

  test("lint testish alias tracking preserves TypeScript assertion suffixes", () => {
    expect(
      hasFocusedOrSkippedTest(
        'import { test } from "bun:test";\nconst t = test as typeof test;\nconst focused = t.only;\nfocused("focused", () => {});',
      ),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest(
        'import { test } from "bun:test";\nconst { only: focused } = test as typeof test;\nfocused("focused", () => {});',
      ),
    ).toBe(true);
  });

  test("lint skipped-callable aliases ignore property names but still catch direct calls", () => {
    expect(
      hasFocusedOrSkippedTest('import { xtest as run } from "bun:test";\nworker.run();'),
    ).toBe(false);
    expect(
      hasFocusedOrSkippedTest('import { xtest as run } from "bun:test";\nrun("skipped", () => {});'),
    ).toBe(true);
  });
});

describe("PR #801 review — trace redaction performance", () => {
  test("pattern lists stay linear on hyphen-heavy non-credential input", () => {
    const script = join(repoRoot, ".audit-traces", "bin", "trace-agy.sh");
    const probe = [
      "import re, time",
      `s = open(${JSON.stringify(script)}).read()`,
      "blocks = re.findall(r'(patterns|_argv_patterns|_redact_patterns) = \\[(.*?)\\n\\]', s, re.S)",
      "assert len(blocks) == 3, len(blocks)",
      "total = 0.0",
      "for name, body in blocks:",
      "    ns = {}",
      "    exec(f'{name}=[{body}\\n]', ns)",
      "    text = '1-' * 1200",
      "    start = time.perf_counter()",
      "    for pat, repl in ns[name]:",
      "        text = re.sub(pat, repl, text)",
      "    total += time.perf_counter() - start",
      "print(total)",
    ].join("\n");
    const r = spawnSync("python3", ["-c", probe], { encoding: "utf8", timeout: 30_000 });
    expect(r.status, r.stderr).toBe(0);
    const elapsed = Number(String(r.stdout).trim());
    expect(Number.isFinite(elapsed)).toBe(true);
    expect(elapsed).toBeLessThan(1.0);
  });
});

describe("PR #801 review — core integrity fixes", () => {
  test("whole-board prevalidation lets an invalid unterminated UTF-8 tail reach torn-tail truncation recovery", () => {
    const base = gitBase("torn-tail");
    const run = core.createRun(base.project, { goal: "torn tail", ...base.opts });
    core.appendBoardMessage(run.runDir, { from: "coordinator", text: "one" }, base.opts);
    const boardPath = join(run.runDir, "board.jsonl");
    writeFileSync(
      boardPath,
      Buffer.concat([readFileSync(boardPath), Buffer.from("{bad"), Buffer.from([0xc3])]),
    );
    const next = core.appendBoardMessage(run.runDir, { from: "coordinator", text: "two" }, base.opts);
    expect(next.seq).toBe(2);
    expect(core.readBoard(run.runDir, 0, base.opts).map((m) => m.text)).toEqual(["one", "two"]);
  });

  test("git config safety survey accepts valueless records (implicit booleans) and still surveys filters", () => {
    const base = gitBase("valueless-config");
    appendFileSync(
      join(base.project, ".git", "config"),
      "[fetch]\n\tprune\n[filter \"evil\"]\n\trequired\n",
    );
    const run = core.createRun(base.project, { goal: "valueless config", ...base.opts });
    expect(run.runId).toMatch(/^run-/);
  });

  test("unclosed sparse glob character classes stay linear on large patterns", () => {
    const base = gitBase("sparse-class");
    git(base.project, ["config", "core.sparseCheckout", "true"]);
    writeFileSync(
      join(base.project, ".git", "info", "sparse-checkout"),
      `${"[".repeat(100_000)}\n`,
    );
    rmSync(join(base.project, "seed.txt"));
    git(base.project, ["update-index", "--skip-worktree", "seed.txt"]);
    const run = core.createRun(base.project, { goal: "sparse class", ...base.opts });
    core.addMember(
      run.runDir,
      { name: "alice", role: "worker", parentMember: "coordinator", workspace: { mode: "inherit" } },
      base.opts,
    );
    const refreshed = core.refreshMemberWorkspace(run.runDir, "alice", base.opts);
    expect(refreshed.dirty).toBe(false);
  }, 30_000);

  test("removeAddedMember rolls back only the unchanged created record and preserves concurrent registry changes", () => {
    const base = gitBase("rollback");
    const run = core.createRun(base.project, { goal: "rollback", ...base.opts });
    const alice = core.addMember(
      run.runDir,
      { name: "alice", role: "worker", parentMember: "coordinator", workspace: { mode: "inherit" } },
      base.opts,
    );
    core.addMember(
      run.runDir,
      { name: "other", role: "worker", parentMember: "coordinator", workspace: { mode: "inherit" } },
      base.opts,
    );
    expect(core.removeAddedMember(run.runDir, alice, base.opts)).toBe(true);
    const names = core.listMembers(run.runDir, base.opts).map((member) => member.name);
    expect(names).toContain("other");
    expect(names).not.toContain("alice");

    const bob = core.addMember(
      run.runDir,
      { name: "bob", role: "worker", parentMember: "coordinator", workspace: { mode: "inherit" } },
      base.opts,
    );
    core.updateMember(run.runDir, "bob", { state: "working" }, base.opts);
    expect(() => core.removeAddedMember(run.runDir, bob, base.opts)).toThrow(/registry record changed/);
    expect(core.listMembers(run.runDir, base.opts).some((member) => member.name === "bob")).toBe(true);
  });
});

describe("PR #801 review — plugin persisted-byte preflights and target-run binding", () => {
  test("board_post/swarm_title/swarm_add/swarm_channel reject persisted-JSON byte overflow before side effects", async () => {
    const previousXdg = process.env["XDG_DATA_HOME"];
    const base = gitBase("plugin-preflight");
    process.env["XDG_DATA_HOME"] = base.xdg;
    const fx = pluginTools(base.project);
    try {
      const run = core.createRun(base.project, { goal: "preflight", ...base.opts });
      core.addMember(
        run.runDir,
        { name: "alice", role: "worker", parentMember: "coordinator", workspace: { mode: "inherit" } },
        base.opts,
      );
      const tool = (name: string) => {
        const found = fx.tools.find((entry) => entry.name === name);
        if (found === undefined) throw new Error(`missing tool ${name}`);
        return found;
      };
      const quotes = '"'.repeat(40_000);

      const post = await tool("board_post").execute(
        { runId: run.runId, from: "alice", text: quotes },
        { agent: "worker", sessionID: "ses_alice_first" },
      );
      expect(toolText(post)).toContain("persisted JSON string bytes");
      const alice = core.getMember(run.runDir, "alice", base.opts);
      expect(alice.sessionID).toBeNull();
      expect(core.readBoard(run.runDir, 0, base.opts)).toEqual([]);

      const title = await tool("swarm_title").execute(
        { runId: run.runId, title: quotes },
        { agent: "coordinator", sessionID: "ses_coord" },
      );
      expect(toolText(title)).toContain("persisted JSON string bytes");
      expect(core.loadRun(run.runDir, base.opts).title).toBeUndefined();

      const added = await tool("swarm_add").execute(
        { runId: run.runId, name: "bob", brief: quotes },
        { agent: "coordinator", sessionID: "ses_coord" },
      );
      expect(toolText(added)).toContain("persisted JSON string bytes");
      expect(fx.createdSessions).toEqual([]);
      expect(core.listMembers(run.runDir, base.opts).some((member) => member.name === "bob")).toBe(false);

      const channel = await tool("swarm_channel").execute(
        { runId: run.runId, op: "create", name: "ops", topic: '"'.repeat(600) },
        { agent: "coordinator", sessionID: "ses_coord" },
      );
      expect(toolText(channel)).toContain("persisted JSON string bytes");
      expect(core.loadMembers(run.runDir, base.opts).channels.map((c) => c.name)).toEqual(["main"]);
    } finally {
      fx.cleanup();
      if (previousXdg === undefined) delete process.env["XDG_DATA_HOME"];
      else process.env["XDG_DATA_HOME"] = previousXdg;
    }
  });

  test("swarm_channel unsubscribe/subscribe uses target-run binding, not a same-named member bound in another run", async () => {
    const previousXdg = process.env["XDG_DATA_HOME"];
    const base = gitBase("plugin-bindings");
    process.env["XDG_DATA_HOME"] = base.xdg;
    const fx = pluginTools(base.project);
    try {
      const runA = core.createRun(base.project, { goal: "A", ...base.opts });
      const runB = core.createRun(base.project, { goal: "B", ...base.opts });
      for (const run of [runA, runB]) {
        core.addMember(
          run.runDir,
          { name: "alice", role: "worker", parentMember: "coordinator", workspace: { mode: "inherit" } },
          base.opts,
        );
        core.createChannel(run.runDir, { name: "ops", creator: "coordinator" }, base.opts);
      }
      core.bindMemberSession(runA.runDir, "alice", "ses_alice_A", "worker", base.opts);
      core.bindMemberSession(runB.runDir, "alice", "ses_alice_B", "worker", base.opts);
      core.subscribeMember(runB.runDir, "alice", "ops", base.opts);

      const channelTool = fx.tools.find((entry) => entry.name === "swarm_channel");
      if (channelTool === undefined) throw new Error("missing swarm_channel");
      const crossRun = await channelTool.execute(
        { runId: runB.runId, op: "unsubscribe", name: "ops", member: "alice" },
        { agent: "worker", sessionID: "ses_alice_A" },
      );
      expect(toolText(crossRun)).toContain("ERROR: swarm_channel unsubscribe denied");
      const stillSubscribed = core
        .getMember(runB.runDir, "alice", base.opts)
        .channels.includes("ops");
      expect(stillSubscribed).toBe(true);

      const ownRun = await channelTool.execute(
        { runId: runB.runId, op: "unsubscribe", name: "ops", member: "alice" },
        { agent: "worker", sessionID: "ses_alice_B" },
      );
      expect(toolText(ownRun)).toContain('"op":"unsubscribe"');
      expect(core.getMember(runB.runDir, "alice", base.opts).channels).toEqual([]);
    } finally {
      fx.cleanup();
      if (previousXdg === undefined) delete process.env["XDG_DATA_HOME"];
      else process.env["XDG_DATA_HOME"] = previousXdg;
    }
  });
});
