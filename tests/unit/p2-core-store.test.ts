import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  RunError,
  addMember,
  appendBoardMessage,
  createRun,
  listMembers,
  loadRun,
  readBoard,
  reapOrphanRunDir,
} from "../../src/core/index.ts";

const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function makeTemp(): { root: string; xdg: string; project: string } {
  const root = mkdtempSync(join(tmpdir(), "teamwork-p2-core-store-"));
  tempRoots.push(root);
  const xdg = join(root, "xdg");
  const project = join(root, "project");
  mkdirSync(project, { recursive: true });
  return { root, xdg, project };
}

function captureError(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return undefined;
}

/** Legacy v1/v2 project key formula (31-char slug + 8-hex suffix). */
function legacyProjectKey(projectDir: string): string {
  const canonical = realpathSync.native(projectDir);
  const slug = canonical.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+/, "").replace(/-+$/, "");
  const base = (slug === "" ? "project" : slug).slice(0, 31).replace(/-+$/, "");
  const suffix = createHash("sha256").update(canonical).digest("hex").slice(0, 8);
  return `${base}-${suffix}`;
}

describe("core-store P2 regressions", () => {
  test("createRun refuses a symlinked legacy store component and leaves the out-of-store directory untouched (#574)", () => {
    const { root, xdg, project } = makeTemp();
    const victimRoot = join(root, "victim");
    const victimRun = join(victimRoot, "run-victim");
    mkdirSync(victimRun, { recursive: true });
    const victimBoard = '{"seq":1,"text":"outside-store data"}\n';
    const victimMembers = '{"version":1,"members":[],"channels":[]}\n';
    writeFileSync(join(victimRun, "board.jsonl"), victimBoard);
    writeFileSync(join(victimRun, "members.json"), victimMembers);
    // Orphan-shaped (only init files, no run.json), aged past the 60s
    // orphan grace period so a symlink-following sweep would reap it.
    const aged = new Date(Date.now() - 10 * 60_000);
    utimesSync(victimRun, aged, aged);

    const storeDir = join(xdg, "opencode", "teamwork");
    mkdirSync(storeDir, { recursive: true });
    symlinkSync(victimRoot, join(storeDir, legacyProjectKey(project)));

    const error = captureError(() => createRun(project, { dataDir: xdg, runId: "run-victim" }));
    expect(error).toBeInstanceOf(RunError);
    expect(["symlink", "containment"]).toContain((error as RunError).code);
    expect(existsSync(victimRun)).toBe(true);
    expect(readFileSync(join(victimRun, "board.jsonl"), "utf8")).toBe(victimBoard);
    expect(readFileSync(join(victimRun, "members.json"), "utf8")).toBe(victimMembers);
  });

  test("createRun never reaps away a published run whose run.json went missing (#573)", () => {
    const { xdg, project } = makeTemp();
    const opts = { dataDir: xdg };
    const runId = "precious-run";
    const run = createRun(project, { runId, goal: "history", ...opts });
    addMember(run.runDir, { name: "alice" }, opts);
    appendBoardMessage(run.runDir, { from: "coordinator", text: "@alice critical instructions" }, opts);
    appendBoardMessage(run.runDir, { from: "alice", text: "result of work" }, opts);
    const boardPath = join(run.runDir, "board.jsonl");
    const membersPath = join(run.runDir, "members.json");
    const boardBefore = readFileSync(boardPath, "utf8");
    const membersBefore = readFileSync(membersPath, "utf8");
    rmSync(join(run.runDir, "run.json"));
    const aged = new Date(Date.now() - 5 * 60_000);
    utimesSync(run.runDir, aged, aged);

    // A published run missing run.json is not a proven mid-create orphan.
    // Reaping it would destroy board history and members; refusing or
    // healing must preserve the original files.
    const error = captureError(() => createRun(project, { runId, goal: "new", ...opts }));

    expect(existsSync(run.runDir)).toBe(true);
    expect(readFileSync(boardPath, "utf8")).toBe(boardBefore);
    expect(readFileSync(membersPath, "utf8")).toBe(membersBefore);
    if (error !== undefined) {
      expect(error).toBeInstanceOf(RunError);
    } else {
      // If creation healed/adopted the run instead of refusing, the run
      // must remain loadable with its original history and members.
      expect(loadRun(run.runDir, opts).runId).toBe(runId);
      expect(readBoard(run.runDir, 0, opts).length).toBe(2);
      expect(listMembers(run.runDir, opts).some((member) => member.name === "alice")).toBe(true);
    }
  });

  test("reapOrphanRunDir refuses a published run missing run.json (#573)", () => {
    const { xdg, project } = makeTemp();
    const opts = { dataDir: xdg };
    const run = createRun(project, { runId: "published-no-record", goal: "history", ...opts });
    addMember(run.runDir, { name: "alice" }, opts);
    appendBoardMessage(run.runDir, { from: "alice", text: "keep me" }, opts);
    const boardPath = join(run.runDir, "board.jsonl");
    const boardBefore = readFileSync(boardPath, "utf8");
    rmSync(join(run.runDir, "run.json"));
    const aged = new Date(Date.now() - 5 * 60_000);
    utimesSync(run.runDir, aged, aged);
    expect(reapOrphanRunDir(run.runDir, opts)).toBe(false);
    expect(readFileSync(boardPath, "utf8")).toBe(boardBefore);
    expect(listMembers(run.runDir, opts).some((member) => member.name === "alice")).toBe(true);
  });

  test(
    "100 concurrent writers on a 400k-line board all acquire the lock and append (#572)",
    async () => {
      const { root, xdg, project } = makeTemp();
      const opts = { dataDir: xdg };
      const run = createRun(project, { runId: "starve", ...opts });
      const boardPath = join(run.runDir, "board.jsonl");
      const seededLines = 400_000;
      const writerCount = 100;

      // Seed a large valid board so whole-board validation under the board
      // lock makes each writer hold the lock for ~O(board size) at base,
      // starving later writers past the fixed 10s lock deadline.
      // CodeQL js/file-system-race: ONE descriptor for the whole test —
      // seed through it, keep it open across the writers, verify through
      // it (absolute-position reads). No second name-based open of
      // boardPath after the seed check/open.
      const fd = openSync(boardPath, "w+");
      try {
        let chunk: string[] = [];
        for (let i = 1; i <= seededLines; i += 1) {
          chunk.push(
            JSON.stringify({
              seq: i,
              from: "coordinator",
              text: "m",
              mentions: [],
              channel: "main",
              channels: [],
              kind: "message",
            }),
          );
          if (chunk.length === 5_000 || i === seededLines) {
            writeSync(fd, `${chunk.join("\n")}\n`);
            chunk = [];
          }
        }
      } catch (error) {
        closeSync(fd);
        throw error;
      }
      // CR #488: the seed descriptor stays open across writer execution
      // (verification reads through it), so wrap everything after seeding
      // in try/finally — a writer spawn/validation failure must not leak
      // the descriptor until process exit. The verify block below closes
      // it on the success path; this outer finally is the failure path
      // (closeSync on an already-closed fd throws EBADF — guard via the
      // flag so success doesn't double-close).
      let fdClosed = false;
      const closeFdOnce = (): void => {
        if (fdClosed) return;
        fdClosed = true;
        closeSync(fd);
      };
      try {
      const corePath = new URL("../../src/core/index.ts", import.meta.url).pathname;
      const scriptPath = join(root, "writer.ts");
      writeFileSync(
        scriptPath,
        [
          `import { appendBoardMessage } from ${JSON.stringify(corePath)};`,
          "const [runDir, dataDir, id] = process.argv.slice(2);",
          "try {",
          "  const message = appendBoardMessage(runDir, { from: 'coordinator', text: `w${id}` }, { dataDir });",
          "  console.log(`OK ${id} ${message.seq}`);",
          "} catch (error) {",
          "  const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : 'unknown';",
          "  const message = error instanceof Error ? error.message : String(error);",
          "  console.log(`THROW ${id} ${code} ${message}`);",
          "  process.exitCode = 1;",
          "}",
          "",
        ].join("\n"),
      );

      interface WriterResult {
        id: number;
        status: number | null;
        stdout: string;
        stderr: string;
      }
      const runWriter = (id: number) =>
        new Promise<WriterResult>((resolvePromise) => {
          const child = spawn(process.execPath, [scriptPath, run.runDir, xdg, String(id)], {
            stdio: ["ignore", "pipe", "pipe"],
          });
          let stdout = "";
          let stderr = "";
          child.stdout.on("data", (chunk: Buffer | string) => {
            stdout += String(chunk);
          });
          child.stderr.on("data", (chunk: Buffer | string) => {
            stderr += String(chunk);
          });
          child.once("error", (error) => {
            resolvePromise({ id, status: null, stdout, stderr: `${stderr}${String(error)}` });
          });
          child.once("close", (status) => {
            resolvePromise({ id, status, stdout, stderr });
          });
        });

      const results = await Promise.all(
        Array.from({ length: writerCount }, (_, index) => runWriter(index + 1)),
      );

      for (const result of results) {
        expect(
          result.status === 0 && result.stdout.startsWith("OK "),
          `writer ${result.id} failed: status=${String(result.status)} stdout=${result.stdout.trim()} stderr=${result.stderr.trim().slice(0, 300)}`,
        ).toBe(true);
      }

      const seqs = results.map((result) => Number(result.stdout.trim().split(" ")[2]));
      expect(new Set(seqs).size).toBe(writerCount);
      for (const seq of seqs) {
        expect(seq).toBeGreaterThanOrEqual(seededLines + 1);
        expect(seq).toBeLessThanOrEqual(seededLines + writerCount);
      }

      // Verify through the seed descriptor (absolute-position reads see
      // the writers' appends on the same inode), then close it.
      let content = "";
      try {
        const chunks: Buffer[] = [];
        const buf = Buffer.alloc(1 << 20);
        let position = 0;
        for (;;) {
          const n = readSync(fd, buf, 0, buf.length, position);
          if (n === 0) break;
          chunks.push(Buffer.from(buf.subarray(0, n)));
          position += n;
        }
        content = Buffer.concat(chunks).toString("utf8");
      } finally {
        closeFdOnce();
      }
      let newlineCount = 0;
      for (let index = 0; index < content.length; index += 1) {
        if (content.charCodeAt(index) === 10) newlineCount += 1;
      }
      expect(newlineCount).toBe(seededLines + writerCount);
      } finally {
        closeFdOnce();
      }
    },
    120_000,
  );
});
