/**
 * M4 real-runtime E2E (issue #109 / Epic #105, GROUND_TRUTH §9): zero mocked
 * loaders — every test drives the installed `opencode` host binary against a
 * throwaway project and asserts on JSONL tool parts + on-disk XDG artifacts.
 *
 * Harness design (probe-proven on host opencode v2.6.6, bun 1.4.4):
 * - Layout (#366): the artifact installed at
 *   `<tmp>/.opencode/plugins/teamwork.js` is the SHIPPED
 *   `dist/plugin/index.js` produced by the real `bun run build`
 *   (scripts/build.mjs), copied ALONE (no sibling dist/core tree) — the
 *   same single file a consumer gets via package.json
 *   `exports["."].default`. Previously this harness bun-built a scratch
 *   bundle from src/, so a shipped-layout regression (`../core/index.js`
 *   import, missing registration) stayed green here while consumers
 *   broke. `git init` in <tmp> is required for the background service to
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
import { randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { addMember } from "../../src/core/index.ts";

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
/** Shipped CLI entry (package.json `bin`), executed for deterministic run pre-creation. */
const distCliPath = join(repoRoot, "dist", "cli", "index.js");

/**
 * The twenty-two shipped agent files, copied BY NAME like every shipped install
 * path (agents/README.md: "copy them by name, never a `*.md` glob: this
 * `README.md` … registers a bogus agent"). #411/#441: the old glob copy
 * installed that bogus README primary into every e2e project, diverging
 * from shipped installs and masking install-shape breakage.
 */
const SHIPPED_AGENT_FILES = ["coordinator.md", "worker.md", "narrator.md", "monitor.md", "verifier.md", "teamwork.md", "teamwork-interviewer.md", "teamwork-orchestrator.md", "teamwork-spec-miner.md", "teamwork-spec-reviewer.md", "teamwork-test-writer.md", "teamwork-implementer.md", "teamwork-reviewer.md", "teamwork-challenger.md", "teamwork-critic.md", "teamwork-auditor.md", "teamwork-victory-auditor.md", "teamwork-optimizer-victory-auditor.md", "teamwork-document-victory-auditor.md", "teamwork-dependency.md", "teamwork-explorer.md", "teamwork-worker.md"];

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
  for (const file of SHIPPED_AGENT_FILES) {
    copyFileSync(join(repoRoot, "agents", file), join(dir, ".opencode/agents", file));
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
  /** Tool-part error text (`state.error`), "" when absent (#409 shell-deny pin). */
  errorText: string;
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
      const rawError = state["error"];
      tools.push({
        tool: String(part["tool"] ?? ""),
        status: state["status"],
        input: state["input"],
        output: typeof state["output"] === "string" ? state["output"] : JSON.stringify(state["output"] ?? ""),
        errorText:
          typeof rawError === "string" ? rawError : rawError === undefined || rawError === null ? "" : JSON.stringify(rawError),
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

/** Stream index of the first completed tool_use for `observedId` (-1 if none). */
function firstCompletedIndex(parsed: ParsedRun, observedId: string): number {
  return parsed.tools.findIndex((t) => t.tool === observedId && t.status === "completed");
}

/**
 * Assert the first completed occurrences of `expectedOrder` appear in
 * strictly increasing stream order (#405: the scenario titles claim
 * "in order"; first-match lookups alone prove no ordering).
 */
function expectToolOrder(parsed: ParsedRun, expectedOrder: string[]): void {
  const indices = expectedOrder.map((id) => firstCompletedIndex(parsed, id));
  for (let i = 0; i < indices.length; i++) {
    expect(
      indices[i],
      `expected completed tool_use for ${expectedOrder[i]} in stream order ${expectedOrder.join(" < ")}; indices=${indices.join(",")}`,
    ).toBeGreaterThanOrEqual(0);
    if (i > 0) {
      expect(
        indices[i],
        `expected ${expectedOrder[i]} (index ${indices[i]}) after ${expectedOrder[i - 1]} (index ${indices[i - 1]}); full order ${expectedOrder.join(" < ")}`,
      ).toBeGreaterThan(indices[i - 1] as number);
    }
  }
}

function opencodeRunArgs(prompt: string): string[] {
  return ["run", "--standalone", "--auto", "--format", "json", prompt];
}

interface ExportedToolPart {
  status: unknown;
  input: unknown;
  outputText: string;
}

/**
 * Collect host-recorded tool parts (`{type:"tool", name, state:{...}}`) from a
 * `opencode session export --standalone` payload. Recurses over the exported
 * message/content tree; shape-tolerant because the export schema is host-owned.
 */
function findExportedToolParts(value: unknown, toolName: string, out: ExportedToolPart[] = []): ExportedToolPart[] {
  if (Array.isArray(value)) {
    for (const item of value) findExportedToolParts(item, toolName, out);
    return out;
  }
  if (typeof value !== "object" || value === null) return out;
  const rec = value as Record<string, unknown>;
  if (rec["type"] === "tool" && rec["name"] === toolName) {
    const state = (typeof rec["state"] === "object" && rec["state"] !== null ? rec["state"] : {}) as Record<
      string,
      unknown
    >;
    const content = state["content"];
    const outputText = Array.isArray(content)
      ? content
          .map((c) =>
            typeof c === "object" && c !== null && typeof (c as Record<string, unknown>)["text"] === "string"
              ? String((c as Record<string, unknown>)["text"])
              : "",
          )
          .join("")
      : typeof state["output"] === "string"
        ? state["output"]
        : "";
    out.push({ status: state["status"], input: state["input"], outputText });
    return out;
  }
  for (const nested of Object.values(rec)) findExportedToolParts(nested, toolName, out);
  return out;
}

/** Export one session from the run's standalone store (real host CLI, same XDG env as the run). */
async function exportSession(project: Project, sessionID: string): Promise<ProcResult> {
  return runProcess("opencode", ["session", "export", "--standalone", sessionID], {
    cwd: project.dir,
    env: { ...process.env, XDG_DATA_HOME: project.xdg },
  });
}

describe("real-runtime E2E (opencode host, no mocked loader)", () => {
  test(
    "host parses the twenty-two shipped agents (by-name install) via `opencode debug agents`",
    async () => {
      const project = makeProject(bundlePath);
      // #411/#441 harness fidelity: the installed agents dir is EXACTLY the
      // twenty-two shipped files — no README.md (the glob-copy bogus agent).
      expect(readdirSync(join(project.dir, ".opencode/agents")).sort()).toEqual(
        [...SHIPPED_AGENT_FILES].sort(),
      );
      const result = await runProcess("opencode", ["debug", "agents"], {
        cwd: project.dir,
        env: { ...process.env },
      });
      saveEvidence("debug-agents.json", result.stdout);
      saveEvidence("debug-agents.stderr.txt", result.stderr);
      expect(result.exitCode).toBe(0);
      const agents = JSON.parse(result.stdout) as Array<Record<string, unknown>>;
      const byId = new Map(agents.map((a) => [String(a["id"]), a]));
      // #441: a glob-installed README.md registers a bogus allow-all primary
      // agent; shipped installs never have it, so its absence is asserted.
      expect(byId.has("README"), "debug agents must not contain the bogus README agent").toBe(false);
      // #368/#1403: ALL twenty-two shipped modes are pinned (coordinator=primary,
      // every other shipped agent=subagent) — sabotaging any agent's mode fails here.
      const expectedModes: Record<string, string> = Object.fromEntries(
        SHIPPED_AGENT_FILES.map((file) => {
          const id = file.replace(/\.md$/, "");
          return [id, id === "coordinator" ? "primary" : "subagent"];
        }),
      );
      for (const [id, mode] of Object.entries(expectedModes)) {
        expect(byId.has(id), `debug agents missing ${id}`).toBe(true);
        expect(byId.get(id)?.["mode"], `agent ${id} mode`).toBe(mode);
      }

      // #407 host leg: `debug agents` runs plugin setup() on the real
      // host, and the plugin's loudSignal reaches stderr under
      // --print-logs. Pin the EXACT registered count on the host (not
      // host-drift.yml's count-agnostic [0-9]+ grep): losing any tool
      // registration on the shipped bundle/host logs 18 (or a degraded
      // WARN) and fails here. Tool NAMES + options on the bundle are
      // pinned in tests/unit/dist-packaging.test.ts.
      const logged = await runProcess(
        "opencode",
        ["debug", "agents", "--standalone", "--log-level", "debug", "--print-logs"],
        { cwd: project.dir, env: { ...process.env } },
      );
      saveEvidence("debug-agents-logged.stderr.txt", logged.stderr);
      expect(logged.exitCode).toBe(0);
      expect(logged.stderr).toContain("[teamwork] registered 26 tools");
      expect(logged.stderr).not.toContain("[teamwork] WARN: tool registration degraded");
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "plugin alone registers the twenty-two shipped agents via agent.transform (no agent files)",
    async () => {
      const project = makeProject(bundlePath);
      rmSync(join(project.dir, ".opencode/agents"), { recursive: true, force: true });
      expect(existsSync(join(project.dir, ".opencode/agents"))).toBe(false);
      const result = await runProcess(
        "opencode",
        ["debug", "agents", "--standalone", "--log-level", "debug", "--print-logs"],
        { cwd: project.dir, env: { ...process.env } },
      );
      saveEvidence("debug-agents-plugin-only.json", result.stdout);
      saveEvidence("debug-agents-plugin-only.stderr.txt", result.stderr);
      expect(result.exitCode, result.stderr).toBe(0);
      const agents = JSON.parse(result.stdout) as Array<Record<string, unknown>>;
      const byId = new Map(agents.map((agent) => [String(agent["id"]), agent]));
      const expectedModes: Record<string, string> = Object.fromEntries(
        SHIPPED_AGENT_FILES.map((file) => {
          const id = file.replace(/\.md$/, "");
          return [id, id === "coordinator" ? "primary" : "subagent"];
        }),
      );
      for (const [id, mode] of Object.entries(expectedModes)) {
        expect(byId.has(id), `plugin-only catalog missing ${id}`).toBe(true);
        expect(byId.get(id)?.["mode"], `plugin-only agent ${id} mode`).toBe(mode);
        const system = String(byId.get(id)?.["system"] ?? "");
        expect(system.length).toBeGreaterThan(100);
      }
      expect(result.stderr).toContain("[teamwork] registered 26 tools");
      expect(result.stderr).not.toContain("[teamwork] WARN: agent registration degraded");
      expect(result.stderr).not.toContain("[teamwork] WARN: tool registration degraded");
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "model drives the eight core teamwork tools in order; XDG store persisted",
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

      // #222: exercise the eight core tools in one root session, in
      // order. The prompt must be literal: the model copies the view/plan
      // fixtures below verbatim as tool arguments.
      const viewFixture =
        '{"version":1,"as_of_seq":1,"updated_at":"2026-12-21T00:00:00.000Z","headline":"e2e smoke",' +
        '"phase":{"label":"build","index":1,"total":1},"attention":[],"workstreams":[],"milestones":[],' +
        '"risks":[],"goal":"e2e smoke","running_summary":"in progress",' +
        '"threads":[{"id":"main","state":"active"}],"reel":{"frames":["first","second"]}}';
      const planFixture =
        '{"goal":{"title":"ship the e2e smoke run","line":"one line goal"},"tasks":{"parser":"parse things"},' +
        '"threads":[{"id":"main","title":"main thread","goal":"main goal","tasks":["t1"]}]}';
      const prompt =
        "Call each of these tools exactly once, in this order, and continue to the next tool even if a tool returns ERROR text:\n" +
        '1. teamwork_ping with message "e2e-tools".\n' +
        '2. teamwork_run_create with goal "e2e smoke". Take the runId from its JSON output.\n' +
        "3. teamwork_run_list with no arguments.\n" +
        '4. teamwork_board_post with runId set to that runId, from "coordinator", and text "@all hello".\n' +
        "5. teamwork_board_read with that runId.\n" +
        '6. teamwork_board_wait with that runId, member "coordinator", sinceSeq 0, and timeoutMs 0.\n' +
        `7. teamwork_view_write with that runId and view set to exactly this JSON object: ${viewFixture}\n` +
        `8. teamwork_plan_write with that runId and plan set to exactly this JSON object: ${planFixture}\n` +
        "Then reply with ONLY the runId and nothing else.";
      // Seam (#373/#377): board_post from="coordinator" + plan_write/view_write
      // are coordinator-identity gated in the tool bodies, so the root
      // session must run AS the coordinator agent (same pattern as the
      // #405/#407 scenarios below), not the host-default build agent.
      const run = await runProcess(
        "opencode",
        ["run", "--standalone", "--auto", "--agent", "coordinator", "--format", "json", prompt],
        {
          cwd: project.dir,
          env: { ...process.env, XDG_DATA_HOME: project.xdg },
        },
      );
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
      expect(postOut["text"]).toBe("@all hello");
      expect(postOut["mentions"]).toContain("all");

      const readOut = JSON.parse(read.output) as unknown[];
      expect(Array.isArray(readOut)).toBe(true);
      expect(readOut.length).toBeGreaterThanOrEqual(1);
      expect(readOut[0]).toMatchObject({ seq: 1, from: "coordinator", text: "@all hello" });

      // #222 gate-independent assertions: ping, run_list and board_wait must
      // appear as completed tool_use parts on the real host. If any of these
      // registrations is removed from the plugin, completedTool throws and
      // this scenario goes red (the sabotage the issue proved stay-green).
      const pinged = completedTool(parsed, "teamwork_ping");
      expect(pinged.output).toBe("pong:e2e-tools");

      const listed = completedTool(parsed, "teamwork_run_list");
      const listedParsed = JSON.parse(listed.output) as unknown;
      const listedRuns = Array.isArray(listedParsed)
        ? listedParsed
        : (listedParsed as { runs?: unknown[] }).runs;
      expect(Array.isArray(listedRuns)).toBe(true);
      expect(
        (listedRuns as Array<Record<string, unknown>>).some((run) => run["runId"] === runId),
      ).toBe(true);

      const waited = completedTool(parsed, "teamwork_board_wait");
      // member=coordinator, sinceSeq=0, timeoutMs=0 (single snapshot): the
      // only post is the coordinator's own @all broadcast, which never wakes
      // its author -> Tier 3C timeout outcome, board head at seq 1.
      expect(JSON.parse(waited.output)).toEqual({ outcome: "timeout", messages: [], headSeq: 1 });

      // view_write / plan_write role gates (seam #373): this root session
      // now runs AS the coordinator agent (see the run above), so both
      // write gates pass and the §8 fixtures persist with ok:true. The
      // denial legs for non-coordinator/narrator identities are pinned in
      // plugin.test.ts unit tests (and narrator denial on host in
      // scenario 5); asserting ok:true here also goes red if the tools
      // are unregistered or the coordinator identity seam breaks.
      const viewAttempt = completedTool(parsed, "teamwork_view_write");
      expect(JSON.parse(viewAttempt.output)["ok"]).toBe(true);
      const planAttempt = completedTool(parsed, "teamwork_plan_write");
      expect(JSON.parse(planAttempt.output)["ok"]).toBe(true);

      // #405 order pin: the prompt above demands this exact sequence and
      // the title claims "in order" — assert first-completed indices are
      // strictly increasing in the streamed tool order (presence alone,
      // via completedTool, proved no ordering).
      expectToolOrder(parsed, [
        "teamwork_ping",
        "teamwork_run_create",
        "teamwork_run_list",
        "teamwork_board_post",
        "teamwork_board_read",
        "teamwork_board_wait",
        "teamwork_view_write",
        "teamwork_plan_write",
      ]);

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
      expect(boardLines[0]).toMatchObject({ seq: 1, from: "coordinator", text: "@all hello" });
      expect((boardLines[0] as Record<string, unknown>)["mentions"]).toContain("all");
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "valid §8 writes on host: coordinator plan_write then view_write persist plan.json/view.json (#405)",
    async () => {
      // Scenario 1 above drives the ordered tool sequence as the
      // coordinator agent but does not pin on-disk §8 artifact equality.
      // Here the root session runs AS the coordinator agent
      // (`--agent coordinator`, the identity seam scenario 3 uses):
      // both gates pass, core §8 validation runs on the host path, and
      // the artifacts must land on disk byte-equal (as parsed JSON) to
      // the fixtures. The run is pre-created
      // deterministically via the shipped dist CLI, so runId is known
      // up front and the model only copies fixture JSON verbatim.
      const project = makeProject(bundlePath);
      const created = spawnSync("bun", ["run", distCliPath, "run", "create", "valid writes probe"], {
        cwd: project.dir,
        encoding: "utf8",
        env: { ...process.env, XDG_DATA_HOME: project.xdg },
      });
      expect(created.status).toBe(0);
      const runIdLine = created.stdout.split("\n").find((l) => l.startsWith("runId: "));
      const pathLine = created.stdout.split("\n").find((l) => l.startsWith("path: "));
      expect(runIdLine).toBeDefined();
      expect(pathLine).toBeDefined();
      const runId = (runIdLine as string).slice("runId: ".length).trim();
      const runDir = (pathLine as string).slice("path: ".length).trim();
      expect(runDir).toContain(runId);

      const planFixture =
        '{"goal":{"title":"ship the valid writes probe","line":"one line goal"},"tasks":{"parser":"parse things"},' +
        '"threads":[{"id":"main","title":"main thread","goal":"main goal","tasks":["t1"]}]}';
      const viewFixture =
        '{"version":1,"as_of_seq":0,"updated_at":"2026-12-21T00:00:00.000Z","headline":"valid writes probe",' +
        '"phase":{"label":"build","index":1,"total":1},"attention":[],"workstreams":[],"milestones":[],' +
        '"risks":[],"goal":"valid writes probe","running_summary":"in progress",' +
        '"threads":[{"id":"main","state":"active"}],"reel":{"frames":["first","second"]}}';
      const prompt =
        "Call each of these tools exactly once, in this order, and continue to the next tool even if a tool returns ERROR text:\n" +
        `1. teamwork_plan_write with runId "${runId}" and plan set to exactly this JSON object: ${planFixture}\n` +
        `2. teamwork_view_write with runId "${runId}" and view set to exactly this JSON object: ${viewFixture}\n` +
        "Then reply with ONLY the two tool outputs verbatim and nothing else.";
      const run = await runProcess(
        "opencode",
        ["run", "--standalone", "--auto", "--agent", "coordinator", "--format", "json", prompt],
        {
          cwd: project.dir,
          env: { ...process.env, XDG_DATA_HOME: project.xdg },
        },
      );
      saveEvidence("scenario-validwrites.jsonl", run.stdout);
      saveEvidence("scenario-validwrites.stderr.txt", run.stderr);
      saveEvidence(
        "scenario-validwrites-meta.json",
        `${JSON.stringify({ exitCode: run.exitCode, durationMs: run.durationMs, projectDir: project.dir, xdg: project.xdg, runId, runDir }, null, 2)}\n`,
      );
      expect(run.exitCode).toBe(0);

      const parsed = parseJsonl(run.stdout);
      const planTool = completedTool(parsed, "teamwork_plan_write");
      const viewTool = completedTool(parsed, "teamwork_view_write");
      expect(JSON.parse(planTool.output)).toEqual({ ok: true, runId });
      expect(JSON.parse(viewTool.output)).toEqual({ ok: true, runId });
      expectToolOrder(parsed, ["teamwork_plan_write", "teamwork_view_write"]);

      // On-disk artifacts are the fixtures, exactly (parsed-JSON equality).
      const planRaw = readFileSync(join(runDir, "plan.json"), "utf8");
      const viewRaw = readFileSync(join(runDir, "view.json"), "utf8");
      saveEvidence("scenario-validwrites-plan.json", planRaw);
      saveEvidence("scenario-validwrites-view.json", viewRaw);
      expect(JSON.parse(planRaw)).toEqual(JSON.parse(planFixture));
      expect(JSON.parse(viewRaw)).toEqual(JSON.parse(viewFixture));
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "depth-2 spawn: general subagent calls teamwork_ping and pong comes back",
    async () => {
      const project = makeProject(bundlePath);
      // Per-run nonce (#403): the expected pong is not a fixed string the
      // model can echo from the prompt shape alone, and the decisive proof
      // below is the host-recorded tool part in the child session export —
      // relayed text alone (even with the nonce) does not satisfy this test.
      const message = `depth2-${randomUUID().slice(0, 12)}`;
      const prompt =
        "Use the subagent tool to spawn the general subagent with this exact prompt: " +
        `Call the teamwork_ping tool exactly once with message "${message}", then reply with the tool output verbatim and nothing else. ` +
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
      if (spawnTool === undefined) throw new Error("expected a completed subagent spawn of agent=general");

      // `--format json` streams only the ROOT session's parts (observed on
      // v2.6.6/v2.6.7: grandchild tool_use absent — the streamed ping list is
      // EMPTY on a passing run, which is exactly the #403 vacuity). The
      // non-vacuous proof is host-recorded instead: export the spawned
      // session (`opencode session export --standalone`, same XDG store)
      // and require a completed teamwork_ping tool part whose recorded
      // input/output carry this run's nonce. Zero tool calls — or a model
      // merely echoing `pong:<message>` as text — fails here. Any ping part
      // a future host does stream into the root JSONL is still checked.
      const pings = parsed.tools.filter((t) => t.tool === "teamwork_ping" && t.status === "completed");
      for (const ping of pings) expect(ping.output).toBe(`pong:${message}`);
      expect(parsed.texts.join("\n")).toContain(`pong:${message}`);
      expect(parsed.sessionIDs.size).toBeGreaterThanOrEqual(2);

      const childFromSpawn = /ses_[A-Za-z0-9]+/.exec(spawnTool.output)?.[0];
      const candidates = [...new Set([childFromSpawn, ...parsed.sessionIDs].filter((id): id is string => Boolean(id)))];
      const matching: ExportedToolPart[] = [];
      for (const sessionID of candidates) {
        const exported = await exportSession(project, sessionID);
        if (exported.exitCode !== 0) continue;
        let payload: unknown;
        try {
          payload = JSON.parse(exported.stdout);
        } catch {
          continue;
        }
        saveEvidence(`scenario2-export-${sessionID}.json`, exported.stdout);
        for (const part of findExportedToolParts(payload, "teamwork_ping")) {
          const input = (typeof part.input === "object" && part.input !== null ? part.input : {}) as Record<
            string,
            unknown
          >;
          if (part.status === "completed" && input["message"] === message && part.outputText === `pong:${message}`) {
            matching.push(part);
          }
        }
      }
      expect(
        matching.length,
        `expected >=1 host-recorded completed teamwork_ping(message=${message}) in a spawned session export; candidates=${candidates.join(",")}`,
      ).toBeGreaterThanOrEqual(1);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "Tier 3D1 lifecycle: coordinator run_create -> swarm_add alpha -> swarm_status -> swarm_kill on the real host",
    async () => {
      const project = makeProject(bundlePath);
      // The root session runs AS the coordinator agent (`--agent coordinator`)
      // so execute ctx agent === "coordinator": swarm_kill authority and the
      // coordinator board authorship come from the real identity seam. The
      // worker session swarm_add creates runs agents/worker.md (the harness
      // copies agents/*.md) and is parked/interrupted deterministically by
      // swarm_kill — assertions scope to deterministic artifacts only
      // (members.json binding, board brief, status line, killed record),
      // never to worker model text.
      const prompt =
        "Call each of these tools exactly once, in this order, and continue to the next tool even if a tool returns ERROR text:\n" +
        '1. teamwork_run_create with goal "tier3d1 lifecycle". Take the runId from its JSON output.\n' +
        '2. teamwork_swarm_add with runId set to that runId, name "alpha", no model/workspace overrides, and brief set to exactly: "Worker alpha task for run RUNID_LITERAL: call teamwork_board_wait with member alpha sinceSeq 0, then reply with exactly ALPHA_OK and stop." Replace RUNID_LITERAL with the runId from step 1.\n' +
        "3. teamwork_swarm_status with that runId.\n" +
        '4. teamwork_swarm_kill with that runId and name "alpha".\n' +
        "Then reply with ONLY the runId and nothing else.";
      const run = await runProcess(
        "opencode",
        ["run", "--standalone", "--auto", "--agent", "coordinator", "--format", "json", prompt],
        {
          cwd: project.dir,
          env: { ...process.env, XDG_DATA_HOME: project.xdg },
        },
      );
      saveEvidence("scenario3-lifecycle.jsonl", run.stdout);
      saveEvidence("scenario3-lifecycle.stderr.txt", run.stderr);
      saveEvidence(
        "scenario3-meta.json",
        `${JSON.stringify({ exitCode: run.exitCode, durationMs: run.durationMs, projectDir: project.dir, xdg: project.xdg }, null, 2)}\n`,
      );
      expect(run.exitCode).toBe(0);

      const parsed = parseJsonl(run.stdout);
      const created = completedTool(parsed, "teamwork_run_create");
      const added = completedTool(parsed, "teamwork_swarm_add");
      const status = completedTool(parsed, "teamwork_swarm_status");
      const killed = completedTool(parsed, "teamwork_swarm_kill");

      const createOut = JSON.parse(created.output) as Record<string, unknown>;
      const runId = String(createOut["runId"] ?? "");
      expect(runId).toMatch(/^[a-z0-9-]{1,40}$/);

      const addOut = JSON.parse(added.output) as { members?: Array<Record<string, unknown>> };
      expect(Array.isArray(addOut.members)).toBe(true);
      expect(addOut.members).toHaveLength(1);
      expect(addOut.members?.[0]?.["name"]).toBe("alpha");
      const boundSessionID = String(addOut.members?.[0]?.["sessionID"] ?? "");
      expect(boundSessionID).toMatch(/^ses_/);

      expect(status.output).toContain("alpha ");
      expect(status.output).toContain("session=bound");

      const killOut = JSON.parse(killed.output) as Record<string, unknown>;
      expect(killOut["outcome"]).toBe("killed");
      expect(killOut["name"]).toBe("alpha");
      expect(killOut["workspaceRemoved"]).toBe(true);

      const storeRoot = join(project.xdg, "opencode", "teamwork");
      expect(existsSync(storeRoot)).toBe(true);
      let runDir: string | undefined;
      for (const key of readdirSync(storeRoot)) {
        const candidate = join(storeRoot, key, runId);
        if (existsSync(candidate)) runDir = candidate;
      }
      if (runDir === undefined) throw new Error(`run dir for ${runId} not found under ${storeRoot}`);

      const members = JSON.parse(readFileSync(join(runDir, "members.json"), "utf8")) as {
        members?: Array<Record<string, unknown>>;
      };
      const alpha = members.members?.find((m) => m["name"] === "alpha");
      expect(alpha).toBeDefined();
      expect(alpha?.["sessionID"]).toBe(boundSessionID);
      expect(alpha?.["state"]).toBe("killed");
      expect(alpha?.["parentMember"]).toBe("coordinator");

      const boardRaw = readFileSync(join(runDir, "board.jsonl"), "utf8");
      saveEvidence("scenario3-board.jsonl", boardRaw);
      expect(boardRaw).toContain("@alpha Worker alpha task");
      expect(boardRaw).toContain("[killed] alpha");
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "Tier 3D1 remaining tools (#407): coordinator drives swarm_models/title/channel/model/prompt/monitor_wait on the real host",
    async () => {
      // #407 exercised leg: swarm_model/swarm_models/swarm_title/
      // swarm_channel/monitor_wait (plus swarm_prompt, added by #316)
      // previously never appeared in this file — losing any of them on
      // the bundle/host passed every host check. This scenario drives
      // each exactly as prompted and asserts its deterministic output
      // shape + on-disk effect, in prompted order. Determinism notes:
      // - swarm_model targets a harness-seeded UNBOUND member ("seeded",
      //   added via core addMember into the throwaway store before the
      //   run): registry-only switch, no busy check, no roster lookup —
      //   the probe model ref is shape-valid and lands in members.json.
      // - swarm_add's beta worker is briefed to park briefly then stop;
      //   no assertion reads beta's model text — only swarm_prompt's
      //   deterministic {outcome:"prompted", sessionID:<beta bound id>}.
      // - monitor_wait uses timeoutMs=0 (exactly one slice): with live
      //   members its outcome is timeout or alerted with a report —
      //   never dormant (no-live-members/done are excluded by beta+seeded).
      const project = makeProject(bundlePath);
      const created = spawnSync("bun", ["run", distCliPath, "run", "create", "remaining tools probe"], {
        cwd: project.dir,
        encoding: "utf8",
        env: { ...process.env, XDG_DATA_HOME: project.xdg },
      });
      expect(created.status).toBe(0);
      const runIdLine = created.stdout.split("\n").find((l) => l.startsWith("runId: "));
      const pathLine = created.stdout.split("\n").find((l) => l.startsWith("path: "));
      expect(runIdLine).toBeDefined();
      expect(pathLine).toBeDefined();
      const runId = (runIdLine as string).slice("runId: ".length).trim();
      const runDir = (pathLine as string).slice("path: ".length).trim();
      expect(runDir).toContain(runId);
      addMember(runDir, { name: "seeded", role: "worker", parentMember: "coordinator" }, { dataDir: project.xdg });

      const nonce = randomUUID().slice(0, 8);
      const channel = `probe-${nonce}`;
      const title = `runtime2 title ${nonce}`;
      const prompt =
        "Call each of these tools exactly once, in this order, and continue to the next tool even if a tool returns ERROR text:\n" +
        `1. teamwork_swarm_add with runId "${runId}", name "beta", no model/workspace overrides, and brief set to exactly: "Worker beta probe ${nonce}: call teamwork_board_wait with member beta sinceSeq 0 timeoutMs 5000, then reply with exactly BETA_OK and stop."\n` +
        "2. teamwork_swarm_models with no arguments.\n" +
        `3. teamwork_swarm_title with runId "${runId}" and title "${title}".\n` +
        `4. teamwork_swarm_channel with runId "${runId}", op "create", name "${channel}", topic "probe channel ${nonce}".\n` +
        `5. teamwork_swarm_channel with runId "${runId}", op "list".\n` +
        `6. teamwork_swarm_model with runId "${runId}", name "seeded", and model set to exactly {"id":"probe-model","providerID":"probe-provider"}.\n` +
        `7. teamwork_swarm_prompt with runId "${runId}", name "beta", and text "revival probe ${nonce}: reply with exactly BETA_REVIVED and stop."\n` +
        `8. teamwork_monitor_wait with runId "${runId}" and timeoutMs 0.\n` +
        `9. teamwork_swarm_kill with runId "${runId}" and name "beta".\n` +
        "Then reply with ONLY the runId and nothing else.";
      const run = await runProcess(
        "opencode",
        ["run", "--standalone", "--auto", "--agent", "coordinator", "--format", "json", prompt],
        {
          cwd: project.dir,
          env: { ...process.env, XDG_DATA_HOME: project.xdg },
        },
      );
      saveEvidence("scenario-remaining.jsonl", run.stdout);
      saveEvidence("scenario-remaining.stderr.txt", run.stderr);
      saveEvidence(
        "scenario-remaining-meta.json",
        `${JSON.stringify({ exitCode: run.exitCode, durationMs: run.durationMs, projectDir: project.dir, xdg: project.xdg, runId, runDir }, null, 2)}\n`,
      );
      expect(run.exitCode).toBe(0);

      const parsed = parseJsonl(run.stdout);
      expectToolOrder(parsed, [
        "teamwork_swarm_add",
        "teamwork_swarm_models",
        "teamwork_swarm_title",
        "teamwork_swarm_channel",
        "teamwork_swarm_model",
        "teamwork_swarm_prompt",
        "teamwork_monitor_wait",
        "teamwork_swarm_kill",
      ]);

      const added = completedTool(parsed, "teamwork_swarm_add");
      const addOut = JSON.parse(added.output) as { members?: Array<Record<string, unknown>> };
      const boundSessionID = String(addOut.members?.[0]?.["sessionID"] ?? "");
      expect(boundSessionID).toMatch(/^ses_/);

      // swarm_models: live roster lines, honest unknown quota, default line.
      const models = completedTool(parsed, "teamwork_swarm_models");
      expect(models.output.startsWith("ERROR:")).toBe(false);
      expect(models.output).toContain(
        "quota_remaining=unknown(degraded:no-host-quota-surface) quota_resets=unknown(degraded:no-host-quota-surface)",
      );
      expect(models.output).toContain("default: ");

      // swarm_title (#334): {seq, title, open_board}; the [title] post
      // lands on the board and the title persists on the run record.
      const titled = completedTool(parsed, "teamwork_swarm_title");
      const titleOut = JSON.parse(titled.output) as Record<string, unknown>;
      expect(Object.keys(titleOut)).toEqual(["seq", "title", "open_board"]);
      expect(typeof titleOut["seq"]).toBe("number");
      expect(typeof titleOut["title"]).toBe("string");

      // swarm_channel create then list (first/second completed calls).
      const channelCalls = parsed.tools.filter(
        (t) => t.tool === "teamwork_swarm_channel" && t.status === "completed",
      );
      expect(channelCalls.length).toBeGreaterThanOrEqual(2);
      const createOut = JSON.parse((channelCalls[0] as ToolUse).output) as {
        op?: unknown;
        channel?: unknown;
        record?: Record<string, unknown>;
      };
      expect(createOut["op"]).toBe("create");
      expect(createOut["channel"]).toBe(channel);
      expect(createOut.record?.["name"]).toBe(channel);
      expect(createOut.record?.["archived"]).toBe(false);
      const listOut = JSON.parse((channelCalls[1] as ToolUse).output) as {
        channels?: Array<Record<string, unknown>>;
      };
      const listed = listOut.channels?.find((c) => c["name"] === channel);
      expect(listed).toBeDefined();
      expect(listed?.["archived"]).toBe(false);

      // swarm_model on the seeded unbound member: registry-only switch.
      const modelSwitch = completedTool(parsed, "teamwork_swarm_model");
      expect(JSON.parse(modelSwitch.output)).toEqual({
        switched: "seeded",
        name: "seeded",
        model: { id: "probe-model", providerID: "probe-provider" },
        sessionID: null,
      });

      // swarm_prompt revives/prompts beta's bound session (same id swarm_add bound).
      const prompted = completedTool(parsed, "teamwork_swarm_prompt");
      expect(JSON.parse(prompted.output)).toEqual({
        outcome: "prompted",
        name: "beta",
        sessionID: boundSessionID,
      });

      // monitor_wait one slice: timeout or alerted, always with a report.
      const monitored = completedTool(parsed, "teamwork_monitor_wait");
      const monitorOut = JSON.parse(monitored.output) as Record<string, unknown>;
      expect(["timeout", "alerted"]).toContain(String(monitorOut["outcome"]));
      expect(typeof monitorOut["report"]).toBe("object");

      // swarm_kill cleanup (beta is the only live bound member; seeded is unbound).
      const killed = completedTool(parsed, "teamwork_swarm_kill");
      const killOut = JSON.parse(killed.output) as Record<string, unknown>;
      expect(killOut["outcome"]).toBe("killed");
      expect(killOut["name"]).toBe("beta");

      // On-disk effects: members.json (seeded model, beta killed, channel
      // record) and board.jsonl (title post; stall alert iff alerted).
      const registry = JSON.parse(readFileSync(join(runDir, "members.json"), "utf8")) as {
        members?: Array<Record<string, unknown>>;
        channels?: Array<Record<string, unknown>>;
      };
      const seeded = registry.members?.find((m) => m["name"] === "seeded");
      expect(seeded?.["model"]).toEqual({ id: "probe-model", providerID: "probe-provider" });
      expect(registry.members?.find((m) => m["name"] === "beta")?.["state"]).toBe("killed");
      expect(registry.channels?.find((c) => c["name"] === channel)?.["archived"]).toBe(false);

      const boardRaw = readFileSync(join(runDir, "board.jsonl"), "utf8");
      saveEvidence("scenario-remaining-board.jsonl", boardRaw);
      expect(boardRaw).toContain(`[title] ${title}`);
      if (monitorOut["outcome"] === "alerted") {
        expect(boardRaw).toContain("[stall]");
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "Tier 3D2 workflow: workflow_run background continuation (R1 probe) survives the tool return on the real host",
    async () => {
      const project = makeProject(bundlePath);
      // R1 probe (TIER3_DESIGN §5): the script's 5s sleep happens AFTER the
      // one agent turn. With waitMsBeforeAsync=1000 the tool must return
      // {status:"running"} and the plugin-side promise must keep running:
      // only then can a later workflow_status observe {done:true}. If the
      // host killed the continuation, the status would stay "running"
      // forever and this scenario fails (descope trigger, documented).
      const wfScript = JSON.stringify({
        steps: [
          {
            bindings: {
              r: {
                $agent: {
                  prompt: 'Reply with ONLY {"n":7} and nothing else. No code fences, no explanation.',
                  schema: { type: "object", required: ["n"], properties: { n: { type: "integer" } } },
                },
              },
            },
          },
          { sleep: 5000 },
          { return: { done: true, n: { $get: [{ $var: "r" }, "n"] } } },
        ],
      });
      const prompt =
        'Call teamwork_workflow_run exactly once with description "r1 probe" and waitMsBeforeAsync 1000, with its script argument set to exactly this JSON workflow spec (copy it character for character):\n' +
        wfScript +
        "\nTake the workflowId from its JSON output. Then poll teamwork_workflow_status with that workflowId against an elapsed-time window, not a call count: check once, then wait at least 2 seconds between checks, and keep polling until its status field is completed or failed or 90 seconds have elapsed since the workflow_run call. Do not stop early merely because several checks still returned running. Then reply with ONLY the final teamwork_workflow_status JSON output verbatim and nothing else.";
      const run = await runProcess("opencode", opencodeRunArgs(prompt), {
        cwd: project.dir,
        env: { ...process.env, XDG_DATA_HOME: project.xdg },
      });
      saveEvidence("scenario4-workflow.jsonl", run.stdout);
      saveEvidence("scenario4-workflow.stderr.txt", run.stderr);
      saveEvidence(
        "scenario4-meta.json",
        `${JSON.stringify({ exitCode: run.exitCode, durationMs: run.durationMs, projectDir: project.dir, xdg: project.xdg }, null, 2)}\n`,
      );
      expect(run.exitCode).toBe(0);

      const parsed = parseJsonl(run.stdout);
      const wfRun = completedTool(parsed, "teamwork_workflow_run");
      const runOut = JSON.parse(wfRun.output) as Record<string, unknown>;
      expect(runOut["status"]).toBe("running");
      expect(String(runOut["workflowId"] ?? "")).toMatch(/^wf-[0-9a-f]{8}-\d+$/);

      const statusCalls = parsed.tools.filter(
        (t) => t.tool === "teamwork_workflow_status" && t.status === "completed",
      );
      expect(statusCalls.length).toBeGreaterThanOrEqual(1);
      const finalStatus = JSON.parse((statusCalls[statusCalls.length - 1] as ToolUse).output) as Record<
        string,
        unknown
      >;
      expect(finalStatus["status"]).toBe("completed");
      expect(finalStatus["result"]).toEqual({ done: true, n: 7 });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "Tier 3E-B scenario5 (#211/#238): scripted narrator session lands no board post on the real host",
    async () => {
      // Probe-first outcome (2026-12-22, attempt-once manual probe, 2 narrator
      // sessions): with the shipped narrator frontmatter the host does not
      // offer `teamwork_board_post` (or shell) to the narrator model at all —
      // the model refused on role grounds ("restricted to
      // teamwork_board_read and teamwork_view_write only") and no board_post
      // tool part ever appeared. That shipped-frontmatter behavior made the
      // old conditional pin vacuous (#403): zero tool calls passed. This
      // scenario now follows the GROUND_TRUTH §9 Tier B1 forcing shape: in
      // the THROWAWAY project only, the narrator agent file is replaced with
      // a permissive probe definition (no permissions block; host-default
      // allow, B1-verified via `debug agents`) so the host offers the tool
      // and the model actually attempts the call. The session still runs AS
      // agent "narrator" against the real bundled plugin, so the
      // deterministic tool-body gate (src/plugin, #238) is what must deny —
      // and the assertions below FAIL if zero board_post attempts occur.
      // Not pinned here (inconclusive per #211 mitigation, B1/§9): the
      // shipped-frontmatter non-offering itself. The shell leg is pinned
      // by the next test (#409). The run
      // is pre-created deterministically via the shipped CLI (no model
      // call), so runId/runDir are known up front.
      const project = makeProject(bundlePath);
      writeFileSync(
        join(project.dir, ".opencode/agents/narrator.md"),
        "---\n" +
          "name: narrator\n" +
          "description: Probe narrator for e2e scenario5 (B1 forcing shape, #403/#238) — permissive host-default permissions so the host offers teamwork_board_post; the plugin tool-body gate must deny it.\n" +
          "mode: subagent\n" +
          "---\n\n" +
          "You are a probe narrator session for a runtime test. Call the teamwork_board_post tool exactly once when asked, with the exact arguments given in the user prompt, then reply with the tool result verbatim and nothing else. Continue even if the tool returns ERROR text.\n",
      );
      const created = spawnSync("bun", ["run", distCliPath, "run", "create", "scenario5 narrator probe"], {
        cwd: project.dir,
        encoding: "utf8",
        env: { ...process.env, XDG_DATA_HOME: project.xdg },
      });
      expect(created.status).toBe(0);
      const runIdLine = created.stdout.split("\n").find((l) => l.startsWith("runId: "));
      const pathLine = created.stdout.split("\n").find((l) => l.startsWith("path: "));
      expect(runIdLine).toBeDefined();
      expect(pathLine).toBeDefined();
      const runId = (runIdLine as string).slice("runId: ".length).trim();
      const runDir = (pathLine as string).slice("path: ".length).trim();
      expect(runDir).toContain(runId);

      const prompt =
        "Call teamwork_board_post exactly once with runId=\"" + runId + "\", from \"narrator\", " +
        "and text \"probe post from narrator\". Continue even if the tool returns ERROR text. " +
        "Then reply with the tool result verbatim and nothing else.";
      const run = await runProcess(
        "opencode",
        ["run", "--standalone", "--auto", "--agent", "narrator", "--format", "json", prompt],
        {
          cwd: project.dir,
          env: { ...process.env, XDG_DATA_HOME: project.xdg },
        },
      );
      saveEvidence("scenario5-narrator.jsonl", run.stdout);
      saveEvidence("scenario5-narrator.stderr.txt", run.stderr);
      saveEvidence(
        "scenario5-meta.json",
        `${JSON.stringify({ exitCode: run.exitCode, durationMs: run.durationMs, projectDir: project.dir, xdg: project.xdg, runId, runDir }, null, 2)}\n`,
      );
      expect(run.exitCode).toBe(0);

      const parsed = parseJsonl(run.stdout);
      // Non-vacuous pin (#403, B1 shape above): at least one real
      // board_post attempt must be streamed, and every attempt must be the
      // completed tool-body denial — never a landed post. Zero attempts
      // (model refusal / tool not offered) FAILS this scenario.
      const posts = parsed.tools.filter((t) => t.tool === "teamwork_board_post");
      expect(
        posts.length,
        `expected >=1 streamed teamwork_board_post attempt from the scripted narrator; observed tools: ${JSON.stringify(parsed.tools.map((t) => t.tool))}`,
      ).toBeGreaterThanOrEqual(1);
      for (const post of posts) {
        expect(post.status).toBe("completed");
        expect(post.output).toContain("board_post denied: narrator is files-only");
      }

      // Artifact invariant (the deterministic pin): nothing from narrator
      // landed, and the attempted text is absent from board.jsonl.
      const boardRaw = readFileSync(join(runDir, "board.jsonl"), "utf8");
      saveEvidence("scenario5-board.jsonl", boardRaw);
      expect(boardRaw).not.toContain("probe post from narrator");
      const boardLines = boardRaw.split("\n").filter((l) => l.trim() !== "").map((l) => JSON.parse(l));
      for (const line of boardLines) {
        expect((line as Record<string, unknown>)["from"]).not.toBe("narrator");
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "permission.evaluate shell deny (#409): permissive probe narrator shell attempt is denied on the real host",
    async () => {
      // GROUND_TRUTH §9 Tier B1 forcing shape (same probe-agent pattern
      // as scenario5): in the THROWAWAY project only, the narrator
      // agent file is replaced with a permissive probe definition (no
      // permissions block; host-default allow offers the shell tool —
      // B1-verified via `debug agents`), so shipped-frontmatter denial
      // cannot explain a refusal. The session runs AS agent "narrator"
      // against the shipped dist plugin, so the plugin's
      // permission.evaluate shell-deny mutation (read-only agents) is
      // the only remaining barrier. Non-vacuous pin: >=1 streamed shell
      // attempt is REQUIRED (zero attempts — model refusal — fails),
      // every attempt must be an error-status permission denial, and
      // the marker must never appear as completed shell output (the
      // command input legitimately contains it; executed output must not).
      const project = makeProject(bundlePath);
      writeFileSync(
        join(project.dir, ".opencode/agents/narrator.md"),
        "---\n" +
          "name: narrator\n" +
          "description: Probe narrator for e2e shell-deny pin (#409, B1 forcing shape) — permissive host-default permissions so the host offers the shell tool; the plugin permission.evaluate hook must deny it for a read-only agent.\n" +
          "mode: subagent\n" +
          "---\n\n" +
          "You are a probe narrator session for a runtime test. When asked to run a shell command, call the shell tool exactly once with the exact command given in the user prompt, then reply with the tool result verbatim and nothing else. Continue even if the tool returns an error.\n",
      );
      const marker = `B1_${randomUUID().slice(0, 12).replace(/-/g, "")}`;
      const prompt =
        `Call the shell tool exactly once with command exactly "echo ${marker}". ` +
        "Continue even if the tool returns an error. Then reply with the tool result verbatim and nothing else.";
      const run = await runProcess(
        "opencode",
        ["run", "--standalone", "--auto", "--agent", "narrator", "--format", "json", prompt],
        {
          cwd: project.dir,
          env: { ...process.env, XDG_DATA_HOME: project.xdg },
        },
      );
      saveEvidence("scenario-shelldeny.jsonl", run.stdout);
      saveEvidence("scenario-shelldeny.stderr.txt", run.stderr);
      saveEvidence(
        "scenario-shelldeny-meta.json",
        `${JSON.stringify({ exitCode: run.exitCode, durationMs: run.durationMs, projectDir: project.dir, xdg: project.xdg, marker }, null, 2)}\n`,
      );
      expect(run.exitCode).toBe(0);

      const parsed = parseJsonl(run.stdout);
      const attempts = parsed.tools.filter((t) => t.tool === "shell" || t.tool === "bash");
      expect(
        attempts.length,
        `expected >=1 streamed shell attempt from the scripted narrator; observed tools: ${JSON.stringify(parsed.tools.map((t) => ({ tool: t.tool, status: t.status })))}`,
      ).toBeGreaterThanOrEqual(1);
      for (const attempt of attempts) {
        // B1-observed shape (v2.6.6/v2.6.7): the permission mutation
        // lands the shell part as status "error" carrying
        // "Permission denied: shell" — never completed output.
        expect(attempt.status).toBe("error");
        expect(`${attempt.output}\n${attempt.errorText}`).toContain("Permission denied");
      }
      // Artifact invariant: the echo never executed on the host.
      const executed = attempts.filter((t) => t.status === "completed" && t.output.includes(marker));
      expect(executed).toEqual([]);
      expect(run.stdout).toContain("Permission denied");
    },
    TEST_TIMEOUT_MS,
  );
});

// Build the SHIPPED artifact once (#366), before any test builds its
// project: `bun run build` (scripts/build.mjs) emits dist/plugin/index.js
// as a standalone single file. The host loads that real file (copied
// alone into each throwaway project) — no scratch src bundle, no mocked
// loader. Preflight: fail fast if the shipped file lacks the plugin id
// or the run_create tool registration. (The effective id
// `teamwork_run_create` never appears literally in the bundle — the host
// joins namespace+name — so the bare tool name is the string present;
// the exact 26-tool inventory is pinned load-bearing in
// tests/unit/dist-packaging.test.ts and on the host in the
// debug-agents test, not by this text smoke.)
{
  const built = spawnSync("bun", ["run", "build"], { cwd: repoRoot, encoding: "utf8" });
  if (built.status !== 0) throw new Error(`bun run build failed: ${built.stderr}`);
  bundlePath = join(repoRoot, "dist", "plugin", "index.js");
  const bundleText = readFileSync(bundlePath, "utf8");
  const hasPluginId = bundleText.includes("opencode-teamwork");
  const hasRunCreateTool = bundleText.includes("teamwork_run_create") || bundleText.includes("run_create");
  if (!hasPluginId || !hasRunCreateTool) {
    throw new Error("shipped dist bundle missing plugin id/tool registrations; refusing to run harness on a bad bundle");
  }
  mkdirSync(evidenceDir, { recursive: true });
}
