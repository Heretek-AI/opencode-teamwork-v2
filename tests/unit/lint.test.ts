import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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

  test("flags skipIf/if and unicode-escaped skip spellings (#506)", () => {
    expect(hasFocusedOrSkippedTest('test.skipIf(true)("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest('test.if(false)("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest(String.raw`test.\u0073kip("x", () => {});`)).toBe(true);
    expect(hasFocusedOrSkippedTest(String.raw`test["\u0073kip"]("x", () => {});`)).toBe(true);
    // Bracket spellings of skipIf/if are skip-producing too.
    expect(hasFocusedOrSkippedTest('test["skipIf"](true)("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest('test["if"](false)("x", () => {});')).toBe(true);
    // Controls: the pre-existing focused form still flags; ordinary calls
    // and non-test lookalikes stay unflagged.
    expect(hasFocusedOrSkippedTest('test.only("x", () => {});')).toBe(true);
    expect(hasFocusedOrSkippedTest('test("x", () => {});')).toBe(false);
    expect(hasFocusedOrSkippedTest("const skipIf = true;")).toBe(false);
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

describe("lint CLI focused/skipped test gate (#636)", () => {
  const repoRoot = join(import.meta.dir, "..", "..");

  function runLintFixture(files: Record<string, string>): {
    status: number | null;
    stdout: string;
    stderr: string;
  } {
    const root = mkdtempSync(join(tmpdir(), "teamwork-lint-cli-"));
    try {
      mkdirSync(join(root, "scripts"), { recursive: true });
      copyFileSync(join(repoRoot, "scripts", "lint.mjs"), join(root, "scripts", "lint.mjs"));
      writeFileSync(join(root, "package.json"), JSON.stringify({ files: [] }));
      for (const [rel, content] of Object.entries(files)) {
        const path = join(root, rel);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, content);
      }
      const result = spawnSync(process.execPath, [join(root, "scripts", "lint.mjs")], {
        cwd: root,
        encoding: "utf8",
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

  test("exits 1 and reports a planted focused/skipped test", () => {
    // Assemble the specimen from parts so this file itself carries no raw
    // `.skip(` text for the repo's lint scanner.
    const violating = [
      'import { test } from "bun:test";',
      'test.' + 'skip("planted", () => {});',
      "",
    ].join("\n");
    const run = runLintFixture({ "tests/violation.test.ts": violating });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("tests/violation.test.ts");
    expect(run.stderr).toContain("focused/skipped test");
  });

  test("clean fixture exits 0 (fixture baseline is valid)", () => {
    const clean = [
      'import { test } from "bun:test";',
      'test("clean", () => {});',
      "",
    ].join("\n");
    const run = runLintFixture({ "tests/clean.test.ts": clean });
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("lint: ok");
    expect(run.stderr).toBe("");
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

describe("docs agy pin consistency (#515)", () => {
  const root = join(import.meta.dir, "..", "..");
  const gtLines = readFileSync(join(root, "docs", "GROUND_TRUTH.md"), "utf8").split("\n");
  const readme = readFileSync(join(root, "README.md"), "utf8");
  const notes = readFileSync(join(root, "docs", "NOTES.md"), "utf8");

  const pinLineIndex = gtLines.findIndex((line) => line.includes("Current on-disk pin"));
  const pinLine = pinLineIndex === -1 ? "" : (gtLines[pinLineIndex] ?? "");
  // The §1 line also carries superseded pin hashes (tarball + M1 binary);
  // the current pin is the first 64-hex token in the "Current on-disk pin"
  // clause.
  const pinClause = pinLine.slice(Math.max(0, pinLine.indexOf("Current on-disk pin")));
  const pinSha = pinClause.match(/\b[0-9a-f]{64}\b/)?.[0] ?? "";
  const shortPrefix = pinSha.slice(0, 8);
  const pinVersion = pinLine.match(/Version attribution:\s*\*\*(\d+\.\d+\.\d+)/)?.[1] ?? "";

  test("GT §1 pin line carries a full sha256, BuildID, byte size and version attribution", () => {
    expect(pinLine, "docs/GROUND_TRUTH.md must keep a line containing 'Current on-disk pin'").not.toBe("");
    expect(pinSha, `§1 pin sha256 must be 64 lowercase hex chars in: ${pinLine}`).toMatch(/^[0-9a-f]{64}$/);
    expect(shortPrefix, "§1 pin short prefix must be 8 hex chars").toHaveLength(8);
    expect(pinVersion, "§1 pin line must carry 'Version attribution: **X.Y.Z'").toMatch(/^\d+\.\d+\.\d+$/);
    expect(pinLine, "§1 pin line must mention a BuildID").toContain("BuildID");
    expect(pinLine, "§1 pin line must cite a 32-hex BuildID value").toMatch(/\b[0-9a-f]{32}\b/);
    expect(pinLine, "§1 pin line must cite a byte size like '123 B'").toMatch(/\b\d+ B\b/);
  });

  test("README.md agy version attribution matches the GT §1 pinned version", () => {
    const matches = Array.from(readme.matchAll(/`agy`\s+(\d+\.\d+\.\d+)/g), (match) => match[1] ?? "");
    expect(matches.length, "README.md must attribute `agy` with a version").toBeGreaterThan(0);
    for (const [index, version] of matches.entries()) {
      expect(
        version,
        `README.md \`agy\` attribution #${index + 1} must match GT §1 pinned version ${pinVersion}`,
      ).toBe(pinVersion);
    }
  });

  test("GT §§2–8 offset lines carry the current pin short prefix", () => {
    const start = gtLines.findIndex((line) => /^## 2\./.test(line));
    const end = gtLines.findIndex((line) => /^## 9\./.test(line));
    expect(start, "GROUND_TRUTH.md must have a '## 2.' heading").toBeGreaterThanOrEqual(0);
    expect(end, "GROUND_TRUTH.md must have a '## 9.' heading").toBeGreaterThan(start);
    const pinMarker = `${shortPrefix}…`;
    const offenders: string[] = [];
    for (let i = start + 1; i < end; i += 1) {
      const line = gtLines[i] ?? "";
      if (/0x[0-9a-f]{5,}/.test(line) && !line.includes(pinMarker)) {
        offenders.push(`line ${i + 1} lacks ${pinMarker}`);
      }
    }
    expect(offenders, "every offset line in GT §§2–8 must cite the §1 pin short prefix").toEqual([]);
  });

  test("docs/NOTES.md records the current GT §1 pin sha256", () => {
    expect(pinSha, "GT §1 pin sha256 must be valid before checking NOTES").toMatch(/^[0-9a-f]{64}$/);
    expect(notes, `docs/NOTES.md must contain the GT §1 pin sha256 ${pinSha}`).toContain(pinSha);
  });
});

describe("docs agy env-gate inventory (#570)", () => {
  const root = join(import.meta.dir, "..", "..");
  const gtLines = readFileSync(join(root, "docs", "GROUND_TRUTH.md"), "utf8").split("\n");
  const start = gtLines.findIndex((line) => /^## 8\./.test(line));
  const end = gtLines.findIndex((line) => /^## 9\./.test(line));
  const section = start >= 0 && end > start ? gtLines.slice(start + 1, end) : [];
  const inventoryLine =
    section.find((line) => line.includes("Undocumented env gates")) ?? "";

  // Full §8 env-gate inventory on live pin 043f28fe…: #485 gates, #570
  // gates, #717 gates, and the split tier literals (wildcard remains in
  // #485). Each entry's offsets/count must be adjacent to its token before
  // the next env token.
  const expectedGates = [
    // #485 inventory
    { name: "AGY_CLI_DISABLE_AUTO_UPDATE", offsets: ["0x93af858"], count: 2 },
    { name: "AGY_CLI_SWARM_BEE", offsets: ["0x92f28c3"], count: 1 },
    { name: "JETSKI_SWARM_BACKEND", offsets: ["0x9332cf2"], count: 1 },
    { name: "JETSKI_SWARM_NODE_LABEL", offsets: ["0x93749d1"], count: 1 },
    { name: "AGY_ENABLE_SHARED_SERVER", offsets: ["0x937f9fa"], count: 1 },
    { name: "AGY_LLM_GATEWAY_MODELS", offsets: ["0x9359a54"], count: 2 },
    { name: "AGY_LLM_GATEWAY_TIER_", offsets: ["0x9380ada"], count: 3 },
    { name: "AGY_CLI_VERSION_OVERRIDE", offsets: ["0x937f9e2"], count: 1 },
    { name: "ANTIGRAVITY_LS_ADDRESS", offsets: ["0x935a11e"], count: 26 },
    // #570 inventory
    { name: "AGY_CLI_DISABLE_SAFETY_FILTERING", offsets: ["0x93f03df"], count: 1 },
    { name: "AGY_CLI_ALLOW_AUTO_AGENT_MODE_WITHOUT_SANDBOX", offsets: ["0x946e20a"], count: 1 },
    { name: "AGY_LLM_GATEWAY_API_KEY", offsets: ["0x936ff11"], count: 1 },
    { name: "AGY_LLM_GATEWAY_URL", offsets: ["0x93187f3"], count: 1 },
    {
      name: "AGY_LLM_GATEWAY_EXTRA_MODELS",
      offsets: ["0x93bd838", "0x950833c"],
      count: 2,
    },
    { name: "AGY_CLI_MODEL_MAX_OUTPUT_TOKENS", offsets: ["0x93e3329"], count: 1 },
    { name: "AGY_CLI_MODEL_API_MAX_RETRIES", offsets: ["0x93caede"], count: 1 },
    // #738: real 32-byte singular literal (trailing S is the adjacent Server exited string)
    { name: "AGY_CLI_MODEL_EXPERIMENT_PROFILE", offsets: ["0x93ef67f"], count: 1 },
    { name: "AGY_CLI_INTERACTIVE_HEADLESS", offsets: ["0x93bd2f8"], count: 1 },
    { name: "AGY_CLI_NONINTERACTIVE_HEADLESS", offsets: ["0x93e426b"], count: 1 },
    { name: "AGY_REMOTE_AGENT_BACKEND", offsets: ["0x937fce2"], count: 1 },
    { name: "AGY_ALLOWED_DOMAINS", offsets: ["0x9318daa"], count: 1 },
    {
      name: "AGY_BUSINESS_PAYGO_TIER",
      offsets: ["0x937d444", "0x966cf2a"],
      count: 2,
    },
    // #717 inventory
    { name: "JETSKI_ALLOW_SANDBOX", offsets: ["0x932db3a"], count: 1 },
    { name: "JETSKI_DEV_FORCE_ADMIN_CONTROLS", offsets: ["0x93e32cc"], count: 1 },
    { name: "JETSKI_DEV_PRIVILEGED_PLUGINS", offsets: ["0x93cbd98"], count: 1 },
    { name: "JETSKI_ENABLE_RPC_SANDBOX_PROXY", offsets: ["0x93e72db"], count: 1 },
    { name: "JETSKI_RPC_AUDIT", offsets: ["0x92db2ca"], count: 1 },
    { name: "JETSKI_NONAUTO", offsets: ["0x92c0857"], count: 1 },
    {
      name: "AGY_CLI_DISABLE_ESCAPE_SEQUENCE_OPTIMIZATIONS",
      offsets: ["0x946e58e", "0x9ebc1ef"],
      count: 2,
    },
    { name: "AGY_CLI_FORCE_FILE_TOKEN_STORAGE", offsets: ["0x93ef7ff"], count: 1 },
    { name: "AGY_CLI_EXPERIMENTAL_RENDERING", offsets: ["0x93d853b"], count: 1 },
    { name: "AGY_CLI_DISABLE_INPUT_MODE_REASSERT", offsets: ["0x941235d"], count: 1 },
    { name: "AGY_LLM_GATEWAY_CLIENT_KEY", offsets: ["0x93a0c9f"], count: 1 },
    { name: "AGY_LLM_GATEWAY_CLIENT_CERT", offsets: ["0x93af8c4"], count: 1 },
    { name: "AGY_LLM_GATEWAY_CA_CERT", offsets: ["0x936b326"], count: 1 },
    { name: "AGY_LLM_GATEWAY_PROXY_URL", offsets: ["0x938fed5"], count: 1 },
    { name: "AGY_LLM_GATEWAY_WIRE_PROTOCOL", offsets: ["0x93cb519"], count: 1 },
    { name: "AGY_LLM_GATEWAY_HEADERS", offsets: ["0x936ff28"], count: 1 },
    { name: "AGY_PROXY_STRICT_SSL", offsets: ["0x932ce56"], count: 1 },
    { name: "AGY_REQUIRE_AUTHENTICATED_UI_BOOTSTRAP", offsets: ["0x942f9a8"], count: 1 },
    { name: "AGY_CUA_SUBAGENT_THINKING_LEVEL", offsets: ["0x93e610e"], count: 1 },
    { name: "AGY_REMOTE_CONTROL_VERSION_OVERRIDE", offsets: ["0x9414545"], count: 1 },
    { name: "AGY_DISABLE_IMG_SRC_CSP", offsets: ["0x936b9fa"], count: 1 },
    { name: "AGY_PLUGIN_AUTH_CALLBACK_PORT", offsets: ["0x93ca608"], count: 1 },
    {
      name: "AGY_CLI_AUTO_COMPACT_OVERRIDE",
      offsets: [
        "0x93cb692",
        "0x9469730",
        "0x9504904",
        "0x9e75cc4",
        "0x9e7994e",
        "0x9e8ece3",
      ],
      count: 6,
    },
    {
      name: "AGY_CLI_BACKGROUND_TASK_IDLE_NUDGE_SECONDS",
      offsets: ["0x945506f"],
      count: 1,
    },
    { name: "AGY_CLI_FAST_PROMPT_EDITOR", offsets: ["0x93a0be9"], count: 1 },
    { name: "AGY_CLI_EMBEDDED", offsets: ["0x92d84ca"], count: 1 },
    // split tier literals (wildcard ×3 above remains)
    { name: "AGY_LLM_GATEWAY_TIER_PRO", offsets: ["0x9380ada"], count: 1 },
    { name: "AGY_LLM_GATEWAY_TIER_FLASH", offsets: ["0x93a0cb9"], count: 1 },
    { name: "AGY_LLM_GATEWAY_TIER_FLASH_LITE", offsets: ["0x93e4762"], count: 1 },
  ] as const;

  test("GT §8 env-gate inventory bullet keeps presence-only pin hedge", () => {
    expect(
      inventoryLine,
      "docs/GROUND_TRUTH.md §8 must keep a bullet line containing 'Undocumented env gates'",
    ).not.toBe("");
    expect(
      inventoryLine,
      "§8 env-gate inventory must stay hedged as presence only (no semantics claimed)",
    ).toContain("presence only");
    expect(
      inventoryLine,
      "§8 env-gate inventory must cite the §1 pin short prefix 043f28fe…",
    ).toMatch(/043f28fe(?:…|\.\.\.)/);
  });

  test("GT §8 env-gate inventory lists all 51 agy 1.6.4 env gates/tier literals with offsets and counts", () => {
    expect(
      inventoryLine,
      "docs/GROUND_TRUTH.md §8 must keep a bullet line containing 'Undocumented env gates'",
    ).not.toBe("");
    // Bound each gate's annotation run at the next env-token mention, so the
    // offsets/count asserted for one gate cannot be satisfied by a neighbour.
    const tokenPattern = /\b(?:AGY|JETSKI|ANTIGRAVITY)_[A-Z0-9_]+\b/g;
    const tokens = Array.from(inventoryLine.matchAll(tokenPattern), (match) => {
      const tokenStart = match.index ?? 0;
      return { text: match[0], start: tokenStart, end: tokenStart + match[0].length };
    });
    const offenders: string[] = [];
    for (const gate of expectedGates) {
      const occurrences = tokens.filter((token) => token.text === gate.name);
      if (occurrences.length === 0) {
        offenders.push(`${gate.name}: missing from §8 env-gate inventory bullet`);
        continue;
      }
      const matched = occurrences.some((occurrence) => {
        const next = tokens.find((token) => token.start > occurrence.start);
        const segment = inventoryLine.slice(occurrence.end, next ? next.start : inventoryLine.length);
        const hasAllOffsets = gate.offsets.every((offset) => segment.includes(offset));
        const hasCount = new RegExp(`×${gate.count}(?!\\d)`).test(segment);
        return hasAllOffsets && hasCount;
      });
      if (!matched) {
        offenders.push(
          `${gate.name}: expected offsets ${gate.offsets.join(", ")} and count ×${gate.count} adjacent in §8 env-gate inventory`,
        );
      }
    }
    expect(
      offenders,
      "all 51 §8 env-gate/tier entries must be listed with expected offsets and counts in the §8 inventory bullet",
    ).toEqual([]);
  });
});
