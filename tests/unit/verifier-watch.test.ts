import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HookHandler, ToolDefinition } from "../../src/plugin/index.ts";
import { addMember, changedFiles, createRun, MAX_BOARD_TEXT_BYTES, mentionsFromText, readBoard, readWorktree } from "../../src/core/index.ts";
import { verifierReport, watchFailed, watchVerifier } from "../../src/plugin/verifier-watch.ts";

/** A verifier's report names the files that changed during its check. */

const previousXdg = process.env["XDG_DATA_HOME"];
const root = realpathSync.native(mkdtempSync(join(tmpdir(), "verifier-watch-")));
process.env["XDG_DATA_HOME"] = join(root, "xdg");
const plugin = (await import("../../src/plugin/index.ts")).default;
const open: Array<() => unknown> = [];
type Json = Record<string, unknown>;
let counter = 0;
let project = "";

const gitIn = (cwd: string, ...args: string[]): void => {
  const done = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd });
  if (done.exitCode !== 0) throw new Error(done.stderr.toString());
};
const git = (...args: string[]): void => gitIn(project, ...args);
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

function swarm(directory = project) {
  const tools = new Map<string, ToolDefinition>();
  const permission: HookHandler[] = [];
  const after: HookHandler[] = [];
  const ctx = {
    location: { directory },
    tool: {
      transform: (fn: (editor: unknown) => void) => fn({ namespace: () => {}, add: (tool: ToolDefinition) => tools.set(tool.name, tool) }),
      hook: (name: string, handler: HookHandler) => (name === "execute.after" && after.push(handler), { dispose: () => {} }),
    },
    permission: { hook: (_name: string, handler: HookHandler) => (permission.push(handler), { dispose: () => {} }) },
    log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  };
  open.push(plugin.setup(ctx as never));
  const run = createRun(directory, { goal: "check" });
  const member = (name: string, role: string, extra: Json = {}): string => {
    const sessionID = `ses_${name}_${counter}`;
    addMember(run.runDir, { name, role, sessionID, agent: role, ...extra } as never);
    return sessionID;
  };
  const evaluate = (event: Json): void => {
    for (const handler of permission) handler({ effect: "allow", ...event } as never);
  };
  const checker = member("checker", "verifier");
  const team = {
    member,
    shell: () => evaluate({ action: "shell", resources: ["bun test"], agent: "verifier", sessionID: checker }),
    /** Ask for an edit, and let it end that way; without an outcome it is still going on. */
    edit: (sessionID: string, path: string, outcome?: "completed" | "error") => {
      const id = `call_${(counter += 1)}`;
      if (outcome === "completed") write(path, `written by ${sessionID}\n`);
      evaluate({ action: "edit", resources: [path], agent: "worker", sessionID, source: { type: "tool", id } });
      if (outcome !== undefined) for (const handler of after) handler({ tool: "edit", id, sessionID, status: outcome });
    },
    post: async (text: string, kind = "done"): Promise<string> => {
      const input = { runId: run.runId, from: "checker", kind, text };
      return (await tools.get("board_post")?.execute(input, { agent: "verifier", sessionID: checker } as never))?.content[0]?.text ?? "";
    },
    report: async (kind = "done"): Promise<string> => {
      expect(await team.post("[done] PASS", kind)).not.toStartWith("ERROR:");
      return readBoard(run.runDir, 0).at(-1)?.text ?? "";
    },
  };
  return team;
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
    team.edit(alpha, "b.ts", "completed");
    write("a.ts", "1\n");
    const text = await team.report();
    expect(text).toContain("during this check: `a.ts`\n");
    expect(text).toContain("during this check, by `alpha`: `b.ts`");
  });

  test("names as an editor only who really edited, and says when that was not a member", async () => {
    const team = swarm();
    const alpha = team.member("alpha", "worker");
    team.shell();
    team.edit(alpha, "a.ts", "error");
    team.edit(alpha, "b.ts");
    team.edit("ses_stranger", "c.ts", "completed");
    for (const name of ["a.ts", "b.ts"]) write(name, "1\n");
    const text = await team.report();
    expect(text).toContain("during this check: `a.ts`, `b.ts`\n");
    expect(text).toContain("by `worker outside this run`: `c.ts`");
  });

  test("knows an edit by its real path when the project is opened through a link", async () => {
    const link = join(root, `link-${counter}`);
    symlinkSync(project, link);
    const team = swarm(link);
    const alpha = team.member("alpha", "worker");
    team.shell();
    team.edit(alpha, "new.ts", "completed");
    expect(await team.report()).toContain("by `alpha`: `new.ts`");
  });

  test("asks for a shorter text when the changed files do not fit, and keeps them for the next try", async () => {
    const team = swarm();
    team.shell();
    write("a.ts", "1\n");
    const answer = await team.post("x".repeat(MAX_BOARD_TEXT_BYTES - 20));
    expect(answer).toMatch(/shorten your text by \d+ bytes/);
    expect(await team.report()).toContain("`a.ts`");
  });

  test("does not credit a member with what was written over its edit", async () => {
    const team = swarm();
    const alpha = team.member("alpha", "worker");
    team.shell();
    team.edit(alpha, "b.ts", "completed");
    write("b.ts", "written over\n");
    const text = await team.report();
    expect(text).toContain("[files changed]");
    expect(text).not.toContain("alpha");
  });

  test("names every file when there is room, and counts the rest when there is not", async () => {
    const team = swarm();
    team.shell();
    for (let index = 0; index < 30; index += 1) write(`f${index}.ts`, "1\n");
    const all = await team.report("message");
    for (let index = 0; index < 30; index += 1) expect(all).toContain(`\`f${index}.ts\``);
    for (let index = 0; index < 300; index += 1) write(`${"long".repeat(50)}${index}`, "1\n");
    const some = await team.report();
    expect(some).toMatch(/ and \d+ more$/);
    expect(some.length).toBeLessThan(MAX_BOARD_TEXT_BYTES * 0.6);
  });

  test("still compares when another run of the project cannot be read", async () => {
    const team = swarm();
    const other = createRun(project, { goal: "other" });
    addMember(other.runDir, { name: "x", role: "worker", sessionID: "ses_x", agent: "worker" });
    writeFileSync(join(other.runDir, "members.json"), "{broken");
    team.shell();
    write("a.ts", "1\n");
    expect(await team.report()).toContain("`a.ts`");
  });

  test("covers the workspaces of the others", async () => {
    const copy = join(root, `copy-${counter}`);
    git("worktree", "add", "-q", copy);
    const team = swarm();
    team.member("alpha", "worker", { workspace: { mode: "share", path: copy } });
    team.shell();
    write("a.ts", "1\n", copy);
    expect(await team.report()).toContain(`In \`${copy}\`, during this check: \`a.ts\``);
    team.shell();
    git("worktree", "remove", "--force", copy);
    expect(await team.report()).toContain(`[files not compared] \`${copy}\`: it was removed during this check`);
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
    expect(text).toContain("during this check: `x? @alpha ??@alpha`");
    expect(mentionsFromText(text)).toEqual([]);
  });
});

const since = (act: () => void): string[] | string => {
  const before = readWorktree(project);
  act();
  const after = readWorktree(project);
  if (typeof before === "string" || typeof after === "string") throw new Error("not read");
  return changedFiles(before, after);
};

test("commits, restored files, deletions and mode changes count as changes", () => {
  expect(since(() => chmodSync(join(project, "a.ts"), 0o755))).toEqual(["a.ts"]);
  expect(since(() => git("checkout", "--", "a.ts"))).toEqual(["a.ts"]);
  expect(since(() => rmSync(join(project, "b.ts")))).toEqual(["b.ts"]);
  expect(since(() => git("commit", "-qam", "two"))).toEqual(["b.ts"]);
  expect(since(() => git("reset", "-q", "--hard", "HEAD~1"))).toEqual(["b.ts"]);
  expect(since(() => write("a.ts", "a\n"))).toEqual([]);
});

test("a file that git status was told to leave out is still compared", () => {
  git("update-index", "--assume-unchanged", "a.ts");
  git("update-index", "--skip-worktree", "b.ts");
  expect(since(() => write("a.ts", "1\n"))).toEqual(["a.ts"]);
  expect(since(() => write("b.ts", "1\n"))).toEqual(["b.ts"]);
  expect(since(() => {})).toEqual([]);
});

test("a big file changed in place with its old time is noticed", () => {
  const big = join(project, "big.bin");
  writeFileSync(big, Buffer.alloc(9 * 1024 * 1024, 1));
  const { atime, mtime } = statSync(big);
  utimesSync(big, atime, mtime);
  expect(since(() => {
    writeFileSync(big, Buffer.alloc(9 * 1024 * 1024, 2));
    utimesSync(big, atime, mtime);
  })).toEqual(["big.bin"]);
});

test("changes inside a submodule or another repository count, also when git is told to ignore them", () => {
  const inner = join(project, "inner");
  const source = join(root, `source-${counter}`);
  for (const dir of [inner, source]) {
    mkdirSync(dir);
    gitIn(dir, "init", "-q");
    write("x.ts", "x\n", dir);
    gitIn(dir, "add", ".");
    gitIn(dir, "commit", "-qm", "one");
  }
  git("-c", "protocol.file.allow=always", "submodule", "add", "-q", source, "sub");
  git("config", "submodule.sub.ignore", "all");
  git("commit", "-qm", "sub");
  expect(since(() => write("x.ts", "1\n", inner))).toEqual(["inner/"]);
  expect(since(() => write("x.ts", "1\n", join(project, "sub")))).toEqual(["sub"]);
  expect(since(() => write("x.ts", "2\n", join(project, "sub")))).toEqual(["sub"]);
});

test("a comparison that git cannot make is not taken for no change", () => {
  const before = readWorktree(project);
  if (typeof before === "string") throw new Error(before);
  expect(changedFiles({ ...before, head: "1".repeat(40) }, before)).toBe("git cannot compare the commits");
});

test("with very many checks at once the oldest say that nothing was compared", () => {
  watchVerifier("ses_first", project, null);
  for (let index = 1; index <= 100; index += 1) watchVerifier(`ses_many_${index}`, join(root, "nowhere"), null);
  write("a.ts", "1\n");
  expect(verifierReport("ses_first")?.notice).toContain("too many checks ran at the same time");
  for (let index = 1; index <= 100; index += 1) verifierReport(`ses_many_${index}`)?.end();
  verifierReport("ses_first")?.end();
});

test("links count by where they point, and a pipe does not block the comparison", () => {
  const link = join(project, "link.ts");
  symlinkSync("a.ts", link);
  expect(since(() => write("a.ts", "1\n"))).toEqual(["a.ts"]);
  expect(since(() => {
    rmSync(link);
    symlinkSync("b.ts", link);
  })).toEqual(["link.ts"]);
  expect(since(() => {
    rmSync(join(project, "b.ts"));
    expect(Bun.spawnSync(["mkfifo", join(project, "b.ts")]).exitCode).toBe(0);
  })).toEqual(["b.ts"]);
});

test("a file or repository that cannot be read is reported as such, not as unchanged", () => {
  const inner = join(project, "inner");
  mkdirSync(inner);
  gitIn(inner, "init", "-q");
  write("config", "[broken", join(inner, ".git"));
  watchVerifier("ses_unread", project, null);
  write("x.ts", "1\n", inner);
  expect(verifierReport("ses_unread")?.notice).toContain("[files not compared] In `" + project + "`, because they cannot be read: `inner/`");
  watchFailed("ses_unread", project);
  const report = verifierReport("ses_unread");
  expect(report?.notice).toContain("the run could not be read");
  report?.end();
});
