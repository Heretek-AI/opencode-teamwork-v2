import { describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import {
  LOCKED_MODEL,
  RESULT_STUB,
  allFiles,
  createTraceFixture,
  expectManifestStrict,
  bundlesUnder,
  readIfExists,
  runHarness,
  withTraceFixture,
  writeFixtureFile,
  type TraceFixture,
} from "./_helpers/trace-fixture.ts";

function realToolPath(tool: string): string {
  for (const entry of (process.env["PATH"] ?? "").split(delimiter)) {
    if (entry === "") continue;
    const candidate = join(entry, tool);
    if (existsSync(candidate)) return candidate;
  }
  return `/usr/bin/${tool}`;
}

function requireBundle(outcome: ReturnType<typeof runHarness>): string {
  if (outcome.bundle === "") {
    throw new Error(
      `trace-agy.sh produced no bundle (status=${String(outcome.status)} stderr=${outcome.stderr.trim()})`,
    );
  }
  return outcome.bundle;
}

describe("trace attribution and workspace capture", () => {
  test("text-mode JSON lines and prompt examples do not attribute foreign conversations; structured stream-json and nested subagent ids do", () => {
    const foreign = "22222222-3333-4444-8555-666666666666";
    const textStub = [
      `mkdir -p "$HOME/.gemini/antigravity-cli/conversations" "$HOME/.gemini/antigravity-cli/brain/${foreign}"`,
      `printf '{"foreign":"do-not-bundle"}\\n' > "$HOME/.gemini/antigravity-cli/conversations/${foreign}.jsonl"`,
      `printf 'foreign brain\\n' > "$HOME/.gemini/antigravity-cli/brain/${foreign}/transcript.md"`,
      `printf 'Schema example: {"conversation_id":"${foreign}"} end\\n'`,
    ].join("\n");
    withTraceFixture(textStub, (fixture) => {
      const outcome = runHarness(fixture, {
        agyArgs: [
          "--model",
          LOCKED_MODEL,
          "--output-format",
          "text",
          `--print=use {"conversation_id":"${foreign}"} as example`,
        ],
      });
      expect(outcome.status).toBe(0);
      expect(outcome.spawned).toBe(true);
      expect(outcome.command?.output_format_requested).toBe("text");
      expect(outcome.command?.attributed_conversation_ids).toEqual([]);
      const traces = join(outcome.bundle, "agent-traces");
      expect(existsSync(join(traces, "gemini-conversations", `${foreign}.jsonl`))).toBe(false);
      expect(existsSync(join(traces, "gemini-brain", foreign, "transcript.md"))).toBe(false);
      expect(outcome.skippedLog).toContain(`conversations/${foreign}.jsonl\tunattributed`);
      expect(outcome.skippedLog).toContain(`brain/${foreign}/transcript.md\tunattributed`);
      expect(outcome.skippedLog).toContain("# final copy-missing count: 0");
      expectManifestStrict(outcome.bundle);
    });

    const rootUuid = "11111111-2222-4333-8444-555555555555";
    const subUuid = "33333333-4444-4555-8666-777777777777";
    const structuredStub = [
      `mkdir -p "$HOME/.gemini/antigravity-cli/conversations" "$HOME/.gemini/antigravity-cli/brain/${rootUuid}" "$HOME/.gemini/antigravity-cli/brain/${subUuid}"`,
      `printf 'root-db\\n' > "$HOME/.gemini/antigravity-cli/conversations/${rootUuid}.db"`,
      `printf 'sub-db\\n' > "$HOME/.gemini/antigravity-cli/conversations/${subUuid}.db"`,
      `printf 'root-brain\\n' > "$HOME/.gemini/antigravity-cli/brain/${rootUuid}/transcript.jsonl"`,
      `printf 'sub-brain\\n' > "$HOME/.gemini/antigravity-cli/brain/${subUuid}/transcript.jsonl"`,
      `printf '{"event":"conversation_start","conversation_id":"${rootUuid}"}\\n'`,
      `printf '{"event":"step_update","step_update":{"conversation_id":"${rootUuid}","subagent_info":{"subagents":[{"conversation_id":"${subUuid}"}]}}}\\n'`,
    ].join("\n");
    withTraceFixture(structuredStub, (fixture) => {
      const outcome = runHarness(fixture, {
        agyArgs: [
          "--model",
          LOCKED_MODEL,
          "--output-format",
          "stream-json",
          "--print=structured",
        ],
      });
      expect(outcome.status).toBe(0);
      expect(outcome.spawned).toBe(true);
      expect(outcome.command?.attributed_conversation_ids).toEqual([rootUuid, subUuid].sort());
      const traces = join(outcome.bundle, "agent-traces");
      expect(readIfExists(join(traces, "gemini-conversations", `${rootUuid}.db`))).toContain(
        "root-db",
      );
      expect(readIfExists(join(traces, "gemini-conversations", `${subUuid}.db`))).toContain(
        "sub-db",
      );
      expect(
        readIfExists(join(traces, "gemini-brain", subUuid, "transcript.jsonl")),
      ).toContain("sub-brain");
      expect(outcome.skippedLog).not.toContain(`conversations/${subUuid}`);
      expect(outcome.skippedLog).toContain("# final copy-missing count: 0");
      expectManifestStrict(outcome.bundle);
    });
  }, 30_000);

  test("workspace gemini-* namespaces stay separate from attributed gemini evidence, including escape namespace", () => {
    const uuid = "11111111-2222-4333-8444-555555555555";
    const stubBody = [
      `mkdir -p "$HOME/.gemini/antigravity-cli/brain/${uuid}" "$HOME/.gemini/antigravity-cli/conversations" "$HOME/.gemini/antigravity-cli/implicit" "$HOME/.gemini/antigravity-cli/annotations"`,
      `printf 'brain-gemini\\n' > "$HOME/.gemini/antigravity-cli/brain/${uuid}/trace.md"`,
      `printf '{"conversation_id":"${uuid}"}\\n' > "$HOME/.gemini/antigravity-cli/conversations/${uuid}.jsonl"`,
      "printf 'root-gemini\\n' > \"$HOME/.gemini/antigravity-cli/root-store.pbtxt\"",
      "printf 'implicit-gemini\\n' > \"$HOME/.gemini/antigravity-cli/implicit/ctx.pbtxt\"",
      "printf 'annotations-gemini\\n' > \"$HOME/.gemini/antigravity-cli/annotations/ann.pbtxt\"",
      `mkdir -p "$PWD/gemini-brain/${uuid}" "$PWD/gemini-conversations" "$PWD/gemini-root" "$PWD/gemini-implicit" "$PWD/gemini-annotations" "$PWD/workspace/gemini-brain/${uuid}"`,
      `printf 'brain-workspace\\n' > "$PWD/gemini-brain/${uuid}/trace.md"`,
      `printf 'workspace-literal\\n' > "$PWD/workspace/gemini-brain/${uuid}/note.txt"`,
      `printf 'conversations-workspace\\n' > "$PWD/gemini-conversations/${uuid}.jsonl"`,
      "printf 'root-workspace\\n' > \"$PWD/gemini-root/root-store.pbtxt\"",
      "printf 'implicit-workspace\\n' > \"$PWD/gemini-implicit/ctx.pbtxt\"",
      "printf 'annotations-workspace\\n' > \"$PWD/gemini-annotations/ann.pbtxt\"",
      `printf '{"conversation_id":"${uuid}"}\\n'`,
    ].join("\n");
    withTraceFixture(stubBody, (fixture) => {
      const result = runHarness(fixture, {
        agyArgs: ["--model", LOCKED_MODEL, "--print=hi"],
      });
      expect(result.status).toBe(0);
      expect(result.spawned).toBe(true);
      const traces = join(result.bundle, "agent-traces");
      const checks: Array<[string, string]> = [
        [join(traces, "gemini-brain", uuid, "trace.md"), "brain-gemini"],
        [join(traces, "workspace", "gemini-brain", uuid, "trace.md"), "brain-workspace"],
        [
          join(traces, "gemini-conversations", `${uuid}.jsonl`),
          `"conversation_id":"${uuid}"`,
        ],
        [
          join(traces, "workspace", "gemini-conversations", `${uuid}.jsonl`),
          "conversations-workspace",
        ],
        [join(traces, "gemini-root", "root-store.pbtxt"), "root-gemini"],
        [join(traces, "workspace", "gemini-root", "root-store.pbtxt"), "root-workspace"],
        [join(traces, "gemini-implicit", "ctx.pbtxt"), "implicit-gemini"],
        [join(traces, "workspace", "gemini-implicit", "ctx.pbtxt"), "implicit-workspace"],
        [join(traces, "gemini-annotations", "ann.pbtxt"), "annotations-gemini"],
        [join(traces, "workspace", "gemini-annotations", "ann.pbtxt"), "annotations-workspace"],
        [join(traces, "workspace", "workspace", "gemini-brain", uuid, "note.txt"), "workspace-literal"],
      ];
      for (const [path, content] of checks) {
        expect(readIfExists(path), path).toContain(content);
      }
      expect(result.skippedLog).toContain("# final copy-missing count: 0");
      expectManifestStrict(result.bundle);
    });
  }, 30_000);

  test("pruned, snapshot-only, symlink, root-filter and newline/copy-missing workspace entries are all logged", () => {
    const uuid = "11111111-2222-4333-8444-555555555555";
    const stubBody = [
      "mkdir -p .git node_modules/pkg .audit-traces",
      "printf 'gitcfg\\n' > .git/config",
      "printf 'module.exports=1\\n' > node_modules/pkg/index.js",
      "printf 'own\\n' > .audit-traces/own.txt",
      "printf 'normal\\n' > normal.txt",
      "ln -s normal.txt link-file.txt",
      "mkdir -p symlink-target && ln -s symlink-target link-dir",
      "mkdir -p 'evil",
      "workspace'",
      "printf 'abc\\0def' > 'evil",
      "workspace/innocent.txt'",
      `mkdir -p "$HOME/.gemini/antigravity-cli/brain/${uuid}" "$HOME/.gemini/antigravity-cli/mcp/newserver" "$HOME/.gemini/config"`,
      "printf 'root-extra\\n' > \"$HOME/.gemini/antigravity-cli/notes.txt\"",
      "printf 'secret-target\\n' > \"$HOME/secret-target.txt\"",
      `ln -s "$HOME/secret-target.txt" "$HOME/.gemini/antigravity-cli/brain/${uuid}/link.jsonl"`,
      `printf 'real\\n' > "$HOME/.gemini/antigravity-cli/brain/${uuid}/real.jsonl"`,
      "printf 'cache\\n' > \"$HOME/.gemini/antigravity-cli/mcp/newserver/cache.json\"",
      "printf 'config\\n' > \"$HOME/.gemini/config/new.json\"",
      `printf '{"conversation_id":"${uuid}"}\\n'`,
    ].join("\n");
    withTraceFixture(stubBody, (fixture) => {
      const result = runHarness(fixture, {
        agyArgs: ["--model", LOCKED_MODEL, "--print=hi"],
      });
      expect(result.status).toBe(0);
      expect(result.spawned).toBe(true);
      const skipped = result.skippedLog;
      for (const rel of [".git/config", "node_modules/pkg/index.js", ".audit-traces/own.txt"]) {
        const escaped = rel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        expect(skipped).toMatch(new RegExp(`^workspace/${escaped}\\tpruned(?:\\s|$)`, "m"));
      }
      // Newline-bearing path must be escaped onto one line, not split/forged.
      expect(skipped).toContain(
        "workspace/evil\\nworkspace/innocent.txt\tbinary (omitted; not safely text-redactable)",
      );
      expect(skipped).toContain("mcp/newserver/cache.json\tsnapshot-only");
      expect(skipped).toContain("config/new.json\tsnapshot-only");
      expect(skipped).toContain("root/notes.txt\tfilter");
      expect(skipped).toContain(`brain/${uuid}/link.jsonl\tsymlink`);
      expect(skipped).toContain("workspace/link-file.txt\tsymlink (workspace symlink; not followed/copied)");
      expect(skipped).toContain("workspace/link-dir\tsymlink (workspace symlink; not followed/copied)");

      const traces = join(result.bundle, "agent-traces");
      expect(readIfExists(join(traces, "normal.txt")).trim()).toBe("normal");
      expect(existsSync(join(traces, ".git", "config"))).toBe(false);
      expect(existsSync(join(traces, "node_modules", "pkg", "index.js"))).toBe(false);
      expect(existsSync(join(traces, ".audit-traces", "own.txt"))).toBe(false);
      expect(existsSync(join(traces, "gemini-root", "notes.txt"))).toBe(false);
      expect(existsSync(join(traces, "gemini-brain", uuid, "link.jsonl"))).toBe(false);
      expect(existsSync(join(traces, "gemini-brain", uuid, "real.jsonl"))).toBe(true);
      expect(existsSync(join(traces, "link-file.txt"))).toBe(false);
      expect(skipped.split("\n").some((line) => line === "workspace/evil")).toBe(false);
      expectManifestStrict(result.bundle);
    });
  }, 30_000);

  test("old unreadable briefing artifacts are logged copy-missing and never copied", () => {
    const artifactNames = ["BRIEFING.md", "DISPATCH.md", "handoff-old.md", "progress.md"];
    const stubBody = [
      "for f in BRIEFING.md DISPATCH.md handoff-old.md progress.md; do",
      '  mkdir -p "$P3_AUDITED_ROOT/.audit-traces/$P3_TEAM_ID/"*/agent-traces/"$f"',
      "done",
    ].join("\n");
    const fixture = createTraceFixture(stubBody, {
      setupWorkspace: (workspace) => {
        const oldTime = new Date("2020-01-01T00:00:00Z");
        for (const name of artifactNames) {
          const p = join(workspace, name);
          writeFileSync(p, `old ${name} content\n`);
          utimesSync(p, oldTime, oldTime);
          chmodSync(p, 0o000);
        }
      },
    });
    try {
      const result = runHarness(fixture, {
        env: { P3_AUDITED_ROOT: fixture.auditedRoot, P3_TEAM_ID: "trace-unit" },
        agyArgs: ["--model", LOCKED_MODEL, "--print=brief test"],
      });
      expect(result.status).toBe(0);
      expect(result.spawned).toBe(true);
      for (const name of artifactNames) {
        expect(result.skippedLog, name).toContain(`workspace/${name}\tcopy-missing`);
        const dst = join(result.bundle, "agent-traces", name);
        const isRegular = existsSync(dst) && lstatSync(dst).isFile();
        expect(isRegular, name).toBe(false);
      }
      expectManifestStrict(result.bundle);
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("trace lifecycle, completeness markers and safety", () => {
  test("state-dir snapshots record created files and bundle lives under audited root not workspace git repo", () => {
    const stubBody = [
      'mkdir -p "$HOME/.gemini/antigravity-cli/log" "$HOME/.gemini/config"',
      'printf \'log line\\n\' > "$HOME/.gemini/antigravity-cli/log/cli-test.log"',
      'printf \'config: yes\\n\' > "$HOME/.gemini/config/config.json"',
      "true",
    ].join("\n");
    const fixture = createTraceFixture(stubBody, {
      setupWorkspace: (workspace) => {
        // workspaces with git init must still keep bundles in audited root.
        const init = spawnSync("git", ["init", "-q"], { cwd: workspace, encoding: "utf8" });
        if (init.status !== 0) throw new Error("workspace git init failed");
      },
    });
    try {
      const result = runHarness(fixture, {
        agyArgs: ["--model", LOCKED_MODEL, "--print=probe-state"],
      });
      expect(result.status).toBe(0);
      expect(result.spawned).toBe(true);
      const bundle = requireBundle(result);
      expect(bundle.startsWith(join(fixture.auditedRoot, ".audit-traces"))).toBe(true);
      expect(existsSync(join(fixture.workspace, ".audit-traces"))).toBe(false);
      const dirs = readIfExists(join(bundle, "state-snapshot", "directories.txt"))
        .split("\n")
        .filter((line) => line.length > 0);
      for (const [dir, needle] of [
        [join(fixture.home, ".gemini", "antigravity-cli"), "./log/cli-test.log"],
        [join(fixture.home, ".gemini", "config"), "./config.json"],
      ] as const) {
        const index = dirs.indexOf(dir);
        expect(index, dir).toBeGreaterThanOrEqual(0);
        const before = readIfExists(join(bundle, "state-snapshot", `before-${index}.txt`));
        const after = readIfExists(join(bundle, "state-snapshot", `after-${index}.txt`));
        expect(before).toContain(`# absent: ${dir}`);
        expect(after).toContain(needle);
      }
      expect(result.fsDiff).toContain("# state dir:");
      const skipped = result.skippedLog;
      expect(skipped).toContain("log/cli-test.log\tsnapshot-only");
      expect(skipped).toContain("config/config.json\tsnapshot-only");
      expectManifestStrict(bundle);
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  }, 30_000);

  test("workspace equal to audited repo root excludes the harness's own bundle from snapshots and fs-diff", () => {
    const fixture = createTraceFixture("printf 'C10_FAKE_AGY_OK\\n'", {
      workspaceIsAuditedRoot: true,
    });
    try {
      writeFileSync(join(fixture.workspace, "base.txt"), "base\n");
      const result = runHarness(fixture, {
        agyArgs: ["--model", LOCKED_MODEL, "--print=ping"],
      });
      expect(result.status).toBe(0);
      expect(result.spawned).toBe(true);
      const before = readIfExists(join(result.bundle, "state-snapshot", "before-0.txt"));
      const after = readIfExists(join(result.bundle, "state-snapshot", "after-0.txt"));
      expect(after).toContain("./base.txt");
      expect(after).toContain("./.audit-traces/bin/trace-agy.sh");
      expect(after).not.toContain(`./.audit-traces/${"trace-unit"}/`);
      expect(before).not.toContain(`./.audit-traces/${"trace-unit"}/`);
      expect(result.fsDiff).not.toMatch(/^\+.*\.audit-traces\/trace-unit\//m);
      expect(result.fsDiff).not.toContain("fs-diff.patch");
      expect(result.skippedLog).toContain("# workspace skipped count: 0");
      expectManifestStrict(result.bundle);
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  }, 30_000);

  test("snapshot sort death and find death both leave in-bundle INCOMPLETE markers and fs-diff caveats", () => {
    const realSort = realToolPath("sort");
    const failSort = [
      "#!/usr/bin/env bash",
      'for _a in "$@"; do',
      '  if [ "$_a" = "-k2" ]; then',
      "    cat >/dev/null; exit 1",
      "  fi",
      "done",
      `exec ${JSON.stringify(realSort)} "$@"`,
      "",
    ].join("\n");
    const sortFixture = createTraceFixture(RESULT_STUB, { extraBin: { sort: failSort } });
    try {
      writeFixtureFile(sortFixture.workspace, "pre-existing.txt", "pre-existing\n");
      const result = runHarness(sortFixture, {
        agyArgs: ["--model", LOCKED_MODEL, "--print=ping"],
      });
      expect(result.status).toBe(0);
      const bundle = requireBundle(result);
      const before0 = readIfExists(join(bundle, "state-snapshot", "before-0.txt"));
      const after0 = readIfExists(join(bundle, "state-snapshot", "after-0.txt"));
      const marker = /^# INCOMPLETE: snapshot pipeline failed rc=\d+ scope=.+$/m;
      expect(before0).not.toContain("./pre-existing.txt");
      expect(before0).toMatch(marker);
      expect(after0).toMatch(marker);
      expect(result.fsDiff).toContain("# INCOMPLETE:");
      expect(result.fsDiff).toContain(sortFixture.workspace);
      expectManifestStrict(bundle);
    } finally {
      rmSync(sortFixture.root, { recursive: true, force: true });
    }

    const realFind = realToolPath("find");
    const failFind = [
      "#!/usr/bin/env bash",
      'for _a in "$@"; do',
      '  if [ "$_a" = "-samefile" ]; then',
      "    printf '4096 ./pre-existing.txt\\n'; exit 1",
      "  fi",
      "done",
      `exec ${JSON.stringify(realFind)} "$@"`,
      "",
    ].join("\n");
    const findFixture = createTraceFixture(RESULT_STUB, { extraBin: { find: failFind } });
    try {
      writeFixtureFile(findFixture.workspace, "pre-existing.txt", "pre-existing\n");
      const result = runHarness(findFixture, {
        agyArgs: ["--model", LOCKED_MODEL, "--print=ping"],
      });
      expect(result.status).toBe(0);
      const bundle = requireBundle(result);
      expect(readIfExists(join(bundle, "state-snapshot", "before-0.txt"))).toMatch(
        /^# INCOMPLETE: snapshot pipeline failed rc=\d+ scope=.+$/m,
      );
      expect(result.fsDiff).toContain("# INCOMPLETE:");
      expectManifestStrict(bundle);
    } finally {
      rmSync(findFixture.root, { recursive: true, force: true });
    }
  }, 30_000);

  test("failing swarm sha256sum and brain-signature sort failures mark INCOMPLETE instead of clean hashes", () => {
    const uuid = "00000000-0000-4000-8000-000000000001";
    const realSha = realToolPath("sha256sum");
    const failSha = [
      "#!/usr/bin/env bash",
      'for _a in "$@"; do',
      '  if [[ "$_a" == *swarm.json ]]; then exit 1; fi',
      "done",
      `exec ${JSON.stringify(realSha)} "$@"`,
      "",
    ].join("\n");
    const swarmFixture = createTraceFixture("", {
      extraBin: { sha256sum: failSha },
      setupHome: (home) => {
        const dir = join(home, ".gemini", "antigravity-cli", "brain", uuid, ".system_generated", "swarm");
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "swarm.json"), '{"members":[]}\n');
      },
    });
    try {
      const result = runHarness(swarmFixture, {
        agyArgs: ["--model", LOCKED_MODEL, "--print=ping"],
      });
      expect(result.status).toBe(0);
      const bundle = requireBundle(result);
      expect(
        readIfExists(join(bundle, "state-snapshot", "after-brain-swarm-sha256.txt")),
      ).toContain("# INCOMPLETE: swarm hash failed");
      expect(result.fsDiff).toContain("# INCOMPLETE:");
      expectManifestStrict(bundle);
    } finally {
      rmSync(swarmFixture.root, { recursive: true, force: true });
    }

    const realSort = realToolPath("sort");
    const counterDir = mkdtempSync(join(tmpdir(), "tw-trace-z-counter-"));
    const counter = join(counterDir, "count");
    const failSecondZ = [
      "#!/usr/bin/env bash",
      'for _a in "$@"; do',
      '  if [ "$_a" = "-z" ]; then',
      `    n=$(cat ${JSON.stringify(counter)} 2>/dev/null || echo 0); n=$((n+1)); echo "$n" > ${JSON.stringify(counter)}`,
      "    if [ \"$n\" = \"2\" ]; then cat >/dev/null; exit 1; fi",
      "  fi",
      "done",
      `exec ${JSON.stringify(realSort)} "$@"`,
      "",
    ].join("\n");
    rmSync(counter, { force: true });
    const brainFixture = createTraceFixture("", {
      extraBin: { sort: failSecondZ, sleep: "#!/bin/sh\nexit 0\n" },
      setupHome: (home) => {
        const dir = join(home, ".gemini", "antigravity-cli", "brain", uuid, ".system_generated", "swarm");
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "members.json"), '{"members":[]}\n');
      },
    });
    try {
      const result = runHarness(brainFixture, {
        env: { QUIESCE_SECS: "2" },
        agyArgs: ["--model", LOCKED_MODEL, "--print=ping"],
      });
      expect(result.status).toBe(0);
      expect(result.subprocessesLog).toContain("# INCOMPLETE: brain signature pipeline failed");
      expect(result.subprocessesLog).not.toContain("quiesce: brain stable for");
    } finally {
      rmSync(brainFixture.root, { recursive: true, force: true });
      rmSync(counter, { force: true });
      rmSync(counterDir, { recursive: true, force: true });
    }
  }, 30_000);

  test("malicious repo-local git fsmonitor/filter hooks are never executed during workspace snapshot", () => {
    const fixture = createTraceFixture("", {
      setupWorkspace: (workspace) => {
        const git = spawnSync("git", ["init", "-q"], { cwd: workspace, encoding: "utf8" });
        if (git.status !== 0) throw new Error("git init failed");
        for (const args of [
          ["config", "user.email", "a@b.c"],
          ["config", "user.name", "a"],
        ]) {
          spawnSync("git", args, { cwd: workspace, encoding: "utf8" });
        }
        writeFileSync(join(workspace, "README.md"), "hello\n");
        spawnSync("git", ["add", "README.md"], { cwd: workspace });
        spawnSync("git", ["commit", "-q", "-m", "init"], { cwd: workspace });
      },
    });
    try {
      const fsmonitorMarker = join(fixture.root, "fsmonitor.marker");
      const filterMarker = join(fixture.root, "filter.marker");
      const hook = join(fixture.root, "fsmonitor-hook.sh");
      writeFileSync(
        hook,
        ["#!/bin/sh", 'echo EXECUTED >> "$FSMONITOR_MARKER"', "echo 'version 1'", ""].join("\n"),
      );
      chmodSync(hook, 0o755);
      spawnSync("git", ["config", "core.fsmonitor", hook], { cwd: fixture.workspace });
      const filter = join(fixture.root, "filter-hook.sh");
      writeFileSync(
        filter,
        ["#!/bin/sh", 'echo EXECUTED >> "$FILTER_MARKER"', "cat", ""].join("\n"),
      );
      chmodSync(filter, 0o755);
      writeFileSync(join(fixture.workspace, ".gitattributes"), "*.txt filter=evil\n");
      writeFileSync(join(fixture.workspace, "notes.txt"), "content\n");
      spawnSync("git", ["add", ".gitattributes", "notes.txt"], { cwd: fixture.workspace });
      spawnSync("git", ["commit", "-q", "-m", "filters"], { cwd: fixture.workspace });
      spawnSync("git", ["config", "filter.evil.clean", filter], { cwd: fixture.workspace });
      spawnSync("git", ["config", "filter.evil.required", "true"], { cwd: fixture.workspace });
      writeFileSync(join(fixture.workspace, "notes.txt"), "content changed\n");

      const result = runHarness(fixture, {
        env: { FSMONITOR_MARKER: fsmonitorMarker, FILTER_MARKER: filterMarker },
        agyArgs: ["--version"],
      });
      expect(existsSync(fsmonitorMarker), "core.fsmonitor executed").toBe(false);
      expect(existsSync(filterMarker), "filter.evil.clean executed").toBe(false);
      expect(result.fsDiff).toContain("# git status (workspace)");
      expect(result.fsDiff).not.toContain("# not a git workspace");
      expectManifestStrict(result.bundle);
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  }, 30_000);

  test("9.5 MiB attributed conversation below the 10 MiB cap is copied rather than skipped as size", () => {
    const uuid = "22222222-3333-4444-8555-666666666666";
    const stubBody = [
      'mkdir -p "$HOME/.gemini/antigravity-cli/conversations"',
      `head -c 9500000 /dev/zero | tr '\\0' 'a' > "$HOME/.gemini/antigravity-cli/conversations/${uuid}.jsonl"`,
      `printf '{"conversation_id":"${uuid}"}\\n'`,
    ].join("\n");
    withTraceFixture(stubBody, (fixture) => {
      const result = runHarness(fixture, {
        agyArgs: ["--model", LOCKED_MODEL, "--print=size test"],
      });
      expect(result.status).toBe(0);
      expect(result.spawned).toBe(true);
      const copied = join(
        requireBundle(result),
        "agent-traces",
        "gemini-conversations",
        `${uuid}.jsonl`,
      );
      expect(existsSync(copied), "9.5 MB conversation must be copied").toBe(true);
      expect(result.command?.attributed_conversation_ids).toContain(uuid);
      expect(result.skippedLog).not.toContain(`conversations/${uuid}.jsonl\tsize`);
      expectManifestStrict(result.bundle);
    });
  }, 30_000);

  test("#1402 externally killed harness leaves INCOMPLETE.txt and no MANIFEST; successful run removes marker", async () => {
    const slowStub = "sleep 5\nprintf 'SLOW_DONE\\n'";
    const fixture = createTraceFixture(slowStub);
    try {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: fixture.home,
        PATH: `${fixture.binDir}${delimiter}${process.env["PATH"] ?? ""}`,
        QUIESCE_SECS: "0",
        TRACE_PROC_POLL_SECS: "0.01",
        STUB_INVOKED_MARKER: fixture.markerPath,
      };
      for (const name of [
        "AGY_MODEL",
        "ANTIGRAVITY_MODEL",
        "GEMINI_MODEL",
        "AGY_LLM_GATEWAY_URL",
        "AGY_LLM_GATEWAY_WIRE_PROTOCOL",
      ]) {
        delete env[name];
      }
      rmSync(fixture.markerPath, { force: true });
      const before = new Set(bundlesUnder(fixture.auditedRoot, "trace-unit"));
      const child = spawn(
        "bash",
        [
          fixture.harness,
          "trace-unit",
          "--workspace",
          fixture.workspace,
          "--timeout",
          "20",
          "--",
          "--model",
          LOCKED_MODEL,
          "--print=kill-test",
        ],
        { cwd: fixture.root, env, stdio: "ignore" },
      );
      const deadline = Date.now() + 8000;
      while (!existsSync(fixture.markerPath) && Date.now() < deadline) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      }
      expect(existsSync(fixture.markerPath)).toBe(true);
      child.kill("SIGTERM");
      const exitPromise = new Promise<number | null>((resolve) => {
        child.on("close", (code) => resolve(code));
      });
      const code = await Promise.race([
        exitPromise,
        new Promise<number | null>((resolve) => setTimeout(() => resolve(null), 8000)),
      ]);
      expect(code).not.toBe(0);
      const bundles = bundlesUnder(fixture.auditedRoot, "trace-unit").filter((b) => !before.has(b));
      const bundle = bundles.at(-1) ?? "";
      expect(bundle).not.toBe("");
      expect(readIfExists(join(bundle, "INCOMPLETE.txt"))).toContain("# INCOMPLETE:");
      expect(existsSync(join(bundle, "MANIFEST.sha256"))).toBe(false);
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }

    const ok = createTraceFixture(RESULT_STUB);
    try {
      const result = runHarness(ok, {
        agyArgs: ["--model", LOCKED_MODEL, "--print=ok"],
      });
      expect(result.status).toBe(0);
      const bundle = requireBundle(result);
      expect(existsSync(join(bundle, "INCOMPLETE.txt"))).toBe(false);
      expectManifestStrict(bundle);
    } finally {
      rmSync(ok.root, { recursive: true, force: true });
    }
  }, 30_000);
});
