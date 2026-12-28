import { afterEach, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as core from "../../src/core/index.ts";
import { incompleteMembers } from "../../src/cli/index.ts";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeRoot(label: string): string {
  const root = mkdtempSync(join(tmpdir(), `tw-pr1283-review-${label}-`));
  tempRoots.push(root);
  return root;
}

function rawGit(cwd: string, args: string[]) {
  const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  if (result.status !== 0) throw new Error(result.stderr);
  return String(result.stdout ?? "").trim();
}

function gitRepo(project: string): void {
  mkdirSync(project, { recursive: true });
  rawGit(project, ["init", "-q", "-b", "main"]);
  rawGit(project, ["config", "user.email", "t@example.com"]);
  rawGit(project, ["config", "user.name", "Tester"]);
  writeFileSync(join(project, "base.txt"), "base\n");
  rawGit(project, ["add", "base.txt"]);
  rawGit(project, ["commit", "-qm", "init"]);
}

describe("PR #1283 review fixes: core/CLI", () => {
  test("#27 marker-removal callback failure after run.json link reports published=true", () => {
    const corePath = resolve(REPO_ROOT, "src/core/index.ts");
    const childScript = [
      'import * as fs from "node:fs";',
      'import { mock } from "bun:test";',
      'import { tmpdir } from "node:os";',
      'import { join } from "node:path";',
      `const corePath = ${JSON.stringify(corePath)};`,
      "const realRm = fs.rmSync;",
      'mock.module("node:fs", () => ({',
      "  ...fs,",
      "  rmSync: (path, options) => {",
      '    if (String(path).endsWith("/create-owner")) {',
      '      const error = new Error("EACCES injected marker unlink");',
      '      error.code = "EACCES";',
      "      throw error;",
      "    }",
      "    return realRm(path, options);",
      "  },",
      "}));",
      "const core = await import(corePath);",
      'const root = fs.mkdtempSync(join(tmpdir(), "teamwork-review-published-"));',
      "try {",
      '  const project = join(root, "project");',
      '  const dataDir = join(root, "data");',
      "  fs.mkdirSync(project);",
      "  fs.mkdirSync(dataDir);",
      "  let caught = null;",
      "  try {",
      '    core.createRun(project, { runId: "run-cb", dataDir });',
      "  } catch (error) {",
      "    caught = error;",
      "  }",
      "  const runDir = join(dataDir, 'opencode', 'teamwork', core.projectKeyForProjectDir(project), 'run-cb');",
      "  const result = {",
      '    name: caught && caught.constructor ? caught.constructor.name : null,',
      "    code: caught && typeof caught.code === 'string' ? caught.code : null,",
      "    published: caught && typeof caught.published === 'boolean' ? caught.published : null,",
      "    runJsonExists: fs.existsSync(join(runDir, 'run.json')),",
      "    loadedRunId: fs.existsSync(join(runDir, 'run.json')) ? core.loadRun(runDir, { dataDir }).runId : null,",
      "  };",
      "  realRm(root, { recursive: true, force: true });",
      "  console.log(JSON.stringify(result));",
      "} finally {",
      "  realRm(root, { recursive: true, force: true });",
      "}",
    ].join("\n");
    const child = spawnSync(process.execPath, ["-e", childScript], {
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(child.status, `stdout=${child.stdout} stderr=${child.stderr}`).toBe(0);
    expect(JSON.parse(child.stdout.trim())).toEqual({
      name: "RunError",
      code: "io",
      published: true,
      runJsonExists: true,
      loadedRunId: "run-cb",
    });
  });

  test("#24 markWorkspaceLanded records a non-Git directory-copy branch workspace", () => {
    const root = makeRoot("nongit");
    const project = join(root, "proj");
    mkdirSync(project, { recursive: true });
    writeFileSync(join(project, "f.txt"), "f\n");
    const opts = { xdgDataHome: join(root, "xdg") };
    const run = core.createRun(project, { runId: "run-nongit", goal: "g", ...opts });
    core.addMember(run.runDir, { name: "alice", role: "worker", workspace: { mode: "branch" } }, opts);
    core.createMemberWorkspace(run.runDir, project, "alice", "branch", opts);
    const landed = core.markWorkspaceLanded(run.runDir, "alice", opts);
    expect(landed.landed).toBe(true);
    expect(landed.landedHead).toBeUndefined();
  });

  test("#25 prefix mention addresses a dash-suffixed member; #26 backticked placeholders are ignored", () => {
    const root = makeRoot("mentions");
    const project = join(root, "proj");
    mkdirSync(project, { recursive: true });
    const opts = { xdgDataHome: join(root, "xdg") };
    const run = core.createRun(project, { runId: "run-mentions", goal: "g", ...opts });
    core.addMember(run.runDir, { name: "alpha-beta", role: "worker" }, opts);
    const prefix = core.appendBoardMessage(run.runDir, { from: "coordinator", text: "@alpha hello" }, opts);
    expect(prefix.mentions).toEqual(["alpha"]);
    const quoted = core.appendBoardMessage(run.runDir, { from: "coordinator", text: "literal `@ghost`" }, opts);
    expect(quoted.mentions).toEqual([]);
  });

  test("#23 exact member identity wins over a trailing-hyphen text token in status", () => {
    const root = makeRoot("status");
    const project = join(root, "proj");
    mkdirSync(project, { recursive: true });
    const opts = { xdgDataHome: join(root, "xdg") };
    const run = core.createRun(project, { runId: "run-status", goal: "g", ...opts });
    core.addMember(run.runDir, { name: "alice", role: "worker" }, opts);
    const brief = core.appendBoardMessage(run.runDir, { from: "coordinator", text: "@alice- do task" }, opts);
    expect(brief.mentions).toEqual(["alice"]);
    core.appendBoardMessage(run.runDir, { from: "alice", text: "[done] brief=#1 done" }, opts);
    expect(incompleteMembers(core.readBoard(run.runDir, 0, opts))).toEqual([]);
  });

  test("#28 adoption accepts a genuine dirty or ahead clone while deletion safety stays strict", () => {
    for (const mode of ["dirty", "ahead"] as const) {
      const root = makeRoot(`adopt-${mode}`);
      const project = join(root, "proj");
      gitRepo(project);
      const opts = { xdgDataHome: join(root, "xdg") };
      const run = core.createRun(project, { runId: `run-${mode}`, goal: "g", ...opts });
      core.addMember(run.runDir, { name: "alice", role: "worker", workspace: { mode: "branch" } }, opts);
      const ws = core.createMemberWorkspace(run.runDir, project, "alice", "branch", opts);
      const membersPath = join(run.runDir, "members.json");
      const doc = JSON.parse(readFileSync(membersPath, "utf8")) as {
        members: Array<{ name: string; workspace: Record<string, unknown> }>;
      };
      const alice = doc.members.find((member) => member.name === "alice");
      if (alice === undefined) throw new Error("alice missing");
      alice.workspace = { mode: "branch" };
      writeFileSync(membersPath, `${JSON.stringify(doc, null, 2)}\n`);
      if (mode === "dirty") {
        writeFileSync(join(ws.path as string, "wip.txt"), "wip\n");
      } else {
        rawGit(ws.path as string, ["config", "user.email", "t@example.com"]);
        rawGit(ws.path as string, ["config", "user.name", "Tester"]);
        writeFileSync(join(ws.path as string, "ahead.txt"), "ahead\n");
        rawGit(ws.path as string, ["add", "ahead.txt"]);
        rawGit(ws.path as string, ["commit", "-qm", "ahead"]);
      }
      const adopted = core.createMemberWorkspace(run.runDir, project, "alice", "branch", opts);
      expect(adopted.dirty).toBe(mode === "dirty");
      expect(adopted.commitsAhead ?? 0).toBe(mode === "ahead" ? 1 : 0);
    }
  });

  test("#30 permission-only change on a directory copy is dirty", () => {
    const root = makeRoot("mode");
    const project = join(root, "proj");
    mkdirSync(project, { recursive: true });
    writeFileSync(join(project, "m.txt"), "m\n");
    chmodSync(join(project, "m.txt"), 0o644);
    const opts = { xdgDataHome: join(root, "xdg") };
    const run = core.createRun(project, { runId: "run-mode", goal: "g", ...opts });
    core.addMember(run.runDir, { name: "alice", role: "worker", workspace: { mode: "branch" } }, opts);
    const ws = core.createMemberWorkspace(run.runDir, project, "alice", "branch", opts);
    expect(core.refreshMemberWorkspace(run.runDir, "alice", opts).dirty).toBe(false);
    chmodSync(join(ws.path as string, "m.txt"), 0o755);
    expect(core.refreshMemberWorkspace(run.runDir, "alice", opts).dirty).toBe(true);
  });

  test("#33 concurrent first-touch bind+append posts one message and binds one session", async () => {
    const root = makeRoot("atomic");
    const project = join(root, "proj");
    mkdirSync(project, { recursive: true });
    const xdg = join(root, "xdg");
    const opts = { xdgDataHome: xdg };
    const run = core.createRun(project, { runId: "run-atomic", goal: "g", ...opts });
    core.addMember(run.runDir, { name: "alice", role: "worker" }, opts);
    const binder = join(root, "binder.ts");
    writeFileSync(
      binder,
      `import { appendBoardMessageWithFirstTouchBinding } from ${JSON.stringify(join(REPO_ROOT, "src/core/index.ts"))};
const [runDir, sessionID] = process.argv.slice(2);
try {
  appendBoardMessageWithFirstTouchBinding(runDir, { from: "alice", text: "hello " + sessionID }, { member: "alice", sessionID, agent: "worker" });
} catch (error) {
  process.stderr.write(String((error as Error).message));
  process.exit(2);
}
`,
    );
    const runChild = (sessionID: string) =>
      new Promise<number | null>((resolvePromise) => {
        const child = spawn(process.execPath, [binder, run.runDir, sessionID], {
          env: { ...process.env, XDG_DATA_HOME: xdg },
          stdio: "ignore",
        });
        child.on("close", (code) => resolvePromise(code));
      });
    const statuses = (await Promise.all([runChild("ses_one"), runChild("ses_two")])).sort();
    expect(statuses).toEqual([0, 2]);
    expect(core.readBoard(run.runDir, 0, opts)).toHaveLength(1);
    const bound = core.getMember(run.runDir, "alice", opts);
    expect(["ses_one", "ses_two"]).toContain(String(bound.sessionID));
  });
});

describe("PR #1283 review fixes: sandbox", () => {
  test("#19 semicolon credential suffix is not exposed", () => {
    const py = `
import json, os, sys
sys.path.insert(0, os.environ["SANDBOX_DIR"])
from redaction import redact_path_query
print(json.dumps({
  "suffix": redact_path_query("/x?password=alpha;suffix"),
  "mixed": redact_path_query("/x?alt=json;key=SEMI_SECRET"),
}))
`;
    const res = spawnSync("python3", ["-c", py], {
      env: { ...process.env, SANDBOX_DIR: join(REPO_ROOT, "contrib", "agy-sandbox") },
      encoding: "utf8",
    });
    expect(res.status, res.stderr).toBe(0);
    const data = JSON.parse(res.stdout) as { suffix: string; mixed: string };
    expect(data.suffix).not.toContain("suffix");
    expect(data.suffix).toContain("[REDACTED]");
    expect(data.mixed).not.toContain("SEMI_SECRET");
    expect(data.mixed).toContain("[REDACTED]");
  });

  test("#16/#17 alias_proxy preserves existing log history and keeps sequential log linear", () => {
    const py = `
import json, os, sys, tempfile, time
sys.path.insert(0, os.environ["SANDBOX_DIR"])
from alias_proxy import ProxyState
with tempfile.TemporaryDirectory() as td:
    log = os.path.join(td, "proxy.jsonl")
    open(log, "w", encoding="utf-8").write(json.dumps({"seq": 1, "old": True}) + "\\n")
    state = ProxyState("http://127.0.0.1:1", {}, "k", log)
    assert state.next_seq() == 2
    started = time.time()
    for seq in range(2, 42):
        entry = {"seq": seq, "body": "x" * 1024}
        state.register_pending_log(entry)
        state.update_pending_log(entry, status=200)
        state.finish_pending_log(entry)
    elapsed = time.time() - started
    lines = [json.loads(line) for line in open(log, encoding="utf-8") if line.strip()]
    print(json.dumps({
        "count": len(lines),
        "preserved": any(line.get("seq") == 1 and line.get("old") is True for line in lines),
        "statuses": all(line.get("status") == 200 for line in lines if line.get("seq", 0) >= 2),
        "elapsed": elapsed,
    }))
`;
    const res = spawnSync("python3", ["-c", py], {
      env: { ...process.env, SANDBOX_DIR: join(REPO_ROOT, "contrib", "agy-sandbox") },
      encoding: "utf8",
    });
    expect(res.status, res.stderr).toBe(0);
    const data = JSON.parse(res.stdout) as {
      count: number;
      preserved: boolean;
      statuses: boolean;
      elapsed: number;
    };
    expect(data.count).toBe(41);
    expect(data.preserved).toBe(true);
    expect(data.statuses).toBe(true);
    expect(data.elapsed).toBeLessThan(5);
  });
});
