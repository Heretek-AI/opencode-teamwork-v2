import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";

const HARNESS = resolve(import.meta.dir, "../../.audit-traces/bin/trace-agy.sh");
const TEAM_ID = "p2-trace-harness";
const LOCKED_MODEL = "gemini-helium-medium";
const CANARY = "FAKEHARNESSSECRET1234567890";
const NDJSON_LINES = [
  '{"event":"init","conversation_id":"00000000-0000-4000-8000-000000000000"}',
  '{"event":"result","status":"SUCCESS","result":"fake-pong"}',
] as const;

interface CommandJson {
  exit_code: number | string;
  agy_argv: string[];
  output_format_requested: string | null;
  model_lock: {
    decision: string;
    locked_model: string;
    mode: string;
    reason: string;
  };
}

interface Fixture {
  root: string;
  auditedRoot: string;
  workspace: string;
  home: string;
  binDir: string;
  harness: string;
  markerPath: string;
}

interface RunOptions {
  workspaceFiles?: boolean;
  timeoutMs?: number;
}

interface RunResult {
  root: string;
  auditedRoot: string;
  workspace: string;
  status: number | null;
  stdout: string;
  stderr: string;
  bundle: string;
  spawned: boolean;
  command: CommandJson;
  stdoutLog: string;
  streamLog: string;
  skippedLog: string;
  cleanup: () => void;
}

function stubSource(): string {
  return [
    "#!/usr/bin/env bash",
    'if [ "${1:-}" = "--version" ]; then',
    "  printf 'fake-agy-p2\\n'",
    "  exit 0",
    "fi",
    'if [ -n "${STUB_INVOKED_MARKER:-}" ]; then',
    '  printf \'invoked\\n\' > "$STUB_INVOKED_MARKER"',
    "fi",
    'if [ "${STUB_WORKSPACE_FILES:-0}" = "1" ]; then',
    `  printf 'api_key=${CANARY}\\n' > notes.txt`,
    `  printf 'api_key=${CANARY}\\n' > artifact.db`,
    `  printf 'api_key=${CANARY}\\n' > artifact.pb`,
    `  printf 'api_key=${CANARY}\\0binary\\n' > binary.db`,
    `  printf 'api_key=${CANARY}\\0binary\\n' > binary.sqlite3`,
    `  { printf 'api_key=${CANARY}\\n'; head -c 11534336 /dev/zero; } > big.db`,
    "fi",
    "printf 'FAKEAGY_ARGV:'",
    'printf \' [%s]\' "$@"',
    "printf '\\n'",
    `printf '${NDJSON_LINES[0]}\\n'`,
    `printf '${NDJSON_LINES[1]}\\n'`,
    'exit "${STUB_EXIT_CODE:-0}"',
    "",
  ].join("\n");
}

function createFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "p2-trace-harness-"));
  const auditedRoot = join(root, "audited");
  const workspace = join(root, "workspace");
  const home = join(root, "home");
  const binDir = join(root, "bin");
  const scriptDir = join(auditedRoot, ".audit-traces", "bin");
  mkdirSync(scriptDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  for (const dir of [auditedRoot, workspace]) {
    const init = spawnSync("git", ["init", "-q"], { cwd: dir, encoding: "utf8" });
    if (init.status !== 0) {
      rmSync(root, { recursive: true, force: true });
      throw new Error(`git init -q failed: ${init.error?.message ?? init.stderr}`);
    }
  }
  const harness = join(scriptDir, "trace-agy.sh");
  copyFileSync(HARNESS, harness);
  chmodSync(harness, 0o755);
  const stubPath = join(binDir, "agy");
  const markerPath = join(root, "agy-invoked.marker");
  writeFileSync(stubPath, stubSource());
  chmodSync(stubPath, 0o755);
  return { root, auditedRoot, workspace, home, binDir, harness, markerPath };
}

function readIfExists(filePath: string): string {
  return existsSync(filePath) ? readFileSync(filePath, "utf8") : "";
}

function listFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...listFiles(full));
    else if (entry.isFile()) files.push(full);
  }
  return files.sort();
}

function runHarness(args: string[], options: RunOptions = {}): RunResult {
  const fixture = createFixture();
  try {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${fixture.binDir}${delimiter}${process.env.PATH ?? ""}`,
      HOME: fixture.home,
      QUIESCE_SECS: "0",
      STUB_INVOKED_MARKER: fixture.markerPath,
      STUB_WORKSPACE_FILES: options.workspaceFiles === true ? "1" : "0",
    };
    delete env.AGY_MODEL;
    delete env.ANTIGRAVITY_MODEL;
    delete env.GEMINI_MODEL;
    const res = spawnSync(
      "bash",
      [
        fixture.harness,
        TEAM_ID,
        "--workspace",
        fixture.workspace,
        "--timeout",
        "20",
        "--",
        ...args,
      ],
      {
        cwd: fixture.root,
        env,
        encoding: "utf8",
        timeout: options.timeoutMs ?? 20_000,
      },
    );
    const teamDir = join(fixture.auditedRoot, ".audit-traces", TEAM_ID);
    const runs = existsSync(teamDir) ? readdirSync(teamDir).sort() : [];
    const latest = runs.at(-1);
    const bundle = latest === undefined ? "" : join(teamDir, latest);
    if (bundle === "") {
      throw new Error(
        `trace-agy.sh produced no bundle (status=${String(res.status)}, stderr=${res.stderr.trim()})`,
      );
    }
    const commandPath = join(bundle, "command.json");
    if (!existsSync(commandPath)) {
      throw new Error(`trace-agy.sh bundle missing command.json (status=${String(res.status)})`);
    }
    const command = JSON.parse(readFileSync(commandPath, "utf8")) as CommandJson;
    return {
      root: fixture.root,
      auditedRoot: fixture.auditedRoot,
      workspace: fixture.workspace,
      status: res.status,
      stdout: res.stdout,
      stderr: res.stderr,
      bundle,
      spawned: existsSync(fixture.markerPath),
      command,
      stdoutLog: readIfExists(join(bundle, "stdout.log")),
      streamLog: readIfExists(join(bundle, "stream.jsonl")),
      skippedLog: readIfExists(join(bundle, "skipped-files.log")),
      cleanup: () => rmSync(fixture.root, { recursive: true, force: true }),
    };
  } catch (error) {
    rmSync(fixture.root, { recursive: true, force: true });
    throw error;
  }
}

function withRun(args: string[], options: RunOptions, body: (result: RunResult) => void): void {
  const result = runHarness(args, options);
  try {
    body(result);
  } finally {
    result.cleanup();
  }
}

describe("trace-agy P2 regressions (#628/#610/#629)", () => {
  test("#628 accepts valid --settings '{}' before --model and spawns agy", () => {
    withRun(["--settings", "{}", "--model", LOCKED_MODEL, "--print=ping"], {}, (result) => {
      expect(result.status).toBe(0);
      expect(result.spawned).toBe(true);
      expect(result.command.model_lock.decision).toBe("accept");
      expect(result.command.model_lock.locked_model).toBe(LOCKED_MODEL);
      expect(result.command.agy_argv).toEqual([
        "--settings",
        "{}",
        "--model",
        LOCKED_MODEL,
        "--print=ping",
      ]);
      expect(result.stdoutLog).toContain("FAKEAGY_ARGV:");
    });
  });

  test("#628 accepts valid --add-dir before --model and spawns agy", () => {
    withRun(["--add-dir", "/tmp", "--model", LOCKED_MODEL, "--print=ping"], {}, (result) => {
      expect(result.status).toBe(0);
      expect(result.spawned).toBe(true);
      expect(result.command.model_lock.decision).toBe("accept");
      expect(result.command.model_lock.locked_model).toBe(LOCKED_MODEL);
    });
  });

  test("#628 accepts other agy 1.6.3 value-taking flags before --model", () => {
    withRun(
      [
        "--agent",
        "worker",
        "--conversation",
        "conv-123",
        "--log-file",
        "/tmp/agy.log",
        "--project",
        "/tmp/proj",
        "--model",
        LOCKED_MODEL,
        "--print=ping",
      ],
      {},
      (result) => {
        expect(result.status).toBe(0);
        expect(result.spawned).toBe(true);
        expect(result.command.model_lock.decision).toBe("accept");
        expect(result.command.model_lock.locked_model).toBe(LOCKED_MODEL);
      },
    );
  });

  test("#628 rejects duplicate --model after --settings '{}' before spawn", () => {
    withRun(
      [
        "--model",
        LOCKED_MODEL,
        "--settings",
        "{}",
        "--model",
        "claude-opus-5-5-high",
        "--print=ping",
      ],
      {},
      (result) => {
        expect(result.status).toBe(2);
        expect(result.spawned).toBe(false);
        expect(result.command.exit_code).toBe(2);
        expect(result.command.model_lock.decision).toBe("reject");
        expect(result.stderr).toContain("TRACE-AGY REJECTED (model lock):");
      },
    );
  });

  test("#628 rejects separated --print after --settings '{}' before spawn", () => {
    withRun(
      ["--model", LOCKED_MODEL, "--settings", "{}", "--print", "ping"],
      {},
      (result) => {
        expect(result.status).toBe(2);
        expect(result.spawned).toBe(false);
        expect(result.command.exit_code).toBe(2);
        expect(result.command.model_lock.decision).toBe("reject");
        expect(result.stderr).toContain("TRACE-AGY REJECTED (model lock):");
      },
    );
  });

  test("#628 classifies --output-format stream-json after --settings '{}'", () => {
    withRun(
      [
        "--model",
        LOCKED_MODEL,
        "--settings",
        "{}",
        "--output-format",
        "stream-json",
        "--print=ping",
      ],
      {},
      (result) => {
        expect(result.status).toBe(0);
        expect(result.spawned).toBe(true);
        expect(result.command.model_lock.decision).toBe("accept");
        expect(result.command.output_format_requested).toBe("stream-json");
        expect(result.streamLog).not.toContain("# stream-json not requested");
        for (const line of NDJSON_LINES) {
          expect(result.streamLog).toContain(line);
          expect(result.stdoutLog).toContain(line);
        }
      },
    );
  });

  test("#628 guard: --input-format stream-json alone does not mark stream", () => {
    withRun(
      ["--model", LOCKED_MODEL, "--input-format", "stream-json", "--print=ping"],
      {},
      (result) => {
        expect(result.status).toBe(0);
        expect(result.spawned).toBe(true);
        expect(result.command.model_lock.decision).toBe("accept");
        expect(result.command.output_format_requested).toBeNull();
        expect(result.streamLog).toMatch(/^# stream-json not requested/);
      },
    );
  });

  test("#628 detects --output-format stream-json before --model", () => {
    withRun(
      ["--output-format", "stream-json", "--model", LOCKED_MODEL, "--print=ping"],
      {},
      (result) => {
        expect(result.status).toBe(0);
        expect(result.spawned).toBe(true);
        expect(result.command.model_lock.decision).toBe("accept");
        expect(result.command.output_format_requested).toBe("stream-json");
        expect(result.streamLog).not.toContain("# stream-json not requested");
        for (const line of NDJSON_LINES) {
          expect(result.streamLog).toContain(line);
          expect(result.stdoutLog).toContain(line);
        }
      },
    );
  });

  test("#610 rejects trailing flags after attached --print= before spawn", () => {
    withRun(
      [
        "--model",
        LOCKED_MODEL,
        "--print=ping",
        "--model",
        LOCKED_MODEL,
        "--bogus-trailing-flag",
      ],
      {},
      (result) => {
        expect(result.status).toBe(2);
        expect(result.spawned).toBe(false);
        expect(result.command.exit_code).toBe(2);
        expect(result.command.model_lock.decision).toBe("reject");
        expect(result.stderr).toContain("TRACE-AGY REJECTED (model lock):");
      },
    );
  });

  test("#610 rejects trailing non-medium --model after attached --print=", () => {
    withRun(
      ["--model", LOCKED_MODEL, "--print=ping", "--model", "gemini-helium-low"],
      {},
      (result) => {
        expect(result.status).toBe(2);
        expect(result.spawned).toBe(false);
        expect(result.command.exit_code).toBe(2);
        expect(result.command.model_lock.decision).toBe("reject");
      },
    );
  });

  test("#610 rejects trailing unknown flag alone after attached --print=", () => {
    withRun(
      ["--model", LOCKED_MODEL, "--print=ping", "--bogus-trailing-flag"],
      {},
      (result) => {
        expect(result.status).toBe(2);
        expect(result.spawned).toBe(false);
        expect(result.command.exit_code).toBe(2);
        expect(result.command.model_lock.decision).toBe("reject");
      },
    );
  });

  test("#610 baseline: normal attached --print= with locked model still accepts", () => {
    withRun(["--model", LOCKED_MODEL, "--print=ping"], {}, (result) => {
      expect(result.status).toBe(0);
      expect(result.spawned).toBe(true);
      expect(result.command.model_lock.decision).toBe("accept");
      expect(result.command.model_lock.locked_model).toBe(LOCKED_MODEL);
    });
  });

  test("#629 workspace db/pb/binary/oversized copies are redacted or omitted and logged", () => {
    withRun(
      ["--model", LOCKED_MODEL, "--print=probe-h2"],
      { workspaceFiles: true },
      (result) => {
        expect(result.status).toBe(0);
        expect(result.spawned).toBe(true);
        expect(result.bundle.startsWith(result.auditedRoot)).toBe(true);

        const manifest = spawnSync("sha256sum", ["-c", "--strict", "MANIFEST.sha256"], {
          cwd: result.bundle,
          encoding: "utf8",
        });
        expect(manifest.status).toBe(0);

        const traceDir = join(result.bundle, "agent-traces");
        const traceFiles = listFiles(traceDir);
        expect(traceFiles.length).toBeGreaterThan(0);
        for (const file of traceFiles) {
          const bytes = readFileSync(file);
          expect(bytes.includes(Buffer.from(CANARY))).toBe(false);
        }

        const notesPath = join(traceDir, "notes.txt");
        expect(existsSync(notesPath)).toBe(true);
        const notes = readFileSync(notesPath, "utf8");
        expect(notes).toContain("api_key=[REDACTED]");
        expect(notes).not.toContain(CANARY);

        const skippedLines = result.skippedLog.split("\n");
        const workspaceEntry = (rel: string): string | undefined =>
          skippedLines.find((line) => line.startsWith(`workspace/${rel}\t`));

        expect(existsSync(join(traceDir, "big.db"))).toBe(false);
        expect(workspaceEntry("big.db") ?? "").toMatch(/^workspace\/big\.db\tsize\b/);

        expect(existsSync(join(traceDir, "binary.db"))).toBe(false);
        expect(workspaceEntry("binary.db") ?? "").toMatch(
          /^workspace\/binary\.db\t(binary|filter)\b/,
        );

        expect(existsSync(join(traceDir, "binary.sqlite3"))).toBe(false);
        expect(workspaceEntry("binary.sqlite3") ?? "").toMatch(
          /^workspace\/binary\.sqlite3\t(binary|filter)\b/,
        );

        for (const rel of ["artifact.db", "artifact.pb"]) {
          const traceFile = join(traceDir, rel);
          if (existsSync(traceFile)) {
            const content = readFileSync(traceFile, "utf8");
            expect(content).not.toContain(CANARY);
            expect(content).toContain("[REDACTED]");
          } else {
            expect(workspaceEntry(rel)).toBeDefined();
          }
        }

        const countMatch = /^# workspace skipped count: (\d+)$/m.exec(result.skippedLog);
        expect(countMatch).not.toBeNull();
        expect(Number(countMatch?.[1] ?? "0")).toBeGreaterThan(0);
      },
    );
  });
});
