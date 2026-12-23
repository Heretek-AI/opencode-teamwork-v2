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
const TEAM_ID = "cr-fixes-trace";
const LOCKED_MODEL = "gemini-helium-medium";
const VALID_UUID = "11111111-2222-4333-8444-555555555555";
const RESULT_LINE = '{"event":"result","status":"SUCCESS","result":"fake-pong"}';
const ECHO_ARGV_LINES = [
  "printf 'FAKEAGY_ARGV:'",
  'printf \' [%s]\' "$@"',
  "printf '\\n'",
] as const;

interface CommandJson {
  exit_code: number | string;
  agy_argv: string[];
  attributed_conversation_ids: string[];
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

interface RunOutcome {
  status: number | null;
  stdout: string;
  stderr: string;
  spawned: boolean;
  bundle: string;
  command: CommandJson;
  commandRaw: string;
  stdoutLog: string;
  skippedLog: string;
}

function stubSource(bodyLines: readonly string[]): string {
  return [
    "#!/usr/bin/env bash",
    'if [ "${1:-}" = "--version" ]; then',
    "  printf 'fake-agy-cr-fixes\\n'",
    "  exit 0",
    "fi",
    'if [ -n "${STUB_INVOKED_MARKER:-}" ]; then',
    '  printf \'invoked\\n\' > "$STUB_INVOKED_MARKER"',
    "fi",
    ...bodyLines,
    "exit 0",
    "",
  ].join("\n");
}

function createFixture(bodyLines: readonly string[]): Fixture {
  const root = mkdtempSync(join(tmpdir(), "cr-fixes-trace-"));
  const auditedRoot = join(root, "audited");
  const workspace = join(root, "workspace");
  const home = join(root, "home");
  const binDir = join(root, "bin");
  const scriptDir = join(auditedRoot, ".audit-traces", "bin");
  mkdirSync(scriptDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  try {
    const init = spawnSync("git", ["init", "-q"], {
      cwd: auditedRoot,
      encoding: "utf8",
    });
    if (init.status !== 0) {
      throw new Error(`git init -q failed: ${init.error?.message ?? init.stderr}`);
    }
    const harness = join(scriptDir, "trace-agy.sh");
    copyFileSync(HARNESS, harness);
    chmodSync(harness, 0o755);
    const stubPath = join(binDir, "agy");
    writeFileSync(stubPath, stubSource(bodyLines));
    chmodSync(stubPath, 0o755);
    const markerPath = join(root, "agy-invoked.marker");
    return { root, auditedRoot, workspace, home, binDir, harness, markerPath };
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

function readIfExists(filePath: string): string {
  return existsSync(filePath) ? readFileSync(filePath, "utf8") : "";
}

function bundlesUnder(repoRoot: string, teamId: string): string[] {
  const teamDir = join(repoRoot, ".audit-traces", teamId);
  if (!existsSync(teamDir)) return [];
  return readdirSync(teamDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(teamDir, entry.name))
    .sort();
}

function runHarness(fixture: Fixture, args: string[]): RunOutcome {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${fixture.binDir}${delimiter}${process.env.PATH ?? ""}`,
    HOME: fixture.home,
    QUIESCE_SECS: "0",
    STUB_INVOKED_MARKER: fixture.markerPath,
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
      timeout: 30_000,
    },
  );
  const bundles = bundlesUnder(fixture.auditedRoot, TEAM_ID);
  const bundle = bundles.at(-1) ?? "";
  if (bundle === "") {
    throw new Error(
      `trace-agy.sh produced no bundle (status=${String(res.status)}, stderr=${res.stderr.trim()})`,
    );
  }
  const commandPath = join(bundle, "command.json");
  if (!existsSync(commandPath)) {
    throw new Error(
      `trace-agy.sh bundle missing command.json (status=${String(res.status)})`,
    );
  }
  const commandRaw = readFileSync(commandPath, "utf8");
  const command = JSON.parse(commandRaw) as CommandJson;
  return {
    status: res.status,
    stdout: res.stdout,
    stderr: res.stderr,
    spawned: existsSync(fixture.markerPath),
    bundle,
    command,
    commandRaw,
    stdoutLog: readIfExists(join(bundle, "stdout.log")),
    skippedLog: readIfExists(join(bundle, "skipped-files.log")),
  };
}

function withRun(
  bodyLines: readonly string[],
  args: string[],
  body: (result: RunOutcome) => void,
): void {
  const fixture = createFixture(bodyLines);
  try {
    body(runHarness(fixture, args));
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
}

describe("trace-agy CodeRabbit PR #488 regressions (#17/#19/#20/#21)", () => {
  test("PR #488 #17 escaped quotes inside quoted credential values are fully redacted", () => {
    const suffixCanaries = [
      "JsonSuffixRetained",
      "DoubleSuffixRetained",
      "SingleSuffixRetained",
    ];
    const plainControls = ["OrdinaryDqValue42", "PlainSingleControl"];
    const prompt = [
      `{"password":"abc\\"JsonSuffixRetained"}`,
      `password: "abc\\"DoubleSuffixRetained"`,
      `'password': 'abc\\'SingleSuffixRetained'`,
      `secret: 'abc\\'SingleSuffixRetained'`,
      'password: "OrdinaryDqValue42"',
      "secret: 'PlainSingleControl'",
    ].join(" ");
    const bodyLines = [
      ...ECHO_ARGV_LINES,
      `printf '${RESULT_LINE}\\n'`,
    ];
    withRun(bodyLines, ["--model", LOCKED_MODEL, `--print=${prompt}`], (result) => {
      expect(result.status).toBe(0);
      expect(result.spawned).toBe(true);
      const parsedArgv = result.command.agy_argv.join("\n");
      for (const canary of [...suffixCanaries, ...plainControls]) {
        expect(parsedArgv).not.toContain(canary);
        expect(result.commandRaw).not.toContain(canary);
        expect(result.stdoutLog).not.toContain(canary);
      }
      expect(parsedArgv).toContain("[REDACTED]");
      expect(result.commandRaw).toContain("[REDACTED]");
      expect(result.stdoutLog).toContain("[REDACTED]");
    });
  });

  test("PR #488 #20 complete Basic authorization scrub with Bearer control", () => {
    const basicToken = "ZmFrZTpmYWtl";
    const bearerToken = "fakeBearerControl987654321";
    const prompt =
      `note: "Authorization: Basic ${basicToken}" ` +
      `Authorization: Bearer ${bearerToken}`;
    const bodyLines = [
      ...ECHO_ARGV_LINES,
      `printf '${RESULT_LINE}\\n'`,
    ];
    withRun(bodyLines, ["--model", LOCKED_MODEL, `--print=${prompt}`], (result) => {
      expect(result.status).toBe(0);
      expect(result.spawned).toBe(true);
      const parsedArgv = result.command.agy_argv.join("\n");
      for (const content of [parsedArgv, result.commandRaw, result.stdoutLog]) {
        expect(content).not.toContain(basicToken);
        expect(content).not.toContain(bearerToken);
        expect(content).toContain("Authorization: [REDACTED]");
      }
      const headerCount = parsedArgv.split("Authorization: [REDACTED]").length - 1;
      expect(headerCount).toBe(2);
    });
  });

  test("PR #488 #19 attributed conversation IDs are UUID-validated and secrets never exported", () => {
    const badStdoutId = "sk-SYNTHETIC_SECRET_12345";
    const badClosureId = "sk-CLOSURE_SECRET_67890";
    const prompt = `{"conversation_id":"${badStdoutId}"}`;
    const brainDir = `$HOME/.gemini/antigravity-cli/brain/${VALID_UUID}`;
    const bodyLines = [
      `printf '{"event":"init","conversation_id":"${VALID_UUID}"}\\n'`,
      `printf '{"event":"bad","conversation_id":"${badStdoutId}"}\\n'`,
      `printf '${RESULT_LINE}\\n'`,
      "sleep 0.1",
      `mkdir -p "${brainDir}/.system_generated/swarm"`,
      `printf '{"conversation_id":"${badClosureId}"}\\n' > "${brainDir}/.system_generated/swarm/members.json"`,
    ];
    withRun(bodyLines, ["--model", LOCKED_MODEL, `--print=${prompt}`], (result) => {
      expect(result.status).toBe(0);
      expect(result.spawned).toBe(true);
      expect(result.command.attributed_conversation_ids).toEqual([VALID_UUID]);
      for (const content of [result.commandRaw, result.stdoutLog]) {
        expect(content).not.toContain("SYNTHETIC_SECRET_12345");
        expect(content).not.toContain("CLOSURE_SECRET_67890");
      }
    });
  });

  test("PR #488 #21 workspace completeness scan includes 9.5MiB file under 10485760 bytes", () => {
    const bodyLines = [
      'truncate -s 9961472 "$PWD/late-9.5m.bin" && chmod 000 "$PWD/late-9.5m.bin"',
      `printf '${RESULT_LINE}\\n'`,
    ];
    withRun(
      bodyLines,
      ["--model", LOCKED_MODEL, "--print=probe-9.5m"],
      (result) => {
        expect(result.status).toBe(0);
        expect(result.spawned).toBe(true);
        const skippedLines = result.skippedLog.split("\n");
        expect(skippedLines).toContain("workspace/late-9.5m.bin\tcopy-missing");
        expect(
          existsSync(join(result.bundle, "agent-traces", "late-9.5m.bin")),
        ).toBe(false);
      },
    );
  });
});
