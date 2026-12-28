#!/usr/bin/env node
/**
 * Zero-dependency lint for the greenfield tree (M2):
 *  1. no imports/refs into legacy_quarantine/ from src/ or tests/
 *  2. no focused/skipped tests (.skip/.skipIf/.only/.if/xit/xdescribe/xtest,
 *     incl. spaces/newlines/comments after the dot, bracketed, chained
 *     and unicode/hex-escaped call forms; #506/#507) in src/ or tests/
 *  3. no fail-open empty catch blocks in src/: a try/catch body, or a
 *     promise `.catch(...)` handler, that after stripping comments holds
 *     no effectful statement (empty, `;`-only, comment-only, made only
 *     of noop statements such as `void 0;` / a bare literal or identifier,
 *     or calls only to same-file noop functions with pure arguments).
 *     Promise `.catch`/`.then` spellings allow whitespace/comments,
 *     bracketed/computed keys and optional calls, and handler arguments
 *     are judged after peeling redundant grouping parentheses (#775).
 *  4. no explicit `any` type or `@ts-ignore`/`@ts-nocheck`/
 *     `@ts-expect-error` directive in src/ (#281 no-suppression gate):
 *     `any` is judged on masked code in type positions only, directives
 *     only in comment position.
 *
 * Scanner heuristic (best-effort, zero-dependency, linear-time):
 *  - `maskNonCode` blanks comments, string/template contents and regex
 *    literals (same length, newlines and quote delimiters preserved), so
 *    `catch{}` inside a string, a comment, or a template is not seen, and
 *    braces/parens inside them do not affect matching. Template
 *    interpolations `${...}` keep their code. Regex literals are found
 *    with a previous-token heuristic (a `/` after an operand is division;
 *    after an operator/`return`/etc. it may start a regex) — ambiguous
 *    cases such as `} / x` can be misread, which only risks a missed
 *    violation in that construct, never a false positive by itself.
 *  - Catch bodies are then judged on the masked text: split into
 *    top-level `;` statements; a body is a swallow iff every statement is
 *    empty or a noop statement (a simple noop operand, a pure literal
 *    expression such as a unary/array/object literal or a comma sequence
 *    of pure operands, a dead declaration with pure literal initialisers,
 *    a parenthesized operand, or a nested empty block — #1305). Anything
 *    else (return/throw/assign/call/control flow/...)
 *    is effectful and never flagged. Promise handlers are flagged only
 *    for the documented swallow shapes: an arrow/function body that is
 *    a noop body, `() => void <operand>`, `() => undefined`, or an
 *    expression body that is a pure literal/operand (`() => null`,
 *    `() => 42`, `() => x`, `() => ({})`, ... — #450, the exact
 *    try/catch bare-literal family in arrow form). Two-arg
 *    `.then(ok, onRejected)` judges the SECOND argument the same way;
 *    the first (fulfilled) argument is never a rejection handler
 *    (`runPromise.then(() => true)` race tags stay legal). Block bodies
 *    with an explicit `return` are deliberate handlers and stay
 *    unflagged, mirroring `catch { return 1; }`. An identifier handler
 *    (`.catch(handler)`) is judged only when the same file binds that
 *    name to a noop handler (#280: function declaration, const/let/var
 *    initialiser, or alias of one); imported, unknown and member
 *    handlers cannot be resolved locally and are not judged.
 *    The same same-file noop resolution judges call statements/expression
 *    bodies (#666): `catch { swallow(); }` / `() => swallow()` where
 *    `swallow` is bound in the same file to a noop handler (including a
 *    wrapper whose whole body only calls another such noop) and every
 *    argument is a pure literal expression is a swallow. Unknown,
 *    imported or member callees (`recover()`, `obj.noop()`) and calls
 *    with effectful arguments stay unjudged (effectful).
 *  - .skip/.skipIf/.only/.if are recognised after `.` (whitespace,
 *    newlines and comments between the dot and the modifier word are
 *    skipped — comments are masked to whitespace, #507) or `[...]` as
 *    modifier words (bracket contents are read back from the original
 *    text at the masked offsets — JS string escapes `\uXXXX`/`\u{...}`/
 *    `\xXX` and escaped identifiers such as `.\u0073kip` are decoded,
 *    #506), each followed — after optional whitespace/comments and
 *    optional further `.member`/`[...]` chain segments — by a call `(`.
 *    `xit`/`xdescribe`/`xtest` likewise allow whitespace before `(`, and
 *    renamed test-runner imports/aliases of bare skipped callables are
 *    tracked (#773).
 *  - #666: a modifier obtained as a value on a test/describe/it receiver
 *    (incl. import/assignment aliases of it) is flagged even without a
 *    following call — `const o = test.only`, `const { only } = test` —
 *    because binding the focused/skipped callable is the evasion.
 *    Non-test receivers keep the pre-existing call-only rule
 *    (`const only = cfg.only` stays legal). Grouped receivers/aliases,
 *    conditional aliases, dynamic `import("bun:test")` and CommonJS
 *    `require("bun:test")` namespaces/member chains, namespace-destructured
 *    aliases (`const { xit: f } = bt`) and optional-chained bracket members
 *    (`bt?.["test"]`) resolve the same way (#774/#764/#1194);
 *    call-result receivers (`makeTest().only`) and dynamic keys stay
 *    unclassified. Bracket keys are evaluated as constant string
 *    expressions: string-literal concatenation (`test["sk" + "ip"]`),
 *    constant-interpolated templates (``test[`sk${""}ip`]``) and
 *    TypeScript `as`/`satisfies` assertions (`test["only" as const]`)
 *    (#666/#1193).
 *  - No unbounded-input regexes: all scans are indexOf/char loops over
 *    the masked text (see the S8786 note below), and bracket-string
 *    extraction is capped so per-candidate work stays bounded.
 *
 * CLI behaviour is unchanged: run as a script it scans src/+tests/ under
 * the package root and exits 1 listing violations. Importing the module
 * (main-guard below) runs nothing and exposes the helpers for tests.
 */
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

// fileURLToPath decodes %20 etc.; URL.pathname keeps escapes and breaks
// scans on spaced checkout paths (CodeRabbit #111).
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SOURCE_DIRS = ["src", "tests"];
const SOURCE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
const LEGACY_REF = /legacy_quarantine/;
// Single-char JS whitespace test (\s semantics incl. U+00A0/U+2028/U+FEFF):
// linear Set lookup, no regex — importing the old \s* regex here would
// reintroduce the S8786 super-linear pattern this scanner replaced.
const WHITESPACE = new Set([
  " ", "\t", "\n", "\v", "\f", "\r", "\u00a0", "\u1680", "\u2000", "\u2001",
  "\u2002", "\u2003", "\u2004", "\u2005", "\u2006", "\u2007", "\u2008",
  "\u2009", "\u200a", "\u2028", "\u2029", "\u202f", "\u205f", "\u3000", "\ufeff",
]);
const REGEX_ALLOWED_WORDS = new Set([
  "return", "throw", "typeof", "case", "delete", "void", "in", "of",
  "instanceof", "yield", "await", "else", "do", "new",
]);
/** Cap for bracket-string extraction: skip/only/catch/skipIf are <=6 chars. */
const MAX_BRACKET_STRING = 64;
/** Cap for remembered previous-word tracking in the masker. */
const MAX_PREV_WORD = 32;
/** Dotted/bracketed test modifiers that focus or skip a test (#506). */
const FOCUSED_OR_SKIPPED_WORDS = new Set(["skip", "skipIf", "only", "if"]);

/**
 * @typedef {{ names: Set<string>, namespaces: Set<string>, skipped: Set<string> }} TestishState
 * @typedef {{ names: Set<string>, namespaces: Set<string> }} TestishNames
 * @typedef {{ pos: number, root: string | undefined, rootStart: number }} TestishReceiverState
 * @typedef {{ names: Set<string>, noopCounts: Map<string, number>, recordedDeclOffsets: Set<number>, reassignedNames: Set<string>, bindings: Map<string, number> }} NoopHandlerState
 * @typedef {{ refs: Array<{ root: string, firstSeg: string | undefined }>, moduleRefs: Array<{ specifier: string, segments: string[] }>, namespace: boolean }} AliasValue
 * @typedef {{ lhs: string, refs: Array<{ root: string, firstSeg: string | undefined }>, moduleRefs: Array<{ specifier: string, segments: string[] }>, namespace: boolean }} AliasBinding
 * @typedef {{ parsed: AliasValue, entries: Array<{ key: string, local: string }> }} DestructuredBinding
 * @typedef {{ root: string, firstSeg: string | undefined }} AliasRef
 * @typedef {{ specifier: string, segments: string[] }} ModuleRef
 * @typedef {{ root: string, firstSeg: string | undefined, end: number }} ReferenceChain
 * @typedef {{ kind: "paren", open: number, close: number, before: number } | { kind: "ident", name: string, start: number, before: number }} ArrowParams
 * @typedef {{ q: number, colon: number }} TernarySplit
 * @typedef {{ opStart: number, opEnd: number }} LogicalSplit
 * @typedef {{ paren: number, bracket: number, brace: number }} BracketDepth
 * @typedef {{ paren: number, bracket: number, brace: number, ternary: number }} RhsDepth
 * @typedef {{ start: number, end: number, line: boolean }} ScanComment
 * @typedef {{ start: number, end: number }} PathSpan
 */
/**
 * @param {string | undefined} ch
 * @returns {boolean}
 */
function isWhitespace(ch) {
  return ch !== undefined && WHITESPACE.has(ch);
}

/**
 * Opening bracket matching a closing bracket character (unmatched-char
 * fallback keeps the historical `{` default for `}`).
 * @param {string} ch
 * @returns {string}
 */
function matchingOpenChar(ch) {
  if (ch === ")") return "(";
  if (ch === "]") return "[";
  return "{";
}

/**
 * @param {string} text
 * @param {number} i
 * @returns {number}
 */
function skipWhitespace(text, i) {
  let at = i;
  while (at < text.length && isWhitespace(text[at])) at += 1;
  return at;
}

/**
 * @param {string} s
 * @returns {string}
 */
function trimWhitespace(s) {
  let lo = 0;
  let hi = s.length;
  while (lo < hi && isWhitespace(s[lo])) lo += 1;
  while (hi > lo && isWhitespace(s[hi - 1])) hi -= 1;
  return s.slice(lo, hi);
}

/**
 * @param {string | undefined} ch
 * @returns {boolean}
 */
function isIdStart(ch) {
  return (
    ch !== undefined &&
    ((ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z") || ch === "$" || ch === "_")
  );
}

/**
 * @param {string | undefined} ch
 * @returns {boolean}
 */
function isIdChar(ch) {
  return isIdStart(ch) || (ch !== undefined && ch >= "0" && ch <= "9");
}

/**
 * @param {string | undefined} ch
 * @returns {boolean}
 */
function isDigit(ch) {
  return ch !== undefined && ch >= "0" && ch <= "9";
}

/**
 * True when `word` occurs at `i` and is not continued by an identifier char.
 * @param {string} text
 * @param {number} i
 * @param {string} word
 * @returns {boolean}
 */
function startsWithWord(text, i, word) {
  return text.startsWith(word, i) && !isIdChar(text[i + word.length]);
}

/**
 * Index just past the matching close delimiter for the open delimiter at
 * `start`, or -1 if unclosed. Input is masked text, so delimiters inside
 * strings/comments/regexes have already been blanked.
 * @param {string} text
 * @param {number} start
 * @param {string} open
 * @param {string} close
 * @returns {number}
 */
function findMatching(text, start, open, close) {
  let depth = 0;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === open) depth += 1;
    else if (ch === close) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * End index (exclusive, past flags) of the regex literal starting at
 * `start`, or -1 when no closing `/` appears before end-of-line.
 * @param {string} text
 * @param {number} start
 * @returns {number}
 */
function findRegexEnd(text, start) {
  let inClass = false;
  let i = start + 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\n" || ch === "\r") return -1;
    if (ch === "\\") {
      if (i + 1 >= text.length) return -1;
      i += 2;
      continue;
    }
    if (ch === "[") inClass = true;
    else if (ch === "]") inClass = false;
    else if (ch === "/" && !inClass) return regexFlagsEnd(text, i);
    i += 1;
  }
  return -1;
}

/**
 * @param {string} text
 * @param {number} slashAt
 * @returns {number}
 */
function regexFlagsEnd(text, slashAt) {
  let j = slashAt + 1;
  while (j < text.length && isIdStart(text[j])) j += 1;
  return j;
}

/**
 * Blank comments, string/template contents and regex literals in `text`,
 * preserving length, newlines and quote/backtick delimiters. Code inside
 * template interpolations `${...}` is kept. Also records the spans of real
 * comments (not string/template/regex contents) so directive scans can tell
 * comment text from literal text.
 * @param {string} text
 * @returns {{ masked: string, comments: { start: number, end: number, line: boolean }[] }}
 */
function scanNonCode(text) {
  const out = text.split("");
  /** @type {{start: number, end: number, line: boolean}[]} */
  const comments = [];
  /** @type {{kind: string, depth: number}[]} */
  const stack = [];
  let prevChar = "";
  let postfixPair = false;
  let signSawOperand = false;
  let prevWord = "";
  let wordOpen = false;

  /**
   * @param {number} i
   */
  const blank = (i) => {
    if (i < text.length && out[i] !== "\n" && out[i] !== "\r") out[i] = " ";
  };
  /**
   * @param {number} from
   * @param {number} toExclusive
   */
  const blankRange = (from, toExclusive) => {
    for (let i = from; i < toExclusive && i < text.length; i += 1) blank(i);
  };
  const noteOperandEnd = () => {
    prevChar = ")";
    postfixPair = false;
    signSawOperand = false;
    prevWord = "";
    wordOpen = false;
  };
  const resetPrev = () => {
    prevChar = "";
    postfixPair = false;
    signSawOperand = false;
    prevWord = "";
    wordOpen = false;
  };
  /**
   * @param {string} ch
   */
  const noteCodeChar = (ch) => {
    if (isWhitespace(ch)) {
      signSawOperand = false;
      wordOpen = false;
      return;
    }
    const isSign = ch === "+" || ch === "-";
    if (isSign && prevChar === ch && signSawOperand) {
      postfixPair = true;
      signSawOperand = false;
    } else {
      postfixPair = false;
      signSawOperand = isSign && (isIdChar(prevChar) || prevChar === ")" || prevChar === "]");
    }
    if (isIdChar(ch)) {
      prevWord = wordOpen ? prevWord + ch : ch;
      if (prevWord.length > MAX_PREV_WORD) prevWord = prevWord.slice(-MAX_PREV_WORD);
      wordOpen = true;
    } else {
      prevWord = "";
      wordOpen = false;
    }
    prevChar = ch;
  };
  const regexAllowed = () => {
    if (prevChar === "") return true;
    if (postfixPair) return false;
    if (prevChar === ")" || prevChar === "]" || prevChar === ".") return false;
    if (isIdChar(prevChar)) return REGEX_ALLOWED_WORDS.has(prevWord);
    return true;
  };
  /**
   * @param {number} start
   * @returns {number}
   */
  const scanTemplateBody = (start) => {
    let i = start;
    while (i < text.length) {
      const ch = text[i] ?? "";
      if (ch === "\\") {
        blank(i);
        blank(i + 1);
        i += 2;
        continue;
      }
      if (ch === "`") {
        stack.pop();
        noteOperandEnd();
        return i + 1;
      }
      if (ch === "$" && text[i + 1] === "{") {
        blank(i);
        blank(i + 1);
        stack.push({ kind: "interp", depth: 1 });
        resetPrev();
        return i + 2;
      }
      blank(i);
      i += 1;
    }
    return i;
  };
  /**
   * @param {number} start
   * @returns {number}
   */
  const scanLineComment = (start) => {
    let i = start;
    while (i < text.length && text[i] !== "\n" && text[i] !== "\r") {
      blank(i);
      i += 1;
    }
    comments.push({ start, end: i, line: true });
    return i;
  };
  /**
   * @param {number} start
   * @returns {number}
   */
  const scanBlockComment = (start) => {
    let i = start;
    blank(i);
    blank(i + 1);
    i += 2;
    while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) {
      blank(i);
      i += 1;
    }
    if (i < text.length) {
      blank(i);
      blank(i + 1);
      i += 2;
    }
    comments.push({ start, end: i, line: false });
    return i;
  };
  /**
   * @param {number} start
   * @param {string} quote
   * @returns {number}
   */
  const scanQuoted = (start, quote) => {
    let i = start + 1;
    while (i < text.length) {
      const sc = text[i] ?? "";
      if (sc === "\\") {
        blank(i);
        blank(i + 1);
        i += 2;
        continue;
      }
      if (sc === quote) {
        i += 1;
        break;
      }
      if (sc === "\n" || sc === "\r") break;
      blank(i);
      i += 1;
    }
    noteOperandEnd();
    return i;
  };
  /**
   * @param {{kind: string, depth: number} | undefined} top
   * @param {number} i
   * @returns {number}
   */
  const closeInterpolationBrace = (top, i) => {
    if (top?.kind !== "interp") return -1;
    if (text[i] === "{") {
      top.depth += 1;
      return -1;
    }
    if (text[i] !== "}") return -1;
    top.depth -= 1;
    if (top.depth !== 0) return -1;
    blank(i);
    stack.pop();
    return i + 1;
  };
  /**
   * @param {number} i
   * @param {string} ch
   * @returns {number}
   */
  const scanLiteralOrComment = (i, ch) => {
    if (ch === "/" && text[i + 1] === "/") return scanLineComment(i);
    if (ch === "/" && text[i + 1] === "*") return scanBlockComment(i);
    if (ch === "'" || ch === '"') return scanQuoted(i, ch);
    return -1;
  };
  /**
   * @param {number} i
   * @param {{kind: string, depth: number} | undefined} top
   * @returns {number}
   */
  const advanceScanner = (i, top) => {
    const ch = text[i] ?? "";
    if (top?.kind === "template") return scanTemplateBody(i);
    const literalNext = scanLiteralOrComment(i, ch);
    if (literalNext !== -1) return literalNext;
    if (ch === "`") {
      stack.push({ kind: "template", depth: 0 });
      resetPrev();
      return i + 1;
    }
    if (ch === "/" && regexAllowed()) {
      const end = findRegexEnd(text, i);
      if (end !== -1) {
        blankRange(i, end);
        noteOperandEnd();
        return end;
      }
    }
    if (top?.kind === "interp") {
      const next = closeInterpolationBrace(top, i);
      if (next !== -1) return next;
    }
    noteCodeChar(ch);
    return i + 1;
  };

  let i = 0;
  // Shebang line (`#!/usr/bin/env bun`): blank it like a comment.
  if (text.startsWith("#!")) {
    while (i < text.length && text[i] !== "\n") {
      blank(i);
      i += 1;
    }
  }
  while (i < text.length) {
    i = advanceScanner(i, stack.at(-1));
  }
  return { masked: out.join(""), comments };
}

/**
 * @param {string} text
 * @returns {string}
 */
export function maskNonCode(text) {
  return scanNonCode(text).masked;
}

/**
 * @param {string | undefined} ch
 * @returns {number}
 */
function hexDigitValue(ch) {
  if (ch === undefined) return -1;
  if (ch >= "0" && ch <= "9") return (ch.codePointAt(0) ?? Number.NaN) - 48;
  if (ch >= "a" && ch <= "f") return (ch.codePointAt(0) ?? Number.NaN) - 87;
  if (ch >= "A" && ch <= "F") return (ch.codePointAt(0) ?? Number.NaN) - 55;
  return -1;
}

/**
 * Decode a JS `\uXXXX`/`\u{...}` escape starting at `at`, or undefined
 * when malformed. The brace form ignores arbitrary leading zeros and
 * caps the significant hex digits at 6 (codepoint <= 0x10FFFF).
 * @param {string} text
 * @param {number} at
 * @returns {{ ch: string, end: number } | undefined}
 */
function decodeUnicodeEscapeAt(text, at) {
  if (text[at] !== "\\" || text[at + 1] !== "u") return undefined;
  if (text[at + 2] === "{") return decodeBraceUnicodeEscape(text, at + 3);
  return decodeFixedUnicodeEscape(text, at);
}

/**
 * @param {string} text
 * @param {number} start position just past `\u{`
 * @returns {{ ch: string, end: number } | undefined}
 */
function decodeBraceUnicodeEscape(text, start) {
  let i = start;
  let value = 0;
  let sawDigit = false;
  let significant = 0;
  while (i < text.length) {
    const digit = hexDigitValue(text[i]);
    if (digit < 0) break;
    sawDigit = true;
    // Leading zeros are formatting only (JS accepts arbitrary runs of them);
    // cap the significant hex digits so the value cannot overflow and the
    // encoded code point stays representable (<= 0x10FFFF needs <= 6).
    if (significant > 0 || digit !== 0) {
      significant += 1;
      if (significant > 6) return undefined;
      value = value * 16 + digit;
    }
    i += 1;
  }
  if (!sawDigit || text[i] !== "}" || value > 0x10ffff) return undefined;
  return { ch: String.fromCodePoint(value), end: i + 1 };
}

/**
 * @param {string} text
 * @param {number} at
 * @returns {{ ch: string, end: number } | undefined}
 */
function decodeFixedUnicodeEscape(text, at) {
  if (at + 6 > text.length) return undefined;
  let value = 0;
  for (let k = 0; k < 4; k += 1) {
    const digit = hexDigitValue(text[at + 2 + k]);
    if (digit < 0) return undefined;
    value = value * 16 + digit;
  }
  return { ch: String.fromCodePoint(value), end: at + 6 };
}

/**
 * Decode a JS `\xXX` escape starting at `at`, or undefined when malformed.
 * @param {string} text
 * @param {number} at
 * @returns {{ ch: string, end: number } | undefined}
 */
function decodeHexEscapeAt(text, at) {
  if (text[at] !== "\\" || text[at + 1] !== "x") return undefined;
  const hi = hexDigitValue(text[at + 2]);
  const lo = hexDigitValue(text[at + 3]);
  if (hi < 0 || lo < 0) return undefined;
  return { ch: String.fromCodePoint(hi * 16 + lo), end: at + 4 };
}


const SIMPLE_STRING_ESCAPES = new Map([
  ["n", "\n"],
  ["r", "\r"],
  ["t", "\t"],
  ["b", "\b"],
  ["f", "\f"],
  ["v", "\v"],
  ["0", "\0"],
]);

/**
 * @param {string} raw
 * @param {number} i
 * @returns {{ text: string, end: number } | undefined}
 */
function decodeStringEscapeAt(raw, i) {
  if (i + 1 >= raw.length) return undefined;
  const next = raw[i + 1] ?? "";
  if (next === "u") {
    const esc = decodeUnicodeEscapeAt(raw, i);
    return esc === undefined ? undefined : { text: esc.ch, end: esc.end };
  }
  if (next === "x") {
    const esc = decodeHexEscapeAt(raw, i);
    return esc === undefined ? undefined : { text: esc.ch, end: esc.end };
  }
  if (next === "\r") {
    return { text: "", end: i + (raw[i + 2] === "\n" ? 3 : 2) };
  }
  if (next === "\n" || next === "\u2028" || next === "\u2029") {
    return { text: "", end: i + 2 };
  }
  return { text: SIMPLE_STRING_ESCAPES.get(next) ?? next, end: i + 2 };
}

/**
 * Decode JS string-literal escapes (`\uXXXX`, `\u{...}`, `\xXX` and the
 * ordinary single-character/line-continuation escapes) in a raw bracket
 * key so escaped modifier/catch spellings compare by value (#506).
 * Malformed escapes return the raw text unchanged (never a false match).
 * @param {string} raw
 * @returns {string}
 */
function decodeStringEscapes(raw) {
  if (!raw.includes("\\")) return raw;
  let out = "";
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i] ?? "";
    if (ch !== "\\") {
      out += ch;
      i += 1;
      continue;
    }
    const esc = decodeStringEscapeAt(raw, i);
    if (esc === undefined) return raw;
    out += esc.text;
    i = esc.end;
  }
  return out;
}

/**
 * Read a JS identifier starting at `start` from masked code text,
 * decoding `\uXXXX`/`\u{...}` identifier escapes (#506). Returns undefined
 * when no identifier starts there or a backslash is not a valid unicode
 * escape.
 * @param {string} text
 * @param {number} start
 * @returns {{ value: string, end: number } | undefined}
 */
function readIdentifierAt(text, start) {
  let i = start;
  let value = "";
  let first = true;
  while (i < text.length) {
    const step = readIdentifierCharAt(text, i, first);
    if (step === null) break;
    if (step === undefined) return undefined;
    if (value.length < MAX_PREV_WORD) value += step.ch;
    i = step.end;
    first = false;
  }
  if (first) return undefined;
  return { value, end: i };
}

/**
 * @param {string} text
 * @param {number} i
 * @param {boolean} first
 * @returns {{ ch: string, end: number } | null | undefined}
 */
function readIdentifierCharAt(text, i, first) {
  if (text[i] !== "\\") {
    const ch = text[i] ?? "";
    const isAllowed = first ? isIdStart(ch) : isIdChar(ch);
    if (!isAllowed) return null;
    return { ch, end: i + 1 };
  }
  const esc = decodeUnicodeEscapeAt(text, i);
  if (esc === undefined) return undefined;
  const isAllowed = first ? isIdStart(esc.ch) : isIdChar(esc.ch);
  if (!isAllowed) return undefined;
  return { ch: esc.ch, end: esc.end };
}

/**
 * If a bracketed constant string expression (`["..."]`, `` [`...`] ``,
 * `["sk" + "ip"]`, string-concatenation/grouping parentheses, template
 * literals with constant string interpolations, and TypeScript
 * `as`/`satisfies` assertions such as `["only" as const]`) starts at `at`
 * in the masked text, return its evaluated contents and the index just
 * past `]`. Bounded to MAX_BRACKET_STRING content so per-candidate work
 * stays capped; JS escapes are decoded so `["\u0073kip"]` compares as
 * `skip` (#506/#1193).
 * @param {string} original
 * @param {string} masked
 * @param {number} at
 * @returns {{content: string, end: number} | undefined}
 */
function bracketString(original, masked, at) {
  if (masked[at] !== "[") return undefined;
  const contentStart = skipWhitespace(masked, at + 1);
  const limit = Math.min(masked.length, contentStart + MAX_BRACKET_STRING * 8);
  const parsed = parseConstantStringExpression(original, masked, contentStart, limit, 0);
  if (parsed === undefined) return undefined;
  const k = skipWhitespace(masked, parsed.end);
  if (masked[k] !== "]") return undefined;
  return { content: parsed.content, end: k + 1 };
}

/**
 * @param {string} s
 * @returns {boolean}
 */
/**
 * Names assigned to somewhere in masked text (`name = ...`, `name += ...`,
 * `name++`, destructuring targets' plain names are NOT writes — only
 * simple assignment/update forms). CR #488: a noop handler that is later
 * reassigned is no longer a noop, so `collectNoopHandlerNames` must leave
 * such names unclassified. Conservative: any simple-name write counts,
 * including writes in scopes that cannot reach the declaration.
 * @param {string} masked
 * @returns {Set<string>}
 */
function collectReassignedNames(masked) {
  /** @type {Set<string>} */
  const names = new Set();
  let i = 0;
  while (i < masked.length) {
    const start = i;
    while (i < masked.length && isIdChar(masked[i])) i += 1;
    if (i === start) {
      i += 1;
      continue;
    }
    if (!isIdStart(masked[start])) continue;
    const word = masked.slice(start, i);
    const after = skipWhitespace(masked, i);
    const ch = masked[after] ?? "";
    const next = masked[after + 1] ?? "";
    if (!isReassignmentOperatorAt(masked, after, ch, next)) continue;
    const back = prevSignificantIndex(masked, start - 1);
    if (isDeclarationOrMemberName(masked, back)) continue;
    if (isClassFieldAssignment(masked, back)) continue;
    names.add(word);
  }
  return names;
}

const COMPOUND_ASSIGN_OPS = [
  "+=", "-=", "*=", "/=", "%=", "**=", "&=", "|=", "^=", "<<=", ">>=", ">>>=", "&&=", "||=", "??=",
];

/**
 * @param {string} masked
 * @param {number} at
 * @returns {boolean}
 */
function isCompoundAssignmentAt(masked, at) {
  for (const op of COMPOUND_ASSIGN_OPS) {
    if (op.length === 2 && masked.startsWith(op, at)) return true;
    if (op.length === 3 && masked.startsWith(op, at)) return true;
  }
  return false;
}

/**
 * @param {string} masked
 * @param {number} at
 * @param {string} ch
 * @param {string} next
 * @returns {boolean}
 */
function isReassignmentOperatorAt(masked, at, ch, next) {
  if (ch === "=" && next !== "=" && next !== ">") return true;
  if (ch === "+" && next === "+") return true;
  if (ch === "-" && next === "-") return true;
  if (ch === "+" && next === "=") return true;
  return isCompoundAssignmentAt(masked, at);
}

/**
 * @param {string} masked
 * @param {number} back
 * @returns {boolean}
 */
function isDeclarationOrMemberName(masked, back) {
  if (back >= 0 && masked[back] === ".") return true;
  let kwStart = back;
  while (kwStart > 0 && isIdChar(masked[kwStart - 1])) kwStart -= 1;
  const kw = back >= 0 && isIdChar(masked[back]) ? masked.slice(kwStart, back + 1) : "";
  return kw === "const" || kw === "let" || kw === "var";
}

/**
 * @param {string} masked
 * @param {number} back
 * @returns {boolean}
 */
function isClassFieldAssignment(masked, back) {
  let scan = back;
  let scanGuard = 0;
  while (scan >= 0 && scanGuard < 65536) {
    scanGuard += 1;
    const sc = masked[scan] ?? "";
    if (sc === "{") return classifyBraceKind(masked, scan, 0) === "class";
    if (sc === ";" || sc === "}") return false;
    scan -= 1;
  }
  return false;
}

/**
 * @param {string} s
 * @returns {boolean}
 */
function isSimpleIdentifierWord(s) {
  if (s.length === 0 || !isIdStart(s[0])) return false;
  for (let i = 1; i < s.length; i += 1) {
    if (!isIdChar(s[i])) return false;
  }
  return true;
}

/**
 * Simple operand with no possible side effect of its own: literal,
 * identifier/property path, or a parenthesized simple operand. Strings
 * arrive masked (contents blanked), so a string literal reads as a quote
 * pair around whitespace only.
 * @param {string} raw
 * @returns {boolean}
 */
function isSimpleOperand(raw) {
  const s = stripBalancedGroupingParens(raw);
  if (s === "") return false;
  const first = s[0] ?? "";
  if (first === "'" || first === '"' || first === "`") return isMaskedStringLiteral(s, first);
  if (isDigit(first) || (first === "." && isDigit(s[1]))) return isSimpleNumberOperand(s);
  return isSimpleIdentifierPath(s);
}

/**
 * Peel balanced grouping parentheses around a masked expression.
 * @param {string} raw
 * @returns {string}
 */
function stripBalancedGroupingParens(raw) {
  let s = trimWhitespace(raw);
  while (s.length >= 2 && s.startsWith("(") && s.endsWith(")")) {
    if (findMatching(s, 0, "(", ")") !== s.length - 1) break;
    s = trimWhitespace(s.slice(1, -1));
    if (s === "") return "";
  }
  return s;
}

/**
 * @param {string} s
 * @param {string} quote
 * @returns {boolean}
 */
function isMaskedStringLiteral(s, quote) {
  if (s.length < 2 || !s.endsWith(quote)) return false;
  for (let i = 1; i < s.length - 1; i += 1) {
    if (!isWhitespace(s[i])) return false;
  }
  return true;
}

/**
 * @param {string} s
 * @returns {boolean}
 */
function isSimpleNumberOperand(s) {
  let sawDigit = false;
  for (let i = 0; i < s.length; i += 1) {
    const c = s[i] ?? "";
    if (isDigit(c)) {
      sawDigit = true;
      continue;
    }
    if (isIdStart(c) || c === "." || c === "_") continue;
    if ((c === "+" || c === "-") && i > 0 && (s[i - 1] === "e" || s[i - 1] === "E")) continue;
    return false;
  }
  return sawDigit;
}

/**
 * @param {string} s
 * @returns {boolean}
 */
function isSimpleIdentifierPath(s) {
  let i = 0;
  if (!isIdStart(s[i])) return false;
  while (isIdChar(s[i])) i += 1;
  for (;;) {
    let j = skipWhitespace(s, i);
    if (s[j] === "?" && s[j + 1] === ".") j += 1;
    if (s[j] !== ".") return j >= s.length;
    j = skipWhitespace(s, j + 1);
    if (!isIdStart(s[j])) return false;
    while (isIdChar(s[j])) j += 1;
    i = j;
  }
}

/**
 * True when `raw` (masked) is exactly one call `name(args)` / `name?.(args)`
 * — optionally parenthesized or `void`-prefixed — to a name in `noopNames`,
 * with only pure-literal arguments (#666: a catch/handler whose whole body
 * calls a same-file empty function is a semantic empty catch). Unknown,
 * imported and member callees are not in the same-file set; effectful
 * arguments keep the call effectful, so neither is judged a noop call.
 * @param {string} raw
 * @param {Set<string>} [noopNames]
 * @returns {boolean}
 */
/**
 * True when every noop callee called in `body` resolves unambiguously:
 * the name has exactly one lexical binding in the file and is not
 * reassigned (#669 CR). A wrapper calling a parameter/shadowed name
 * that happens to share a noop's name must not inherit noop status.
 * @param {string} body masked body/initialiser text
 * @param {Set<string>} noopNames
 * @param {Map<string, number>} bindingCounts
 * @returns {boolean}
 */
function callCalleesUnambiguous(body, noopNames, bindingCounts) {
  if (!noopNames?.size) return true;
  for (const name of noopNames) {
    if ((bindingCounts.get(name) ?? 0) === 1) continue;
    if (bodyCallsName(body, name)) return false;
  }
  return true;
}

/**
 * @param {string} body
 * @param {string} name
 * @returns {boolean}
 */
function bodyCallsName(body, name) {
  let from = 0;
  for (;;) {
    const at = body.indexOf(name, from);
    if (at === -1) return false;
    from = at + name.length;
    if (isIdChar(body[at - 1]) || isIdChar(body[at + name.length])) continue;
    let j = at + name.length;
    while (j < body.length && isAsciiWhitespace(body[j])) j += 1;
    if (body[j] === "(" || (body[j] === "?" && body[j + 1] === ".")) return true;
  }
}

/**
 * @param {string | undefined} ch
 * @returns {boolean}
 */
function isAsciiWhitespace(ch) {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r";
}

/**
 * @param {string} raw
 * @param {Set<string>} [noopNames]
 * @returns {boolean}
 */
function isNoopCallStatement(raw, noopNames) {
  if (noopNames === undefined || noopNames.size === 0) return false;
  const s = stripBalancedGroupingParens(raw);
  if (startsWithWord(s, 0, "void")) {
    const rest = trimWhitespace(s.slice(4));
    return rest !== "" && isNoopCallStatement(rest, noopNames);
  }
  return isNoopCallToName(s, noopNames);
}

/**
 * @param {string} s
 * @param {Set<string>} noopNames
 * @returns {boolean}
 */
function isNoopCallToName(s, noopNames) {
  if (!isIdStart(s[0])) return false;
  let i = 1;
  while (isIdChar(s[i])) i += 1;
  if (!noopNames.has(s.slice(0, i))) return false;
  i = skipWhitespace(s, i);
  if (s[i] === "?" && s[i + 1] === ".") i = skipWhitespace(s, i + 2);
  if (s[i] !== "(") return false;
  const close = findMatching(s, i, "(", ")");
  if (close === -1 || trimWhitespace(s.slice(close + 1)) !== "") return false;
  const argsText = s.slice(i + 1, close);
  if (trimWhitespace(argsText) === "") return true;
  return splitTopLevel(argsText, ",").every((arg) => isPureLiteralExpression(arg));
}

/**
 * Dead declaration with only pure literal initialisers (`const x=1;`,
 * `let y="a", z=[1];` — #1305): every declarator binds a simple name
 * (an optional TS type annotation is stripped) to a pure literal
 * expression. Destructuring patterns, missing initialisers and
 * effectful initialisers are never judged pure. `var` is excluded:
 * its function-scoped binding can update a value read after the catch
 * (`var failed=false; try{throw 1}catch{var failed=true} return failed`)
 * so the declaration is not provably dead without scope analysis.
 * @param {string} raw masked statement
 * @returns {boolean}
 */
function isDeadPureDeclaration(raw) {
  const s = trimWhitespace(raw);
  let rest = "";
  for (const word of ["const", "let"]) {
    if (startsWithWord(s, 0, word)) {
      rest = trimWhitespace(s.slice(word.length));
      break;
    }
  }
  if (rest === "") return false;
  return splitTopLevel(rest, ",").every(isPureDeclarator);
}

/**
 * @param {{paren: number, bracket: number, brace: number}} depth
 * @param {string} ch
 */
function updateBracketDepth(depth, ch) {
  if (ch === "(") depth.paren += 1;
  else if (ch === ")") depth.paren = Math.max(0, depth.paren - 1);
  else if (ch === "[") depth.bracket += 1;
  else if (ch === "]") depth.bracket = Math.max(0, depth.bracket - 1);
  else if (ch === "{") depth.brace += 1;
  else if (ch === "}") depth.brace = Math.max(0, depth.brace - 1);
}

/**
 * @param {{paren: number, bracket: number, brace: number}} depth
 * @returns {boolean}
 */
function isTopLevelDepth(depth) {
  return depth.paren === 0 && depth.bracket === 0 && depth.brace === 0;
}

/**
 * @param {string} decl
 * @param {number} i
 * @returns {boolean}
 */
function isDeclaratorEqualsAt(decl, i) {
  const prev = decl[i - 1] ?? "";
  const next = decl[i + 1] ?? "";
  return next !== "=" && next !== ">" && prev !== "=" && prev !== "!" && prev !== "<" && prev !== ">";
}

/**
 * @param {string} decl
 * @returns {number}
 */
function findTopLevelDeclaratorEquals(decl) {
  const depth = { paren: 0, bracket: 0, brace: 0 };
  for (let i = 0; i < decl.length; i += 1) {
    const ch = decl[i] ?? "";
    updateBracketDepth(depth, ch);
    if (ch !== "=" || !isTopLevelDepth(depth) || !isDeclaratorEqualsAt(decl, i)) continue;
    return i;
  }
  return -1;
}

/**
 * @param {string} declarator
 * @returns {boolean}
 */
function isPureDeclarator(declarator) {
  const decl = trimWhitespace(declarator);
  if (decl === "") return false;
  const eq = findTopLevelDeclaratorEquals(decl);
  if (eq === -1) return false;
  let namePart = trimWhitespace(splitTopLevel(decl.slice(0, eq), ":")[0] ?? "");
  if (namePart.endsWith("?")) namePart = trimWhitespace(namePart.slice(0, -1));
  if (!isSimpleIdentifierWord(namePart)) return false;
  const init = trimWhitespace(decl.slice(eq + 1));
  return init !== "" && isPureLiteralExpression(init);
}

/**
 * @param {string} raw
 * @param {Set<string>} [noopNames]
 * @returns {boolean}
 */
function isNoopStatement(raw, noopNames) {
  const s = trimWhitespace(raw);
  if (s === "") return true;
  if (s.startsWith("(") && findMatching(s, 0, "(", ")") === s.length - 1) {
    return isGroupedNoopExpression(trimWhitespace(s.slice(1, -1)), noopNames);
  }
  if (s.startsWith("{")) {
    const close = findMatching(s, 0, "{", "}");
    if (close !== s.length - 1) return false;
    return isNoopBody(s.slice(1, close), noopNames);
  }
  if (isNoopCallStatement(s, noopNames)) return true;
  if (startsWithNoopControlKeyword(s)) return false;
  if (startsWithWord(s, 0, "void")) {
    const rest = trimWhitespace(s.slice(4));
    return rest !== "" && isPureLiteralExpression(rest);
  }
  if (isDeadPureDeclaration(s)) return true;
  return isPureLiteralExpression(s);
}

const NOOP_CONTROL_KEYWORDS = ["return", "break", "continue", "throw", "yield", "await"];

/**
 * @param {string} s
 * @returns {boolean}
 */
function startsWithNoopControlKeyword(s) {
  for (const word of NOOP_CONTROL_KEYWORDS) {
    if (startsWithWord(s, 0, word)) return true;
  }
  return false;
}

/**
 * @param {string} inner
 * @param {Set<string>} [noopNames]
 * @returns {boolean}
 */
function isGroupedNoopExpression(inner, noopNames) {
  if (inner === "") return false;
  if (isNoopCallStatement(inner, noopNames)) return true;
  return isPureLiteralExpression(inner);
}

/**
 * A (masked) catch body is a swallow iff every top-level statement in it
 * is empty or a noop statement.
 * @param {string} body
 * @param {Set<string>} [noopNames]
 * @returns {boolean}
 */
function isNoopBody(body, noopNames) {
  /** @type {string[]} */
  const statements = [];
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let start = 0;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i] ?? "";
    if (ch === "(") paren += 1;
    else if (ch === ")") paren = Math.max(0, paren - 1);
    else if (ch === "[") bracket += 1;
    else if (ch === "]") bracket = Math.max(0, bracket - 1);
    else if (ch === "{") brace += 1;
    else if (ch === "}") brace = Math.max(0, brace - 1);
    else if (ch === ";" && paren === 0 && bracket === 0 && brace === 0) {
      statements.push(body.slice(start, i));
      start = i + 1;
    }
  }
  statements.push(body.slice(start));
  for (const stmt of statements) {
    if (!isNoopStatement(stmt, noopNames)) return false;
  }
  return true;
}

/**
 * @param {string} s
 * @returns {number}
 */
function findTopLevelArrow(s) {
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  for (let i = 0; i + 1 < s.length; i += 1) {
    const ch = s[i] ?? "";
    if (ch === "(") paren += 1;
    else if (ch === ")") paren = Math.max(0, paren - 1);
    else if (ch === "[") bracket += 1;
    else if (ch === "]") bracket = Math.max(0, bracket - 1);
    else if (ch === "{") brace += 1;
    else if (ch === "}") brace = Math.max(0, brace - 1);
    else if (ch === "=" && s[i + 1] === ">" && paren === 0 && bracket === 0 && brace === 0) {
      return i;
    }
  }
  return -1;
}

/**
 * Split masked text on top-level `delim` occurrences (depth tracked over
 * (), [] and {}). Always returns at least one part.
 * @param {string} text
 * @param {string} delim
 * @returns {string[]}
 */
function splitTopLevel(text, delim) {
  /** @type {string[]} */
  const parts = [];
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] ?? "";
    if (ch === "(") paren += 1;
    else if (ch === ")") paren = Math.max(0, paren - 1);
    else if (ch === "[") bracket += 1;
    else if (ch === "]") bracket = Math.max(0, bracket - 1);
    else if (ch === "{") brace += 1;
    else if (ch === "}") brace = Math.max(0, brace - 1);
    else if (ch === delim && paren === 0 && bracket === 0 && brace === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

/**
 * One object-literal entry (`key: value` or shorthand) is pure iff its
 * value side is a pure literal expression. Spread entries are rejected:
 * copying properties can run getters, so they are not judged pure.
 * @param {string} raw masked entry
 * @returns {boolean}
 */
function isPureObjectEntry(raw) {
  const s = trimWhitespace(raw);
  if (s === "") return true; // trailing comma
  if (s.startsWith("...")) return false;
  const parts = splitTopLevel(s, ":");
  if (parts.length === 1) return isSimpleOperand(s);
  if (parts.length !== 2) return false;
  const key = trimWhitespace(parts[0] ?? "");
  if (key === "") return false;
  // Key: identifier, masked string, or number — a computed `[expr]` key
  // is rejected (it can run arbitrary code).
  if (!isSimpleOperand(key)) return false;
  return isPureLiteralExpression(parts[1] ?? "");
}

/**
 * A masked expression with no possible side effect: a simple operand
 * (literal / identifier / property path, parenthesized), a unary
 * application thereof, a comma sequence of pure operands (#1305), or
 * an object/array literal built only from pure literal expressions
 * (#450). Any call, computed key, spread, or other operator
 * expression is NOT pure and keeps the handler unflagged.
 * @param {string} raw
 * @returns {boolean}
 */
function isPureLiteralExpression(raw) {
  const s = stripBalancedGroupingParens(raw);
  if (s === "") return false;
  if (isSimpleOperand(s)) return true;
  const sequenceParts = splitTopLevel(s, ",");
  if (sequenceParts.length > 1) {
    return sequenceParts.every((part) => isPureLiteralExpression(part));
  }
  if (startsWithWord(s, 0, "void")) {
    const rest = trimWhitespace(s.slice(4));
    return rest !== "" && isPureLiteralExpression(rest);
  }
  const first = s[0] ?? "";
  if (PURE_SIGN_PREFIXES.has(first) && s[1] === first) return false;
  if (PURE_UNARY_PREFIXES.has(first)) {
    const rest = trimWhitespace(s.slice(1));
    return rest !== "" && isPureLiteralExpression(rest);
  }
  if (first === "{") return isPureBracedLiteral(s);
  if (first === "[") return isPureArrayLiteral(s);
  return false;
}

const PURE_UNARY_PREFIXES = new Set(["-", "+", "!", "~"]);
const PURE_SIGN_PREFIXES = new Set(["+", "-"]);

/**
 * @param {string} s
 * @returns {boolean}
 */
function isPureBracedLiteral(s) {
  const close = findMatching(s, 0, "{", "}");
  if (close !== s.length - 1) return false;
  return splitTopLevel(s.slice(1, close), ",").every((entry) => isPureObjectEntry(entry));
}

/**
 * @param {string} s
 * @returns {boolean}
 */
function isPureArrayLiteral(s) {
  const close = findMatching(s, 0, "[", "]");
  if (close !== s.length - 1) return false;
  return splitTopLevel(s.slice(1, close), ",").every((entry) => {
    const part = trimWhitespace(entry);
    return part === "" || isPureLiteralExpression(part);
  });
}

/**
 * Index of the previous non-whitespace char at or before `i`, or -1.
 * @param {string} text
 * @param {number} i
 * @returns {number}
 */
function prevSignificantIndex(text, i) {
  let j = i;
  while (j >= 0 && isWhitespace(text[j])) j -= 1;
  return j;
}

/**
 * Index of the matching open delimiter for the closer at `closeAt`, or -1.
 * Input is masked text (delimiters inside strings/comments already blanked).
 * @param {string} text
 * @param {number} closeAt
 * @param {string} open
 * @param {string} close
 * @returns {number}
 */
function findMatchingBackward(text, closeAt, open, close) {
  let depth = 0;
  for (let i = closeAt; i >= 0; i -= 1) {
    const ch = text[i];
    if (ch === close) depth += 1;
    else if (ch === open) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * Index of the matching `>` for the `<` at `ltAt`, or -1. Skips `=>`
 * (its `>` is not a generic closer) and bounds the forward scan.
 * @param {string} text
 * @param {number} ltAt
 * @returns {number}
 */
function findMatchingAngleForward(text, ltAt) {
  let depth = 0;
  const limit = Math.min(text.length, ltAt + 4096);
  for (let i = ltAt; i < limit; i += 1) {
    const ch = text[i] ?? "";
    if (ch === "<" && !isLessOrEqualComparison(text, i)) {
      depth += 1;
      continue;
    }
    if (ch !== ">" || isShiftedIdentityComparisonGreater(text, i)) continue;
    depth -= 1;
    if (depth === 0) return i;
  }
  return -1;
}

/**
 * @param {string} text
 * @param {number} i
 * @returns {boolean}
 */
function isShiftedIdentityComparisonGreater(text, i) {
  return (i > 0 && text[i - 1] === "=") || text[i + 1] === "=";
}

/**
 * @param {string} text
 * @param {number} i
 * @returns {boolean}
 */
function isLessOrEqualComparison(text, i) {
  return text[i + 1] === "=";
}

/**
 * Index of the matching `<` for the `>` at `gtAt`, or -1.
 * @param {string} text
 * @param {number} gtAt
 * @returns {number}
 */
function findMatchingAngleBackward(text, gtAt) {
  let depth = 0;
  const limit = Math.max(0, gtAt - 4096);
  for (let i = gtAt; i >= limit; i -= 1) {
    const ch = text[i] ?? "";
    if (ch === ">" && !isShiftedIdentityComparisonGreater(text, i)) {
      depth += 1;
      continue;
    }
    if (ch !== "<" || isLessOrEqualComparison(text, i)) continue;
    depth -= 1;
    if (depth === 0) return i;
  }
  return -1;
}

/** Prefix keywords that may lead a TypeScript type expression. */
const TYPE_PREFIX_KEYWORDS = [
  "readonly",
  "keyof",
  "typeof",
  "infer",
  "unique",
  "abstract",
  "new",
  "asserts",
];

/**
 * End index (exclusive) of a TypeScript type expression starting at `start`
 * in masked text, or -1 when it cannot be parsed. Handles keywords/prefix
 * operators, unions/intersections, function types (`=>`), generic args
 * (`<...>`), object/tuple literal types, arrays/indexed access, and
 * conditional `extends ? :` types. Used to locate a function body brace
 * after a return annotation without mistaking an object type literal for
 * the body (#26).
 * @param {string} masked
 * @param {number} start
 * @param {number} [depth]
 * @returns {number}
 */
function skipTypeAt(masked, start, depth = 0) {
  if (depth > 32) return -1;
  const i = skipTypePrefixes(masked, start);
  if (i >= masked.length) return -1;
  const ch = masked[i] ?? "";
  if (ch === "<") {
    const close = findMatchingAngleForward(masked, i);
    if (close === -1) return -1;
    return skipTypeAt(masked, skipWhitespace(masked, close + 1), depth + 1);
  }
  if (ch === "(") return skipParenTypeAt(masked, i, depth);
  if (DELIMITED_TYPE_CHARS.has(ch)) return skipDelimitedTypeAt(masked, i, ch, depth);
  if (isDigit(ch) || (ch === "." && isDigit(masked[i + 1]))) {
    return skipTypeTail(masked, scanTypeNumberEnd(masked, i), depth);
  }
  if (isIdStart(ch)) return skipTypeIdentifierAt(masked, i, depth);
  return -1;
}

const DELIMITED_TYPE_CHARS = new Set(["{", "[", "'", '"', "`"]);

/**
 * @param {string} masked
 * @param {number} start
 * @returns {number}
 */
function skipTypePrefixes(masked, start) {
  let i = skipWhitespace(masked, start);
  for (;;) {
    const kw = TYPE_PREFIX_KEYWORDS.find((word) => startsWithWord(masked, i, word));
    if (kw !== undefined) {
      i = skipWhitespace(masked, i + kw.length);
      continue;
    }
    if (masked[i] === "|" || masked[i] === "&") {
      i = skipWhitespace(masked, i + 1);
      continue;
    }
    return i;
  }
}

/**
 * @param {string} masked
 * @param {number} i
 * @param {number} depth
 * @returns {number}
 */
function skipParenTypeAt(masked, i, depth) {
  const close = findMatching(masked, i, "(", ")");
  if (close === -1) return -1;
  let after = close + 1;
  const next = skipWhitespace(masked, after);
  if (masked[next] === "=" && masked[next + 1] === ">") {
    const ret = skipTypeAt(masked, next + 2, depth + 1);
    if (ret === -1) return -1;
    after = ret;
  }
  return skipTypeTail(masked, after, depth);
}

/**
 * @param {string} masked
 * @param {number} i
 * @param {string} quote
 * @returns {number}
 */
function scanQuotedTypeEnd(masked, i, quote) {
  let j = i + 1;
  while (j < masked.length && masked[j] !== quote) j += 1;
  return j >= masked.length ? -1 : j + 1;
}

/**
 * @param {string} masked
 * @param {number} i
 * @returns {number}
 */
function scanTypeNumberEnd(masked, i) {
  let j = i + 1;
  while (j < masked.length) {
    const c = masked[j] ?? "";
    if (isTypeNumberChar(masked, j, c)) {
      j += 1;
    } else {
      break;
    }
  }
  return j;
}

/**
 * @param {string} masked
 * @param {number} j
 * @param {string} c
 * @returns {boolean}
 */
function isTypeNumberChar(masked, j, c) {
  if (isIdChar(c) || c === ".") return true;
  return (c === "+" || c === "-") && (masked[j - 1] === "e" || masked[j - 1] === "E");
}

/**
 * @param {string} masked
 * @param {number} start
 * @returns {number}
 */
function skipTypeNameTail(masked, start) {
  let j = start;
  for (;;) {
    const k = skipWhitespace(masked, j);
    if (masked[k] === "<") {
      const close = findMatchingAngleForward(masked, k);
      if (close === -1) return -1;
      j = close + 1;
      continue;
    }
    if (masked[k] !== ".") return j;
    const m = skipWhitespace(masked, k + 1);
    if (!isIdStart(masked[m])) return j;
    let e = m + 1;
    while (isIdChar(masked[e])) e += 1;
    j = e;
  }
}

/**
 * @param {string} masked
 * @param {number} i
 * @param {number} depth
 * @returns {number}
 */
function skipTypeIdentifierAt(masked, i, depth) {
  let j = i + 1;
  while (isIdChar(masked[j])) j += 1;
  if (masked.slice(i, j) === "import") {
    const callOpen = skipWhitespace(masked, j);
    if (masked[callOpen] === "(") {
      const callClose = findMatching(masked, callOpen, "(", ")");
      if (callClose === -1) return -1;
      j = callClose + 1;
    }
  }
  const tail = skipTypeNameTail(masked, j);
  if (tail === -1) return -1;
  return skipTypeTail(masked, tail, depth);
}

/**
 * @param {string} masked
 * @param {number} i
 * @param {string} ch
 * @param {number} depth
 * @returns {number}
 */
function skipDelimitedTypeAt(masked, i, ch, depth) {
  if (ch === "{") {
    const close = findMatching(masked, i, "{", "}");
    return close === -1 ? -1 : skipTypeTail(masked, close + 1, depth);
  }
  if (ch === "[") {
    const close = findMatching(masked, i, "[", "]");
    return close === -1 ? -1 : skipTypeTail(masked, close + 1, depth);
  }
  const end = scanQuotedTypeEnd(masked, i, ch);
  return end === -1 ? -1 : skipTypeTail(masked, end, depth);
}

/**
 * Consume postfix/combining type syntax (array/indexed brackets, `|`/`&`
 * unions, function-type `=>` returns, conditional `extends ? :`) after a
 * parsed primary type.
 * @param {string} masked
 * @param {number} start
 * @param {number} depth
 * @returns {number}
 */
function skipTypeTail(masked, start, depth) {
  if (depth > 32) return -1;
  let i = start;
  for (;;) {
    i = skipWhitespace(masked, i);
    const next = skipTypeTailContinuation(masked, i, depth);
    if (next === undefined) return i;
    if (next === -1) return -1;
    i = next;
  }
}

/**
 * @param {string} masked
 * @param {number} i
 * @param {number} depth
 * @returns {number | undefined}
 */
function skipTypeTailContinuation(masked, i, depth) {
  const c = masked[i] ?? "";
  if (c === "[") {
    const close = findMatching(masked, i, "[", "]");
    return close === -1 ? -1 : close + 1;
  }
  if (c === "<") {
    const close = findMatchingAngleForward(masked, i);
    return close === -1 ? -1 : close + 1;
  }
  if (c === "|" || c === "&") return skipTypeAt(masked, i + 1, depth + 1);
  if (c === "=" && masked[i + 1] === ">") return skipTypeAt(masked, i + 2, depth + 1);
  if (startsWithWord(masked, i, "extends")) return skipConditionalTypeTail(masked, i, depth);
  return undefined;
}

/**
 * @param {string} masked
 * @param {number} i
 * @param {number} depth
 * @returns {number}
 */
function skipConditionalTypeTail(masked, i, depth) {
  const bound = skipTypeAt(masked, i + "extends".length, depth + 1);
  if (bound === -1) return -1;
  const q = skipWhitespace(masked, bound);
  if (masked[q] !== "?") return bound;
  const trueType = skipTypeAt(masked, q + 1, depth + 1);
  if (trueType === -1) return -1;
  const colon = skipWhitespace(masked, trueType);
  if (masked[colon] !== ":") return trueType;
  return skipTypeAt(masked, colon + 1, depth + 1);
}

/**
 * Handler shapes that swallow a promise rejection with no effect:
 * arrow/function with a noop `{...}` body, `=> void <operand>`,
 * `=> undefined`, or an expression body that is a pure literal
 * expression (`=> null`, `=> 42`, `=> x`, `=> ({})`, ... — the #450
 * family mirroring try/catch bare literals), plus an identifier bound
 * in the same file to one of those shapes (#280, see
 * collectNoopHandlerNames), plus a body that only calls such a
 * same-file noop (#666). Everything else is left alone.
 * @param {string} rawArg masked handler argument (first call argument)
 * @param {Set<string>} [noopNames] same-file noop handler names
 * @returns {boolean}
 */
function isNoopPromiseHandler(rawArg, noopNames) {
  let s = peelGroupingParens(rawArg);
  if (s === "") return false;
  if (startsWithWord(s, 0, "async")) {
    const rest = trimWhitespace(s.slice(5));
    if (rest !== "") s = rest;
  }
  if (startsWithWord(s, 0, "function")) return isNoopFunctionExpression(s, noopNames);
  if (noopNames !== undefined && isSimpleIdentifierWord(s) && noopNames.has(s)) return true;
  const arrow = findTopLevelArrow(s);
  if (arrow === -1) return false;
  const rhs = trimWhitespace(s.slice(arrow + 2));
  return isNoopArrowRhs(rhs, noopNames);
}

/**
 * Peel redundant grouping parentheses without collapsing the result to "".
 * @param {string} raw
 * @returns {string}
 */
function peelGroupingParens(raw) {
  let s = trimWhitespace(raw);
  while (s.length >= 2 && s.startsWith("(") && findMatching(s, 0, "(", ")") === s.length - 1) {
    const inner = trimWhitespace(s.slice(1, -1));
    if (inner === "") break;
    s = inner;
  }
  return s;
}

/**
 * @param {string} s
 * @param {Set<string>} [noopNames]
 * @returns {boolean}
 */
function isNoopFunctionExpression(s, noopNames) {
  const openParen = s.indexOf("(");
  if (openParen === -1) return false;
  const closeParen = findMatching(s, openParen, "(", ")");
  if (closeParen === -1) return false;
  const braceAt = skipWhitespace(s, closeParen + 1);
  if (s[braceAt] !== "{") return false;
  const closeBrace = findMatching(s, braceAt, "{", "}");
  if (closeBrace === -1) return false;
  return isNoopBody(s.slice(braceAt + 1, closeBrace), noopNames);
}

/**
 * @param {string} rhs
 * @param {Set<string>} [noopNames]
 * @returns {boolean}
 */
function isNoopArrowRhs(rhs, noopNames) {
  if (rhs === "") return false;
  if (rhs.startsWith("{")) {
    const close = findMatching(rhs, 0, "{", "}");
    if (close === -1 || trimWhitespace(rhs.slice(close + 1)) !== "") return false;
    return isNoopBody(rhs.slice(1, close), noopNames);
  }
  if (isNoopCallStatement(rhs, noopNames)) return true;
  if (startsWithWord(rhs, 0, "void")) {
    const rest = trimWhitespace(rhs.slice(4));
    return rest !== "" && isPureLiteralExpression(rest);
  }
  if (rhs === "undefined") return true;
  return isPureLiteralExpression(rhs);
}

/**
 * True when the `(...)` at `openParen` looks like a function/method/
 * declaration parameter list (preceded by a name or `function`/generic
 * close) rather than a value-arrow parameter list (`=`, `(`, `,`, `return`,
 * `async`, ...). Used to tell `f(): () => T` (return type annotation) from
 * `(x): (() => void) => ...` (value-arrow return type) (#4).
 * @param {string} masked
 * @param {number} openParen
 * @returns {boolean}
 */
function isDeclarationParamGroup(masked, openParen) {
  const before = prevSignificantIndex(masked, openParen - 1);
  if (before < 0) return false;
  const ch = masked[before] ?? "";
  if (ch === ">") return true;
  if (!isIdChar(ch)) return false;
  let start = before;
  while (start > 0 && isIdChar(masked[start - 1])) start -= 1;
  const word = masked.slice(start, before + 1);
  return word !== "return" && word !== "yield" && word !== "await" && word !== "async";
}

/**
 * Locate the parameter list of an arrow function ending at the `=>` whose
 * `=` is at `arrowEqAt`: parenthesized `(...)`, single identifier `x`, or
 * `(x): ReturnType =>` value-arrow return annotations. Returns the syntax
 * span/name and `before` (index just left of the params, or -1).
 * @param {string} masked
 * @param {number} arrowEqAt
 * @returns {{ kind: "paren", open: number, close: number, before: number } | { kind: "ident", name: string, start: number, before: number } | null}
 */
function locateArrowParams(masked, arrowEqAt) {
  const j = prevSignificantIndex(masked, arrowEqAt - 1);
  if (j < 0) return null;
  if (masked[j] === ")") return arrowParamsAtClosingParen(masked, j);
  const limit = Math.max(0, arrowEqAt - 512);
  let k = j;
  for (let guard = 0; guard < 128 && k >= limit; guard += 1) {
    const step = stepArrowBackward(masked, k, j);
    if (step.result !== undefined) return step.result;
    if (step.nextK === undefined) return null;
    k = step.nextK;
  }
  return null;
}

/**
 * @param {string} masked
 * @param {number} endExclusive
 * @returns {number}
 */
function wordStartBackward(masked, endExclusive) {
  let start = endExclusive;
  while (start > 0 && isIdChar(masked[start - 1])) start -= 1;
  return start;
}

/**
 * @param {string} masked
 * @param {number} colonAt
 * @returns {{ kind: "paren", open: number, close: number, before: number } | undefined}
 */
function arrowParenBeforeColon(masked, colonAt) {
  const p = prevSignificantIndex(masked, colonAt - 1);
  if (p < 0 || masked[p] !== ")") return undefined;
  const open = findMatchingBackward(masked, p, "(", ")");
  if (open < 0) return undefined;
  return { kind: "paren", open, close: p, before: open - 1 };
}

/**
 * @param {string} masked
 * @param {number} closeIndex
 * @returns {{ kind: "paren", open: number, close: number, before: number } | null}
 */
function arrowParamsAtClosingParen(masked, closeIndex) {
  const open = findMatchingBackward(masked, closeIndex, "(", ")");
  if (open < 0) return null;
  const beforeParen = prevSignificantIndex(masked, open - 1);
  if (beforeParen >= 0 && masked[beforeParen] === ":") {
    const special = arrowParamsReturnAnnotation(masked, beforeParen);
    if (special !== undefined) return special;
  }
  return { kind: "paren", open, close: closeIndex, before: open - 1 };
}

/**
 * @param {string} masked
 * @param {number} colonAt
 * @returns {{ kind: "paren", open: number, close: number, before: number } | undefined}
 */
function arrowParamsReturnAnnotation(masked, colonAt) {
  const p = prevSignificantIndex(masked, colonAt - 1);
  if (p < 0 || masked[p] !== ")") return undefined;
  const paramsOpen = findMatchingBackward(masked, p, "(", ")");
  if (paramsOpen < 0 || isDeclarationParamGroup(masked, paramsOpen)) return undefined;
  return { kind: "paren", open: paramsOpen, close: p, before: paramsOpen - 1 };
}

const ARROW_TYPE_CONTINUATION_CHARS = new Set(["|", "&", ".", ">", "]", "<"]);

/**
 * @param {string} masked
 * @param {number} k
 * @param {number} j
 * @returns {{ result?: ArrowParams | null, nextK?: number }}
 */
function stepArrowBackward(masked, k, j) {
  const ch = masked[k] ?? "";
  if (isWhitespace(ch)) return { nextK: k - 1 };
  if (ch === ":") return { result: arrowParenBeforeColon(masked, k) ?? null };
  if (ch === ")") return { result: arrowParamsAtClosingParen(masked, k) };
  if (ch === ">") return stepArrowAngleBackward(masked, k);
  if (ch === "]" || ch === "}") return stepArrowBracketBackward(masked, k, ch);
  if (isIdChar(ch)) return stepArrowIdentifier(masked, k, j);
  if (ch === "|" || ch === "&" || ch === ".") return { nextK: k - 1 };
  return { result: null };
}

/**
 * @param {string} masked
 * @param {number} k
 * @returns {{ result?: null, nextK?: number }}
 */
function stepArrowAngleBackward(masked, k) {
  if (k > 0 && masked[k - 1] === "=") return { result: null };
  const open = findMatchingAngleBackward(masked, k);
  if (open < 0) return { result: null };
  return { nextK: open - 1 };
}

/**
 * @param {string} masked
 * @param {number} k
 * @param {string} ch
 * @returns {{ result?: null, nextK?: number }}
 */
function stepArrowBracketBackward(masked, k, ch) {
  const open = findMatchingBackward(masked, k, ch === "]" ? "[" : "{", ch);
  if (open < 0) return { result: null };
  return { nextK: open - 1 };
}

/**
 * @param {string} masked
 * @param {number} k
 * @param {number} j
 * @returns {{ result?: ArrowParams | null, nextK?: number }}
 */
function stepArrowIdentifier(masked, k, j) {
  const start = wordStartBackward(masked, k + 1);
  const word = masked.slice(start, k + 1);
  const before = prevSignificantIndex(masked, start - 1);
  if (before >= 0 && masked[before] === ".") return { nextK: before - 1 };
  if (before >= 0 && masked[before] === ":") {
    return { result: arrowParenBeforeColon(masked, before) ?? null };
  }
  if (k !== j) return { nextK: start - 1 };
  return finishArrowFirstWord(masked, word, start, before);
}

/**
 * @param {string} masked
 * @param {string} word
 * @param {number} start
 * @param {number} before
 * @returns {{ result?: ArrowParams | null, nextK?: number }}
 */
function finishArrowFirstWord(masked, word, start, before) {
  /** @type {ArrowParams} */
  const ident = { kind: "ident", name: word, start, before: start - 1 };
  if (before < 0) return { result: ident };
  const bch = masked[before] ?? "";
  if (ARROW_TYPE_CONTINUATION_CHARS.has(bch)) return { nextK: before };
  if (!isIdChar(bch)) return { result: ident };
  const ps = wordStartBackward(masked, before + 1);
  if (masked.slice(ps, before + 1) === "async") return { result: ident };
  return { nextK: ps - 1 };
}

/**
 * Index just left of an arrow's parameters (for type-context scanning back
 * past `=>`), or -1 when the arrow cannot be resolved.
 * @param {string} masked
 * @param {number} arrowEqAt
 * @returns {number}
 */
function skipArrowLeft(masked, arrowEqAt) {
  const params = locateArrowParams(masked, arrowEqAt);
  return params === null ? -1 : params.before;
}

/**
 * Advance past a top-level `,` (or `limit`) inside a binding pattern,
 * skipping balanced nested groups and default expressions.
 * @param {string} text
 * @param {number} start
 * @param {number} limit
 * @returns {number}
 */
function skipToPatternDelimiter(text, start, limit) {
  let i = start;
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  while (i < limit) {
    const ch = text[i] ?? "";
    if (ch === "(") paren += 1;
    else if (ch === ")") paren = Math.max(0, paren - 1);
    else if (ch === "[") bracket += 1;
    else if (ch === "]") bracket = Math.max(0, bracket - 1);
    else if (ch === "{") brace += 1;
    else if (ch === "}") brace = Math.max(0, brace - 1);
    else if (ch === "," && paren === 0 && bracket === 0 && brace === 0) return i;
    i += 1;
  }
  return i;
}

/**
 * Collect binding identifiers from a destructuring/identifier pattern at
 * `start` in `text`, adding them through `add` (property keys are not
 * bindings; shorthand keys and nested patterns are).
 * @param {string} text
 * @param {number} start
 * @param {(name: string) => void} add
 * @param {number} depth
 * @returns {number}
 */
function parseBindingPattern(text, start, add, depth) {
  if (depth > 16) return start;
  let i = skipWhitespace(text, start);
  while (text.startsWith("...", i)) i = skipWhitespace(text, i + 3);
  const ch = text[i] ?? "";
  if (ch === "") return i;
  if (isIdStart(ch)) {
    let j = i + 1;
    while (isIdChar(text[j])) j += 1;
    const name = text.slice(i, j);
    if (name !== "this") add(name);
    return j;
  }
  if (ch === "{") {
    const close = findMatching(text, i, "{", "}");
    if (close === -1) return i + 1;
    return parseObjectPatternBody(text, i, close, add, depth);
  }
  if (ch === "[") {
    const close = findMatching(text, i, "[", "]");
    if (close === -1) return i + 1;
    return parseArrayPatternBody(text, i, close, add, depth);
  }
  return i;
}

/**
 * @param {string} text
 * @param {number} open
 * @param {number} close
 * @param {(name: string) => void} add
 * @param {number} depth
 * @returns {number}
 */
function parseObjectPatternBody(text, open, close, add, depth) {
  let p = open + 1;
  while (p < close) {
    p = skipWhitespace(text, p);
    if (p >= close) break;
    p = stepObjectPatternEntry(text, p, close, add, depth);
  }
  return close + 1;
}

/**
 * @param {string} text
 * @param {number} p
 * @param {number} close
 * @param {(name: string) => void} add
 * @param {number} depth
 */
function stepObjectPatternEntry(text, p, close, add, depth) {
  const c = text[p] ?? "";
  if (c === ",") return p + 1;
  if (text.startsWith("...", p)) {
    const afterRest = parseBindingPattern(text, p + 3, add, depth + 1);
    return skipToPatternDelimiter(text, afterRest, close);
  }
  if (c === "[") return stepComputedPatternEntry(text, p, close, add, depth);
  return stepNamedPatternEntry(text, p, close, add, depth);
}

/**
 * @param {string} text
 * @param {number} p
 * @param {number} close
 * @param {(name: string) => void} add
 * @param {number} depth
 */
function stepComputedPatternEntry(text, p, close, add, depth) {
  const computedClose = findMatching(text, p, "[", "]");
  if (computedClose === -1) return close;
  let next = skipWhitespace(text, computedClose + 1);
  if (text[next] === ":") next = parseBindingPattern(text, next + 1, add, depth + 1);
  return skipToPatternDelimiter(text, next, close);
}

/**
 * @param {string} text
 * @param {number} p
 * @param {number} close
 * @param {(name: string) => void} add
 * @param {number} depth
 */
function stepNamedPatternEntry(text, p, close, add, depth) {
  const parsed = scanPatternPropertyKey(text, p, close);
  if (parsed === undefined) return p + 1;
  let next = skipWhitespace(text, parsed.end);
  if (text[next] === ":") next = parseBindingPattern(text, next + 1, add, depth + 1);
  else if (isSimpleIdentifierWord(parsed.key)) add(parsed.key);
  return skipToPatternDelimiter(text, next, close);
}

/**
 * @param {string} text
 * @param {number} p
 * @param {number} close
 */
function scanPatternPropertyKey(text, p, close) {
  const c = text[p] ?? "";
  if (c === "'" || c === '"' || c === "`") {
    let q = p + 1;
    while (q < close && text[q] !== c) q += 1;
    return { key: text.slice(p + 1, q), end: Math.min(q + 1, close) };
  }
  if (isDigit(c)) {
    let q = p + 1;
    while (q < close && (isDigit(text[q]) || text[q] === ".")) q += 1;
    return { key: text.slice(p, q), end: q };
  }
  if (isIdStart(c)) {
    let q = p + 1;
    while (q < close && isIdChar(text[q])) q += 1;
    return { key: text.slice(p, q), end: q };
  }
  return undefined;
}

/**
 * @param {string} text
 * @param {number} open
 * @param {number} close
 * @param {(name: string) => void} add
 * @param {number} depth
 */
function parseArrayPatternBody(text, open, close, add, depth) {
  let p = open + 1;
  while (p < close) {
    p = skipWhitespace(text, p);
    if (p >= close) break;
    if (text[p] === ",") {
      p += 1;
      continue;
    }
    p = parseBindingPattern(text, p, add, depth + 1);
    p = skipToPatternDelimiter(text, p, close);
    if (text[p] === ",") p += 1;
  }
  return close + 1;
}

/**
 * Add every parameter binding in a parenthesized list to `add`. Splits
 * top-level comma-separated parameters and takes each parameter's pattern
 * before its optional `: type` / `= default` suffix.
 * @param {string} masked
 * @param {number} contentStart
 * @param {number} closeParen
 * @param {(name: string) => void} add
 */
function collectParamBindings(masked, contentStart, closeParen, add) {
  const inner = masked.slice(contentStart, closeParen);
  for (const rawPart of splitTopLevel(inner, ",")) {
    const stripped = stripParamPrefix(trimWhitespace(rawPart));
    if (stripped === "") continue;
    const pattern = trimWhitespace(stripped.slice(0, paramPatternCut(stripped)));
    if (pattern === "") continue;
    parseBindingPattern(pattern, 0, add, 0);
  }
}

const PARAM_MODIFIERS = ["public", "private", "protected", "readonly", "override"];

/**
 * @param {string} part
 * @returns {string}
 */
function stripParamPrefix(part) {
  let s = part;
  for (;;) {
    let stripped = false;
    for (const mod of PARAM_MODIFIERS) {
      if (startsWithWord(s, 0, mod)) {
        s = trimWhitespace(s.slice(mod.length));
        stripped = true;
      }
    }
    if (s.startsWith("...")) {
      s = trimWhitespace(s.slice(3));
      stripped = true;
    }
    if (!stripped) return s;
  }
}

/**
 * @param {string} part
 * @returns {number}
 */
function paramPatternCut(part) {
  const depth = { paren: 0, bracket: 0, brace: 0 };
  for (let i = 0; i < part.length; i += 1) {
    const ch = part[i] ?? "";
    updateBracketDepth(depth, ch);
    if ((ch === ":" || ch === "=") && isTopLevelDepth(depth)) return i;
  }
  return part.length;
}

/** Keywords/operators whose following paren group is not a method param list. */
const NON_METHOD_PAREN_WORDS = new Set([
  "if", "for", "while", "switch", "catch", "with", "function", "return", "throw",
  "typeof", "void", "delete", "await", "yield", "new", "in", "of", "instanceof",
  "do", "else", "case", "super", "import",
]);

/**
 * Scan a variable declarator's initializer starting just past `=` in masked
 * text. Continues until the top-level declarator comma (returned so the
 * caller can parse the next binding pattern), or until a declaration end:
 * top-level `;`, newline (JS ASI), enclosing `)`/`}` (e.g. for-header),
 * or end of input. Nested (), [], {} and masked string/template literals
 * are skipped so their commas never look like declarator separators.
 * @param {string} masked
 * @param {number} start
 * @returns {{ kind: "comma" | "end", index: number }}
 */
function skipDeclaratorInitializer(masked, start) {
  let i = skipWhitespace(masked, start);
  const depth = { paren: 0, bracket: 0, brace: 0 };
  const limit = masked.length;
  while (i < limit) {
    const ch = masked[i] ?? "";
    if (ch === "'" || ch === '"' || ch === "`") {
      const end = skipQuotedLiteralInInit(masked, i, limit);
      if (end === -1) return { kind: "end", index: limit };
      i = end;
      continue;
    }
    const stopped = stepDeclaratorDelimiter(masked, i, ch, depth);
    if (stopped !== undefined) return stopped;
    i += 1;
  }
  return { kind: "end", index: limit };
}

/**
 * @param {string} masked
 * @param {number} i
 * @param {number} limit
 * @returns {number}
 */
function skipQuotedLiteralInInit(masked, i, limit) {
  const quote = masked[i];
  let j = i + 1;
  while (j < limit && masked[j] !== quote) j += 1;
  return j >= limit ? -1 : j + 1;
}

const INIT_OPEN_BRACKET = new Map([
  ["(", "paren"],
  ["[", "bracket"],
  ["{", "brace"],
]);
const INIT_CLOSE_BRACKET = new Map([
  [")", "paren"],
  ["]", "bracket"],
  ["}", "brace"],
]);

/**
 * @param {string} masked
 * @param {number} i
 * @param {string} ch
 * @param {{paren: number, bracket: number, brace: number}} depth
 * @returns {{ kind: "comma" | "end", index: number } | undefined}
 */
function stepDeclaratorDelimiter(masked, i, ch, depth) {
  const openKey = INIT_OPEN_BRACKET.get(ch);
  if (openKey !== undefined) {
    addBracketDepth(depth, openKey, 1);
    return undefined;
  }
  const closeKey = INIT_CLOSE_BRACKET.get(ch);
  if (closeKey !== undefined) return closeDeclaratorInitializerBracket(depth, closeKey, i);
  return checkDeclaratorInitializerBoundary(masked, i, ch, depth);
}

/**
 * @param {{paren: number, bracket: number, brace: number}} depth
 * @param {string} key
 * @param {number} i
 * @returns {{ kind: "end", index: number } | undefined}
 */
function closeDeclaratorInitializerBracket(depth, key, i) {
  if (bracketDepthValue(depth, key) === 0) return { kind: "end", index: i };
  addBracketDepth(depth, key, -1);
  return undefined;
}

/**
 * @param {BracketDepth} depth
 * @param {string} key
 * @param {number} delta
 */
function addBracketDepth(depth, key, delta) {
  if (key === "paren") depth.paren += delta;
  else if (key === "bracket") depth.bracket += delta;
  else if (key === "brace") depth.brace += delta;
}

/**
 * @param {BracketDepth} depth
 * @param {string} key
 * @returns {number}
 */
function bracketDepthValue(depth, key) {
  if (key === "paren") return depth.paren;
  if (key === "bracket") return depth.bracket;
  return depth.brace;
}

/**
 * @param {string} masked
 * @param {number} i
 * @param {string} ch
 * @param {{paren: number, bracket: number, brace: number}} depth
 * @returns {{ kind: "comma" | "end", index: number } | undefined}
 */
function checkDeclaratorInitializerBoundary(masked, i, ch, depth) {
  if (!isTopLevelDepth(depth)) return undefined;
  if (ch === ",") return { kind: "comma", index: i };
  if (ch !== ";" && ch !== "\n" && ch !== "\r") return undefined;
  if (ch !== ";") {
    const next = skipWhitespace(masked, i + 1);
    if (masked[next] === ",") return { kind: "comma", index: next };
  }
  return { kind: "end", index: i };
}

/**
 * Count every lexical binding occurrence of each identifier in `masked`:
 * variable declarations, function/class declaration/expression names,
 * enum/namespace/module declarations, parameters of functions/arrows/
 * methods, catch parameters and destructuring patterns.
 * Used to conservatively leave shadowed noop-handler names unjudged (#2).
 * @param {string} masked
 * @returns {Map<string, number>}
 */
function collectBindingCounts(masked) {
  /** @type {Map<string, number>} */
  const counts = new Map();
  /**
   * @param {string} name
   */
  const add = (name) => {
    if (!isSimpleIdentifierWord(name) || name === "this") return;
    counts.set(name, (counts.get(name) ?? 0) + 1);
  };
  for (const kw of ["const", "let", "var"]) {
    forEachKeywordOccurrence(masked, kw, true, (at) => collectVariableDeclaratorsAt(masked, at, kw, add));
  }
  forEachKeywordOccurrence(masked, "function", false, (at) => collectFunctionBindingAt(masked, at, add));
  forEachKeywordOccurrence(masked, "class", true, (at) => collectClassBindingAt(masked, at, add));
  for (const kw of ["enum", "namespace", "module"]) {
    forEachKeywordOccurrence(masked, kw, true, (at) => collectNamedTypeBindingAt(masked, at, kw, add));
  }
  collectArrowParamBindings(masked, add);
  forEachKeywordOccurrence(masked, "catch", true, (at) => collectCatchBindingAt(masked, at, add));
  collectMethodParamBindings(masked, add);
  return counts;
}

/**
 * @param {string} masked
 * @param {string} kw
 * @param {boolean} rejectDot
 * @param {(at: number) => void} fn
 */
function forEachKeywordOccurrence(masked, kw, rejectDot, fn) {
  let from = 0;
  for (;;) {
    const at = masked.indexOf(kw, from);
    if (at === -1) return;
    from = at + kw.length;
    if (!isKeywordTokenAt(masked, at, kw, rejectDot)) continue;
    fn(at);
  }
}

/**
 * @param {string} masked
 * @param {number} at
 * @param {string} kw
 * @param {boolean} rejectDot
 * @returns {boolean}
 */
function isKeywordTokenAt(masked, at, kw, rejectDot) {
  if (isIdChar(masked[at - 1]) || isIdChar(masked[at + kw.length])) return false;
  return !(rejectDot && masked[at - 1] === ".");
}

/**
 * @param {string} masked
 * @param {number} cursor
 * @returns {boolean}
 */
function isDeclaratorPatternStart(masked, cursor) {
  return (
    isIdStart(masked[cursor]) ||
    masked[cursor] === "{" ||
    masked[cursor] === "[" ||
    masked.startsWith("...", cursor)
  );
}

const DECLARATOR_MODIFIER_TERMINATORS = new Set([":", "=", ",", ";", ")"]);

/**
 * @param {string} masked
 * @param {number} afterPattern
 * @returns {number | null}
 */
function declaratorContinuationAfterPattern(masked, afterPattern) {
  let next = skipWhitespace(masked, afterPattern);
  if (masked[next] === "!" || masked[next] === "?") {
    const afterModifier = skipWhitespace(masked, next + 1);
    if (DECLARATOR_MODIFIER_TERMINATORS.has(masked[afterModifier] ?? "")) next = afterModifier;
  }
  if (masked[next] === ":") {
    const typeEnd = skipTypeAt(masked, next + 1);
    if (typeEnd === -1) return null;
    next = skipWhitespace(masked, typeEnd);
  }
  if (startsWithWord(masked, next, "of") || startsWithWord(masked, next, "in")) return null;
  return checkDeclaratorContinuation(masked, next);
}

/**
 * @param {string} masked
 * @param {number} next
 * @returns {number | null}
 */
function checkDeclaratorContinuation(masked, next) {
  if (masked[next] === "=" && masked[next + 1] !== ">" && masked[next + 1] !== "=") {
    const sep = skipDeclaratorInitializer(masked, next + 1);
    return sep.kind === "comma" ? skipWhitespace(masked, sep.index + 1) : null;
  }
  if (masked[next] === ",") return skipWhitespace(masked, next + 1);
  return null;
}

/**
 * @param {string} masked
 * @param {number} cursor
 * @param {(name: string) => void} add
 * @returns {number | null}
 */
function tryNextDeclarator(masked, cursor, add) {
  if (!isDeclaratorPatternStart(masked, cursor)) return null;
  const afterPattern = parseBindingPattern(masked, cursor, add, 0);
  if (afterPattern <= cursor) return null;
  return declaratorContinuationAfterPattern(masked, afterPattern);
}

/**
 * @param {string} masked
 * @param {number} at
 * @param {string} kw
 * @param {(name: string) => void} add
 */
function collectVariableDeclaratorsAt(masked, at, kw, add) {
  let cursor = skipWhitespace(masked, at + kw.length);
  for (let declarator = 0; declarator < 128; declarator += 1) {
    const nextCursor = tryNextDeclarator(masked, cursor, add);
    if (nextCursor === null) return;
    cursor = nextCursor;
  }
}

/**
 * @param {string} masked
 * @param {number} at
 * @param {(name: string) => void} add
 */
function collectFunctionBindingAt(masked, at, add) {
  let i = skipWhitespace(masked, at + "function".length);
  if (masked[i] === "*") i = skipWhitespace(masked, i + 1);
  if (isIdStart(masked[i])) {
    let j = i + 1;
    while (isIdChar(masked[j])) j += 1;
    add(masked.slice(i, j));
    i = skipWhitespace(masked, j);
  }
  if (masked[i] !== "(") return;
  const close = findMatching(masked, i, "(", ")");
  if (close === -1) return;
  collectParamBindings(masked, i + 1, close, add);
}

const CLASS_EXTENDS_WORDS = new Set(["extends", "implements"]);

/**
 * @param {string} masked
 * @param {number} at
 * @param {(name: string) => void} add
 */
function collectClassBindingAt(masked, at, add) {
  const i = skipWhitespace(masked, at + "class".length);
  if (!isIdStart(masked[i])) return;
  let j = i + 1;
  while (isIdChar(masked[j])) j += 1;
  const name = masked.slice(i, j);
  if (!CLASS_EXTENDS_WORDS.has(name)) add(name);
}

/**
 * @param {string} masked
 * @param {number} at
 * @param {string} kw
 * @param {(name: string) => void} add
 */
function collectNamedTypeBindingAt(masked, at, kw, add) {
  const i = skipWhitespace(masked, at + kw.length);
  if (!isIdStart(masked[i])) return;
  let j = i + 1;
  while (isIdChar(masked[j])) j += 1;
  add(masked.slice(i, j));
}

/**
 * @param {string} masked
 * @param {(name: string) => void} add
 */
function collectArrowParamBindings(masked, add) {
  let from = 0;
  for (;;) {
    const at = masked.indexOf("=>", from);
    if (at === -1) return;
    from = at + 2;
    const params = locateArrowParams(masked, at);
    if (params === null) continue;
    if (params.kind === "paren") collectParamBindings(masked, params.open + 1, params.close, add);
    else add(params.name);
  }
}

/**
 * @param {string} masked
 * @param {number} at
 * @param {(name: string) => void} add
 */
function collectCatchBindingAt(masked, at, add) {
  const i = skipWhitespace(masked, at + "catch".length);
  if (masked[i] !== "(") return;
  const close = findMatching(masked, i, "(", ")");
  if (close === -1) return;
  collectParamBindings(masked, i + 1, close, add);
}

/**
 * @param {string} masked
 * @param {number} at
 * @param {(name: string) => void} add
 */
function collectMethodParamBindingsAt(masked, at, add) {
  const before = prevSignificantIndex(masked, at - 1);
  if (before < 0 || !isIdChar(masked[before])) return;
  const start = wordStartBackward(masked, before + 1);
  const word = masked.slice(start, before + 1);
  if (NON_METHOD_PAREN_WORDS.has(word)) return;
  const close = findMatching(masked, at, "(", ")");
  if (close === -1) return;
  const after = skipMethodParamListTail(masked, close);
  if (after === -1) return;
  if (masked[after] !== "{") return;
  collectParamBindings(masked, at + 1, close, add);
}

/**
 * @param {string} masked
 * @param {number} close
 * @returns {number}
 */
function skipMethodParamListTail(masked, close) {
  let after = skipWhitespace(masked, close + 1);
  if (masked[after] !== ":") return after;
  const typeEnd = skipTypeAt(masked, after + 1);
  if (typeEnd === -1) return -1;
  return skipWhitespace(masked, typeEnd);
}

/**
 * @param {string} masked
 * @param {(name: string) => void} add
 */
function collectMethodParamBindings(masked, add) {
  let from = 0;
  for (;;) {
    const at = masked.indexOf("(", from);
    if (at === -1) return;
    from = at + 1;
    collectMethodParamBindingsAt(masked, at, add);
  }
}

/**
 * Names bound in this masked file to a noop promise handler (#280):
 * function declarations with noop bodies and const/let/var initialisers
 * that are noop handlers or aliases of an already-collected name
 * (bounded fixpoint passes for alias chains). Best-effort linear scan:
 * a TS type annotation (`const h: T = ...`, `function h(): void {...}`)
 * is skipped to the `=`/`{`, and exotic shapes simply stay unjudged.
 * A name with any additional lexical binding in the file (parameter,
 * block-scoped declaration, catch binding, ...) is conservatively left
 * unresolved so shadowed references are never flagged (#2).
 * @param {string} masked
 * @returns {Set<string>}
 */
function collectNoopHandlerNames(masked) {
  const state = createNoopHandlerState(masked);
  collectFunctionNoopNames(masked, state);
  collectVariableNoopNames(masked, state);
  if (state.names.size === 0) return state.names;
  return resolveNoopHandlerNames(state);
}

/**
 * @param {string} masked
 * @returns {NoopHandlerState}
 */
function createNoopHandlerState(masked) {
  /** @type {Set<string>} */
  const names = new Set();
  /** @type {Map<string, number>} */
  const noopCounts = new Map();
  /** @type {Set<number>} */
  const recordedDeclOffsets = new Set();
  return {
    names,
    noopCounts,
    recordedDeclOffsets,
    reassignedNames: collectReassignedNames(masked),
    bindings: collectBindingCounts(masked),
  };
}

/**
 * @param {NoopHandlerState} state
 * @param {string} name
 */
function recordNoopHandler(state, name) {
  state.names.add(name);
  state.noopCounts.set(name, (state.noopCounts.get(name) ?? 0) + 1);
}

/**
 * @param {NoopHandlerState} state
 * @returns {Set<string>}
 */
function resolveNoopHandlerNames(state) {
  const resolved = new Set();
  for (const name of state.names) {
    if ((state.noopCounts.get(name) ?? 0) >= (state.bindings.get(name) ?? 0)) resolved.add(name);
  }
  return resolved;
}

/**
 * @param {string} masked
 * @param {NoopHandlerState} state
 */
function collectFunctionNoopNames(masked, state) {
  for (let pass = 0; pass < 8; pass += 1) {
    if (!runFunctionNoopPass(masked, state)) return;
  }
}

/**
 * @param {string} masked
 * @param {NoopHandlerState} state
 */
function runFunctionNoopPass(masked, state) {
  let grew = false;
  let from = 0;
  for (;;) {
    const at = masked.indexOf("function", from);
    if (at === -1) return grew;
    from = at + "function".length;
    if (isIdChar(masked[at - 1])) continue;
    if (tryRecordFunctionNoopAt(masked, at, state)) grew = true;
  }
}

/**
 * @param {string} masked
 * @param {number} at
 */
function functionNoopDeclAt(masked, at) {
  let i = skipWhitespace(masked, at + "function".length);
  if (masked[i] === "*") i = skipWhitespace(masked, i + 1);
  if (!isIdStart(masked[i])) return undefined;
  let j = i;
  while (isIdChar(masked[j])) j += 1;
  const name = masked.slice(i, j);
  j = skipWhitespace(masked, j);
  if (masked[j] !== "(") return undefined;
  const closeParen = findMatching(masked, j, "(", ")");
  if (closeParen === -1) return undefined;
  j = skipWhitespace(masked, closeParen + 1);
  if (masked[j] === ":") {
    const typeEnd = skipTypeAt(masked, j + 1);
    if (typeEnd === -1) return undefined;
    j = skipWhitespace(masked, typeEnd);
  }
  if (masked[j] !== "{") return undefined;
  const closeBrace = findMatching(masked, j, "{", "}");
  if (closeBrace === -1) return undefined;
  return { name, bodyStart: j + 1, bodyEnd: closeBrace };
}

/**
 * @param {string} masked
 * @param {number} at
 * @param {NoopHandlerState} state
 */
function tryRecordFunctionNoopAt(masked, at, state) {
  if (state.recordedDeclOffsets.has(at)) return false;
  const decl = functionNoopDeclAt(masked, at);
  if (decl === undefined) return false;
  const body = masked.slice(decl.bodyStart, decl.bodyEnd);
  if (!isNoopBody(body, state.names)) return false;
  if (!callCalleesUnambiguous(body, state.names, state.bindings)) return false;
  if (state.reassignedNames.has(decl.name)) return false;
  recordNoopHandler(state, decl.name);
  state.recordedDeclOffsets.add(at);
  return true;
}

/**
 * @param {string} masked
 * @param {NoopHandlerState} state
 */
function collectVariableNoopNames(masked, state) {
  for (let pass = 0; pass < 8; pass += 1) {
    if (!runVariableNoopPass(masked, state)) return;
  }
}

/**
 * @param {string} masked
 * @param {NoopHandlerState} state
 */
function runVariableNoopPass(masked, state) {
  let grew = false;
  for (const kw of ["const", "let", "var"]) {
    let from = 0;
    for (;;) {
      const at = masked.indexOf(kw, from);
      if (at === -1) break;
      from = at + kw.length;
      if (!isKeywordTokenAt(masked, at, kw, true)) continue;
      if (tryRecordVariableNoopAt(masked, at, kw, state)) grew = true;
    }
  }
  return grew;
}

/**
 * @param {string} masked
 * @param {number} colonAt
 */
function findDeclaratorAssignmentAfterType(masked, colonAt) {
  const depth = { paren: 0, bracket: 0, brace: 0 };
  for (let k = colonAt + 1; k < masked.length; k += 1) {
    const c = masked[k] ?? "";
    updateBracketDepth(depth, c);
    if (!isTopLevelDepth(depth)) continue;
    if (c === "=" && masked[k + 1] !== "=" && masked[k + 1] !== ">") return k;
    if (c === ";" || c === ",") return -1;
  }
  return -1;
}

/**
 * @param {string} masked
 * @param {number} initStart
 */
function findDeclaratorInitializerEnd(masked, initStart) {
  const depth = { paren: 0, bracket: 0, brace: 0 };
  for (let k = initStart; k < masked.length; k += 1) {
    const c = masked[k] ?? "";
    if (c === "}") {
      if (depth.brace === 0) return k;
      depth.brace -= 1;
      continue;
    }
    updateBracketDepth(depth, c);
    if ((c === ";" || c === ",") && isTopLevelDepth(depth)) return k;
  }
  return masked.length;
}

/**
 * @param {string} trimmed
 * @param {NoopHandlerState} state
 */
function isUnshadowedNoopReference(trimmed, state) {
  if (!isSimpleIdentifierWord(trimmed)) return false;
  if (!state.names.has(trimmed)) return false;
  if ((state.bindings.get(trimmed) ?? 0) !== 1) return false;
  return !state.reassignedNames.has(trimmed);
}

/**
 * @param {string} trimmed
 * @param {string} init
 * @param {NoopHandlerState} state
 */
function initializerHasNoopStatus(trimmed, init, state) {
  const isIdent = isSimpleIdentifierWord(trimmed);
  if (isIdent) {
    const initIsNoop = isNoopPromiseHandler(init);
    return initIsNoop || isUnshadowedNoopReference(trimmed, state);
  }
  const initIsNoop = isNoopPromiseHandler(init, state.names);
  return initIsNoop && callCalleesUnambiguous(init, state.names, state.bindings);
}

/**
 * @param {string} masked
 * @param {number} at
 * @param {string} kw
 * @param {NoopHandlerState} state
 */
function variableNoopDeclAt(masked, at, kw, state) {
  if (state.recordedDeclOffsets.has(at)) return undefined;
  let i = skipWhitespace(masked, at + kw.length);
  if (!isIdStart(masked[i])) return undefined;
  let j = i;
  while (isIdChar(masked[j])) j += 1;
  const name = masked.slice(i, j);
  j = skipWhitespace(masked, j);
  if (masked[j] === ":") {
    const found = findDeclaratorAssignmentAfterType(masked, j);
    if (found === -1) return undefined;
    j = found;
  }
  if (masked[j] !== "=" || masked[j + 1] === "=" || masked[j + 1] === ">") return undefined;
  const initStart = skipWhitespace(masked, j + 1);
  const initEnd = findDeclaratorInitializerEnd(masked, initStart);
  const init = masked.slice(initStart, initEnd);
  const trimmed = peelGroupingParens(init);
  if (!initializerHasNoopStatus(trimmed, init, state)) return undefined;
  if (state.reassignedNames.has(name)) return undefined;
  return { name };
}

/**
 * @param {string} masked
 * @param {number} at
 * @param {string} kw
 * @param {NoopHandlerState} state
 */
function tryRecordVariableNoopAt(masked, at, kw, state) {
  const decl = variableNoopDeclAt(masked, at, kw, state);
  if (decl === undefined) return false;
  recordNoopHandler(state, decl.name);
  state.recordedDeclOffsets.add(at);
  return true;
}

/**
 * Text of the `argIndex`-th top-level argument of the call at `parenAt`
 * in masked text, or null when the call has fewer arguments.
 * @param {string} masked
 * @param {number} parenAt
 * @param {number} argIndex
 * @returns {string | null}
 */
function callArgText(masked, parenAt, argIndex) {
  const close = findMatching(masked, parenAt, "(", ")");
  if (close === -1) return null;
  const args = splitTopLevel(masked.slice(parenAt + 1, close), ",");
  if (argIndex >= args.length) return null;
  return args[argIndex] ?? null;
}


/**
 * True when the call at `parenAt` in masked text has a noop handler at
 * `argIndex` (0 for `.catch(fn)`, 1 for `.then(ok, onRejected)` — #450:
 * a two-arg `.then` rejection handler swallows exactly like `.catch`),
 * additionally resolving same-file noop handler names (#280/#666: an
 * inline handler that only calls a same-file noop needs the index too).
 * The name index is resolved lazily, at most once per file.
 * @param {string} masked
 * @param {number} parenAt
 * @param {number} argIndex
 * @param {() => Set<string>} getNoopNames
 * @returns {boolean}
 */
function callHasNoopHandler(masked, parenAt, argIndex, getNoopNames) {
  const arg = callArgText(masked, parenAt, argIndex);
  if (arg === null) return false;
  return isNoopPromiseHandler(arg, getNoopNames());
}

/**
 * Index of the call `(` after a promise-handler method name or bracket key,
 * skipping whitespace/comments (already masked) and accepting optional-call
 * `?.` before it (#775). Returns -1 when no call follows.
 * @param {string} masked
 * @param {number} start
 * @returns {number}
 */
function promiseCallParenAt(masked, start) {
  let i = skipWhitespace(masked, start);
  if (masked[i] === "?" && masked[i + 1] === ".") {
    i = skipWhitespace(masked, i + 2);
  }
  return masked[i] === "(" ? i : -1;
}

/**
 * @param {string} original
 * @param {string} masked
 * @returns {number[]}
 */
function findEmptyCatchOffsetsInMasked(original, masked) {
  /** @type {number[]} */
  const offsets = [];
  /** @type {Set<string> | undefined} */
  let cachedNoopNames;
  const getNoopNames = () => {
    if (cachedNoopNames === undefined) cachedNoopNames = collectNoopHandlerNames(masked);
    return cachedNoopNames;
  };
  collectCatchHandlerOffsets(masked, getNoopNames, offsets);
  collectThenHandlerOffsets(masked, getNoopNames, offsets);
  collectBracketHandlerOffsets(original, masked, getNoopNames, offsets);
  return offsets;
}

/**
 * @param {string} masked
 * @param {() => Set<string>} getNoopNames
 * @param {number[]} offsets
 */
function collectCatchHandlerOffsets(masked, getNoopNames, offsets) {
  let from = 0;
  for (;;) {
    const at = masked.indexOf("catch", from);
    if (at === -1) return;
    from = at + "catch".length;
    if (isIdChar(masked[at - 1])) continue;
    if (!startsWithWord(masked, at, "catch")) continue;
    const prevAt = prevNonWhitespaceIndex(masked, at);
    const prev = prevAt >= 0 ? (masked[prevAt] ?? "") : "";
    if (prev === ".") {
      recordPromiseCatchOffset(masked, at, prevAt, getNoopNames, offsets);
      continue;
    }
    recordTryCatchOffset(masked, at, getNoopNames, offsets);
  }
}

/**
 * @param {string} masked
 * @param {number} at
 * @param {number} prevAt
 * @param {() => Set<string>} getNoopNames
 * @param {number[]} offsets
 */
function recordPromiseCatchOffset(masked, at, prevAt, getNoopNames, offsets) {
  const spread = prevAt >= 2 && masked[prevAt - 1] === "." && masked[prevAt - 2] === ".";
  if (spread) return;
  const parenAt = promiseCallParenAt(masked, at + "catch".length);
  if (parenAt !== -1 && callHasNoopHandler(masked, parenAt, 0, getNoopNames)) offsets.push(at);
}

/**
 * @param {string} masked
 * @param {number} at
 * @param {() => Set<string>} getNoopNames
 * @param {number[]} offsets
 */
function recordTryCatchOffset(masked, at, getNoopNames, offsets) {
  let i = skipWhitespace(masked, at + "catch".length);
  if (masked[i] === "(") {
    const end = findMatching(masked, i, "(", ")");
    if (end === -1) return;
    i = skipWhitespace(masked, end + 1);
  }
  if (masked[i] !== "{") return;
  const close = findMatching(masked, i, "{", "}");
  if (close === -1) return;
  const catchBody = masked.slice(i + 1, close);
  const noopNames = catchBody.includes("(") ? getNoopNames() : undefined;
  if (isNoopBody(catchBody, noopNames)) offsets.push(at);
}

/**
 * @param {string} masked
 * @param {() => Set<string>} getNoopNames
 * @param {number[]} offsets
 */
function collectThenHandlerOffsets(masked, getNoopNames, offsets) {
  let tFrom = 0;
  for (;;) {
    const at = masked.indexOf("then", tFrom);
    if (at === -1) return;
    tFrom = at + "then".length;
    if (isIdChar(masked[at - 1])) continue;
    if (!startsWithWord(masked, at, "then")) continue;
    recordPromiseThenOffset(masked, at, getNoopNames, offsets);
  }
}

/**
 * @param {string} masked
 * @param {number} at
 * @param {() => Set<string>} getNoopNames
 * @param {number[]} offsets
 */
function recordPromiseThenOffset(masked, at, getNoopNames, offsets) {
  const prevAt = prevNonWhitespaceIndex(masked, at);
  if (prevAt < 0 || masked[prevAt] !== ".") return;
  if (prevAt >= 2 && masked[prevAt - 1] === "." && masked[prevAt - 2] === ".") return;
  const parenAt = promiseCallParenAt(masked, at + "then".length);
  if (parenAt !== -1 && callHasNoopHandler(masked, parenAt, 1, getNoopNames)) offsets.push(at);
}

/**
 * @param {string} original
 * @param {string} masked
 * @param {() => Set<string>} getNoopNames
 * @param {number[]} offsets
 */
function collectBracketHandlerOffsets(original, masked, getNoopNames, offsets) {
  let bFrom = 0;
  for (;;) {
    const at = masked.indexOf("[", bFrom);
    if (at === -1) return;
    bFrom = at + 1;
    recordBracketHandlerOffset(original, masked, at, getNoopNames, offsets);
  }
}

/**
 * @param {string} original
 * @param {string} masked
 * @param {number} at
 * @param {() => Set<string>} getNoopNames
 * @param {number[]} offsets
 */
function recordBracketHandlerOffset(original, masked, at, getNoopNames, offsets) {
  const br = bracketString(original, masked, at) ?? bracketComputedString(original, masked, at);
  if (br === undefined || (br.content !== "catch" && br.content !== "then")) return;
  const parenAt = promiseCallParenAt(masked, br.end);
  const argIndex = br.content === "catch" ? 0 : 1;
  if (parenAt !== -1 && callHasNoopHandler(masked, parenAt, argIndex, getNoopNames)) {
    offsets.push(at);
  }
}

/**
 * Offsets of every fail-open empty catch (try/catch or promise) in `text`.
 * @param {string} text
 * @returns {number[]}
 */
export function findEmptyCatchOffsets(text) {
  return findEmptyCatchOffsetsInMasked(text, maskNonCode(text));
}

/**
 * @param {string} text
 * @returns {boolean}
 */
export function hasEmptyCatch(text) {
  return findEmptyCatchOffsets(text).length > 0;
}

/**
 * After a `.skip`/`.only`/`.skipIf`/`.if` modifier (or its bracket form),
 * is there a call? Allows whitespace/comments (masked), further
 * `.member`/`[...]` chain segments (`test.only.concurrent(...)`,
 * `test["skip"].if(...)`, escaped members included — #506), then `(`.
 * @param {string} original
 * @param {string} masked
 * @param {number} pos index just past the modifier
 * @returns {boolean}
 */
function isModifierCall(original, masked, pos) {
  let i = skipWhitespace(masked, pos);
  for (let guard = 0; guard < 32; guard += 1) {
    const ch = masked[i];
    if (ch === "(") return true;
    if (ch === ".") {
      const ident = readIdentifierAt(masked, skipWhitespace(masked, i + 1));
      if (ident === undefined) return false;
      i = skipWhitespace(masked, ident.end);
      continue;
    }
    if (ch === "[") {
      const br = bracketString(original, masked, i);
      if (br === undefined || !isSimpleIdentifierWord(br.content)) return false;
      i = skipWhitespace(masked, br.end);
      continue;
    }
    return false;
  }
  return false;
}

/** Bare test-runner function names whose modifiers focus/skip (#666). */
const TEST_RECEIVER_WORDS = new Set(["test", "describe", "it", "suite"]);
/** Bare skipped-test callable names, including bun:test `xtest` (#666/#773). */
const SKIPPED_CALLABLE_WORDS = new Set(["xdescribe", "xit", "xtest"]);

/**
 * @param {string} masked
 * @param {number} fromExclusive
 * @returns {number}
 */
function prevNonWhitespaceIndex(masked, fromExclusive) {
  let i = fromExclusive - 1;
  while (i >= 0 && isWhitespace(masked[i])) i -= 1;
  return i;
}

/**
 * Identifier word ending at or before `endExclusive` (whitespace skipped),
 * decoding `\uXXXX`/`\u{...}` escapes. Undefined when no word ends there.
 * @param {string} masked
 * @param {number} endExclusive
 * @returns {{value: string, start: number, end: number} | undefined}
 */
function wordEndingAt(masked, endExclusive) {
  let end = endExclusive;
  while (end > 0 && isWhitespace(masked[end - 1])) end -= 1;
  let start = end;
  while (start > 0 && (isIdChar(masked[start - 1]) || masked[start - 1] === "\\")) {
    start -= 1;
    if (end - start > 128) return undefined;
  }
  if (start === end) return undefined;
  return { value: decodeStringEscapes(masked.slice(start, end)), start, end };
}

/**
 * One simple string literal at `i` in masked text, decoded from the
 * original at the same offsets (masking blanks contents, keeps quotes).
 * @param {string} original
 * @param {string} masked
 * @param {number} i
 * @returns {{content: string, end: number} | undefined}
 */
function parseSimpleStringAt(original, masked, i) {
  const quote = masked[i];
  if (quote !== "'" && quote !== '"' && quote !== "`") return undefined;
  let j = i + 1;
  while (j < masked.length && j - i <= MAX_BRACKET_STRING && masked[j] !== quote) j += 1;
  if (j >= masked.length || masked[j] !== quote) return undefined;
  if (quote === "`" && original.slice(i + 1, j).includes("${")) return undefined;
  return { content: decodeStringEscapes(original.slice(i + 1, j)), end: j + 1 };
}

/**
 * Skip a nested template literal region starting at its opening backtick,
 * handling escapes and nested `${...}` interpolations.
 * @param {string} original
 * @param {number} start
 * @param {number} limit
 * @param {number} depth
 * @returns {number} index just past the closing backtick, or -1
 */
function skipTemplateLiteralRegion(original, start, limit, depth) {
  if (depth > 16) return -1;
  let i = start + 1;
  while (i < limit) {
    const ch = original[i] ?? "";
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "`") return i + 1;
    if (ch === "$" && original[i + 1] === "{") {
      const close = findTemplateInterpolationClose(original, i + 2, limit, depth + 1);
      if (close === -1) return -1;
      i = close + 1;
      continue;
    }
    i += 1;
  }
  return -1;
}

/**
 * Index of the `}` closing a template interpolation opened before `start`,
 * skipping quoted strings, comments and nested template literals.
 * @param {string} original
 * @param {number} start
 * @param {number} limit
 * @param {number} depth
 * @returns {number}
 */
function findTemplateInterpolationClose(original, start, limit, depth) {
  if (depth > 16) return -1;
  let braceDepth = 1;
  let i = start;
  while (i < limit) {
    const ch = original[i] ?? "";
    const nestedEnd = templateNestedRegionEnd(original, i, ch, limit, depth);
    if (nestedEnd === -1) return -1;
    if (nestedEnd !== null) {
      i = nestedEnd;
      continue;
    }
    if (ch === "{") braceDepth += 1;
    else if (ch === "}") {
      braceDepth -= 1;
      if (braceDepth === 0) return i;
    }
    i += 1;
  }
  return -1;
}

/**
 * @param {string} original
 * @param {number} i
 * @param {string} ch
 * @param {number} limit
 * @param {number} depth
 * @returns {number | null}
 */
function templateNestedRegionEnd(original, i, ch, limit, depth) {
  if (ch === "'" || ch === '"') return skipTemplateQuotedString(original, i, limit);
  if (ch === "`") return skipTemplateLiteralRegion(original, i, limit, depth + 1);
  if (ch === "/" && original[i + 1] === "/") return skipTemplateLineComment(original, i, limit);
  if (ch === "/" && original[i + 1] === "*") return skipTemplateBlockComment(original, i, limit);
  return null;
}

/**
 * @param {string} original
 * @param {number} start
 * @param {number} limit
 */
function skipTemplateQuotedString(original, start, limit) {
  const quote = original[start];
  let i = start + 1;
  while (i < limit) {
    const c = original[i] ?? "";
    if (c === "\\") {
      i += 2;
      continue;
    }
    if (c === quote) return i + 1;
    if (c === "\n" || c === "\r") return i;
    i += 1;
  }
  return i;
}

/**
 * @param {string} original
 * @param {number} start
 * @param {number} limit
 */
function skipTemplateLineComment(original, start, limit) {
  let i = start + 2;
  while (i < limit && original[i] !== "\n" && original[i] !== "\r") i += 1;
  return i;
}

/**
 * @param {string} original
 * @param {number} start
 * @param {number} limit
 */
function skipTemplateBlockComment(original, start, limit) {
  let i = start + 2;
  while (i < limit && !(original[i] === "*" && original[i + 1] === "/")) i += 1;
  if (i < limit) i += 2;
  return i;
}

/**
 * A template literal with constant string interpolations (#1193), e.g.
 * `` `sk${""}ip` `` / `` `on${"ly"}` ``. Interpolations are parsed as
 * constant string expressions; dynamic interpolations reject the key.
 * @param {string} original
 * @param {string} masked
 * @param {number} start
 * @param {number} limit
 * @param {number} depth
 * @returns {{content: string, end: number} | undefined}
 */
function parseConstantTemplateAt(original, masked, start, limit, depth) {
  if (depth > 16) return undefined;
  const maxEnd = Math.min(limit, start + MAX_BRACKET_STRING * 4 + 64);
  let i = start + 1;
  let segStart = i;
  let content = "";
  while (i < maxEnd) {
    const ch = original[i] ?? "";
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "`") {
      const closed = consumeTemplateBacktick(original, content, segStart, i);
      return closed === undefined ? undefined : { content: closed.content, end: closed.end };
    }
    if (ch === "$" && original[i + 1] === "{") {
      const interp = consumeTemplateInterpolation(original, masked, i, content, segStart, maxEnd, depth);
      if (interp === undefined) return undefined;
      content = interp.content;
      i = interp.nextI;
      segStart = i;
      continue;
    }
    i += 1;
  }
  return undefined;
}

/**
 * @param {string} content
 * @param {string} chunk
 * @returns {string | undefined}
 */
function appendTemplateChunk(content, chunk) {
  const next = content + chunk;
  return next.length > MAX_BRACKET_STRING ? undefined : next;
}

/**
 * @param {string} original
 * @param {string} content
 * @param {number} segStart
 * @param {number} i
 * @returns {{ content: string, end: number } | undefined}
 */
function consumeTemplateBacktick(original, content, segStart, i) {
  const next = appendTemplateChunk(content, decodeStringEscapes(original.slice(segStart, i)));
  if (next === undefined) return undefined;
  return { content: next, end: i + 1 };
}

/**
 * @param {string} original
 * @param {string} masked
 * @param {number} i
 * @param {string} content
 * @param {number} segStart
 * @param {number} maxEnd
 * @param {number} depth
 * @returns {{ content: string, nextI: number } | undefined}
 */
function consumeTemplateInterpolation(original, masked, i, content, segStart, maxEnd, depth) {
  const updated = appendTemplateChunk(content, decodeStringEscapes(original.slice(segStart, i)));
  if (updated === undefined) return undefined;
  const interp = parseTemplateInterpolationContent(original, masked, i + 2, maxEnd, depth);
  if (interp === undefined) return undefined;
  const combined = appendTemplateChunk(updated, interp.content);
  if (combined === undefined) return undefined;
  return { content: combined, nextI: interp.close + 1 };
}

/**
 * @param {string} original
 * @param {string} masked
 * @param {number} exprStart
 * @param {number} limit
 * @param {number} depth
 */
function parseTemplateInterpolationContent(original, masked, exprStart, limit, depth) {
  const close = findTemplateInterpolationClose(original, exprStart, limit, depth + 1);
  if (close === -1) return undefined;
  const expr = parseConstantStringExpression(original, masked, exprStart, close, depth + 1);
  if (expr === undefined || expr.end > close) return undefined;
  // The interpolation-closing `}` is blanked in masked alongside the
  // following template raw text, so verify only whitespace remains in
  // the explicit [end, close) range (comments are masked whitespace).
  for (let k = expr.end; k < close; k += 1) {
    if (!isWhitespace(masked[k])) return undefined;
  }
  return { content: expr.content, close };
}

/**
 * One constant-string atom: a quoted literal, a constant template literal
 * or a parenthesized constant string expression.
 * @param {string} original
 * @param {string} masked
 * @param {number} start
 * @param {number} limit
 * @param {number} depth
 * @returns {{content: string, end: number} | undefined}
 */
function parseConstantStringAtom(original, masked, start, limit, depth) {
  if (depth > 16) return undefined;
  let i = skipWhitespace(masked, start);
  if (i >= limit) return undefined;
  const ch = masked[i] ?? "";
  if (ch === "(") {
    const close = findMatching(masked, i, "(", ")");
    if (close === -1 || close >= limit) return undefined;
    const inner = parseConstantStringExpression(original, masked, i + 1, close, depth + 1);
    if (inner === undefined) return undefined;
    if (skipWhitespace(masked, inner.end) !== close) return undefined;
    return { content: inner.content, end: close + 1 };
  }
  if (ch === "'" || ch === '"') {
    const lit = parseSimpleStringAt(original, masked, i);
    if (lit === undefined || lit.end > limit || lit.content.length > MAX_BRACKET_STRING) {
      return undefined;
    }
    return { content: lit.content, end: lit.end };
  }
  if (ch === "`") {
    return parseConstantTemplateAt(original, masked, i, limit, depth + 1);
  }
  return undefined;
}

/**
 * Evaluate a constant string expression: atoms joined by `+` (parens
 * allowed), with optional TypeScript `as`/`satisfies` assertion suffixes.
 * @param {string} original
 * @param {string} masked
 * @param {number} start
 * @param {number} limit
 * @param {number} depth
 * @returns {{content: string, end: number} | undefined}
 */
function parseConstantStringExpression(original, masked, start, limit, depth) {
  if (depth > 16) return undefined;
  const first = parseConstantStringAtom(original, masked, start, limit, depth);
  if (first === undefined) return undefined;
  let content = first.content;
  if (content.length > MAX_BRACKET_STRING) return undefined;
  let end = first.end;
  for (let guard = 0; guard < 32; guard += 1) {
    const plusAt = skipWhitespace(masked, end);
    if (plusAt >= limit || masked[plusAt] !== "+") break;
    const next = masked[plusAt + 1] ?? "";
    if (next === "+" || next === "=") return undefined;
    const rhs = parseConstantStringAtom(original, masked, plusAt + 1, limit, depth);
    if (rhs === undefined) return undefined;
    content += rhs.content;
    if (content.length > MAX_BRACKET_STRING) return undefined;
    end = rhs.end;
  }
  const assertionsEnd = skipConstantStringAssertions(masked, end, limit);
  if (assertionsEnd === -1) return undefined;
  return { content, end: assertionsEnd };
}

/**
 * @param {string} masked
 * @param {number} at
 * @returns {number}
 */
function typeAssertionKeywordLength(masked, at) {
  if (startsWithWord(masked, at, "as")) return 2;
  if (startsWithWord(masked, at, "satisfies")) return 9;
  return 0;
}

/**
 * @param {string} masked
 * @param {number} start
 * @param {number} limit
 */
function skipConstantStringAssertions(masked, start, limit) {
  let end = start;
  for (let guard = 0; guard < 8; guard += 1) {
    const kwAt = skipWhitespace(masked, end);
    if (kwAt >= limit) return end;
    const kwLength = typeAssertionKeywordLength(masked, kwAt);
    if (kwLength === 0) return end;
    if (kwAt + kwLength > limit) return -1;
    const typeStart = skipWhitespace(masked, kwAt + kwLength);
    if (kwLength === 2 && startsWithWord(masked, typeStart, "const")) {
      end = typeStart + "const".length;
      if (end > limit) return -1;
      continue;
    }
    const typeEnd = skipTypeAt(masked, typeStart);
    if (typeEnd === -1 || typeEnd > limit) return -1;
    end = typeEnd;
  }
  return end;
}

/**
 * Bracket key built from constant string expressions: concatenation
 * (`["sk" + "ip"]`, `[('on' + 'ly')]`), constant template interpolations
 * (`[`sk${""}ip`]`) and TypeScript assertions (`["only" as const]`)
 * (#666/#1193). Kept as a named fallback over `bracketString`.
 * @param {string} original
 * @param {string} masked
 * @param {number} at index of `[`
 * @returns {{content: string, end: number} | undefined}
 */
function bracketComputedString(original, masked, at) {
  return bracketString(original, masked, at);
}

/**
 * Index just past a member chain (`.ident`/`?.ident`/`[key]` segments)
 * starting the search at `pos`; stops at the first other token (`(`,
 * `;`, operators, ...). Bounded like the other chain walks.
 * @param {string} original
 * @param {string} masked
 * @param {number} pos
 * @returns {number}
 */
function modifierChainEnd(original, masked, pos) {
  let i = pos;
  for (let guard = 0; guard < 32; guard += 1) {
    const j = skipWhitespace(masked, i);
    const next = modifierChainStep(original, masked, j);
    if (next === undefined) return j;
    i = next;
  }
  return skipWhitespace(masked, i);
}

/**
 * @param {string} original
 * @param {string} masked
 * @param {number} j
 */
function modifierChainStep(original, masked, j) {
  const ch = masked[j];
  if (ch === "?" && masked[j + 1] === ".") {
    const ident = readIdentifierAt(masked, skipWhitespace(masked, j + 2));
    return ident === undefined ? undefined : ident.end;
  }
  if (ch === ".") {
    const ident = readIdentifierAt(masked, skipWhitespace(masked, j + 1));
    return ident === undefined ? undefined : ident.end;
  }
  if (ch === "[") {
    const br = bracketString(original, masked, j) ?? bracketComputedString(original, masked, j);
    return br === undefined ? undefined : br.end;
  }
  return undefined;
}

/**
 * @param {string} specifier
 * @returns {boolean}
 */
function isTestModuleSpecifier(specifier) {
  return (
    specifier.includes("bun:test") ||
    specifier.includes("node:test") ||
    specifier.includes("vitest") ||
    specifier.includes("@jest/globals") ||
    specifier === "jest"
  );
}

/**
 * End index (exclusive) of an assignment RHS starting at `start`: stops at
 * a top-level `;`/`,`/unmatched closer or a newline once no ternary remains
 * open. Bounded so every scan stays linear (#774).
 * @param {string} masked
 * @param {number} start
 * @returns {number}
 */
function findRhsExprEnd(masked, start) {
  const limit = Math.min(masked.length, start + 4096);
  const depth = { paren: 0, bracket: 0, brace: 0, ternary: 0 };
  for (let i = start; i < limit; i += 1) {
    const stop = rhsCharStep(masked, i, depth, limit);
    if (stop !== -1) return stop;
  }
  return limit;
}

/**
 * @param {string} ch
 * @param {{paren: number, bracket: number, brace: number, ternary: number}} depth
 * @returns {boolean}
 */
function rhsNewlineEndsExpression(ch, depth) {
  if (ch !== "\n" && ch !== "\r") return false;
  return isTopLevelDepth(depth) && depth.ternary === 0;
}

/**
 * @param {string} masked
 * @param {number} next
 * @param {number} limit
 */
function rhsShortCircuitContinuation(masked, next, limit) {
  if (next >= limit) return false;
  const nextCh = masked[next] ?? "";
  const isLogical =
    (nextCh === "|" && masked[next + 1] === "|") ||
    (nextCh === "&" && masked[next + 1] === "&") ||
    (nextCh === "?" && masked[next + 1] === "?");
  return isLogical && masked[next + 2] !== "=";
}

/**
 * @param {string} masked
 * @param {number} next
 * @param {number} limit
 */
function rhsConditionalContinuation(masked, next, limit) {
  if (next >= limit) return false;
  const nextCh = masked[next] ?? "";
  const ternaryContinuation =
    nextCh === "?" &&
    masked[next + 1] !== "." &&
    masked[next + 1] !== "?" &&
    masked[next - 1] !== "?";
  if (ternaryContinuation || nextCh === ":") return true;
  return rhsShortCircuitContinuation(masked, next, limit);
}

/**
 * @param {string} masked
 * @param {number} i
 * @param {number} limit
 */
function doesRhsContinueAfterNewline(masked, i, limit) {
  let next = i + 1;
  while (next < limit && isWhitespace(masked[next])) next += 1;
  return rhsConditionalContinuation(masked, next, limit);
}

/**
 * @param {RhsDepth} depth
 * @param {string} key
 * @param {number} i
 */
function closeRhsBracket(depth, key, i) {
  if (isTopLevelDepth(depth)) return i;
  if (key === "paren") depth.paren = Math.max(0, depth.paren - 1);
  else if (key === "bracket") depth.bracket = Math.max(0, depth.bracket - 1);
  else if (key === "brace") depth.brace = Math.max(0, depth.brace - 1);
  return -1;
}

/**
 * @param {string} masked
 * @param {number} i
 * @param {string} ch
 */
function isRhsTernaryQuestionAt(masked, i, ch) {
  return ch === "?" && masked[i + 1] !== "." && masked[i + 1] !== "?" && masked[i - 1] !== "?";
}

/**
 * @param {string} masked
 * @param {number} i
 * @param {string} ch
 * @param {RhsDepth} depth
 */
function rhsOperatorStep(masked, i, ch, depth) {
  if (!isTopLevelDepth(depth)) return -1;
  if (isRhsTernaryQuestionAt(masked, i, ch)) {
    depth.ternary += 1;
    return -1;
  }
  if (ch === ":" && depth.ternary > 0) {
    depth.ternary -= 1;
    return -1;
  }
  if (ch === ";" || ch === ",") return i;
  return -1;
}

/**
 * @param {string} masked
 * @param {number} i
 * @param {RhsDepth} depth
 * @param {number} limit
 */
function rhsCharStep(masked, i, depth, limit) {
  const ch = masked[i] ?? "";
  if (isWhitespace(ch)) {
    if (rhsNewlineEndsExpression(ch, depth) && !doesRhsContinueAfterNewline(masked, i, limit)) return i;
    return -1;
  }
  if (ch === "(") {
    depth.paren += 1;
    return -1;
  }
  if (ch === ")") return closeRhsBracket(depth, "paren", i);
  if (ch === "[") {
    depth.bracket += 1;
    return -1;
  }
  if (ch === "]") return closeRhsBracket(depth, "bracket", i);
  if (ch === "{") {
    depth.brace += 1;
    return -1;
  }
  if (ch === "}") return closeRhsBracket(depth, "brace", i);
  return rhsOperatorStep(masked, i, ch, depth);
}


const BRACKET_CHARS = new Set(["(", ")", "[", "]", "{", "}"]);

/**
 * @param {string} masked
 * @param {number} i
 * @param {string} ch
 */
function isAliasTernaryQuestionAt(masked, i, ch) {
  if (ch !== "?") return false;
  const next = masked[i + 1] ?? "";
  if (next === "." || next === "?") return false;
  return masked[i - 1] !== "?";
}

/**
 * Locate a top-level conditional `? ... :` inside [lo, hi), ignoring
 * optional chaining `?.` and nullish coalescing `??` (#774; `??` is
 * handled separately as a short-circuit alias in #801).
 * @param {string} masked
 * @param {number} lo
 * @param {number} hi
 * @returns {{ q: number, colon: number } | undefined}
 */
function findAliasTernary(masked, lo, hi) {
  const state = { depth: { paren: 0, bracket: 0, brace: 0 }, qAt: -1, ternary: 0 };
  for (let i = lo; i < hi; i += 1) {
    const result = stepAliasTernaryChar(masked, i, state);
    if (result !== undefined) return result;
  }
  return undefined;
}

/**
 * @param {string} masked
 * @param {number} i
 * @param {{ depth: BracketDepth, qAt: number, ternary: number }} state
 */
function stepAliasTernaryChar(masked, i, state) {
  const ch = masked[i] ?? "";
  if (BRACKET_CHARS.has(ch)) {
    updateBracketDepth(state.depth, ch);
    return undefined;
  }
  if (!isTopLevelDepth(state.depth)) return undefined;
  if (isAliasTernaryQuestionAt(masked, i, ch)) {
    if (state.qAt === -1) state.qAt = i;
    state.ternary += 1;
    return undefined;
  }
  if (ch !== ":" || state.ternary <= 0) return undefined;
  state.ternary -= 1;
  if (state.ternary === 0) return { q: state.qAt, colon: i };
  return undefined;
}

/**
 * Locate the first top-level short-circuit operator (`||`, `&&`, `??`)
 * inside [lo, hi), ignoring grouping and assignment forms (`||=`, `&&=`,
 * `??=`) and optional chaining (`?.`). #801 review: aliases such as
 * `const t = test || test` must keep the test root.
 * @param {string} masked
 * @param {number} lo
 * @param {number} hi
 * @returns {{ opStart: number, opEnd: number } | undefined}
 */
function findAliasLogical(masked, lo, hi) {
  const depth = { paren: 0, bracket: 0, brace: 0 };
  for (let i = lo; i < hi; i += 1) {
    const ch = masked[i] ?? "";
    if (BRACKET_CHARS.has(ch)) {
      updateBracketDepth(depth, ch);
      continue;
    }
    if (!isTopLevelDepth(depth)) continue;
    const opEnd = aliasLogicalOperatorEndAt(masked, i, ch);
    if (opEnd !== -1) return { opStart: i, opEnd };
  }
  return undefined;
}

/**
 * @param {string} masked
 * @param {number} i
 * @param {string} ch
 */
function aliasLogicalOperatorEndAt(masked, i, ch) {
  const next = masked[i + 1] ?? "";
  const isLogical =
    (ch === "|" && next === "|") ||
    (ch === "&" && next === "&") ||
    (ch === "?" && next === "?");
  if (!isLogical) return -1;
  if (masked[i + 2] === "=") return -1;
  if (ch === "?" && masked[i - 1] === "?") return -1;
  return i + 2;
}

/**
 * Parse an identifier root plus `.member` / `?.member` / static `[key]`
 * chain, peeling balanced grouping parentheses around the receiver and
 * rejecting call results and dynamic keys (#774/#764).
 * @param {string} original
 * @param {string} masked
 * @param {number} start
 * @param {number} depth
 * @returns {{ root: string, firstSeg: string | undefined, end: number } | undefined}
 */
function parseReferenceChain(original, masked, start, depth) {
  if (depth > 16) return undefined;
  const atom = parseReferenceChainAtom(original, masked, start, depth);
  if (atom === undefined) return undefined;
  let firstSeg = atom.firstSeg;
  let i = atom.i;
  for (let guard = 0; guard < 32; guard += 1) {
    const j = skipWhitespace(masked, i);
    if (!isReferenceMemberStart(masked, j)) break;
    const member = parseReferenceChainMember(original, masked, j);
    if (member === undefined) return undefined;
    if (firstSeg === undefined) firstSeg = member.segment;
    i = member.end;
  }
  i = skipReferenceAssertions(masked, i);
  if (i === -1) return undefined;
  const next = skipWhitespace(masked, i);
  if (masked[next] === "(") return undefined;
  return { root: atom.root, firstSeg, end: i };
}

/**
 * @param {string} original
 * @param {string} masked
 * @param {number} start
 * @param {number} depth
 */
function parseReferenceChainAtom(original, masked, start, depth) {
  const i = skipWhitespace(masked, start);
  if (masked[i] === "(") {
    const close = findMatching(masked, i, "(", ")");
    if (close === -1) return undefined;
    const inner = parseReferenceChain(original, masked, i + 1, depth + 1);
    if (inner === undefined) return undefined;
    if (skipWhitespace(masked, inner.end) !== close) return undefined;
    return { root: inner.root, firstSeg: inner.firstSeg, i: close + 1 };
  }
  const id = readIdentifierAt(masked, i);
  if (id === undefined) return undefined;
  return { root: id.value, firstSeg: undefined, i: id.end };
}

/**
 * @param {string} masked
 * @param {number} at
 */
function isReferenceMemberStart(masked, at) {
  const ch = masked[at] ?? "";
  return (ch === "?" && masked[at + 1] === ".") || ch === "." || ch === "[";
}

/**
 * @param {string} original
 * @param {string} masked
 * @param {number} at
 */
function parseReferenceChainMember(original, masked, at) {
  const ch = masked[at] ?? "";
  if (ch === "?") return parseReferenceChainOptionalMember(original, masked, at + 2);
  if (ch === ".") return parseReferenceIdentifierMember(masked, skipWhitespace(masked, at + 1));
  return parseReferenceBracketMember(original, masked, at);
}

/**
 * @param {string} original
 * @param {string} masked
 * @param {number} afterQuestionDot
 */
function parseReferenceChainOptionalMember(original, masked, afterQuestionDot) {
  const k = skipWhitespace(masked, afterQuestionDot);
  if (masked[k] === "[") return parseReferenceBracketMember(original, masked, k);
  return parseReferenceIdentifierMember(masked, k);
}

/**
 * @param {string} masked
 * @param {number} at
 */
function parseReferenceIdentifierMember(masked, at) {
  const id = readIdentifierAt(masked, at);
  if (id === undefined) return undefined;
  return { segment: id.value, end: id.end };
}

/**
 * @param {string} original
 * @param {string} masked
 * @param {number} at
 */
function parseReferenceBracketMember(original, masked, at) {
  const br = bracketString(original, masked, at) ?? bracketComputedString(original, masked, at);
  if (br === undefined) return undefined;
  return { segment: br.content, end: br.end };
}

/**
 * @param {string} masked
 * @param {number} start
 */
function skipReferenceAssertions(masked, start) {
  let i = start;
  for (let guard = 0; guard < 8; guard += 1) {
    const kwAt = skipWhitespace(masked, i);
    const kwLength = typeAssertionKeywordLength(masked, kwAt);
    if (kwLength === 0) return i;
    const typeStart = skipWhitespace(masked, kwAt + kwLength);
    if (kwLength === 2 && startsWithWord(masked, typeStart, "const")) {
      i = typeStart + "const".length;
      continue;
    }
    const typeEnd = skipTypeAt(masked, typeStart);
    if (typeEnd === -1) return -1;
    i = typeEnd;
  }
  return i;
}

/**
 * End (exclusive) of the body following a parameter list closing at
 * `closeParen`: past the matching `}` of a following `{` body (after an
 * optional `: return-type`), or just past the closing paren for body-less
 * signatures (overloads/abstract members).
 * @param {string} masked
 * @param {number} closeParen
 * @returns {number}
 */
function bodyEndAfterParamList(masked, closeParen) {
  let after = skipWhitespace(masked, closeParen + 1);
  if (masked[after] === ":") {
    const typeEnd = skipTypeAt(masked, after + 1);
    if (typeEnd === -1) return closeParen + 1;
    after = skipWhitespace(masked, typeEnd);
  }
  if (masked[after] === "{") {
    const close = findMatching(masked, after, "{", "}");
    return close === -1 ? masked.length : close + 1;
  }
  return closeParen + 1;
}

/**
 * True when the newline at `newlineAt` ends an arrow expression body via
 * automatic semicolon insertion: the previous significant token can end
 * an expression and the next token cannot continue it (call/member/index
 * chains, binary operators and tagged templates do continue across lines).
 * @param {string} masked
 * @param {number} newlineAt
 * @param {string} prevCh
 * @returns {boolean}
 */
function isArrowBodyAsiBoundary(masked, newlineAt, prevCh) {
  const canEndExpression =
    isIdChar(prevCh) || prevCh === ")" || prevCh === "]" || prevCh === "}" ||
    prevCh === "'" || prevCh === '"' || prevCh === "`";
  if (!canEndExpression) return false;
  const next = skipWhitespace(masked, newlineAt + 1);
  if (next >= masked.length) return true;
  // Postfix ++/-- cannot cross a newline (restricted production).
  if (masked.startsWith("++", next) || masked.startsWith("--", next)) return true;
  const nextCh = masked[next] ?? "";
  if (".,:+-*/%&|^<>=!?([`".includes(nextCh)) return false;
  return !startsWithWord(masked, next, "instanceof") && !startsWithWord(masked, next, "in");
}

/**
 * End (exclusive) of an arrow expression body starting at `start`: stops
 * before a top-level `,`/`;`, an ASI newline, or a delimiter closing an
 * outer group.
 * @param {string} masked
 * @param {number} start
 * @returns {number}
 */
function arrowExpressionBodyEnd(masked, start) {
  const depth = { paren: 0, bracket: 0, brace: 0 };
  let lastSig = "";
  let i = start;
  while (i < masked.length) {
    const ch = masked[i] ?? "";
    if (arrowBodyStep(masked, i, ch, depth, lastSig)) break;
    if (!isWhitespace(ch)) lastSig = ch;
    i += 1;
  }
  return i;
}

/**
 * @param {BracketDepth} depth
 * @param {string} ch
 */
function updateArrowBodyDepth(depth, ch) {
  if (ch === "(") depth.paren += 1;
  else if (ch === ")") {
    if (depth.paren === 0) return true;
    depth.paren -= 1;
  } else if (ch === "[") depth.bracket += 1;
  else if (ch === "]") {
    if (depth.bracket === 0) return true;
    depth.bracket -= 1;
  } else if (ch === "{") depth.brace += 1;
  else if (ch === "}") {
    if (depth.brace === 0) return true;
    depth.brace -= 1;
  }
  return false;
}

/**
 * @param {string} masked
 * @param {number} i
 * @param {string} ch
 * @param {BracketDepth} depth
 * @param {string} lastSig
 */
function arrowBodyStep(masked, i, ch, depth, lastSig) {
  if (BRACKET_CHARS.has(ch)) return updateArrowBodyDepth(depth, ch);
  if (!isTopLevelDepth(depth)) return false;
  if (ch === "," || ch === ";") return true;
  if (ch !== "\n" && ch !== "\r") return false;
  return isArrowBodyAsiBoundary(masked, i, lastSig);
}

/**
 * True when the parameter list `(open, close]` binds `require` (plain,
 * rest or destructured parameter).
 * @param {string} masked
 * @param {number} open
 * @param {number} close
 * @returns {boolean}
 */
function paramListBindsRequire(masked, open, close) {
  let found = false;
  collectParamBindings(masked, open + 1, close, (name) => {
    if (name === "require") found = true;
  });
  return found;
}

/**
 * Range `[start, end)` of the innermost `{...}` enclosing `at`, or the
 * whole file when there is none (top-level scope).
 * @param {string} masked
 * @param {number} at
 * @returns {[number, number]}
 */
function innermostEnclosingBraceRange(masked, at) {
  let i = at - 1;
  while (i >= 0) {
    const ch = masked[i] ?? "";
    if (ch === ")" || ch === "]" || ch === "}") {
      const openChar = matchingOpenChar(ch);
      const closeChar = ch;
      const open = findMatchingBackward(masked, i, openChar, closeChar);
      if (open < 0) break;
      i = open - 1;
      continue;
    }
    if (ch === "{") {
      const close = findMatching(masked, i, "{", "}");
      return [i, close === -1 ? masked.length : close + 1];
    }
    i -= 1;
  }
  return [0, masked.length];
}

/**
 * Scope range `[start, end)` for a `let`/`const` declaration at `at` when
 * it sits in a `for` header: the header parens plus the loop body (block
 * or single statement). Returns null outside a for header, so callers fall
 * back to the enclosing-block scope. `var` never uses this (it hoists).
 * @param {string} masked
 * @param {number} at
 * @returns {[number, number] | null}
 */
function forHeaderScopeRange(masked, at) {
  const opener = findEnclosingOpenerBackward(masked, at - 1);
  if (opener?.ch !== "(") return null;
  const beforeParen = prevSignificantIndex(masked, opener.index - 1);
  if (beforeParen < 0 || !isIdChar(masked[beforeParen])) return null;
  let wordStart = beforeParen;
  while (wordStart > 0 && isIdChar(masked[wordStart - 1])) wordStart -= 1;
  let word = masked.slice(wordStart, beforeParen + 1);
  if (word === "await") {
    const beforeAwait = prevSignificantIndex(masked, wordStart - 1);
    if (beforeAwait < 0 || !isIdChar(masked[beforeAwait])) return null;
    let awaitWordStart = beforeAwait;
    while (awaitWordStart > 0 && isIdChar(masked[awaitWordStart - 1])) awaitWordStart -= 1;
    word = masked.slice(awaitWordStart, beforeAwait + 1);
  }
  if (word !== "for") return null;
  const close = findMatching(masked, opener.index, "(", ")");
  if (close === -1) return null;
  const bodyStart = skipWhitespace(masked, close + 1);
  if (masked[bodyStart] === "{") {
    const bodyClose = findMatching(masked, bodyStart, "{", "}");
    return [opener.index, bodyClose === -1 ? masked.length : bodyClose + 1];
  }
  return [opener.index, arrowExpressionBodyEnd(masked, bodyStart)];
}

/**
 * Scope range for a named `function`/`class` declaration or expression
 * whose keyword is at `kwAt`. Expression names bind only inside the
 * expression (function body / class body); declarations bind their
 * enclosing block, as innermostEnclosingBraceRange computes.
 * @param {string} masked
 * @param {number} kwAt
 * @param {string} kw
 * @returns {[number, number]}
 */
function namedDeclarationScopeRange(masked, kwAt, kw) {
  if (!isNamedDeclarationExpression(masked, kwAt)) return innermostEnclosingBraceRange(masked, kwAt);
  if (kw === "function") return functionExpressionScopeRange(masked, kwAt);
  if (kw === "class") return classExpressionScopeRange(masked, kwAt);
  return innermostEnclosingBraceRange(masked, kwAt);
}

const EXPRESSION_PREFIX_CHARS = new Set("=(:,[!&|?+-*/%<>");
const EXPRESSION_WORD_PREFIXES = new Set([
  "return", "typeof", "await", "yield", "case", "in", "of", "instanceof",
]);

/**
 * @param {string} masked
 * @param {number} kwAt
 */
function isNamedDeclarationExpression(masked, kwAt) {
  const before = prevSignificantIndex(masked, kwAt - 1);
  if (before < 0) return false;
  const beforeCh = masked[before] ?? "";
  if (EXPRESSION_PREFIX_CHARS.has(beforeCh)) return true;
  if (!isIdChar(beforeCh)) return false;
  const wordStart = wordStartBackward(masked, before + 1);
  const word = masked.slice(wordStart, before + 1);
  if (word === "async") {
    const beforeAsync = prevSignificantIndex(masked, wordStart - 1);
    return beforeAsync >= 0 && EXPRESSION_PREFIX_CHARS.has(masked[beforeAsync] ?? "");
  }
  return EXPRESSION_WORD_PREFIXES.has(word);
}

/**
 * @param {string} masked
 * @param {number} kwAt
 * @returns {[number, number]}
 */
function functionExpressionScopeRange(masked, kwAt) {
  let i = skipWhitespace(masked, kwAt + "function".length);
  if (masked[i] === "*") i = skipWhitespace(masked, i + 1);
  if (isIdStart(masked[i])) {
    let j = i + 1;
    while (isIdChar(masked[j])) j += 1;
    i = skipWhitespace(masked, j);
  }
  if (masked[i] !== "(") return innermostEnclosingBraceRange(masked, kwAt);
  const close = findMatching(masked, i, "(", ")");
  if (close === -1) return innermostEnclosingBraceRange(masked, kwAt);
  return [kwAt, bodyEndAfterParamList(masked, close)];
}

/**
 * @param {string} masked
 * @param {number} start
 */
function classScopeBodyBrace(masked, start) {
  let paren = 0;
  let bracket = 0;
  for (let i = start; i < masked.length; i += 1) {
    const ch = masked[i] ?? "";
    if (ch === "(") paren += 1;
    else if (ch === ")") paren -= 1;
    else if (ch === "[") bracket += 1;
    else if (ch === "]") bracket -= 1;
    else if (ch === "{" && paren === 0 && bracket === 0) return i;
    else if (ch === ";" && paren === 0 && bracket === 0) return -1;
  }
  return -1;
}

/**
 * @param {string} masked
 * @param {number} kwAt
 * @returns {[number, number]}
 */
function classExpressionScopeRange(masked, kwAt) {
  const braceAt = classScopeBodyBrace(masked, kwAt + "class".length);
  if (braceAt === -1) return innermostEnclosingBraceRange(masked, kwAt);
  const close = findMatching(masked, braceAt, "{", "}");
  return [kwAt, close === -1 ? masked.length : close + 1];
}

/** @type {string | null} */
let requireBindingScopesMasked = null;
/** @type {Array<[number, number]>} */
let requireBindingScopesCache = [];

/**
 * Scopes in `masked` where `require` is a locally bound name (function,
 * arrow, method or catch parameter, or a variable/function/class
 * declaration), as `[start, end)` ranges. Parameter scopes span their
 * body; declaration scopes span their enclosing block (whole file at top
 * level). Computed once per masked text and cached for reuse.
 * @param {string} masked
 * @returns {Array<[number, number]>}
 */
function collectRequireBindingScopes(masked) {
  /** @type {Array<[number, number]>} */
  const scopes = [];
  collectFunctionRequireScopes(masked, scopes);
  collectArrowRequireScopes(masked, scopes);
  collectMethodRequireScopes(masked, scopes);
  collectCatchRequireScopes(masked, scopes);
  collectVariableRequireScopes(masked, scopes);
  collectNamedRequireDeclarationScopes(masked, scopes);
  return scopes;
}

/**
 * @param {string} masked
 * @param {Array<[number, number]>} scopes
 */
function collectFunctionRequireScopes(masked, scopes) {
  forEachKeywordOccurrence(masked, "function", false, (at) => {
    const scope = functionRequireScopeAt(masked, at);
    if (scope !== null) scopes.push(scope);
  });
}

/**
 * @param {string} masked
 * @param {number} at
 * @returns {[number, number] | null}
 */
function functionRequireScopeAt(masked, at) {
  let i = skipWhitespace(masked, at + "function".length);
  if (masked[i] === "*") i = skipWhitespace(masked, i + 1);
  if (isIdStart(masked[i])) {
    let j = i + 1;
    while (isIdChar(masked[j])) j += 1;
    i = skipWhitespace(masked, j);
  }
  if (masked[i] !== "(") return null;
  const close = findMatching(masked, i, "(", ")");
  if (close === -1) return null;
  if (!paramListBindsRequire(masked, i, close)) return null;
  return [i, bodyEndAfterParamList(masked, close)];
}

/**
 * @param {string} masked
 * @param {Array<[number, number]>} scopes
 */
function collectArrowRequireScopes(masked, scopes) {
  let from = 0;
  for (;;) {
    const at = masked.indexOf("=>", from);
    if (at === -1) return;
    from = at + 2;
    const scope = arrowRequireScopeAt(masked, at);
    if (scope !== null) scopes.push(scope);
  }
}

/**
 * @param {string} masked
 * @param {number} at
 * @returns {[number, number] | null}
 */
function arrowRequireScopeAt(masked, at) {
  const params = locateArrowParams(masked, at);
  if (params === null) return null;
  if (params.kind === "paren") {
    if (!paramListBindsRequire(masked, params.open, params.close)) return null;
    return [params.open, arrowRequireBodyEnd(masked, at)];
  }
  if (params.name !== "require") return null;
  return [params.start, arrowRequireBodyEnd(masked, at)];
}

/**
 * @param {string} masked
 * @param {number} arrowAt
 */
function arrowRequireBodyEnd(masked, arrowAt) {
  const bodyStart = skipWhitespace(masked, arrowAt + 2);
  if (masked[bodyStart] !== "{") return arrowExpressionBodyEnd(masked, bodyStart);
  const close = findMatching(masked, bodyStart, "{", "}");
  return close === -1 ? masked.length : close + 1;
}

/**
 * @param {string} masked
 * @param {Array<[number, number]>} scopes
 */
function collectMethodRequireScopes(masked, scopes) {
  let from = 0;
  for (;;) {
    const at = masked.indexOf("(", from);
    if (at === -1) return;
    from = at + 1;
    const scope = methodRequireScopeAt(masked, at);
    if (scope !== null) scopes.push(scope);
  }
}

/**
 * @param {string} masked
 * @param {number} at
 * @returns {[number, number] | null}
 */
function methodRequireScopeAt(masked, at) {
  const before = prevSignificantIndex(masked, at - 1);
  if (before < 0 || !isIdChar(masked[before])) return null;
  const wordStart = wordStartBackward(masked, before + 1);
  const word = masked.slice(wordStart, before + 1);
  if (NON_METHOD_PAREN_WORDS.has(word)) return null;
  const close = findMatching(masked, at, "(", ")");
  if (close === -1) return null;
  if (!paramListBindsRequire(masked, at, close)) return null;
  return [at, bodyEndAfterParamList(masked, close)];
}

/**
 * @param {string} masked
 * @param {Array<[number, number]>} scopes
 */
function collectCatchRequireScopes(masked, scopes) {
  forEachKeywordOccurrence(masked, "catch", true, (at) => {
    const scope = catchRequireScopeAt(masked, at);
    if (scope !== null) scopes.push(scope);
  });
}

/**
 * @param {string} masked
 * @param {number} at
 * @returns {[number, number] | null}
 */
function catchRequireScopeAt(masked, at) {
  const i = skipWhitespace(masked, at + "catch".length);
  if (masked[i] !== "(") return null;
  const close = findMatching(masked, i, "(", ")");
  if (close === -1) return null;
  if (!paramListBindsRequire(masked, i, close)) return null;
  return [i, bodyEndAfterParamList(masked, close)];
}

/**
 * @param {string} masked
 * @param {Array<[number, number]>} scopes
 */
function collectVariableRequireScopes(masked, scopes) {
  for (const kw of ["const", "let", "var"]) {
    forEachKeywordOccurrence(masked, kw, true, (at) => {
      collectDeclaratorsRequireScopesAt(masked, at, kw, scopes);
    });
  }
}

/**
 * @param {string} masked
 * @param {number} at
 * @param {string} kw
 * @param {Array<[number, number]>} scopes
 */
function collectDeclaratorsRequireScopesAt(masked, at, kw, scopes) {
  let cursor = skipWhitespace(masked, at + kw.length);
  for (let declarator = 0; declarator < 128; declarator += 1) {
    if (!isDeclaratorPatternStart(masked, cursor)) return;
    let binds = false;
    const afterPattern = parseBindingPattern(masked, cursor, (name) => {
      if (name === "require") binds = true;
    }, 0);
    if (binds) scopes.push(requireDeclarationScopeRange(masked, at, kw));
    if (afterPattern <= cursor) return;
    const nextCursor = declaratorContinuationAfterPattern(masked, afterPattern);
    if (nextCursor === null) return;
    cursor = nextCursor;
  }
}

/**
 * @param {string} masked
 * @param {number} at
 * @param {string} kw
 * @returns {[number, number]}
 */
function requireDeclarationScopeRange(masked, at, kw) {
  if (kw !== "var") {
    const forRange = forHeaderScopeRange(masked, at);
    if (forRange !== null) return forRange;
  }
  return innermostEnclosingBraceRange(masked, at);
}

/**
 * @param {string} masked
 * @param {Array<[number, number]>} scopes
 */
function collectNamedRequireDeclarationScopes(masked, scopes) {
  for (const kw of ["function", "class", "enum", "namespace", "module"]) {
    forEachKeywordOccurrence(masked, kw, true, (at) => {
      recordNamedRequireScope(masked, at, kw, scopes);
    });
  }
}

/**
 * @param {string} masked
 * @param {number} at
 * @param {string} kw
 * @param {Array<[number, number]>} scopes
 */
function recordNamedRequireScope(masked, at, kw, scopes) {
  let i = skipWhitespace(masked, at + kw.length);
  if (kw === "function" && masked[i] === "*") i = skipWhitespace(masked, i + 1);
  if (!isIdStart(masked[i])) return;
  let j = i + 1;
  while (isIdChar(masked[j])) j += 1;
  if (masked.slice(i, j) === "require") scopes.push(namedDeclarationScopeRange(masked, at, kw));
}

/**
 * True when the `require` at `at` is locally bound (a parameter or
 * declaration in scope there) rather than the CommonJS loader.
 * @param {string} masked
 * @param {number} at
 * @returns {boolean}
 */
function isLocallyBoundRequire(masked, at) {
  if (requireBindingScopesMasked !== masked) {
    requireBindingScopesCache = collectRequireBindingScopes(masked);
    requireBindingScopesMasked = masked;
  }
  return requireBindingScopesCache.some(([start, end]) => at >= start && at < end);
}

/**
 * Parse a module namespace call at [start, limit): optional `await`, then
 * dynamic `import("spec")` or CommonJS `require("spec")`. Returns the
 * decoded specifier and the index just past the call's closing paren.
 * @param {string} original
 * @param {string} masked
 * @param {number} start
 * @param {number} limit
 * @returns {{ specifier: string, end: number } | undefined}
 */
function parseModuleCallAt(original, masked, start, limit, depth = 0) {
  if (depth > 32) return undefined;
  let i = skipWhitespace(masked, start);
  if (i >= limit) return undefined;
  i = skipModuleAwaitKeyword(masked, i, limit);
  if (i === -1) return undefined;
  if (masked[i] === "(") return parseGroupedModuleCallAt(original, masked, i, limit, depth);
  return parseNamedModuleCallAt(original, masked, i, limit);
}

/**
 * @param {string} masked
 * @param {number} start
 * @param {number} limit
 */
function skipModuleAwaitKeyword(masked, start, limit) {
  if (!startsWithWord(masked, start, "await")) return start;
  const next = skipWhitespace(masked, start + "await".length);
  return next >= limit ? -1 : next;
}

/**
 * @param {string} original
 * @param {string} masked
 * @param {number} i
 * @param {number} limit
 * @param {number} depth
 */
function parseGroupedModuleCallAt(original, masked, i, limit, depth) {
  const close = findMatching(masked, i, "(", ")");
  if (close === -1 || close >= limit) return undefined;
  const inner = parseModuleCallAt(original, masked, i + 1, close, depth + 1);
  if (inner?.end !== close) return undefined;
  return { specifier: inner.specifier, end: close + 1 };
}

/**
 * @param {string} masked
 * @param {number} i
 */
function moduleCallableNameLength(masked, i) {
  if (startsWithWord(masked, i, "import")) return "import".length;
  if (startsWithWord(masked, i, "require") && !isLocallyBoundRequire(masked, i)) return "require".length;
  return 0;
}

/**
 * @param {string} original
 * @param {string} masked
 * @param {number} openParen
 * @param {number} close
 */
function parseModuleCallArgument(original, masked, openParen, close) {
  const argStart = skipWhitespace(masked, openParen + 1);
  const lit = parseSimpleStringAt(original, masked, argStart);
  if (lit === undefined || lit.end > close) return undefined;
  const after = skipWhitespace(masked, lit.end);
  if (after === close) return lit;
  if (after >= close || masked[after] !== ",") return undefined;
  if (skipWhitespace(masked, after + 1) !== close) return undefined;
  return lit;
}

/**
 * @param {string} original
 * @param {string} masked
 * @param {number} i
 * @param {number} limit
 */
function parseNamedModuleCallAt(original, masked, i, limit) {
  const nameLength = moduleCallableNameLength(masked, i);
  if (nameLength === 0) return undefined;
  const open = skipWhitespace(masked, i + nameLength);
  if (open >= limit || masked[open] !== "(") return undefined;
  const close = findMatching(masked, open, "(", ")");
  if (close === -1 || close >= limit) return undefined;
  const arg = parseModuleCallArgument(original, masked, open, close);
  if (arg === undefined) return undefined;
  return { specifier: arg.content, end: close + 1 };
}

/**
 * Parse a module namespace atom, optionally wrapped in grouping parens
 * (`(await import("bun:test"))`, `(require("bun:test"))`).
 * @param {string} original
 * @param {string} masked
 * @param {number} start
 * @param {number} limit
 * @returns {{ specifier: string, end: number } | undefined}
 */
function parseModuleHeadAt(original, masked, start, limit) {
  const i = skipWhitespace(masked, start);
  if (i >= limit) return undefined;
  if (masked[i] === "(") {
    const close = findMatching(masked, i, "(", ")");
    if (close === -1 || close >= limit) return undefined;
    const inner = parseModuleCallAt(original, masked, i + 1, close);
    if (inner?.end === close) {
      return { specifier: inner.specifier, end: close + 1 };
    }
    const nested = parseModuleHeadAt(original, masked, i + 1, close);
    if (nested?.end === close) {
      return { specifier: nested.specifier, end: close + 1 };
    }
    return undefined;
  }
  return parseModuleCallAt(original, masked, i, limit);
}

/**
 * Parse a module namespace expression plus a static member chain covering
 * [start, limit): dynamic `import("spec")` / `require("spec")` (optionally
 * awaited/grouped) followed by `.member` / `?.member` / static `[key]`
 * segments and TypeScript assertions. Returns the module specifier and the
 * member segments after the namespace (#1194).
 * @param {string} original
 * @param {string} masked
 * @param {number} start
 * @param {number} limit
 * @param {number} depth
 * @returns {{ specifier: string, segments: string[] } | undefined}
 */
function parseModuleExpressionChain(original, masked, start, limit, depth) {
  if (depth > 16) return undefined;
  const range = trimMaskedRange(masked, start, limit);
  if (range === undefined) return undefined;
  const { lo, hi } = range;
  if (masked[lo] === "(" && findMatching(masked, lo, "(", ")") === hi - 1) {
    return parseModuleExpressionChain(original, masked, lo + 1, hi - 1, depth + 1);
  }
  const head = parseModuleHeadAt(original, masked, lo, hi);
  if (head === undefined) return undefined;
  const members = parseModuleMembers(original, masked, head.end, hi);
  if (members === undefined) return undefined;
  const end = skipModuleAssertions(masked, members.end, hi);
  if (end === -1) return undefined;
  if (skipWhitespace(masked, end) !== hi) return undefined;
  return { specifier: head.specifier, segments: members.segments };
}

/**
 * @param {string} masked
 * @param {number} start
 * @param {number} limit
 * @returns {{ lo: number, hi: number } | undefined}
 */
function trimMaskedRange(masked, start, limit) {
  let lo = skipWhitespace(masked, start);
  let hi = limit;
  while (hi > lo && isWhitespace(masked[hi - 1])) hi -= 1;
  if (lo >= hi) return undefined;
  return { lo, hi };
}

/**
 * @param {string} masked
 * @param {number} at
 */
function isModuleMemberStart(masked, at) {
  const ch = masked[at] ?? "";
  return (ch === "?" && masked[at + 1] === ".") || ch === "." || ch === "[";
}

/**
 * @param {string} original
 * @param {string} masked
 * @param {number} i
 * @param {number} hi
 */
function parseModuleMemberAt(original, masked, i, hi) {
  const ch = masked[i] ?? "";
  if (ch === "[") {
    const br = bracketString(original, masked, i);
    if (br === undefined || br.end > hi) return undefined;
    return { segment: br.content, end: br.end };
  }
  const afterDot = ch === "." ? i + 1 : i + 2;
  const id = readIdentifierAt(masked, skipWhitespace(masked, afterDot));
  if (id === undefined || id.end > hi) return undefined;
  return { segment: id.value, end: id.end };
}

/**
 * @param {string} original
 * @param {string} masked
 * @param {number} start
 * @param {number} hi
 */
function parseModuleMembers(original, masked, start, hi) {
  const segments = [];
  let i = start;
  for (let guard = 0; guard < 32; guard += 1) {
    i = skipWhitespace(masked, i);
    if (i >= hi) return { segments, end: i };
    if (!isModuleMemberStart(masked, i)) return { segments, end: i };
    const member = parseModuleMemberAt(original, masked, i, hi);
    if (member === undefined) return undefined;
    segments.push(member.segment);
    i = member.end;
  }
  return { segments, end: i };
}

/**
 * @param {string} masked
 * @param {number} start
 * @param {number} hi
 */
function skipModuleAssertions(masked, start, hi) {
  let i = start;
  for (let guard = 0; guard < 8; guard += 1) {
    i = skipWhitespace(masked, i);
    if (i >= hi) return i;
    const kwLength = typeAssertionKeywordLength(masked, i);
    if (kwLength === 0) return i;
    if (i + kwLength > hi) return -1;
    const typeStart = skipWhitespace(masked, i + kwLength);
    if (kwLength === 2 && startsWithWord(masked, typeStart, "const")) {
      i = typeStart + "const".length;
      if (i > hi) return -1;
      continue;
    }
    const typeEnd = skipTypeAt(masked, typeStart);
    if (typeEnd === -1 || typeEnd > hi) return -1;
    i = typeEnd;
  }
  return i;
}

/**
 * Parse one assignment RHS into candidate testish references, dynamic/
 * require module member chains (#1194), and whether it is a test-runner
 * namespace (#774/#764). Supports grouping parentheses, top-level
 * conditionals (both branch orders), dynamic imports and require calls;
 * rejects call results and dynamic keys.
 * @param {string} original
 * @param {string} masked
 * @param {number} start
 * @param {number} limit
 * @param {number} depth
 * @returns {{ refs: Array<{ root: string, firstSeg: string | undefined }>, moduleRefs: Array<{ specifier: string, segments: string[] }>, namespace: boolean } | undefined}
 */
function parseAliasValue(original, masked, start, limit, depth) {
  if (depth > 16) return undefined;
  const range = trimMaskedRange(masked, start, limit);
  if (range === undefined) return undefined;
  const { lo, hi } = range;
  if (masked[lo] === "(" && findMatching(masked, lo, "(", ")") === hi - 1) {
    return parseAliasValue(original, masked, lo + 1, hi - 1, depth + 1);
  }
  const ternary = findAliasTernary(masked, lo, hi);
  if (ternary !== undefined) return parseTernaryAliasValue(original, masked, hi, depth, ternary);
  const logical = findAliasLogical(masked, lo, hi);
  if (logical !== undefined) return parseLogicalAliasValue(original, masked, lo, hi, depth, logical);
  const moduleExpr = parseModuleExpressionChain(original, masked, lo, hi, depth);
  if (moduleExpr !== undefined) return moduleAliasValue(moduleExpr);
  const chain = parseReferenceChain(original, masked, lo, depth);
  if (chain === undefined) return undefined;
  return referenceAliasValue(chain, hi);
}

/**
 * @param {AliasValue | undefined} left
 * @param {AliasValue | undefined} right
 */
function mergeAliasValues(left, right) {
  if (left === undefined && right === undefined) return undefined;
  const refs = [];
  if (left !== undefined) refs.push(...left.refs);
  if (right !== undefined) refs.push(...right.refs);
  const moduleRefs = [];
  if (left !== undefined) moduleRefs.push(...left.moduleRefs);
  if (right !== undefined) moduleRefs.push(...right.moduleRefs);
  return {
    refs,
    moduleRefs,
    namespace: left?.namespace === true || right?.namespace === true,
  };
}

/**
 * @param {string} original
 * @param {string} masked
 * @param {number} hi
 * @param {number} depth
 * @param {TernarySplit} ternary
 */
function parseTernaryAliasValue(original, masked, hi, depth, ternary) {
  const left = parseAliasValue(original, masked, ternary.q + 1, ternary.colon, depth + 1);
  const right = parseAliasValue(original, masked, ternary.colon + 1, hi, depth + 1);
  return mergeAliasValues(left, right);
}

/**
 * @param {string} original
 * @param {string} masked
 * @param {number} lo
 * @param {number} hi
 * @param {number} depth
 * @param {LogicalSplit} logical
 */
function parseLogicalAliasValue(original, masked, lo, hi, depth, logical) {
  const left = parseAliasValue(original, masked, lo, logical.opStart, depth + 1);
  const right = parseAliasValue(original, masked, logical.opEnd, hi, depth + 1);
  return mergeAliasValues(left, right);
}

/**
 * @param {ModuleRef} moduleExpr
 */
function moduleAliasValue(moduleExpr) {
  if (moduleExpr.segments.length === 0) {
    return { refs: [], moduleRefs: [], namespace: isTestModuleSpecifier(moduleExpr.specifier) };
  }
  return {
    refs: [],
    moduleRefs: isTestModuleSpecifier(moduleExpr.specifier) ? [moduleExpr] : [],
    namespace: false,
  };
}

/**
 * @param {ReferenceChain} chain
 * @param {number} hi
 */
function referenceAliasValue(chain, hi) {
  if (chain.end !== hi) return undefined;
  return { refs: [{ root: chain.root, firstSeg: chain.firstSeg }], moduleRefs: [], namespace: false };
}

/**
 * Destructuring-pattern entries `{ key: local, key2 }` for one pattern.
 * Nested patterns/rest elements are skipped (no plain local binding).
 * @param {string} original
 * @param {string} masked
 * @param {number} open
 * @param {number} close
 * @returns {Array<{ key: string, local: string }>}
 */
function destructuredPatternBindings(original, masked, open, close) {
  /** @type {Array<{ key: string, local: string }>} */
  const entries = [];
  let i = open + 1;
  while (i < close) {
    i = skipWhitespace(masked, i);
    if (i >= close) break;
    const ch = masked[i] ?? "";
    if (ch === ",") {
      i += 1;
      continue;
    }
    if (ch === "." && masked[i + 1] === "." && masked[i + 2] === ".") {
      i = skipPatternEntry(masked, i + 3, close);
      continue;
    }
    const parsed = readDestructuredKeyAt(original, masked, i, close);
    if (parsed === undefined) {
      i = skipPatternEntry(masked, i, close);
      continue;
    }
    const entryEnd = skipPatternEntry(masked, parsed.end, close);
    const local = readDestructuredLocal(masked, parsed.end, parsed.key, close);
    if (local !== undefined) entries.push({ key: parsed.key, local });
    i = entryEnd;
  }
  return entries;
}

/**
 * @param {string} original
 * @param {string} masked
 * @param {number} i
 * @param {number} close
 */
function readDestructuredKeyAt(original, masked, i, close) {
  const ch = masked[i] ?? "";
  if (ch === "[") {
    const br = bracketString(original, masked, i);
    if (br === undefined) return undefined;
    return { key: br.content, end: br.end };
  }
  if (ch === "'" || ch === '"' || ch === "`") {
    const lit = parseConstantStringExpression(original, masked, i, close, 0);
    if (lit === undefined) return undefined;
    return { key: lit.content, end: lit.end };
  }
  const id = readIdentifierAt(masked, i);
  if (id === undefined) return undefined;
  return { key: id.value, end: id.end };
}

/**
 * @param {string} masked
 * @param {number} afterKey
 * @param {string} key
 * @param {number} close
 */
function readDestructuredLocal(masked, afterKey, key, close) {
  const colonAt = skipWhitespace(masked, afterKey);
  if (colonAt >= close || masked[colonAt] !== ":") return key;
  const target = readIdentifierAt(masked, skipWhitespace(masked, colonAt + 1));
  if (target === undefined) return undefined;
  return target.value;
}

/**
 * All `{...} = <alias expression>` destructuring assignments in the file
 * whose RHS parses as a reference/module/namespace expression.
 * @param {string} original
 * @param {string} masked
 * @returns {Array<{ open: number, close: number, parsed: { refs: Array<{ root: string, firstSeg: string | undefined }>, moduleRefs: Array<{ specifier: string, segments: string[] }>, namespace: boolean } }>}
 */
function collectDestructuredAssignments(original, masked) {
  /** @type {Array<{ open: number, close: number, parsed: { refs: Array<{ root: string, firstSeg: string | undefined }>, moduleRefs: Array<{ specifier: string, segments: string[] }>, namespace: boolean } }>} */
  const list = [];
  let from = 0;
  for (;;) {
    const open = masked.indexOf("{", from);
    if (open === -1) return list;
    from = open + 1;
    const close = findMatching(masked, open, "{", "}");
    if (close === -1) return list;
    const eqAt = destructuredAssignmentEqualsAt(masked, close);
    if (eqAt === -1) continue;
    if (masked[eqAt] !== "=" || masked[eqAt + 1] === "=" || masked[eqAt + 1] === ">") continue;
    const rhsStart = skipWhitespace(masked, eqAt + 1);
    const rhsEnd = findRhsExprEnd(masked, rhsStart);
    const parsed = parseAliasValue(original, masked, rhsStart, rhsEnd, 0);
    if (parsed === undefined) continue;
    if (parsed.refs.length === 0 && parsed.moduleRefs.length === 0 && !parsed.namespace) continue;
    list.push({ open, close, parsed });
  }
}

const TYPE_ANNOTATION_OPENERS = new Set(["{", "[", "(", "<"]);
const TYPE_ANNOTATION_CLOSERS = new Set(["}", "]", ")", ">"]);

/**
 * @param {string} masked
 * @param {number} close
 */
function destructuredAssignmentEqualsAt(masked, close) {
  const i = skipWhitespace(masked, close + 1);
  if (masked[i] !== ":") return i;
  const found = findTypeAnnotationEquals(masked, i, close);
  return found === -1 ? -1 : found;
}

/**
 * @param {string} masked
 * @param {number} colonAt
 * @param {number} close
 */
function findTypeAnnotationEquals(masked, colonAt, close) {
  let j = colonAt + 1;
  let depth = 0;
  while (j < masked.length && j - close < 4096) {
    const c = masked[j] ?? "";
    if (TYPE_ANNOTATION_OPENERS.has(c)) {
      depth += 1;
    } else if (TYPE_ANNOTATION_CLOSERS.has(c)) {
      if (depth === 0) return -1;
      depth -= 1;
    } else if (depth === 0 && c === "=") {
      return j;
    } else if (depth === 0 && (c === ";" || c === ",")) {
      return -1;
    }
    j += 1;
  }
  return -1;
}

/**
 * Names in this file that denote a test/describe/it function (#666):
 * the bare words, names imported (possibly renamed) from a test-runner
 * module, and simple assignment aliases of those (`const t = test`).
 * `skipped` tracks the bare skipped-test callables
 * (`xdescribe`/`xit`/`xtest`) plus renamed test-runner imports and
 * simple assignment aliases of those (#773).
 * Namespace imports (`import * as bt from "bun:test"`) are tracked
 * separately — `bt.test` is a test receiver, `bt.expect` is not.
 * @param {string} original
 * @param {string} masked
 * @returns {{names: Set<string>, namespaces: Set<string>, skipped: Set<string>}}
 */
function collectTestishNames(original, masked) {
  /** @type {Set<string>} */
  const names = new Set(TEST_RECEIVER_WORDS);
  /** @type {Set<string>} */
  const namespaces = new Set();
  /** @type {Set<string>} */
  const skipped = new Set(SKIPPED_CALLABLE_WORDS);
  const state = { names, namespaces, skipped };
  collectTestishImportBindings(original, masked, state);
  const bindings = collectTestishAliasBindings(original, masked);
  const destructured = collectTestishDestructured(original, masked);
  resolveTestishBindings(bindings, destructured, state);
  return { names: state.names, namespaces: state.namespaces, skipped: state.skipped };
}

/**
 * @param {string} original
 * @param {string} masked
 * @param {TestishState} state
 */
function collectTestishImportBindings(original, masked, state) {
  let from = 0;
  for (;;) {
    const at = masked.indexOf("import", from);
    if (at === -1) return;
    from = at + "import".length;
    if (isIdChar(masked[at - 1]) || isIdChar(masked[at + "import".length])) continue;
    const limit = Math.min(masked.length, at + 1024);
    const quoteAt = findImportQuoteAt(masked, at + "import".length, limit);
    if (quoteAt === -1) continue;
    recordImportBindingsAt(original, masked, at, quoteAt, state);
  }
}

/**
 * @param {string} masked
 * @param {number} start
 * @param {number} limit
 */
function findImportQuoteAt(masked, start, limit) {
  for (let j = start; j < limit; j += 1) {
    const c = masked[j];
    if (c === ";" || c === "(") return -1;
    if (c === "'" || c === '"') return j;
  }
  return -1;
}

/**
 * @param {string} original
 * @param {string} masked
 * @param {number} at
 * @param {number} quoteAt
 * @param {TestishState} state
 */
function recordImportBindingsAt(original, masked, at, quoteAt, state) {
  const lit = parseSimpleStringAt(original, masked, quoteAt);
  if (lit === undefined || !isTestModuleSpecifier(lit.content)) return;
  const seg = masked.slice(at + "import".length, quoteAt);
  const starAt = seg.indexOf("*");
  if (starAt >= 0) {
    const nsName = parseStarImportNamespace(seg);
    if (nsName !== undefined) state.namespaces.add(nsName);
  }
  const braceOpen = seg.indexOf("{");
  const braceClose = seg.lastIndexOf("}");
  if (braceOpen >= 0 && braceClose > braceOpen) {
    const body = seg.slice(braceOpen + 1, braceClose);
    for (const entry of body.split(",")) {
      recordImportEntryBindings(entry, state);
    }
  }
  const headEnd = importHeadEnd(seg, starAt, braceOpen);
  const headFirst = readIdentifierAt(seg, skipWhitespace(seg, 0));
  if (headFirst !== undefined && headFirst.value !== "type" && headFirst.end <= headEnd) {
    state.names.add(headFirst.value);
  }
}

/**
 * @param {string} seg
 * @param {number} starAt
 * @param {number} braceOpen
 */
function importHeadEnd(seg, starAt, braceOpen) {
  let headEnd = seg.length;
  if (starAt >= 0) headEnd = starAt;
  if (braceOpen >= 0) headEnd = braceOpen;
  return headEnd;
}

/**
 * @param {string} seg
 */
function parseStarImportNamespace(seg) {
  const starAt = seg.indexOf("*");
  if (starAt < 0) return undefined;
  const asWord = readIdentifierAt(seg, skipWhitespace(seg, starAt + 1));
  if (asWord?.value !== "as") return undefined;
  const ns = readIdentifierAt(seg, skipWhitespace(seg, asWord.end));
  return ns === undefined ? undefined : ns.value;
}

/**
 * @param {string} entry
 * @param {TestishState} state
 */
function recordImportEntryBindings(entry, state) {
  const words = extractImportEntryWords(entry);
  let orig = words[0];
  let local = words[0];
  const asIdx = words.indexOf("as");
  if (asIdx > 0) {
    orig = words[asIdx - 1];
    local = words[asIdx + 1];
  } else if (orig === "type") {
    orig = words[1];
    local = words[1];
  }
  if (orig === undefined || local === undefined) return;
  if (TEST_RECEIVER_WORDS.has(orig)) state.names.add(local);
  else if (SKIPPED_CALLABLE_WORDS.has(orig)) state.skipped.add(local);
}

/**
 * @param {string} entry
 */
function extractImportEntryWords(entry) {
  /** @type {string[]} */
  const words = [];
  let k = 0;
  while (k < entry.length) {
    if (isIdStart(entry[k])) {
      const id = readIdentifierAt(entry, k);
      if (id !== undefined) {
        words.push(id.value);
        k = id.end;
        continue;
      }
    }
    k += 1;
  }
  return words;
}

/**
 * @param {string} masked
 * @param {number} eq
 */
function isSimpleAssignmentAt(masked, eq) {
  if (masked[eq] !== "=" || masked[eq + 1] === "=" || masked[eq + 1] === ">") return false;
  return eq <= 0 || !"=<>!+-*/%&|^".includes(masked[eq - 1] ?? "");
}

/**
 * @param {string} original
 * @param {string} masked
 * @param {{ value: string, end: number }} word
 * @param {number} wordStart
 */
function parseAliasBindingAt(original, masked, word, wordStart) {
  const prevAt = prevNonWhitespaceIndex(masked, wordStart);
  if (prevAt >= 0 && masked[prevAt] === ".") return undefined;
  const eq = skipWhitespace(masked, word.end);
  if (!isSimpleAssignmentAt(masked, eq)) return undefined;
  const rhsStart = skipWhitespace(masked, eq + 1);
  const rhsEnd = findRhsExprEnd(masked, rhsStart);
  const parsed = parseAliasValue(original, masked, rhsStart, rhsEnd, 0);
  if (parsed === undefined) return undefined;
  if (parsed.refs.length === 0 && parsed.moduleRefs.length === 0 && !parsed.namespace) return undefined;
  return {
    lhs: word.value,
    refs: parsed.refs,
    moduleRefs: parsed.moduleRefs,
    namespace: parsed.namespace,
  };
}

/**
 * @param {string} original
 * @param {string} masked
 */
function collectTestishAliasBindings(original, masked) {
  const bindings = [];
  let i = 0;
  while (i < masked.length) {
    if (!isIdStart(masked[i])) {
      i += 1;
      continue;
    }
    const wordStart = i;
    const word = readIdentifierAt(masked, i);
    if (word === undefined) {
      i += 1;
      continue;
    }
    i = word.end;
    const binding = parseAliasBindingAt(original, masked, word, wordStart);
    if (binding !== undefined) bindings.push(binding);
  }
  return bindings;
}

/**
 * @param {string} original
 * @param {string} masked
 */
function collectTestishDestructured(original, masked) {
  return collectDestructuredAssignments(original, masked).map((item) => ({
    parsed: item.parsed,
    entries: destructuredPatternBindings(original, masked, item.open, item.close),
  }));
}

/**
 * @param {AliasRef} ref
 * @param {TestishState} state
 */
function refResolvesTestish(ref, state) {
  if (state.names.has(ref.root)) return true;
  if (!state.namespaces.has(ref.root)) return false;
  if (ref.firstSeg === undefined) return false;
  return TEST_RECEIVER_WORDS.has(ref.firstSeg);
}

/**
 * @param {AliasRef} ref
 * @param {TestishState} state
 */
function refResolvesSkipped(ref, state) {
  if (state.skipped.has(ref.root)) return true;
  if (!state.namespaces.has(ref.root)) return false;
  if (ref.firstSeg === undefined) return false;
  return SKIPPED_CALLABLE_WORDS.has(ref.firstSeg);
}

/**
 * @param {string} lhs
 * @param {ModuleRef} modRef
 * @param {TestishState} state
 */
function applyModuleRefAlias(lhs, modRef, state) {
  if (!isTestModuleSpecifier(modRef.specifier)) return false;
  const first = modRef.segments[0];
  if (modRef.segments.length !== 1 || first === undefined) return false;
  let changed = false;
  if (TEST_RECEIVER_WORDS.has(first) && !state.names.has(lhs)) {
    state.names.add(lhs);
    changed = true;
  }
  if (SKIPPED_CALLABLE_WORDS.has(first) && !state.skipped.has(lhs)) {
    state.skipped.add(lhs);
    changed = true;
  }
  return changed;
}

/**
 * @param {AliasBinding} binding
 * @param {TestishState} state
 */
function applyRefAliases(binding, state) {
  let changed = false;
  for (const ref of binding.refs) {
    if (!state.names.has(binding.lhs) && refResolvesTestish(ref, state)) {
      state.names.add(binding.lhs);
      changed = true;
    }
    if (!state.skipped.has(binding.lhs) && refResolvesSkipped(ref, state)) {
      state.skipped.add(binding.lhs);
      changed = true;
    }
  }
  return changed;
}

/**
 * @param {AliasBinding} binding
 * @param {TestishState} state
 */
function applyAliasBinding(binding, state) {
  let changed = false;
  if (binding.namespace && !state.namespaces.has(binding.lhs)) {
    state.namespaces.add(binding.lhs);
    changed = true;
  }
  if (applyRefAliases(binding, state)) changed = true;
  for (const modRef of binding.moduleRefs) {
    if (applyModuleRefAlias(binding.lhs, modRef, state)) changed = true;
  }
  return changed;
}

/**
 * @param {DestructuredBinding} item
 * @param {TestishState} state
 */
function applyDestructuredBinding(item, state) {
  if (item.entries.length === 0) return false;
  const wholeNamespace =
    item.parsed.namespace ||
    item.parsed.refs.some((ref) => ref.firstSeg === undefined && state.namespaces.has(ref.root));
  if (!wholeNamespace) return false;
  let changed = false;
  for (const entry of item.entries) {
    if (TEST_RECEIVER_WORDS.has(entry.key) && !state.names.has(entry.local)) {
      state.names.add(entry.local);
      changed = true;
    }
    if (SKIPPED_CALLABLE_WORDS.has(entry.key) && !state.skipped.has(entry.local)) {
      state.skipped.add(entry.local);
      changed = true;
    }
  }
  return changed;
}

/**
 * @param {AliasBinding[]} bindings
 * @param {DestructuredBinding[]} destructured
 * @param {TestishState} state
 */
function resolveTestishBindings(bindings, destructured, state) {
  for (let pass = 0; pass < 64; pass += 1) {
    let changed = false;
    for (const binding of bindings) {
      if (applyAliasBinding(binding, state)) changed = true;
    }
    for (const item of destructured) {
      if (applyDestructuredBinding(item, state)) changed = true;
    }
    if (!changed) return;
  }
}

/**
 * Non-callee keywords that may precede a grouped receiver expression
 * (`return (test).only`, `await (test).only`, `export default (test).only`).
 * Ordinary identifiers before `(` stay call-result receivers
 * (`wrap(test).only`) (#774).
 */
const NON_CALLEE_RECEIVER_KEYWORDS = new Set([
  "return", "await", "yield", "throw", "typeof", "void", "delete",
  "case", "default", "else", "do", "in", "of", "instanceof", "new",
  "as", "satisfies", "extends", "keyof", "readonly", "infer", "asserts",
  "is",
]);

/**
 * Walk backwards from a `.`/`[` access at `accessPos` over its receiver
 * chain; report the root start when the receiver is a test/describe/it
 * name (or `ns.test`-style namespace access). Call-result receivers
 * (`foo().only`) are unknown and never testish.
 * @param {string} original
 * @param {string} masked
 * @param {number} accessPos
 * @param {{names: Set<string>, namespaces: Set<string>}} testish
 * @returns {{start: number} | undefined}
 */
function testishReceiverAt(original, masked, accessPos, testish) {
  /** @type {Array<string | null>} */
  const segments = [];
  const state = { pos: accessPos, root: undefined, rootStart: -1 };
  for (let guard = 0; guard < 32; guard += 1) {
    const step = stepTestishReceiver(original, masked, state, segments);
    if (step.kind === "root") break;
    if (step.kind === "done") return step.value;
  }
  return classifyTestishRoot(testish, state.root, state.rootStart, segments);
}

/**
 * @param {string} original
 * @param {string} masked
 * @param {TestishReceiverState} state
 * @param {Array<string | null>} segments
 */
function stepTestishReceiver(original, masked, state, segments) {
  const at = prevNonWhitespaceIndex(masked, state.pos);
  if (at < 0) return { kind: "done", value: undefined };
  const ch = masked[at];
  if (ch === "." || ch === "?") {
    state.pos = at;
    return { kind: "continue" };
  }
  if (ch === "]") return stepTestishBracketReceiver(original, masked, at, state, segments);
  if (ch === ")") return closingParenReceiverStep(original, masked, at, state, segments);
  if (!isIdChar(ch) && ch !== "\\") return { kind: "done", value: undefined };
  return stepTestishWordReceiver(masked, at, state, segments);
}

/**
 * @param {string} original
 * @param {string} masked
 * @param {number} at
 * @param {TestishReceiverState} state
 * @param {Array<string | null>} segments
 */
function stepTestishBracketReceiver(original, masked, at, state, segments) {
  const member = bracketReceiverSegment(original, masked, at);
  if (member === undefined) return { kind: "done", value: undefined };
  segments.unshift(member.segment);
  state.pos = member.open;
  return { kind: "continue" };
}

/**
 * @param {string} masked
 * @param {number} at
 * @param {TestishReceiverState} state
 * @param {Array<string | null>} segments
 */
function stepTestishWordReceiver(masked, at, state, segments) {
  const word = wordEndingAt(masked, at + 1);
  if (word === undefined) return { kind: "done", value: undefined };
  const before = prevNonWhitespaceIndex(masked, word.start);
  if (before >= 0 && masked[before] === ".") {
    segments.unshift(word.value);
    const q = prevNonWhitespaceIndex(masked, before);
    state.pos = q >= 0 && masked[q] === "?" ? q : before;
    return { kind: "continue" };
  }
  state.root = word.value;
  state.rootStart = word.start;
  return { kind: "root" };
}

/**
 * @param {string} original
 * @param {string} masked
 * @param {number} at
 */
function bracketReceiverSegment(original, masked, at) {
  const open = findMatchingBackward(masked, at, "[", "]");
  if (open < 0) return undefined;
  const br = bracketString(original, masked, open) ?? bracketComputedString(original, masked, open);
  return { segment: br === undefined ? null : br.content, open };
}

const CALL_RESULT_CLOSER_CHARS = new Set([")", "]", "}", "'", '"', "`"]);

/**
 * @param {string} masked
 * @param {number} open
 */
function groupingParenIsCallResult(masked, open) {
  const beforeOpenAt = prevNonWhitespaceIndex(masked, open);
  if (beforeOpenAt < 0) return false;
  const beforeOpen = masked[beforeOpenAt] ?? "";
  if (isIdChar(beforeOpen) || beforeOpen === "\\") {
    const beforeWord = wordEndingAt(masked, beforeOpenAt + 1);
    if (beforeWord === undefined) return true;
    const wordPrefixAt = prevNonWhitespaceIndex(masked, beforeWord.start);
    if (wordPrefixAt >= 0 && masked[wordPrefixAt] === ".") return true;
    return !NON_CALLEE_RECEIVER_KEYWORDS.has(beforeWord.value);
  }
  return CALL_RESULT_CLOSER_CHARS.has(beforeOpen);
}

/**
 * @param {string} original
 * @param {string} masked
 * @param {number} at
 * @param {TestishReceiverState} state
 * @param {Array<string | null>} segments
 */
function closingParenReceiverStep(original, masked, at, state, segments) {
  const open = findMatchingBackward(masked, at, "(", ")");
  if (open < 0) return { kind: "done", value: undefined };
  if (groupingParenIsCallResult(masked, open)) return { kind: "done", value: undefined };
  const mod = parseModuleExpressionChain(original, masked, open, at + 1, 0);
  if (mod === undefined) {
    state.pos = at;
    return { kind: "continue" };
  }
  if (!isTestModuleSpecifier(mod.specifier)) return { kind: "done", value: undefined };
  const combined = [...mod.segments, ...segments];
  const first = combined[0];
  if (first !== undefined && first !== null && TEST_RECEIVER_WORDS.has(first)) {
    return { kind: "done", value: { start: open } };
  }
  return { kind: "done", value: undefined };
}

/**
 * @param {TestishNames} testish
 * @param {string | undefined} root
 * @param {number} rootStart
 * @param {Array<string | null>} segments
 * @returns {{ start: number } | undefined}
 */
function classifyTestishRoot(testish, root, rootStart, segments) {
  if (root === undefined) return undefined;
  if (testish.names.has(root)) return { start: rootStart };
  if (!testish.namespaces.has(root)) return undefined;
  const first = segments[0];
  if (first !== undefined && first !== null && TEST_RECEIVER_WORDS.has(first)) {
    return { start: rootStart };
  }
  return undefined;
}

/**
 * A modifier access on a test receiver used as a value (bound, stored,
 * passed, returned, called-via-chain — #666). `typeof` probes and
 * comparisons (`test.only === undefined`) do not obtain the callable.
 * @param {string} original
 * @param {string} masked
 * @param {number} accessPos index of the `.`/`[` opening the modifier
 * @param {number} modifierEnd index just past the modifier word/key
 * @param {{names: Set<string>, namespaces: Set<string>}} testish
 * @returns {boolean}
 */
function isTestishModifierValue(original, masked, accessPos, modifierEnd, testish) {
  const info = testishReceiverAt(original, masked, accessPos, testish);
  if (info === undefined) return false;
  let startAt = info.start;
  for (let guard = 0; guard < 32; guard += 1) {
    const before = wordEndingAt(masked, startAt);
    if (before !== undefined) {
      if (before.value === "typeof") return false;
      break;
    }
    const openAt = prevNonWhitespaceIndex(masked, startAt);
    if (openAt < 0 || masked[openAt] !== "(") break;
    startAt = openAt;
  }
  const end = modifierChainEnd(original, masked, modifierEnd);
  if (masked.startsWith("===", end) || masked.startsWith("!==", end)) return false;
  if (masked.startsWith("==", end) || masked.startsWith("!=", end)) return false;
  const next = readIdentifierAt(masked, end);
  if (next !== undefined && (next.value === "instanceof" || next.value === "in")) return false;
  return true;
}

/**
 * Skip one destructuring-pattern entry: from `i` to the top-level `,`
 * (or pattern close), tracking nested `{}`/`[]`/`()`.
 * @param {string} masked
 * @param {number} i
 * @param {number} close
 * @returns {number}
 */
function skipPatternEntry(masked, i, close) {
  let depth = 0;
  let j = i;
  while (j < close) {
    const c = masked[j];
    if (c === "{" || c === "[" || c === "(") depth += 1;
    else if (c === "}" || c === "]" || c === ")") {
      if (depth === 0) break;
      depth -= 1;
    } else if (c === "," && depth === 0) break;
    j += 1;
  }
  return j;
}

/**
 * Does a `{...}` pattern (between `open`/`close`) bind a modifier key
 * (`only`, `skip: s`, `"only": o`, `["on" + "ly"]: o`, defaults) (#666)?
 * @param {string} original
 * @param {string} masked
 * @param {number} open
 * @param {number} close
 * @returns {boolean}
 */
function destructuredPatternHasModifier(original, masked, open, close) {
  let i = open + 1;
  while (i < close) {
    i = skipWhitespace(masked, i);
    if (i >= close) break;
    const ch = masked[i];
    if (ch === ",") {
      i += 1;
      continue;
    }
    if (ch === "." && masked[i + 1] === "." && masked[i + 2] === ".") {
      i = skipPatternEntry(masked, i + 3, close);
      continue;
    }
    const parsed = parseModifierPatternKey(original, masked, i);
    if (parsed === undefined) {
      i = skipPatternEntry(masked, i, close);
      continue;
    }
    if (FOCUSED_OR_SKIPPED_WORDS.has(parsed.key)) return true;
    i = skipPatternEntry(masked, parsed.end, close);
  }
  return false;
}

/**
 * @param {string} original
 * @param {string} masked
 * @param {number} i
 */
function parseModifierPatternKey(original, masked, i) {
  const ch = masked[i];
  if (ch === "[") {
    const br = bracketComputedString(original, masked, i) ?? bracketString(original, masked, i);
    if (br === undefined) return undefined;
    return { key: br.content, end: br.end };
  }
  if (ch === "'" || ch === '"' || ch === "`") return parseModifierStringKey(original, masked, i);
  const id = readIdentifierAt(masked, i);
  if (id === undefined) return undefined;
  return { key: id.value, end: id.end };
}

/**
 * @param {string} original
 * @param {string} masked
 * @param {number} i
 */
function parseModifierStringKey(original, masked, i) {
  const lit = parseSimpleStringAt(original, masked, i);
  if (lit === undefined) return undefined;
  let key = lit.content;
  let end = lit.end;
  for (;;) {
    const j = skipWhitespace(masked, end);
    if (masked[j] !== "+") break;
    const part = parseSimpleStringAt(original, masked, skipWhitespace(masked, j + 1));
    if (part === undefined) break;
    key += part.content;
    end = part.end;
  }
  return { key, end };
}

/**
 * `const { only } = test` / `({ skip: s } = describe)` family (#666):
 * a `{...}` pattern whose source (after `=`, optional TS annotation)
 * is a test receiver with no intervening call, binding a modifier key.
 * @param {string} original
 * @param {string} masked
 * @param {{names: Set<string>, namespaces: Set<string>}} testish
 * @returns {boolean}
 */
function hasTestishDestructuredModifier(original, masked, testish) {
  for (const item of collectDestructuredAssignments(original, masked)) {
    const srcTestish =
      parsedRefsAreTestish(item.parsed, testish) || parsedModuleRefsAreTestish(item.parsed);
    if (!srcTestish) continue;
    if (destructuredPatternHasModifier(original, masked, item.open, item.close)) return true;
  }
  return false;
}

/**
 * @param {AliasValue} parsed
 * @param {TestishNames} testish
 */
function parsedRefsAreTestish(parsed, testish) {
  for (const ref of parsed.refs) {
    if (testish.names.has(ref.root)) return true;
    if (
      testish.namespaces.has(ref.root) &&
      ref.firstSeg !== undefined &&
      TEST_RECEIVER_WORDS.has(ref.firstSeg)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * @param {AliasValue} parsed
 */
function parsedModuleRefsAreTestish(parsed) {
  for (const modRef of parsed.moduleRefs) {
    if (
      isTestModuleSpecifier(modRef.specifier) &&
      modRef.segments.length >= 1 &&
      modRef.segments[0] !== undefined &&
      TEST_RECEIVER_WORDS.has(modRef.segments[0])
    ) {
      return true;
    }
  }
  return false;
}

/**
 * @param {string} original
 * @param {string} masked
 * @returns {boolean}
 */
function hasFocusedOrSkippedInMasked(original, masked) {
  const testish = collectTestishNames(original, masked);
  if (hasTestishDestructuredModifier(original, masked, testish)) return true;
  if (hasFocusedDottedModifier(original, masked, testish)) return true;
  if (hasFocusedBracketModifier(original, masked, testish)) return true;
  return hasBareSkippedCallable(masked, testish);
}

/**
 * @param {string} original
 * @param {string} masked
 * @param {TestishState} testish
 */
function hasFocusedDottedModifier(original, masked, testish) {
  let from = 0;
  for (;;) {
    const at = masked.indexOf(".", from);
    if (at === -1) return false;
    from = at + 1;
    const ident = readIdentifierAt(masked, skipWhitespace(masked, at + 1));
    if (ident === undefined) continue;
    if (!FOCUSED_OR_SKIPPED_WORDS.has(ident.value)) continue;
    if (isModifierCall(original, masked, ident.end)) return true;
    if (isTestishModifierValue(original, masked, at, ident.end, testish)) return true;
  }
}

/**
 * @param {string} original
 * @param {string} masked
 * @param {TestishState} testish
 */
function hasFocusedBracketModifier(original, masked, testish) {
  let from = 0;
  for (;;) {
    const at = masked.indexOf("[", from);
    if (at === -1) return false;
    from = at + 1;
    const br = bracketString(original, masked, at) ?? bracketComputedString(original, masked, at);
    if (br === undefined) continue;
    if (!FOCUSED_OR_SKIPPED_WORDS.has(br.content)) continue;
    if (isModifierCall(original, masked, br.end)) return true;
    if (isTestishModifierValue(original, masked, at, br.end, testish)) return true;
  }
}

/**
 * @param {string} masked
 * @param {TestishState} testish
 */
function hasBareSkippedCallable(masked, testish) {
  for (const word of testish.skipped) {
    if (hasBareSkippedWord(masked, word)) return true;
  }
  return false;
}

/**
 * @param {string} masked
 * @param {string} word
 */
function hasBareSkippedWord(masked, word) {
  let from = 0;
  for (;;) {
    const at = masked.indexOf(word, from);
    if (at === -1) return false;
    from = at + word.length;
    if (isIdChar(masked[at - 1])) continue;
    if (!startsWithWord(masked, at, word)) continue;
    if (isBareSkippedCallableAt(masked, at, word)) return true;
  }
}

/**
 * @param {string} masked
 * @param {number} at
 * @param {string} word
 */
function isBareSkippedCallableAt(masked, at, word) {
  const memberOwner = prevNonWhitespaceIndex(masked, at);
  if (memberOwner >= 0 && masked[memberOwner] === ".") return false;
  if (masked[skipWhitespace(masked, at + word.length)] === "(") return true;
  let prevAt = prevNonWhitespaceIndex(masked, at);
  for (let guard = 0; guard < 16 && prevAt >= 0 && masked[prevAt] === "("; guard += 1) {
    prevAt = prevNonWhitespaceIndex(masked, prevAt);
  }
  if (prevAt < 0 || masked[prevAt] !== "=") return false;
  if (masked[prevAt + 1] === "=" || masked[prevAt + 1] === ">") return false;
  return prevAt === 0 || !"=<>!".includes(masked[prevAt - 1] ?? "");
}

/**
 * True when `text` focuses/skips a test in any recognised spelling
 * (including `.skipIf`/`.if`, chained and escaped forms — #506, and
 * modifiers bound/destructured from a test receiver — #666).
 * @param {string} text
 * @returns {boolean}
 */
export function hasFocusedOrSkippedTest(text) {
  return hasFocusedOrSkippedInMasked(text, maskNonCode(text));
}

/** Keywords that introduce a type expression to their right. */
const TYPE_CONTEXT_WORDS = new Set([
  "as",
  "satisfies",
  "extends",
  "implements",
  "keyof",
  "typeof",
  "readonly",
  "infer",
  "is",
  "asserts",
  "new",
  "unique",
  "abstract",
]);

/** Statement/value keywords that end a type-context scan (not a type). */
const VALUE_BOUNDARY_WORDS = new Set([
  "const",
  "let",
  "var",
  "return",
  "throw",
  "if",
  "for",
  "while",
  "switch",
  "catch",
  "try",
  "else",
  "do",
  "break",
  "continue",
  "function",
  "class",
  "enum",
  "with",
  "yield",
  "await",
  "case",
  "default",
  "delete",
  "void",
]);

/**
 * True when the `=` at `eqAt` is the RHS introducer of a `type Name[<...>] =`
 * declaration in masked text.
 * @param {string} masked
 * @param {number} eqAt
 * @returns {boolean}
 */
function isTypeAliasEquals(masked, eqAt) {
  let p = prevSignificantIndex(masked, eqAt - 1);
  if (p < 0) return false;
  if (masked[p] === ">") {
    const open = findMatchingAngleBackward(masked, p);
    if (open < 0) return false;
    p = prevSignificantIndex(masked, open - 1);
  }
  if (p < 0 || !isIdChar(masked[p])) return false;
  let start = p;
  while (start > 0 && isIdChar(masked[start - 1])) start -= 1;
  if (start > 0 && masked[start - 1] === ".") return false;
  p = prevSignificantIndex(masked, start - 1);
  if (p < 0 || !isIdChar(masked[p])) return false;
  let wStart = p;
  while (wStart > 0 && isIdChar(masked[wStart - 1])) wStart -= 1;
  if (masked.slice(wStart, p + 1) !== "type") return false;
  const before = prevSignificantIndex(masked, wStart - 1);
  return before < 0 || masked[before] !== ".";
}

/**
 * Index of the enclosing unmatched `<` before `pos` (ignoring `=>`), or -1.
 * @param {string} masked
 * @param {number} pos
 * @returns {number}
 */
function findEnclosingAngleOpen(masked, pos) {
  let depth = 0;
  const limit = Math.max(0, pos - 4096);
  for (let i = pos - 1; i >= limit; i -= 1) {
    const ch = masked[i] ?? "";
    if (ch === ">" && !isShiftedIdentityComparisonGreater(masked, i)) {
      depth += 1;
      continue;
    }
    if (ch !== "<" || isLessOrEqualComparison(masked, i)) continue;
    if (depth === 0) return i;
    depth -= 1;
  }
  return -1;
}

/**
 * @param {string} word
 * @returns {boolean}
 */
function isTypeAngleLeadWord(word) {
  return (
    word === "new" ||
    word === "extends" ||
    word === "implements" ||
    word === "function" ||
    word === "class" ||
    word === "interface" ||
    word === "type" ||
    word === "enum" ||
    word === "namespace" ||
    word === "declare" ||
    word === "as" ||
    word === "satisfies" ||
    word === "keyof" ||
    word === "typeof" ||
    word === "readonly" ||
    word === "infer" ||
    word === "unique" ||
    word === "abstract"
  );
}

/**
 * True when the `<...>` starting at `ltAt` is a type argument/parameter
 * list (in a type annotation, `type`/`interface`/`class` header, `new`,
 * `extends`/`implements`, `as`/`satisfies`, or generic call/arrow `(...)`),
 * not an ordinary comparison in a value expression.
 * @param {string} masked
 * @param {number} ltAt
 * @param {number} depth
 * @returns {boolean}
 */
function isAngleTypeArgs(masked, ltAt, depth) {
  if (depth > 24) return false;
  const close = findMatchingAngleForward(masked, ltAt);
  if (close < 0) return false;
  const p = prevSignificantIndex(masked, ltAt - 1);
  if (p < 0) return false;
  if (isIdChar(masked[p])) return isAngleTypeArgsAfterId(masked, close, p, depth);
  if (masked[p] !== "=") return false;
  const after = skipWhitespace(masked, close + 1);
  return masked[after] === "(";
}

/**
 * @param {string} masked
 * @param {number} fromEnd
 */
function qualifiedTokenStart(masked, fromEnd) {
  let tokenStart = fromEnd;
  for (;;) {
    while (tokenStart > 0 && isIdChar(masked[tokenStart - 1])) tokenStart -= 1;
    const beforeDot = prevSignificantIndex(masked, tokenStart - 1);
    if (beforeDot < 0 || masked[beforeDot] !== ".") return tokenStart;
    const beforeName = prevSignificantIndex(masked, beforeDot - 1);
    if (beforeName < 0 || !isIdChar(masked[beforeName])) return tokenStart;
    tokenStart = beforeName;
  }
}

/**
 * @param {string} masked
 * @param {number} tokenStart
 */
function angleLeadWordKind(masked, tokenStart) {
  const beforeToken = prevSignificantIndex(masked, tokenStart - 1);
  if (beforeToken < 0 || !isIdChar(masked[beforeToken])) return "none";
  const wStart = wordStartBackward(masked, beforeToken + 1);
  const word = masked.slice(wStart, beforeToken + 1);
  if (isTypeAngleLeadWord(word)) return "type";
  if (word === "const" || word === "let" || word === "var" || word === "return") {
    return "value";
  }
  return "none";
}

/**
 * @param {string} masked
 * @param {number} close
 * @param {number} p
 * @param {number} depth
 */
function isAngleTypeArgsAfterId(masked, close, p, depth) {
  const tokenStart = qualifiedTokenStart(masked, p);
  const verdict = angleLeadWordKind(masked, tokenStart);
  if (verdict === "type") return true;
  if (verdict === "value") return false;
  const after = skipWhitespace(masked, close + 1);
  if (masked[after] === "(") return true;
  return isTypeContextAt(masked, tokenStart, depth + 1);
}

/**
 * Innermost enclosing `(`/`[`/`{` before `start`, or null. Skips complete
 * balanced groups while scanning backwards.
 * @param {string} masked
 * @param {number} start
 * @returns {{ ch: string, index: number } | null}
 */
function findEnclosingOpenerBackward(masked, start) {
  const limit = Math.max(0, start - 4096);
  let i = start;
  while (i >= limit) {
    const ch = masked[i] ?? "";
    if (ch === ")" || ch === "]" || ch === "}") {
      const openChar = matchingOpenChar(ch);
      const open = findMatchingBackward(masked, i, openChar, ch);
      if (open < 0) return null;
      i = open - 1;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") return { ch, index: i };
    i -= 1;
  }
  return null;
}


const BACKWARD_CLOSER_CHARS = new Set([")", "]", "}"]);

/**
 * @param {string} masked
 * @param {number} closeAt
 * @param {string} closeChar
 */
function findBalancedOpenBackward(masked, closeAt, closeChar) {
  return findMatchingBackward(masked, closeAt, matchingOpenChar(closeChar), closeChar);
}

/**
 * @param {string} masked
 * @param {number} i
 * @param {string} ch
 */
function skipBalancedGroupBackward(masked, i, ch) {
  const open = findBalancedOpenBackward(masked, i, ch);
  return open < 0 ? null : open - 1;
}

const TOP_LEVEL_QUESTION_TERMINATORS = new Set([";", "{", "}", ",", "(", "[", "="]);

/**
 * @param {string} masked
 * @param {number} i
 */
function isNonTernaryQuestionAt(masked, i) {
  const prev = i > 0 ? (masked[i - 1] ?? "") : "";
  const next = masked[i + 1] ?? "";
  return next === "?" || next === "." || next === ":" || prev === "?";
}

/**
 * @param {string} masked
 * @param {number} i
 * @param {string} ch
 */
function stepTopLevelQuestionBackward(masked, i, ch) {
  if (isWhitespace(ch)) return { next: i - 1 };
  if (BACKWARD_CLOSER_CHARS.has(ch)) {
    const next = skipBalancedGroupBackward(masked, i, ch);
    return next === null ? { result: false } : { next };
  }
  if (ch === "?") {
    if (isNonTernaryQuestionAt(masked, i)) return { next: i - 2 };
    return { result: true };
  }
  if (TOP_LEVEL_QUESTION_TERMINATORS.has(ch)) return { result: false };
  return { next: i - 1 };
}

/**
 * True when an enclosing ternary `?` precedes the colon at `colonAt`
 * (ignoring optional-`?` markers directly before the colon and nullish /
 * optional-chain `?` spellings).
 * @param {string} masked
 * @param {number} colonAt
 * @returns {boolean}
 */
function hasTopLevelQuestionBefore(masked, colonAt) {
  let start = colonAt - 1;
  const direct = prevSignificantIndex(masked, start);
  if (direct >= 0 && masked[direct] === "?") start = direct - 1;
  const limit = Math.max(0, colonAt - 2048);
  let i = start;
  for (let guard = 0; guard < 2048 && i >= limit; guard += 1) {
    const step = stepTopLevelQuestionBackward(masked, i, masked[i] ?? "");
    if (step.result !== undefined) return step.result;
    i = step.next;
  }
  return false;
}

/** Declaration/modifier keywords whose statement can carry a type annotation. */
const TYPE_DECL_WORDS = new Set(["let", "const", "var", "function", "class", "declare", "using"]);


const STATEMENT_STOP_WORDS = new Set(["case", "default", "return", "throw", "break", "continue"]);
const STATEMENT_KEYWORD_TERMINATORS = new Set([";", "{", "}", "(", "[", ",", "="]);

/**
 * @param {string} masked
 * @param {number} endInclusive
 * @param {number} minStart
 */
function wordStartBounded(masked, endInclusive, minStart) {
  let start = endInclusive;
  while (start > minStart && isIdChar(masked[start - 1])) start -= 1;
  return start;
}

/**
 * @param {string} masked
 * @param {number} i
 * @param {{ checkedLhs: boolean }} state
 * @param {number} boundary
 */
function stepStatementTypeIdentifier(masked, i, state, boundary) {
  const start = wordStartBounded(masked, i, boundary + 1);
  const word = masked.slice(start, i + 1);
  const before = prevSignificantIndex(masked, start - 1);
  if (before >= 0 && masked[before] === ".") return { next: before - 1 };
  if (!state.checkedLhs) {
    state.checkedLhs = true;
    return { next: start - 1 };
  }
  if (TYPE_DECL_WORDS.has(word)) return { result: true };
  if (STATEMENT_STOP_WORDS.has(word)) return { result: false };
  return { next: start - 1 };
}

/**
 * @param {string} masked
 * @param {number} i
 * @param {string} ch
 * @param {{ checkedLhs: boolean }} state
 * @param {number} limit
 * @param {number} boundary
 */
function stepStatementTypeKeyword(masked, i, ch, state, limit, boundary) {
  if (isWhitespace(ch)) return { next: i - 1 };
  if (BACKWARD_CLOSER_CHARS.has(ch)) {
    const open = findBalancedOpenBackward(masked, i, ch);
    if (open < limit) return { result: false };
    if (!state.checkedLhs) state.checkedLhs = true;
    return { next: open - 1 };
  }
  if (STATEMENT_KEYWORD_TERMINATORS.has(ch)) return { result: false };
  if (!isIdChar(ch)) return { next: i - 1 };
  return stepStatementTypeIdentifier(masked, i, state, boundary);
}

/**
 * True when the statement containing `colonAt` (back to `boundary`, an
 * enclosing `{` index or -1) is a declaration carrying a type annotation
 * such as `let x: T`. The annotated LHS token itself is skipped so an
 * object property literally named `const`/`let` is not mistaken for one.
 * @param {string} masked
 * @param {number} boundary
 * @param {number} colonAt
 * @returns {boolean}
 */
function statementHasTypeDeclarationKeyword(masked, boundary, colonAt) {
  const limit = Math.max(boundary + 1, colonAt - 2048);
  const state = { checkedLhs: false };
  let i = colonAt - 1;
  for (let guard = 0; guard < 2048 && i >= limit; guard += 1) {
    const step = stepStatementTypeKeyword(masked, i, masked[i] ?? "", state, limit, boundary);
    if (step.result !== undefined) return step.result;
    i = step.next;
  }
  return false;
}


const BRACE_TYPE_CONTEXT_OPERATORS = new Set(["|", "&", "(", ",", "<"]);

/**
 * @param {string} masked
 * @param {number} at
 * @param {number} depth
 * @returns {"type" | "other"}
 */
function typeContextVerdict(masked, at, depth) {
  return isTypeContextAt(masked, at, depth) ? "type" : "other";
}

/**
 * @param {string} masked
 * @param {number} before
 * @param {number} depth
 * @returns {"type" | "other"}
 */
function braceKindAfterEquals(masked, before, depth) {
  if (isTypeAliasEquals(masked, before)) return "type";
  const angleOpen = findEnclosingAngleOpen(masked, before);
  if (angleOpen >= 0 && isAngleTypeArgs(masked, angleOpen, depth)) return "type";
  return "other";
}

/**
 * @param {string} masked
 * @param {number} braceAt
 * @param {number} before
 * @param {number} depth
 * @returns {"type" | "class" | "other"}
 */
function braceKindAfterGreater(masked, braceAt, before, depth) {
  if (before > 0 && masked[before - 1] === "=") return typeContextVerdict(masked, braceAt, depth);
  const open = findMatchingAngleBackward(masked, before);
  if (open < 0) return "other";
  return classifyDeclarationHeaderBrace(masked, prevSignificantIndex(masked, open - 1), depth);
}

/**
 * Classify a `{` in masked text as a type literal/body ("type"), a class
 * body ("class"), or any other brace ("other").
 * @param {string} masked
 * @param {number} braceAt
 * @param {number} depth
 * @returns {"type" | "class" | "other"}
 */
function classifyBraceKind(masked, braceAt, depth) {
  if (depth > 24) return "other";
  const before = prevSignificantIndex(masked, braceAt - 1);
  if (before < 0) return "other";
  const ch = masked[before] ?? "";
  if (ch === ":") return isColonTypeAnnotation(masked, before, depth + 1) ? "type" : "other";
  if (ch === "=") return braceKindAfterEquals(masked, before, depth + 1);
  if (BRACE_TYPE_CONTEXT_OPERATORS.has(ch)) return typeContextVerdict(masked, braceAt, depth + 1);
  if (ch === ">") return braceKindAfterGreater(masked, braceAt, before, depth + 1);
  if (isIdChar(ch)) return classifyDeclarationHeaderBrace(masked, before, depth + 1);
  return "other";
}


const DECL_HEADER_OTHER_WORDS = new Set([
  "enum", "namespace", "module", "function", "if", "for", "while", "switch", "catch",
  "with", "else", "do", "try", "finally", "return", "const", "let", "var", "new",
  "typeof", "await", "yield", "throw",
]);
const DECL_HEADER_TERMINATORS = new Set(["{", "}", ";", "=", ",", ":", "?"]);
const DECL_HEADER_EXTRA_TERMINATORS = new Set(["(", "[", "<"]);

/**
 * @param {string} masked
 * @param {number} i
 * @returns {{ result?: "type" | "class" | "other", next?: number }}
 */
function stepHeaderIdentifier(masked, i) {
  const start = wordStartBackward(masked, i + 1);
  const word = masked.slice(start, i + 1);
  const before = prevSignificantIndex(masked, start - 1);
  if (before >= 0 && masked[before] === ".") return { next: before - 1 };
  if (word === "interface") return { result: "type" };
  if (word === "class") return { result: "class" };
  if (DECL_HEADER_OTHER_WORDS.has(word)) return { result: "other" };
  return { next: before };
}

/**
 * @param {string} masked
 * @param {number} i
 */
function headerAngleNext(masked, i) {
  if (i > 0 && masked[i - 1] === "=") return null;
  const open = findMatchingAngleBackward(masked, i);
  return open < 0 ? null : prevSignificantIndex(masked, open - 1);
}

/**
 * @param {string} masked
 * @param {number} i
 * @param {string} ch
 * @returns {{ result?: "type" | "class" | "other", next?: number }}
 */
function stepDeclarationHeaderChar(masked, i, ch) {
  if (isWhitespace(ch)) return { next: i - 1 };
  if (BACKWARD_CLOSER_CHARS.has(ch)) {
    const open = findBalancedOpenBackward(masked, i, ch);
    if (open < 0) return { result: "other" };
    return { next: prevSignificantIndex(masked, open - 1) };
  }
  if (ch === ">") {
    const next = headerAngleNext(masked, i);
    return next === null ? { result: "other" } : { next };
  }
  if (DECL_HEADER_TERMINATORS.has(ch)) return { result: "other" };
  if (isIdChar(ch)) return stepHeaderIdentifier(masked, i);
  if (DECL_HEADER_EXTRA_TERMINATORS.has(ch)) return { result: "other" };
  return { next: i - 1 };
}

/**
 * Scan a declaration header leftwards from `startIndex` for `interface`
 * ("type") or `class` ("class"); other constructs are "other".
 * @param {string} masked
 * @param {number} startIndex
 * @param {number} depth
 * @returns {"type" | "class" | "other"}
 */
function classifyDeclarationHeaderBrace(masked, startIndex, depth) {
  if (depth > 24) return "other";
  const limit = Math.max(0, startIndex - 1024);
  let i = prevSignificantIndex(masked, startIndex);
  for (let guard = 0; guard < 256 && i >= limit; guard += 1) {
    const step = stepDeclarationHeaderChar(masked, i, masked[i] ?? "");
    if (step.result !== undefined) return step.result;
    if (step.next === undefined) return "other";
    i = step.next;
  }
  return "other";
}

/**
 * True when the colon at `colonAt` is a TypeScript type annotation colon
 * (declaration, parameter, return type, type-literal/interface/class
 * member), not an object-literal value separator, ternary colon or label.
 * @param {string} masked
 * @param {number} colonAt
 * @param {number} depth
 * @returns {boolean}
 */
function isColonTypeAnnotation(masked, colonAt, depth) {
  if (depth > 24) return false;
  if (hasTopLevelQuestionBefore(masked, colonAt)) return false;
  const before = prevSignificantIndex(masked, colonAt - 1);
  if (before < 0) return false;
  if (masked[before] === ")") return true;
  const opener = findEnclosingOpenerBackward(masked, colonAt - 1);
  if (opener !== null) {
    if (opener.ch === "(") return true;
    if (opener.ch === "[") return isTypeContextAt(masked, opener.index, depth + 1);
    if (opener.ch === "{") {
      const kind = classifyBraceKind(masked, opener.index, depth + 1);
      if (kind === "type" || kind === "class") return true;
      return statementHasTypeDeclarationKeyword(masked, opener.index, colonAt);
    }
    return false;
  }
  return statementHasTypeDeclarationKeyword(masked, -1, colonAt);
}


const CONDITIONAL_TYPE_TERMINATORS = new Set([";", "{", "}", ",", "=", "(", "[", ":", "?"]);

/**
 * @param {string} masked
 * @param {number} i
 */
function stepConditionalExtendsWord(masked, i) {
  const start = wordStartBackward(masked, i + 1);
  const word = masked.slice(start, i + 1);
  const before = prevSignificantIndex(masked, start - 1);
  if (before >= 0 && masked[before] === ".") return { next: before - 1 };
  if (word === "extends") return { result: true };
  if (VALUE_BOUNDARY_WORDS.has(word)) return { result: false };
  return { next: start - 1 };
}

/**
 * @param {string} masked
 * @param {number} i
 * @param {string} ch
 */
function stepConditionalExtendsBackward(masked, i, ch) {
  if (isWhitespace(ch)) return { next: i - 1 };
  if (BACKWARD_CLOSER_CHARS.has(ch)) {
    const open = findBalancedOpenBackward(masked, i, ch);
    if (open < 0) return { result: false };
    return { next: open - 1 };
  }
  if (ch === ">") {
    if (i > 0 && masked[i - 1] === "=") return { next: i - 2 };
    const open = findMatchingAngleBackward(masked, i);
    if (open < 0) return { result: false };
    return { next: open - 1 };
  }
  if (CONDITIONAL_TYPE_TERMINATORS.has(ch)) return { result: false };
  if (isIdChar(ch)) return stepConditionalExtendsWord(masked, i);
  return { next: i - 1 };
}

/**
 * True when the conditional-type question mark at `qAt` starts
 * `T extends U ? X : Y` rather than a value ternary/optional marker:
 * an `extends` keyword precedes it at the same bracket nesting before any
 * statement/value boundary (#1064). Scans backwards with bounded lookback.
 * @param {string} masked
 * @param {number} qAt
 * @param {number} depth
 * @returns {boolean}
 */
function hasConditionalTypeExtendsBefore(masked, qAt, depth) {
  if (depth > 24) return false;
  const limit = Math.max(0, qAt - 4096);
  let i = qAt - 1;
  for (let guard = 0; guard < 2048 && i >= limit; guard += 1) {
    const step = stepConditionalExtendsBackward(masked, i, masked[i] ?? "");
    if (step.result !== undefined) return step.result;
    i = step.next;
  }
  return false;
}

/**
 * True when the `?` at `qAt` is a conditional-type question mark (#1064):
 * not `??`, `?.`, optional `?:`, or a ternary in value position.
 * @param {string} masked
 * @param {number} qAt
 * @param {number} depth
 * @returns {boolean}
 */
function isConditionalTypeQuestion(masked, qAt, depth) {
  if (depth > 24) return false;
  const prev = qAt > 0 ? (masked[qAt - 1] ?? "") : "";
  const next = masked[qAt + 1] ?? "";
  if (prev === "?" || next === "?" || next === "." || next === ":" || next === "," || next === ")" || next === "]" || next === "}") {
    return false;
  }
  return hasConditionalTypeExtendsBefore(masked, qAt, depth + 1);
}


const CONDITIONAL_COLON_TERMINATORS = new Set([";", "{", "}", ",", "=", "(", "["]);

/**
 * @param {string} masked
 * @param {number} i
 * @param {{ nestedConditionals: number }} state
 * @param {number} depth
 */
function stepConditionalColonQuestion(masked, i, state, depth) {
  const prev = i > 0 ? (masked[i - 1] ?? "") : "";
  const next = masked[i + 1] ?? "";
  if (next === ":") return { result: false };
  if (prev === "?" || next === "?" || next === ".") return { next: i - 1 };
  if (state.nestedConditionals > 0) {
    state.nestedConditionals -= 1;
    return { next: i - 1 };
  }
  return { result: isConditionalTypeQuestion(masked, i, depth + 1) };
}

/**
 * @param {string} masked
 * @param {number} i
 * @param {string} ch
 * @param {{ nestedConditionals: number }} state
 * @param {number} depth
 */
function stepConditionalColonBackward(masked, i, ch, state, depth) {
  if (isWhitespace(ch)) return { next: i - 1 };
  if (BACKWARD_CLOSER_CHARS.has(ch)) {
    const open = findBalancedOpenBackward(masked, i, ch);
    if (open < 0) return { result: false };
    return { next: open - 1 };
  }
  if (ch === ">") {
    if (i > 0 && masked[i - 1] === "=") return { next: i - 2 };
    const open = findMatchingAngleBackward(masked, i);
    if (open < 0) return { result: false };
    return { next: open - 1 };
  }
  if (ch === "?") return stepConditionalColonQuestion(masked, i, state, depth);
  if (ch === ":") {
    state.nestedConditionals += 1;
    return { next: i - 1 };
  }
  if (CONDITIONAL_COLON_TERMINATORS.has(ch)) return { result: false };
  return { next: i - 1 };
}

/**
 * True when the `:` at `colonAt` is the false branch of a conditional type
 * (`T extends U ? X : Y`), distinguishing it from a value ternary colon or
 * an optional-property annotation (#1064).
 * @param {string} masked
 * @param {number} colonAt
 * @param {number} depth
 * @returns {boolean}
 */
function isConditionalTypeColon(masked, colonAt, depth) {
  if (depth > 24) return false;
  const limit = Math.max(0, colonAt - 4096);
  const state = { nestedConditionals: 0 };
  let i = colonAt - 1;
  for (let guard = 0; guard < 2048 && i >= limit; guard += 1) {
    const step = stepConditionalColonBackward(masked, i, masked[i] ?? "", state, depth);
    if (step.result !== undefined) return step.result;
    i = step.next;
  }
  return false;
}

/**
 * True when `at` sits inside a template literal type interpolation
 * (``type T = `${any}` ``) rather than a value template expression (#1064).
 * Template contents are masked; backtick delimiters remain, and the
 * separating `${`/`}` are blanked to spaces, so an odd count of preceding
 * backticks puts `at` inside a template whose opening delimiter is the
 * nearest preceding backtick. That template is a type when it starts in a
 * type context.
 * @param {string} masked
 * @param {number} at
 * @returns {boolean}
 */
function isInsideTemplateLiteralType(masked, at) {
  let backtickCount = 0;
  let lastBacktick = -1;
  for (let i = 0; i < at; i += 1) {
    if (masked[i] === "`") {
      backtickCount += 1;
      lastBacktick = i;
    }
  }
  if (lastBacktick < 0 || backtickCount % 2 === 0) return false;
  return isTypeContextAt(masked, lastBacktick, 0);
}


const TYPE_CONTEXT_GROUP_CLOSERS = new Set([")", "]", "}", ">"]);
const TYPE_CONTEXT_SEPARATOR_CHARS = new Set([",", ".", "|", "&"]);
const TYPE_CONTEXT_VALUE_OPERATOR_CHARS = new Set(["!", "+", "-", "*", "/", "%", "^", "~"]);
const EQUALS_VALUE_PREFIX_CHARS = new Set(["=", "!", "+", "-", "*", "/", "%", "&", "|", "^"]);

/**
 * @param {string} masked
 * @param {number} i
 * @param {string} ch
 */
function typeContextCloserStep(masked, i, ch) {
  const open = findBalancedOpenBackward(masked, i, ch);
  return open < 0 ? null : prevSignificantIndex(masked, open - 1);
}

/**
 * @param {string} masked
 * @param {number} i
 */
function typeContextGreaterStep(masked, i) {
  if (i > 0 && masked[i - 1] === "=") {
    const before = skipArrowLeft(masked, i - 1);
    if (before < 0) return null;
    return prevSignificantIndex(masked, before);
  }
  const open = findMatchingAngleBackward(masked, i);
  if (open < 0) return null;
  return prevSignificantIndex(masked, open - 1);
}

/**
 * @param {string} masked
 * @param {number} i
 * @param {string} ch
 */
function typeContextGroupStep(masked, i, ch) {
  if (ch === ">") return typeContextGreaterStep(masked, i);
  return typeContextCloserStep(masked, i, ch);
}

/**
 * @param {string} masked
 * @param {number} i
 * @param {number} depth
 */
function typeContextEqualsStep(masked, i, depth) {
  if (i + 1 < masked.length && masked[i + 1] === ">") {
    const before = skipArrowLeft(masked, i);
    if (before < 0) return { result: false };
    return { next: prevSignificantIndex(masked, before) };
  }
  const prev = i > 0 ? (masked[i - 1] ?? "") : "";
  const next = masked[i + 1] ?? "";
  if (next === "=" || EQUALS_VALUE_PREFIX_CHARS.has(prev)) return { result: false };
  if (isTypeAliasEquals(masked, i)) return { result: true };
  const angleOpen = findEnclosingAngleOpen(masked, i);
  if (angleOpen >= 0 && isAngleTypeArgs(masked, angleOpen, depth + 1)) return { result: true };
  return { result: false };
}

/**
 * @param {string} masked
 * @param {number} i
 */
function typeContextIdentifierStep(masked, i) {
  const start = wordStartBackward(masked, i + 1);
  const word = masked.slice(start, i + 1);
  const before = prevSignificantIndex(masked, start - 1);
  if (before >= 0 && masked[before] === ".") return { next: before - 1 };
  if (TYPE_CONTEXT_WORDS.has(word)) return { result: true };
  if (VALUE_BOUNDARY_WORDS.has(word)) return { result: false };
  return { next: before };
}

/**
 * @param {string} masked
 * @param {number} i
 * @param {string} ch
 * @param {number} depth
 * @returns {boolean | undefined}
 */
function typeContextOpenOrColonVerdict(masked, i, ch, depth) {
  if (ch === "(" || ch === "[") return isTypeContextAt(masked, i, depth + 1);
  if (ch === "{") return classifyBraceKind(masked, i, depth + 1) !== "other";
  if (ch === "<") return isAngleTypeArgs(masked, i, depth + 1);
  if (ch === ":") {
    if (isColonTypeAnnotation(masked, i, depth + 1)) return true;
    return isConditionalTypeColon(masked, i, depth + 1);
  }
  if (ch === "?") return isConditionalTypeQuestion(masked, i, depth + 1);
  return undefined;
}

/**
 * @param {string} masked
 * @param {number} i
 * @param {string} ch
 * @param {number} depth
 * @returns {{ result?: boolean, next?: number }}
 */
function stepTypeContextBackward(masked, i, ch, depth) {
  if (isWhitespace(ch)) return { next: i - 1 };
  if (TYPE_CONTEXT_GROUP_CLOSERS.has(ch)) {
    const next = typeContextGroupStep(masked, i, ch);
    return next === null ? { result: false } : { next };
  }
  if (ch === "=") return typeContextEqualsStep(masked, i, depth);
  if (ch === ";") return { result: false };
  if (isIdChar(ch)) return typeContextIdentifierStep(masked, i);
  if (TYPE_CONTEXT_SEPARATOR_CHARS.has(ch)) return { next: i - 1 };
  if (TYPE_CONTEXT_VALUE_OPERATOR_CHARS.has(ch)) return { result: false };
  const verdict = typeContextOpenOrColonVerdict(masked, i, ch, depth);
  if (verdict !== undefined) return { result: verdict };
  return { next: i - 1 };
}

/**
 * True when the position at `at` sits in a TypeScript type position,
 * used to gate operators (`=`, `,`, `=>`) that appear in both type and
 * value syntax (#4). Scans backwards from `at` with bounded lookback.
 * @param {string} masked
 * @param {number} at
 * @param {number} depth
 * @returns {boolean}
 */
function isTypeContextAt(masked, at, depth) {
  if (depth > 24) return false;
  const limit = Math.max(0, at - 4096);
  let i = prevSignificantIndex(masked, at - 1);
  for (let guard = 0; guard < 2048 && i >= limit; guard += 1) {
    const step = stepTypeContextBackward(masked, i, masked[i] ?? "", depth);
    if (step.result !== undefined) return step.result;
    if (step.next === undefined) return false;
    i = step.next;
  }
  return false;
}

/**
 * True when `at` sits inside a computed class member name: walking the
 * enclosing openers outward from `at` reaches a class body `{` (through
 * grouping/call/array brackets) before any other brace. A mapped-type
 * constraint (`{ [K in any]: 1 }`) reaches its type-literal `{` first and
 * stays a type position; value expressions in computed names
 * (`class C { ["k" in any ? "a" : "b"]() {} }`) stay value identifiers.
 * @param {string} masked
 * @param {number} at
 * @returns {boolean}
 */
function isInsideComputedClassMemberName(masked, at) {
  let seenBracket = false;
  let opener = findEnclosingOpenerBackward(masked, at - 1);
  let guard = 0;
  while (opener !== null && guard < 64) {
    guard += 1;
    if (opener.ch === "[") {
      seenBracket = true;
    } else if (opener.ch === "{") {
      return seenBracket && classifyBraceKind(masked, opener.index, 0) === "class";
    }
    opener = findEnclosingOpenerBackward(masked, opener.index - 1);
  }
  return false;
}

/**
 * Explicit `any` in a type position in masked text (#281): a standalone
 * `any` word whose previous non-whitespace token is a type introducer
 * (`:`, `<`, `(`, `|`, `&`, `[`, `?`) or one of the keywords
 * `as`/`extends`/`satisfies`/`is`/`readonly`/`keyof` (#508), or an
 * operator that only introduces a type in a type context (`=`, `,`, and
 * arrow `=>` return position, #4). Member access (`x.any`), calls
 * (`any(...)`), declaration names (`const any`), property names
 * (`{ any: ... }`) and identifiers merely containing `any` are not
 * flagged. Comments/strings/regexes are already masked out, so prose
 * uses of the word "any" never match.
 * @param {string} masked
 * @returns {boolean}
 */
function hasExplicitAnyInMasked(masked) {
  let from = 0;
  for (;;) {
    const at = masked.indexOf("any", from);
    if (at === -1) return false;
    from = at + "any".length;
    if (isIdChar(masked[at - 1]) || isIdChar(masked[at + 3])) continue;
    if (isExplicitAnyTypeUseAt(masked, at)) return true;
  }
}

const ANY_TYPE_INTRODUCER_WORDS = new Set(["as", "extends", "satisfies", "is", "readonly", "keyof"]);
const ANY_TYPE_CONTEXT_PUNCTUATION = new Set([":", "|", "&", "[", "?"]);

/**
 * @param {string} masked
 * @param {number} at
 */
function previousSignificantTokenInfo(masked, at) {
  let p = at - 1;
  while (p >= 0 && isWhitespace(masked[p])) p -= 1;
  const prevCh = p >= 0 ? (masked[p] ?? "") : "";
  let wStart = p + 1;
  while (wStart > 0 && isIdChar(masked[wStart - 1])) wStart -= 1;
  const prevWord = masked.slice(wStart, p + 1);
  return { p, prevCh, prevWord };
}

/**
 * @param {string} masked
 * @param {number} at
 */
function isExplicitAnyTypeUseAt(masked, at) {
  const { p, prevCh, prevWord } = previousSignificantTokenInfo(masked, at);
  if (prevCh === "" || prevCh === ".") return false;
  if (isInsideTemplateLiteralType(masked, at)) return prevWord !== "typeof";
  if (isAnyParameterOrPropertyName(masked, at, prevCh)) return false;
  if (ANY_TYPE_INTRODUCER_WORDS.has(prevWord)) return true;
  if (prevWord === "in") {
    return !isInsideComputedClassMemberName(masked, at) && isTypeContextAt(masked, at, 0);
  }
  return isExplicitAnyPunctuationUse(masked, at, p, prevCh);
}

/**
 * @param {string} masked
 * @param {number} at
 * @param {string} prevCh
 */
function isAnyParameterOrPropertyName(masked, at, prevCh) {
  if (prevCh !== "," && prevCh !== "(" && prevCh !== "[") return false;
  const afterAny = skipWhitespace(masked, at + 3);
  const nextToken = masked[afterAny] ?? "";
  if (prevCh === ",") return isAnyNameAfterComma(masked, at, afterAny, nextToken);
  return isAnyNameAfterOpenBracket(masked, afterAny, nextToken, prevCh);
}

/**
 * @param {string} masked
 * @param {number} at
 * @param {number} afterAny
 * @param {string} nextToken
 */
function isAnyNameAfterComma(masked, at, afterAny, nextToken) {
  if (nextToken === ":" || nextToken === "!") return true;
  if (nextToken !== "?") return false;
  const afterQ = masked[skipWhitespace(masked, afterAny + 1)] ?? "";
  if (afterQ === ":" || afterQ === "!" || afterQ === "=") return true;
  return enclosingBracketKind(masked, at - 1) !== "bracket";
}

const ENCLOSING_DEPTH_KEY_FOR_CLOSER = new Map([[")", "paren"], ["]", "bracket"], ["}", "brace"]]);
/** @type {Map<string, "paren" | "bracket" | "brace">} */
const ENCLOSING_KIND_FOR_OPEN = new Map([["(", "paren"], ["[", "bracket"], ["{", "brace"]]);

/**
 * @param {string} masked
 * @param {number} start
 * @returns {"paren" | "bracket" | "brace" | "other"}
 */
function enclosingBracketKind(masked, start) {
  const depth = { paren: 0, bracket: 0, brace: 0 };
  for (let j = start; j >= 0; j -= 1) {
    const ch = masked[j] ?? "";
    const closeKey = ENCLOSING_DEPTH_KEY_FOR_CLOSER.get(ch);
    if (closeKey !== undefined) {
      addBracketDepth(depth, closeKey, 1);
      continue;
    }
    const kind = ENCLOSING_KIND_FOR_OPEN.get(ch);
    if (kind === undefined) continue;
    if (bracketDepthValue(depth, kind) === 0) return kind;
    addBracketDepth(depth, kind, -1);
  }
  return "other";
}

/**
 * @param {string} masked
 * @param {number} afterAny
 * @param {string} nextToken
 * @param {string} prevCh
 */
function isAnyNameAfterOpenBracket(masked, afterAny, nextToken, prevCh) {
  if (nextToken === ":" || nextToken === "!") return true;
  if (nextToken !== "?") return false;
  const afterQ = masked[skipWhitespace(masked, afterAny + 1)] ?? "";
  if (prevCh === "[") return afterQ === ":" || afterQ === "!" || afterQ === "=";
  return afterQ === ":" || afterQ === "!" || afterQ === "=" || afterQ === "," || afterQ === ")";
}

/**
 * @param {string} masked
 * @param {number} p
 */
function isExplicitAnyCallParen(masked, p) {
  let q = p - 1;
  while (q >= 0 && isWhitespace(masked[q])) q -= 1;
  const beforeParen = q >= 0 ? (masked[q] ?? "") : "";
  if (isIdChar(beforeParen) || beforeParen === ")" || beforeParen === "]" || beforeParen === ".") {
    return false;
  }
  return isTypeContextAt(masked, p, 0);
}

/**
 * @param {string} masked
 * @param {number} at
 * @param {number} p
 * @param {string} prevCh
 */
function isExplicitAnyPunctuationUse(masked, at, p, prevCh) {
  if (prevCh === "(") return isExplicitAnyCallParen(masked, p);
  if (ANY_TYPE_CONTEXT_PUNCTUATION.has(prevCh)) return isTypeContextAt(masked, at, 0);
  if (prevCh === "=" || prevCh === "," || (prevCh === ">" && p > 0 && masked[p - 1] === "=")) {
    return isTypeContextAt(masked, at, 0);
  }
  return prevCh === "<";
}


const TS_DIRECTIVE_NEEDLES = ["@ts-ignore", "@ts-nocheck", "@ts-expect-error"];

/**
 * `@ts-ignore`/`@ts-nocheck`/`@ts-expect-error` directive in comment
 * position (#281/#509): the occurrence must sit inside a real comment span
 * (not a string/template/regex that merely contains the spelling) and its
 * line prefix must end at a comment opener (`//`, `/*`, or a docblock `*`).
 * @param {string} original
 * @param {{ start: number, end: number, line: boolean }[]} comments
 * @returns {boolean}
 */
function hasTsIgnoreInComments(original, comments) {
  for (const needle of TS_DIRECTIVE_NEEDLES) {
    let from = 0;
    let commentIndex = 0;
    for (;;) {
      const at = original.indexOf(needle, from);
      if (at === -1) break;
      from = at + needle.length;
      commentIndex = advanceCommentIndex(comments, commentIndex, at);
      const comment = comments[commentIndex];
      if (comment === undefined || at < comment.start || at + needle.length > comment.end) continue;
      if (isDirectiveCommentPosition(original, at)) return true;
    }
  }
  return false;
}

/**
 * @param {ScanComment[]} comments
 * @param {number} index
 * @param {number} at
 */
function advanceCommentIndex(comments, index, at) {
  let next = index;
  while (next < comments.length && (comments[next]?.end ?? 0) <= at) next += 1;
  return next;
}

/**
 * @param {string} original
 * @param {number} at
 */
function isDirectiveCommentPosition(original, at) {
  const lineStart = original.lastIndexOf("\n", at - 1) + 1;
  const prefix = trimWhitespace(original.slice(lineStart, at));
  if (prefix === "") return true;
  return prefix.endsWith("//") || prefix.endsWith("/*") || prefix.endsWith("*");
}

/**
 * @param {string} original
 * @param {string} masked
 * @param {{ start: number, end: number, line: boolean }[]} comments
 * @returns {boolean}
 */
function hasExplicitAnyOrTsIgnoreInMasked(original, masked, comments) {
  return hasExplicitAnyInMasked(masked) || hasTsIgnoreInComments(original, comments);
}

/**
 * True when `text` uses an explicit `any` type or a
 * `@ts-ignore`/`@ts-nocheck`/`@ts-expect-error` directive (#281/#509;
 * gated in src/ only).
 * @param {string} text
 * @returns {boolean}
 */
export function hasExplicitAnyOrTsIgnore(text) {
  const { masked, comments } = scanNonCode(text);
  return hasExplicitAnyOrTsIgnoreInMasked(text, masked, comments);
}

/** @type {string[]} */
const violations = [];

/**
 * Normalize a root-relative path to POSIX separators before matching the
 * hard-coded `src/` gate prefixes (#1067): node:path's relative() returns
 * backslash-separated paths on Windows, which silently skipped the
 * src-only empty-catch and explicit-any/no-suppression gates.
 * @param {string} rel
 * @param {string} [separator]
 * @returns {string}
 */
export function normalizeRelativePath(rel, separator = sep) {
  if (separator === "" || separator === "/") return rel;
  return rel.split(separator).join("/");
}

/**
 * True when a root-relative path (platform separators allowed) is under
 * the gated `src/` tree.
 * @param {string} rel
 * @param {string} [separator]
 * @returns {boolean}
 */
export function isSrcRelativePath(rel, separator = sep) {
  return normalizeRelativePath(rel, separator).startsWith("src/");
}

/**
 * @param {string} path
 */
function check(path) {
  const rel = normalizeRelativePath(relative(ROOT, path));
  const text = readFileSync(path, "utf8");
  if (LEGACY_REF.test(text)) violations.push(`${rel}: references legacy_quarantine/ (forbidden in greenfield tree)`);
  const { masked, comments } = scanNonCode(text);
  if (hasFocusedOrSkippedInMasked(text, masked)) violations.push(`${rel}: focused/skipped test (.skip/.skipIf/.only/.if/xit/xdescribe/xtest)`);
  if (rel.startsWith("src/") && findEmptyCatchOffsetsInMasked(text, masked).length > 0) violations.push(`${rel}: empty catch block (fail-open)`);
  if (rel.startsWith("src/") && hasExplicitAnyOrTsIgnoreInMasked(text, masked, comments)) violations.push(`${rel}: explicit any or @ts-ignore/@ts-nocheck/@ts-expect-error (no-suppression gate, #281)`);
}

/**
 * True when `targetReal` is `rootReal` itself or a path beneath it
 * (canonical both sides; exact `..` boundary, never a prefix string
 * match that `src-evil/` could satisfy against `src/`).
 * @param {string} rootReal
 * @param {string} targetReal
 * @returns {boolean}
 */
function isWithinLintRoot(rootReal, targetReal) {
  const rel = relative(rootReal, targetReal);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel));
}

/**
 * Recursively check source files under `dir` (#666 symlinked dirs).
 * A Dirent for a symlink-to-directory reports neither isDirectory() nor
 * a source extension, so without this handling a committed symlink
 * under src//tests/ hid its whole subtree from every lint leg.
 * Symlinks are resolved with realpathSync and judged fail-closed:
 * a target contained in one of the canonical lint roots (src//tests/)
 * is followed — directories are descended, source files (by link name
 * or target name) are checked — while a target escaping every root,
 * or a broken link, is reported as a violation and NOT followed, so
 * outside files are never silently pulled into scope. Every entered
 * directory's canonical path is recorded in `visited`; an alias or
 * cycle back to an entered directory returns immediately, which both
 * prevents infinite recursion and checks each real directory once.
 * @param {string} dir
 * @param {string[]} canonicalRoots
 * @param {Set<string>} visited
 */
function walk(dir, canonicalRoots, visited) {
  let dirReal;
  try {
    dirReal = realpathSync(dir);
  } catch {
    return;
  }
  if (visited.has(dirReal)) return;
  visited.add(dirReal);
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    walkEntry(join(dir, entry.name), entry, canonicalRoots, visited);
  }
}

/**
 * @param {string} name
 */
function hasSourceExtension(name) {
  return SOURCE_EXTENSIONS.some((ext) => name.endsWith(ext));
}

/**
 * @param {string} path
 * @param {import("node:fs").Dirent} entry
 * @param {string[]} canonicalRoots
 * @param {Set<string>} visited
 */
function walkEntry(path, entry, canonicalRoots, visited) {
  if (entry.name === "node_modules") return;
  if (entry.isSymbolicLink()) {
    walkSymlinkEntry(path, entry.name, canonicalRoots, visited);
    return;
  }
  if (entry.isDirectory()) {
    walk(path, canonicalRoots, visited);
    return;
  }
  if (entry.isFile() && hasSourceExtension(entry.name)) check(path);
}

/**
 * @param {string} path
 * @param {string} entryName
 * @param {string[]} canonicalRoots
 * @param {Set<string>} visited
 */
function walkSymlinkEntry(path, entryName, canonicalRoots, visited) {
  const rel = relative(ROOT, path);
  let targetReal;
  try {
    targetReal = realpathSync(path);
  } catch {
    violations.push(`${rel}: broken symlink (fail-closed; not followed)`);
    return;
  }
  if (!canonicalRoots.some((rootReal) => isWithinLintRoot(rootReal, targetReal))) {
    violations.push(`${rel}: symlinked path escapes lint roots (fail-closed; not followed)`);
    return;
  }
  let targetStat;
  try {
    targetStat = statSync(path);
  } catch {
    violations.push(`${rel}: broken symlink (fail-closed; not followed)`);
    return;
  }
  if (targetStat.isDirectory()) {
    walk(path, canonicalRoots, visited);
    return;
  }
  if (targetStat.isFile() && (hasSourceExtension(entryName) || hasSourceExtension(targetReal))) {
    check(path);
  }
}

/**
 * Machine-local path scan (#420 LOCAL-PATHS leg). Distinct functions from
 * the promise-catch judge above (seam: misc-core owns that judge; this leg
 * must not entangle with it). Flags the home-rooted forms with a concrete
 * username segment (`/home/<user>/…`, `/Users/<user>/…`, and the
 * `file:///`-rooted spellings of the same) in SHIPPED files only: a packed
 * tarball must never carry a username-specific path (the `.local` segment
 * evaded the old lefthook alternation, #420). The `<user>` placeholder
 * form (angle brackets) is deliberately not flagged, and neither is the
 * bare home root with no username segment. Linear indexOf scans with a
 * bounded segment walk — no regex over unbounded input (house style).
 * #666: the same concrete-username rule is judged across separator mixes
 * (forward slash, backslash, runs of either as in escaped string
 * literals), Windows drive-rooted Users/home paths (drive letter is
 * case-insensitive, root word matched case-insensitively), and the
 * localhost-host file-URL spelling of the home roots (#1197: file-URL
 * roots, separator-mixed roots and drive-rooted roots are all matched
 * case-insensitively, including separator-preceded file/UNC drive roots).
 * Left boundaries still reject relative paths and ordinary URLs (an
 * authority segment before the root word), so repo-relative prose stays
 * legal.
 */
const LOCAL_PATH_ROOTS = ["/home/", "/Users/"];
const LOCAL_PATH_FILE_ROOTS = ["home/", "users/", "root/"];

/**
 * @param {string | undefined} ch
 * @returns {boolean}
 */
function isLocalPathUserChar(ch) {
  return (
    ch !== undefined &&
    ((ch >= "A" && ch <= "Z") ||
      (ch >= "a" && ch <= "z") ||
      (ch >= "0" && ch <= "9") ||
      ch === "." ||
      ch === "_" ||
      ch === "-")
  );
}

/**
 * End offset (exclusive) of the username segment starting at `i` (the
 * maximal run of user chars), or -1 when no user char is present there.
 * Any non-user char (slash, quote, whitespace, end of text) terminates
 * the segment; the caller only needs the segment to exist.
 * @param {string} text
 * @param {number} i
 * @returns {number}
 */
function localPathSegmentEnd(text, i) {
  let j = i;
  while (j < text.length && isLocalPathUserChar(text[j])) j += 1;
  if (j === i) return -1;
  return j;
}

/**
 * @param {string | undefined} ch
 * @returns {boolean}
 */
function isAsciiLetter(ch) {
  return ch !== undefined && ((ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z"));
}

/**
 * @param {string | undefined} ch
 * @returns {boolean}
 */
function isPathSeparatorChar(ch) {
  return ch === "/" || ch === "\\";
}

/**
 * End offset (exclusive) of the separator run (`/` and/or `\`, one or
 * more — runs cover escaped double-backslash spellings as written in
 * source string literals) starting at `i`, or -1 when none starts there.
 * @param {string} text
 * @param {number} i
 * @returns {number}
 */
function localPathSeparatorRunEnd(text, i) {
  let j = i;
  while (j < text.length && isPathSeparatorChar(text[j])) j += 1;
  return j === i ? -1 : j;
}

/**
 * The maximal ASCII-letter word starting at `i`, or undefined.
 * @param {string} text
 * @param {number} i
 * @returns {{ word: string, end: number } | undefined}
 */
function localPathAsciiWordAt(text, i) {
  let j = i;
  while (j < text.length && isAsciiLetter(text[j])) j += 1;
  if (j === i) return undefined;
  return { word: text.slice(i, j), end: j };
}

/**
 * True when `lowerNeedle` (already lowercase ASCII) matches `text` at
 * `i` case-insensitively. Manual compare: a lowercased copy of the text
 * could change length on exotic code points and misalign offsets.
 * @param {string} text
 * @param {number} i
 * @param {string} lowerNeedle
 * @returns {boolean}
 */
function startsWithIgnoreCaseAt(text, i, lowerNeedle) {
  if (i + lowerNeedle.length > text.length) return false;
  for (let k = 0; k < lowerNeedle.length; k += 1) {
    const ch = text[i + k] ?? "";
    const lowered = ch >= "A" && ch <= "Z" ? String.fromCodePoint((ch.codePointAt(0) ?? 0) + 32) : ch;
    if (lowered !== lowerNeedle[k]) return false;
  }
  return true;
}

/**
 * True when a separator immediately before a drive-rooted path belongs to
 * a recognised file URL (`file:///c:/...`) or extended-length UNC prefix
 * (`\\?\c:\...`), rather than an ordinary URL/relative path (#1197).
 * @param {string} text
 * @param {number} sepIndex
 * @returns {boolean}
 */
function isAllowedDriveRootPrefix(text, sepIndex) {
  let runStart = sepIndex;
  while (runStart > 0 && isPathSeparatorChar(text[runStart - 1])) runStart -= 1;
  const beforeRun = runStart - 1;
  if (beforeRun >= 4 && text.slice(beforeRun - 4, beforeRun + 1).toLowerCase() === "file:") {
    return true;
  }
  if (beforeRun >= 0 && text[beforeRun] === "?") {
    let q = beforeRun - 1;
    let separators = 0;
    while (q >= 0 && isPathSeparatorChar(text[q])) {
      separators += 1;
      q -= 1;
    }
    if (separators >= 2) return true;
  }
  return false;
}

/**
 * Offsets of machine-local paths in `text` (start of each match, sorted,
 * de-overlapped so a `file:///` spelling is reported once).
 * @param {string} text
 * @returns {number[]}
 */
export function findMachineLocalPathOffsets(text) {
  /** @type {Array<{ start: number, end: number }>} */
  const spans = [];
  collectHomeRootSpans(text, spans);
  collectFileUrlHomeSpans(text, spans);
  collectSeparatorMixedHomeSpans(text, spans);
  collectWindowsDriveHomeSpans(text, spans);
  collectLocalhostFileUrlSpans(text, spans);
  return mergePathSpans(spans);
}

/**
 * @param {string} text
 * @param {number} at
 * @param {boolean} slashOnly
 */
function hasHomePathLeftBoundary(text, at, slashOnly) {
  if (at <= 0) return true;
  const prev = text[at - 1];
  if (isLocalPathUserChar(prev)) return false;
  if (slashOnly) return prev !== "/";
  return !isPathSeparatorChar(prev);
}

/**
 * @param {string} text
 * @param {string} marker
 * @param {(at: number) => number} segmentStart
 * @param {PathSpan[]} spans
 */
function scanLocalPathMarker(text, marker, segmentStart, spans) {
  let from = 0;
  for (;;) {
    const at = text.indexOf(marker, from);
    if (at === -1) return;
    from = at + marker.length;
    if (!hasHomePathLeftBoundary(text, at, true)) continue;
    const segStart = segmentStart(at);
    if (segStart < 0) continue;
    const end = localPathSegmentEnd(text, segStart);
    if (end !== -1) spans.push({ start: at, end });
  }
}

/**
 * @param {string} text
 * @param {PathSpan[]} spans
 */
function collectHomeRootSpans(text, spans) {
  for (const root of LOCAL_PATH_ROOTS) {
    scanLocalPathMarker(text, root, (at) => at + root.length, spans);
  }
}

/**
 * @param {string} text
 * @param {number} driveAt
 */
function driveRootedUserSegmentStart(text, driveAt) {
  if (!isAsciiLetter(text[driveAt]) || text[driveAt + 1] !== ":") return -1;
  const afterDriveSep = localPathSeparatorRunEnd(text, driveAt + 2);
  if (afterDriveSep === -1) return -1;
  const driveWord = localPathAsciiWordAt(text, afterDriveSep);
  if (driveWord === undefined) return -1;
  const lowered = driveWord.word.toLowerCase();
  if (lowered !== "users" && lowered !== "home") return -1;
  return localPathSeparatorRunEnd(text, driveWord.end);
}

/**
 * @param {string} text
 * @param {number} rest
 */
function fileUrlRootSegmentStart(text, rest) {
  for (const fileRoot of LOCAL_PATH_FILE_ROOTS) {
    if (startsWithIgnoreCaseAt(text, rest, fileRoot)) return rest + fileRoot.length;
  }
  return driveRootedUserSegmentStart(text, rest);
}

/**
 * @param {string} text
 * @param {PathSpan[]} spans
 */
function collectFileUrlHomeSpans(text, spans) {
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] !== "f" && text[i] !== "F") continue;
    if (!startsWithIgnoreCaseAt(text, i, "file:///")) continue;
    if (!hasHomePathLeftBoundary(text, i, true)) continue;
    const segStart = fileUrlRootSegmentStart(text, i + "file:///".length);
    if (segStart === -1) continue;
    const end = localPathSegmentEnd(text, segStart);
    if (end !== -1) spans.push({ start: i, end });
  }
}

/**
 * @param {string} text
 * @param {number} afterSep
 */
function homeRootAfterSeparatorSegmentStart(text, afterSep) {
  const rootWord = localPathAsciiWordAt(text, afterSep);
  if (rootWord === undefined) return -1;
  const lowered = rootWord.word.toLowerCase();
  if (lowered !== "home" && lowered !== "users") return -1;
  return localPathSeparatorRunEnd(text, rootWord.end);
}

/**
 * @param {string} text
 * @param {PathSpan[]} spans
 */
function collectSeparatorMixedHomeSpans(text, spans) {
  for (let i = 0; i < text.length; i += 1) {
    if (!isPathSeparatorChar(text[i])) continue;
    if (!hasHomePathLeftBoundary(text, i, false)) continue;
    const afterSep = localPathSeparatorRunEnd(text, i);
    if (afterSep === -1) continue;
    const segStart = homeRootAfterSeparatorSegmentStart(text, afterSep);
    if (segStart === -1) continue;
    const end = localPathSegmentEnd(text, segStart);
    if (end !== -1) spans.push({ start: i, end });
  }
}

/**
 * @param {string} text
 * @param {number} at
 */
function hasDrivePathLeftBoundary(text, at) {
  if (at <= 0) return true;
  const prev = text[at - 1];
  if (isLocalPathUserChar(prev) || prev === ":") return false;
  if (isPathSeparatorChar(prev)) return isAllowedDriveRootPrefix(text, at - 1);
  return true;
}

/**
 * @param {string} text
 * @param {PathSpan[]} spans
 */
function collectWindowsDriveHomeSpans(text, spans) {
  for (let i = 0; i + 2 < text.length; i += 1) {
    if (!isAsciiLetter(text[i]) || text[i + 1] !== ":") continue;
    if (!hasDrivePathLeftBoundary(text, i)) continue;
    const segStart = driveRootedUserSegmentStart(text, i);
    if (segStart === -1) continue;
    const end = localPathSegmentEnd(text, segStart);
    if (end !== -1) spans.push({ start: i, end });
  }
}

/**
 * @param {string} text
 * @param {number} i
 */
function localPathUserCharEnd(text, i) {
  let j = i;
  while (j < text.length && isLocalPathUserChar(text[j])) j += 1;
  return j;
}

/**
 * @param {string} text
 * @param {number} afterSep
 */
function localhostRootSegmentStart(text, afterSep) {
  const rootWord = localPathAsciiWordAt(text, afterSep);
  if (rootWord === undefined) return -1;
  const lowered = rootWord.word.toLowerCase();
  if (lowered !== "home" && lowered !== "users" && lowered !== "root") return -1;
  return localPathSeparatorRunEnd(text, rootWord.end);
}

/**
 * @param {string} text
 * @param {number} afterHostSep
 */
function localhostUserSegmentStart(text, afterHostSep) {
  const driveStart = driveRootedUserSegmentStart(text, afterHostSep);
  if (driveStart !== -1) return driveStart;
  return localhostRootSegmentStart(text, afterHostSep);
}

/**
 * @param {string} text
 * @param {number} i
 * @param {PathSpan[]} spans
 */
function collectLocalhostFileUrlCandidate(text, i, spans) {
  if (text[i] !== "f" && text[i] !== "F") return;
  if (!startsWithIgnoreCaseAt(text, i, "file://")) return;
  if (!hasHomePathLeftBoundary(text, i, false)) return;
  const hostStart = i + "file://".length;
  const hostEnd = localPathUserCharEnd(text, hostStart);
  if (text.slice(hostStart, hostEnd).toLowerCase() !== "localhost") return;
  const afterHostSep = localPathSeparatorRunEnd(text, hostEnd);
  if (afterHostSep === -1) return;
  const userStart = localhostUserSegmentStart(text, afterHostSep);
  if (userStart === -1) return;
  const end = localPathSegmentEnd(text, userStart);
  if (end !== -1) spans.push({ start: i, end });
}

/**
 * @param {string} text
 * @param {PathSpan[]} spans
 */
function collectLocalhostFileUrlSpans(text, spans) {
  for (let i = 0; i < text.length; i += 1) {
    collectLocalhostFileUrlCandidate(text, i, spans);
  }
}

/**
 * @param {PathSpan[]} spans
 */
function mergePathSpans(spans) {
  spans.sort((a, b) => a.start - b.start);
  /** @type {number[]} */
  const offsets = [];
  let coveredUntil = -1;
  for (const span of spans) {
    if (span.start < coveredUntil) continue;
    offsets.push(span.start);
    coveredUntil = span.end;
  }
  return offsets;
}

/**
 * True when `text` contains a machine-local home path (#420).
 * @param {string} text
 * @returns {boolean}
 */
export function hasMachineLocalPath(text) {
  return findMachineLocalPathOffsets(text).length > 0;
}

/**
 * 1-based line number of `offset` in `text`.
 * @param {string} text
 * @param {number} offset
 * @returns {number}
 */
function lineOfOffset(text, offset) {
  let line = 1;
  const stop = Math.min(offset, text.length);
  for (let i = 0; i < stop; i += 1) {
    if (text[i] === "\n") line += 1;
  }
  return line;
}

/**
 * Normalize an npm `files` entry (or pattern) to a root-relative POSIX
 * pattern: backslashes to `/`, strip leading `./` and slashes, strip
 * trailing slashes. Returns "" for an empty entry.
 * @param {string} entry
 * @returns {string}
 */
function normalizeShippedPattern(entry) {
  let rel = entry.replaceAll("\\", "/");
  while (rel.startsWith("./")) rel = rel.slice(2);
  while (rel.startsWith("/")) rel = rel.slice(1);
  while (rel.endsWith("/")) rel = rel.slice(0, -1);
  return rel;
}

/**
 * True when a normalized shipped pattern tries to escape the package root.
 * @param {string} pattern
 * @returns {boolean}
 */
function isUnsafeShippedPattern(pattern) {
  return pattern.split("/").includes("..");
}

/**
 * Index of the first glob metacharacter (`*`, `?`, `[`) in a normalized
 * shipped pattern, or -1 for a literal path.
 * @param {string} pattern
 * @returns {number}
 */
function findGlobMagicIndex(pattern) {
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i] ?? "";
    if (ch === "*" || ch === "?" || ch === "[") return i;
  }
  return -1;
}

/**
 * Match one path segment against a glob segment (`*`, `?`, `[...]`).
 * Linear two-pointer wildcard match with bounded backtracking.
 * @param {string} pattern
 * @param {string} text
 * @returns {boolean}
 */
function globSegmentMatches(pattern, text) {
  let p = 0;
  let t = 0;
  let star = -1;
  let starText = 0;
  while (t < text.length) {
    const step = globSegmentAdvanceStep(pattern, p, text[t] ?? "");
    if (step.kind === "star") {
      star = p;
      starText = t;
      p = step.nextP;
      continue;
    }
    if (step.kind === "advance") {
      p = step.nextP;
      t += 1;
      continue;
    }
    if (star < 0) return false;
    starText += 1;
    p = star + 1;
    t = starText;
  }
  while (p < pattern.length && pattern[p] === "*") p += 1;
  return p === pattern.length;
}

/**
 * @param {string} pattern
 * @param {number} p
 * @param {string} ch
 * @returns {{ kind: "star" | "advance", nextP: number } | { kind: "fallthrough" }}
 */
function globSegmentAdvanceStep(pattern, p, ch) {
  if (p >= pattern.length) return { kind: "fallthrough" };
  const pc = pattern[p] ?? "";
  if (pc === "*") return { kind: "star", nextP: p + 1 };
  if (pc === "?") return { kind: "advance", nextP: p + 1 };
  if (pc === "[") {
    const cls = globClassMatch(pattern, p, ch);
    if (cls === undefined) return { kind: "fallthrough" };
    if (cls.matched) return { kind: "advance", nextP: cls.end };
    return { kind: "fallthrough" };
  }
  if (pc === ch) return { kind: "advance", nextP: p + 1 };
  return { kind: "fallthrough" };
}

/**
 * @param {string} pattern
 * @param {number} openIndex
 * @param {string} ch
 */
function globClassMatch(pattern, openIndex, ch) {
  let close = openIndex + 1;
  let negate = false;
  const first = pattern[close] ?? "";
  if (first === "!" || first === "^") {
    negate = true;
    close += 1;
  }
  let classEnd = close;
  while (classEnd < pattern.length && pattern[classEnd] !== "]") classEnd += 1;
  if (classEnd >= pattern.length) return undefined;
  const matched = globSegmentRangeMatches(pattern, close, classEnd, ch);
  return { matched: matched !== negate, end: classEnd + 1 };
}

/**
 * @param {string} pattern
 * @param {number} start
 * @param {number} end
 * @param {string} ch
 */
function globSegmentRangeMatches(pattern, start, end, ch) {
  let matched = false;
  let k = start;
  while (k < end) {
    const lo = pattern[k] ?? "";
    if (k + 2 < end && pattern[k + 1] === "-") {
      const hi = pattern[k + 2] ?? "";
      if (ch >= lo && ch <= hi) matched = true;
      k += 3;
      continue;
    }
    if (ch === lo) matched = true;
    k += 1;
  }
  return matched;
}

/**
 * Match a root-relative POSIX path against an npm `files` glob pattern.
 * `**` matches zero or more whole path segments; `*`/`?`/`[...]` match
 * within one segment.
 * @param {string} pattern
 * @param {string} rel
 * @returns {boolean}
 */
function globPathMatches(pattern, rel) {
  const patternSegments = pattern.split("/").filter((segment) => segment !== "");
  const pathSegments = rel.split("/").filter((segment) => segment !== "");
  /** @type {Map<string, boolean>} */
  const memo = new Map();
  /**
   * @param {number} pi
   * @param {number} si
   * @returns {boolean}
   */
  const visit = (pi, si) => {
    const key = `${pi}:${si}`;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;
    let result = false;
    if (pi === patternSegments.length) {
      result = si === pathSegments.length;
    } else if (patternSegments[pi] === "**") {
      result = visit(pi + 1, si) || (si < pathSegments.length && visit(pi, si + 1));
    } else if (si < pathSegments.length) {
      const segment = patternSegments[pi] ?? "";
      const text = pathSegments[si] ?? "";
      result = globSegmentMatches(segment, text) && visit(pi + 1, si + 1);
    }
    memo.set(key, result);
    return result;
  };
  return visit(0, 0);
}

/**
 * True when an npm `files` pattern matches `rel` itself or an ancestor
 * directory (npm includes a matched directory's contents recursively).
 * @param {string} pattern
 * @param {string} rel
 * @returns {boolean}
 */
function shippedPatternMatches(pattern, rel) {
  if (pattern === "." || pattern === "") return true;
  if (globPathMatches(pattern, rel)) return true;
  let slash = rel.lastIndexOf("/");
  while (slash > 0) {
    const dir = rel.slice(0, slash);
    if (globPathMatches(pattern, dir)) return true;
    slash = rel.lastIndexOf("/", slash - 1);
  }
  return false;
}

/**
 * True when a root entry is one of the files npm always packs (README
 * and LICENSE/LICENCE variants), regardless of `files` (#1009).
 * @param {string} name
 * @returns {boolean}
 */
function isAlwaysPackedRootFile(name) {
  const lower = name.toLowerCase();
  return (
    lower === "readme" ||
    lower.startsWith("readme.") ||
    lower === "license" ||
    lower.startsWith("license.") ||
    lower === "licence" ||
    lower.startsWith("licence.")
  );
}

/**
 * True when a root-relative path is generated `dist/` output excluded from
 * the shipped LOCAL-PATHS scan (rebuilt from listed `src/` entries).
 * @param {string} rel
 * @returns {boolean}
 */
function isGeneratedDistPath(rel) {
  return rel === "dist" || rel.startsWith("dist/");
}

/**
 * Scan every shipped file named by package.json `files` for machine-local
 * paths (#420). Semantics match npm pack:
 * - `files` absent/non-array: npm packs the tree (or fails); scan the whole
 *   package tree fail-closed (#1009).
 * - `files` entries support globs (`*`, `?`, `[...]`, `**`) and `!`
 *   negations; matched directories include their contents recursively;
 *   negations remove matches regardless of order (#1065).
 * - package.json, root README/LICENSE/LICENCE files and the `main`/`bin`
 *   targets are always packed and scanned even when omitted from `files`
 *   (#932/#1009/#1196).
 * Generated `dist/` output is excluded: it is rebuilt from the listed
 * `src/` entries by scripts/build.mjs (prepack), so its content is
 * source-owned and scanning it would race the rebuild. Missing literal
 * entries are skipped (dist may legitimately not exist before a build);
 * unreadable shipped files/directories fail closed (#1065).
 * @returns {string[]} violation lines
 */
function findShippedLocalPathViolations() {
  /** @type {string[]} */
  const found = [];
  let pkg;
  try {
    pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  } catch (error) {
    found.push(`package.json: cannot read shipped-files list for LOCAL-PATHS leg: ${String(error)}`);
    return found;
  }
  /** @type {Set<string>} */
  const included = new Set();
  const rawFiles = Array.isArray(pkg?.files) ? pkg.files : null;
  if (rawFiles === null) {
    walkShippedDir("", (rel) => included.add(rel), found);
  } else {
    const patterns = compileShippedPatterns(rawFiles);
    applyPositiveShippedPatterns(patterns.positives, included, found);
    applyNegativeShippedPatterns(patterns.negatives, included);
  }
  const entryTargets = collectPackageEntryTargets(pkg);
  applyEntryTargets(entryTargets, included, found);
  included.add("package.json");
  addAlwaysPackedRootEntries(included, found);
  checkAllShippedFiles(included, found);
  return found;
}

/**
 * @param {string} dirRel
 * @param {(rel: string) => void} onFile
 * @param {string[]} found
 */
function walkShippedDir(dirRel, onFile, found) {
  const absDir = dirRel === "" ? ROOT : join(ROOT, dirRel);
  let entries;
  try {
    entries = readdirSync(absDir, { withFileTypes: true });
  } catch (error) {
    found.push(
      `${dirRel === "" ? "." : dirRel}: unreadable shipped directory for LOCAL-PATHS leg (fail-closed): ${String(error)}`,
    );
    return;
  }
  for (const entry of entries) {
    walkShippedDirEntry(dirRel, entry, onFile, found);
  }
}

/**
 * @param {string} dirRel
 * @param {import("node:fs").Dirent} entry
 * @param {(rel: string) => void} onFile
 * @param {string[]} found
 */
function walkShippedDirEntry(dirRel, entry, onFile, found) {
  if (entry.name === "node_modules" || entry.name === ".git") return;
  const rel = dirRel === "" ? entry.name : `${dirRel}/${entry.name}`;
  if (isGeneratedDistPath(rel)) return;
  if (entry.isSymbolicLink()) {
    if (shippedSymlinkTargetIsFile(rel)) onFile(rel);
    return;
  }
  if (entry.isDirectory()) {
    walkShippedDir(rel, onFile, found);
    return;
  }
  if (entry.isFile()) onFile(rel);
}

/**
 * @param {string} rel
 */
function shippedSymlinkTargetIsFile(rel) {
  try {
    return statSync(join(ROOT, rel)).isFile();
  } catch {
    // broken symlink: keep it in scope to fail closed on read
    return true;
  }
}

/**
 * @param {unknown[]} rawFiles
 */
function compileShippedPatterns(rawFiles) {
  /** @type {string[]} */
  const positives = [];
  /** @type {string[]} */
  const negatives = [];
  for (const entry of rawFiles) {
    if (typeof entry !== "string" || entry.length === 0) continue;
    const negated = entry.startsWith("!");
    const pattern = normalizeShippedPattern(negated ? entry.slice(1) : entry);
    if (pattern === "" || isUnsafeShippedPattern(pattern)) continue;
    if (negated) negatives.push(pattern);
    else positives.push(pattern);
  }
  return { positives, negatives };
}

/**
 * @param {unknown} error
 */
function statErrorCode(error) {
  if (error !== null && typeof error === "object" && "code" in error) return String(error.code);
  return "";
}

/**
 * @param {string} rel
 * @param {string[]} found
 */
function statShippedEntry(rel, found) {
  try {
    return statSync(join(ROOT, rel));
  } catch (error) {
    const code = statErrorCode(error);
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      found.push(
        `${rel}: cannot stat shipped entry for LOCAL-PATHS leg (fail-closed): ${String(error)}`,
      );
    }
    return null;
  }
}

/**
 * @param {string} pattern
 * @param {Set<string>} included
 * @param {string[]} found
 */
function addLiteralShippedEntry(pattern, included, found) {
  const stats = statShippedEntry(pattern, found);
  if (stats === null) return;
  if (stats.isDirectory()) {
    walkShippedDir(pattern, (rel) => included.add(rel), found);
    return;
  }
  if (stats.isFile() && !isGeneratedDistPath(pattern)) included.add(pattern);
}

/**
 * @param {string} pattern
 * @param {number} magicIndex
 * @param {Set<string>} included
 * @param {string[]} found
 */
function addGlobShippedEntries(pattern, magicIndex, included, found) {
  const slashIndex = pattern.lastIndexOf("/", magicIndex);
  const prefixDir = slashIndex > 0 ? pattern.slice(0, slashIndex) : "";
  if (prefixDir !== "") {
    let prefixStats;
    try {
      prefixStats = statSync(join(ROOT, prefixDir));
    } catch {
      return;
    }
    if (!prefixStats.isDirectory()) return;
  }
  walkShippedDir(prefixDir, (rel) => {
    if (shippedPatternMatches(pattern, rel)) included.add(rel);
  }, found);
}

/**
 * @param {string[]} positives
 * @param {Set<string>} included
 * @param {string[]} found
 */
function applyPositiveShippedPatterns(positives, included, found) {
  for (const pattern of positives) {
    if (pattern === ".") {
      walkShippedDir("", (rel) => included.add(rel), found);
      continue;
    }
    const magicIndex = findGlobMagicIndex(pattern);
    if (magicIndex === -1) {
      addLiteralShippedEntry(pattern, included, found);
      continue;
    }
    addGlobShippedEntries(pattern, magicIndex, included, found);
  }
}

/**
 * @param {string[]} negatives
 * @param {Set<string>} included
 */
function applyNegativeShippedPatterns(negatives, included) {
  for (const pattern of negatives) {
    for (const rel of [...included]) {
      if (shippedPatternMatches(pattern, rel)) included.delete(rel);
    }
  }
}

/**
 * @param {unknown} bin
 * @param {string[]} entryTargets
 */
function addBinEntryTargets(bin, entryTargets) {
  if (typeof bin === "string") {
    if (bin.length > 0) entryTargets.push(bin);
    return;
  }
  if (bin === null || typeof bin !== "object" || Array.isArray(bin)) return;
  for (const target of Object.values(bin)) {
    if (typeof target === "string" && target.length > 0) entryTargets.push(target);
  }
}

/**
 * @param {{ main?: unknown, bin?: unknown, files?: unknown } | null} pkg
 */
function collectPackageEntryTargets(pkg) {
  const entryTargets = [];
  const main = pkg?.main;
  if (typeof main === "string" && main.length > 0) entryTargets.push(main);
  addBinEntryTargets(pkg?.bin, entryTargets);
  return entryTargets;
}

/**
 * @param {string[]} entryTargets
 * @param {Set<string>} included
 * @param {string[]} found
 */
function applyEntryTargets(entryTargets, included, found) {
  for (const target of entryTargets) {
    const pattern = normalizeShippedPattern(target);
    if (pattern === "" || pattern === "." || isUnsafeShippedPattern(pattern)) continue;
    addLiteralShippedEntry(pattern, included, found);
  }
}

/**
 * @param {Set<string>} included
 * @param {string[]} found
 */
function addAlwaysPackedRootEntries(included, found) {
  /** @type {import("node:fs").Dirent[]} */
  let rootEntries = [];
  try {
    rootEntries = readdirSync(ROOT, { withFileTypes: true });
  } catch (error) {
    found.push(`.: unreadable package root for LOCAL-PATHS leg (fail-closed): ${String(error)}`);
  }
  for (const entry of rootEntries) {
    if (!isAlwaysPackedRootFile(entry.name)) continue;
    if (entry.isFile() || entry.isSymbolicLink()) included.add(entry.name);
  }
}

/**
 * @param {string} rel
 * @param {Set<string>} checked
 * @param {string[]} found
 */
function checkShippedFile(rel, checked, found) {
  const key = rel.replace(/^\.\//, "");
  if (checked.has(key)) return;
  checked.add(key);
  let text;
  try {
    text = readFileSync(join(ROOT, rel), "utf8");
  } catch (error) {
    found.push(`${rel}: unreadable shipped file for LOCAL-PATHS leg (fail-closed): ${String(error)}`);
    return;
  }
  for (const offset of findMachineLocalPathOffsets(text)) {
    found.push(
      `${rel}:${lineOfOffset(text, offset)}: machine-local path in shipped file (use ~ / repo-relative form)`,
    );
  }
}

/**
 * @param {Set<string>} included
 * @param {string[]} found
 */
function checkAllShippedFiles(included, found) {
  const checked = new Set();
  for (const rel of [...included].sort((a, b) => a.localeCompare(b))) {
    if (isGeneratedDistPath(rel)) continue;
    checkShippedFile(rel, checked, found);
  }
}

function runMain() {
  // Canonical lint roots + shared visited set (#666): an absent top-level
  // dir is the only tolerated miss; traversal errors inside an existing
  // tree propagate and fail lint (CodeRabbit #111). Symlink containment
  // is judged against these canonical roots (see walk()).
  /** @type {string[]} */
  const targets = [];
  /** @type {string[]} */
  const canonicalRoots = [];
  for (const dir of SOURCE_DIRS) {
    const target = join(ROOT, dir);
    if (!existsSync(target)) continue;
    targets.push(target);
    canonicalRoots.push(realpathSync(target));
  }
  /** @type {Set<string>} */
  const visited = new Set();
  for (const target of targets) {
    walk(target, canonicalRoots, visited);
  }

  // #420 LOCAL-PATHS leg: shipped files must carry no machine-local paths.
  violations.push(...findShippedLocalPathViolations());

  if (violations.length > 0) {
    for (const v of violations) console.error(v);
    process.exit(1);
  }
  console.log("lint: ok (no legacy refs, no skipped/focused tests, no empty catch in src/, no explicit any/@ts-ignore/@ts-nocheck/@ts-expect-error in src/, no machine-local paths in shipped files)");
}

function isMainModule() {
  const entry = process.argv[1];
  if (entry === undefined || entry === "") return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(entry);
  } catch {
    return false;
  }
}

if (isMainModule()) runMain();
