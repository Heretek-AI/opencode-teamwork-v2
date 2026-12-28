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
import { dirname, join, win32 } from "node:path";
import {
  findEmptyCatchOffsets,
  findMachineLocalPathOffsets,
  hasEmptyCatch,
  hasExplicitAnyOrTsIgnore,
  hasFocusedOrSkippedTest,
  hasMachineLocalPath,
  isSrcRelativePath,
  maskNonCode,
  normalizeRelativePath,
} from "../../scripts/lint.mjs";

// NOTE: every violating snippet below lives inside a string/template literal.
// scripts/lint.mjs masks literal contents while scanning tests/, so these
// specimens do not trip the repo lint gates they exercise. Machine-local path
// specimens are additionally assembled from fragments for the lefthook hook.

const REPO_ROOT = join(import.meta.dir, "..", "..");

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
  const root = mkdtempSync(join(tmpdir(), "teamwork-lint-fixture-"));
  try {
    mkdirSync(join(root, "scripts"), { recursive: true });
    copyFileSync(
      join(REPO_ROOT, "scripts", "lint.mjs"),
      join(root, "scripts", "lint.mjs"),
    );
    writeFileSync(join(root, "package.json"), JSON.stringify(packageJson));
    setup(root);
    const result = spawnSync(
      process.execPath,
      [join(root, "scripts", "lint.mjs")],
      { cwd: root, encoding: "utf8", timeout: 15_000 },
    );
    return {
      status: result.status,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const HOME_JOHN = "/ho" + "me/john/.local/bin/agy";
const USERS_ALICE = "/Us" + "ers/alice/Projects/secret";
const LOCAL_SECRET = "/ho" + "me/example/secret";

describe("lint hasFocusedOrSkippedTest", () => {
  test("flags dotted, bracketed, spaced, newline, comment and unicode-escaped forms", () => {
    expect(hasFocusedOrSkippedTest('test.only ("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest('test["only"]("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest("test['skip']('x', () => {});")).toBe(true);
    expect(hasFocusedOrSkippedTest('test.skip\n("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest('test. skip("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest('test./*c*/skip("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest('test .skip("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest('xit ("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest('xdescribe("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest('test.only.concurrent("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest('test.skipIf(true)("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest('test.if(false)("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest('test["skipIf"](true)("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest('test["if"](false)("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest(String.raw`test.\u0073kip("x", () => {});`)).toBe(true);
    expect(hasFocusedOrSkippedTest(String.raw`test["\u0073kip"]("x", () => {});`)).toBe(true);
    // #506/#488: brace escapes with leading zeros; malformed/out-of-range pass.
    expect(hasFocusedOrSkippedTest(String.raw`test.\u{00000073}kip("x", () => {});`)).toBe(true);
    expect(hasFocusedOrSkippedTest(String.raw`test["\u{00000073}kip"]("x", () => {});`)).toBe(true);
    expect(hasFocusedOrSkippedTest(String.raw`test.\u{00000000000073}kip("x", () => {});`)).toBe(true);
    expect(hasFocusedOrSkippedTest(String.raw`test.\u{00000073("x", () => {});`)).toBe(false);
    expect(hasFocusedOrSkippedTest(String.raw`test.\u{110000}kip("x", () => {});`)).toBe(false);
    expect(hasFocusedOrSkippedTest(String.raw`test.\u{10000000}kip("x", () => {});`)).toBe(false);
    // Controls: ordinary calls, lookalikes and masked text stay unflagged.
    expect(hasFocusedOrSkippedTest('test("x", () => {});')).toBe(false);
    expect(hasFocusedOrSkippedTest('exit("x");')).toBe(false);
    expect(hasFocusedOrSkippedTest("const skipIf = true;")).toBe(false);
    expect(hasFocusedOrSkippedTest("const only = cfg.only;")).toBe(false);
    expect(hasFocusedOrSkippedTest('// test.only("x")\ntest("x", () => {});')).toBe(false);
    expect(hasFocusedOrSkippedTest('const s = "test.only(";\ntest("x", () => {});')).toBe(false);
  });

  test("flags xit/xtest imports, bindings, destructuring and renamed aliases (#773/#1194)", () => {
    expect(hasFocusedOrSkippedTest('xtest("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest('xit("x", () => {});')).toBe(true);
    expect(
      hasFocusedOrSkippedTest('import { test, xtest } from "bun:test"; xtest("x", () => {});'),
    ).toBe(true);
    expect(hasFocusedOrSkippedTest('const s = xtest;')).toBe(true);
    expect(hasFocusedOrSkippedTest('const s = xtest; s("x", () => {});')).toBe(true);
    expect(
      hasFocusedOrSkippedTest('import { xtest as skipMe } from "bun:test"; skipMe("x", () => {});'),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest(
        'import { xtest as skipMe } from "bun:test"; const s = skipMe; s("x", () => {});',
      ),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest('import { xit as skipIt } from "bun:test"; skipIt("x", () => {});'),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest('const { test: t } = require("bun:test"); const { only } = t; only("x", () => {});'),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest('const t = require("bun:test").test; const o = t.only; o("x", () => {});'),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest('const bt = require("bun:test"); const { xit: f } = bt; f("x", () => {});'),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest('const { xtest: f } = require("bun:test"); f("x", () => {});'),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest('import * as bt from "bun:test"; const { xit: f } = bt; f("x", () => {});'),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest('import * as bt from "bun:test"; const { test: t } = bt; const o = t.only; o("x", () => {});'),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest('const t = (await import("bun:test")).test; const o = t.only; o("x", () => {});'),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest('const { xtest: f } = await import("bun:test"); f("x", () => {});'),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest('const o = (await import("bun:test")).test.only; o("x", () => {});'),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest('const { only } = (await import("bun:test")).test; only("x", () => {});'),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest('(await import("bun:test")).test.only("x", () => {});'),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest(
        'const bt = await (import("bun:test")); const o = bt.test.only; o("focused", () => {});',
      ),
    ).toBe(true);
    // Controls: unused imports, non-test aliases and ordinary destructuring.
    expect(hasFocusedOrSkippedTest('import { xtest } from "bun:test";')).toBe(false);
    expect(
      hasFocusedOrSkippedTest('import { xtest as skipMe } from "./local"; skipMe("x", () => {});'),
    ).toBe(false);
    expect(hasFocusedOrSkippedTest('const xtestify = 1;')).toBe(false);
    expect(hasFocusedOrSkippedTest('// xtest(')).toBe(false);
    expect(hasFocusedOrSkippedTest('"xtest("')).toBe(false);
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

  test("flags modifier bindings and computed bracket keys on test receivers (#666/#669/#1193)", () => {
    expect(hasFocusedOrSkippedTest('const o = test.only; o("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest('const s = it.skip; s("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest('const s = test.skipIf; s(true)("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest('let o; o = describe.only; o("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest('const { only } = test; only("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest('const { skip: s } = describe; s("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest('const { only: o } = it; o("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest('test["sk" + "ip"]("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest("test['on' + 'ly'](\"x\", () => {});")).toBe(true);
    expect(hasFocusedOrSkippedTest('const o = test["only"]; o("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest('const o = test["on" + "ly"]; o("x", () => {});')).toBe(true);
    expect(
      hasFocusedOrSkippedTest('import * as bt from "bun:test"; const focused = bt["test"].only; focused("focused", () => {});'),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest('import * as bt from "bun:test"; bt["test"].only("focused", () => {});'),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest('import * as bt from "bun:test"; const { only } = bt["test"]; only("focused", () => {});'),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest('import * as bt from "bun:test"; const focused = bt[key].only; focused("focused", () => {});'),
    ).toBe(false);
    expect(hasFocusedOrSkippedTest('const f = test.only.concurrent; f("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest('const t = test; const o = t.only; o("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest('const t = test; const { skip } = t; skip("x", () => {});')).toBe(true);
    // Typed and constant-template bracket keys (#1193), leading-comment bound.
    expect(hasFocusedOrSkippedTest('test["only" as const]("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest('test[("only") as const]("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest('test["skip" as const]("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest('test["skipIf" as string](true)("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest('test["on" + "ly" as const]("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest('test[`sk${""}ip`]("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest('test[`on${"ly"}`]("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest('test[`skip${""}If`](true)("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest(`test[/*${"x".repeat(520)}*/"only"]("x", () => {});`)).toBe(true);
    expect(hasFocusedOrSkippedTest('test[`sk${key}ip`]("x", () => {});')).toBe(false);
    expect(hasFocusedOrSkippedTest('test[`on${key}`]("x", () => {});')).toBe(false);
    expect(hasFocusedOrSkippedTest('const cfg = obj["only" as const];')).toBe(false);
    expect(hasFocusedOrSkippedTest('test["timeout" as const](1);')).toBe(false);
    // Controls: non-test receivers and masked specimens pass.
    expect(hasFocusedOrSkippedTest("const only = cfg.only;")).toBe(false);
    expect(hasFocusedOrSkippedTest("const s = cfg.skip; const o = runner.only;")).toBe(false);
    expect(hasFocusedOrSkippedTest('const { only } = cfg; const { skip } = runner;')).toBe(false);
    expect(hasFocusedOrSkippedTest('obj["sk" + "ip"];')).toBe(false);
    expect(hasFocusedOrSkippedTest('const s = "const o = test.only;";')).toBe(false);
    expect(hasFocusedOrSkippedTest('// const { only } = test;\ntest("x", () => {});')).toBe(false);
  });

  test("flags parenthesized receivers, conditional/short-circuit aliases and dynamic imports", () => {
    expect(hasFocusedOrSkippedTest('const o = (test).only; o("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest('const o = ((test)).only; o("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest('const {only} = (test); only("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest('const { skip: s } = (test); s("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest('const t = (test); const o = t.only; o("x", () => {});')).toBe(true);
    expect(
      hasFocusedOrSkippedTest('import * as bt from "bun:test"; const o = (bt.test).only; o("x", () => {});'),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest('import * as bt from "bun:test"; const o = (bt["test"]).only; o("x", () => {});'),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest('import * as bt from "bun:test"; const o = (bt?.["test"]).only; o("x", () => {});'),
    ).toBe(true);
    expect(hasFocusedOrSkippedTest("return (test).only;")).toBe(true);
    expect(hasFocusedOrSkippedTest("await (test).only;")).toBe(true);
    expect(hasFocusedOrSkippedTest("yield (test).only;")).toBe(true);
    expect(hasFocusedOrSkippedTest("throw (test).only;")).toBe(true);
    expect(hasFocusedOrSkippedTest("export default (test).only;")).toBe(true);
    expect(
      hasFocusedOrSkippedTest('const t = cond ? test : other; const o = t.only; o("x", () => {});'),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest('const t = cond ? other : test; const o = t.only; o("x", () => {});'),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest(
        'import * as bt from "bun:test"; const t = cond ? bt.test : other; const o = t.only; o("x", () => {});',
      ),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest(
        'import * as bt from "bun:test"; const t = cond ? other : bt?.["test"]; const o = t.only; o("x", () => {});',
      ),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest('const t = cond\n ? test\n : other; const o = t.only; o("x", () => {});'),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest('const t = cond\n ? other\n : test; const o = t.only; o("x", () => {});'),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest('const t = cond\n ?? test; const o = t.only;'),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest('const t = cond\n || test; const o = t.only; o("x", () => {});'),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest('const t = cond\n && test; const o = t.only; o("x", () => {});'),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest('const t = test || test; const focused = t.only; focused("x", () => {});'),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest('const { only } = test || test; only("x", () => {});'),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest('const { skip } = cond ?? describe; skip("x", () => {});'),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest('import * as bt from "bun:test"; const t = bt?.test || bt?.test; const o = t.only; o("x", () => {});'),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest('const t = test && makeTest(); const o = t.only; o("x", () => {});'),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest('const t = makeTest() || test; const o = t.only; o("x", () => {});'),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest(
        'const bt = await import("bun:test"); const o = bt.test.only; o("x", () => {});',
      ),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest(
        'const bt = (await import("bun:test")); const o = bt.test.only; o("x", () => {});',
      ),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest(
        'const bt = await import("bun:test"); const t = bt["test"]; const o = t.only; o("x", () => {});',
      ),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest(
        'const bt = await import("bun:test"); const t = bt?.["test"]; const o = t.only; o("x", () => {});',
      ),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest(
        'const bt = await import("bun:test"); const s = bt?.["xtest"]; s("x", () => {});',
      ),
    ).toBe(true);
    // Optional-chained static bracket namespace members (#764).
    expect(
      hasFocusedOrSkippedTest(
        'import * as bt from "bun:test"; const t = bt?.["test"]; const o = t.only; o("x", () => {});',
      ),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest('import * as bt from "bun:test"; bt?.["test"].only("x", () => {});'),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest(
        'import * as bt from "bun:test"; const o = bt?.["test"].only; o("x", () => {});',
      ),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest(
        'import * as bt from "bun:test"; const { only } = bt?.["test"]; only("x", () => {});',
      ),
    ).toBe(true);
    // Controls: call results, non-test ternaries/imports, dynamic keys, masked.
    for (const control of [
      "const x = typeof (test).only;",
      "const x = (test).only === undefined;",
      "wrap(test).only;",
      "makeTest().only;",
      "(makeTest()).only;",
      "return (makeTest()).only;",
      "await (wrap(test)).only;",
      "typeof (test).only;",
      "obj.return(test).only;",
      "obj.default(test).only;",
      'import * as bt from "bun:test"; const t = cond ? bt.expect : other; const o = t.only;',
      'const t = cond\n ? cfg\n : other; const o = t.only;',
      'const t = cond\n ?.test; const o = t.only;',
      'const t = cfg || other; const o = t.only; o("x", () => {});',
      'const t = makeTest() || makeTest(); const o = t.only; o("x", () => {});',
      'const { only } = makeTest() || makeTest(); only("x", () => {});',
      'const t = makeTest() && makeTest(); const o = t.only; o("x", () => {});',
      'const t = cond ? cfg : other; const o = t.only;',
      'const t = cond ?? other; const o = t.only;',
      "const o = cond?.test.only;",
      "const t = (cfg); const o = t.only;",
      "const o = (cfg).only;",
      "const { only } = (cfg);",
      'import * as bt from "bun:test"; const { only } = bt?.["expect"];',
      'import * as bt from "bun:test"; const x = bt?.expect.only;',
      'import * as bt from "bun:test"; const x = bt?.["expect"];',
      'import * as bt from "bun:test"; const x = bt?.["expect"].only;',
      'import * as bt from "bun:test"; const o = bt[key].only; o("x", () => {});',
      'const bt = await import("./local"); const o = bt.test.only;',
      'const bt = await import("./local"); const o = bt["test"].only;',
      'const s = "const o = (test).only; o(\\"x\\", () => {});";',
      '// const o = (test).only;\ntest("x", () => {});',
      'function wrap(_ns: unknown) { return { test: { only: false } }; } const enabled = wrap(await import("bun:test")).test.only;',
    ]) {
      expect(hasFocusedOrSkippedTest(control), control).toBe(false);
    }
  });

  test("postfix ++/-- before division does not mask later code as a regex", () => {
    expect(
      hasFocusedOrSkippedTest('let n = 4; const rate = n++ / 2; test.only("x", () => {}); // tail'),
    ).toBe(true);
    expect(
      hasFocusedOrSkippedTest('let n = 4; const rate = n-- / 2; test.only("x", () => {}); // tail'),
    ).toBe(true);
    expect(hasEmptyCatch("let n = 4; const rate = n++ / 2; try { g(); } catch {} // tail")).toBe(
      true,
    );
    expect(hasFocusedOrSkippedTest('const re = /test\\.only\\(/; const x = 1 / 2;')).toBe(false);
  });
});

describe("lint hasEmptyCatch", () => {
  test("flags empty, comment, semicolon, void and parenthesized noop bodies", () => {
    expect(hasEmptyCatch("try { f(); } catch { /* swallow */ }")).toBe(true);
    expect(hasEmptyCatch("try { f(); } catch {;}")).toBe(true);
    expect(hasEmptyCatch("try { f(); } catch { // swallow\n}")).toBe(true);
    expect(hasEmptyCatch("try { f(); } catch (e) { void e; }")).toBe(true);
    expect(hasEmptyCatch("try { f(); } catch { void 0; }")).toBe(true);
    expect(hasEmptyCatch("try { f(); } catch {}")).toBe(true);
    expect(hasEmptyCatch("try { x(); } catch { (void 0); }")).toBe(true);
    expect(hasEmptyCatch("try { x(); } catch { ({}); }")).toBe(true);
    expect(hasEmptyCatch("try { x(); } catch { ((void 0)); }")).toBe(true);
    expect(hasEmptyCatch("p.catch(() => (void 0));")).toBe(true);
    expect(hasEmptyCatch("p.catch(() => { (void 0); });")).toBe(true);
    expect(hasEmptyCatch("p.catch(() => {});")).toBe(true);
    expect(hasEmptyCatch("p.catch(() => { /* swallow */ });")).toBe(true);
    expect(hasEmptyCatch("p.catch(() => {;});")).toBe(true);
    expect(hasEmptyCatch("p.catch(() => void 0);")).toBe(true);
    expect(hasEmptyCatch("p.catch(function () {});")).toBe(true);
    expect(hasEmptyCatch('p["catch"](() => {});')).toBe(true);
  });

  test("flags whitespace, comment, optional, parenthesized and computed promise handlers (#775)", () => {
    for (const snippet of [
      "p. catch(() => {});",
      "p.\ncatch(() => {});",
      "p./*x*/catch(() => {});",
      "p.catch((() => {}));",
      "p.catch((function () {}));",
      "const noop = () => {}; p.catch((noop));",
      "p.then(ok, (() => {}));",
      "p.catch?.(() => {});",
      "p.then?.(ok, () => {});",
      'p?.["catch"]?.(() => {});',
      'p["cat" + "ch"](() => {});',
      'p["th" + "en"](ok, () => {});',
      "p . then(() => 1, () => {});",
      "p . catch(() => {});",
    ]) {
      expect(hasEmptyCatch(snippet), snippet).toBe(true);
    }
  });

  test("flags pure-expression promise handlers and two-arg then rejection swallows (#450)", () => {
    for (const snippet of [
      "p.catch(() => null);",
      "p.catch(() => false);",
      "p.catch(() => 0);",
      "p.catch(() => 42);",
      "p.catch(() => -1);",
      "p.catch(() => x);",
      "p.catch(() => x.y);",
      "p.catch(() => undefined);",
      "p.catch(() => ({}));",
      "p.catch(() => []);",
      "p.catch(() => ({ a: 1, b: x }));",
      "p.catch(() => [null, 2]);",
      'p.catch(() => "");',
      "p.catch(async () => null);",
      "p?.catch(() => null);",
      'p["catch"](() => null);',
      "p.then(ok, () => {});",
      "p.then(ok, () => null);",
      "p.then(ok, () => undefined);",
      "p.then(ok, function () {});",
      'p["then"](ok, () => {});',
      "p?.then(ok, () => {});",
    ]) {
      expect(hasEmptyCatch(snippet), snippet).toBe(true);
    }
    for (const snippet of [
      "p.then(() => true);",
      "p.then(() => false);",
      "sleepMs(5).then(() => false);",
      "p.then(ok, onError);",
      "p.catch(() => recover());",
      "p.catch((e) => recover(e));",
      "p.catch((e) => { notes.push(e); });",
      "p.then(ok, (e) => { record(e); });",
      "p.catch(() => obj.method());",
      "p.catch(() => ({ value: compute() }));",
      "p.catch(() => { return fallback; });",
      "p.then(ok, () => { return null; });",
    ]) {
      expect(hasEmptyCatch(snippet), snippet).toBe(false);
    }
  });

  test("flags noop-call bodies, wrappers, bindings and scoped declarations (#666/#669/#488)", () => {
    for (const snippet of [
      "function swallow() {} try { f(); } catch { swallow(); }",
      "const swallow = () => {}; try { f(); } catch { swallow(); }",
      "function swallow(e) {} try { f(); } catch (e) { swallow(e); }",
      "function swallow() {} try { f(); } catch { void swallow(); }",
      "function swallow() {} try { f(); } catch { { swallow(); } }",
      "function swallow() {} try { f(); } catch { swallow?.(); }",
      "function inner() {} function outer() { inner(); } try { f(); } catch { outer(); }",
      "function swallow() {} p.catch(() => swallow());",
      "function swallow() {} p.catch(() => { swallow(); });",
      "function swallow() {} p.catch(function () { swallow(); });",
      "function swallow() {} p.then(ok, () => swallow());",
      "const swallow = () => {}; p.catch(() => swallow());",
      "const noop = () => {}; p.catch(noop);",
      "const swallow = () => { /* x */ }; p.catch(swallow);",
      "function swallow() {} p.catch(swallow);",
      "const a = () => {}; const b = a; p.catch(b);",
      "const h = async () => void 0; p.catch(h);",
      "const h = () => {}; p.then(() => 1, h);",
      'const h = () => {}; p["catch"](h);',
      'const h = () => {}; p["then"](() => 1, h);',
      "function a(p) { function h() {} p.catch(h); }\nfunction b(p) { function h() {} p.catch(h); }",
      "function h() {}\nfunction use(p) { const handler = () => h(); p.catch(handler); }",
    ]) {
      expect(hasEmptyCatch(snippet), snippet).toBe(true);
    }
    for (const snippet of [
      "try { f(); } catch { recover(); }",
      "p.catch(() => recover());",
      "function swallow() {} try { f(); } catch { obj.swallow(); }",
      "function swallow() {} try { f(); } catch { swallow(recover()); }",
      "function swallow() {} try { f(); } catch { swallow(); recover(); }",
      "const h = () => recover(); try { f(); } catch { h(); }",
      "function swallow() {} swallow = recover; try { f(); } catch { swallow(); }",
      'import { swallow } from "./x.js";\ntry { f(); } catch { swallow(); }',
      "const h = () => recover(); p.catch(h);",
      "function h() { recover(); } p.catch(h);",
      "p.catch(importedHandler);",
      "p.catch(obj.noop);",
      "const h = () => recover(); p.then(() => 1, h);",
      "const h = () => {}; p.then(h);",
      "const h = () => {}; function run(p, h) { p.catch(h); }",
      "const h = () => {}; { const h = () => recover(); p.catch(h); }",
      "const h = () => {}; { class h {} p.catch(h); }",
      "const h = () => {}; { const x = 1, h = () => recover(); p.catch(h); }",
      "function h() {}\nfunction use(p, h) { const handler = () => h(); p.catch(handler); }",
      "try { x(); } catch { (recover()); }",
      "p.catch(() => (void recover()));",
      "p.catch(() => ({ value: compute() }));",
      "try { x(); } catch { (count = 1); }",
    ]) {
      expect(hasEmptyCatch(snippet), snippet).toBe(false);
    }
    // Controls: unshadowed reference stays flagged.
    expect(hasEmptyCatch("const h = () => {}; function run(p) { p.catch(h); }")).toBe(true);
    expect(hasEmptyCatch("function h() {}\nfunction use(p) { const handler = () => h(); p.catch(handler); }")).toBe(true);
  });

  test("does not flag effectful catches, deliberate returns, updates or masked text", () => {
    for (const snippet of [
      "try { f(); } catch { return 1; }",
      "try { f(); } catch (e) { throw e; }",
      'try { f(); } catch (e) { fail("io"); }',
      "try { f(); } catch { count = undefined; }",
      "try { f(); } catch (e) { notes.push(String(e)); }",
      "p.catch(handler);",
      "p.catch(() => recover());",
      'const s = "catch{}";',
      "const s = `catch{}`;",
      "// catch{}\ntry { f(); } catch { return; }",
      "const catcher = 1;",
      "const h = () => ++failures; p.catch(h);",
      "const h = () => --failures; p.catch(h);",
      "p.catch(() => ++failures);",
      "p.catch(() => --failures);",
      "const h = () => failures++; p.catch(h);",
      "function recover(): {} { report(); return {}; } p.catch(recover);",
      "function recover(): { ok: boolean } { report(); return { ok: true }; } p.catch(recover);",
      "function f(){ report(); return {}; } p.catch(f);",
    ]) {
      expect(hasEmptyCatch(snippet), snippet).toBe(false);
    }
    for (const snippet of [
      "p.catch(() => -1);",
      "p.catch(() => +1);",
      "p.catch(() => !x);",
      "p.catch(() => ~1);",
      "function recover() {} p.catch(recover);",
      "function recover(): void {} p.catch(recover);",
      "function h(): {} {} p.catch(h);",
    ]) {
      expect(hasEmptyCatch(snippet), snippet).toBe(true);
    }
  });

  test("reports one offset per swallow site", () => {
    const text =
      "try { a(); } catch { /* x */ } try { b(); } catch (e) { throw e; } p.catch(() => {});";
    expect(findEmptyCatchOffsets(text)).toHaveLength(2);
  });
});

describe("lint hasExplicitAnyOrTsIgnore", () => {
  test("flags explicit any in type positions", () => {
    for (const snippet of [
      "const x: any = 1;",
      "const v = f() as any;",
      "type T = Array<any>;",
      "type R = Record<string, any>;",
      "function g(): any { return 1; }",
      "type U = string | any;",
      "type W<T extends any> = T;",
      "const y = <any>z;",
      "let x: readonly any[] = [];",
      "type K = keyof any;",
      "type C = Promise<readonly any[]>;",
      "const f = (...args: readonly any[]) => args;",
      "type Handler = () => any;",
      "type Handler2 = (x: number) => any;",
      "type F = (x: any) => void;",
      "type X = any;",
      "let x: any;",
      "function f(x: any) {}",
      "let x: any = 1;",
      "const y = 1 as any;",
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
      "type Box<T, U> = { y: T extends U ? never : any };",
      'type M<T> = { [K in keyof T]: K extends "a" ? never : any };',
      "type D = U extends V ? string | any : never;",
      "type U = `${string | any}`;",
      'function f(): `${any}` { return "x" as `${any}`; }',
      "interface J<T, U> { y: T extends U ? (any) : never }",
      "export type T = { [K in any]: 1 };",
      "export type T = { [K in any]: any };",
      "export interface I { [K in any]: 1 }",
      "export type T = { [K in string]: any };",
      "export type Bad = (x: any) => void;",
      "export type BadPair = [string, any];",
      "export type BadTuple = [any?];",
      "export type Cond<T> = T extends string ? any : never;",
      "export type Key = keyof any;",
    ]) {
      expect(hasExplicitAnyOrTsIgnore(snippet), snippet).toBe(true);
    }
  });

  test("flags @ts-ignore/@ts-nocheck/@ts-expect-error comment directives only", () => {
    for (const snippet of [
      "// @ts-ignore\nfoo();",
      "foo(); // @ts-ignore reason\nbar();",
      "/* @ts-nocheck */",
      "// @ts-expect-error\nexport const y: number = \"s\";",
      "/* @ts-expect-error */\nexport const y = 1;",
      "const y = 1; // @ts-expect-error reason",
      "// @ts-ignore\nfoo();",
      "/* @ts-ignore */\nfoo();",
      "/**\n * @ts-ignore\n */\nfoo();",
      "foo(); // @ts-ignore",
      "foo(); /* @ts-ignore */",
      "// @ts-expect-error\nfoo();",
    ]) {
      expect(hasExplicitAnyOrTsIgnore(snippet), snippet).toBe(true);
    }
    for (const snippet of [
      "// any old thing\nconst x = 1;",
      'const s = "any";',
      'const s = "@ts-ignore";',
      "const anything = manyThings();",
      "obj.any();",
      "const any = 1;",
      "type Cfg = { any: string };",
      'const text = "// @ts-ignore";',
      "const text = '// @ts-ignore';",
      "const text = `// @ts-ignore`;",
      'const s = "/* @ts-ignore */";',
      'const s = "* @ts-ignore";',
      'const s = "readonly any";',
      "export type Callback = (any: string) => void;",
      "export type Pair = [any: string];",
      "export type Opt = (any?: string) => void;",
      "export type Both = ((any: string) => void) | [any: string];",
      "const any = 1; const f = x => x;",
      "const any = 1; const f = x => any;",
      "const any = 1; const f = (x) => any;",
      "const any = 1; const value = any;",
      "declare function fn(a: number, b: number): void; const any = 1; fn(0, any);",
      "const s = `${any}`;",
      "const s = `${obj.any}`;",
      "const o = { any: 1 };",
      "const x = flag ? any : 0;",
      "function g(flag: boolean, any: number) { return flag ? any : 0; }",
      'declare const any: "x"; type T = `${typeof any}`;',
      "function g2(a: T, any?: U) { return a as unknown as U; }",
      "type T = A extends B ? string : never;",
      "type T = `${string}`;",
      "export function f(any: object): boolean { return 'k' in any; }",
      "export function g(any: object): void { for (const k in any) void k; }",
      "export type T = { [K in string]: 1 };",
    ]) {
      expect(hasExplicitAnyOrTsIgnore(snippet), snippet).toBe(false);
    }
  });
});

describe("lint machine-local paths", () => {
  const bs = String.fromCharCode(92);
  const winAlice = "C:" + bs + "Users" + bs + "alice" + bs + "x.txt";
  const winLower = "c:" + bs + "users" + bs + "bob" + bs + "x";
  const winFwd = "D:" + "/Us" + "ers/alice/x";
  const winEscaped = "C:" + bs + bs + "Users" + bs + bs + "alice" + bs + bs + "x";
  const localhostHome = "file://local" + "host/ho" + "me/bob/x";
  const localhostUsers = "file://local" + "host/Us" + "ers/bob/x";
  const backslashHome = "/ho" + "me" + bs + "alice" + bs + "x";
  const leadingBackslash = bs + "ho" + "me" + bs + "alice" + bs + "x";

  test("flags home/Users paths including Windows, file://localhost, .local and case variants", () => {
    expect(hasMachineLocalPath(`see ${HOME_JOHN} for the binary`)).toBe(true);
    expect(hasMachineLocalPath(USERS_ALICE)).toBe(true);
    expect(hasMachineLocalPath("file://" + HOME_JOHN)).toBe(true);
    expect(hasMachineLocalPath("file:///" + "root/.cache/x")).toBe(true);
    expect(findMachineLocalPathOffsets(`a ${HOME_JOHN} b ${USERS_ALICE}`)).toHaveLength(2);
    expect(findMachineLocalPathOffsets("file://" + HOME_JOHN)).toHaveLength(1);
    expect(hasMachineLocalPath(winAlice)).toBe(true);
    expect(hasMachineLocalPath(winLower)).toBe(true);
    expect(hasMachineLocalPath(winFwd)).toBe(true);
    expect(hasMachineLocalPath(winEscaped)).toBe(true);
    expect(findMachineLocalPathOffsets(winAlice)).toHaveLength(1);
    expect(hasMachineLocalPath(localhostHome)).toBe(true);
    expect(hasMachineLocalPath(localhostUsers)).toBe(true);
    expect(findMachineLocalPathOffsets(localhostHome)).toHaveLength(1);
    expect(findMachineLocalPathOffsets(localhostUsers)).toHaveLength(1);
    expect(hasMachineLocalPath(backslashHome)).toBe(true);
    expect(hasMachineLocalPath(leadingBackslash)).toBe(true);
    expect(findMachineLocalPathOffsets(backslashHome)).toHaveLength(1);
    // #1197 case-variant file:/// roots and separator-preceded drive roots.
    for (const sample of [
      `file:///${"us" + "ers"}/example/project`,
      `file:///c:/${"us" + "ers"}/example/project`,
      `file:///C:/${"US" + "ERS"}/example/project`,
      "\\\\?\\c:\\" + "us" + "ers" + "\\example\\project",
    ]) {
      expect(hasMachineLocalPath(sample), sample).toBe(true);
      expect(findMachineLocalPathOffsets(sample).length, sample).toBeGreaterThan(0);
    }
    expect(findMachineLocalPathOffsets("file:///" + "Us" + "ers/example/project")).toEqual([0]);
  });

  test("does not flag placeholders, bare roots, tilde, relative or URL paths", () => {
    for (const allowed of [
      "/ho" + "me/<user>/x",
      "/ho" + "me/",
      "~/.local/bin/agy",
      "docs/GROUND_TRUTH.md and src/core/index.ts",
      "file:///etc/passwd",
      "relative/home/john is not rooted",
      "C:" + bs + "Users" + bs + "<user>" + bs + "x",
      "C:" + bs + "Users",
      "C:" + bs + "Users" + bs,
      "file://local" + "host/etc/passwd",
      "file://local" + "host/ho" + "me/<user>/x",
      "/ho" + "me" + bs + "<user>" + bs + "x",
      "relative" + bs + "ho" + "me" + bs + "alice",
      "https://example.com" + "/Us" + "ers/alice/page",
      "note C: Users" + bs + "alice went home",
    ]) {
      expect(hasMachineLocalPath(allowed), allowed).toBe(false);
    }
  });

  test("shipped files carry no machine-local paths", () => {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as {
      files?: string[];
    };
    const offenders: string[] = [];
    const check = (rel: string): void => {
      if (rel.startsWith("dist/")) return;
      const abs = join(REPO_ROOT, rel);
      let text: string;
      try {
        text = readFileSync(abs, "utf8");
      } catch {
        return;
      }
      if (hasMachineLocalPath(text)) offenders.push(rel);
    };
    check("package.json");
    for (const rel of pkg.files ?? []) check(rel);
    expect(offenders).toEqual([]);
  });
});

describe("lint maskNonCode", () => {
  test("blanks string contents but preserves length and delimiters", () => {
    const text = 'const s = "a.b"; // tail\nx();';
    const masked = maskNonCode(text);
    expect(masked.length).toBe(text.length);
    expect(masked).toContain('"');
    expect(masked).not.toContain("a.b");
    expect(masked).not.toContain("tail");
    expect(masked).toContain("x()");
  });

  test("handles regex literals and template interpolations", () => {
    const text = "const r = /a+b/g; const t = `v=${f()}`; try { g(); } catch { /* x */ }";
    expect(hasEmptyCatch(text)).toBe(true);
  });
});

describe("lint CLI fixture gates", () => {
  const cleanTest = [
    'import { test } from "bun:test";',
    'test("clean", () => {});',
    "",
  ].join("\n");

  test("focused/skipped gate: exits 1 and reports planted forms; clean fixture exits 0", () => {
    const basic = [
      'import { test } from "bun:test";',
      'test.' + 'skip("planted", () => {});',
      "",
    ].join("\n");
    const basicRun = runLintFixture({ files: [] }, (root) => {
      writeFixture(root, "tests/violation.test.ts", basic);
    });
    expect(basicRun.status).toBe(1);
    expect(basicRun.stderr).toContain("tests/violation.test.ts");
    expect(basicRun.stderr).toContain("focused/skipped test");

    const header = 'import { test, describe, it } from "bun:test";\n';
    const cases: Array<[string, string]> = [
      ["alias", header + 'const o = test.only;\no("planted", () => {});\n'],
      ["destructured", header + 'const { only } = test;\nonly("planted", () => {});\n'],
      ["computed", header + 'test["sk" + "ip"]("planted", () => {});\n'],
      ["xtest alias", 'import { xtest as skipMe } from "bun:test";\nskipMe("x", () => {});\n'],
      ["parenthesized", header + 'const o = (test).only;\no("focused", () => {});\n'],
      ["conditional", header + 'const t = cond ? other : test;\nconst o = t.only;\no("focused", () => {});\n'],
      ["dynamic import", 'const bt = await import("bun:test");\nconst o = bt.test.only;\no("focused", () => {});\n'],
    ];
    for (const [label, src] of cases) {
      const run = runLintFixture({ files: [] }, (root) => {
        writeFixture(root, "tests/p3-focus-cli.test.ts", src);
      });
      expect(run.status, `${label}: ${run.stderr}`).toBe(1);
      expect(run.stderr, label).toContain("tests/p3-focus-cli.test.ts");
      expect(run.stderr, label).toContain("focused/skipped test");
    }

    const clean = runLintFixture({ files: [] }, (root) => {
      writeFixture(
        root,
        "tests/clean.test.ts",
        header +
          'const s = "const o = test.only; o(\\"x\\", () => {});";\n' +
          "const cfg = { only: 1, skip: 2 };\n" +
          "const a = cfg.only;\n" +
          "const b = cfg.skip;\n" +
          'test("clean", () => {});\n',
      );
      writeFixture(
        root,
        "tests/non-test-alias.test.ts",
        'import { xtest as helper } from "./local";\nhelper("not a test", () => {});\n',
      );
    });
    expect(clean.status).toBe(0);
    expect(clean.stdout).toContain("lint: ok");
    expect(clean.stderr).toBe("");
  });

  test("empty-catch gate: exits 1 for src noop-call and promise-handler swallows", () => {
    const noop = runLintFixture({ files: [] }, (root) => {
      writeFixture(
        root,
        "src/p3.ts",
        "function swallow() {}\nexport function f(): void { try { g(); } catch { swallow(); } }\n",
      );
    });
    expect(noop.status).toBe(1);
    expect(noop.stderr).toContain("src/p3.ts");
    expect(noop.stderr).toContain("empty catch");

    const promise = runLintFixture({ files: [] }, (root) => {
      writeFixture(
        root,
        "src/c.ts",
        [
          "export function f(p: Promise<unknown>): void {",
          "  p. catch(() => {});",
          "  p.",
          "  catch(() => {});",
          "  p./*x*/catch(() => {});",
          "  p.catch((() => {}));",
          "  p.then(ok, (() => {}));",
          "  p.catch?.(() => {});",
          "  p.then?.(ok, () => {});",
          '  p["cat" + "ch"](() => {});',
          '  p["th" + "en"](ok, () => {});',
          "  p . then(() => 1, () => {});",
          "}",
          "",
        ].join("\n"),
      );
    });
    expect(promise.status, `stdout=${promise.stdout} stderr=${promise.stderr}`).toBe(1);
    expect(promise.stderr).toContain("src/c.ts");
    expect(promise.stderr).toContain("empty catch");
  });

  test("explicit-any/suppression gate exits 1 for src type bypasses and comment directives", () => {
    const run = runLintFixture({ files: [] }, (root) => {
      writeFixture(
        root,
        "src/x.ts",
        "export function f<T, U>(x: T extends U ? any : never) { return x; }\n",
      );
      writeFixture(root, "src/y.ts", '// @ts-expect-error\nexport const y: number = "s";\n');
      writeFixture(root, "src/ok.ts", "const any = 1;\nexport const ok = any;\n");
    });
    expect(run.status, `stdout=${run.stdout} stderr=${run.stderr}`).toBe(1);
    expect(run.stderr).toContain("src/x.ts");
    expect(run.stderr).toContain("explicit any");
    expect(run.stderr).toContain("src/y.ts");
    expect(run.stderr).not.toContain("src/ok.ts");
  });

  test("symlinked dirs: escape/broken/file links fail, contained violations flagged, cycles terminate", () => {
    const violation = 'import { test } from "bun:test";\ntest.' + 'only("p", () => {});\n';

    const escaping = runLintFixture({ files: [] }, (root) => {
      const outside = join(root, "outside-evil");
      mkdirSync(outside, { recursive: true });
      writeFileSync(join(outside, "evil.test.ts"), violation);
      writeFixture(root, "tests/clean.test.ts", cleanTest);
      symlinkSync(outside, join(root, "tests", "linkdir"), "dir");
    });
    expect(escaping.status).toBe(1);
    expect(escaping.stderr).toContain("tests/linkdir");
    expect(escaping.stderr).toContain("symlink");

    const contained = runLintFixture({ files: [] }, (root) => {
      writeFixture(root, "tests/realinner/evil.test.ts", violation);
      symlinkSync(join(root, "tests", "realinner"), join(root, "tests", "linkdir"), "dir");
    });
    expect(contained.status).toBe(1);
    expect(contained.stderr).toContain("evil.test.ts");

    const cycle = runLintFixture({ files: [] }, (root) => {
      writeFixture(root, "tests/clean.test.ts", cleanTest);
      symlinkSync(join(root, "tests"), join(root, "tests", "loop"), "dir");
    });
    expect(cycle.status).toBe(0);
    expect(cycle.stdout).toContain("lint: ok");

    const broken = runLintFixture({ files: [] }, (root) => {
      writeFixture(root, "tests/clean.test.ts", cleanTest);
      symlinkSync(join(root, "missing-target"), join(root, "tests", "brokenlink"), "dir");
    });
    expect(broken.status).toBe(1);
    expect(broken.stderr).toContain("tests/brokenlink");
    expect(broken.stderr).toContain("symlink");

    const escapedFile = runLintFixture({ files: [] }, (root) => {
      const outsideFile = join(root, "outside-clean.ts");
      writeFileSync(outsideFile, "export const x = 1;\n");
      writeFixture(root, "tests/clean.test.ts", cleanTest);
      symlinkSync(outsideFile, join(root, "tests", "linkfile.ts"), "file");
    });
    expect(escapedFile.status).toBe(1);
    expect(escapedFile.stderr).toContain("tests/linkfile.ts");
    expect(escapedFile.stderr).toContain("symlink");
  });

  test("LOCAL-PATHS shipped-file forms and package.json always-scanned dedup", () => {
    const winAlice = "C:" + String.fromCharCode(92) + "Users" + String.fromCharCode(92) + "alice" + String.fromCharCode(92) + "x.txt";
    const localhostHome = "file://local" + "host/ho" + "me/bob/x";
    const readmeRun = runLintFixture({ files: ["README.md"] }, (root) => {
      writeFixture(root, "README.md", `# fixture\nsee ${winAlice} and ${localhostHome}\n`);
    });
    expect(readmeRun.status).toBe(1);
    expect(readmeRun.stderr).toContain("README.md");
    expect(readmeRun.stderr).toContain("machine-local path in shipped file");

    const omitted = runLintFixture(
      { name: "fixture", files: [], repository: { url: `file://${LOCAL_SECRET}` } },
      () => {},
    );
    expect(omitted.status).toBe(1);
    expect(omitted.stderr).toContain("package.json:");
    expect(omitted.stderr).toContain("machine-local path in shipped file");

    const listed = runLintFixture(
      { name: "fixture", files: ["package.json"], repository: { url: `file://${LOCAL_SECRET}` } },
      () => {},
    );
    expect(listed.status).toBe(1);
    const matches = listed.stderr
      .split(/\r?\n/)
      .filter((line) => line.startsWith("package.json:") && line.includes("machine-local path"));
    expect(matches).toHaveLength(1);

    const variant = runLintFixture(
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
    expect(variant.status, `stderr=${variant.stderr}`).toBe(1);
    expect(variant.stderr).toContain("docs/b.md:1:");
  });

  test("LOCAL-PATHS files semantics: absent/non-array, always-packed files, globs, negations, main/bin, fail-closed", () => {
    const absent = runLintFixture({ name: "fixture", version: "1.0.0" }, (root) => {
      writeFixture(root, "README.md", `leak ${LOCAL_SECRET}\n`);
      writeFixture(root, "notes.txt", `leak ${LOCAL_SECRET}\n`);
    });
    expect(absent.status).toBe(1);
    expect(absent.stderr).toContain("README.md");
    expect(absent.stderr).toContain("notes.txt");

    const alwaysPacked = runLintFixture(
      { name: "fixture", version: "1.0.0", files: [] },
      (root) => {
        writeFixture(root, "README.md", `leak ${LOCAL_SECRET}\n`);
        writeFixture(root, "LICENSE", `leak ${LOCAL_SECRET}\n`);
      },
    );
    expect(alwaysPacked.status).toBe(1);
    expect(alwaysPacked.stderr).toContain("README.md");
    expect(alwaysPacked.stderr).toContain("LICENSE");

    for (const files of ["docs", {}, 42, null]) {
      const run = runLintFixture(
        { name: "fixture", version: "1.0.0", files },
        (root) => {
          writeFixture(root, "README.md", `leak ${LOCAL_SECRET}\n`);
          writeFixture(root, "notes.md", `leak ${LOCAL_SECRET}\n`);
        },
      );
      expect(run.status, `files=${JSON.stringify(files)}`).toBe(1);
      expect(run.stderr, `files=${JSON.stringify(files)}`).toContain("README.md");
    }

    const cleanAlways = runLintFixture(
      { name: "fixture", version: "1.0.0", files: [] },
      (root) => {
        writeFixture(root, "README.md", "# clean\n");
        writeFixture(root, "LICENSE", "MIT\n");
      },
    );
    expect(cleanAlways.status, `stderr=${cleanAlways.stderr}`).toBe(0);

    const glob = runLintFixture(
      { name: "x", version: "1.0.0", files: ["docs/*.md"] },
      (root) => {
        writeFixture(root, "docs/guide.md", `leak ${LOCAL_SECRET}\n`);
        writeFixture(root, "docs/other.txt", `leak ${LOCAL_SECRET}\n`);
      },
    );
    expect(glob.status).toBe(1);
    expect(glob.stderr).toContain("docs/guide.md");
    expect(glob.stderr).not.toContain("docs/other.txt");

    const recursive = runLintFixture(
      { name: "x", version: "1.0.0", files: ["docs/**/*.md"] },
      (root) => {
        writeFixture(root, "docs/top.md", "clean\n");
        writeFixture(root, "docs/sub/nested.md", `leak ${LOCAL_SECRET}\n`);
      },
    );
    expect(recursive.status).toBe(1);
    expect(recursive.stderr).toContain("docs/sub/nested.md");

    for (const files of [
      ["docs", "!docs/local.md"],
      ["!docs/local.md", "docs"],
    ]) {
      const negated = runLintFixture(
        { name: "x", version: "1.0.0", files },
        (root) => {
          writeFixture(root, "docs/local.md", `leak ${LOCAL_SECRET}\n`);
          writeFixture(root, "docs/public.md", "clean\n");
        },
      );
      expect(negated.status, `files=${JSON.stringify(files)} stderr=${negated.stderr}`).toBe(0);
      expect(negated.stderr).toBe("");
    }

    const unreadable = runLintFixture(
      { name: "x", version: "1.0.0", files: ["*.txt"] },
      (root) => {
        symlinkSync("missing-secret-target", join(root, "secret.txt"));
      },
    );
    expect(unreadable.status).toBe(1);
    expect(unreadable.stderr).toContain("secret.txt");
    expect(unreadable.stderr).toContain("unreadable shipped file for LOCAL-PATHS leg (fail-closed)");

    const missing = runLintFixture(
      { name: "x", version: "1.0.0", files: ["missing.txt"] },
      () => {},
    );
    expect(missing.status, `stderr=${missing.stderr}`).toBe(0);

    const mainBin = runLintFixture(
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
    expect(mainBin.status, `stderr=${mainBin.stderr}`).toBe(1);
    expect(mainBin.stderr).toContain("entry/leak.js:");
    expect(mainBin.stderr).toContain("cli/leak.js:");

    const stringBin = runLintFixture(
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
    expect(stringBin.status, `stderr=${stringBin.stderr}`).toBe(1);
    expect(stringBin.stderr).toContain("bin/tool.js:");

    const cleanEntries = runLintFixture(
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
    expect(cleanEntries.status, `stderr=${cleanEntries.stderr}`).toBe(0);
  });

  test("src-only gates normalize Windows path separators (#1067)", () => {
    const winRel = win32.relative("C:\\repo", "C:\\repo\\src\\x.ts");
    expect(winRel).toBe("src\\x.ts");
    expect(normalizeRelativePath(winRel, "\\")).toBe("src/x.ts");
    expect(isSrcRelativePath(winRel, "\\")).toBe(true);
    expect(isSrcRelativePath("tests\\x.ts", "\\")).toBe(false);
    expect(isSrcRelativePath("src-evil\\x.ts", "\\")).toBe(false);
    expect(isSrcRelativePath("src/x.ts", "/")).toBe(true);
  });
});

function extractNoLocalPathsJob(lefthook: string): { pattern: string; script: string } {
  const lines = lefthook.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === "- name: no-local-paths");
  if (start === -1) throw new Error("lefthook.yml missing no-local-paths job");
  let end = lines.length;
  let runIndex = -1;
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (/^\s*- name:/.test(line)) {
      end = i;
      break;
    }
    if (/^\s*run:\s*\|\s*$/.test(line)) runIndex = i;
  }
  const block = lines.slice(start, end).join("\n");
  const pattern = /^\s*PATTERN='([^']*)'\s*(?:#.*)?$/m.exec(block)?.[1] ?? "";
  if (runIndex === -1) throw new Error("no-local-paths job missing run: | block");
  const runIndent = (lines[runIndex] ?? "").match(/^ */)?.[0].length ?? 0;
  const bodyLines: string[] = [];
  for (let i = runIndex + 1; i < end; i += 1) {
    const line = lines[i] ?? "";
    if (line.trim() === "") {
      bodyLines.push("");
      continue;
    }
    const indent = line.match(/^ */)?.[0].length ?? 0;
    if (indent <= runIndent) break;
    bodyLines.push(line);
  }
  while (bodyLines.length > 0 && (bodyLines[bodyLines.length - 1] ?? "").trim() === "") {
    bodyLines.pop();
  }
  const indents = bodyLines
    .filter((line) => line.trim() !== "")
    .map((line) => line.match(/^ */)?.[0].length ?? 0);
  const baseIndent = indents.length > 0 ? Math.min(...indents) : 0;
  return {
    pattern,
    script: bodyLines
      .map((line) => (line.trim() === "" ? "" : line.slice(baseIndent)))
      .join("\n"),
  };
}

describe("lefthook no-local-paths machine guard", () => {
  test("pattern matches concrete home paths and rejects placeholders/fixtures", () => {
    const lefthook = readFileSync(join(REPO_ROOT, "lefthook.yml"), "utf8");
    const { pattern } = extractNoLocalPathsJob(lefthook);
    expect(pattern).not.toBe("");

    const homeRoot = "/ho" + "me/";
    const usersRoot = "/Us" + "ers/";
    const alice = "alice";
    const specimens: Array<{ text: string; matches: boolean }> = [
      { text: homeRoot + alice, matches: true },
      { text: homeRoot + alice + "/foo", matches: true },
      { text: usersRoot + alice, matches: true },
      { text: "HOME=" + homeRoot + alice, matches: true },
      { text: "file://" + homeRoot + alice, matches: true },
      { text: homeRoot + ".alice/foo", matches: true },
      { text: homeRoot + ".config/oc", matches: true },
      { text: usersRoot + ".alice/foo", matches: true },
      { text: homeRoot + "x/.config/opencode/opencode.json", matches: false },
      { text: homeRoot + "<user>/x", matches: false },
      { text: usersRoot + "...", matches: false },
      { text: homeRoot, matches: false },
      { text: "clean document with no local paths", matches: false },
    ];

    const dir = mkdtempSync(join(tmpdir(), "teamwork-lefthook-pattern-"));
    try {
      const git = (args: string[]) => spawnSync("git", args, { cwd: dir, encoding: "utf8" });
      expect(git(["init", "-q"]).status).toBe(0);
      const names = specimens.map((_, index) => `specimen-${index}.txt`);
      for (let i = 0; i < specimens.length; i += 1) {
        writeFileSync(join(dir, names[i] as string), `${specimens[i]?.text ?? ""}\n`);
      }
      expect(git(["add", "--", ...names]).status).toBe(0);
      const grep = spawnSync("git", ["grep", "--cached", "-nIE", pattern, "--", ...names], {
        cwd: dir,
        encoding: "utf8",
      });
      expect(grep.status === 0 || grep.status === 1, String(grep.stderr ?? "")).toBe(true);
      const matched = new Set<string>();
      for (const line of (grep.stdout ?? "").split("\n")) {
        const file = line.split(":")[0] ?? "";
        if (file !== "") matched.add(file);
      }
      const expected = new Set(
        specimens.flatMap((specimen, index) => (specimen.matches ? [`specimen-${index}.txt`] : [])),
      );
      expect(matched).toEqual(expected);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("hook job rejects a mixed fixture/real-path line but accepts fixture-only text", () => {
    const lefthook = readFileSync(join(REPO_ROOT, "lefthook.yml"), "utf8");
    const { script } = extractNoLocalPathsJob(lefthook);
    expect(script).toContain("{staged_files}");
    expect(script).toContain("Machine-local paths found");

    const fixture = '"' + "/ho" + 'me/x/.config/opencode/opencode.json"';
    const realHome = "/ho" + "me/alice/Projects/repo";
    const dir = mkdtempSync(join(tmpdir(), "teamwork-lefthook-job-"));
    try {
      const git = (args: string[]) => spawnSync("git", args, { cwd: dir, encoding: "utf8" });
      expect(git(["init", "-q"]).status).toBe(0);
      const fixtureOnly = "fixture-only.ts";
      const mixed = "mixed.ts";
      writeFileSync(join(dir, fixtureOnly), `const p = ${fixture};\n`);
      writeFileSync(
        join(dir, mixed),
        `const fixture = ${fixture}; const real = "${realHome}";\n`,
      );
      expect(git(["add", "--", fixtureOnly, mixed]).status).toBe(0);
      const runJob = (file: string) =>
        spawnSync("bash", ["-c", script.replaceAll("{staged_files}", file)], {
          cwd: dir,
          encoding: "utf8",
        });
      const clean = runJob(fixtureOnly);
      expect(
        clean.status,
        `fixture-only must pass: ${String(clean.stdout ?? "")}${String(clean.stderr ?? "")}`,
      ).toBe(0);
      const bad = runJob(mixed);
      const output = `${bad.stdout ?? ""}${bad.stderr ?? ""}`;
      expect(bad.status, `mixed must fail: ${output}`).toBe(1);
      expect(output).toContain(mixed);
      expect(output).toContain("Machine-local paths");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("repo hygiene guard configs", () => {
  test("typos config allows the shell-regex guard token, hook keeps it and hygiene runs typos", () => {
    const guardToken = "b" + "a";
    const typosToml = readFileSync(join(REPO_ROOT, "typos.toml"), "utf8");
    const allowed =
      new RegExp(`^\\s*${guardToken}\\s*=\\s*["']${guardToken}["']\\s*$`, "m").test(typosToml) ||
      new RegExp(`type\\.(?:sh|bash|shell)\\b[\\s\\S]*?${guardToken}\\s*=\\s*["']${guardToken}["']`, "i").test(
        typosToml,
      );
    expect(allowed).toBe(true);
    const hook = readFileSync(join(REPO_ROOT, ".claude", "hooks", "pre-bash-guard.sh"), "utf8");
    expect(hook).toContain("(" + "b" + "a|z|d" + "a)?sh");
    const hygiene = readFileSync(join(REPO_ROOT, ".github", "workflows", "hygiene.yml"), "utf8");
    expect(/^\s*check_typos:\s*true\s*(?:#.*)?$/m.test(hygiene)).toBe(true);
  });
});
