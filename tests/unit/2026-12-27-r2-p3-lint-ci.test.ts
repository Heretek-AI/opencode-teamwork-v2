import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, win32 } from "node:path";
import { hasExplicitAnyOrTsIgnore } from "../../scripts/lint.mjs";

// Remediation cycle 2026-12-27-r2 cluster P3 lint-ci:
// #1008 preinstall semver parser (prerelease/build valid, malformed rejected)
// #1009 LOCAL-PATHS absent/non-array files + always-packed README/LICENSE
// #1064 explicit-any gate conditional/object/mapped/template type positions
// #1065 LOCAL-PATHS files globs/negations + unreadable shipped file fail-closed
// #1066 pin engines.bun + preinstall bun-floor guard (ci packaging guard + tests)
// #1067 src/-only gates on Windows path separators
// #1068 host-drift smoke: bounded retry + deterministic debug agents load surface
// #1069 hygiene.yml timeout comment matches pinned fleet workflow coverage

const REPO_ROOT = join(import.meta.dir, "..", "..");
const LOCAL_PATH = "/ho" + "me/alice/secret";
const PREINSTALL_ERROR =
  "opencode-teamwork-v2 requires bun >=1.4.4 on PATH: its opencode-teamwork bin runs under a bun shebang and dies exit 127 on node-only machines. Install bun from https://bun.sh and retry.";

function writeFixture(root: string, rel: string, content: string): string {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
}

interface RunResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

function runLintFixture(
  packageJson: Record<string, unknown>,
  setup: (root: string) => void,
): RunResult {
  const root = mkdtempSync(join(tmpdir(), "tw-r2-p3-lint-ci-"));
  try {
    mkdirSync(join(root, "scripts"), { recursive: true });
    copyFileSync(join(REPO_ROOT, "scripts", "lint.mjs"), join(root, "scripts", "lint.mjs"));
    writeFileSync(join(root, "package.json"), JSON.stringify(packageJson));
    setup(root);
    const result = spawnSync(process.execPath, [join(root, "scripts", "lint.mjs")], {
      cwd: root,
      encoding: "utf8",
      timeout: 15_000,
    });
    return {
      status: result.status,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function readPreinstallScript(): string {
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as {
    scripts?: Record<string, unknown>;
  };
  const script = pkg.scripts?.["preinstall"];
  if (typeof script !== "string" || script === "") {
    throw new Error("package.json scripts.preinstall must be a non-empty string");
  }
  return script;
}

function runPreinstallWithVersion(version: string): RunResult {
  const script = readPreinstallScript();
  const dir = mkdtempSync(join(tmpdir(), "tw-r2-preinstall-"));
  try {
    const binDir = join(dir, "bin");
    mkdirSync(binDir);
    const fakeBun = join(binDir, "bun");
    // The preinstall guard runs the semver check under Bun itself
    // (`bun -e ...`, #1198); answer only `--version` with the fixture
    // version and delegate every other invocation to the real Bun binary.
    const realBun = process.execPath;
    writeFileSync(
      fakeBun,
      `#!/bin/sh
if [ "$1" = "--version" ]; then
  printf '%s\\n' ${JSON.stringify(version)}
  exit 0
fi
exec "$TEAMWORK_REAL_BUN" "$@"
`,
    );
    chmodSync(fakeBun, 0o755);
    const result = spawnSync("sh", ["-c", script], {
      env: {
        ...process.env,
        PATH: `${binDir}${process.platform === "win32" ? ";" : ":"}${process.env.PATH ?? ""}`,
        TEAMWORK_REAL_BUN: realBun,
      },
      encoding: "utf8",
    });
    return {
      status: result.status,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("#1008 preinstall accepts semver >=1.4.4 with prerelease/build and rejects malformed", () => {
  test("accepts floor and above versions including prerelease and build suffixes", () => {
    for (const version of [
      "1.4.4",
      "1.4.5",
      "2.0.0",
      "1.4.5-canary.1",
      "1.4.4+build.1",
      "2.0.0-rc.1",
      "1.4.4+meta",
      "1.5.0-alpha.1",
    ]) {
      const run = runPreinstallWithVersion(version);
      expect(run.status, `version ${version} stderr=${run.stderr}`).toBe(0);
      expect(run.stderr, `version ${version}`).toBe("");
    }
  });

  test("rejects below-floor and malformed versions with original message and exit 1", () => {
    for (const version of [
      "1.4.3",
      "1.4.4-canary.1",
      "1.4.4-rc.1",
      "1.5",
      "v1.4.4",
      "1.4.4.0",
      "1.4.4.",
      "01.4.4",
      "1.4.04",
      "1.4.4e0",
    ]) {
      const run = runPreinstallWithVersion(version);
      expect(run.status, `version ${version} stderr=${run.stderr}`).toBe(1);
      expect(run.stderr, `version ${version}`).toContain(PREINSTALL_ERROR);
    }
  });
});

describe("#1009 LOCAL-PATHS scans always-packed files and fails closed on absent/non-array files", () => {
  test("absent files scans the whole packed tree (README and other files)", () => {
    const run = runLintFixture({ name: "fixture", version: "1.0.0" }, (root) => {
      writeFixture(root, "README.md", `leak ${LOCAL_PATH}\n`);
      writeFixture(root, "notes.txt", `leak ${LOCAL_PATH}\n`);
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("README.md");
    expect(run.stderr).toContain("notes.txt");
  });

  test("always-packed README and LICENSE are scanned even with files: []", () => {
    const run = runLintFixture({ name: "fixture", version: "1.0.0", files: [] }, (root) => {
      writeFixture(root, "README.md", `leak ${LOCAL_PATH}\n`);
      writeFixture(root, "LICENSE", `leak ${LOCAL_PATH}\n`);
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("README.md");
    expect(run.stderr).toContain("LICENSE");
  });

  test("non-array files fails closed and scans packed files", () => {
    for (const files of ["docs", {}, 42, null]) {
      const run = runLintFixture(
        { name: "fixture", version: "1.0.0", files },
        (root) => {
          writeFixture(root, "README.md", `leak ${LOCAL_PATH}\n`);
          writeFixture(root, "notes.md", `leak ${LOCAL_PATH}\n`);
        },
      );
      expect(run.status, `files=${JSON.stringify(files)}`).toBe(1);
      expect(run.stderr, `files=${JSON.stringify(files)}`).toContain("README.md");
    }
  });

  test("clean always-packed files still pass", () => {
    const run = runLintFixture({ name: "fixture", version: "1.0.0", files: [] }, (root) => {
      writeFixture(root, "README.md", "# clean\n");
      writeFixture(root, "LICENSE", "MIT\n");
    });
    expect(run.status, `stderr=${run.stderr}`).toBe(0);
  });
});

describe("#1064 explicit-any gate covers all type-position bypass shapes", () => {
  const forbidden = [
    "export function f<T, U>(x: T extends U ? any : never) { return x; }",
    "function f<T, U>(x: T): U extends string ? any : never { return x as never; }",
    "type Box<T, U> = { y: T extends U ? any : never };",
    "interface I<T, U> { y: T extends U ? any : never }",
    'type M<T> = { [K in keyof T]: K extends "a" ? any : never };',
    "type T = `${any}`;",
    "export function f(x: any) { return x; }",
    "type C<T> = T extends Record<string, unknown> ? any : never;",
    "type C<T> = T extends string ? T extends number ? 1 : 2 : any;",
    "type Pair = [string, any?];",
  ];

  test("flags explicit any in conditional/object/interface/mapped/template positions", () => {
    for (const snippet of forbidden) {
      expect(hasExplicitAnyOrTsIgnore(snippet), snippet).toBe(true);
    }
  });

  test("flags colon branches and union members of conditional/template types", () => {
    for (const snippet of [
      "type Box<T, U> = { y: T extends U ? never : any };",
      'type M<T> = { [K in keyof T]: K extends "a" ? never : any };',
      "type D = U extends V ? string | any : never;",
      "type U = `${string | any}`;",
      "function f(): `${any}` { return \"x\" as `${any}`; }",
      "interface J<T, U> { y: T extends U ? (any) : never }",
    ]) {
      expect(hasExplicitAnyOrTsIgnore(snippet), snippet).toBe(true);
    }
  });

  test("does not flag safe value constructs that use any as an identifier or property", () => {
    for (const snippet of [
      "const any = 1;",
      "const s = `${any}`;",
      "const s = `${obj.any}`;",
      "const o = { any: 1 };",
      "obj.any();",
      "const x = flag ? any : 0;",
      "function g(flag: boolean, any: number) { return flag ? any : 0; }",
      "type Cfg = { any: string };",
      'declare const any: "x"; type T = `${typeof any}`;',
      "function g2(a: T, any?: U) { return a as unknown as U; }",
      "type T = A extends B ? string : never;",
      "type T = `${string}`;",
    ]) {
      expect(hasExplicitAnyOrTsIgnore(snippet), snippet).toBe(false);
    }
  });

  test("lint CLI exits 1 for every bypass shape in src/x.ts", () => {
    for (const snippet of forbidden) {
      const run = runLintFixture(
        { name: "x", version: "1.0.0", files: [] },
        (root) => writeFixture(root, "src/x.ts", `${snippet}\n`),
      );
      expect(run.status, `snippet=${snippet} stderr=${run.stderr}`).toBe(1);
      expect(run.stderr, snippet).toContain("src/x.ts");
      expect(run.stderr, snippet).toContain("explicit any");
    }
  });
});

describe("#1065 LOCAL-PATHS resolves npm files globs/negations and fails closed on unreadable files", () => {
  test("glob entry docs/*.md scans matched shipped files only", () => {
    const run = runLintFixture(
      { name: "x", version: "1.0.0", files: ["docs/*.md"] },
      (root) => {
        writeFixture(root, "docs/guide.md", `leak ${LOCAL_PATH}\n`);
        writeFixture(root, "docs/other.txt", `leak ${LOCAL_PATH}\n`);
      },
    );
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("docs/guide.md");
    expect(run.stderr).not.toContain("docs/other.txt");
  });

  test("recursive glob docs/**/*.md scans nested matches", () => {
    const run = runLintFixture(
      { name: "x", version: "1.0.0", files: ["docs/**/*.md"] },
      (root) => {
        writeFixture(root, "docs/top.md", "clean\n");
        writeFixture(root, "docs/sub/nested.md", `leak ${LOCAL_PATH}\n`);
      },
    );
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("docs/sub/nested.md");
  });

  test("negated entry !docs/local.md is excluded like npm pack (both orders)", () => {
    for (const files of [
      ["docs", "!docs/local.md"],
      ["!docs/local.md", "docs"],
    ]) {
      const run = runLintFixture(
        { name: "x", version: "1.0.0", files },
        (root) => {
          writeFixture(root, "docs/local.md", `leak ${LOCAL_PATH}\n`);
          writeFixture(root, "docs/public.md", "clean\n");
        },
      );
      expect(run.status, `files=${JSON.stringify(files)} stderr=${run.stderr}`).toBe(0);
      expect(run.stderr).toBe("");
    }
  });

  test("unreadable shipped file fails closed instead of being silently skipped", () => {
    // #1225: chmod-000 is still readable by root/CAP_DAC_OVERRIDE. A dangling
    // symlink matched by a files glob is kept in scope as a shipped entry
    // (walkDir treats broken symlinks as files) and readFileSync fails
    // (ENOENT) for every uid, exercising the same fail-closed read branch.
    const run = runLintFixture(
      { name: "x", version: "1.0.0", files: ["*.txt"] },
      (root) => {
        symlinkSync("missing-secret-target", join(root, "secret.txt"));
      },
    );
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("secret.txt");
    expect(run.stderr.toLowerCase()).toMatch(/read|unreadable|fail/);
    expect(run.stderr).toContain("unreadable shipped file for LOCAL-PATHS leg (fail-closed)");
  });

  test("missing listed entries are still skipped before build", () => {
    const run = runLintFixture(
      { name: "x", version: "1.0.0", files: ["missing.txt"] },
      () => {},
    );
    expect(run.status, `stderr=${run.stderr}`).toBe(0);
  });
});

describe("#1066 packaging pins engines.bun and preinstall guard in CI workflow", () => {
  test("ci.yml packaging guard asserts engines.bun floor and preinstall script", () => {
    const ci = readFileSync(join(REPO_ROOT, ".github", "workflows", "ci.yml"), "utf8");
    expect(ci).toContain("enginesProblems");
    expect(ci).toContain("preinstallProblems");
    expect(ci).toContain("engines.bun");
    expect(ci).toContain('">=1.4.4"');
    expect(ci).toContain("scripts.preinstall");
    expect(ci).toContain("requires bun >=1.4.4");
    expect(ci).toMatch(/process\.exit\([^;]*enginesProblems\.length[^;]*preinstallProblems\.length/);
  });
});

describe("#1067 src/-only lint gates normalize Windows path separators", () => {
  test("win32 relative paths normalize to posix src/ prefix before gating", async () => {
    const mod = (await import("../../scripts/lint.mjs")) as Record<string, unknown>;
    expect(typeof mod["normalizeRelativePath"]).toBe("function");
    expect(typeof mod["isSrcRelativePath"]).toBe("function");
    const normalize = mod["normalizeRelativePath"] as (rel: string, separator?: string) => string;
    const isSrc = mod["isSrcRelativePath"] as (rel: string, separator?: string) => boolean;
    const winRel = win32.relative("C:\\repo", "C:\\repo\\src\\x.ts");
    expect(winRel).toBe("src\\x.ts");
    expect(normalize(winRel, "\\")).toBe("src/x.ts");
    expect(isSrc(winRel, "\\")).toBe(true);
    expect(isSrc("tests\\x.ts", "\\")).toBe(false);
    expect(isSrc("src-evil\\x.ts", "\\")).toBe(false);
    expect(isSrc("src/x.ts", "/")).toBe(true);
    const source = readFileSync(join(REPO_ROOT, "scripts", "lint.mjs"), "utf8");
    expect(source).toContain("normalizeRelativePath(relative(ROOT, path))");
  });
});

describe("#1068 host-drift smoke uses bounded retry and deterministic debug agents load surface", () => {
  const workflow = readFileSync(
    join(REPO_ROOT, ".github", "workflows", "host-drift.yml"),
    "utf8",
  );
  const smokeStart = workflow.indexOf("id: smoke");
  const smokeEnd = workflow.indexOf("- name: Install dependencies", smokeStart);
  const smoke = smokeStart >= 0 && smokeEnd > smokeStart ? workflow.slice(smokeStart, smokeEnd) : "";

  test("smoke section exists and keeps pinned host tarball", () => {
    expect(smoke.length).toBeGreaterThan(0);
    expect(workflow).toContain('open_code_version="2.6.7"');
    expect(workflow).toContain(
      'expected_sha256="528ca8f31e1260ac12e3a1898227637fec5254fd0286f0b56dbe740b8ba87217"',
    );
  });

  test("debug agents runs with bounded retry and asserts loading plugin + teamwork.js from its log", () => {
    expect(smoke).toMatch(/for attempt in 1 2 3 4 5; do/);
    expect(smoke).toContain("opencode debug agents --standalone --log-level debug --print-logs");
    expect(smoke).toContain('grep -Fq "loading plugin" "$RUNNER_TEMP/agents-smoke.log"');
    expect(smoke).toContain('grep -Fq "teamwork.js" "$RUNNER_TEMP/agents-smoke.log"');
    expect(smoke).toContain('grep -Fq "[teamwork] registered 19 tools" "$RUNNER_TEMP/agents-smoke.log"');
  });

  test("plugin-list log is diagnostic only, never a single-shot smoke gate", () => {
    expect(smoke).toContain("plugin-list.log");
    expect(smoke).not.toMatch(/grep[^\n]*"loading plugin"[^\n]*plugin-list\.log/);
    expect(smoke).not.toMatch(/grep[^\n]*"teamwork\.js"[^\n]*plugin-list\.log/);
  });

  test("outcome classification still files drift only for checks that ran", () => {
    expect(workflow).toContain("outcome=infra");
    expect(workflow).toContain("outcome=drift");
    expect(workflow).toContain('elif [ "$smoke_outcome" != "$ok" ] || [ "$unit_outcome" != "$ok" ]; then');
    expect(workflow).toContain("if: always() && needs.probe.outputs.outcome == 'drift'");
  });
});

describe("#1069 hygiene.yml timeout comment matches pinned fleet workflow coverage", () => {
  const hygiene = readFileSync(
    join(REPO_ROOT, ".github", "workflows", "hygiene.yml"),
    "utf8",
  );

  test("comment no longer claims all job timeouts live in the called fleet workflow", () => {
    expect(hygiene).not.toContain("Job timeouts live in the called fleet workflow");
    expect(hygiene).toContain("source-typos");
    expect(hygiene).toContain("timeout-minutes: 5");
    expect(hygiene).toContain("local-paths");
    expect(hygiene).toContain("workflow-security");
    expect(hygiene).toContain("360-minute");
    expect(hygiene).toContain(
      "Heretek-AI/.github/.github/workflows/hygiene.yml@d83e83a385e803588b3d9db161b72e1da8c92830",
    );
  });

  test("reusable workflow caller job does not carry an invalid timeout-minutes key", () => {
    const jobsIndex = hygiene.indexOf("\njobs:");
    expect(jobsIndex).toBeGreaterThanOrEqual(0);
    expect(hygiene.slice(jobsIndex)).not.toMatch(/^\s*timeout-minutes:/m);
  });
});

describe("workflow action pinning", () => {
  test("every uses: reference in .github/workflows is pinned to a full 40-hex commit SHA", () => {
    const dir = join(REPO_ROOT, ".github", "workflows");
    const files = readdirSync(dir).filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"));
    expect(files.length).toBeGreaterThan(0);
    let sawUses = 0;
    let sawSequenceUses = false;
    for (const file of files) {
      const lines = readFileSync(join(dir, file), "utf8").split(/\r?\n/);
      for (const line of lines) {
        const match = /^\s*(?:-\s+)?uses:\s*(\S+)(?:\s+#.*)?$/.exec(line);
        if (match === null) continue;
        if (/^\s*-\s+uses:/.test(line)) sawSequenceUses = true;
        sawUses += 1;
        const ref = match[1] ?? "";
        expect(ref, `${file}: ${line.trim()}`).toMatch(/@[0-9a-f]{40}$/);
      }
    }
    expect(sawUses).toBeGreaterThan(0);
    expect(sawSequenceUses).toBe(true);
  });
});
