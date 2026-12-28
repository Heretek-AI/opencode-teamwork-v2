import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/**
 * Regression tests for remediation cycle 2026-12-27-r3, cluster `p2-agents-sandbox`:
 * - #1222: contrib/agy-sandbox/dump.sh raw dumps must be owner-only (0700 dirs,
 *   0600 archive and .sha256 digest) regardless of process umask.
 * - #1234: the four shipped subagent frontmatters (worker, narrator, monitor,
 *   verifier) must allow `teamwork_swarm_channel` on `*` without expanding any
 *   other role privilege.
 */

const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const DUMP_SH = join(REPO_ROOT, "contrib", "agy-sandbox", "dump.sh");
const SUBAGENT_FILES = ["worker", "narrator", "monitor", "verifier"] as const;

function runDumpWithUmask(args: string[], umask: string): {
  status: number | null;
  stdout: string;
  stderr: string;
} {
  const previousUmask = process.umask(Number.parseInt(umask, 8));
  try {
    const result = spawnSync("bash", [DUMP_SH, ...args], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: 20_000,
    });
    return {
      status: result.status,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
    };
  } finally {
    process.umask(previousUmask);
  }
}

function modeOf(path: string): number {
  return statSync(path).mode & 0o777;
}

interface PermissionRule {
  action: string;
  resource: string;
  effect: string;
}

function parseScalarField(raw: string, context: string): [string, string] {
  const colon = raw.indexOf(":");
  if (colon <= 0) throw new Error(`${context}: expected 'key: value', got ${JSON.stringify(raw)}`);
  const key = raw.slice(0, colon).trim();
  const value = raw.slice(colon + 1).trim().replace(/^"(.*)"$/, "$1");
  return [key, value];
}

function parsePermissions(markdown: string, label: string): PermissionRule[] {
  const lines = markdown.split(/\r?\n/);
  if (lines[0] !== "---") throw new Error(`${label}: frontmatter must start with ---`);
  const closing = lines.indexOf("---", 1);
  if (closing === -1) throw new Error(`${label}: frontmatter missing closing ---`);
  const frontmatter = lines.slice(1, closing);
  const start = frontmatter.indexOf("permissions:");
  if (start === -1) throw new Error(`${label}: missing permissions block`);

  const rules: PermissionRule[] = [];
  let current: Partial<PermissionRule> | null = null;
  const flush = (): void => {
    if (current === null) return;
    const { action, resource, effect } = current;
    if (action === undefined || resource === undefined || effect === undefined) {
      throw new Error(`${label}: incomplete permission rule ${JSON.stringify(current)}`);
    }
    rules.push({ action, resource, effect });
    current = null;
  };

  for (let index = start + 1; index < frontmatter.length; index += 1) {
    const line = frontmatter[index] ?? "";
    if (line !== "" && !line.startsWith(" ")) break;
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    if (line.startsWith("  - ")) {
      flush();
      current = {};
      const [key, value] = parseScalarField(line.slice(4), `${label}: permissions rule`);
      if (key !== "action" && key !== "resource" && key !== "effect") {
        throw new Error(`${label}: unknown permission field ${JSON.stringify(key)}`);
      }
      current[key] = value;
      continue;
    }
    if (line.startsWith("    ") && current !== null) {
      const [key, value] = parseScalarField(trimmed, `${label}: permissions rule field`);
      if (key !== "action" && key !== "resource" && key !== "effect") {
        throw new Error(`${label}: unknown permission field ${JSON.stringify(key)}`);
      }
      if (current[key] !== undefined) {
        throw new Error(`${label}: duplicate permission field ${JSON.stringify(key)}`);
      }
      current[key] = value;
      continue;
    }
    throw new Error(`${label}: unexpected permissions block line ${JSON.stringify(line)}`);
  }
  flush();
  return rules;
}

function allowedActions(rules: PermissionRule[]): string[] {
  return [...new Set(rules.filter((rule) => rule.effect === "allow").map((rule) => rule.action))].sort();
}

describe("#1222 dump.sh raw dumps are owner-only regardless of umask", () => {
  test("fresh audit-traces dump directory, archive, and digest are 0700/0600 under umask 022", () => {
    const scratch = mkdtempSync(join(tmpdir(), "tw-r3-p2-agents-sandbox-dump-"));
    try {
      const runDir = join(scratch, "run");
      const tracesDir = join(scratch, "traces");
      mkdirSync(join(runDir, "home", ".gemini"), { recursive: true });
      mkdirSync(join(runDir, "workspace"), { recursive: true });
      writeFileSync(join(runDir, "home", ".gemini", "state.json"), '{"token":"x"}\n');
      writeFileSync(join(runDir, "workspace", "w.txt"), "work\n");

      const res = runDumpWithUmask(
        ["--run-dir", runDir, "--team-id", "permprobe", "--audit-traces", tracesDir],
        "022",
      );
      expect(res.status).toBe(0);
      expect(res.stderr).toBe("");

      const teamDir = join(tracesDir, "permprobe");
      const entries = readdirSync(teamDir).sort();
      const archives = entries.filter((name) => name.endsWith("-interactive-dump.tar.gz"));
      expect(archives).toHaveLength(1);
      const archive = join(teamDir, archives[0]!);
      const digest = `${archive}.sha256`;
      expect(existsSync(digest)).toBe(true);

      expect(modeOf(tracesDir)).toBe(0o700);
      expect(modeOf(teamDir)).toBe(0o700);
      expect(modeOf(archive)).toBe(0o600);
      expect(modeOf(digest)).toBe(0o600);
      expect(modeOf(archive) & 0o077).toBe(0);
      expect(modeOf(digest) & 0o077).toBe(0);

      const list = spawnSync("tar", ["-tzf", archive], { encoding: "utf8" });
      expect(list.status).toBe(0);
      expect(list.stdout.split("\n")).toContain("home/.gemini/state.json");
      expect(list.stdout.split("\n")).toContain("workspace/w.txt");
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test("pre-existing broad-mode output archive and explicit-output parents are owner-only after publication", () => {
    const scratch = mkdtempSync(join(tmpdir(), "tw-r3-p2-agents-sandbox-out-"));
    try {
      const runDir = join(scratch, "run");
      const tracesDir = join(scratch, "traces");
      mkdirSync(join(runDir, "home"), { recursive: true });
      writeFileSync(join(runDir, "home", "secret.txt"), "secret\n");

      const outDir = join(tracesDir, "custom", "nested");
      const out = join(outDir, "rotated.tar.gz");
      mkdirSync(outDir, { recursive: true });
      chmodSync(outDir, 0o755);
      writeFileSync(out, "old dump with broad perms\n");
      chmodSync(out, 0o644);

      const res = runDumpWithUmask(
        ["--run-dir", runDir, "--team-id", "custom", "--audit-traces", tracesDir, "--output", out],
        "022",
      );
      expect(res.status).toBe(0);
      expect(res.stderr).toBe("");

      expect(modeOf(join(tracesDir, "custom"))).toBe(0o700);
      expect(modeOf(out)).toBe(0o600);
      expect(modeOf(`${out}.sha256`)).toBe(0o600);
      expect(readFileSync(`${out}.sha256`, "utf8")).toMatch(/^[0-9a-f]{64}  rotated\.tar\.gz\n$/);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

describe("#1234 subagent frontmatter allows teamwork_swarm_channel without privilege expansion", () => {
  const expectedAllowByAgent: Record<(typeof SUBAGENT_FILES)[number], string[]> = {
    worker: [
      "edit",
      "external_directory",
      "glob",
      "grep",
      "read",
      "shell",
      "teamwork_board_post",
      "teamwork_board_read",
      "teamwork_board_wait",
      "teamwork_swarm_channel",
    ],
    narrator: [
      "read",
      "teamwork_board_read",
      "teamwork_swarm_channel",
      "teamwork_view_write",
    ],
    monitor: [
      "read",
      "teamwork_board_post",
      "teamwork_board_read",
      "teamwork_board_wait",
      "teamwork_monitor_wait",
      "teamwork_swarm_channel",
    ],
    verifier: [
      "external_directory",
      "glob",
      "grep",
      "read",
      "shell",
      "teamwork_board_post",
      "teamwork_board_read",
      "teamwork_board_wait",
      "teamwork_swarm_channel",
      "teamwork_swarm_status",
    ],
  };

  for (const agent of SUBAGENT_FILES) {
    test(`${agent}.md keeps deny-all and allows teamwork_swarm_channel on * only`, () => {
      const markdown = readFileSync(join(REPO_ROOT, "agents", `${agent}.md`), "utf8");
      const rules = parsePermissions(markdown, `agents/${agent}.md`);

      expect(
        rules.filter((rule) => rule.action === "*" && rule.resource === "*" && rule.effect === "deny"),
      ).toHaveLength(1);
      expect(
        rules.filter((rule) => rule.action === "teamwork_swarm_channel" && rule.effect === "allow"),
      ).toEqual([{ action: "teamwork_swarm_channel", resource: "*", effect: "allow" }]);
      expect(
        rules.filter((rule) => rule.action === "teamwork_swarm_channel" && rule.effect !== "allow"),
      ).toEqual([]);
      expect(
        rules.filter((rule) => rule.effect === "allow" && rule.action === "*"),
      ).toEqual([]);
      expect(allowedActions(rules)).toEqual(expectedAllowByAgent[agent]);
    });
  }
});
