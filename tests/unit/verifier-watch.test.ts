import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HookHandler, ToolDefinition } from "../../src/plugin/index.ts";
import { addMember, changedFiles, createRun, mentionsFromText, readBoard, readWorktree } from "../../src/core/index.ts";

/** A verifier's report names the files that changed during its check. */

const previousXdg = process.env["XDG_DATA_HOME"];
const root = realpathSync.native(mkdtempSync(join(tmpdir(), "verifier-watch-")));
process.env["XDG_DATA_HOME"] = join(root, "xdg");
const plugin = (await import("../../src/plugin/index.ts")).default;
const open: Array<() => unknown> = [];
type Json = Record<string, unknown>;
let counter = 0;
let project = "";

const git = (...args: string[]): void => {
  const done = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: project });
  if (done.exitCode !== 0) throw new Error(done.stderr.toString());
};
const write = (name: string, text: string, dir = project): void => writeFileSync(join(dir, name), text);

beforeEach(() => {
  project = join(root, `project-${(counter += 1)}`);
  mkdirSync(project);
  git("init", "-q");
  write(".gitignore", "coverage.txt\n");
  write("a.ts", "a\n");
  write("b.ts", "b\n");
  git("add", ".");
  git("commit", "-qm", "one");
});

afterAll(() => {
  for (const close of open) close();
  if (previousXdg === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdg;
  rmSync(root, { recursive: true, force: true });
});

function swarm() {
  const tools = new Map<string, ToolDefinition>();
  const permission: HookHandler[] = [];
  const ctx = {
    location: { directory: project },
    tool: {
      transform: (fn: (editor: unknown) => void) => fn({ namespace: () => {}, add: (tool: ToolDefinition) => tools.set(tool.name, tool) }),
      hook: () => ({ dispose: () => {} }),
    },
    permission: { hook: (_name: string, handler: HookHandler) => (permission.push(handler), { dispose: () => {} }) },
    log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  };
  open.push(plugin.setup(ctx as never));
  const run = createRun(project, { goal: "check" });
  const member = (name: string, role: string, extra: Json = {}): string => {
    const sessionID = `ses_${name}_${counter}`;
    addMember(run.runDir, { name, role, sessionID, agent: role, ...extra } as never);
    return sessionID;
  };
  const evaluate = (event: Json): void => {
    for (const handler of permission) handler({ effect: "allow", ...event } as never);
  };
  const checker = member("checker", "verifier");
  return {
    member,
    shell: () => evaluate({ action: "shell", resources: ["bun test"], agent: "verifier", sessionID: checker }),
    edit: (sessionID: string, path: string) => evaluate({ action: "edit", resources: [path], agent: "worker", sessionID }),
    report: async (kind = "done"): Promise<string> => {
      const input = { runId: run.runId, from: "checker", kind, text: "[done] PASS" };
      const answer = await tools.get("board_post")?.execute(input, { agent: "verifier", sessionID: checker } as never);
      expect(answer?.content[0]?.text).not.toStartWith("ERROR:");
      return readBoard(run.runDir, 0).at(-1)?.text ?? "";
    },
  };
}

describe("a verifier's report", () => {
  test("names every file that changed since its first command, and nothing from before or ignored", async () => {
    write("b.ts", "edited before the check\n");
    const team = swarm();
    team.shell();
    write("a.ts", "changed\n");
    write("new.ts", "new\n");
    write("coverage.txt", "ignored\n");
    team.shell();
    expect(await team.report()).toBe(`[done] PASS\n\nAdded by the plugin:\n[files changed] In \`${project}\`, during this check: \`a.ts\`, \`new.ts\``);
  });

  test("stays as written when nothing changed or no command ran", async () => {
    const team = swarm();
    expect(await team.report()).toBe("[done] PASS");
    team.shell();
    expect(await team.report()).toBe("[done] PASS");
  });

  test("starts again after a report, and goes on after another message", async () => {
    const team = swarm();
    team.shell();
    write("a.ts", "1\n");
    expect(await team.report("message")).toContain("`a.ts`");
    write("b.ts", "1\n");
    const last = await team.report();
    expect(last).toContain("`b.ts`");
    expect(last).not.toContain("`a.ts`");
    write("a.ts", "2\n");
    team.shell();
    expect(await team.report()).toBe("[done] PASS");
  });

  test("tells another member's edits from unexplained ones", async () => {
    const team = swarm();
    const alpha = team.member("alpha", "worker");
    team.shell();
    team.edit(alpha, "b.ts");
    write("a.ts", "1\n");
    write("b.ts", "1\n");
    const text = await team.report();
    expect(text).toContain("during this check: `a.ts`\n");
    expect(text).toContain("during this check, by `alpha`: `b.ts`");
  });

  test("covers the workspaces of the others", async () => {
    const copy = join(root, `copy-${counter}`);
    git("worktree", "add", "-q", copy);
    const team = swarm();
    team.member("alpha", "worker", { workspace: { mode: "share", path: copy } });
    team.shell();
    write("a.ts", "1\n", copy);
    expect(await team.report()).toContain(`In \`${copy}\`, during this check: \`a.ts\``);
  });

  test("says when the files cannot be compared", async () => {
    rmSync(join(project, ".git"), { recursive: true });
    const team = swarm();
    team.shell();
    expect(await team.report()).toContain(`[files not compared] \`${project}\`: not a git repository`);
  });

  test("a file name rings nobody's doorbell", async () => {
    const team = swarm();
    team.member("alpha", "worker");
    team.shell();
    write("x` @alpha `\n@alpha", "1\n");
    const text = await team.report();
    expect(text).toContain("[files changed]");
    expect(mentionsFromText(text)).toEqual([]);
  });
});

test("commits, restored files, deletions and mode changes count as changes", () => {
  const since = (act: () => void): string[] => {
    const before = readWorktree(project);
    act();
    const after = readWorktree(project);
    if (typeof before === "string" || typeof after === "string") throw new Error("not read");
    return changedFiles(before, after);
  };
  expect(since(() => chmodSync(join(project, "a.ts"), 0o755))).toEqual(["a.ts"]);
  expect(since(() => git("checkout", "--", "a.ts"))).toEqual(["a.ts"]);
  expect(since(() => rmSync(join(project, "b.ts")))).toEqual(["b.ts"]);
  expect(since(() => git("commit", "-qam", "two"))).toEqual(["b.ts"]);
  expect(since(() => git("reset", "-q", "--hard", "HEAD~1"))).toEqual(["b.ts"]);
  expect(since(() => write("a.ts", "a\n"))).toEqual([]);
});
