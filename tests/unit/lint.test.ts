import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  findEmptyCatchOffsets,
  findMachineLocalPathOffsets,
  hasEmptyCatch,
  hasExplicitAnyOrTsIgnore,
  hasFocusedOrSkippedTest,
  hasMachineLocalPath,
  maskNonCode,
} from "../../scripts/lint.mjs";

// NOTE: the violating snippets below live inside string literals in this
// file. scripts/lint.mjs masks string contents when scanning tests/, so
// these specimens must not (and do not) trip the lint gate itself.

describe("lint hasEmptyCatch (#158/#170/#194)", () => {
  test("flags comment-only, semicolon-only and void bodies", () => {
    expect(hasEmptyCatch("try { f(); } catch { /* swallow */ }")).toBe(true);
    expect(hasEmptyCatch("try { f(); } catch {;}")).toBe(true);
    expect(hasEmptyCatch("try { f(); } catch { // swallow\n}")).toBe(true);
    expect(hasEmptyCatch("try { f(); } catch (e) { void e; }")).toBe(true);
    expect(hasEmptyCatch("try { f(); } catch { void 0; }")).toBe(true);
    expect(hasEmptyCatch("try { f(); } catch {}")).toBe(true);
  });

  test("flags empty promise handlers", () => {
    expect(hasEmptyCatch("p.catch(() => {});")).toBe(true);
    expect(hasEmptyCatch("p.catch(() => { /* swallow */ });")).toBe(true);
    expect(hasEmptyCatch("p.catch(() => {;});")).toBe(true);
    expect(hasEmptyCatch("p.catch(() => void 0);")).toBe(true);
    expect(hasEmptyCatch("p.catch(function () {});")).toBe(true);
    expect(hasEmptyCatch('p["catch"](() => {});')).toBe(true);
  });

  test("flags identifier handlers bound to a same-file noop (#280)", () => {
    expect(hasEmptyCatch("const noop = () => {}; p.catch(noop);")).toBe(true);
    expect(hasEmptyCatch("const swallow = () => { /* x */ }; p.catch(swallow);")).toBe(true);
    expect(hasEmptyCatch("function swallow() {} p.catch(swallow);")).toBe(true);
    expect(hasEmptyCatch("const a = () => {}; const b = a; p.catch(b);")).toBe(true);
    expect(hasEmptyCatch("const h = async () => void 0; p.catch(h);")).toBe(true);
  });

  test("does not flag identifier handlers bound to effectful or unknown handlers (#280)", () => {
    expect(hasEmptyCatch("const h = () => recover(); p.catch(h);")).toBe(false);
    expect(hasEmptyCatch("function h() { recover(); } p.catch(h);")).toBe(false);
    // Imported/unknown identifiers and member handlers cannot be judged locally.
    expect(hasEmptyCatch("p.catch(importedHandler);")).toBe(false);
    expect(hasEmptyCatch("p.catch(obj.noop);")).toBe(false);
  });

  test("flags pure-expression promise handlers (#450: return-null/constant family)", () => {
    expect(hasEmptyCatch("p.catch(() => null);")).toBe(true);
    expect(hasEmptyCatch("p.catch(() => false);")).toBe(true);
    expect(hasEmptyCatch("p.catch(() => 0);")).toBe(true);
    expect(hasEmptyCatch("p.catch(() => 42);")).toBe(true);
    expect(hasEmptyCatch("p.catch(() => -1);")).toBe(true);
    expect(hasEmptyCatch("p.catch(() => x);")).toBe(true);
    expect(hasEmptyCatch("p.catch(() => x.y);")).toBe(true);
    expect(hasEmptyCatch("p.catch(() => undefined);")).toBe(true);
    expect(hasEmptyCatch("p.catch(() => ({}));")).toBe(true);
    expect(hasEmptyCatch("p.catch(() => []);")).toBe(true);
    expect(hasEmptyCatch("p.catch(() => ({ a: 1, b: x }));")).toBe(true);
    expect(hasEmptyCatch("p.catch(() => [null, 2]);")).toBe(true);
    expect(hasEmptyCatch('p.catch(() => "");')).toBe(true);
    expect(hasEmptyCatch("p.catch(async () => null);")).toBe(true);
    expect(hasEmptyCatch("p?.catch(() => null);")).toBe(true);
    expect(hasEmptyCatch('p["catch"](() => null);')).toBe(true);
  });

  test("flags two-arg .then rejection swallows (#450), all spellings", () => {
    expect(hasEmptyCatch("p.then(ok, () => {});")).toBe(true);
    expect(hasEmptyCatch("p.then(ok, () => null);")).toBe(true);
    expect(hasEmptyCatch("p.then(ok, () => undefined);")).toBe(true);
    expect(hasEmptyCatch("p.then(ok, function () {});")).toBe(true);
    expect(hasEmptyCatch('p["then"](ok, () => {});')).toBe(true);
    expect(hasEmptyCatch("p?.then(ok, () => {});")).toBe(true);
  });

  test("does not flag legitimate documented promise handlers (#450)", () => {
    // Resolution mapping is NOT a rejection handler (Promise.race tags).
    expect(hasEmptyCatch("p.then(() => true);")).toBe(false);
    expect(hasEmptyCatch("p.then(() => false);")).toBe(false);
    expect(hasEmptyCatch("sleepMs(5).then(() => false);")).toBe(false);
    // Named/identifier rejection handlers are not judged.
    expect(hasEmptyCatch("p.then(ok, onError);")).toBe(false);
    // Effectful handlers: calls, assignments, pushes.
    expect(hasEmptyCatch("p.catch(() => recover());")).toBe(false);
    expect(hasEmptyCatch("p.catch((e) => recover(e));")).toBe(false);
    expect(hasEmptyCatch("p.catch((e) => { notes.push(e); });")).toBe(false);
    expect(hasEmptyCatch("p.then(ok, (e) => { record(e); });")).toBe(false);
    expect(hasEmptyCatch("p.catch(() => obj.method());")).toBe(false);
    expect(hasEmptyCatch("p.catch(() => ({ value: compute() }));")).toBe(false);
    // Block bodies with an explicit return are deliberate handlers
    // (mirrors try/catch `catch { return 1; }`, never flagged).
    expect(hasEmptyCatch("p.catch(() => { return fallback; });")).toBe(false);
    expect(hasEmptyCatch("p.then(ok, () => { return null; });")).toBe(false);
  });

  test("does not flag effectful catches", () => {
    expect(hasEmptyCatch("try { f(); } catch { return 1; }")).toBe(false);
    expect(hasEmptyCatch("try { f(); } catch (e) { throw e; }")).toBe(false);
    expect(hasEmptyCatch('try { f(); } catch (e) { fail("io"); }')).toBe(false);
    expect(hasEmptyCatch("try { f(); } catch { count = undefined; }")).toBe(false);
    expect(hasEmptyCatch("try { f(); } catch (e) { notes.push(String(e)); }")).toBe(false);
    expect(hasEmptyCatch("p.catch(handler);")).toBe(false);
    expect(hasEmptyCatch("p.catch(() => recover());")).toBe(false);
  });

  test("ignores catch spellings inside strings, comments and templates", () => {
    expect(hasEmptyCatch('const s = "catch{}";')).toBe(false);
    expect(hasEmptyCatch("const s = `catch{}`;")).toBe(false);
    expect(hasEmptyCatch("// catch{}\ntry { f(); } catch { return; }")).toBe(false);
    expect(hasEmptyCatch("const catcher = 1;")).toBe(false);
  });

  test("reports one offset per swallow site", () => {
    const text =
      "try { a(); } catch { /* x */ } try { b(); } catch (e) { throw e; } p.catch(() => {});";
    expect(findEmptyCatchOffsets(text)).toHaveLength(2);
  });
});

describe("lint hasFocusedOrSkippedTest (#195)", () => {
  test("flags spaced, bracketed and newline-separated forms", () => {
    expect(hasFocusedOrSkippedTest('test.only ("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest('test["only"]("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest("test['skip']('x', () => {});")).toBe(true);
    expect(hasFocusedOrSkippedTest('test.skip\n("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest('xit ("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest('test.only.concurrent("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest('test.only("x", () => {});')).toBe(true);
  });

  test("postfix ++/-- before a division slash does not mask later code as a regex", () => {
    expect(hasFocusedOrSkippedTest('let n = 4; const rate = n++ / 2; test.only("x", () => {}); // tail')).toBe(true);
    expect(hasFocusedOrSkippedTest('let n = 4; const rate = n-- / 2; test.only("x", () => {}); // tail')).toBe(true);
    expect(hasEmptyCatch("let n = 4; const rate = n++ / 2; try { g(); } catch {} // tail")).toBe(true);
    // Genuine regex literals stay masked.
    expect(hasFocusedOrSkippedTest('const re = /test\\.only\\(/; const x = 1 / 2;')).toBe(false);
  });

  test("does not flag ordinary calls or lookalikes", () => {
    expect(hasFocusedOrSkippedTest('test("x", () => {});')).toBe(false);
    expect(hasFocusedOrSkippedTest('exit("x");')).toBe(false);
    expect(hasFocusedOrSkippedTest("const only = cfg.only;")).toBe(false);
    expect(hasFocusedOrSkippedTest('// test.only("x")\ntest("x", () => {});')).toBe(false);
    expect(hasFocusedOrSkippedTest('const s = "test.only(";\ntest("x", () => {});')).toBe(false);
  });
});

describe("lint hasExplicitAnyOrTsIgnore (#281)", () => {
  test("flags explicit any in type positions", () => {
    expect(hasExplicitAnyOrTsIgnore("const x: any = 1;")).toBe(true);
    expect(hasExplicitAnyOrTsIgnore("const v = f() as any;")).toBe(true);
    expect(hasExplicitAnyOrTsIgnore("type T = Array<any>;")).toBe(true);
    expect(hasExplicitAnyOrTsIgnore("type R = Record<string, any>;")).toBe(true);
    expect(hasExplicitAnyOrTsIgnore("function g(): any { return 1; }")).toBe(true);
    expect(hasExplicitAnyOrTsIgnore("type U = string | any;")).toBe(true);
    expect(hasExplicitAnyOrTsIgnore("type W<T extends any> = T;")).toBe(true);
    expect(hasExplicitAnyOrTsIgnore("const y = <any>z;")).toBe(true);
  });

  test("flags @ts-ignore / @ts-nocheck comment directives", () => {
    expect(hasExplicitAnyOrTsIgnore("// @ts-ignore\nfoo();")).toBe(true);
    expect(hasExplicitAnyOrTsIgnore("foo(); // @ts-ignore reason\nbar();")).toBe(true);
    expect(hasExplicitAnyOrTsIgnore("/* @ts-nocheck */")).toBe(true);
  });

  test("does not flag prose, strings, or identifiers containing any", () => {
    expect(hasExplicitAnyOrTsIgnore("// any old thing\nconst x = 1;")).toBe(false);
    expect(hasExplicitAnyOrTsIgnore('const s = "any";')).toBe(false);
    expect(hasExplicitAnyOrTsIgnore('const s = "@ts-ignore";')).toBe(false);
    expect(hasExplicitAnyOrTsIgnore("const anything = manyThings();")).toBe(false);
    expect(hasExplicitAnyOrTsIgnore("obj.any();")).toBe(false);
    expect(hasExplicitAnyOrTsIgnore("const any = 1;")).toBe(false);
    expect(hasExplicitAnyOrTsIgnore("type Cfg = { any: string };")).toBe(false);
  });
});

describe("lint machine-local paths (#420 LOCAL-PATHS leg)", () => {
  // Specimens are concatenated, never written literally: the lefthook
  // no-local-paths job greps staged text raw, so a literal home-path
  // specimen in this file would trip the very gate it tests.
  const homeJohn = "/ho" + "me/john/.local/bin/agy";
  const usersAlice = "/U" + "sers/alice/Projects/secret";

  test("flags concrete-username home paths incl. the .local evasion segment", () => {
    expect(hasMachineLocalPath(`see ${homeJohn} for the binary`)).toBe(true);
    expect(hasMachineLocalPath(usersAlice)).toBe(true);
    expect(hasMachineLocalPath("file://" + homeJohn)).toBe(true);
    expect(hasMachineLocalPath("file:///" + "root/.cache/x")).toBe(true);
    expect(findMachineLocalPathOffsets(`a ${homeJohn} b ${usersAlice}`)).toHaveLength(2);
  });

  test("file:/// spelling is reported once (de-overlapped)", () => {
    expect(findMachineLocalPathOffsets("file://" + homeJohn)).toHaveLength(1);
  });

  test("does not flag placeholders, bare roots, tilde or repo-relative paths", () => {
    expect(hasMachineLocalPath("/ho" + "me/<user>/x")).toBe(false);
    expect(hasMachineLocalPath("/ho" + "me/")).toBe(false);
    expect(hasMachineLocalPath("~/.local/bin/agy")).toBe(false);
    expect(hasMachineLocalPath("docs/GROUND_TRUTH.md and src/core/index.ts")).toBe(false);
    expect(hasMachineLocalPath("file:///etc/passwd")).toBe(false);
    expect(hasMachineLocalPath("relative/home/john is not rooted")).toBe(false);
  });

  test("shipped files carry no machine-local paths (package.json files leg)", () => {
    const root = join(import.meta.dir, "..", "..");
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { files?: string[] };
    const offenders: string[] = [];
    for (const rel of pkg.files ?? []) {
      if (rel.startsWith("dist/")) continue; // generated; src entries are scanned instead
      const abs = join(root, rel);
      if (!existsSync(abs)) continue;
      const text = readFileSync(abs, "utf8");
      if (hasMachineLocalPath(text)) offenders.push(rel);
    }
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
