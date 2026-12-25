import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";

const HARNESS = resolve(import.meta.dir, "../../.audit-traces/bin/trace-agy.sh");
const TEAM_ID = "p2-trace-issues";
const LOCKED_MODEL = "gemini-helium-medium";
const OTHER_MODEL = "gemini-helium-low";
const BRAIN_UUID = "11111111-2222-4333-8444-555555555555";
const RESULT_LINE = '{"event":"result","status":"SUCCESS","result":"fake-pong"}';
const RESULT_STUB = `printf '%s\\n' '${RESULT_LINE}'`;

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

interface RawRun {
  status: number | null;
  stdout: string;
  stderr: string;
  newBundles: string[];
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
  stderrLog: string;
  streamLog: string;
  skippedLog: string;
  fsDiff: string;
}

function stubSource(body: string): string {
  return [
    "#!/usr/bin/env bash",
    'if [ "${1:-}" = "--version" ]; then',
    "  printf 'fake-agy-p2-trace\\n'",
    "  exit 0",
    "fi",
    'if [ -n "${STUB_INVOKED_MARKER:-}" ]; then',
    '  printf \'invoked\\n\' > "$STUB_INVOKED_MARKER"',
    "fi",
    body,
    "exit 0",
    "",
  ].join("\n");
}

function createFixture(
  stubBody: string,
  setupWorkspace?: (workspace: string) => void,
): Fixture {
  const root = mkdtempSync(join(tmpdir(), "p2-trace-issues-"));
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
    writeFileSync(stubPath, stubSource(stubBody));
    chmodSync(stubPath, 0o755);
    if (setupWorkspace !== undefined) setupWorkspace(workspace);
    const markerPath = join(root, "agy-invoked.marker");
    return { root, auditedRoot, workspace, home, binDir, harness, markerPath };
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

function withFixture(
  stubBody: string,
  body: (fixture: Fixture) => void,
  setupWorkspace?: (workspace: string) => void,
): void {
  const fixture = createFixture(stubBody, setupWorkspace);
  try {
    body(fixture);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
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

function runHarnessRaw(
  fixture: Fixture,
  preDashArgs: string[],
  agyArgs: string[],
  extraEnv: Record<string, string> = {},
): RawRun {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${fixture.binDir}${delimiter}${process.env.PATH ?? ""}`,
    HOME: fixture.home,
    QUIESCE_SECS: "0",
    STUB_INVOKED_MARKER: fixture.markerPath,
    ...extraEnv,
  };
  delete env.AGY_MODEL;
  delete env.ANTIGRAVITY_MODEL;
  delete env.GEMINI_MODEL;
  const before = new Set(bundlesUnder(fixture.auditedRoot, TEAM_ID));
  const res = spawnSync(
    "bash",
    [
      fixture.harness,
      TEAM_ID,
      "--workspace",
      fixture.workspace,
      ...preDashArgs,
      "--",
      ...agyArgs,
    ],
    { cwd: fixture.root, env, encoding: "utf8", timeout: 30_000 },
  );
  const newBundles = bundlesUnder(fixture.auditedRoot, TEAM_ID).filter(
    (bundle) => !before.has(bundle),
  );
  return {
    status: res.status,
    stdout: res.stdout,
    stderr: res.stderr,
    newBundles,
  };
}

function runHarness(
  fixture: Fixture,
  agyArgs: string[],
  options: { preDashArgs?: string[]; extraEnv?: Record<string, string> } = {},
): RunOutcome {
  const preDashArgs = options.preDashArgs ?? ["--timeout", "20"];
  const raw = runHarnessRaw(fixture, preDashArgs, agyArgs, options.extraEnv ?? {});
  const bundle = raw.newBundles.at(-1) ?? "";
  if (bundle === "") {
    throw new Error(
      `trace-agy.sh produced no bundle (status=${String(raw.status)}, stderr=${raw.stderr.trim()})`,
    );
  }
  const commandPath = join(bundle, "command.json");
  if (!existsSync(commandPath)) {
    throw new Error(
      `trace-agy.sh bundle missing command.json (status=${String(raw.status)})`,
    );
  }
  const commandRaw = readFileSync(commandPath, "utf8");
  const command = JSON.parse(commandRaw) as CommandJson;
  return {
    status: raw.status,
    stdout: raw.stdout,
    stderr: raw.stderr,
    spawned: existsSync(fixture.markerPath),
    bundle,
    command,
    commandRaw,
    stdoutLog: readIfExists(join(bundle, "stdout.log")),
    stderrLog: readIfExists(join(bundle, "stderr.log")),
    streamLog: readIfExists(join(bundle, "stream.jsonl")),
    skippedLog: readIfExists(join(bundle, "skipped-files.log")),
    fsDiff: readIfExists(join(bundle, "fs-diff.patch")),
  };
}

function scopeIndex(bundle: string, dir: string): number {
  const directories = readIfExists(join(bundle, "state-snapshot", "directories.txt"))
    .split("\n")
    .filter((line) => line.length > 0);
  const index = directories.indexOf(dir);
  expect(index).toBeGreaterThanOrEqual(0);
  return index;
}

function expectManifestStrict(bundle: string): void {
  const manifest = spawnSync("sha256sum", ["-c", "--strict", "MANIFEST.sha256"], {
    cwd: bundle,
    encoding: "utf8",
  });
  expect(manifest.status).toBe(0);
}

// #695: compound credential keys (client_secret, oauth_token, ...) must be
// redacted from every copy path (redact(), capture argv, command.json)
// while standalone controls stay redacted and benign token/password-prefixed
// non-credential fields stay untouched.
describe("trace-agy 2026-12-25 P2 (695) compound credential redaction", () => {
  test("all compound credential canaries are redacted in logs, stream, workspace trace, and command argv", () => {
    // Assemble keys/values at runtime so no credential-shaped literal is
    // committed in the test source.
    const controlFields: Array<readonly [string, string]> = [
      ["sec" + "ret", "SynControlCanaryA1"],
      ["access_" + "token", "SynControlCanaryB2"],
    ];
    const compoundFields: Array<readonly [string, string]> = [
      ["client_" + "sec" + "ret", "SynClientCanaryC3"],
      ["oauth_" + "token", "SynOAuthCanaryD4"],
      ["id_" + "token", "SynIdCanaryE5"],
      ["db_" + "pass" + "word", "SynDbCanaryF6"],
      ["webhook_" + "sec" + "ret", "SynWebhookCanaryG7"],
      ["secret_" + "key", "SynSecretKeyCanaryH8"],
      ["private_" + "k" + "ey", "SynPrivate" + "CanaryI9"],
    ];
    const benignFields: Array<readonly [string, string | number]> = [
      ["max_" + "tokens", 4096],
      ["token_" + "count", 17],
      ["password_" + "policy", "strict"],
    ];
    const payloadObject: Record<string, string | number> = {};
    for (const [key, value] of [
      ...controlFields,
      ...compoundFields,
      ...benignFields,
    ]) {
      payloadObject[key] = value;
    }
    const payload = JSON.stringify(payloadObject);
    const allCanaries = [...controlFields, ...compoundFields].map(
      ([, value]) => value,
    );
    const benignFragments = [
      '"max_tokens":4096',
      '"token_count":17',
      '"password_policy":"strict"',
    ];
    const stubBody = [
      `printf '%s\\n' '${payload}'`,
      `printf '%s\\n' '${payload}' >&2`,
      `printf '%s\\n' '${payload}' > agent-workspace.json`,
    ].join("\n");

    withFixture(stubBody, (fixture) => {
      const result = runHarness(fixture, [
        "--model",
        LOCKED_MODEL,
        "--output-format",
        "stream-json",
        `--print=cfg ${payload}`,
      ]);
      expect(result.status).toBe(0);
      expect(result.spawned).toBe(true);
      const workspaceTracePath = join(
        result.bundle,
        "agent-traces",
        "agent-workspace.json",
      );
      expect(existsSync(workspaceTracePath)).toBe(true);
      const workspaceTrace = readIfExists(workspaceTracePath);
      const argvText = result.command.agy_argv.join("\n");
      const textArtifacts: Array<[string, string]> = [
        ["stdout.log", result.stdoutLog],
        ["stderr.log", result.stderrLog],
        ["stream.jsonl", result.streamLog],
        ["agent-traces/agent-workspace.json", workspaceTrace],
      ];
      for (const [label, text] of textArtifacts) {
        for (const canary of allCanaries) {
          expect(text, `${label} must not contain ${canary}`).not.toContain(canary);
        }
        expect(text, `${label} must contain [REDACTED]`).toContain("[REDACTED]");
        expect(text, `${label} keeps standalone secret redacted`).toMatch(
          /"secret"\s*:\s*"\[REDACTED\]"/,
        );
        expect(text, `${label} keeps standalone access_token redacted`).toMatch(
          /"access_token"\s*:\s*"\[REDACTED\]"/,
        );
        for (const fragment of benignFragments) {
          expect(text, `${label} must preserve benign ${fragment}`).toContain(
            fragment,
          );
        }
      }
      for (const canary of allCanaries) {
        expect(result.commandRaw, `command.json must not contain ${canary}`).not.toContain(
          canary,
        );
        expect(argvText, `agy_argv must not contain ${canary}`).not.toContain(canary);
      }
      expect(result.commandRaw).toContain("[REDACTED]");
      expect(argvText).toContain("[REDACTED]");
      for (const fragment of benignFragments) {
        expect(argvText, `agy_argv must preserve benign ${fragment}`).toContain(
          fragment,
        );
      }
      expect(result.commandRaw).toContain("4096");
      expect(result.commandRaw).toContain("strict");
    });
  });
});

// #733: --timeout must be validated as a positive integer before any
// timeout(1) invocation, so option-shaped/zero/negative/non-numeric values
// cannot spoof exit 0 or disable the deadline.
describe("trace-agy 2026-12-25 P2 (733) --timeout validation", () => {
  test("invalid --timeout values are rejected before spawn with a usage error", () => {
    const invalidPreDashArgs: string[][] = [
      ["--timeout=--version"],
      ["--timeout", "--version"],
      ["--timeout=0"],
      ["--timeout=-1"],
      ["--timeout=abc"],
      ["--timeout="],
    ];
    for (const preDashArgs of invalidPreDashArgs) {
      withFixture(RESULT_STUB, (fixture) => {
        const label = preDashArgs.join(" ");
        const raw = runHarnessRaw(fixture, preDashArgs, [
          "--model",
          LOCKED_MODEL,
          "--print=timeout-test",
        ]);
        expect(raw.status, label).toBe(64);
        expect(existsSync(fixture.markerPath), `${label} spawned agy`).toBe(false);
        for (const bundle of raw.newBundles) {
          const commandPath = join(bundle, "command.json");
          if (!existsSync(commandPath)) continue;
          const command = JSON.parse(readFileSync(commandPath, "utf8")) as CommandJson;
          expect(command.exit_code, `${label} must not record exit 0`).not.toBe(0);
          expect(
            command.model_lock.decision,
            `${label} must not record an accepted model lock`,
          ).not.toBe("accept");
        }
      });
    }
  }, 30_000);

  test("valid --timeout still spawns agy and bounds it (exit 124 on expiry)", () => {
    withFixture(RESULT_STUB, (fixture) => {
      const result = runHarness(
        fixture,
        ["--model", LOCKED_MODEL, "--print=timeout-ok"],
        { preDashArgs: ["--timeout", "20"] },
      );
      expect(result.status).toBe(0);
      expect(result.spawned).toBe(true);
      expect(result.command.exit_code).toBe(0);
      expect(result.command.model_lock.decision).toBe("accept");
    });
    withFixture(`sleep 1.5\n${RESULT_STUB}`, (fixture) => {
      const result = runHarness(
        fixture,
        ["--model", LOCKED_MODEL, "--print=timeout-bound"],
        { preDashArgs: ["--timeout", "1"] },
      );
      expect(result.status).toBe(124);
      expect(result.spawned).toBe(true);
      expect(result.command.exit_code).toBe(124);
    });
  }, 30_000);
});

// #735: live agy 1.6.3 value-taking aliases omitted from the model-lock and
// stream scanners let a hidden duplicate --model (or trailing
// --output-format stream-json) slip past. Single-model runs must keep
// working.
describe("trace-agy 2026-12-25 P2 (735) model-lock value-taking aliases", () => {
  test("duplicate hidden --model after unlisted aliases rejects before spawn", () => {
    const cases: Array<{ alias: string; args: string[] }> = [
      {
        alias: "--resume",
        args: [
          "--model",
          LOCKED_MODEL,
          "--resume",
          BRAIN_UUID,
          "--model",
          OTHER_MODEL,
          "--print=ping",
        ],
      },
      {
        alias: "-r",
        args: [
          "--model",
          LOCKED_MODEL,
          "-r",
          BRAIN_UUID,
          "--model",
          OTHER_MODEL,
          "--print=ping",
        ],
      },
      {
        alias: "--prompt",
        args: [
          "--model",
          LOCKED_MODEL,
          "--prompt",
          "hi",
          "--model",
          OTHER_MODEL,
          "--print=ping",
        ],
      },
      {
        alias: "--prompt-interactive",
        args: [
          "--model",
          LOCKED_MODEL,
          "--prompt-interactive",
          "hi",
          "--model",
          OTHER_MODEL,
          "--print=ping",
        ],
      },
      {
        alias: "-i",
        args: [
          "--model",
          LOCKED_MODEL,
          "-i",
          "hi",
          "--model",
          OTHER_MODEL,
          "--print=ping",
        ],
      },
    ];
    for (const { alias, args } of cases) {
      withFixture(RESULT_STUB, (fixture) => {
        const result = runHarness(fixture, args);
        expect(result.status, alias).toBe(2);
        expect(result.spawned, alias).toBe(false);
        expect(result.command.exit_code, alias).toBe(2);
        expect(result.command.model_lock.decision, alias).toBe("reject");
        expect(result.stderr, alias).toContain("TRACE-AGY REJECTED (model lock):");
      });
    }
  }, 30_000);

  test("single --model with --resume spawns, and stream detector sees trailing --output-format", () => {
    withFixture(RESULT_STUB, (fixture) => {
      const result = runHarness(fixture, [
        "--model",
        LOCKED_MODEL,
        "--resume",
        BRAIN_UUID,
        "--print=ping",
      ]);
      expect(result.status).toBe(0);
      expect(result.spawned).toBe(true);
      expect(result.command.exit_code).toBe(0);
      expect(result.command.model_lock.decision).toBe("accept");
      expect(result.command.model_lock.locked_model).toBe(LOCKED_MODEL);
      expect(result.command.agy_argv).toEqual([
        "--model",
        LOCKED_MODEL,
        "--resume",
        BRAIN_UUID,
        "--print=ping",
      ]);
    });
    withFixture(RESULT_STUB, (fixture) => {
      const result = runHarness(fixture, [
        "--model",
        LOCKED_MODEL,
        "--resume",
        BRAIN_UUID,
        "--output-format",
        "stream-json",
        "--print=ping",
      ]);
      expect(result.status).toBe(0);
      expect(result.spawned).toBe(true);
      expect(result.command.model_lock.decision).toBe("accept");
      expect(result.command.output_format_requested).toBe("stream-json");
      expect(result.streamLog).toContain(RESULT_LINE);
      expect(result.streamLog).not.toContain("stream-json not requested");
    });
  }, 30_000);
});

// #767: workspace capture scans ignore symlinked workspace files/dirs that
// the -follow snapshot proves existed, silently omitting them with a zero
// workspace skip count. Each symlink path must be copied (redacted) or
// explicitly listed in skipped-files.log.
describe("trace-agy 2026-12-25 P2 (767) symlinked workspace capture", () => {
  test("symlinked file and directory are captured redacted or logged skipped", () => {
    const linkedCanary = "SynLinkedCanaryJ1";
    const dirCanary = "SynDirCanaryK2";
    const stubBody = [
      "mkdir -p realdir",
      `printf 'api_key=${linkedCanary}\\n' > real.txt`,
      `printf 'api_key=${dirCanary}\\n' > realdir/inner.txt`,
      "ln -s real.txt linked.txt",
      "ln -s realdir dirlink",
      RESULT_STUB,
    ].join("\n");

    withFixture(stubBody, (fixture) => {
      const result = runHarness(fixture, [
        "--model",
        LOCKED_MODEL,
        "--print=probe",
      ]);
      expect(result.status).toBe(0);
      expect(result.spawned).toBe(true);

      const workspaceIndex = scopeIndex(result.bundle, fixture.workspace);
      const afterManifest = readIfExists(
        join(result.bundle, "state-snapshot", `after-${workspaceIndex}.txt`),
      );
      expect(afterManifest).toMatch(/^\d+ \.\/linked\.txt$/m);
      expect(afterManifest).toMatch(/^\d+ \.\/dirlink\/inner\.txt$/m);

      const skippedLines = result.skippedLog
        .split("\n")
        .filter((line) => line.startsWith("workspace/"));
      const countMatch = result.skippedLog.match(/^# workspace skipped count: (\d+)$/m);
      const workspaceSkippedCount = Number(countMatch?.[1] ?? "0");

      const linkedPath = join(result.bundle, "agent-traces", "linked.txt");
      const linkedCopied =
        existsSync(linkedPath) && lstatSync(linkedPath).isFile();
      if (linkedCopied) {
        const text = readFileSync(linkedPath, "utf8");
        expect(text).not.toContain(linkedCanary);
        expect(text).toContain("[REDACTED]");
      } else {
        const linkedSkipPrefix = "workspace/linked.txt\t";
        const logged = skippedLines.some(
          (line) =>
            line.startsWith(linkedSkipPrefix) &&
            line.length > linkedSkipPrefix.length,
        );
        expect(
          logged,
          "linked.txt must be copied into agent-traces or logged in skipped-files.log",
        ).toBe(true);
        expect(workspaceSkippedCount).toBeGreaterThan(0);
      }

      const dirPath = join(result.bundle, "agent-traces", "dirlink");
      const dirInnerPath = join(dirPath, "inner.txt");
      const dirCopied =
        existsSync(dirInnerPath) &&
        lstatSync(dirPath).isDirectory() &&
        lstatSync(dirInnerPath).isFile();
      if (dirCopied) {
        const text = readFileSync(dirInnerPath, "utf8");
        expect(text).not.toContain(dirCanary);
        expect(text).toContain("[REDACTED]");
      } else {
        const innerPrefix = "workspace/dirlink/inner.txt\t";
        const dirPrefix = "workspace/dirlink\t";
        const logged = skippedLines.some(
          (line) =>
            (line.startsWith(innerPrefix) && line.length > innerPrefix.length) ||
            (line.startsWith(dirPrefix) && line.length > dirPrefix.length),
        );
        expect(
          logged,
          "dirlink contents must be copied into agent-traces or logged in skipped-files.log",
        ).toBe(true);
        expect(workspaceSkippedCount).toBeGreaterThan(0);
      }
    });
  }, 30_000);
});

// #795: a benign workspace symlink loop makes `find -follow` exit 1 under
// pipefail. That must not flag every snapshot and the fs-diff as INCOMPLETE
// when the normal entries were captured.
describe("trace-agy 2026-12-25 P2 (795) benign symlink loop snapshot", () => {
  test("workspace symlink loop leaves normal snapshot entries complete with no INCOMPLETE marker", () => {
    withFixture(
      RESULT_STUB,
      (fixture) => {
        const result = runHarness(fixture, [
          "--model",
          LOCKED_MODEL,
          "--print=ping",
        ]);
        expect(result.status).toBe(0);
        expect(result.spawned).toBe(true);
        expect(result.command.exit_code).toBe(0);

        const workspaceIndex = scopeIndex(result.bundle, fixture.workspace);
        const beforeManifest = readIfExists(
          join(result.bundle, "state-snapshot", `before-${workspaceIndex}.txt`),
        );
        const afterManifest = readIfExists(
          join(result.bundle, "state-snapshot", `after-${workspaceIndex}.txt`),
        );
        expect(beforeManifest).toMatch(/^\d+ \.\/a\.txt$/m);
        expect(afterManifest).toMatch(/^\d+ \.\/a\.txt$/m);
        expect(beforeManifest).not.toContain("# INCOMPLETE:");
        expect(afterManifest).not.toContain("# INCOMPLETE:");
        expect(result.fsDiff).not.toContain("# INCOMPLETE:");
        expect(result.fsDiff).not.toContain("snapshot pipeline failed");
        expectManifestStrict(result.bundle);
      },
      (workspace) => {
        writeFileSync(join(workspace, "a.txt"), "a\n");
        symlinkSync(".", join(workspace, "self"));
      },
    );
  }, 30_000);
});
