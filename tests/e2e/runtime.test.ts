/**
 * M4 real-runtime E2E (issue #109 / Epic #105, GROUND_TRUTH §9): zero mocked
 * loaders — every test drives the installed `opencode` host binary against a
 * throwaway project and asserts on JSONL tool parts + on-disk XDG artifacts.
 *
 * Harness design (probe-proven on host opencode v2.6.6, bun 1.4.4):
 * - Layout: `bun build src/plugin/index.ts --target bun` bundles plugin+core
 *   into one ESM file installed at `<tmp>/.opencode/plugins/teamwork.js`
 *   (spike-proven flat-file discovery, .scratch/spike/RESULTS.md §3; bundling
 *   avoids the `../core/index.js` relative-import layout problem and needs no
 *   symlinks). `git init` in <tmp> is required for the background service to
 *   enumerate project plugins via `opencode plugin list`.
 * - Env: `opencode run --standalone` gets `XDG_DATA_HOME=<tmp>/xdg` so the
 *   core store (`src/core/index.ts` xdgDataHome) lands in <tmp>; HOME/config
 *   are inherited so the global config (default model, providers) merges in.
 *   `plugin list` / `debug agents` run against the background service with
 *   the real env (discovery uses the real data/state dirs).
 * - Raw JSONL/stderr/meta are saved under `.scratch/e2e-evidence/` (gitignored)
 *   before assertions, so failures keep evidence. No retries, no skips.
 * - Tool ids are asserted as OBSERVED on this host (`teamwork_<name>`,
 *   namespace_name join, §9); a host-side rename fails loudly instead of
 *   being papered over.
 * - Host quirks observed 2026-12-21 (M4 attempt 1, evidence in
 *   .scratch/e2e-evidence/): background `plugin list` truncates on first
 *   contact with a fresh project cwd (poll until the project plugin shows;
 *   still fails if truly absent); `run --format json` streams only the ROOT
 *   session's parts, so a grandchild's tool_use is absent while its verbatim
 *   output arrives relayed in root text (scenario 2 asserts that relay).
 */
import { describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const repoRoot = resolve(import.meta.dir, "../..");
const evidenceDir = join(repoRoot, ".scratch/e2e-evidence");
const SUBPROCESS_TIMEOUT_MS = 240_000;
const TEST_TIMEOUT_MS = 300_000;

interface ProcResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
}

function runProcess(
  cmd: string,
  args: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv },
): Promise<ProcResult> {
  return new Promise((resolvePromise, rejectPromise) => {
    const started = Date.now();
    const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, SUBPROCESS_TIMEOUT_MS);
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      rejectPromise(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) stderr += `\n[harness] killed after ${SUBPROCESS_TIMEOUT_MS}ms timeout\n`;
      resolvePromise({ exitCode: code, stdout, stderr, durationMs: Date.now() - started });
    });
  });
}

function saveEvidence(name: string, content: string): void {
  mkdirSync(evidenceDir, { recursive: true });
  writeFileSync(join(evidenceDir, name), content);
}

interface Project {
  dir: string;
  xdg: string;
}

let bundlePath: string;

function makeProject(bundle: string): Project {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "teamwork-e2e-")));
  const xdg = join(dir, "xdg");
  mkdirSync(join(dir, ".opencode/plugins"), { recursive: true });
  mkdirSync(join(dir, ".opencode/agents"), { recursive: true });
  mkdirSync(xdg, { recursive: true });
  copyFileSync(bundle, join(dir, ".opencode/plugins/teamwork.js"));
  writeFileSync(
    join(dir, "opencode.json"),
    `${JSON.stringify({ experimental: { todo: true, subagent_depth: 2 } }, null, 2)}\n`,
  );
  for (const file of readdirSync(join(repoRoot, "agents"))) {
    if (file.endsWith(".md")) {
      copyFileSync(join(repoRoot, "agents", file), join(dir, ".opencode/agents", file));
    }
  }
  const init = spawnSync("git", ["init", "-q", dir], { encoding: "utf8" });
  if (init.status !== 0) throw new Error(`git init failed in ${dir}: ${init.stderr}`);
  return { dir, xdg };
}

interface ToolUse {
  tool: string;
  status: unknown;
  input: unknown;
  output: string;
  sessionID: string;
}

interface ParsedRun {
  events: Array<Record<string, unknown>>;
  tools: ToolUse[];
  texts: string[];
  sessionIDs: Set<string>;
}

function parseJsonl(jsonl: string): ParsedRun {
  const events: Array<Record<string, unknown>> = [];
  for (const line of jsonl.split("\n")) {
    if (line.trim() === "") continue;
    events.push(JSON.parse(line) as Record<string, unknown>);
  }
  const tools: ToolUse[] = [];
  const texts: string[] = [];
  for (const event of events) {
    const part = (event["part"] ?? {}) as Record<string, unknown>;
    if (event["type"] === "tool_use") {
      const state = (part["state"] ?? {}) as Record<string, unknown>;
      tools.push({
        tool: String(part["tool"] ?? ""),
        status: state["status"],
        input: state["input"],
        output: typeof state["output"] === "string" ? state["output"] : JSON.stringify(state["output"] ?? ""),
        sessionID: String(event["sessionID"] ?? part["sessionID"] ?? ""),
      });
    } else if (event["type"] === "text" && typeof part["text"] === "string") {
      texts.push(part["text"]);
    }
  }
  const sessionIDs = new Set([...jsonl.matchAll(/ses_[A-Za-z0-9]+/g)].map((m) => m[0]));
  return { events, tools, texts, sessionIDs };
}

function completedTool(parsed: ParsedRun, observedId: string): ToolUse {
  const found = parsed.tools.find((t) => t.tool === observedId && t.status === "completed");
  if (!found) {
    throw new Error(
      `expected completed tool_use for ${observedId}; observed tools: ${JSON.stringify(
        parsed.tools.map((t) => ({ tool: t.tool, status: t.status })),
      )}`,
    );
  }
  return found;
}

function opencodeRunArgs(prompt: string): string[] {
  return ["run", "--standalone", "--auto", "--format", "json", prompt];
}

describe("real-runtime E2E (opencode host, no mocked loader)", () => {
  test(
    "host parses agents/*.md via `opencode debug agents`",
    async () => {
      const project = makeProject(bundlePath);
      const result = await runProcess("opencode", ["debug", "agents"], {
        cwd: project.dir,
        env: { ...process.env },
      });
      saveEvidence("debug-agents.json", result.stdout);
      saveEvidence("debug-agents.stderr.txt", result.stderr);
      expect(result.exitCode).toBe(0);
      const agents = JSON.parse(result.stdout) as Array<Record<string, unknown>>;
      const byId = new Map(agents.map((a) => [String(a["id"]), a]));
      for (const id of ["coordinator", "narrator", "monitor", "verifier", "worker"]) {
        expect(byId.has(id), `debug agents missing ${id}`).toBe(true);
      }
      expect(byId.get("coordinator")?.["mode"]).toBe("primary");
      expect(byId.get("worker")?.["mode"]).toBe("subagent");
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "model drives teamwork_run_create -> board_post -> board_read; XDG store persisted",
    async () => {
      const project = makeProject(bundlePath);

      // First background contact with a fresh project cwd truncates
      // `plugin list` (observed 2 rows, project plugin missing); after any
      // prior background RPC from the cwd it returns the full catalog.
      // Poll briefly — a genuinely missing plugin still fails every attempt.
      let list: ProcResult | undefined;
      let listAttempts = 0;
      for (let attempt = 0; attempt < 15; attempt++) {
        listAttempts++;
        list = await runProcess("opencode", ["plugin", "list"], {
          cwd: project.dir,
          env: { ...process.env },
        });
        if (list.exitCode === 0 && list.stdout.includes("opencode-teamwork")) break;
        await Bun.sleep(1000);
      }
      saveEvidence("plugin-list.txt", list?.stdout ?? "");
      saveEvidence("plugin-list.meta.json", `${JSON.stringify({ attempts: listAttempts }, null, 2)}\n`);
      expect(list?.exitCode).toBe(0);
      expect(list?.stdout).toContain("opencode-teamwork");
      expect(list?.stdout).toContain(join(project.dir, ".opencode/plugins/teamwork.js"));

      const prompt =
        'Call the teamwork_run_create tool exactly once with goal "e2e smoke". ' +
        "Take the runId from its JSON output. Then call the teamwork_board_post tool exactly once " +
        'with runId set to that runId, from "coordinator", and text "@parser hello". ' +
        "Then call the teamwork_board_read tool exactly once with that runId. " +
        "Then reply with ONLY the runId and nothing else.";
      const run = await runProcess("opencode", opencodeRunArgs(prompt), {
        cwd: project.dir,
        env: { ...process.env, XDG_DATA_HOME: project.xdg },
      });
      saveEvidence("scenario1-run.jsonl", run.stdout);
      saveEvidence("scenario1-run.stderr.txt", run.stderr);
      saveEvidence(
        "scenario1-meta.json",
        `${JSON.stringify({ exitCode: run.exitCode, durationMs: run.durationMs, projectDir: project.dir, xdg: project.xdg }, null, 2)}\n`,
      );
      expect(run.exitCode).toBe(0);

      const parsed = parseJsonl(run.stdout);
      const created = completedTool(parsed, "teamwork_run_create");
      const posted = completedTool(parsed, "teamwork_board_post");
      const read = completedTool(parsed, "teamwork_board_read");

      const createOut = JSON.parse(created.output) as Record<string, unknown>;
      const runId = String(createOut["runId"] ?? "");
      expect(runId).toMatch(/^[a-z0-9-]{1,40}$/);

      const postOut = JSON.parse(posted.output) as Record<string, unknown>;
      expect(postOut["seq"]).toBe(1);
      expect(postOut["from"]).toBe("coordinator");
      expect(postOut["text"]).toBe("@parser hello");
      expect(postOut["mentions"]).toContain("parser");

      const readOut = JSON.parse(read.output) as unknown[];
      expect(Array.isArray(readOut)).toBe(true);
      expect(readOut.length).toBeGreaterThanOrEqual(1);
      expect(readOut[0]).toMatchObject({ seq: 1, from: "coordinator", text: "@parser hello" });

      expect(parsed.texts.join("\n")).toContain(runId);

      const storeRoot = join(project.xdg, "opencode", "teamwork");
      expect(existsSync(storeRoot)).toBe(true);
      const projectKeys = readdirSync(storeRoot);
      expect(projectKeys.length).toBeGreaterThanOrEqual(1);
      const keyDir = join(storeRoot, projectKeys[0] as string);
      const runDir = join(keyDir, runId);
      expect(existsSync(runDir)).toBe(true);

      const runJsonRaw = readFileSync(join(runDir, "run.json"), "utf8");
      const boardRaw = readFileSync(join(runDir, "board.jsonl"), "utf8");
      saveEvidence("scenario1-run.json", runJsonRaw);
      saveEvidence("scenario1-board.jsonl", boardRaw);
      const runRecord = JSON.parse(runJsonRaw) as Record<string, unknown>;
      expect(runRecord["runId"]).toBe(runId);
      expect(runRecord["goal"]).toBe("e2e smoke");
      expect(runRecord["projectDir"]).toBe(project.dir);

      const boardLines = boardRaw.split("\n").filter((l) => l.trim() !== "").map((l) => JSON.parse(l));
      expect(boardLines).toHaveLength(1);
      expect(boardLines[0]).toMatchObject({ seq: 1, from: "coordinator", text: "@parser hello" });
      expect((boardLines[0] as Record<string, unknown>)["mentions"]).toContain("parser");
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "depth-2 spawn: general subagent calls teamwork_ping and pong comes back",
    async () => {
      const project = makeProject(bundlePath);
      const prompt =
        "Use the subagent tool to spawn the general subagent with this exact prompt: " +
        'Call the teamwork_ping tool exactly once with message "depth2", then reply with the tool output verbatim and nothing else. ' +
        "When the subagent reports back, reply with its output verbatim and nothing else.";
      const run = await runProcess("opencode", opencodeRunArgs(prompt), {
        cwd: project.dir,
        env: { ...process.env, XDG_DATA_HOME: project.xdg },
      });
      saveEvidence("scenario2-depth2.jsonl", run.stdout);
      saveEvidence("scenario2-depth2.stderr.txt", run.stderr);
      saveEvidence(
        "scenario2-meta.json",
        `${JSON.stringify({ exitCode: run.exitCode, durationMs: run.durationMs, projectDir: project.dir, xdg: project.xdg }, null, 2)}\n`,
      );
      expect(run.exitCode).toBe(0);

      const parsed = parseJsonl(run.stdout);
      const spawnTool = parsed.tools.find(
        (t) =>
          t.tool === "subagent" &&
          t.status === "completed" &&
          typeof t.input === "object" &&
          t.input !== null &&
          (t.input as Record<string, unknown>)["agent"] === "general",
      );
      expect(spawnTool, "expected a completed subagent spawn of agent=general").toBeDefined();

      // `--format json` streams only the ROOT session's parts (observed:
      // grandchild tool_use absent, root final text is the verbatim relay).
      // Assert the relayed output strictly, plus any streamed ping part if a
      // future host emits child parts too.
      const pings = parsed.tools.filter((t) => t.tool === "teamwork_ping" && t.status === "completed");
      for (const ping of pings) expect(ping.output).toBe("pong:depth2");
      expect(parsed.texts.join("\n")).toContain("pong:depth2");
      expect(parsed.sessionIDs.size).toBeGreaterThanOrEqual(2);
    },
    TEST_TIMEOUT_MS,
  );
});

// Bundle once, before any test builds its project. `bun build` is the bun
// bundler (not a mocked loader): the host still loads the real file itself.
{
  const staging = realpathSync.native(mkdtempSync(join(tmpdir(), "teamwork-bundle-")));
  bundlePath = join(staging, "teamwork.js");
  const built = spawnSync(
    "bun",
    ["build", join(repoRoot, "src/plugin/index.ts"), "--target", "bun", "--outfile", bundlePath],
    { encoding: "utf8" },
  );
  if (built.status !== 0) throw new Error(`bun build failed: ${built.stderr}`);
  const bundleText = readFileSync(bundlePath, "utf8");
  if (!bundleText.includes("opencode-teamwork") || !bundleText.includes("teamwork_run_create") && !bundleText.includes("run_create")) {
    throw new Error("bundle missing plugin id/tool registrations; refusing to run harness on a bad bundle");
  }
  mkdirSync(evidenceDir, { recursive: true });
}
