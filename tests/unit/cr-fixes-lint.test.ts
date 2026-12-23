import { describe, expect, test } from "bun:test";
import {
  hasEmptyCatch,
  hasExplicitAnyOrTsIgnore,
  hasFocusedOrSkippedTest,
} from "../../scripts/lint.mjs";

// NOTE: the violating snippets below live inside string literals/templates in
// this file. scripts/lint.mjs masks string/template contents when scanning
// tests/, so these specimens must not (and do not) trip the lint gate itself.

describe("CR #488 lint regression: shadowed noop handler name (#2)", () => {
  test("does not flag a parameter that shadows an outer noop handler", () => {
    expect(hasEmptyCatch("const h = () => {}; function run(p, h) { p.catch(h); }")).toBe(false);
  });

  test("does not flag a block-scoped binding that shadows an outer noop handler", () => {
    expect(hasEmptyCatch("const h = () => {}; { const h = () => recover(); p.catch(h); }")).toBe(
      false,
    );
  });

  test("does not flag a class-declaration binding that shadows an outer noop handler", () => {
    expect(hasEmptyCatch("const h = () => {}; { class h {} p.catch(h); }")).toBe(false);
  });

  test("does not flag a later comma-declarator binding that shadows an outer noop handler", () => {
    expect(
      hasEmptyCatch("const h = () => {}; { const x = 1, h = () => recover(); p.catch(h); }"),
    ).toBe(false);
  });

  test("keeps flagging unshadowed noop handler references (controls)", () => {
    expect(hasEmptyCatch("const h = () => {}; p.catch(h);")).toBe(true);
    expect(hasEmptyCatch("function h() {} p.catch(h);")).toBe(true);
    expect(hasEmptyCatch("const h = () => {}; function run(p) { p.catch(h); }")).toBe(true);
  });
});

describe("CR #488 lint regression: noopNames initialization without catch spelling (#3)", () => {
  test("resolves a noop identifier as the second argument of .then", () => {
    expect(hasEmptyCatch("const h = () => {}; p.then(() => 1, h);")).toBe(true);
  });

  test("resolves a noop identifier behind a bracketed catch", () => {
    expect(hasEmptyCatch('const h = () => {}; p["catch"](h);')).toBe(true);
  });

  test("resolves a noop identifier as the second argument of bracketed then", () => {
    expect(hasEmptyCatch('const h = () => {}; p["then"](() => 1, h);')).toBe(true);
  });

  test("keeps named-handler semantics for effectful and first-arg then (controls)", () => {
    expect(hasEmptyCatch("const h = () => recover(); p.then(() => 1, h);")).toBe(false);
    expect(hasEmptyCatch("const h = () => {}; p.then(h);")).toBe(false);
  });
});

describe("CR #488 lint regression: explicit any in function-type return position (#4)", () => {
  test("flags any as the return type of an empty-params function type", () => {
    expect(hasExplicitAnyOrTsIgnore("type Handler = () => any;")).toBe(true);
  });

  test("flags any as the return type of a parameterized function type", () => {
    expect(hasExplicitAnyOrTsIgnore("type Handler = (x: number) => any;")).toBe(true);
  });

  test("keeps flagging existing type positions (controls)", () => {
    expect(hasExplicitAnyOrTsIgnore("type F = (x: any) => void;")).toBe(true);
    expect(hasExplicitAnyOrTsIgnore("type X = any;")).toBe(true);
    expect(hasExplicitAnyOrTsIgnore("let x: any;")).toBe(true);
    expect(hasExplicitAnyOrTsIgnore("let x: readonly any[];")).toBe(true);
    expect(hasExplicitAnyOrTsIgnore("type K = keyof any;")).toBe(true);
    expect(hasExplicitAnyOrTsIgnore("function f(x: any) {}")).toBe(true);
    expect(hasExplicitAnyOrTsIgnore("let x: any = 1;")).toBe(true);
    expect(hasExplicitAnyOrTsIgnore("const y = 1 as any;")).toBe(true);
  });

  test("does not flag value arrows or identifiers named any (controls)", () => {
    expect(hasExplicitAnyOrTsIgnore("const f = x => x;")).toBe(false);
    expect(hasExplicitAnyOrTsIgnore("const any = 1; const f = x => x;")).toBe(false);
    expect(hasExplicitAnyOrTsIgnore("const any = 1; const f = x => any;")).toBe(false);
    expect(hasExplicitAnyOrTsIgnore("const any = 1; const f = (x) => any;")).toBe(false);
  });

  test("does not flag a value identifier named any after =", () => {
    expect(hasExplicitAnyOrTsIgnore("const any = 1; const value = any;")).toBe(false);
  });

  test("does not flag a call argument named any after ,", () => {
    expect(
      hasExplicitAnyOrTsIgnore(
        "declare function fn(a: number, b: number): void; const any = 1; fn(0, any);",
      ),
    ).toBe(false);
  });
});

describe("CR #488 lint regression: @ts-ignore inside string literals (#5)", () => {
  test("does not flag // @ts-ignore inside a double-quoted string", () => {
    expect(hasExplicitAnyOrTsIgnore('const text = "// @ts-ignore";')).toBe(false);
  });

  test("does not flag // @ts-ignore inside a single-quoted string", () => {
    expect(hasExplicitAnyOrTsIgnore("const text = '// @ts-ignore';")).toBe(false);
  });

  test("does not flag // @ts-ignore inside a template literal", () => {
    expect(hasExplicitAnyOrTsIgnore("const text = `// @ts-ignore`;")).toBe(false);
  });

  test("does not flag /* @ts-ignore */ inside a string", () => {
    expect(hasExplicitAnyOrTsIgnore('const s = "/* @ts-ignore */";')).toBe(false);
  });

  test("does not flag * @ts-ignore inside a string", () => {
    expect(hasExplicitAnyOrTsIgnore('const s = "* @ts-ignore";')).toBe(false);
  });

  test("keeps flagging real comment directives (controls)", () => {
    expect(hasExplicitAnyOrTsIgnore("// @ts-ignore\nfoo();")).toBe(true);
    expect(hasExplicitAnyOrTsIgnore("/* @ts-ignore */\nfoo();")).toBe(true);
    expect(hasExplicitAnyOrTsIgnore("/**\n * @ts-ignore\n */\nfoo();")).toBe(true);
    expect(hasExplicitAnyOrTsIgnore("foo(); // @ts-ignore")).toBe(true);
    expect(hasExplicitAnyOrTsIgnore("foo(); /* @ts-ignore */")).toBe(true);
    expect(hasExplicitAnyOrTsIgnore("// @ts-expect-error\nfoo();")).toBe(true);
  });
});

describe("CR #488 lint regression: prefix update operators are effectful (#18)", () => {
  test("does not flag a named handler with prefix ++", () => {
    expect(hasEmptyCatch("const h = () => ++failures; p.catch(h);")).toBe(false);
  });

  test("does not flag a named handler with prefix --", () => {
    expect(hasEmptyCatch("const h = () => --failures; p.catch(h);")).toBe(false);
  });

  test("does not flag an inline handler with prefix ++", () => {
    expect(hasEmptyCatch("p.catch(() => ++failures);")).toBe(false);
  });

  test("does not flag an inline handler with prefix --", () => {
    expect(hasEmptyCatch("p.catch(() => --failures);")).toBe(false);
  });

  test("keeps flagging pure unary handlers and postfix updates (controls)", () => {
    expect(hasEmptyCatch("p.catch(() => -1);")).toBe(true);
    expect(hasEmptyCatch("p.catch(() => +1);")).toBe(true);
    expect(hasEmptyCatch("p.catch(() => !x);")).toBe(true);
    expect(hasEmptyCatch("p.catch(() => ~1);")).toBe(true);
    expect(hasEmptyCatch("const h = () => failures++; p.catch(h);")).toBe(false);
  });
});

describe("CR #488 lint regression: unicode brace escapes with leading zeros (#25)", () => {
  test("flags dotted skipped test with leading zeros in a brace escape", () => {
    expect(hasFocusedOrSkippedTest(String.raw`test.\u{00000073}kip("x", () => {});`)).toBe(true);
  });

  test("flags bracketed skipped test with leading zeros in a brace escape", () => {
    expect(hasFocusedOrSkippedTest(String.raw`test["\u{00000073}kip"]("x", () => {});`)).toBe(
      true,
    );
  });

  test("flags longer leading-zero runs before significant digits", () => {
    expect(hasFocusedOrSkippedTest(String.raw`test.\u{000000073}kip("x", () => {});`)).toBe(true);
    expect(
      hasFocusedOrSkippedTest(String.raw`test.\u{00000000000000000073}kip("x", () => {});`),
    ).toBe(true);
  });

  test("keeps existing escape, malformed and out-of-range behavior (controls)", () => {
    expect(hasFocusedOrSkippedTest(String.raw`test.\u0073kip("x", () => {});`)).toBe(true);
    expect(hasFocusedOrSkippedTest(String.raw`test["\u{73}kip"]("x", () => {});`)).toBe(true);
    expect(hasFocusedOrSkippedTest(String.raw`test.\u{00000073("x", () => {});`)).toBe(false);
    expect(hasFocusedOrSkippedTest(String.raw`test.\u{110000}kip("x", () => {});`)).toBe(false);
    expect(hasFocusedOrSkippedTest(String.raw`test.\u{10000000}kip("x", () => {});`)).toBe(false);
  });
});

describe("CR #488 lint regression: function return-annotation brace (#26)", () => {
  test("does not treat an empty object return annotation as the function body", () => {
    expect(
      hasEmptyCatch("function recover(): {} { report(); return {}; } p.catch(recover);"),
    ).toBe(false);
  });

  test("does not flag effectful function with named object return annotation (control)", () => {
    expect(
      hasEmptyCatch(
        "function recover(): { ok: boolean } { report(); return { ok: true }; } p.catch(recover);",
      ),
    ).toBe(false);
  });

  test("keeps flagging noop functions with return annotations (controls)", () => {
    expect(hasEmptyCatch("function recover() {} p.catch(recover);")).toBe(true);
    expect(hasEmptyCatch("function recover(): void {} p.catch(recover);")).toBe(true);
    expect(hasEmptyCatch("function h(): {} {} p.catch(h);")).toBe(true);
  });

  test("does not flag effectful unannotated function returning {} (control)", () => {
    expect(hasEmptyCatch("function f(){ report(); return {}; } p.catch(f);")).toBe(false);
  });
});
