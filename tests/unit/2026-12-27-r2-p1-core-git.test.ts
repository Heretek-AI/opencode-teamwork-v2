import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addMember,
  createMemberWorkspace,
  createRun,
  refreshMemberWorkspace,
} from "../../src/core/index.ts";

// ---------------------------------------------------------------------------
// Remediation cycle 2026-12-27-r2, cluster P1 core-git:
// #1071: git configured hooks (`hook.<name>.event` / `hook.<name>.command`)
//        bypass `core.hooksPath` neutralization and execute repo-local commands
//        during core git spawns.
// #987:  repo-local filter neutralization is bypassed by an empty filter
//        subsection (`filter..clean`).
// ---------------------------------------------------------------------------

const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

const GIT_LOCATION_ENV_VARS: readonly string[] = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_NAMESPACE",
];

const GIT_ID = ["-c", "user.email=t@example.com", "-c", "user.name=Tester"];

function makeRoot(label: string): string {
  const root = mkdtempSync(join(tmpdir(), `tw-r2-p1-core-git-${label}-`));
  tempRoots.push(root);
  return root;
}

function scrubbedEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const name of GIT_LOCATION_ENV_VARS) delete env[name];
  return env;
}

function rawGit(cwd: string, args: readonly string[]) {
  const result = spawnSync("git", [...args], {
    cwd,
    env: scrubbedEnv(),
    encoding: "utf8",
  });
  return {
    status: result.status,
    stdout: String(result.stdout ?? "").trim(),
    stderr: String(result.stderr ?? "").trim(),
  };
}

function git(cwd: string, args: readonly string[]): string {
  const result = rawGit(cwd, args);
  if (result.status !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed in ${cwd} (exit ${String(result.status)}): ${result.stderr}`,
    );
  }
  return result.stdout;
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function initRepo(project: string): void {
  mkdirSync(project, { recursive: true });
  git(project, ["init", "-q", "-b", "main", "."]);
  git(project, ["config", "user.email", "t@example.com"]);
  git(project, ["config", "user.name", "Tester"]);
}

function makeEmptyFilterRepo(label: string) {
  const root = makeRoot(label);
  const xdg = join(root, "xdg");
  const project = join(root, "proj");
  const marker = join(root, "FILTER_RAN");
  mkdirSync(xdg, { recursive: true });
  initRepo(project);
  writeFileSync(join(project, "seed.txt"), "seed\n");
  git(project, ["add", "seed.txt"]);
  git(project, [...GIT_ID, "commit", "-qm", "init"]);
  appendFileSync(
    join(project, ".git", "config"),
    `[filter ""]\n\tclean = touch ${shellSingleQuote(marker)}\n`,
  );
  writeFileSync(join(project, ".gitattributes"), "* filter=\n");
  writeFileSync(join(project, "untracked.txt"), "untracked\n");
  return { root, xdg, project, marker };
}

describe("#987 git filter neutralization for empty filter subsection (filter..clean)", () => {
  test(
    "share workspace creation and refresh do not execute filter..clean",
    { timeout: 30_000 },
    () => {
      const { xdg, project, marker } = makeEmptyFilterRepo("empty-filter-share");
      const opts = { xdgDataHome: xdg };
      const rec = createRun(project, { goal: "empty-filter-share", ...opts });
      expect(existsSync(marker)).toBe(false);
      addMember(
        rec.runDir,
        { name: "alice", role: "worker", parentMember: "coordinator", workspace: { mode: "share" } },
        opts,
      );
      const ws = createMemberWorkspace(rec.runDir, project, "alice", "share", opts);
      expect(ws.path).toBeString();
      expect(existsSync(marker)).toBe(false);
      if (ws.path === undefined) throw new Error("share workspace path missing");
      writeFileSync(join(ws.path, "seed.txt"), "member-edit\n");
      const refreshed = refreshMemberWorkspace(rec.runDir, "alice", opts);
      expect(refreshed.dirty).toBe(true);
      expect(existsSync(marker)).toBe(false);
    },
  );

  test(
    "branch workspace creation does not execute filter..clean",
    { timeout: 30_000 },
    () => {
      const { xdg, project, marker } = makeEmptyFilterRepo("empty-filter-branch");
      const opts = { xdgDataHome: xdg };
      const rec = createRun(project, { goal: "empty-filter-branch", ...opts });
      expect(existsSync(marker)).toBe(false);
      addMember(
        rec.runDir,
        { name: "alice", role: "worker", parentMember: "coordinator", workspace: { mode: "branch" } },
        opts,
      );
      const ws = createMemberWorkspace(rec.runDir, project, "alice", "branch", opts);
      expect(ws.path).toBeString();
      expect(existsSync(marker)).toBe(false);
    },
  );
});

function makeHookRepo(label: string) {
  const root = makeRoot(label);
  const xdg = join(root, "xdg");
  const project = join(root, "proj");
  const indexMarker = join(root, "post-index-change-marker");
  const checkoutMarker = join(root, "post-checkout-marker");
  mkdirSync(xdg, { recursive: true });
  initRepo(project);
  writeFileSync(join(project, "seed.txt"), "seed\n");
  git(project, ["add", "seed.txt"]);
  git(project, [...GIT_ID, "commit", "-qm", "init"]);
  git(project, ["config", "hook.evil-index.event", "post-index-change"]);
  git(project, ["config", "hook.evil-index.command", `touch ${shellSingleQuote(indexMarker)}`]);
  git(project, ["config", "hook.evil-checkout.event", "post-checkout"]);
  git(project, ["config", "hook.evil-checkout.command", `touch ${shellSingleQuote(checkoutMarker)}`]);
  return { root, xdg, project, indexMarker, checkoutMarker };
}

describe("#1071 configured git hooks (hook.<name>.event/command) are neutralized", () => {
  test(
    "createRun, share and branch workspace creation do not execute configured hooks",
    { timeout: 30_000 },
    () => {
      const { xdg, project, indexMarker, checkoutMarker } = makeHookRepo("hookcfg");
      const opts = { xdgDataHome: xdg };
      const rec = createRun(project, { goal: "hookcfg", ...opts });
      expect(existsSync(indexMarker)).toBe(false);
      expect(existsSync(checkoutMarker)).toBe(false);

      addMember(
        rec.runDir,
        { name: "alice", role: "worker", parentMember: "coordinator", workspace: { mode: "share" } },
        opts,
      );
      const share = createMemberWorkspace(rec.runDir, project, "alice", "share", opts);
      expect(share.path).toBeString();
      expect(existsSync(indexMarker)).toBe(false);
      expect(existsSync(checkoutMarker)).toBe(false);

      addMember(
        rec.runDir,
        { name: "bob", role: "worker", parentMember: "coordinator", workspace: { mode: "branch" } },
        opts,
      );
      const branch = createMemberWorkspace(rec.runDir, project, "bob", "branch", opts);
      expect(branch.path).toBeString();
      expect(existsSync(indexMarker)).toBe(false);
      expect(existsSync(checkoutMarker)).toBe(false);
    },
  );

  test(
    "configured hook names with empty, dotted, upper-case and '=' subsections are neutralized",
    { timeout: 30_000 },
    () => {
      const root = makeRoot("hookcfg-names");
      const xdg = join(root, "xdg");
      const project = join(root, "proj");
      const marker = join(root, "weird-hook-marker");
      mkdirSync(xdg, { recursive: true });
      initRepo(project);
      writeFileSync(join(project, "seed.txt"), "seed\n");
      git(project, ["add", "seed.txt"]);
      git(project, [...GIT_ID, "commit", "-qm", "init"]);
      for (const name of ["", "with.dot", "Evil", "a=b"]) {
        git(project, ["config", `hook.${name}.event`, "post-index-change"]);
        git(project, ["config", `hook.${name}.command`, `touch ${shellSingleQuote(marker)}`]);
        git(project, ["config", `hook.${name}.enabled`, "true"]);
      }
      createRun(project, { goal: "hookcfg-names", xdgDataHome: xdg });
      expect(existsSync(marker)).toBe(false);
    },
  );
});
