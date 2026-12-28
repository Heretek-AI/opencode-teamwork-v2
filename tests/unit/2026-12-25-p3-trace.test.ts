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
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";

const HARNESS = resolve(import.meta.dir, "../../.audit-traces/bin/trace-agy.sh");
const TEAM_ID = "p3-trace-issues";
const LOCKED_MODEL = "gemini-helium-medium";

interface CommandJson {
  exit_code: number | string;
  agy_argv: string[];
  output_format_requested: string | null;
  attributed_conversation_ids: string[];
  note: string;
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

interface FixtureOptions {
  setupWorkspace?: (workspace: string) => void;
  extraBin?: Record<string, string>;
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
  subprocessesLog: string;
}

function stubSource(body: string): string {
  return [
    "#!/usr/bin/env bash",
    'if [ "${1:-}" = "--version" ]; then',
    "  printf 'fake-agy-p3-trace\\n'",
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
  options: FixtureOptions = {},
): Fixture {
  const root = mkdtempSync(join(tmpdir(), "p3-trace-issues-"));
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
    for (const [name, script] of Object.entries(options.extraBin ?? {})) {
      const p = join(binDir, name);
      writeFileSync(p, script);
      chmodSync(p, 0o755);
    }
    if (options.setupWorkspace !== undefined) options.setupWorkspace(workspace);
    const markerPath = join(root, "agy-invoked.marker");
    return { root, auditedRoot, workspace, home, binDir, harness, markerPath };
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

function withFixture(
  fixtureOrStub: string | Fixture,
  body: (fixture: Fixture) => void,
  options?: FixtureOptions,
): void {
  const fixture =
    typeof fixtureOrStub === "string"
      ? createFixture(fixtureOrStub, options)
      : fixtureOrStub;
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
    P3_AUDITED_ROOT: fixture.auditedRoot,
    P3_TEAM_ID: TEAM_ID,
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
    subprocessesLog: readIfExists(join(bundle, "subprocesses.log")),
  };
}

function expectManifestStrict(bundle: string): void {
  const manifest = spawnSync("sha256sum", ["-c", "--strict", "MANIFEST.sha256"], {
    cwd: bundle,
    encoding: "utf8",
  });
  expect(manifest.status).toBe(0);
}

function listFilesRecursive(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFilesRecursive(p));
    else out.push(p);
  }
  return out.sort();
}

interface PatternCase {
  name: string;
  input: string;
  absent: string[];
  present: string[];
  presentRe?: RegExp;
}

function applyPatternLists(cases: PatternCase[]): Record<string, Record<string, string>> {
  const source = readFileSync(HARNESS, "utf8");
  const blockRe = /(patterns|_argv_patterns|_redact_patterns) = \[([\s\S]*?)\n\]/g;
  const blocks = new Map<string, string>();
  for (const match of source.matchAll(blockRe)) {
    blocks.set(match[1] ?? "", match[2] ?? "");
  }
  expect([...blocks.keys()].sort()).toEqual([
    "_argv_patterns",
    "_redact_patterns",
    "patterns",
  ]);
  const dir = mkdtempSync(join(tmpdir(), "p3-trace-patterns-"));
  try {
    const corpusPath = join(dir, "corpus.json");
    writeFileSync(corpusPath, JSON.stringify(cases));
    const blockPaths: string[] = [];
    for (const [i, name] of ["patterns", "_argv_patterns", "_redact_patterns"].entries()) {
      const blockPath = join(dir, `block-${i}.txt`);
      writeFileSync(blockPath, `${name} = [${blocks.get(name) ?? ""}\n]`);
      blockPaths.push(blockPath);
    }
    const runnerPath = join(dir, "runner.py");
    writeFileSync(
      runnerPath,
      [
        "import json, re, sys",
        "corpus = json.load(open(sys.argv[1]))",
        "out = {}",
        "for bi, bp in enumerate(sys.argv[2:]):",
        "    ns = {}",
        "    exec(open(bp).read(), ns)",
        "    pats = next(v for v in ns.values() if isinstance(v, list))",
        "    for case in corpus:",
        "        text = case['input']",
        "        for pat, repl in pats:",
        "            text = re.sub(pat, repl, text)",
        "        out.setdefault(str(bi), {})[case['name']] = text",
        "print(json.dumps(out))",
        "",
      ].join("\n"),
    );
    const res = spawnSync("python3", [runnerPath, corpusPath, ...blockPaths], {
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(res.status, res.stderr).toBe(0);
    return JSON.parse(res.stdout) as Record<string, Record<string, string>>;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function expectPatternCases(cases: PatternCase[]): void {
  const results = applyPatternLists(cases);
  const blockLabels = [
    "patterns (redact)",
    "_argv_patterns (capture_proc_tree)",
    "_redact_patterns (command_json)",
  ];
  for (const [i, blockLabel] of blockLabels.entries()) {
    for (const shape of cases) {
      const output = results[String(i)]?.[shape.name] ?? "";
      for (const bad of shape.absent) {
        expect(output, `${blockLabel} / ${shape.name} must not contain ${bad}`).not.toContain(bad);
      }
      for (const good of shape.present) {
        expect(output, `${blockLabel} / ${shape.name} must contain ${good}`).toContain(good);
      }
      if (shape.presentRe !== undefined) {
        expect(output, `${blockLabel} / ${shape.name} must match ${String(shape.presentRe)}`).toMatch(
          shape.presentRe,
        );
      }
    }
  }
}

// #693: the raw --output-format flag value must be redacted in
// command.json.output_format_requested and the stream.jsonl placeholder echo,
// while a legitimate stream-json request keeps recording stream-json.
describe("trace-agy 2026-12-25 P3 (693) output-format value redaction", () => {
  test("credential-shaped --output-format is redacted in command.json and stream.jsonl; stream-json still records", () => {
    // Assembled at runtime so no secret-shaped literal is committed.
    const formatCanary = ["sk", "-", "FormatCanary9f3a7c2b"].join("");
    withFixture("printf 'fake-ok\\n'", (fixture) => {
      const result = runHarness(fixture, [
        "--model",
        LOCKED_MODEL,
        `--output-format=${formatCanary}`,
        "--print=hi",
      ]);
      expect(result.status).toBe(0);
      expect(result.spawned).toBe(true);
      expect(result.command.output_format_requested).not.toBe(formatCanary);
      if (result.command.output_format_requested !== null) {
        expect(
          String(result.command.output_format_requested),
          "output_format_requested must not retain canary fragments",
        ).not.toContain(formatCanary);
      }
      expect(result.commandRaw, "command.json must not contain the raw output-format canary").not.toContain(
        formatCanary,
      );
      expect(result.streamLog, "stream.jsonl must not contain the raw output-format canary").not.toContain(
        formatCanary,
      );
      expect(result.streamLog).toContain("stream-json not requested");
      expect(result.command.note).not.toContain(formatCanary);
      expectManifestStrict(result.bundle);
    });

    withFixture("printf 'fake-ok\\n'", (fixture) => {
      const result = runHarness(fixture, [
        "--model",
        LOCKED_MODEL,
        "--output-format",
        "stream-json",
        "--print=hi",
      ]);
      expect(result.status).toBe(0);
      expect(result.spawned).toBe(true);
      expect(result.command.output_format_requested).toBe("stream-json");
      expect(result.streamLog).toContain("fake-ok");
      expect(result.streamLog).not.toContain("stream-json not requested");
    });
  }, 30_000);
});

// #729: QUIESCE_SECS=120 must be satisfiable on a stable brain; pre-fix the
// hard cap (120) stops the loop at stable=119 and always logs the warning.
describe("trace-agy 2026-12-25 P3 (729) quiescence max window", () => {
  test("QUIESCE_SECS=120 stable brain reaches stable check without hard-cap warning", () => {
    const stubBody = [
      'mkdir -p "$HOME/.gemini/antigravity-cli/brain"',
      'printf \'brain file\\n\' > "$HOME/.gemini/antigravity-cli/brain/x.txt"',
    ].join("\n");
    const options: FixtureOptions = {
      // Instant deterministic quiesce loop: no real wall-clock waits.
      extraBin: { sleep: "#!/bin/sh\nexit 0\n" },
    };
    withFixture(
      stubBody,
      (fixture) => {
        const result = runHarness(
          fixture,
          ["--model", LOCKED_MODEL, "--print=q test"],
          { extraEnv: { QUIESCE_SECS: "120" } },
        );
        expect(result.status).toBe(0);
        expect(result.spawned).toBe(true);
        expect(result.subprocessesLog).toContain("quiesce: brain stable for 120s");
        expect(result.subprocessesLog).not.toContain("quiesce: hard cap 120s reached");
        expectManifestStrict(result.bundle);
      },
      options,
    );
  }, 30_000);
});

// #730: gemini copy cap `find -size -10M` rounds to <10 MiB (effectively
// 9 MiB), omitting 9-10 MiB attributed conversation files with a false `size`
// skip reason instead of the documented exact 10,485,760-byte threshold.
describe("trace-agy 2026-12-25 P3 (730) gemini 10 MiB copy boundary", () => {
  test("9,500,000-byte attributed conversation is copied, not skipped as size", () => {
    const convUuid = "22222222-3333-4444-8555-666666666666";
    const stubBody = [
      'mkdir -p "$HOME/.gemini/antigravity-cli/conversations"',
      `head -c 9500000 /dev/zero | tr '\\0' 'a' > "$HOME/.gemini/antigravity-cli/conversations/${convUuid}.jsonl"`,
      `printf '{"conversation_id":"${convUuid}"}\\n'`,
    ].join("\n");
    withFixture(stubBody, (fixture) => {
      const result = runHarness(fixture, [
        "--model",
        LOCKED_MODEL,
        "--print=size test",
      ]);
      expect(result.status).toBe(0);
      expect(result.spawned).toBe(true);
      const copiedPath = join(
        result.bundle,
        "agent-traces",
        "gemini-conversations",
        `${convUuid}.jsonl`,
      );
      expect(
        existsSync(copiedPath),
        "9.5 MB attributed conversation below the documented 10 MiB cap must be copied",
      ).toBe(true);
      if (existsSync(copiedPath)) {
        expect(statSync(copiedPath).size).toBeGreaterThan(0);
      }
      expect(result.skippedLog).not.toContain(`conversations/${convUuid}.jsonl\tsize`);
      expect(result.command.attributed_conversation_ids).toContain(convUuid);
      expectManifestStrict(result.bundle);
    });
  }, 30_000);
});

// #731: base64 Bearer suffix, token-only URL userinfo, and embedded-quote env
// tails must be fully redacted in every copy path (redact/argv/command_json).
describe("trace-agy 2026-12-25 P3 (731) redaction leaks", () => {
  const bearerToken = ["abc", "+", "def/ghi=="].join("");
  const bearerSuffix = "+def/ghi==";
  const urlToken = ["tokonly", "secret"].join("");
  const embeddedEnvLine = ["OPENAI_API_", "KEY=", "ab", '"', "cd rest"].join("");
  const bearerLine = '{"auth":"Bea' + "rer " + bearerToken + '"}';
  const tokenUrlLine = `url: ${["https://", urlToken, "@host/path"].join("")}`;

  function expectRedacted731(label: string, text: string): void {
    expect(text, `${label} must not contain Bearer base64 suffix`).not.toContain(bearerSuffix);
    expect(text, `${label} must not contain Bearer suffix fragment`).not.toContain("def/ghi");
    expect(text, `${label} must not contain token-only URL userinfo`).not.toContain(urlToken);
    expect(text, `${label} must not contain embedded-quote env tail`).not.toContain("cd rest");
    expect(text, `${label} must not contain [REDACTED]"cd`).not.toContain('[REDACTED]"cd');
    expect(text, `${label} must contain redaction marker`).toContain("[REDACTED]");
  }

  test("all leak shapes are redacted in stdout, stream, command.json, subprocesses, and workspace trace", () => {
    const stubBody = [
      `printf '%s\\n' '${bearerLine}'`,
      `printf '%s\\n' '${tokenUrlLine}'`,
      `printf '%s\\n' '${embeddedEnvLine}'`,
      `printf '%s\\n' '${embeddedEnvLine}' > ./leaks.txt`,
      // Keep the process tree alive long enough for the harness's
      // /proc cmdline poll to capture the prompt argv under load.
      "sleep 3",
    ].join("\n");
    withFixture(stubBody, (fixture) => {
      const prompt = ["redact test", bearerLine, tokenUrlLine, embeddedEnvLine].join(" | ");
      const result = runHarness(fixture, [
        "--model",
        LOCKED_MODEL,
        "--output-format",
        "stream-json",
        `--print=${prompt}`,
      ]);
      expect(result.status).toBe(0);
      expect(result.spawned).toBe(true);
      const leaksTracePath = join(result.bundle, "agent-traces", "leaks.txt");
      expect(existsSync(leaksTracePath)).toBe(true);
      const leaksTrace = readIfExists(leaksTracePath);
      const artifacts: Array<[string, string]> = [
        ["stdout.log", result.stdoutLog],
        ["stream.jsonl", result.streamLog],
        ["command.json", result.commandRaw],
        ["subprocesses.log", result.subprocessesLog],
        ["agent-traces/leaks.txt", leaksTrace],
      ];
      for (const [label, text] of artifacts) {
        expectRedacted731(label, text);
      }
      for (const [label, text] of artifacts) {
        expect(text, `${label} must preserve redacted env key`).toContain(
          ["OPENAI_API_", "KEY=[REDACTED]"].join(""),
        );
      }
      expect(result.stdoutLog).toContain('"auth":"[REDACTED]"');
      expectManifestStrict(result.bundle);
    });
  }, 30_000);

  test("all three synced pattern lists redact every #731 shape", () => {
    const cases: PatternCase[] = [
      {
        name: "bearer-base64",
        input: `auth Bearer ${bearerToken} end`,
        absent: [bearerSuffix, "def/ghi"],
        present: ["Bearer [REDACTED]"],
      },
      {
        name: "url-token-userinfo",
        input: `visit ${["https://", urlToken, "@host/path"].join("")} end`,
        absent: [urlToken],
        present: ["[REDACTED]@host/path"],
      },
      {
        name: "env-embedded-quote",
        input: embeddedEnvLine,
        absent: ["cd rest", '"cd'],
        present: ["OPENAI_API_KEY=[REDACTED]"],
      },
      {
        name: "url-port-benign",
        input: "https://git.example.com:8443/repo.git",
        absent: [],
        present: ["https://git.example.com:8443/repo.git"],
      },
      {
        name: "max-tokens-benign",
        input: "max_tokens=4096",
        absent: [],
        present: ["max_tokens=4096"],
      },
    ];
    expectPatternCases(cases);
  });
});

// #732: `# workspace skipped count` must include workspace copy-missing
// entries appended by the final completeness pass.
describe("trace-agy 2026-12-25 P3 (732) workspace skipped count", () => {
  test("workspace skipped count matches workspace entries after copy-missing append", () => {
    const stubBody = [
      "printf 'unreadable workspace content\\n' > ./locked.txt",
      "chmod 000 ./locked.txt",
      // Deterministic copy failure even if the runner can read mode-000 files:
      // pre-create the destination as a directory.
      'mkdir -p "$P3_AUDITED_ROOT/.audit-traces/$P3_TEAM_ID/"*/agent-traces/locked.txt',
    ].join("\n");
    withFixture(stubBody, (fixture) => {
      const result = runHarness(fixture, [
        "--model",
        LOCKED_MODEL,
        "--print=skipcount test",
      ]);
      expect(result.status).toBe(0);
      expect(result.spawned).toBe(true);
      expect(result.skippedLog).toContain("workspace/locked.txt\tcopy-missing");
      const workspaceLines = result.skippedLog
        .split("\n")
        .filter((line) => line.startsWith("workspace/"));
      const countMatch = result.skippedLog.match(/^# workspace skipped count: (\d+)$/m);
      expect(countMatch).not.toBeNull();
      const reported = Number(countMatch?.[1] ?? "-1");
      expect(reported).toBe(workspaceLines.length);
      expect(reported).toBeGreaterThanOrEqual(1);
      expect(result.skippedLog).toContain("# final copy-missing count: 1");
      expectManifestStrict(result.bundle);
    });
  }, 30_000);
});

// #734: an unreadable pre-existing briefing/handoff artifact is silently
// omitted because the final completeness pass only scans newer-than-marker
// files. Every promised pre-existing artifact must be recorded copy-missing.
describe("trace-agy 2026-12-25 P3 (734) unreadable old briefing artifacts", () => {
  test("old unreadable briefing/dispatch/handoff/progress artifacts are logged copy-missing", () => {
    const artifactNames = ["BRIEFING.md", "DISPATCH.md", "handoff-old.md", "progress.md"];
    const stubBody = [
      "for f in BRIEFING.md DISPATCH.md handoff-old.md progress.md; do",
      '  mkdir -p "$P3_AUDITED_ROOT/.audit-traces/$P3_TEAM_ID/"*/agent-traces/"$f"',
      "done",
    ].join("\n");
    const options: FixtureOptions = {
      setupWorkspace: (workspace) => {
        const oldTime = new Date("2020-01-01T00:00:00Z");
        for (const name of artifactNames) {
          const p = join(workspace, name);
          writeFileSync(p, `old ${name} content\n`);
          utimesSync(p, oldTime, oldTime);
          chmodSync(p, 0o000);
        }
      },
    };
    withFixture(
      stubBody,
      (fixture) => {
        const result = runHarness(fixture, [
          "--model",
          LOCKED_MODEL,
          "--print=brief test",
        ]);
        expect(result.status).toBe(0);
        expect(result.spawned).toBe(true);
        for (const name of artifactNames) {
          expect(
            result.skippedLog,
            `${name} must be listed as workspace copy-missing`,
          ).toContain(`workspace/${name}\tcopy-missing`);
          const dst = join(result.bundle, "agent-traces", name);
          const isRegularFile = existsSync(dst) && lstatSync(dst).isFile();
          expect(isRegularFile, `${name} must not be copied as a regular file`).toBe(false);
        }
        expectManifestStrict(result.bundle);
      },
      options,
    );
  }, 30_000);
});

// #736: a conversation_id example embedded in prompt text must not attribute
// a foreign conversation; real argv conversation flags must still attribute.
describe("trace-agy 2026-12-25 P3 (736) prompt example attribution", () => {
  test("prompt conversation_id example does not bundle foreign conversation or brain files", () => {
    const foreignUuid = "11111111-2222-4333-8444-555555555555";
    const stubBody = [
      'mkdir -p "$HOME/.gemini/antigravity-cli/conversations" "$HOME/.gemini/antigravity-cli/brain/11111111-2222-4333-8444-555555555555"',
      `printf '{"foreign":"do-not-bundle"}\\n' > "$HOME/.gemini/antigravity-cli/conversations/${foreignUuid}.jsonl"`,
      `printf 'foreign brain transcript do-not-bundle\\n' > "$HOME/.gemini/antigravity-cli/brain/${foreignUuid}/transcript.md"`,
    ].join("\n");
    withFixture(stubBody, (fixture) => {
      const prompt = `Please use this example object {"conversation_id":"${foreignUuid}"} only as a schema sample.`;
      const result = runHarness(fixture, [
        "--model",
        LOCKED_MODEL,
        `--print=${prompt}`,
      ]);
      expect(result.status).toBe(0);
      expect(result.spawned).toBe(true);
      expect(result.command.attributed_conversation_ids).not.toContain(foreignUuid);
      expect(result.command.attributed_conversation_ids).toEqual([]);
      const agentTraces = join(result.bundle, "agent-traces");
      expect(existsSync(join(agentTraces, "gemini-conversations", `${foreignUuid}.jsonl`))).toBe(
        false,
      );
      expect(
        existsSync(join(agentTraces, "gemini-brain", foreignUuid, "transcript.md")),
      ).toBe(false);
      const files = listFilesRecursive(agentTraces);
      expect(files.some((p) => p.includes(foreignUuid))).toBe(false);
      for (const file of files) {
        expect(readFileSync(file, "utf8"), `${file} must not contain foreign content`).not.toContain(
          "do-not-bundle",
        );
      }
      expect(result.skippedLog).toContain(
        `conversations/${foreignUuid}.jsonl\tunattributed`,
      );
      expect(result.skippedLog).toContain(
        `brain/${foreignUuid}/transcript.md\tunattributed`,
      );
      expectManifestStrict(result.bundle);
    });
  }, 30_000);

  test("positive control: --conversation <uuid> still attributes and copies the conversation", () => {
    const realUuid = "33333333-4444-4555-8666-777777777777";
    const stubBody = [
      'mkdir -p "$HOME/.gemini/antigravity-cli/conversations"',
      `printf '{"real":"attributed-ok"}\\n' > "$HOME/.gemini/antigravity-cli/conversations/${realUuid}.jsonl"`,
    ].join("\n");
    withFixture(stubBody, (fixture) => {
      const result = runHarness(fixture, [
        "--model",
        LOCKED_MODEL,
        "--conversation",
        realUuid,
        "--print=hi",
      ]);
      expect(result.status).toBe(0);
      expect(result.spawned).toBe(true);
      expect(result.command.attributed_conversation_ids).toContain(realUuid);
      const copiedPath = join(
        result.bundle,
        "agent-traces",
        "gemini-conversations",
        `${realUuid}.jsonl`,
      );
      expect(existsSync(copiedPath)).toBe(true);
      expect(readIfExists(copiedPath)).toContain("attributed-ok");
      expect(result.skippedLog).not.toContain(`conversations/${realUuid}.jsonl\tunattributed`);
      expectManifestStrict(result.bundle);
    });
  }, 30_000);
});

// #769: escaped-JSON credentials, unsigned JWTs, unterminated PGP private key
// blocks, and ASIA key IDs must be redacted in logs/argv/proc captures while
// benign token/password-prefixed fields survive.
describe("trace-agy 2026-12-25 P3 (769) escaped JSON, unsigned JWT, PGP, ASIA", () => {
  const escCanary = "CANARY_ESC_" + "DOUBLE";
  const escapedJsonLine =
    "{" +
    '\\"' +
    "pass" +
    'word\\": ' +
    '\\"' +
    escCanary +
    '\\"' +
    "}";
  const jwtHeader = "eyJhbGci" + "OiJub25lIn0";
  const jwtPayload = "eyJzdWIi" + "OiIxMjM0NTY3ODkwIn0";
  const unsignedJwt = `${jwtHeader}.${jwtPayload}.`;
  const pgpHeader = "-----BEGIN " + "PGP PRIVATE " + "KEY BLOCK-----";
  const pgpBody = "CANARY_PGP" + "_BODY";
  const asiaCanary = "ASIA" + "CANARYAWSASIA" + "ID1234";
  const asiaLine = "AWS_ACCESS_" + "KEY_ID=" + asiaCanary;
  const benignJson = '{"max_tokens":4096,"token_count":17,"password_policy":"strict"}';
  const shortAkia = "AKIA" + "IOSFODNN7";

  test("canaries are redacted in stdout.log, command.json, and subprocesses.log; benign controls survive", () => {
    const payloadLines = [
      escapedJsonLine,
      unsignedJwt,
      asiaLine,
      benignJson,
      shortAkia,
      pgpHeader,
      pgpBody,
    ];
    const stubBody = [
      ...payloadLines.map((line) => `printf '%s\\n' '${line}'`),
      // Keep the process tree alive long enough for the harness's
      // /proc cmdline poll to capture the prompt argv under load.
      "sleep 3",
    ].join("\n");
    withFixture(stubBody, (fixture) => {
      const prompt = payloadLines.join(" | ");
      const result = runHarness(fixture, [
        "--model",
        LOCKED_MODEL,
        `--print=${prompt}`,
      ]);
      expect(result.status).toBe(0);
      expect(result.spawned).toBe(true);
      const canaries = [escCanary, unsignedJwt, pgpBody, asiaCanary];
      const artifacts: Array<[string, string]> = [
        ["stdout.log", result.stdoutLog],
        ["command.json", result.commandRaw],
        ["subprocesses.log", result.subprocessesLog],
      ];
      for (const [label, text] of artifacts) {
        for (const canary of canaries) {
          expect(text, `${label} must not contain ${canary}`).not.toContain(canary);
        }
        expect(text, `${label} must contain redaction marker`).toMatch(
          /\[REDACTED(-JWT)?\]/,
        );
      }
      expect(result.stdoutLog).toContain(benignJson);
      expect(result.stdoutLog).toContain(shortAkia);
      for (const fragment of [
        "max_tokens",
        "4096",
        "token_count",
        "17",
        "password_policy",
        "strict",
        shortAkia,
      ]) {
        expect(result.stdoutLog, `stdout.log must preserve benign ${fragment}`).toContain(
          fragment,
        );
        expect(result.commandRaw, `command.json must preserve benign ${fragment}`).toContain(
          fragment,
        );
      }
      expectManifestStrict(result.bundle);
    });
  }, 30_000);

  test("all three synced pattern lists redact every #769 regular shape and preserve benign controls", () => {
    const cases: PatternCase[] = [
      {
        name: "escaped-json-password",
        input: escapedJsonLine,
        absent: [escCanary],
        present: ["[REDACTED]"],
      },
      {
        name: "unsigned-jwt",
        input: unsignedJwt,
        absent: [unsignedJwt, jwtHeader, jwtPayload],
        present: [],
        presentRe: /\[REDACTED(-JWT)?\]/,
      },
      {
        name: "asia-key-id",
        input: asiaLine,
        absent: [asiaCanary],
        present: ["[REDACTED]"],
      },
      {
        name: "benign-json",
        input: benignJson,
        absent: [],
        present: [benignJson],
      },
      {
        name: "short-akia-benign",
        input: shortAkia,
        absent: [],
        present: [shortAkia],
      },
    ];
    expectPatternCases(cases);
  });
});

// CI portability: strace (default -s 32) truncates argv strings and escapes
// embedded quotes, so credential values can be cut before the redaction
// patterns see a complete value. A deterministic fake strace checks both the
// explicit -s capture size and the truncated escaped-value redaction; the
// fake honours `-s` (like real strace) unless FAKE_STRACE_LIMIT opts into a
// hard truncation boundary for the truncation test.
describe("trace-agy 2026-12-25 CI (strace capture redaction)", () => {
  const fakeStrace = String.raw`#!/usr/bin/env python3
import os, sys
argv = sys.argv[1:]
out = None
limit = 32
i = 0
while i < len(argv):
    a = argv[i]
    if a == "-f":
        i += 1
    elif a == "-e":
        i += 2
    elif a == "-o":
        out = argv[i + 1]
        i += 2
    elif a == "-s":
        limit = int(argv[i + 1])
        i += 2
    elif a == "--":
        i += 1
        break
    elif a.startswith("-"):
        i += 1
    else:
        break
cmd = argv[i:]
override = int(os.environ.get("FAKE_STRACE_LIMIT", "0"))
if override > 0:
    limit = min(limit, override)
def q(s):
    b = s.encode("utf-8", "replace")
    trunc = len(b) > limit
    if trunc:
        b = b[:limit]
    t = b.decode("utf-8", "ignore")
    e = ""
    for c in t:
        if c == "\\":
            e += "\\\\"
        elif c == '"':
            e += '\\"'
        elif c == "\n":
            e += "\\n"
        elif c == "\r":
            e += "\\r"
        elif c == "\t":
            e += "\\t"
        else:
            e += c
    return '"' + e + ('"...' if trunc else '"')
line = "4242 execve(%s, [%s], 0x0 /* 10 vars */) = 0\n" % (q(cmd[0]), ", ".join(q(x) for x in cmd))
if out is not None:
    with open(out, "w", encoding="utf-8") as f:
        f.write(line)
os.execvp(cmd[0], cmd)
`;

  test("escaped and strace-truncated credential forms are redacted by all three synced lists", () => {
    expectPatternCases([
      {
        name: "escaped-complete-auth",
        input: '{"\\"auth\\":\\"Bearer CANARY_AUTH_COMPLETE\\"}',
        absent: ["CANARY_AUTH_COMPLETE"],
        present: ["[REDACTED]"],
      },
      {
        name: "escaped-truncated-password",
        input: '--print={\\"password\\": \\"CANARY_TRUNC_SECRET_\\"...]',
        absent: ["CANARY_TRUNC"],
        present: ["[REDACTED]"],
      },
      {
        name: "escaped-truncated-auth",
        input: '--print={\\"auth\\":\\"B"...]',
        absent: ['\\"B"'],
        present: ["[REDACTED]"],
      },
    ]);
  });

  test("strace execve list credential flags are redacted by all three synced lists", () => {
    const argCanary = ["CANARY_STRACE", "ARG_123"].join("_");
    const keyCanary = ["CANARY_STRACE", "KEY_456"].join("_");
    expectPatternCases([
      {
        name: "strace-separated-credential-args",
        input: `execve("/x/agy", ["/x/agy", "--password", "${argCanary}", "--api-key", "${keyCanary}", "--print=hi"], 0x0) = 0`,
        absent: [argCanary, keyCanary],
        present: ['"--password", "[REDACTED]"', '"--api-key", "[REDACTED]"'],
      },
    ]);
  });

  test("long prompt credentials beyond 32 bytes are captured with -s and redacted", () => {
    const canary = "CANARY_STRACE_SECRET_98765";
    const prefix = "benign-prefix-".repeat(4);
    withFixture(
      "printf 'fake-ok\\n'",
      (fixture) => {
        const result = runHarness(fixture, [
          "--model",
          LOCKED_MODEL,
          `--print=${prefix} {"password":"${canary}"}`,
        ]);
        expect(result.status).toBe(0);
        expect(result.spawned).toBe(true);
        expect(result.subprocessesLog).toContain("# strace: present");
        expect(result.subprocessesLog).toContain("execve(");
        expect(result.subprocessesLog).not.toContain(canary);
        expect(result.subprocessesLog).toContain("[REDACTED]");
        expectManifestStrict(result.bundle);
      },
      { extraBin: { strace: fakeStrace } },
    );
  }, 30_000);

  test("strace-escaped plain and pre-escaped credential fields redact without swallowing later fields", () => {
    const plainCanary = "CANARY_STRACE_PLAIN_" + "AUTH";
    const envCanary = "CANARY_STRACE_ENV_" + "VALUE";
    const escCanary = "CANARY_STRACE_ESC_" + "PASSWORD";
    const shortAkia = "AKIA" + "IOSFODNN7";
    const benignJson = '{"max_tokens":4096,"token_count":17,"password_policy":"strict"}';
    const prompt = [
      `{"auth":"Bearer ${plainCanary}"}`,
      `OPENAI_API_KEY=${envCanary}`,
      '{\\"password\\": \\"' + escCanary + '\\"}',
      benignJson,
      shortAkia,
    ].join(" | ");
    withFixture(
      "printf 'fake-ok\\n'",
      (fixture) => {
        const result = runHarness(fixture, [
          "--model",
          LOCKED_MODEL,
          `--print=${prompt}`,
        ]);
        expect(result.status).toBe(0);
        expect(result.spawned).toBe(true);
        expect(result.subprocessesLog).toContain("# strace: present");
        expect(result.subprocessesLog).toContain("execve(");
        for (const canary of [plainCanary, envCanary, escCanary]) {
          expect(
            result.subprocessesLog,
            `subprocesses.log must not contain ${canary}`,
          ).not.toContain(canary);
        }
        expect(result.subprocessesLog).toContain("[REDACTED]");
        expect(result.subprocessesLog).toContain("OPENAI_API_KEY=[REDACTED]");
        for (const fragment of [
          "max_tokens",
          "4096",
          "token_count",
          "17",
          "password_policy",
          "strict",
          shortAkia,
        ]) {
          expect(
            result.subprocessesLog,
            `subprocesses.log must preserve benign ${fragment}`,
          ).toContain(fragment);
        }
        expectManifestStrict(result.bundle);
      },
      { extraBin: { strace: fakeStrace } },
    );
  }, 30_000);

  test("strace truncation inside an escaped credential value still redacts the prefix", () => {
    const canary = "CANARY_STRACEPART_LONGVALUE";
    withFixture(
      "printf 'fake-ok\\n'",
      (fixture) => {
        const result = runHarness(
          fixture,
          ["--model", LOCKED_MODEL, `--print={"password":"${canary}"}`],
          { extraEnv: { FAKE_STRACE_LIMIT: "32" } },
        );
        expect(result.status).toBe(0);
        expect(result.spawned).toBe(true);
        expect(result.subprocessesLog).toContain("# strace: present");
        expect(result.subprocessesLog).toContain("execve(");
        expect(result.subprocessesLog).not.toContain("CANARY_");
        expect(result.subprocessesLog).toContain("[REDACTED]");
        expectManifestStrict(result.bundle);
      },
      { extraBin: { strace: fakeStrace } },
    );
  }, 30_000);
});
