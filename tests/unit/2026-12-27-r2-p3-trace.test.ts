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
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";

/**
 * Regression tests for remediation cycle 2026-12-27 r2 P3 trace cluster:
 * #989 (gateway tier-suffixed model + discordant --effort),
 * #1030 (separated credential flag argv redaction in command.json/proc),
 * #1031 (root non-allowlisted files + gemini symlinks in skipped-files.log),
 * #1032 (valid no-model top-level meta subcommands),
 * #1057 (stdout text conversation_id example must not attribute),
 * #1060 (collision-free run bundle id),
 * #1088 (--timeout SIGKILL escalation for TERM-ignoring agy).
 *
 * All fixtures are deterministic fake-agy stubs with a fake HOME; no live
 * agy is invoked and no host state is touched.
 */

const HARNESS = resolve(import.meta.dir, "../../.audit-traces/bin/trace-agy.sh");
const TEAM_ID = "p3-trace-1227";
const LOCKED_MODEL = "gemini-helium-medium";
const FIXTURE_TMP_ROOT = existsSync("/tmp/opencode") ? "/tmp/opencode" : tmpdir();

interface ModelLock {
  decision: string;
  locked_model: string;
  mode: string;
  reason: string;
}

interface CommandJson {
  exit_code: number | string;
  agy_argv: string[];
  output_format_requested: string | null;
  attributed_conversation_ids: string[];
  model_lock: ModelLock;
  gateway: {
    model: string | null;
    url_set: boolean;
    wire_protocol: string | null;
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
  harnessOptions?: string[];
  timeoutSecs?: string;
  env?: Record<string, string | undefined>;
  spawnTimeoutMs?: number;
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
  subprocessesLog: string;
}

function stubSource(body: string): string {
  return [
    "#!/usr/bin/env bash",
    'if [ "${1:-}" = "--version" ]; then',
    "  printf '1.9.9-fake\\n'",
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

function withFixture(stubBody: string, body: (fixture: Fixture) => void): void {
  const root = mkdtempSync(join(FIXTURE_TMP_ROOT, "p3-trace-1227-"));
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
    const init = spawnSync("git", ["init", "-q"], { cwd: auditedRoot, encoding: "utf8" });
    if (init.status !== 0) {
      throw new Error(`git init -q failed: ${init.error?.message ?? init.stderr}`);
    }
    const harness = join(scriptDir, "trace-agy.sh");
    copyFileSync(HARNESS, harness);
    chmodSync(harness, 0o755);
    const stubPath = join(binDir, "agy");
    writeFileSync(stubPath, stubSource(stubBody));
    chmodSync(stubPath, 0o755);
    const markerPath = join(root, "agy-invoked.marker");
    body({ root, auditedRoot, workspace, home, binDir, harness, markerPath });
  } finally {
    rmSync(root, { recursive: true, force: true });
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

function pollingPathWithoutStrace(root: string): string {
  const dir = join(root, "polling-path");
  mkdirSync(dir, { recursive: true });
  for (const entry of (process.env.PATH ?? "").split(delimiter)) {
    if (entry === "" || !existsSync(entry)) continue;
    let items;
    try {
      items = readdirSync(entry, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const item of items) {
      if (item.name === "strace") continue;
      if (!item.isFile() && !item.isSymbolicLink()) continue;
      const dest = join(dir, item.name);
      if (existsSync(dest)) continue;
      try {
        symlinkSync(join(entry, item.name), dest);
      } catch {
        continue;
      }
    }
  }
  return dir;
}

function runHarness(
  fixture: Fixture,
  agyArgs: string[],
  options: RunOptions = {},
): RunOutcome {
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
  delete env.AGY_LLM_GATEWAY_URL;
  delete env.AGY_LLM_GATEWAY_WIRE_PROTOCOL;
  for (const [key, value] of Object.entries(options.env ?? {})) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  const before = new Set(bundlesUnder(fixture.auditedRoot, TEAM_ID));
  const res = spawnSync(
    "bash",
    [
      fixture.harness,
      TEAM_ID,
      "--workspace",
      fixture.workspace,
      "--timeout",
      options.timeoutSecs ?? "20",
      ...(options.harnessOptions ?? []),
      "--",
      ...agyArgs,
    ],
    {
      cwd: fixture.root,
      env,
      encoding: "utf8",
      timeout: options.spawnTimeoutMs ?? 30_000,
    },
  );
  const newBundles = bundlesUnder(fixture.auditedRoot, TEAM_ID).filter(
    (bundle) => !before.has(bundle),
  );
  const bundle = newBundles.at(-1) ?? "";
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
    stderrLog: readIfExists(join(bundle, "stderr.log")),
    streamLog: readIfExists(join(bundle, "stream.jsonl")),
    skippedLog: readIfExists(join(bundle, "skipped-files.log")),
    subprocessesLog: readIfExists(join(bundle, "subprocesses.log")),
  };
}

function expectManifestStrict(bundle: string): void {
  const manifest = spawnSync("sha256sum", ["-c", "--strict", "MANIFEST.sha256"], {
    cwd: bundle,
    encoding: "utf8",
  });
  expect(manifest.status, manifest.stderr).toBe(0);
}

// #989: gateway-model mode must reject a tier-suffixed model whose suffix
// conflicts with --effort before spawning agy, while matching effort stays
// accepted.
describe("trace-agy 2026-12-27 R2 P3 (#989) gateway model/effort preflight", () => {
  test("gateway tier-suffixed model with discordant --effort rejects before spawn", () => {
    withFixture("printf 'FAKE_AGY_RAN\\n'", (fixture) => {
      const env = { AGY_LLM_GATEWAY_URL: "http://127.0.0.1:1" };
      const discordant = runHarness(
        fixture,
        [
          "--model",
          "gemini-4-neon-high",
          "--effort",
          "low",
          "--print=hi",
        ],
        {
          harnessOptions: ["--gateway-model", "gemini-4-neon-high"],
          env,
        },
      );
      expect(discordant.status).toBe(2);
      expect(discordant.spawned).toBe(false);
      expect(discordant.command.model_lock.decision).toBe("reject");
      expect(discordant.command.model_lock.mode).toBe("locked");
      expect(discordant.command.model_lock.reason).toContain("--effort=low");
      expect(discordant.command.model_lock.reason).toMatch(/conflicts/i);
      expect(discordant.stdoutLog).not.toContain("FAKE_AGY_RAN");
      expect(discordant.stderr).toContain("TRACE-AGY REJECTED (model lock):");

      const matching = runHarness(
        fixture,
        [
          "--model",
          "gemini-4-neon-high",
          "--effort=high",
          "--print=hi",
        ],
        {
          harnessOptions: ["--gateway-model", "gemini-4-neon-high"],
          env,
        },
      );
      expect(matching.status).toBe(0);
      expect(matching.spawned).toBe(true);
      expect(matching.command.model_lock.decision).toBe("accept");
      expect(matching.command.model_lock.mode).toBe("gateway-model");
      expect(matching.stdoutLog).toContain("FAKE_AGY_RAN");
      expectManifestStrict(matching.bundle);
    });
  }, 60_000);
});

// #1030: separated credential flags and their values must be scrubbed as a
// pair in command.json argv and /proc subprocesses.log capture.
describe("trace-agy 2026-12-27 R2 P3 (#1030) separated credential argv redaction", () => {
  test("command.json and subprocesses.log never persist separated credential flag values", () => {
    const stubBody = [
      "sleep 2",
      "printf 'FAKE_AGY_ECHO\\n'",
    ].join("\n");
    withFixture(stubBody, (fixture) => {
      const passwordSecret = ["SYNTH_ARG_", "SECRET_", "123"].join("");
      const apiKeySecret = ["SYNTH_APIKEY_", "SECRET_", "456"].join("");
      const settingsSecret = ["SYNTH_SETTINGS_", "SECRET_", "789"].join("");
      const pollingPath = pollingPathWithoutStrace(fixture.root);
      const outcome = runHarness(
        fixture,
        [
          "--model",
          LOCKED_MODEL,
          "--password",
          passwordSecret,
          "--api-key",
          apiKeySecret,
          "--settings",
          JSON.stringify({ password: settingsSecret }),
          "--print=hi",
        ],
        {
          env: {
            PATH: `${fixture.binDir}${delimiter}${pollingPath}`,
          },
        },
      );
      expect(outcome.status).toBe(0);
      expect(outcome.spawned).toBe(true);
      for (const secret of [passwordSecret, apiKeySecret, settingsSecret]) {
        expect(outcome.commandRaw, `command.json must not contain ${secret}`).not.toContain(secret);
        expect(
          outcome.subprocessesLog,
          `subprocesses.log must not contain ${secret}`,
        ).not.toContain(secret);
      }
      const argv = outcome.command.agy_argv;
      const passwordIndex = argv.indexOf("--password");
      expect(passwordIndex).toBeGreaterThanOrEqual(0);
      expect(argv[passwordIndex + 1]).toBe("[REDACTED]");
      const apiKeyIndex = argv.indexOf("--api-key");
      expect(apiKeyIndex).toBeGreaterThanOrEqual(0);
      expect(argv[apiKeyIndex + 1]).toBe("[REDACTED]");
      expect(outcome.subprocessesLog).toContain("proc pid=");
      expectManifestStrict(outcome.bundle);
    });
  }, 30_000);
});

describe("trace-agy 2026-12-27 R2 P3 (#1030) strace capture branch", () => {
  test("strace execve argv redacts separated credential flags", () => {
    withFixture("printf 'FAKE_AGY_RAN\\n'", (fixture) => {
      const fakeStrace = join(fixture.binDir, "strace");
      writeFileSync(
        fakeStrace,
        String.raw`#!/usr/bin/env python3
import os, sys
argv = sys.argv[1:]
out = None
i = 0
while i < len(argv):
    a = argv[i]
    if a == "-o":
        out = argv[i + 1]
        i += 2
    elif a in ("-e", "-s"):
        i += 2
    elif a == "-f" or a.startswith("-"):
        i += 1
    else:
        break
cmd = argv[i:]
def q(s):
    e = s.replace("\\", "\\\\").replace('"', '\\"')
    return '"' + e + '"'
line = "4242 execve(%s, [%s], 0x0) = 0\n" % (q(cmd[0]), ", ".join(q(x) for x in cmd))
with open(out, "w", encoding="utf-8") as f:
    f.write(line)
os.execvp(cmd[0], cmd)
`,
      );
      chmodSync(fakeStrace, 0o755);
      const passwordSecret = ["SYNTH_STRACE_", "SECRET_", "123"].join("");
      const apiKeySecret = ["SYNTH_STRACE_", "APIKEY_", "456"].join("");
      const outcome = runHarness(fixture, [
        "--model",
        LOCKED_MODEL,
        "--password",
        passwordSecret,
        "--api-key",
        apiKeySecret,
        "--print=hi",
      ]);
      expect(outcome.status).toBe(0);
      expect(outcome.spawned).toBe(true);
      expect(outcome.subprocessesLog).toContain("# strace: present");
      expect(outcome.subprocessesLog).toContain("execve(");
      expect(outcome.subprocessesLog).not.toContain("proc pid=");
      expect(outcome.subprocessesLog).toContain('"--password", "[REDACTED]"');
      expect(outcome.subprocessesLog).toContain('"--api-key", "[REDACTED]"');
      for (const secret of [passwordSecret, apiKeySecret]) {
        expect(outcome.subprocessesLog).not.toContain(secret);
        expect(outcome.commandRaw).not.toContain(secret);
      }
      expectManifestStrict(outcome.bundle);
    });
  }, 30_000);
});

// #1031: new root files outside *.pb/*.pbtxt and symlinks in gemini copy
// scopes must be logged in skipped-files.log instead of vanishing silently.
describe("trace-agy 2026-12-27 R2 P3 (#1031) skipped-files completeness", () => {
  test("root non-.pb files and gemini brain symlinks are logged, never copied", () => {
    const uuid = "11111111-2222-4333-8444-555555555555";
    const stubBody = [
      `mkdir -p "$HOME/.gemini/antigravity-cli/brain/${uuid}"`,
      'printf "root-extra\\n" > "$HOME/.gemini/antigravity-cli/notes.txt"',
      'printf "secret-target\\n" > "$HOME/secret-target.txt"',
      `ln -s "$HOME/secret-target.txt" "$HOME/.gemini/antigravity-cli/brain/${uuid}/link.jsonl"`,
      `printf "real\\n" > "$HOME/.gemini/antigravity-cli/brain/${uuid}/real.jsonl"`,
      `printf '{"conversation_id":"${uuid}"}\\n'`,
    ].join("\n");
    withFixture(stubBody, (fixture) => {
      const outcome = runHarness(fixture, [
        "--model",
        LOCKED_MODEL,
        "--print=hi",
      ]);
      expect(outcome.status).toBe(0);
      expect(outcome.spawned).toBe(true);
      expect(outcome.skippedLog).toContain("root/notes.txt\tfilter");
      expect(outcome.skippedLog).toContain(`brain/${uuid}/link.jsonl\tsymlink`);
      expect(
        existsSync(join(outcome.bundle, "agent-traces", "gemini-root", "notes.txt")),
      ).toBe(false);
      expect(
        existsSync(
          join(outcome.bundle, "agent-traces", "gemini-brain", uuid, "link.jsonl"),
        ),
      ).toBe(false);
      expect(
        existsSync(
          join(outcome.bundle, "agent-traces", "gemini-brain", uuid, "real.jsonl"),
        ),
      ).toBe(true);
      expect(outcome.skippedLog).toContain("# skipped count: 2");
      expect(outcome.skippedLog).toContain("# final copy-missing count: 0");
      expect(outcome.skippedLog).toContain("# workspace skipped count: 0");
      expectManifestStrict(outcome.bundle);
    });
  }, 30_000);
});

// #1032: all documented no-model top-level agy subcommands must be accepted
// as meta-no-model and still reject smuggled prompt/model flags.
describe("trace-agy 2026-12-27 R2 P3 (#1032) meta-no-model allowlist", () => {
  test("valid no-model subcommands are recorded as meta-no-model and spawn", () => {
    const cases: string[][] = [
      ["mcp", "list"],
      ["logout"],
      ["update"],
      ["login"],
      ["plugin", "list"],
      ["acp"],
      ["agentview"],
      ["mic-serve"],
      ["remote-control"],
      ["server"],
    ];
    for (const agyArgs of cases) {
      withFixture("printf 'FAKE_AGY_RAN\\n'", (fixture) => {
        const result = runHarness(fixture, agyArgs);
        const label = agyArgs.join(" ");
        expect(result.status, label).toBe(0);
        expect(result.spawned, label).toBe(true);
        expect(result.command.model_lock.decision, label).toBe("accept");
        expect(result.command.model_lock.mode, label).toBe("meta-no-model");
        expect(result.stdoutLog, label).toContain("FAKE_AGY_RAN");
        expectManifestStrict(result.bundle);
      });
    }
  }, 60_000);

  test("newly allowed meta subcommands still reject smuggled prompt/model flags", () => {
    const rejected: string[][] = [
      ["mcp", "--print=hi"],
      ["logout", "--model", LOCKED_MODEL],
      ["update", "-i", "hi"],
    ];
    for (const agyArgs of rejected) {
      withFixture("printf 'FAKE_AGY_RAN\\n'", (fixture) => {
        const result = runHarness(fixture, agyArgs);
        const label = agyArgs.join(" ");
        expect(result.status, label).toBe(2);
        expect(result.spawned, label).toBe(false);
        expect(result.command.model_lock.decision, label).toBe("reject");
        expect(result.command.model_lock.mode, label).toBe("locked");
        expect(result.command.model_lock.reason, label).toContain("meta command");
      });
    }
  }, 30_000);
});

// #1057: a conversation_id echoed in model stdout text is not an observed
// conversation; only structured JSON-line records attribute foreign scope.
describe("trace-agy 2026-12-27 R2 P3 (#1057) stdout text attribution bypass", () => {
  test("model text echoing a conversation_id JSON example does not bundle foreign files", () => {
    const uuid = "22222222-3333-4444-8555-666666666666";
    const stubBody = [
      'mkdir -p "$HOME/.gemini/antigravity-cli/conversations" "$HOME/.gemini/antigravity-cli/brain/' + uuid + '"',
      `printf '{"foreign":"do-not-bundle"}\\n' > "$HOME/.gemini/antigravity-cli/conversations/${uuid}.jsonl"`,
      `printf 'foreign brain transcript do-not-bundle\\n' > "$HOME/.gemini/antigravity-cli/brain/${uuid}/transcript.md"`,
      `printf 'Schema example: {"conversation_id":"${uuid}"} end\\n'`,
    ].join("\n");
    withFixture(stubBody, (fixture) => {
      const outcome = runHarness(fixture, [
        "--model",
        LOCKED_MODEL,
        "--output-format",
        "text",
        "--print=echo schema sample",
      ]);
      expect(outcome.status).toBe(0);
      expect(outcome.spawned).toBe(true);
      expect(outcome.command.output_format_requested).toBe("text");
      expect(outcome.command.attributed_conversation_ids).toEqual([]);
      const traces = join(outcome.bundle, "agent-traces");
      expect(
        existsSync(join(traces, "gemini-conversations", `${uuid}.jsonl`)),
      ).toBe(false);
      expect(
        existsSync(join(traces, "gemini-brain", uuid, "transcript.md")),
      ).toBe(false);
      expect(outcome.skippedLog).toContain(
        `conversations/${uuid}.jsonl\tunattributed`,
      );
      expect(outcome.skippedLog).toContain(
        `brain/${uuid}/transcript.md\tunattributed`,
      );
      expect(outcome.skippedLog).toContain("# skipped count: 2");
      expect(outcome.skippedLog).toContain("# final copy-missing count: 0");
      expectManifestStrict(outcome.bundle);
    });
  }, 30_000);

  test("control: structured JSON-line conversation_id still attributes and copies", () => {
    const uuid = "33333333-4444-4555-8666-777777777777";
    const stubBody = [
      'mkdir -p "$HOME/.gemini/antigravity-cli/conversations"',
      `printf '{"real":"attributed-ok"}\\n' > "$HOME/.gemini/antigravity-cli/conversations/${uuid}.jsonl"`,
      `printf '{"type":"init","conversation_id":"${uuid}"}\\n'`,
    ].join("\n");
    withFixture(stubBody, (fixture) => {
      const outcome = runHarness(fixture, [
        "--model",
        LOCKED_MODEL,
        "--output-format",
        "stream-json",
        "--print=structured control",
      ]);
      expect(outcome.status).toBe(0);
      expect(outcome.spawned).toBe(true);
      expect(outcome.command.attributed_conversation_ids).toEqual([uuid]);
      const copied = join(
        outcome.bundle,
        "agent-traces",
        "gemini-conversations",
        `${uuid}.jsonl`,
      );
      expect(existsSync(copied)).toBe(true);
      expect(outcome.skippedLog).not.toContain(
        `conversations/${uuid}.jsonl\tunattributed`,
      );
      expectManifestStrict(outcome.bundle);
    });
  }, 30_000);
});

// #1060: run bundle ids must not collide on the timestamp+PID path (container
// PID namespaces reuse low PIDs under concurrent runs).
describe("trace-agy 2026-12-27 R2 P3 (#1060) collision-free bundle id", () => {
  test("existing timestamp+PID bundle path does not abort the run or get reused", () => {
    withFixture("printf 'FAKE_AGY_RAN\\n'", (fixture) => {
      const fakeDate = join(fixture.binDir, "date");
      writeFileSync(
        fakeDate,
        [
          "#!/usr/bin/env bash",
          'if [ "$1" = "-u" ] && [ "$2" = "+%Y%m%dT%H%M%SZ" ]; then',
          '  : > "$DATE_READY"',
          '  while [ ! -e "$DATE_GO" ]; do sleep 0.02; done',
          "  printf '20261227T000000Z\\n'",
          "  exit 0",
          "fi",
          'exec /usr/bin/date "$@"',
          "",
        ].join("\n"),
      );
      chmodSync(fakeDate, 0o755);
      const ready = join(fixture.root, "date-ready");
      const go = join(fixture.root, "date-go");
      const script = [
        "set -u",
        'ready="$1"; go="$2"; harness="$3"; team="$4"; ws="$5"; audited="$6"; model="$7"',
        'export DATE_READY="$ready" DATE_GO="$go"',
        'bash "$harness" "$team" --workspace "$ws" --timeout 20 -- --model "$model" --print=collision-test >"$ready.out" 2>"$ready.err" &',
        "pid=$!",
        'i=0; while [ ! -e "$ready" ] && [ "$i" -lt 500 ]; do sleep 0.02; i=$((i + 1)); done',
        'if [ ! -e "$ready" ]; then echo "DATE_GATE_TIMEOUT" >&2; kill -9 "$pid" 2>/dev/null || true; exit 90; fi',
        'mkdir -p "$audited/.audit-traces/$team/20261227T000000Z-$pid"',
        ': > "$go"',
        'wait "$pid"; rc=$?',
        'echo "HARNESS_EXIT=$rc"',
      ].join("\n");
      const res = spawnSync(
        "bash",
        [
          "-c",
          script,
          "collision-test",
          ready,
          go,
          fixture.harness,
          TEAM_ID,
          fixture.workspace,
          fixture.auditedRoot,
          LOCKED_MODEL,
        ],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            HOME: fixture.home,
            PATH: `${fixture.binDir}${delimiter}${process.env.PATH ?? ""}`,
            QUIESCE_SECS: "0",
            STUB_INVOKED_MARKER: fixture.markerPath,
          },
          timeout: 30_000,
        },
      );
      expect(res.stderr).not.toContain("DATE_GATE_TIMEOUT");
      const exitMatch = res.stdout.match(/^HARNESS_EXIT=(\d+)$/m);
      expect(exitMatch, res.stdout + res.stderr).not.toBeNull();
      expect(Number(exitMatch?.[1])).toBe(0);
      expect(existsSync(fixture.markerPath), "agy must be spawned").toBe(true);
      const harnessOut = readIfExists(`${ready}.out`);
      const bundleMatch = harnessOut.match(/^bundle: (.+)$/m);
      expect(bundleMatch, harnessOut).not.toBeNull();
      const bundle = bundleMatch?.[1]?.trim() ?? "";
      expect(bundle).not.toBe("");
      expect(basenameIsFixedCollision(bundle)).toBe(false);
      expect(existsSync(join(bundle, "command.json"))).toBe(true);
      const fixedPathBundles = bundlesUnder(fixture.auditedRoot, TEAM_ID).filter(
        basenameIsFixedCollision,
      );
      expect(fixedPathBundles.length).toBe(1);
      expectManifestStrict(bundle);
    });
  }, 60_000);
});

function basenameIsFixedCollision(path: string): boolean {
  const base = path.split("/").at(-1) ?? "";
  return /^20261227T000000Z-\d+$/.test(base);
}

// #1088: --timeout must SIGKILL an agy that ignores SIGTERM after a bounded
// kill-after grace period instead of waiting indefinitely.
describe("trace-agy 2026-12-27 R2 P3 (#1088) timeout kill-after", () => {
  test("TERM-ignoring agy is killed shortly after --timeout", () => {
    const stubBody = [
      'trap "" TERM',
      "sleep 8",
      "exit 0",
    ].join("\n");
    withFixture(stubBody, (fixture) => {
      const started = Date.now();
      const outcome = runHarness(
        fixture,
        ["--model", LOCKED_MODEL, "--print=timeout-hard-kill"],
        { timeoutSecs: "1", spawnTimeoutMs: 15_000 },
      );
      const elapsedMs = Date.now() - started;
      // GNU timeout(1) returns 124 when SIGTERM ends the child and 137 when
      // --kill-after escalates to SIGKILL; both prove the timeout fired.
      expect(outcome.status).not.toBeNull();
      const status = outcome.status ?? -1;
      expect([124, 137]).toContain(status);
      expect(outcome.spawned).toBe(true);
      expect(outcome.command.exit_code).toBe(status);
      expect(elapsedMs).toBeLessThan(6_000);
      expectManifestStrict(outcome.bundle);
    });
  }, 30_000);
});
