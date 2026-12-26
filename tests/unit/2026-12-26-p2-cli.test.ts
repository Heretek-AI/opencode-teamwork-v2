import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  collectDoctorInfo,
  defaultVersionProbe,
  main,
  parseTierModelSpec,
  type CliIO,
  type DoctorInfo,
} from "../../src/cli/index.ts";
import {
  MAX_REGISTRY_STRING_BYTES,
  createRun,
  loadRun,
  persistedJsonStringBytes,
} from "../../src/core/index.ts";

// Wave P2 CLI remediation (2026-12-26):
// - #850 validateModelRefField must measure persisted JSON string bytes
//   (matching core registryStringFailure), keeping exit 2 usage errors.
// - #851 checkPluginCandidate/pluginSyntaxError must open once with
//   O_NOFOLLOW|O_NONBLOCK, fstat the fd, enforce a size cap, and read from
//   that same fd (no statSync-then-readFileSync TOCTOU).
// - #852 probeViaSupervisor must not lose #452 exit settlement when probe
//   output expands under JSON serialization (16 MiB NUL -> ~96 MiB JSON).

const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function makeTemp(label: string): string {
  const root = mkdtempSync(join(tmpdir(), `tw-p2-cli-20261226-${label}-`));
  tempRoots.push(root);
  return root;
}

function captureIO(extra: CliIO = {}): { io: CliIO; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { stdout: (line) => out.push(line), stderr: (line) => err.push(line), ...extra }, out, err };
}

interface RealRunFixture {
  root: string;
  xdg: string;
  cfg: string;
  project: string;
  home: string;
  env: Record<string, string | undefined>;
  handle: ReturnType<typeof createRun>;
}

function makeRealRun(label: string): RealRunFixture {
  const root = makeTemp(label);
  const project = join(root, "proj");
  const xdg = join(root, "xdg");
  const cfg = join(root, "cfg");
  const home = join(root, "home");
  mkdirSync(project, { recursive: true });
  mkdirSync(xdg, { recursive: true });
  mkdirSync(cfg, { recursive: true });
  mkdirSync(home, { recursive: true });
  const env: Record<string, string | undefined> = {
    ...process.env,
    HOME: home,
    XDG_DATA_HOME: xdg,
    XDG_CONFIG_HOME: cfg,
  };
  const handle = createRun(project, { goal: `goal ${label}`, xdgDataHome: xdg });
  return { root, xdg, cfg, project, home, env, handle };
}

function doctorInfoForCandidate(root: string, pluginPath: string): DoctorInfo {
  return collectDoctorInfo({
    env: {
      PATH: "",
      HOME: root,
      XDG_DATA_HOME: join(root, "xdg"),
      XDG_CONFIG_HOME: join(root, "cfg"),
    },
    configPath: join(root, "opencode.json"),
    projectDir: root,
    pluginPath,
    probeVersion: () => "opencode v2.6.7",
  });
}

function writeProbeScript(dir: string, name: string, body: string): string {
  const path = join(dir, name);
  writeFileSync(path, body);
  chmodSync(path, 0o755);
  return path;
}

describe("#850 CLI model ref validation measures persisted JSON string bytes", () => {
  test("parseTierModelSpec rejects JSON-escaped >1024B fields that fit the raw UTF-8 byte measure", () => {
    const cases: Array<{ label: string; field: string; value: string; spec: string }> = [
      {
        label: "id backslashes",
        field: "id",
        value: "\\".repeat(600),
        spec: `prov/${"\\".repeat(600)}`,
      },
      {
        label: "id quotes",
        field: "id",
        value: '"'.repeat(600),
        spec: `prov/${'"'.repeat(600)}`,
      },
      {
        label: "id lone surrogates",
        field: "id",
        value: "\ud800".repeat(200),
        spec: `prov/${"\ud800".repeat(200)}`,
      },
      {
        label: "providerID backslashes",
        field: "providerID",
        value: "\\".repeat(600),
        spec: `${"\\".repeat(600)}/model`,
      },
      {
        label: "variant quotes",
        field: "variant",
        value: '"'.repeat(600),
        spec: `prov/model#${'"'.repeat(600)}`,
      },
    ];
    for (const entry of cases) {
      expect(Buffer.byteLength(entry.value, "utf8"), entry.label).toBeLessThanOrEqual(
        MAX_REGISTRY_STRING_BYTES,
      );
      const persisted = persistedJsonStringBytes(entry.value);
      expect(persisted, entry.label).toBe(1200);
      expect(persisted, entry.label).toBeGreaterThan(MAX_REGISTRY_STRING_BYTES);
      const parsed = parseTierModelSpec(entry.spec);
      expect(parsed.ok, entry.label).toBe(false);
      if (!parsed.ok) {
        expect(parsed.error, entry.label).toBe(
          `model ref.${entry.field} must be at most ${MAX_REGISTRY_STRING_BYTES} bytes (persisted JSON string bytes, got ${persisted})`,
        );
      }
    }
  });

  test("positive control: persisted-byte boundary and ordinary model refs remain accepted", () => {
    const atCap = "\\".repeat(512);
    expect(persistedJsonStringBytes(atCap)).toBe(MAX_REGISTRY_STRING_BYTES);
    expect(parseTierModelSpec(`prov/${atCap}`)).toEqual({
      ok: true,
      ref: { id: atCap, providerID: "prov" },
    });
    expect(parseTierModelSpec("magpie/group/muse-ember#high")).toEqual({
      ok: true,
      ref: { id: "group/muse-ember", providerID: "magpie", variant: "high" },
    });
    expect(parseTierModelSpec(`prov/${"\\".repeat(513)}`).ok).toBe(false);
  });

  test("tiers and add --model reject JSON-expanded refs with exit 2 + Usage and no store mutation", async () => {
    const fx = makeRealRun("850-usage");
    const runJsonPath = join(fx.handle.runDir, "run.json");
    const membersPath = join(fx.handle.runDir, "members.json");
    const runBefore = readFileSync(runJsonPath, "utf8");
    const membersBefore = readFileSync(membersPath, "utf8");
    const spec = `prov/${"\\".repeat(600)}`;

    const tiers = captureIO({ env: fx.env, projectDir: fx.project });
    const tiersCode = await main(
      ["tiers", fx.handle.runId, "fast", spec, "--project", fx.project],
      tiers.io,
    );
    expect(tiersCode, `tiers stderr=${JSON.stringify(tiers.err)}`).toBe(2);
    expect(tiers.out).toEqual([]);
    expect(tiers.err[0]).toStartWith("ERROR:");
    expect(tiers.err.some((line) => line.startsWith("Usage:"))).toBe(true);
    expect(tiers.err.join("\n")).toContain(
      `model ref.id must be at most ${MAX_REGISTRY_STRING_BYTES} bytes (persisted JSON string bytes, got 1200)`,
    );

    const add = captureIO({ env: fx.env, projectDir: fx.project });
    const addCode = await main(
      ["add", fx.handle.runId, "w-esc", "--model", spec, "--project", fx.project],
      add.io,
    );
    expect(addCode, `add stderr=${JSON.stringify(add.err)}`).toBe(2);
    expect(add.out).toEqual([]);
    expect(add.err[0]).toStartWith("ERROR:");
    expect(add.err.some((line) => line.startsWith("Usage:"))).toBe(true);
    expect(add.err.join("\n")).toContain(
      `model ref.id must be at most ${MAX_REGISTRY_STRING_BYTES} bytes (persisted JSON string bytes, got 1200)`,
    );

    expect(readFileSync(runJsonPath, "utf8")).toBe(runBefore);
    expect(readFileSync(membersPath, "utf8")).toBe(membersBefore);
  });

  test("positive control: valid model refs still set tiers and register unbound members", async () => {
    const fx = makeRealRun("850-ok");
    const tiers = captureIO({ env: fx.env, projectDir: fx.project });
    expect(
      await main(
        ["tiers", fx.handle.runId, "t1", "prov/model", "--project", fx.project],
        tiers.io,
      ),
    ).toBe(0);
    expect(tiers.out).toEqual(["t1=prov/model"]);
    expect(loadRun(fx.handle.runDir, { xdgDataHome: fx.xdg }).workflowTiers?.["t1"]).toEqual({
      id: "model",
      providerID: "prov",
    });

    const add = captureIO({ env: fx.env, projectDir: fx.project });
    expect(
      await main(
        ["add", fx.handle.runId, "m1", "--model", "prov/model#high", "--project", fx.project],
        add.io,
      ),
    ).toBe(4);
    expect(add.out[0]).toContain("added-unbound m1");
  });
});

describe("#851 plugin candidate checks are open-once, fd-pinned and bounded", () => {
  test("oversized plugin candidate is rejected by the size cap without reading/transpiling", () => {
    const root = makeTemp("851-size");
    const candidate = join(root, "teamwork.js");
    writeFileSync(candidate, 'export default { id: "oversized", setup() {} };\n');
    const oversized = 16 * 1024 * 1024 + 1;
    truncateSync(candidate, oversized);
    const info = doctorInfoForCandidate(root, candidate);
    expect(info.pluginFound).toBe(false);
    expect(info.pluginInvalidCandidates).toHaveLength(1);
    const reason = info.pluginInvalidCandidates?.[0]?.reason ?? "";
    expect(reason).toContain("file too large");
    expect(reason).toContain(String(16 * 1024 * 1024));
  });

  test("symlinked plugin candidate is refused by O_NOFOLLOW instead of followed", () => {
    const root = makeTemp("851-link");
    const target = join(root, "target.js");
    writeFileSync(target, 'export default { id: "target", setup() {} };\n');
    const candidate = join(root, "teamwork.js");
    symlinkSync(target, candidate);
    const info = doctorInfoForCandidate(root, candidate);
    expect(info.pluginFound).toBe(false);
    expect(info.pluginInvalidCandidates).toHaveLength(1);
    expect(info.pluginInvalidCandidates?.[0]?.reason).toContain("symbolic link");
  });

  test("FIFO plugin candidate is rejected promptly as not a regular file (O_NONBLOCK + fstat)", () => {
    const root = makeTemp("851-fifo");
    const candidate = join(root, "teamwork.js");
    const mk = spawnSync("mkfifo", [candidate], { encoding: "utf8" });
    expect(mk.status, `mkfifo failed: ${mk.stderr}`).toBe(0);
    const started = Date.now();
    const info = doctorInfoForCandidate(root, candidate);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(info.pluginInvalidCandidates).toHaveLength(1);
    expect(info.pluginInvalidCandidates?.[0]?.reason).toBe("is not a regular file");
  });

  test("positive control: normal candidates still validate and fail cleanly", () => {
    const root = makeTemp("851-normal");
    const valid = join(root, "valid.js");
    writeFileSync(valid, 'export default { id: "valid", setup() {} };\n');
    const validInfo = doctorInfoForCandidate(root, valid);
    expect(validInfo.pluginFound).toBe(true);
    expect(validInfo.pluginPath).toBe(valid);
    expect(validInfo.pluginInvalidCandidates).toEqual([]);

    const broken = join(root, "broken.js");
    writeFileSync(broken, "export const = broken !!!\n");
    const brokenInfo = doctorInfoForCandidate(root, broken);
    expect(brokenInfo.pluginFound).toBe(false);
    expect(brokenInfo.pluginInvalidCandidates?.[0]?.reason).toContain("does not parse");

    const empty = join(root, "empty.js");
    writeFileSync(empty, "");
    const emptyInfo = doctorInfoForCandidate(root, empty);
    expect(emptyInfo.pluginInvalidCandidates?.[0]?.reason).toBe("empty file");

    const dirCandidate = join(root, "dir.js");
    mkdirSync(dirCandidate);
    const dirInfo = doctorInfoForCandidate(root, dirCandidate);
    expect(dirInfo.pluginInvalidCandidates?.[0]?.reason).toBe("is a directory, not a file");
  });
});

describe("#852 probe supervisor keeps #452 exit settlement on JSON-expanded output", () => {
  test("16 MiB NUL output with a grandchild holding stdout settles as unparsed, not timeout", () => {
    const dir = makeTemp("852-nul-hold");
    const candidate = writeProbeScript(
      dir,
      "nul-hold.sh",
      "#!/bin/sh\nhead -c 16777216 /dev/zero\nsleep 6 &\nexit 0\n",
    );
    const started = Date.now();
    const result = defaultVersionProbe(candidate, [], 2200);
    const elapsed = Date.now() - started;
    const summary =
      result.status === "unparsed"
        ? { status: result.status, outputLen: result.output.length }
        : result;
    expect(
      result.status,
      `expected unparsed after child exit, got ${JSON.stringify(summary)} elapsed=${elapsed}ms`,
    ).toBe("unparsed");
    if (result.status === "unparsed") {
      expect(result.output.length).toBe(16777216);
    }
    expect(
      elapsed,
      `supervisor must settle on child exit instead of burning the timeout (elapsed=${elapsed}ms)`,
    ).toBeLessThan(2200);
  });

  test("positive control: normal version output with grandchild holding stdout still parses ok", () => {
    const dir = makeTemp("852-small-hold");
    const candidate = writeProbeScript(
      dir,
      "ok-hold.sh",
      "#!/bin/sh\nprintf 'opencode v1.2.3\\n'\nsleep 6 &\nexit 0\n",
    );
    const started = Date.now();
    expect(defaultVersionProbe(candidate, [], 1500)).toEqual({
      status: "ok",
      version: "opencode v1.2.3",
    });
    expect(Date.now() - started).toBeLessThan(1500);
  });

  test("positive control: exact 16 MiB NUL output without grandchild remains unparsed (not ENOBUFS)", () => {
    const dir = makeTemp("852-nul-only");
    const candidate = writeProbeScript(
      dir,
      "nul-only.sh",
      "#!/bin/sh\nhead -c 16777216 /dev/zero\nexit 0\n",
    );
    const result = defaultVersionProbe(candidate, [], 4000);
    expect(result.status).toBe("unparsed");
    if (result.status === "unparsed") {
      expect(result.output.length).toBe(16777216);
    }
  });

  test("positive control: output beyond the 16 MiB probe cap still reports ENOBUFS failure", () => {
    const dir = makeTemp("852-overflow");
    const candidate = writeProbeScript(
      dir,
      "overflow.sh",
      "#!/bin/sh\nhead -c 17000000 /dev/zero\nexit 0\n",
    );
    const result = defaultVersionProbe(candidate, [], 4000);
    expect(result.status).toBe("failed");
    if (result.status === "failed") {
      expect(result.exitCode).toBeNull();
      expect(result.stderrFirstLine).toContain("ENOBUFS");
    }
  });
});
