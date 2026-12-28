import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  defaultVersionProbe,
  doctorLines,
  incompleteMembers,
  main,
  normalizeBoardMessages,
  normalizeProbeResult,
  type CliIO,
  type DoctorInfo,
  type VersionProbeResult,
} from "../../src/cli/index.ts";
import { addMember, appendBoardMessage, createRun } from "../../src/core/index.ts";
import {
  captureIO,
  createTempTracker,
  writeProbeScript,
} from "./_helpers/cli.ts";

const tracker = createTempTracker("p3cli-2026-12-28");
afterEach(() => tracker.cleanup());

function makeTemp(label: string): string {
  return tracker.makeTemp(label);
}

// ---- #1310: status incomplete= resurrects a cleared trailing-hyphen brief ----

describe("#1310 incomplete= must not resurrect a cleared alice- brief when alice posts", () => {
  test("exported incompleteMembers: cleared brief stays cleared after prefix member alice posts", () => {
    const cleared = normalizeBoardMessages([
      { seq: 1, from: "coordinator", text: "@alice- please work", mentions: ["alice"] },
      { seq: 2, from: "alice-", text: "[done] brief=#1 @coordinator finished", mentions: ["coordinator"] },
    ]);
    expect(incompleteMembers(cleared)).toEqual([]);

    const resurrected = normalizeBoardMessages([
      { seq: 1, from: "coordinator", text: "@alice- please work", mentions: ["alice"] },
      { seq: 2, from: "alice-", text: "[done] brief=#1 @coordinator finished", mentions: ["coordinator"] },
      { seq: 3, from: "alice", text: "alice regular post", mentions: [] },
    ]);
    // Pre-fix: incomplete=alice (brief re-keyed to the prefix member).
    expect(incompleteMembers(resurrected)).toEqual([]);
  });

  test("a bound [done] from the prefix member alice does not satisfy the alice- brief", () => {
    // alice- has board presence (her own post) when alice claims the brief;
    // her completion must not clear alice-'s brief. (When alice- has never
    // posted, PR #1283 #23 instead keys `@alice-` to the exact member alice;
    // that pre-existing rule is covered by pr1283-review.test.ts.)
    const wrongMember = normalizeBoardMessages([
      { seq: 1, from: "coordinator", text: "@alice- please work", mentions: ["alice"] },
      { seq: 2, from: "alice-", text: "working on it", mentions: [] },
      { seq: 3, from: "alice", text: "[done] brief=#1 wrong member finished", mentions: ["coordinator"] },
    ]);
    expect(incompleteMembers(wrongMember)).toEqual(["alice-"]);
  });

  test("preserved #1185: only alice- exists, brief keys to alice- and clears on bound completion", () => {
    const before = normalizeBoardMessages([
      { seq: 1, from: "coordinator", text: "@alice- do the task", mentions: ["alice"] },
    ]);
    expect(incompleteMembers(before)).toEqual(["alice-"]);

    const after = normalizeBoardMessages([
      { seq: 1, from: "coordinator", text: "@alice- do the task", mentions: ["alice"] },
      { seq: 2, from: "alice-", text: "[done] brief=#1 finished", mentions: ["coordinator"] },
    ]);
    expect(incompleteMembers(after)).toEqual([]);
  });

  test("preserved normal mention: @alice brief clears only on alice's own completion", () => {
    const pending = normalizeBoardMessages([
      { seq: 1, from: "coordinator", text: "@alice please work", mentions: ["alice"] },
      { seq: 2, from: "alice-", text: "[done] brief=#1 wrong member finished", mentions: ["coordinator"] },
    ]);
    expect(incompleteMembers(pending)).toEqual(["alice"]);

    const done = normalizeBoardMessages([
      { seq: 1, from: "coordinator", text: "@alice please work", mentions: ["alice"] },
      { seq: 2, from: "alice", text: "[done] brief=#1 finished", mentions: ["coordinator"] },
    ]);
    expect(incompleteMembers(done)).toEqual([]);
  });

  test("CR: backtick-quoted @alice- is not a brief for alice- (core strips quoted spans)", () => {
    // Stored mention is alice (core). alice- has posted; a quoted token
    // must not re-key the brief to alice-.
    const quoted = normalizeBoardMessages([
      { seq: 1, from: "coordinator", text: "see `@alice-` please work", mentions: ["alice"] },
      { seq: 2, from: "alice-", text: "alice- regular post", mentions: [] },
      { seq: 3, from: "alice", text: "[done] brief=#1 finished", mentions: ["coordinator"] },
    ]);
    expect(incompleteMembers(quoted)).toEqual([]);
    const wrongDone = normalizeBoardMessages([
      { seq: 1, from: "coordinator", text: "see `@alice-` please work", mentions: ["alice"] },
      { seq: 2, from: "alice-", text: "alice- regular post", mentions: [] },
      { seq: 3, from: "alice-", text: "[done] brief=#1 finished", mentions: ["coordinator"] },
    ]);
    expect(incompleteMembers(wrongDone)).toEqual(["alice"]);
  });

  test("CR: `@alice @alice-` briefs both members; only-alice- completion leaves alice incomplete", () => {
    const onlyHyphenDone = normalizeBoardMessages([
      { seq: 1, from: "coordinator", text: "@alice @alice- please work", mentions: ["alice"] },
      { seq: 2, from: "alice-", text: "[done] brief=#1 finished", mentions: ["coordinator"] },
    ]);
    expect(incompleteMembers(onlyHyphenDone)).toEqual(["alice"]);
    const bothDone = normalizeBoardMessages([
      { seq: 1, from: "coordinator", text: "@alice @alice- please work", mentions: ["alice"] },
      { seq: 2, from: "alice-", text: "[done] brief=#1 finished theirs", mentions: ["coordinator"] },
      { seq: 3, from: "alice", text: "[done] brief=#1 finished mine", mentions: ["coordinator"] },
    ]);
    expect(incompleteMembers(bothDone)).toEqual([]);
  });

  test("status: incomplete=none after alice- bound completion even once alice has posted", async () => {
    const root = makeTemp("1310-status");
    const proj = join(root, "proj");
    const xdg = join(root, "xdg");
    for (const dir of [proj, xdg]) mkdirSync(dir, { recursive: true });
    const opts = { xdgDataHome: xdg };
    const run = createRun(proj, { goal: "issue 1310 repro", xdgDataHome: xdg });
    addMember(run.runDir, { name: "alice-", role: "worker" }, opts);
    addMember(run.runDir, { name: "alice", role: "worker" }, opts);
    appendBoardMessage(run.runDir, { from: "coordinator", text: "@alice- please work" }, opts);
    appendBoardMessage(
      run.runDir,
      { from: "alice-", text: "[done] brief=#1 @coordinator finished" },
      opts,
    );
    appendBoardMessage(run.runDir, { from: "alice", text: "alice regular post" }, opts);
    const env = { HOME: root, XDG_DATA_HOME: xdg, XDG_CONFIG_HOME: join(root, "cfg") };

    const cap = captureIO({ env, projectDir: proj });
    expect(await main(["status", "--project", proj], cap.io)).toBe(0);
    const runLine = cap.out.find((line) => line.startsWith(run.runId)) ?? "";
    expect(runLine).toContain("incomplete=none");
  });
});

// ---- #1312: probeViaSupervisor temp leak is surfaced, not silently voided ----

describe("#1312 probe temp-dir cleanup failure surfaces the leaked path", () => {
  test("defaultVersionProbe reports cleanupLeakedPath when the supervisor temp dir cannot be removed", () => {
    const root = makeTemp("1312-probe");
    const isolatedTmp = join(root, "tmp");
    mkdirSync(isolatedTmp, { recursive: true });
    // Fake version target: chmods every tw-probe-* dir under TMPDIR to 0500
    // (issue #1312 repro), so the supervisor's finally rmSync fails EACCES.
    const fakever = writeProbeScript(
      root,
      "fakever",
      '#!/bin/sh\nfor d in "${TMPDIR:-/tmp}"/tw-probe-*; do [ -d "$d" ] && chmod 0500 "$d" 2>/dev/null; done\necho "fakever 1.2.3"\n',
    );
    const cliPath = join(import.meta.dir, "../../src/cli/index.ts");
    const scriptPath = join(root, "probeleak.ts");
    writeFileSync(
      scriptPath,
      `const cli = await import(${JSON.stringify(cliPath)});\n` +
        `const r = cli.defaultVersionProbe(${JSON.stringify(fakever)}, ["--version"], 8000);\n` +
        `console.log(JSON.stringify(r));\n`,
    );
    let result: VersionProbeResult | undefined;
    try {
      const run = spawnSync(process.execPath, [scriptPath], {
        env: { ...process.env, TMPDIR: isolatedTmp },
        encoding: "utf8",
        timeout: 60_000,
      });
      expect(run.status).toBe(0);
      const line = String(run.stdout).trim().split("\n").pop() ?? "";
      result = JSON.parse(line) as VersionProbeResult;
      // Probe semantics unchanged: still ok with the parsed version...
      expect(result?.status).toBe("ok");
      if (result?.status === "ok") expect(result.version).toBe("fakever 1.2.3");
      // ...but the leaked dir is named on the result instead of voided.
      const leaked = result?.cleanupLeakedPath;
      expect(leaked).toBeDefined();
      expect(leaked).toContain("tw-probe-");
      expect(existsSync(leaked ?? "")).toBe(true);
    } finally {
      // Cleanup chmod-back for the leak induced by this repro.
      for (const entry of readdirSync(isolatedTmp)) {
        if (!entry.startsWith("tw-probe-")) continue;
        const leakedDir = join(isolatedTmp, entry);
        chmodSync(leakedDir, 0o700);
        rmSync(leakedDir, { recursive: true, force: true });
      }
    }
    expect(result).not.toBeUndefined();
  });

  test("clean probe still reports plain ok with no leaked path", () => {
    const root = makeTemp("1312-clean");
    const okBin = writeProbeScript(root, "okver", "#!/bin/sh\necho 'okver 1.2.3'\n");
    const result = defaultVersionProbe(okBin, ["--version"]);
    expect(result).toEqual({ status: "ok", version: "okver 1.2.3" });
    expect(result.cleanupLeakedPath).toBeUndefined();
  });

  test("normalizeProbeResult preserves cleanupLeakedPath (additive, backward compatible)", () => {
    const leaked = "/tmp/tw-probe-abc123";
    expect(
      normalizeProbeResult({
        status: "ok",
        version: "opencode v2.6.7",
        cleanupLeakedPath: leaked,
      }),
    ).toEqual({ status: "ok", version: "opencode v2.6.7", cleanupLeakedPath: leaked });
    // No leaked path in, no field out.
    expect(normalizeProbeResult({ status: "ok", version: "opencode v2.6.7" })).toEqual({
      status: "ok",
      version: "opencode v2.6.7",
    });
  });

  test("doctorLines warns naming the leaked path while staying ok; clean probes warn not", () => {
    const leaked = "/tmp/tw-probe-xyz789";
    const base: DoctorInfo = {
      opencode: "opencode v2.6.7",
      bun: "1.4.4",
      node: "v22.0.0",
      configPath: join(makeTemp("1312-cfg"), "opencode.json"),
      configFound: true,
      configError: null,
      experimental: { todo: true, subagentDepth: 2 },
    };
    const dirty = doctorLines({
      ...base,
      opencodeProbe: { status: "ok", version: "opencode v2.6.7", cleanupLeakedPath: leaked },
    });
    expect(dirty.some((l) => l.startsWith("WARN:") && l.includes(leaked))).toBe(true);
    expect(dirty[0]).toContain("opencode v2.6.7");

    const clean = doctorLines({
      ...base,
      opencodeProbe: { status: "ok", version: "opencode v2.6.7" },
    });
    expect(clean.some((l) => l.includes("tw-probe-"))).toBe(false);
  });

  test("doctor main exits 0 and prints the leaked-path WARN through writeDoctorLine plumbing", async () => {
    const leaked = "/tmp/tw-probe-main123";
    const root = makeTemp("1312-doctor");
    const probeVersion: CliIO["probeVersion"] = (command) => {
      if (command === "opencode") {
        return { status: "ok", version: "opencode v2.6.7", cleanupLeakedPath: leaked };
      }
      if (command === "git") return { status: "ok", version: "git version 2.56.1" };
      return { status: "ok", version: "v22.0.0" };
    };
    const cap = captureIO({
      probeVersion,
      configPath: join(root, "opencode.json"),
      projectDir: root,
    });
    // doctor always exits 0 (#145/#443) even when a probe leaked its temp dir.
    expect(await main(["doctor"], cap.io)).toBe(0);
    expect(cap.out.some((l) => l.startsWith("WARN:") && l.includes(leaked))).toBe(true);
  });
});
