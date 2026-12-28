import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import plugin, { type PluginContext, type ToolDefinition } from "../../../src/plugin/index.ts";

/** Temp roots created by shared/core fixtures; one file-level afterEach sweeps them. */
export const tempRoots: string[] = [];

export function cleanupTempRoots(): void {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
}

export const GIT_LOCATION_ENV_VARS: readonly string[] = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_NAMESPACE",
];

export const GIT_ID = ["-c", "user.email=t@example.com", "-c", "user.name=Tester"];

const CLI_PATH = join(import.meta.dir, "../../../src/cli/index.ts");

export function makeRoot(label: string): string {
  const root = mkdtempSync(join(tmpdir(), `teamwork-${label}-`));
  tempRoots.push(root);
  return root;
}

export function scrubbedEnv(extra: Record<string, string> = {}): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env, ...extra };
  for (const name of GIT_LOCATION_ENV_VARS) delete env[name];
  return env;
}

export function rawGit(
  cwd: string,
  args: readonly string[],
  extraEnv: Record<string, string> = {},
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync("git", [...args], {
    cwd,
    env: scrubbedEnv(extraEnv),
    encoding: "utf8",
    shell: false,
  });
  return {
    status: result.status,
    stdout: String(result.stdout ?? "").trim(),
    stderr: String(result.stderr ?? "").trim(),
  };
}

export function git(cwd: string, args: readonly string[], extraEnv: Record<string, string> = {}): string {
  const result = rawGit(cwd, args, extraEnv);
  if (result.status !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed in ${cwd} (exit ${String(result.status)}): ${result.stderr}`,
    );
  }
  return result.stdout;
}

export function initRepo(project: string): void {
  mkdirSync(project, { recursive: true });
  git(project, ["init", "-q", "-b", "main", "."]);
  git(project, ["config", "user.email", "t@example.com"]);
  git(project, ["config", "user.name", "Tester"]);
}

export interface RepoFixture {
  root: string;
  xdg: string;
  project: string;
  head: string;
  opts: { xdgDataHome: string };
}

export function makeGitRepo(
  label: string,
  files: Record<string, string> = { "seed.txt": "seed\n" },
  configureBeforeCommit?: (project: string) => void,
): RepoFixture {
  const root = makeRoot(label);
  const xdg = join(root, "xdg");
  const project = join(root, "proj");
  mkdirSync(xdg, { recursive: true });
  initRepo(project);
  const names = Object.keys(files);
  for (const name of names) {
    const full = join(project, name);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, files[name] as string);
  }
  configureBeforeCommit?.(project);
  git(project, ["add", ...names]);
  git(project, [...GIT_ID, "commit", "-qm", "seed"]);
  return {
    root,
    xdg,
    project,
    head: git(project, ["rev-parse", "HEAD"]),
    opts: { xdgDataHome: xdg },
  };
}

export function commitFile(
  cwd: string,
  name: string,
  content: string,
  message: string,
): string {
  writeFileSync(join(cwd, name), content);
  git(cwd, ["add", name]);
  git(cwd, [...GIT_ID, "commit", "-qm", message]);
  return git(cwd, ["rev-parse", "HEAD"]);
}

export async function withXdg<T>(xdg: string, fn: () => Promise<T>): Promise<T> {
  const previous = process.env["XDG_DATA_HOME"];
  process.env["XDG_DATA_HOME"] = xdg;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env["XDG_DATA_HOME"];
    else process.env["XDG_DATA_HOME"] = previous;
  }
}

export function setupPlugin(projectDir: string): {
  tools: ToolDefinition[];
  cleanup: () => void;
} {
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
  const cleanup = plugin.setup(ctx);
  return { tools, cleanup: () => void cleanup() };
}

export function toolText(result: { content: Array<{ text: string }> }): string {
  return result.content.map((item) => item.text).join("\n");
}

export function runCli(
  args: readonly string[],
  options: { cwd: string; xdg: string },
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd: options.cwd,
    env: scrubbedEnv({ XDG_DATA_HOME: options.xdg, XDG_CONFIG_HOME: options.xdg }),
    encoding: "utf8",
  });
  return {
    status: result.status,
    stdout: String(result.stdout ?? "").trim(),
    stderr: String(result.stderr ?? "").trim(),
  };
}

export function findRealGit(): string {
  for (const dir of (process.env["PATH"] ?? "").split(delimiter)) {
    if (!dir.startsWith("/")) continue;
    const candidate = join(dir, "git");
    try {
      if (statSync(candidate).isFile()) return realpathSync(candidate);
    } catch {
      continue;
    }
  }
  throw new Error("no real git found on PATH for fake-git wrapper tests");
}

