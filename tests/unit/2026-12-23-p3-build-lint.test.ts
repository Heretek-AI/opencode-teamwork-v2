import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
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
  hasMachineLocalPath,
} from "../../scripts/lint.mjs";

// #666 (P3): four findings —
//  (A) dist bundles use bare builtin specifiers vs the node:-only claim
//  (B) empty-catch guard misses same-file noop-call bodies
//  (C) LOCAL-PATHS leg misses Windows / file://localhost / backslash forms
//  (D) lint walker does not descend into symlinked directories
// NOTE: violating shapes below live inside string literals (masked by
// scripts/lint.mjs when scanning tests/, exactly as in lint.test.ts), so
// these specimens must not trip the repo lint gate itself. Machine-local
// path specimens are additionally assembled from fragments: the lefthook
// no-local-paths job greps staged text raw, so a literal home-path specimen
// in this file would trip the very gate it tests.

const repoRoot = join(import.meta.dir, "..", "..");

function runLintFixture(setup: (root: string) => void): {
  status: number | null;
  stdout: string;
  stderr: string;
} {
  const root = mkdtempSync(join(tmpdir(), "teamwork-lint-p3-"));
  try {
    mkdirSync(join(root, "scripts"), { recursive: true });
    copyFileSync(join(repoRoot, "scripts", "lint.mjs"), join(root, "scripts", "lint.mjs"));
    writeFileSync(join(root, "package.json"), JSON.stringify({ files: [] }));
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

function writeFixtureFile(root: string, rel: string, content: string): string {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
}

const cleanTestSrc = 'import { test } from "bun:test";\ntest("clean", () => {});\n';
const onlyTestSrc =
  'import { test } from "bun:test";\n' + 'test.' + 'only("planted", () => {});\n';

describe("lint hasEmptyCatch noop-call bodies (#666 B)", () => {
  test("flags try/catch bodies that only call a same-file empty function", () => {
    expect(hasEmptyCatch("function swallow() {} try { f(); } catch { swallow(); }")).toBe(true);
    expect(hasEmptyCatch("const swallow = () => {}; try { f(); } catch { swallow(); }")).toBe(true);
    expect(hasEmptyCatch("function swallow(e) {} try { f(); } catch (e) { swallow(e); }")).toBe(true);
    expect(hasEmptyCatch("function swallow() {} try { f(); } catch { void swallow(); }")).toBe(true);
    expect(hasEmptyCatch("function swallow() {} try { f(); } catch { { swallow(); } }")).toBe(true);
    expect(hasEmptyCatch("function swallow() {} try { f(); } catch { swallow?.(); }")).toBe(true);
  });

  test("flags a wrapper whose only statement calls a same-file empty function", () => {
    expect(
      hasEmptyCatch("function inner() {} function outer() { inner(); } try { f(); } catch { outer(); }"),
    ).toBe(true);
  });

  test("flags promise handlers whose body only calls a same-file empty function", () => {
    expect(hasEmptyCatch("function swallow() {} p.catch(() => swallow());")).toBe(true);
    expect(hasEmptyCatch("function swallow() {} p.catch(() => { swallow(); });")).toBe(true);
    expect(hasEmptyCatch("function swallow() {} p.catch(function () { swallow(); });")).toBe(true);
    expect(hasEmptyCatch("function swallow() {} p.then(ok, () => swallow());")).toBe(true);
    expect(hasEmptyCatch("const swallow = () => {}; p.catch(() => swallow());")).toBe(true);
  });

  test("does not flag unknown, member, effectful-arg or effectful-mixed calls", () => {
    expect(hasEmptyCatch("try { f(); } catch { recover(); }")).toBe(false);
    expect(hasEmptyCatch("p.catch(() => recover());")).toBe(false);
    expect(hasEmptyCatch("function swallow() {} try { f(); } catch { obj.swallow(); }")).toBe(false);
    expect(hasEmptyCatch("function swallow() {} try { f(); } catch { swallow(recover()); }")).toBe(false);
    expect(hasEmptyCatch("function swallow() {} try { f(); } catch { swallow(); recover(); }")).toBe(false);
    expect(hasEmptyCatch("const h = () => recover(); try { f(); } catch { h(); }")).toBe(false);
    expect(hasEmptyCatch("function swallow() {} swallow = recover; try { f(); } catch { swallow(); }")).toBe(
      false,
    );
    expect(
      hasEmptyCatch("import { swallow } from \"./x.js\";\ntry { f(); } catch { swallow(); }"),
    ).toBe(false);
  });
});

describe("lint CLI noop-call catch gate (#666 B)", () => {
  test("exits 1 for a src catch that only calls a same-file empty function", () => {
    const run = runLintFixture((root) => {
      writeFixtureFile(
        root,
        "src/p3.ts",
        "function swallow() {}\nexport function f(): void { try { g(); } catch { swallow(); } }\n",
      );
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("src/p3.ts");
    expect(run.stderr).toContain("empty catch");
  });

  test("exits 1 for a src promise handler that only calls a same-file empty function", () => {
    const run = runLintFixture((root) => {
      writeFixtureFile(
        root,
        "src/p3.ts",
        "function swallow() {}\nexport function f(p: Promise<unknown>): void { p.catch(() => swallow()); }\n",
      );
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("src/p3.ts");
    expect(run.stderr).toContain("empty catch");
  });
});

describe("lint noop declarations per-scope + shadowed wrappers (#669 CR)", () => {
  test("same-named noop declarations in separate scopes each count (both catches flagged)", () => {
    const run = runLintFixture((root) => {
      writeFixtureFile(
        root,
        "src/p3.ts",
        "function a(p) { function h() {} p.catch(h); }\nfunction b(p) { function h() {} p.catch(h); }\n",
      );
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("src/p3.ts");
  });

  test("wrapper calling a shadowed (parameter) name is NOT classified noop (no false positive)", () => {
    expect(
      hasEmptyCatch(
        "function h() {}\nfunction use(p, h) { const handler = () => h(); p.catch(handler); }",
      ),
    ).toBe(false);
  });

  test("wrapper calling an unshadowed noop still classifies (true positive preserved)", () => {
    expect(
      hasEmptyCatch(
        "function h() {}\nfunction use(p) { const handler = () => h(); p.catch(handler); }",
      ),
    ).toBe(true);
  });
});

describe("AGENTS.md lint-enforcement claim (#666 B)", () => {
  test("rule 2 qualifies the lint claim as a documented heuristic", () => {
    const agents = readFileSync(join(repoRoot, "AGENTS.md"), "utf8");
    const ruleLine = agents.split("\n").find((line) => line.includes("empty `catch {}`")) ?? "";
    expect(ruleLine).not.toBe("");
    expect(ruleLine).not.toContain("(lint enforces)");
    expect(ruleLine).toContain("heuristic");
    expect(ruleLine).toContain("scripts/lint.mjs");
  });
});

describe("lint machine-local paths extra forms (#666 C)", () => {
  const bs = String.fromCharCode(92);
  const winAlice = "C:" + bs + "Users" + bs + "alice" + bs + "x.txt";
  const winLower = "c:" + bs + "users" + bs + "bob" + bs + "x";
  const winFwd = "D:" + "/Us" + "ers/alice/x";
  const winEscaped = "C:" + bs + bs + "Users" + bs + bs + "alice" + bs + bs + "x";
  const localhostHome = "file://local" + "host/ho" + "me/bob/x";
  const localhostUsers = "file://local" + "host/Us" + "ers/bob/x";
  const backslashHome = "/ho" + "me" + bs + "alice" + bs + "x";
  const leadingBackslash = bs + "ho" + "me" + bs + "alice" + bs + "x";

  test("flags Windows drive-rooted Users paths (backslash, forward, escaped)", () => {
    expect(hasMachineLocalPath(winAlice)).toBe(true);
    expect(hasMachineLocalPath(winLower)).toBe(true);
    expect(hasMachineLocalPath(winFwd)).toBe(true);
    expect(hasMachineLocalPath(winEscaped)).toBe(true);
    expect(findMachineLocalPathOffsets(winAlice)).toHaveLength(1);
  });

  test("flags file://localhost home/Users paths, reported once", () => {
    expect(hasMachineLocalPath(localhostHome)).toBe(true);
    expect(hasMachineLocalPath(localhostUsers)).toBe(true);
    expect(findMachineLocalPathOffsets(localhostHome)).toHaveLength(1);
    expect(findMachineLocalPathOffsets(localhostUsers)).toHaveLength(1);
  });

  test("flags backslash-separator home paths", () => {
    expect(hasMachineLocalPath(backslashHome)).toBe(true);
    expect(hasMachineLocalPath(leadingBackslash)).toBe(true);
    expect(findMachineLocalPathOffsets(backslashHome)).toHaveLength(1);
  });

  test("does not flag placeholders, bare roots, relative or URL paths", () => {
    expect(hasMachineLocalPath("C:" + bs + "Users" + bs + "<user>" + bs + "x")).toBe(false);
    expect(hasMachineLocalPath("C:" + bs + "Users")).toBe(false);
    expect(hasMachineLocalPath("C:" + bs + "Users" + bs)).toBe(false);
    expect(hasMachineLocalPath("file://local" + "host/etc/passwd")).toBe(false);
    expect(hasMachineLocalPath("file://local" + "host/ho" + "me/<user>/x")).toBe(false);
    expect(hasMachineLocalPath("/ho" + "me" + bs + "<user>" + bs + "x")).toBe(false);
    expect(hasMachineLocalPath("relative" + bs + "ho" + "me" + bs + "alice")).toBe(false);
    expect(hasMachineLocalPath("https://example.com" + "/Us" + "ers/alice/page")).toBe(false);
    expect(hasMachineLocalPath("note C: Users" + bs + "alice went home")).toBe(false);
  });
});

describe("lint CLI LOCAL-PATHS shipped-file forms (#666 C)", () => {
  const bs = String.fromCharCode(92);

  test("exits 1 for a Windows path in a shipped README", () => {
    const winAlice = "C:" + bs + "Users" + bs + "alice" + bs + "x.txt";
    const run = runLintFixture((root) => {
      writeFileSync(join(root, "package.json"), JSON.stringify({ files: ["README.md"] }));
      writeFixtureFile(root, "README.md", `# fixture\nsee ${winAlice} for details\n`);
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("README.md");
    expect(run.stderr).toContain("machine-local path");
  });

  test("exits 1 for a file://localhost home path in a shipped README", () => {
    const localhostHome = "file://local" + "host/ho" + "me/bob/x";
    const run = runLintFixture((root) => {
      writeFileSync(join(root, "package.json"), JSON.stringify({ files: ["README.md"] }));
      writeFixtureFile(root, "README.md", `# fixture\nsee ${localhostHome} for details\n`);
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("README.md");
    expect(run.stderr).toContain("machine-local path");
  });
});

describe("lint CLI symlinked directories (#666 D)", () => {
  test("exits 1 for a symlinked dir escaping the lint roots, without following it", () => {
    const run = runLintFixture((root) => {
      const outside = join(root, "outside-evil");
      mkdirSync(outside, { recursive: true });
      writeFileSync(join(outside, "evil.test.ts"), onlyTestSrc);
      writeFixtureFile(root, "tests/clean.test.ts", cleanTestSrc);
      symlinkSync(outside, join(root, "tests", "linkdir"), "dir");
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("tests/linkdir");
    expect(run.stderr).toContain("symlink");
  });

  test("exits 1 when a contained symlinked dir reaches a violation", () => {
    const run = runLintFixture((root) => {
      writeFixtureFile(root, "tests/realinner/evil.test.ts", onlyTestSrc);
      symlinkSync(join(root, "tests", "realinner"), join(root, "tests", "linkdir"), "dir");
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("evil.test.ts");
  });

  test("terminates clean (exit 0) on a symlink cycle to an ancestor", () => {
    const run = runLintFixture((root) => {
      writeFixtureFile(root, "tests/clean.test.ts", cleanTestSrc);
      symlinkSync(join(root, "tests"), join(root, "tests", "loop"), "dir");
    });
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("lint: ok");
  });

  test("exits 1 for a broken symlink under tests/", () => {
    const run = runLintFixture((root) => {
      writeFixtureFile(root, "tests/clean.test.ts", cleanTestSrc);
      symlinkSync(join(root, "missing-target"), join(root, "tests", "brokenlink"), "dir");
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("tests/brokenlink");
    expect(run.stderr).toContain("symlink");
  });

  test("exits 1 for a symlinked source file escaping the lint roots (content not pulled in)", () => {
    const run = runLintFixture((root) => {
      const outsideFile = join(root, "outside-clean.ts");
      writeFileSync(outsideFile, "export const x = 1;\n");
      writeFixtureFile(root, "tests/clean.test.ts", cleanTestSrc);
      symlinkSync(outsideFile, join(root, "tests", "linkfile.ts"), "file");
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("tests/linkfile.ts");
    expect(run.stderr).toContain("symlink");
  });
});

describe("built dist builtin specifiers (#666 A)", () => {
  test("dist entries reference only node: builtins after bun run build", () => {
    const build = spawnSync("bun", ["run", "build"], {
      cwd: repoRoot,
      encoding: "utf8",
      timeout: 120_000,
    });
    expect(build.status, `bun run build failed: ${build.stderr}`).toBe(0);
    const specifierPattern = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)"([A-Za-z0-9_./:@-]+)"/g;
    for (const rel of ["dist/plugin/index.js", "dist/cli/index.js", "dist/core/index.js"]) {
      const text = readFileSync(join(repoRoot, rel), "utf8");
      const specifiers = Array.from(text.matchAll(specifierPattern), (match) => match[1] ?? "");
      expect(specifiers.length, `${rel} should reference builtin specifiers`).toBeGreaterThan(0);
      expect(
        specifiers.every((spec) => spec.startsWith("node:")),
        `${rel} must reference only node: builtins, got: ${specifiers.join(", ")}`,
      ).toBe(true);
    }
  }, 180_000);
});
