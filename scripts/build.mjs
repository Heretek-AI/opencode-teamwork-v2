#!/usr/bin/env node
/**
 * Shipped-artifact build (#394).
 *
 * Step 1 runs the TypeScript compiler over `src/` (tsconfig.build.json):
 * it is the type gate for the shipped tree and emits `dist/core/index.js`
 * (kept in the package.json `files` list). Left alone, however, tsc
 * output is per-file transpilation — `dist/plugin/index.js` and
 * `dist/cli/index.js` each import `../core/index.js`, so the shipped
 * entries died at import the moment the single file was copied anywhere
 * without its sibling `dist/core/` tree (the documented contract is
 * that the plugin entry may be copied alone into `.opencode/plugins/`
 * as one bundle).
 *
 * Steps 2-3 therefore re-bundle the two shipped entrypoints as
 * self-contained single files with `bun build` (Bun is already the
 * declared `engines` toolchain, and `--target=bun` preserves the CLI's
 * `#!/usr/bin/env bun` shebang and `import.meta.main` guard). No new
 * dependency is introduced: only the installed TypeScript devDependency
 * and the Bun binary. The result keeps zero runtime dependencies —
 * the bundles inline the local `src/core` module and reference only
 * `node:` builtins. Bun's bundler strips the `node:` prefix in
 * `--target=bun` output (#666), so the build rewrites bare builtin
 * specifiers in every shipped artifact (the bundles and the
 * tsc-emitted core artifact, #1303) back to `node:` form and
 * fails closed if any bare builtin specifier remains.
 *
 * Artifacts: dist/core/index.js (tsc), dist/plugin/index.js and
 * dist/cli/index.js (single-file bundles). `dist/` is gitignored;
 * `bun run build` / `prepack` regenerate it.
 *
 * #505: stdout must stay completely empty. `npm pack --dry-run --json`
 * runs `prepack`/`prepare` (this script) before writing its JSON report,
 * so any build stdout is prepended to the JSON array and breaks parsers.
 * All build progress and diagnostics — child `tsc` / `bun build` output
 * and the final `build: ok` line — go to stderr; failures report
 * `build: ...` on stderr and exit 1.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// resolve() strips the trailing slash fileURLToPath keeps for the root
// URL, so dirname(DIST_DIR) below compares equal to ROOT exactly.
const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const DIST_DIR = join(ROOT, "dist");

class BuildFailure extends Error {}

/**
 * @param {string} message
 */
function fail(message) {
  throw new BuildFailure(message);
}

/**
 * @param {string} label
 * @param {string} command
 * @param {string[]} args
 */
function runStep(label, command, args) {
  // #505: capture child stdout and forward it to parent stderr so the
  // build's own stdout stays empty for `npm pack --json`; child stderr
  // stays inherited (stderr) as-is.
  const result = spawnSync(command, args, {
    cwd: ROOT,
    stdio: ["ignore", "pipe", "inherit"],
  });
  const stdout = result.stdout;
  if (stdout !== undefined && stdout !== null && stdout.length > 0) {
    process.stderr.write(stdout);
  }
  if (result.error !== undefined) {
    fail(`${label} could not start (${result.error.message}); command: ${command} ${args.join(" ")}`);
  }
  if (result.status !== 0) {
    fail(`${label} exited with code ${result.status ?? "unknown"}`);
  }
}

/** Bare builtin names as emitted by Bun's bundler (`node:` stripped). */
const BARE_BUILTIN_SPECIFIERS = new Set(
  builtinModules.filter((name) => !name.startsWith("node:")),
);

/** Keywords after which a `/` starts a regex literal, not division. */
const REGEX_ALLOWED_WORDS = new Set([
  "return", "throw", "typeof", "case", "delete", "void", "in", "of",
  "instanceof", "yield", "await", "else", "do", "new", "default", "extends",
]);

/** Keywords whose following `{` starts an object literal expression. */
const OBJECT_EXPR_KEYWORDS = new Set([
  "return", "throw", "case", "delete", "void", "typeof", "yield", "await",
  "in", "of", "instanceof", "new", "default",
]);

/** Restricted keywords whose statement ends at a line break (ASI). */
const ASI_RESTRICTED_KEYWORDS = new Set(["return", "break", "continue", "yield"]);

/** Declaration keywords that can precede a for-of binding named `of`. */
const FOR_DECLARATION_WORDS = new Set(["let", "const", "var", "using"]);

/** Control-flow keywords whose `(...)` condition ends statement position. */
const CONTROL_FLOW_PAREN_WORDS = new Set([
  "if", "while", "for", "with", "switch", "catch",
]);

/**
 * @param {string} ch
 * @returns {boolean}
 */
function isSpaceChar(ch) {
  return (
    ch === " " ||
    ch === "\t" ||
    ch === "\n" ||
    ch === "\r" ||
    ch === "\v" ||
    ch === "\f" ||
    ch === "\u00a0" ||
    ch === "\u2028" ||
    ch === "\u2029" ||
    ch === "\ufeff"
  );
}

/**
 * @param {string} ch
 * @returns {boolean}
 */
function isLineTerminatorChar(ch) {
  return ch === "\n" || ch === "\r" || ch === "\u2028" || ch === "\u2029";
}

/**
 * @param {string} ch
 * @returns {boolean}
 */
function isIdStartChar(ch) {
  if (isSpaceChar(ch)) return false;
  return (
    (ch >= "A" && ch <= "Z") ||
    (ch >= "a" && ch <= "z") ||
    ch === "$" ||
    ch === "_" ||
    (ch.codePointAt(0) ?? Number.NaN) > 127
  );
}

/**
 * @param {string} ch
 * @returns {boolean}
 */
function isIdPartChar(ch) {
  return isIdStartChar(ch) || (ch >= "0" && ch <= "9");
}

/**
 * @param {string} text
 * @param {number} start index just past the `//`
 * @returns {number}
 */
function skipLineComment(text, start) {
  let i = start;
  while (i < text.length && !isLineTerminatorChar(text[i] ?? "")) i += 1;
  return i;
}

/**
 * @param {string} text
 * @param {number} start index just past the `/*`
 * @returns {number}
 */
function skipBlockComment(text, start) {
  let i = start;
  while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i += 1;
  return i < text.length ? i + 2 : i;
}

/**
 * Skip whitespace and comments; used for allowed whitespace/comment gaps
 * between module syntax tokens (#776).
 * @param {string} text
 * @param {number} start
 * @returns {number}
 */
function skipTrivia(text, start) {
  let i = start;
  while (i < text.length) {
    const ch = text[i] ?? "";
    if (isSpaceChar(ch)) {
      i += 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      i = skipLineComment(text, i + 2);
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i = skipBlockComment(text, i + 2);
      continue;
    }
    break;
  }
  return i;
}

/** Simple single-character escape sequences. */
const SIMPLE_ESCAPES = new Map([
  ["b", "\b"],
  ["f", "\f"],
  ["n", "\n"],
  ["r", "\r"],
  ["t", "\t"],
  ["v", "\v"],
  ["0", "\0"],
]);

/**
 * @typedef {{ text: string, next: number }} DecodedEscape
 */

/**
 * @param {string} raw
 * @param {number} start index of the first hex digit after `\x`
 * @returns {DecodedEscape}
 */
function decodeHexEscape(raw, start) {
  const hex = raw.slice(start, start + 2);
  if (/^[0-9a-fA-F]{2}$/.test(hex)) {
    return { text: String.fromCodePoint(Number.parseInt(hex, 16)), next: start + 2 };
  }
  return { text: "x", next: start };
}

/**
 * @param {string} raw
 * @param {number} start index of `{` after `\u`
 * @returns {DecodedEscape}
 */
function decodeBracedUnicodeEscape(raw, start) {
  const close = raw.indexOf("}", start + 1);
  const hex = close === -1 ? "" : raw.slice(start + 1, close);
  if (!/^[0-9a-fA-F]+$/.test(hex)) return { text: "u", next: start };
  const codePoint = Number.parseInt(hex, 16);
  if (codePoint > 0x10ffff) return { text: "u", next: start };
  return { text: String.fromCodePoint(codePoint), next: close + 1 };
}

/**
 * @param {string} raw
 * @param {number} start index just past the escape character
 * @returns {DecodedEscape}
 */
function decodeUnicodeEscape(raw, start) {
  if (raw[start] === "{") return decodeBracedUnicodeEscape(raw, start);
  const hex = raw.slice(start, start + 4);
  if (/^[0-9a-fA-F]{4}$/.test(hex)) {
    return { text: String.fromCodePoint(Number.parseInt(hex, 16)), next: start + 4 };
  }
  return { text: "u", next: start };
}

/**
 * @param {string} raw
 * @param {string} esc
 * @param {number} start index just past the escape character
 * @returns {DecodedEscape}
 */
function decodeEscapeSequence(raw, esc, start) {
  if (esc === "\r") {
    return { text: "", next: raw[start] === "\n" ? start + 1 : start };
  }
  if (esc === "\n" || esc === "\u2028" || esc === "\u2029") {
    return { text: "", next: start };
  }
  if (esc === "x") return decodeHexEscape(raw, start);
  if (esc === "u") return decodeUnicodeEscape(raw, start);
  return { text: SIMPLE_ESCAPES.get(esc) ?? esc, next: start };
}

/**
 * Resolve JS string/template escape sequences so escaped spellings like
 * `require("f\u0073")` are recognized as bare builtins (#1063).
 * @param {string} raw
 * @returns {string}
 */
function decodeStringLiteralContent(raw) {
  let out = "";
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i] ?? "";
    i += 1;
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    if (i >= raw.length) break;
    const esc = raw[i] ?? "";
    i += 1;
    const decoded = decodeEscapeSequence(raw, esc, i);
    out += decoded.text;
    i = decoded.next;
  }
  return out;
}

/**
 * @typedef {{
 *   quote: string,
 *   contentStart: number,
 *   contentEnd: number,
 *   end: number,
 *   content: string,
 *   value: string,
 * }} ScannedLiteral
 */

/**
 * Scan a single/double quoted string literal at `start`, or undefined when
 * unterminated on its line (#776).
 * @param {string} text
 * @param {number} start
 * @returns {ScannedLiteral | undefined}
 */
function scanQuotedLiteral(text, start) {
  const quote = text[start] ?? "";
  if (quote !== "'" && quote !== '"') return undefined;
  let i = start + 1;
  while (i < text.length) {
    const ch = text[i] ?? "";
    if (ch === "\\") {
      if (text[i + 1] === "\r" && text[i + 2] === "\n") {
        i += 3;
      } else {
        i += 2;
      }
      continue;
    }
    if (ch === quote) {
      const content = text.slice(start + 1, i);
      return {
        quote,
        contentStart: start + 1,
        contentEnd: i,
        end: i + 1,
        content,
        value: decodeStringLiteralContent(content),
      };
    }
    if (ch === "\n" || ch === "\r") return undefined;
    i += 1;
  }
  return undefined;
}

/**
 * Scan a backtick template literal only when it has no `${...}`
 * interpolation; undefined otherwise (#776).
 * @param {string} text
 * @param {number} start
 * @returns {ScannedLiteral | undefined}
 */
function scanNoSubstitutionTemplate(text, start) {
  if (text[start] !== "`") return undefined;
  let i = start + 1;
  while (i < text.length) {
    const ch = text[i] ?? "";
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "`") {
      const content = text.slice(start + 1, i);
      return {
        quote: "`",
        contentStart: start + 1,
        contentEnd: i,
        end: i + 1,
        content,
        value: decodeStringLiteralContent(content),
      };
    }
    if (ch === "$" && text[i + 1] === "{") return undefined;
    i += 1;
  }
  return undefined;
}

/**
 * @param {string} text
 * @param {number} start
 * @returns {ScannedLiteral | undefined}
 */
function scanSpecifierString(text, start) {
  return scanQuotedLiteral(text, start) ?? scanNoSubstitutionTemplate(text, start);
}

/**
 * @param {string} text
 * @param {number} start
 * @returns {number}
 */
function skipRegexFlags(text, start) {
  let i = start;
  while (i < text.length && isIdPartChar(text[i] ?? "")) i += 1;
  return i;
}

/**
 * End index of a regex literal at `start`, or -1 when it looks unterminated
 * (a `/` that is division stays punctuation) (#776).
 * @param {string} text
 * @param {number} start
 * @returns {number}
 */
function scanRegexLiteral(text, start) {
  let inClass = false;
  let i = start + 1;
  while (i < text.length) {
    const ch = text[i] ?? "";
    if (isLineTerminatorChar(ch)) return -1;
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "[") {
      inClass = true;
    } else if (ch === "]") {
      inClass = false;
    } else if (ch === "/" && !inClass) {
      return skipRegexFlags(text, i + 1);
    }
    i += 1;
  }
  return -1;
}

/**
 * @param {string} text
 * @param {number} start
 * @returns {number}
 */
function scanNumberLiteral(text, start) {
  let i = start;
  while (i < text.length) {
    const ch = text[i] ?? "";
    if (
      (ch >= "0" && ch <= "9") ||
      (ch >= "a" && ch <= "z") ||
      (ch >= "A" && ch <= "Z") ||
      ch === "_" ||
      ch === "."
    ) {
      i += 1;
      continue;
    }
    break;
  }
  return i;
}

/**
 * @typedef {"none" | "value" | "keyword" | "punct" | "dot"} TokenKind
 */

/**
 * @param {TokenKind} token
 * @param {string} keyword
 * @returns {boolean}
 */
function isRegexAllowed(token, keyword) {
  if (token === "none" || token === "punct") return true;
  if (token === "keyword") return REGEX_ALLOWED_WORDS.has(keyword);
  return false;
}

/**
 * Scan the first argument of a call at `openParen` for a string/template
 * specifier, allowing grouping parentheses around the literal (#1063).
 * @param {string} text
 * @param {number} openParen
 * @returns {ScannedLiteral | undefined}
 */
function scanCallSpecifierArgument(text, openParen) {
  if (text[openParen] !== "(") return undefined;
  let cursor = skipTrivia(text, openParen + 1);
  let wrapperCount = 0;
  while (text[cursor] === "(") {
    wrapperCount += 1;
    cursor = skipTrivia(text, cursor + 1);
  }
  const lit = scanSpecifierString(text, cursor);
  if (lit === undefined) return undefined;
  let after = skipTrivia(text, lit.end);
  for (let w = 0; w < wrapperCount; w += 1) {
    if (text[after] !== ")") return undefined;
    after = skipTrivia(text, after + 1);
  }
  return text[after] === ")" || text[after] === "," ? lit : undefined;
}

/**
 * Find the call `(` for a direct or parenthesized `require(...)` callee
 * (`require("fs")`, `(require)("fs")`, `((require))?.("fs")`) (#1063).
 * @param {string} text
 * @param {number} wordStart
 * @param {number} wordEnd
 * @param {Array<{ kind: "call" | "group" | "control" | "function-expr", keyword: string | null, openIndex: number, sawSemicolon: boolean, braceDepth: number }>} parenContext
 * @returns {number}
 */
function findBuiltinCallOpen(text, wordStart, wordEnd, parenContext) {
  let k = skipTrivia(text, wordEnd);
  if (text[k] === "?" && text[k + 1] === ".") k = skipTrivia(text, k + 2);
  if (text[k] === "(") return k;
  let pos = wordEnd;
  let frameIndex = parenContext.length - 1;
  let currentStart = wordStart;
  let lifted = false;
  while (frameIndex >= 0) {
    const frame = parenContext[frameIndex];
    if (frame?.kind !== "group") break;
    if (skipTrivia(text, frame.openIndex + 1) !== currentStart) break;
    const closePos = skipTrivia(text, pos);
    if (text[closePos] !== ")") break;
    pos = closePos + 1;
    currentStart = frame.openIndex;
    frameIndex -= 1;
    lifted = true;
  }
  if (!lifted) return -1;
  let after = skipTrivia(text, pos);
  if (text[after] === "?" && text[after + 1] === ".") after = skipTrivia(text, after + 2);
  return text[after] === "(" ? after : -1;
}

/**
 * @typedef {{
 *   kind: "call" | "group" | "control" | "function-expr",
 *   keyword: string | null,
 *   openIndex: number,
 *   sawSemicolon: boolean,
 *   braceDepth: number,
 * }} ParenFrame
 */

/**
 * @typedef {{
 *   braceDepth: number,
 *   parenDepth: number,
 *   ternaryDepth: number,
 * }} LabelCandidate
 */

/**
 * @typedef {{ braceDepth: number, parenDepth: number }} TernaryDepth
 * @typedef {{ parenDepth: number, braceDepth: number }} ClassExprDepth
 * @typedef {{ kind: "template" | "interp", depth: number }} TemplateFrame
 */

/**
 * @typedef {{
 *   lineBreakBefore: boolean,
 *   asiAfterRestricted: boolean,
 *   afterControlParen: boolean,
 *   afterControlKeyword: string | null,
 *   afterArrow: boolean,
 *   afterOptionalChain: boolean,
 *   afterFuncExprParen: boolean,
 *   pendingLabelBefore: LabelCandidate | null,
 * }} TokenContext
 */

/**
 * @typedef {{
 *   start: number,
 *   afterDot: boolean,
 *   declarationAfterLineBreak: boolean,
 *   topParen: ParenFrame | undefined,
 *   inForHeader: boolean,
 * }} IdentifierContext
 */

/**
 * @param {string} text
 * @param {number} start
 * @returns {{ word: string, end: number }}
 */
function scanWordAt(text, start) {
  if (start >= text.length || !isIdStartChar(text[start] ?? "")) {
    return { word: "", end: start };
  }
  let end = start + 1;
  while (end < text.length && isIdPartChar(text[end] ?? "")) end += 1;
  return { word: text.slice(start, end), end };
}

/**
 * @param {string} text
 * @param {number} k
 * @returns {boolean}
 */
function isExportClauseStart(text, k) {
  if (text[k] === "{" || text[k] === "*") return true;
  if (!isIdStartChar(text[k] ?? "")) return false;
  if (text.slice(k, k + 4) !== "type" || isIdPartChar(text[k + 4] ?? "")) {
    return false;
  }
  const k2 = skipTrivia(text, k + 4);
  return text[k2] === "{" || text[k2] === "*";
}

class SpecifierScanner {
  /** @type {ScannedLiteral[]} */
  specifiers = [];
  /** @type {TemplateFrame[]} */
  stack = [];
  /** @type {TokenKind} */
  lastToken = "none";
  lastKeyword = "";
  lastKeywordWasForDeclaration = false;
  inModuleClause = false;
  /** @type {ParenFrame[]} */
  parenContext = [];
  /** @type {boolean[]} */
  braceContext = [];
  lastClosedControl = false;
  /** @type {string | null} */
  lastClosedControlKeyword = null;
  lastWasArrow = false;
  lastWasOptionalChain = false;
  inStatementStart = true;
  pendingFuncExpr = false;
  lastClosedFuncExpr = false;
  /** @type {ClassExprDepth[]} */
  pendingClassExprDepths = [];
  /** @type {number[]} */
  switchBodyDepths = [];
  /** @type {LabelCandidate[]} */
  pendingSwitchLabels = [];
  /** @type {LabelCandidate | null} */
  pendingLabelCandidate = null;
  /** @type {TernaryDepth[]} */
  ternaryDepths = [];
  lineBreakBeforeToken = false;
  i = 0;
  /** @type {TokenContext} */
  tok = {
    lineBreakBefore: false,
    asiAfterRestricted: false,
    afterControlParen: false,
    afterControlKeyword: null,
    afterArrow: false,
    afterOptionalChain: false,
    afterFuncExprParen: false,
    pendingLabelBefore: null,
  };

  /**
   * @param {string} text
   */
  constructor(text) {
    this.text = text;
    this.n = text.length;
  }

  collect() {
    while (this.i < this.n) {
      const top = this.stack.at(-1);
      const ch = this.text[this.i] ?? "";
      if (top?.kind === "template") {
        this.consumeTemplateChar(ch);
        continue;
      }
      if (this.consumeTrivia(ch)) continue;
      this.snapshotTokenContext();
      this.consumeToken(ch);
    }
    return this.specifiers;
  }

  /**
   * @param {string} ch
   */
  consumeTemplateChar(ch) {
    if (ch === "\\") {
      this.i += 2;
      return;
    }
    if (ch === "`") {
      this.stack.pop();
      this.i += 1;
      this.lastToken = "value";
      this.lastKeyword = "";
      this.inStatementStart = false;
      return;
    }
    if (ch === "$" && this.text[this.i + 1] === "{") {
      this.stack.push({ kind: "interp", depth: 1 });
      this.i += 2;
      this.lastToken = "punct";
      this.lastKeyword = "";
      this.inModuleClause = false;
      this.inStatementStart = false;
      return;
    }
    this.i += 1;
  }

  /**
   * @param {string} ch
   * @returns {boolean}
   */
  consumeTrivia(ch) {
    if (isSpaceChar(ch)) {
      if (isLineTerminatorChar(ch)) this.lineBreakBeforeToken = true;
      this.i += 1;
      return true;
    }
    if (ch === "/" && this.text[this.i + 1] === "/") {
      this.i = skipLineComment(this.text, this.i + 2);
      return true;
    }
    if (ch === "/" && this.text[this.i + 1] === "*") {
      this.skipBlockCommentTrivia();
      return true;
    }
    return false;
  }

  skipBlockCommentTrivia() {
    this.i += 2;
    while (
      this.i < this.n &&
      !(this.text[this.i] === "*" && this.text[this.i + 1] === "/")
    ) {
      if (isLineTerminatorChar(this.text[this.i] ?? "")) {
        this.lineBreakBeforeToken = true;
      }
      this.i += 1;
    }
    if (this.i < this.n) this.i += 2;
  }

  snapshotTokenContext() {
    const lineBreakBefore = this.lineBreakBeforeToken;
    this.lineBreakBeforeToken = false;
    const asiAfterRestricted =
      lineBreakBefore &&
      (this.lastToken === "keyword" || this.lastToken === "value") &&
      ASI_RESTRICTED_KEYWORDS.has(this.lastKeyword);
    const afterControlParen = this.lastClosedControl;
    const afterControlKeyword = afterControlParen
      ? this.lastClosedControlKeyword
      : null;
    this.lastClosedControl = false;
    this.lastClosedControlKeyword = null;
    const afterArrow = this.lastWasArrow;
    this.lastWasArrow = false;
    const afterOptionalChain = this.lastWasOptionalChain;
    this.lastWasOptionalChain = false;
    const afterFuncExprParen = this.lastClosedFuncExpr;
    this.lastClosedFuncExpr = false;
    const pendingLabelBefore = this.pendingLabelCandidate;
    this.pendingLabelCandidate = null;
    this.tok = {
      lineBreakBefore,
      asiAfterRestricted,
      afterControlParen,
      afterControlKeyword,
      afterArrow,
      afterOptionalChain,
      afterFuncExprParen,
      pendingLabelBefore,
    };
  }

  /**
   * @param {string} ch
   */
  consumeToken(ch) {
    if (this.tryRegexLiteral(ch)) return;
    if (this.tryQuotedLiteral(ch)) return;
    if (this.tryTemplateStart(ch)) return;
    if (isIdStartChar(ch)) {
      this.scanIdentifier();
      return;
    }
    if (ch >= "0" && ch <= "9") {
      this.scanNumber();
      return;
    }
    if (this.consumeInterpolationBrace(ch)) return;
    this.scanPunctuation(ch);
  }

  /**
   * @param {string} ch
   * @returns {boolean}
   */
  tryRegexLiteral(ch) {
    if (ch !== "/" || !isRegexAllowed(this.lastToken, this.lastKeyword)) {
      return false;
    }
    const end = scanRegexLiteral(this.text, this.i);
    if (end === -1) return false;
    this.i = end;
    this.lastToken = "value";
    this.lastKeyword = "";
    this.inStatementStart = false;
    return true;
  }

  /**
   * @param {string} ch
   * @returns {boolean}
   */
  tryQuotedLiteral(ch) {
    if (ch !== "'" && ch !== '"') return false;
    const lit = scanQuotedLiteral(this.text, this.i);
    if (lit === undefined) {
      this.i += 1;
      this.lastToken = "punct";
      this.lastKeyword = "";
      this.inStatementStart = false;
      return true;
    }
    this.i = lit.end;
    this.lastToken = "value";
    this.lastKeyword = "";
    this.inStatementStart = false;
    return true;
  }

  /**
   * @param {string} ch
   * @returns {boolean}
   */
  tryTemplateStart(ch) {
    if (ch !== "`") return false;
    this.stack.push({ kind: "template", depth: 0 });
    this.i += 1;
    return true;
  }

  scanNumber() {
    this.i = scanNumberLiteral(this.text, this.i);
    this.lastToken = "value";
    this.lastKeyword = "";
    this.inStatementStart = false;
  }

  /**
   * @param {string} ch
   * @returns {boolean}
   */
  consumeInterpolationBrace(ch) {
    const top = this.stack.at(-1);
    if (top?.kind !== "interp") return false;
    if (ch === "{") {
      top.depth += 1;
      return false;
    }
    if (ch !== "}") return false;
    top.depth -= 1;
    if (top.depth !== 0) return false;
    this.stack.pop();
    this.i += 1;
    return true;
  }

  scanIdentifier() {
    const start = this.i;
    let end = start + 1;
    while (end < this.n && isIdPartChar(this.text[end] ?? "")) end += 1;
    this.i = end;
    const word = this.text.slice(start, end);
    const afterDot = this.lastToken === "dot";
    const declarationAfterLineBreak =
      (this.tok.lineBreakBefore && this.lastToken === "value") ||
      this.tok.asiAfterRestricted;
    const topParen = this.parenContext.at(-1);
    const inForHeader =
      topParen?.kind === "control" &&
      topParen.keyword === "for" &&
      topParen.braceDepth === this.braceContext.length &&
      !topParen.sawSemicolon;
    if (!afterDot && (this.inStatementStart || this.tok.asiAfterRestricted)) {
      this.pendingLabelCandidate = {
        braceDepth: this.braceContext.length,
        parenDepth: this.parenContext.length,
        ternaryDepth: this.ternaryDepths.length,
      };
    }
    /** @type {IdentifierContext} */
    const info = {
      start,
      afterDot,
      declarationAfterLineBreak,
      topParen,
      inForHeader,
    };
    if (this.handleIdentifierKeyword(word, info)) return;
    if (word === "await" && this.lastToken === "value" && this.lastKeyword === "for") {
      return;
    }
    this.finishIdentifier(word, info);
  }

  /**
   * @param {string} word
   * @param {IdentifierContext} info
   * @returns {boolean}
   */
  handleIdentifierKeyword(word, info) {
    if (word === "require" && !info.afterDot) {
      this.scanRequireKeyword(word, info.start);
      return true;
    }
    if (word === "import" && this.lastToken !== "dot") {
      this.scanImportKeyword(word);
      return true;
    }
    if (word === "export" && this.lastToken !== "dot") {
      this.scanExportKeyword(word);
      return true;
    }
    if (word === "from" && this.lastToken !== "dot" && this.inModuleClause) {
      this.scanFromKeyword(word);
      return true;
    }
    if (word === "function" && !info.afterDot) {
      this.scanFunctionKeyword(word, info.declarationAfterLineBreak);
      return true;
    }
    if (word === "class" && !info.afterDot) {
      this.scanClassKeyword(word, info.declarationAfterLineBreak);
      return true;
    }
    if (!info.afterDot && (word === "case" || word === "default")) {
      this.recordSwitchLabelCandidate(word);
    }
    return false;
  }

  /**
   * @param {string} word
   * @param {number} start
   */
  scanRequireKeyword(word, start) {
    const callOpen = findBuiltinCallOpen(this.text, start, this.i, this.parenContext);
    if (callOpen !== -1) {
      const lit = scanCallSpecifierArgument(this.text, callOpen);
      if (lit !== undefined) this.specifiers.push(lit);
    }
    this.lastToken = "value";
    this.lastKeyword = word;
    this.inModuleClause = false;
    this.inStatementStart = false;
  }

  /**
   * @param {string} word
   */
  scanImportKeyword(word) {
    const k = skipTrivia(this.text, this.i);
    const next = this.text[k] ?? "";
    if (next === "'" || next === '"') {
      if (this.consumeQuotedSpecifierLiteral(k)) return;
    } else if (next === "(") {
      this.consumeDynamicImport(k);
      return;
    } else {
      this.inModuleClause = next === "{" || next === "*" || isIdStartChar(next);
    }
    this.lastToken = "keyword";
    this.lastKeyword = word;
    this.inStatementStart = false;
  }

  /**
   * @param {number} k
   * @returns {boolean}
   */
  consumeQuotedSpecifierLiteral(k) {
    const lit = scanQuotedLiteral(this.text, k);
    if (lit === undefined) return false;
    this.specifiers.push(lit);
    this.i = lit.end;
    this.lastToken = "value";
    this.lastKeyword = "";
    this.inModuleClause = false;
    this.inStatementStart = false;
    return true;
  }

  /**
   * @param {number} k
   */
  consumeDynamicImport(k) {
    const lit = scanCallSpecifierArgument(this.text, k);
    if (lit !== undefined) this.specifiers.push(lit);
    this.inModuleClause = false;
    this.lastToken = "value";
    this.lastKeyword = "";
    this.inStatementStart = false;
  }

  /**
   * @param {string} word
   */
  scanExportKeyword(word) {
    const k = skipTrivia(this.text, this.i);
    this.inModuleClause = isExportClauseStart(this.text, k);
    this.lastToken = "keyword";
    this.lastKeyword = word;
    this.inStatementStart = true;
  }

  /**
   * @param {string} word
   */
  scanFromKeyword(word) {
    const k = skipTrivia(this.text, this.i);
    const next = this.text[k] ?? "";
    if ((next === "'" || next === '"') && this.consumeQuotedSpecifierLiteral(k)) {
      return;
    }
    this.lastToken = "value";
    this.lastKeyword = word;
    this.inStatementStart = false;
  }

  /**
   * @param {string} word
   * @param {boolean} declarationAfterLineBreak
   */
  scanFunctionKeyword(word, declarationAfterLineBreak) {
    if (!this.inStatementStart && !declarationAfterLineBreak) {
      this.pendingFuncExpr = true;
    }
    this.lastToken = "keyword";
    this.lastKeyword = word;
    this.inStatementStart = false;
  }

  /**
   * @param {string} word
   * @param {boolean} declarationAfterLineBreak
   */
  scanClassKeyword(word, declarationAfterLineBreak) {
    const nextChar = this.text[skipTrivia(this.text, this.i)] ?? "";
    if (
      !this.inStatementStart &&
      !declarationAfterLineBreak &&
      nextChar !== ":" &&
      nextChar !== "("
    ) {
      this.pendingClassExprDepths.push({
        parenDepth: this.parenContext.length,
        braceDepth: this.braceContext.length,
      });
    }
    this.lastToken = "keyword";
    this.lastKeyword = word;
    this.inStatementStart = false;
  }

  /**
   * @param {string} word
   */
  recordSwitchLabelCandidate(word) {
    const switchDepth = this.switchBodyDepths.at(-1);
    const isDefaultLabel =
      word !== "default" || this.text[skipTrivia(this.text, this.i)] === ":";
    if (
      switchDepth !== undefined &&
      this.braceContext.length === switchDepth &&
      (word === "case" || isDefaultLabel)
    ) {
      this.pendingSwitchLabels.push({
        braceDepth: this.braceContext.length,
        parenDepth: this.parenContext.length,
        ternaryDepth: this.ternaryDepths.length,
      });
    }
  }

  /**
   * @param {string} word
   * @param {IdentifierContext} info
   */
  finishIdentifier(word, info) {
    const isForDeclaration = this.isForDeclarationKeyword(word, info);
    const isForOfOperator = this.isForOfOperator(word, info.inForHeader);
    const regexKeyword =
      (word !== "of" || isForOfOperator) &&
      REGEX_ALLOWED_WORDS.has(word) &&
      !info.afterDot;
    this.updateIdentifierStatementStart(
      word,
      info.afterDot,
      info.declarationAfterLineBreak,
    );
    this.lastToken = regexKeyword ? "keyword" : "value";
    this.lastKeyword = info.afterDot ? "" : word;
    this.lastKeywordWasForDeclaration = info.afterDot ? false : isForDeclaration;
  }

  /**
   * @param {string} word
   * @param {IdentifierContext} info
   * @returns {boolean}
   */
  isForDeclarationKeyword(word, info) {
    const firstForHeaderToken =
      info.topParen !== undefined &&
      skipTrivia(this.text, info.topParen.openIndex + 1) === info.start;
    let isDeclaration =
      info.inForHeader && firstForHeaderToken && FOR_DECLARATION_WORDS.has(word);
    if (isDeclaration && word === "using") {
      const next = scanWordAt(this.text, skipTrivia(this.text, this.i));
      if (next.word === "of") {
        const after = scanWordAt(this.text, skipTrivia(this.text, next.end));
        isDeclaration = after.word === "of";
      }
    }
    return isDeclaration;
  }

  /**
   * @param {string} word
   * @param {boolean} inForHeader
   * @returns {boolean}
   */
  isForOfOperator(word, inForHeader) {
    return (
      word === "of" &&
      inForHeader &&
      this.lastToken === "value" &&
      !(FOR_DECLARATION_WORDS.has(this.lastKeyword) && this.lastKeywordWasForDeclaration)
    );
  }

  /**
   * @param {string} word
   * @param {boolean} afterDot
   * @param {boolean} declarationAfterLineBreak
   */
  updateIdentifierStatementStart(word, afterDot, declarationAfterLineBreak) {
    if (word === "async" && !afterDot) {
      if (declarationAfterLineBreak) this.inStatementStart = true;
      return;
    }
    const statementKeyword =
      word === "else" ||
      word === "do" ||
      word === "try" ||
      word === "finally" ||
      word === "default";
    this.inStatementStart = !afterDot && statementKeyword;
  }

  /**
   * @param {string} ch
   */
  scanPunctuation(ch) {
    if (ch === "?") {
      this.scanQuestion();
      return;
    }
    if (ch === ":") {
      this.scanColon();
      return;
    }
    if (ch === "(") {
      this.scanOpenParen();
      return;
    }
    if (ch === ")") {
      this.scanCloseParen();
      return;
    }
    if (ch === "]") {
      this.scanCloseBracket();
      return;
    }
    if (ch === "{") {
      this.scanOpenBrace();
      return;
    }
    if (ch === "}") {
      this.scanCloseBrace();
      return;
    }
    if (ch === ";") {
      this.scanSemicolon();
      return;
    }
    this.scanOtherPunctuation(ch);
  }

  scanQuestion() {
    if (this.text[this.i + 1] === ".") {
      this.i += 2;
      this.lastToken = "dot";
      this.lastKeyword = "";
      this.lastWasOptionalChain = true;
      this.inStatementStart = false;
      return;
    }
    if (this.text[this.i + 1] === "?") {
      this.i += 2;
      this.lastToken = "punct";
      this.lastKeyword = "";
      this.inStatementStart = false;
      return;
    }
    this.ternaryDepths.push({
      braceDepth: this.braceContext.length,
      parenDepth: this.parenContext.length,
    });
    this.i += 1;
    this.lastToken = "punct";
    this.lastKeyword = "";
    this.inStatementStart = false;
  }

  scanColon() {
    if (this.matchesPendingSwitchLabel()) {
      this.pendingSwitchLabels.pop();
      this.consumeLabelColon();
      return;
    }
    if (this.matchesPendingLabelCandidate()) {
      this.consumeLabelColon();
      return;
    }
    this.popTernaryIfMatching();
    this.i += 1;
    this.lastToken = "punct";
    this.lastKeyword = "";
    this.inStatementStart = false;
  }

  /**
   * @returns {boolean}
   */
  matchesPendingSwitchLabel() {
    const label = this.pendingSwitchLabels.at(-1);
    return (
      label?.braceDepth === this.braceContext.length &&
      label.parenDepth === this.parenContext.length &&
      label.ternaryDepth === this.ternaryDepths.length
    );
  }

  /**
   * @returns {boolean}
   */
  matchesPendingLabelCandidate() {
    const label = this.tok.pendingLabelBefore;
    return (
      label !== null &&
      label.braceDepth === this.braceContext.length &&
      label.parenDepth === this.parenContext.length &&
      label.ternaryDepth === this.ternaryDepths.length
    );
  }

  popTernaryIfMatching() {
    const ternary = this.ternaryDepths.at(-1);
    if (
      ternary?.braceDepth === this.braceContext.length &&
      ternary.parenDepth === this.parenContext.length
    ) {
      this.ternaryDepths.pop();
    }
  }

  consumeLabelColon() {
    this.i += 1;
    this.lastToken = "none";
    this.lastKeyword = "";
    this.inStatementStart = true;
    this.inModuleClause = false;
  }

  scanOpenParen() {
    const control =
      (this.lastToken === "keyword" || this.lastToken === "value") &&
      CONTROL_FLOW_PAREN_WORDS.has(this.lastKeyword);
    /** @type {"call" | "group" | "control" | "function-expr"} */
    let frameKind = "group";
    /** @type {string | null} */
    let frameKeyword = null;
    if (this.pendingFuncExpr) {
      frameKind = "function-expr";
      this.pendingFuncExpr = false;
    } else if (control) {
      frameKind = "control";
      frameKeyword = this.lastKeyword;
    } else if (this.lastToken === "value" || this.tok.afterOptionalChain) {
      frameKind = "call";
    }
    this.parenContext.push({
      kind: frameKind,
      keyword: frameKeyword,
      openIndex: this.i,
      sawSemicolon: false,
      braceDepth: this.braceContext.length,
    });
    this.i += 1;
    this.lastToken = "punct";
    this.lastKeyword = "";
    this.inStatementStart = false;
    this.inModuleClause = false;
  }

  scanCloseParen() {
    const closedFrame = this.parenContext.pop();
    const isFuncExpr = closedFrame?.kind === "function-expr";
    const control = closedFrame?.kind === "control";
    this.lastClosedControl = control;
    const closedKeyword = closedFrame?.keyword ?? null;
    this.lastClosedControlKeyword = control ? closedKeyword : null;
    this.lastClosedFuncExpr = isFuncExpr;
    this.i += 1;
    this.lastToken = control ? "punct" : "value";
    this.lastKeyword = "";
    this.inStatementStart = control;
    this.inModuleClause = false;
  }

  scanCloseBracket() {
    this.i += 1;
    this.lastToken = "value";
    this.lastKeyword = "";
    this.inStatementStart = false;
    this.inModuleClause = false;
  }

  /**
   * @returns {boolean}
   */
  consumePendingClassExprBrace() {
    if (this.tok.afterFuncExprParen) return false;
    const pending = this.pendingClassExprDepths.at(-1);
    if (pending === undefined) return false;
    if (
      pending.parenDepth !== this.parenContext.length ||
      pending.braceDepth !== this.braceContext.length
    ) {
      return false;
    }
    this.pendingClassExprDepths.pop();
    return true;
  }

  /**
   * @param {boolean} isClassExprBrace
   * @returns {boolean}
   */
  isObjectBrace(isClassExprBrace) {
    if (isClassExprBrace || this.tok.afterFuncExprParen) return true;
    if (
      this.tok.afterControlParen ||
      this.tok.afterArrow ||
      this.tok.asiAfterRestricted
    ) {
      return false;
    }
    return (
      this.lastToken === "punct" ||
      (this.lastToken === "keyword" && OBJECT_EXPR_KEYWORDS.has(this.lastKeyword))
    );
  }

  scanOpenBrace() {
    const isClassExprBrace = this.consumePendingClassExprBrace();
    const objectBrace = this.isObjectBrace(isClassExprBrace);
    this.braceContext.push(objectBrace);
    if (this.tok.afterControlParen && this.tok.afterControlKeyword === "switch") {
      this.switchBodyDepths.push(this.braceContext.length);
    }
    this.pendingFuncExpr = false;
    this.i += 1;
    this.lastToken = "punct";
    this.lastKeyword = "";
    this.inStatementStart =
      !objectBrace || this.tok.afterFuncExprParen || isClassExprBrace;
  }

  /**
   * @param {number} closingBraceDepth
   */
  closeSwitchBody(closingBraceDepth) {
    if (this.switchBodyDepths.at(-1) !== closingBraceDepth) return;
    this.switchBodyDepths.pop();
    while (
      this.pendingSwitchLabels.length > 0 &&
      (this.pendingSwitchLabels.at(-1)?.braceDepth ?? 0) >= closingBraceDepth
    ) {
      this.pendingSwitchLabels.pop();
    }
  }

  scanCloseBrace() {
    const closingBraceDepth = this.braceContext.length;
    this.closeSwitchBody(closingBraceDepth);
    const objectBrace = this.braceContext.pop() === true;
    this.pendingFuncExpr = false;
    this.i += 1;
    this.lastToken = objectBrace ? "value" : "punct";
    this.lastKeyword = "";
    this.inStatementStart = !objectBrace;
  }

  scanSemicolon() {
    const topForFrame = this.parenContext.at(-1);
    if (
      topForFrame?.kind === "control" &&
      topForFrame.keyword === "for" &&
      topForFrame.braceDepth === this.braceContext.length
    ) {
      topForFrame.sawSemicolon = true;
    }
    this.pendingFuncExpr = false;
    this.i += 1;
    this.lastToken = "none";
    this.lastKeyword = "";
    this.inStatementStart = true;
    this.inModuleClause = false;
  }

  /**
   * @param {string} ch
   */
  scanOtherPunctuation(ch) {
    if (this.text.startsWith("...", this.i)) {
      this.scanSpread();
      return;
    }
    if (
      (ch === "+" && this.text[this.i + 1] === "+") ||
      (ch === "-" && this.text[this.i + 1] === "-")
    ) {
      this.scanIncrement();
      return;
    }
    if (ch === ".") {
      this.scanDot();
      return;
    }
    if (ch === "=" && this.text[this.i + 1] === ">") {
      this.scanArrow();
      return;
    }
    if (ch === "*" || ch === ",") {
      this.scanStarOrComma();
      return;
    }
    this.scanUnknown();
  }

  scanSpread() {
    this.i += 3;
    this.lastToken = "punct";
    this.lastKeyword = "";
    this.inStatementStart = false;
    this.inModuleClause = false;
  }

  scanIncrement() {
    this.i += 2;
    if (this.lastToken !== "value") this.lastToken = "punct";
    this.lastKeyword = "";
    this.inStatementStart = false;
    this.inModuleClause = false;
  }

  scanDot() {
    this.i += 1;
    this.lastToken = "dot";
    this.lastKeyword = "";
    this.inStatementStart = false;
    this.inModuleClause = false;
  }

  scanArrow() {
    this.i += 2;
    this.lastToken = "punct";
    this.lastKeyword = "";
    this.lastWasArrow = true;
    this.inStatementStart = false;
    this.inModuleClause = false;
  }

  scanStarOrComma() {
    this.i += 1;
    this.lastToken = "punct";
    this.lastKeyword = "";
    this.inStatementStart = false;
  }

  scanUnknown() {
    this.i += 1;
    this.lastToken = "punct";
    this.lastKeyword = "";
    this.inStatementStart = false;
    this.inModuleClause = false;
  }
}

/**
 * Collect actual JS module specifier string literals (static import/export
 * `from`, side-effect `import`, dynamic `import(...)` and `require(...)`)
 * while skipping comments, string/template data and regex literals (#776).
 * Template interpolations `${...}` are scanned as code; template specifiers
 * are accepted only without interpolation. Only literal spans are returned so
 * rewriting preserves every other byte verbatim.
 * @param {string} text
 * @returns {ScannedLiteral[]}
 */
function collectSpecifierLiterals(text) {
  return new SpecifierScanner(text).collect();
}

/**
 * Rewrite actual bare builtin module specifiers (`from "fs"`,
 * `import("path")`, `require("os")`, ...) to their `node:` form in
 * finished bundle text, keeping the header claim above true for the
 * shipped artifact (#666). `--target=bun` is kept for the bundles
 * themselves (CLI shebang, `import.meta.main`); the scanner skips
 * comments and string/template data so literal bytes are never rewritten
 * (#776), tracks control-flow `)` so regex literals after statements are
 * skipped too, and a residual actual bare builtin fails closed instead of
 * shipping a false claim.
 * @param {string} text
 * @returns {string}
 */
export function normalizeBuiltinSpecifierText(text) {
  let rewritten = "";
  let lastIndex = 0;
  for (const specifier of collectSpecifierLiterals(text)) {
    if (!BARE_BUILTIN_SPECIFIERS.has(specifier.value)) continue;
    rewritten += text.slice(lastIndex, specifier.contentStart);
    rewritten += "node:";
    lastIndex = specifier.contentStart;
  }
  rewritten += text.slice(lastIndex);
  for (const specifier of collectSpecifierLiterals(rewritten)) {
    if (BARE_BUILTIN_SPECIFIERS.has(specifier.value)) {
      fail(
        `still references bare builtin specifier "${specifier.value}" (node:-only claim)`,
      );
    }
  }
  return rewritten;
}

/**
 * Normalize builtin specifiers in one finished bundle file and write it
 * when changed; residual bare builtins fail the build.
 * @param {string} file bundle path inside dist/
 */
function normalizeBuiltinSpecifiers(file) {
  const text = readFileSync(file, "utf8");
  let rewritten;
  try {
    rewritten = normalizeBuiltinSpecifierText(text);
  } catch (error) {
    if (error instanceof BuildFailure) fail(`bundle ${file} ${error.message}`);
    throw error;
  }
  if (rewritten !== text) writeFileSync(file, rewritten);
}

function main() {
  // Containment: DIST_DIR is built by join(ROOT, "dist") directly, so its
  // parent is always the package root — assert it before any recursive rm.
  if (dirname(DIST_DIR) !== ROOT) {
    fail(`refusing to clean unexpected dist path: ${DIST_DIR}`);
  }
  rmSync(DIST_DIR, { recursive: true, force: true });

  // 1. Type gate + dist/core emit (same compiler pass prepack ran before).
  const tscBin = join(ROOT, "node_modules", "typescript", "bin", "tsc");
  if (!existsSync(tscBin)) {
    fail("typescript not installed (run `bun install` first); expected node_modules/typescript/bin/tsc");
  }
  runStep("tsc", process.execPath, [tscBin, "-p", "tsconfig.build.json"]);

  // #1303: tsc passes source specifiers through verbatim, so the
  // tsc-emitted core artifact gets the same rewrite/fail-closed pass
  // as the bundles (#666) immediately after the tsc emit.
  normalizeBuiltinSpecifiers(join(DIST_DIR, "core", "index.js"));

  // 2-3. Single-file bundles for the shipped entrypoints (package.json
  // `exports["."].default` and `bin`), so each loads copied alone (#394).
  runStep("bun build (plugin)", "bun", [
    "build",
    "src/plugin/index.ts",
    "--target=bun",
    "--format=esm",
    "--outfile=dist/plugin/index.js",
  ]);
  runStep("bun build (cli)", "bun", [
    "build",
    "src/cli/index.ts",
    "--target=bun",
    "--format=esm",
    "--outfile=dist/cli/index.js",
  ]);
  // The terminal half (`exports["./tui"]`). OpenCode supplies these modules.
  runStep("bun build (tui)", "bun", [
    "build",
    "src/tui/index.ts",
    "--target=bun",
    "--format=esm",
    "--external=@opentui/solid",
    "--external=solid-js",
    "--outfile=dist/tui/index.js",
  ]);

  // #666: Bun strips `node:` in --target=bun output; restore the node:
  // spelling in both bundles (and fail if any bare builtin remains) so
  // the shipped artifacts match the header claim.
  normalizeBuiltinSpecifiers(join(DIST_DIR, "plugin", "index.js"));
  normalizeBuiltinSpecifiers(join(DIST_DIR, "cli", "index.js"));
  normalizeBuiltinSpecifiers(join(DIST_DIR, "tui", "index.js"));

  // #451: the shipped `bin` entry must be executable as shipped. `dist/`
  // is gitignored build output, so the mode cannot ride in git; the build
  // sets 0755 on the bundle and `npm pack` preserves that mode in the
  // tarball. At 0644, direct execution (`./dist/cli/index.js doctor`)
  // died EACCES before main() ran — only npm install's chmod masked it.
  try {
    chmodSync(join(DIST_DIR, "cli", "index.js"), 0o755);
  } catch (error) {
    fail(`chmod 0755 on dist/cli/index.js failed: ${error instanceof Error ? error.message : String(error)}`);
  }

  console.error("build: ok (dist/core/index.js via tsc; dist/plugin/index.js + dist/cli/index.js + dist/tui/index.js bundled standalone; bin chmod 0755)");
}

/**
 * Compare canonical real paths so invoking build.mjs through a symlink still
 * triggers the direct-run build, while ordinary imports stay side-effect-free.
 * @param {string | undefined} entryPath
 * @param {string} moduleUrl
 * @returns {boolean}
 */
export function isDirectRunPath(entryPath, moduleUrl) {
  if (entryPath === undefined) return false;
  /**
   * @param {string} filePath
   * @returns {string}
   */
  const canonical = (filePath) => {
    try {
      return realpathSync(filePath);
    } catch {
      return resolve(filePath);
    }
  };
  return canonical(entryPath) === canonical(fileURLToPath(moduleUrl));
}

const isDirectScriptRun = isDirectRunPath(process.argv[1], import.meta.url);
if (isDirectScriptRun) {
  try {
    main();
  } catch (error) {
    if (!(error instanceof BuildFailure)) throw error;
    // Never leave a partial dist/ behind (e.g. tsc output without the
    // standalone bundles): clean it up before reporting the failure. Keep
    // the same containment guard main() uses before any recursive rm.
    if (dirname(DIST_DIR) === ROOT) {
      try {
        rmSync(DIST_DIR, { recursive: true, force: true });
      } catch (cleanupError) {
        console.error(
          `build: cleanup of ${DIST_DIR} failed: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
        );
      }
    }
    // Setting exitCode instead of calling process.exit lets queued stderr
    // writes (child diagnostics + this failure line) flush before exit.
    console.error(`build: ${error.message}`);
    process.exitCode = 1;
  }
}
