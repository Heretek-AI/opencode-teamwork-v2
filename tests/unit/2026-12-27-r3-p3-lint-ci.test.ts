import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  findMachineLocalPathOffsets,
  hasEmptyCatch,
  hasExplicitAnyOrTsIgnore,
  hasFocusedOrSkippedTest,
  hasMachineLocalPath,
} from "../../scripts/lint.mjs";

// Remediation cycle 2026-12-27-r3 cluster P3 lint-ci:
// #1191 explicit-any false positive on identifier any in params/tuple labels
// #1192 explicit-any mapped-type key constraint [K in any]
// #1193 focused/skipped bracket keys with `as const` and constant templates
// #1194 require/destructure/dynamic-import-member focused/skipped callables
// #1195 parenthesized noop catch bodies ((void 0), ({}))
// #1196 LOCAL-PATHS leg includes always-packed main/bin targets
// #1197 LOCAL-PATHS case-variant file:/// and separator-preceded drive-rooted
// #1198 Bun-only package scripts (no undeclared Node prerequisite)
// #1199 CODEOWNERS covers privileged hooks, sandbox, trace harness and skills
// #1200 CodeQL action pins are full commit SHAs, not annotated tag objects
// #1201 host-drift trust-model comment matches pinned sha256-verified v2.6.7

const REPO_ROOT = join(import.meta.dir, "..", "..");
const LOCAL_SECRET = "/ho" + "me/example/secret";

interface RunResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

function writeFixture(root: string, rel: string, content: string): string {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
}

function runLintFixture(
  packageJson: Record<string, unknown>,
  setup: (root: string) => void,
): RunResult {
  const root = mkdtempSync(join(tmpdir(), "tw-r3-p3-lint-ci-"));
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

function makeFakeNodeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "tw-r3-p3-fakenode-"));
  const fakeNode = join(dir, "node");
  writeFileSync(
    fakeNode,
    `#!/bin/sh\necho "FAKE_NODE_CALLED: $*" >&2\nexit 127\n`,
  );
  chmodSync(fakeNode, 0o755);
  return dir;
}

function pathWithFakeNode(fakeDir: string): string {
  return `${fakeDir}${process.platform === "win32" ? ";" : ":"}${process.env.PATH ?? ""}`;
}

describe("#1191 explicit-any does not flag identifier any in parameter/tuple-label positions", () => {
  test("function-type parameter and tuple label named any are legal strict TS", () => {
    expect(hasExplicitAnyOrTsIgnore("export type Callback = (any: string) => void;")).toBe(false);
    expect(hasExplicitAnyOrTsIgnore("export type Pair = [any: string];")).toBe(false);
    expect(hasExplicitAnyOrTsIgnore("export type Opt = (any?: string) => void;")).toBe(false);
    expect(hasExplicitAnyOrTsIgnore("export type Both = ((any: string) => void) | [any: string];")).toBe(false);
  });

  test("explicit any types and conditional-type branches remain flagged", () => {
    expect(hasExplicitAnyOrTsIgnore("export type Bad = (x: any) => void;")).toBe(true);
    expect(hasExplicitAnyOrTsIgnore("export type BadPair = [string, any];")).toBe(true);
    expect(hasExplicitAnyOrTsIgnore("export type BadTuple = [any?];")).toBe(true);
    expect(hasExplicitAnyOrTsIgnore("export type Cond<T> = T extends string ? any : never;")).toBe(true);
    expect(hasExplicitAnyOrTsIgnore("export type Key = keyof any;")).toBe(true);
  });
});

describe("#1192 explicit-any flags mapped-type key constraint [K in any]", () => {
  test("mapped-type key constraint is a type position", () => {
    expect(hasExplicitAnyOrTsIgnore("export type T = { [K in any]: 1 };")).toBe(true);
    expect(hasExplicitAnyOrTsIgnore("export type T = { [K in any]: any };")).toBe(true);
    expect(hasExplicitAnyOrTsIgnore("export interface I { [K in any]: 1 }")).toBe(true);
    expect(hasExplicitAnyOrTsIgnore("export type T = { [K in string]: any };")).toBe(true);
  });

  test("in operator value uses and valid mapped key constraints stay unflagged", () => {
    expect(hasExplicitAnyOrTsIgnore("export function f(any: object): boolean { return 'k' in any; }")).toBe(false);
    expect(hasExplicitAnyOrTsIgnore("export function g(any: object): void { for (const k in any) void k; }")).toBe(false);
    expect(hasExplicitAnyOrTsIgnore("export type T = { [K in string]: 1 };")).toBe(false);
  });
});

describe("#1193 focused/skipped bracket keys with assertions and constant templates", () => {
  test("typed bracket keys (as const / parenthesized) are flagged", () => {
    expect(hasFocusedOrSkippedTest('test["only" as const]("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest('test[("only") as const]("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest('test["skip" as const]("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest('test["skipIf" as string](true)("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest('test["on" + "ly" as const]("x", () => {});')).toBe(true);
  });

  test("constant-interpolated template bracket keys are flagged", () => {
    expect(hasFocusedOrSkippedTest('test[`sk${""}ip`]("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest('test[`on${"ly"}`]("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest('test[`skip${""}If`](true)("x", () => {});')).toBe(true);
  });

  test("dynamic keys, non-modifier keys and value bindings stay unflagged", () => {
    expect(hasFocusedOrSkippedTest('test[`sk${key}ip`]("x", () => {});')).toBe(false);
    expect(hasFocusedOrSkippedTest('test[`on${key}`]("x", () => {});')).toBe(false);
    expect(hasFocusedOrSkippedTest('const cfg = obj["only" as const];')).toBe(false);
    expect(hasFocusedOrSkippedTest('test["timeout" as const](1);')).toBe(false);
  });
});

describe("#1194 focused/skipped callables via require, destructuring and dynamic-import members", () => {
  test("CommonJS require namespace/test bindings are resolved", () => {
    expect(
      hasFocusedOrSkippedTest(
        'const { test: t } = require("bun:test"); const { only } = t; only("x", () => {});',
      ),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest(
        'const t = require("bun:test").test; const o = t.only; o("x", () => {});',
      ),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest(
        'const bt = require("bun:test"); const { xit: f } = bt; f("x", () => {});',
      ),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest('const { xtest: f } = require("bun:test"); f("x", () => {});'),
    ).toBe(true);
  });

  test("destructured namespace renames of skipped callables are tracked", () => {
    expect(
      hasFocusedOrSkippedTest(
        'import * as bt from "bun:test"; const { xit: f } = bt; f("x", () => {});',
      ),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest(
        'import * as bt from "bun:test"; const { test: t } = bt; const o = t.only; o("x", () => {});',
      ),
    ).toBe(true);
  });

  test("dynamic import member access and destructuring are resolved", () => {
    expect(
      hasFocusedOrSkippedTest(
        'const t = (await import("bun:test")).test; const o = t.only; o("x", () => {});',
      ),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest(
        'const { xtest: f } = await import("bun:test"); f("x", () => {});',
      ),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest(
        'const o = (await import("bun:test")).test.only; o("x", () => {});',
      ),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest(
        'const { only } = (await import("bun:test")).test; only("x", () => {});',
      ),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest(
        '(await import("bun:test")).test.only("x", () => {});',
      ),
    ).toBe(true);
  });

  test("ordinary bindings from test-runner namespaces stay unflagged", () => {
    expect(
      hasFocusedOrSkippedTest('const { test: t } = require("bun:test"); t("x", () => {});'),
    ).toBe(false);
    expect(
      hasFocusedOrSkippedTest('const t = (await import("bun:test")).test; t("x", () => {});'),
    ).toBe(false);
    expect(
      hasFocusedOrSkippedTest('const { expect: e } = require("bun:test"); e(1);'),
    ).toBe(false);
    expect(
      hasFocusedOrSkippedTest('const o = (await import("other")).test.only; o("x", () => {});'),
    ).toBe(false);
  });
});

describe("#1195 parenthesized noop catch bodies are flagged", () => {
  test("parenthesized void and object-literal swallows are flagged", () => {
    expect(hasEmptyCatch("try { x(); } catch { (void 0); }")).toBe(true);
    expect(hasEmptyCatch("p.catch(() => (void 0));")).toBe(true);
    expect(hasEmptyCatch("p.catch(() => { (void 0); });")).toBe(true);
    expect(hasEmptyCatch("try { x(); } catch { ({}); }")).toBe(true);
    expect(hasEmptyCatch("try { x(); } catch { ((void 0)); }")).toBe(true);
  });

  test("effectful parenthesized bodies stay unflagged", () => {
    expect(hasEmptyCatch("try { x(); } catch { (recover()); }")).toBe(false);
    expect(hasEmptyCatch("p.catch(() => (void recover()));")).toBe(false);
    expect(hasEmptyCatch("p.catch(() => ({ value: compute() }));")).toBe(false);
    expect(hasEmptyCatch("try { x(); } catch { (count = 1); }")).toBe(false);
  });
});

describe("#1196 LOCAL-PATHS scans always-packed main and bin targets", () => {
  test("main and bin files outside files are scanned", () => {
    const run = runLintFixture(
      {
        name: "fixture",
        version: "1.0.0",
        files: ["docs/a.md"],
        main: "entry/leak.js",
        bin: { fx: "cli/leak.js" },
      },
      (root) => {
        writeFixture(root, "docs/a.md", "ok\n");
        writeFixture(root, "entry/leak.js", `// ${LOCAL_SECRET}\n`);
        writeFixture(root, "cli/leak.js", `#!/usr/bin/env node\n// ${LOCAL_SECRET}\n`);
      },
    );
    expect(run.status, `stderr=${run.stderr}`).toBe(1);
    expect(run.stderr).toContain("entry/leak.js:");
    expect(run.stderr).toContain("cli/leak.js:");
    expect(run.stderr).toContain("machine-local path in shipped file");
  });

  test("string bin target outside files is scanned; clean main/bin passes", () => {
    const bad = runLintFixture(
      {
        name: "fixture",
        version: "1.0.0",
        files: ["docs/a.md"],
        bin: "./bin/tool.js",
      },
      (root) => {
        writeFixture(root, "docs/a.md", "ok\n");
        writeFixture(root, "bin/tool.js", `// ${LOCAL_SECRET}\n`);
      },
    );
    expect(bad.status, `stderr=${bad.stderr}`).toBe(1);
    expect(bad.stderr).toContain("bin/tool.js:");
    const clean = runLintFixture(
      {
        name: "fixture",
        version: "1.0.0",
        files: ["docs/a.md"],
        main: "entry/ok.js",
        bin: { fx: "cli/ok.js" },
      },
      (root) => {
        writeFixture(root, "docs/a.md", "ok\n");
        writeFixture(root, "entry/ok.js", "// clean entry\n");
        writeFixture(root, "cli/ok.js", "#!/usr/bin/env bun\n// clean cli\n");
      },
    );
    expect(clean.status, `stderr=${clean.stderr}`).toBe(0);
  });
});

describe("#1197 LOCAL-PATHS case-variant file URLs and separator-preceded drive roots", () => {
  test("case-variant file:/// roots and drive-rooted URLs are detected", () => {
    const users = "us" + "ers";
    const upperUsers = "US" + "ERS";
    const samples = [
      `file:///${users}/example/project`,
      `file:///c:/${users}/example/project`,
      `file:///C:/${upperUsers}/example/project`,
      `\\\\?\\c:\\${users}\\example\\project`,
    ];
    for (const sample of samples) {
      expect(hasMachineLocalPath(sample), sample).toBe(true);
      expect(findMachineLocalPathOffsets(sample).length, sample).toBeGreaterThan(0);
    }
    expect(findMachineLocalPathOffsets("file:///" + "Us" + "ers/example/project")).toEqual([0]);
  });

  test("ordinary URLs and relative paths stay unflagged", () => {
    expect(hasMachineLocalPath("https://example.com" + "/Us" + "ers/alice/page")).toBe(false);
    expect(hasMachineLocalPath("relative/" + "ho" + "me/example/project")).toBe(false);
    expect(hasMachineLocalPath("file:///etc/passwd")).toBe(false);
  });

  test("shipped docs file with variant spellings exits 1", () => {
    const run = runLintFixture(
      { name: "x", version: "1.0.0", files: ["docs/*.md"] },
      (root) => {
        writeFixture(root, "docs/a.md", "ok\n");
        writeFixture(
          root,
          "docs/b.md",
          "file:///" + "us" + "ers/example/project\nfile:///c:/" + "us" + "ers/example/project\n",
        );
      },
    );
    expect(run.status, `stderr=${run.stderr}`).toBe(1);
    expect(run.stderr).toContain("docs/b.md:1:");
  });
});

describe("#1198 package scripts run on Bun without an undeclared Node prerequisite", () => {
  test("package scripts invoke bun, not node or a node-shebang tsc bin", () => {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as {
      scripts?: Record<string, unknown>;
    };
    const scripts = pkg.scripts ?? {};
    for (const name of ["lint", "build", "preinstall", "prepare", "prepack", "typecheck"]) {
      const value = scripts[name];
      expect(typeof value, `scripts.${name}`).toBe("string");
      expect(String(value), `scripts.${name}`).not.toMatch(/(^|[;&|]\s*|\s)node(\s|$)/);
    }
    expect(scripts["lint"]).toBe("bun scripts/lint.mjs");
    expect(scripts["build"]).toBe("bun scripts/build.mjs");
    expect(scripts["prepare"]).toBe("bun scripts/build.mjs");
    expect(scripts["prepack"]).toBe("bun scripts/build.mjs");
  });

  test("lint and typecheck succeed when node is hidden from PATH", () => {
    const fakeDir = makeFakeNodeDir();
    try {
      const env = { ...process.env, PATH: pathWithFakeNode(fakeDir) };
      for (const script of ["lint", "typecheck"]) {
        const result = spawnSync("bun", ["run", script], {
          cwd: REPO_ROOT,
          env,
          encoding: "utf8",
          timeout: 120_000,
        });
        expect(result.status, `${script} stderr=${result.stderr}`).toBe(0);
        expect(result.stderr, script).not.toContain("FAKE_NODE_CALLED");
      }
    } finally {
      rmSync(fakeDir, { recursive: true, force: true });
    }
  });

  test("preinstall and build succeed when node is hidden from PATH", () => {
    const fakeDir = makeFakeNodeDir();
    const tempRoot = mkdtempSync(join(tmpdir(), "tw-r3-p3-bunbuild-"));
    try {
      const env = { ...process.env, PATH: pathWithFakeNode(fakeDir) };
      const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as {
        scripts?: Record<string, string>;
      };
      const preinstall = pkg.scripts?.["preinstall"] ?? "";
      const result = spawnSync("sh", ["-c", preinstall], {
        cwd: REPO_ROOT,
        env,
        encoding: "utf8",
        timeout: 30_000,
      });
      expect(result.status, `preinstall stderr=${result.stderr}`).toBe(0);
      expect(result.stderr).not.toContain("FAKE_NODE_CALLED");

      copyFileSync(join(REPO_ROOT, "package.json"), join(tempRoot, "package.json"));
      copyFileSync(join(REPO_ROOT, "tsconfig.build.json"), join(tempRoot, "tsconfig.build.json"));
      cpSync(join(REPO_ROOT, "scripts"), join(tempRoot, "scripts"), { recursive: true });
      cpSync(join(REPO_ROOT, "src"), join(tempRoot, "src"), { recursive: true });
      symlinkSync(join(REPO_ROOT, "node_modules"), join(tempRoot, "node_modules"), "dir");
      const build = spawnSync("bun", ["run", "build"], {
        cwd: tempRoot,
        env,
        encoding: "utf8",
        timeout: 120_000,
      });
      expect(build.status, `build stderr=${build.stderr}`).toBe(0);
      expect(build.stderr).toContain("build: ok");
      expect(build.stderr).not.toContain("FAKE_NODE_CALLED");
    } finally {
      rmSync(fakeDir, { recursive: true, force: true });
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});

describe("#1199 CODEOWNERS covers privileged hooks, sandbox, trace harness and skills", () => {
  const codeowners = readFileSync(join(REPO_ROOT, ".github", "CODEOWNERS"), "utf8");
  const rules = codeowners
    .split(/\r?\n/)
    .map((line) => line.replace(/#.*$/, "").trim())
    .filter((line) => line !== "")
    .map((line) => {
      const parts = line.split(/\s+/);
      return { pattern: parts[0] ?? "", owners: parts.slice(1) };
    });

  function globToRegExp(pattern: string): RegExp {
    const directory = pattern.endsWith("/");
    let normalized = directory ? pattern.slice(0, -1) : pattern;
    const anchored = normalized.startsWith("/");
    if (anchored) normalized = normalized.slice(1);
    let body = "";
    for (let i = 0; i < normalized.length; i += 1) {
      const ch = normalized[i] ?? "";
      if (ch === "*") {
        body += ".*";
        if (normalized[i + 1] === "*") i += 1;
      } else if (ch === "?") {
        body += ".";
      } else {
        body += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      }
    }
    const prefix = anchored ? "^" : "(?:^|.*/)";
    return new RegExp(prefix + body + (directory ? "/" : "$"));
  }

  function ownersFor(file: string): string[] {
    let owners: string[] = [];
    for (const rule of rules) {
      if (globToRegExp(rule.pattern).test(file)) owners = rule.owners;
    }
    return owners;
  }

  test("tracked privileged paths resolve to @BillyOutlast", () => {
    const trackedResult = spawnSync("git", ["ls-files", "-z"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    expect(trackedResult.status, String(trackedResult.stderr ?? "")).toBe(0);
    const tracked = (trackedResult.stdout ?? "").split("\0").filter((file) => file !== "");
    const privileged = tracked.filter(
      (file) =>
        file === ".claude/settings.json" ||
        file.startsWith(".claude/hooks/") ||
        file.startsWith("contrib/agy-sandbox/") ||
        file === ".audit-traces/bin/trace-agy.sh" ||
        file.startsWith(".agents/skills/"),
    );
    expect(privileged.length).toBeGreaterThan(0);
    const unowned = privileged.filter((file) => !ownersFor(file).includes("@BillyOutlast"));
    expect(unowned).toEqual([]);
  });

  test("every CODEOWNERS rule matches a tracked file", () => {
    const trackedResult = spawnSync("git", ["ls-files", "-z"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    expect(trackedResult.status).toBe(0);
    const tracked = (trackedResult.stdout ?? "").split("\0").filter((file) => file !== "");
    const stale = rules
      .filter((rule) => !tracked.some((file) => globToRegExp(rule.pattern).test(file)))
      .map((rule) => rule.pattern);
    expect(stale).toEqual([]);
  });
});

describe("#1200 CodeQL actions pin full commit SHAs", () => {
  test("init and analyze use the peeled v4.32.0 commit SHA", () => {
    const codeql = readFileSync(join(REPO_ROOT, ".github", "workflows", "codeql.yml"), "utf8");
    const usesLines = codeql
      .split(/\r?\n/)
      .filter((line) => line.includes("github/codeql-action/"));
    expect(usesLines).toHaveLength(2);
    for (const line of usesLines) {
      expect(line).toMatch(
        /github\/codeql-action\/(init|analyze)@b20883b0cd1f46c72ae0ba6d1090936928f9fa30 # v4\.32\.0/,
      );
    }
    expect(codeql).not.toContain("e6985fd516cce3b1a0e8db34a4013d2e50a1e252");
  });
});

describe("#1201 host-drift trust-model comment matches pinned sha256-verified probe", () => {
  test("comment describes pinned verified v2.6.7 release, not latest-host code", () => {
    const workflow = readFileSync(
      join(REPO_ROOT, ".github", "workflows", "host-drift.yml"),
      "utf8",
    );
    expect(workflow).not.toContain("untrusted latest-host");
    const lines = workflow.split(/\r?\n/);
    const start = lines.findIndex((line) => line.trimStart().startsWith("# Trust model:"));
    expect(start).toBeGreaterThanOrEqual(0);
    let commentBlock = "";
    for (let i = start; i < lines.length; i += 1) {
      const line = lines[i] ?? "";
      if (!line.trimStart().startsWith("#")) break;
      commentBlock += `${line}\n`;
    }
    expect(commentBlock).toContain("pinned");
    expect(commentBlock).toContain("sha256-verified");
    expect(commentBlock).toContain("v2.6.7");
    expect(workflow).toContain('open_code_version="2.6.7"');
    expect(workflow).toContain(
      'expected_sha256="528ca8f31e1260ac12e3a1898227637fec5254fd0286f0b56dbe740b8ba87217"',
    );
  });
});

describe("PR #1283 review fixes for focused/skipped bracket and module parsing", () => {
  test("leading comments do not defeat the bracket expression bound", () => {
    expect(
      hasFocusedOrSkippedTest(`test[/*${"x".repeat(520)}*/"only"]("x", () => {});`),
    ).toBe(true);
  });

  test("grouped dynamic import after await preserves test namespace identity", () => {
    expect(
      hasFocusedOrSkippedTest(
        'const bt = await (import("bun:test")); const o = bt.test.only; o("focused", () => {});',
      ),
    ).toBe(true);
  });

  test("a wrapper call result around grouped import is not a test module receiver", () => {
    expect(
      hasFocusedOrSkippedTest(
        'function wrap(_ns: unknown) { return { test: { only: false } }; } const enabled = wrap(await import("bun:test")).test.only;',
      ),
    ).toBe(false);
  });
});
