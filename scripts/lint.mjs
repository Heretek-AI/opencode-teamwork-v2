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
 * @param {string | undefined} ch
 * @returns {boolean}
 */
function isWhitespace(ch) {
  return ch !== undefined && WHITESPACE.has(ch);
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
  for (let i = start + 1; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "\n" || ch === "\r") return -1;
    if (ch === "\\") {
      if (i + 1 >= text.length) return -1;
      i += 1;
      continue;
    }
    if (ch === "[") inClass = true;
    else if (ch === "]") inClass = false;
    else if (ch === "/" && !inClass) {
      let j = i + 1;
      while (j < text.length && isIdStart(text[j])) j += 1;
      return j;
    }
  }
  return -1;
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
      // Whitespace breaks a potential adjacent `++`/`--` pair, but never
      // clears an already-completed postfix pair (`n++ / 2`).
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
    // Postfix `++`/`--` end an operand (`n++ / 2` is division, not a regex
    // start); a single binary/unary `+`/`-` leaves a regex allowed.
    if (postfixPair) return false;
    if (prevChar === ")" || prevChar === "]" || prevChar === ".") return false;
    if (isIdChar(prevChar)) return REGEX_ALLOWED_WORDS.has(prevWord);
    return true;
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
    const top = stack[stack.length - 1];
    const ch = text[i] ?? "";

    if (top !== undefined && top.kind === "template") {
      if (ch === "\\") {
        blank(i);
        blank(i + 1);
        i += 2;
        continue;
      }
      if (ch === "`") {
        stack.pop();
        noteOperandEnd();
        i += 1;
        continue;
      }
      if (ch === "$" && text[i + 1] === "{") {
        blank(i);
        blank(i + 1);
        stack.push({ kind: "interp", depth: 1 });
        resetPrev();
        i += 2;
        continue;
      }
      blank(i);
      i += 1;
      continue;
    }

    if (ch === "/" && text[i + 1] === "/") {
      const start = i;
      while (i < text.length && text[i] !== "\n" && text[i] !== "\r") {
        blank(i);
        i += 1;
      }
      comments.push({ start, end: i, line: true });
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      const start = i;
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
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      i += 1; // opening delimiter preserved
      while (i < text.length) {
        const sc = text[i] ?? "";
        if (sc === "\\") {
          blank(i);
          blank(i + 1);
          i += 2;
          continue;
        }
        if (sc === quote) {
          i += 1; // closing delimiter preserved
          break;
        }
        if (sc === "\n" || sc === "\r") break; // unterminated: stop here
        blank(i);
        i += 1;
      }
      noteOperandEnd();
      continue;
    }
    if (ch === "`") {
      stack.push({ kind: "template", depth: 0 });
      resetPrev();
      i += 1;
      continue;
    }
    if (ch === "/" && regexAllowed()) {
      const end = findRegexEnd(text, i);
      if (end !== -1) {
        blankRange(i, end);
        noteOperandEnd();
        i = end;
        continue;
      }
    }
    if (top !== undefined && top.kind === "interp") {
      if (ch === "{") {
        top.depth += 1;
      } else if (ch === "}") {
        top.depth -= 1;
        if (top.depth === 0) {
          blank(i);
          stack.pop();
          i += 1;
          continue;
        }
      }
    }
    noteCodeChar(ch);
    i += 1;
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
  if (ch >= "0" && ch <= "9") return ch.charCodeAt(0) - 48;
  if (ch >= "a" && ch <= "f") return ch.charCodeAt(0) - 87;
  if (ch >= "A" && ch <= "F") return ch.charCodeAt(0) - 55;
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
  let i = at + 2;
  if (text[i] === "{") {
    i += 1;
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
  if (at + 6 > text.length) return undefined;
  let value = 0;
  for (let k = 0; k < 4; k += 1) {
    const digit = hexDigitValue(text[at + 2 + k]);
    if (digit < 0) return undefined;
    value = value * 16 + digit;
  }
  return { ch: String.fromCharCode(value), end: at + 6 };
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
  return { ch: String.fromCharCode(hi * 16 + lo), end: at + 4 };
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
    if (i + 1 >= raw.length) return raw;
    const next = raw[i + 1];
    if (next === "u") {
      const esc = decodeUnicodeEscapeAt(raw, i);
      if (esc === undefined) return raw;
      out += esc.ch;
      i = esc.end;
      continue;
    }
    if (next === "x") {
      const esc = decodeHexEscapeAt(raw, i);
      if (esc === undefined) return raw;
      out += esc.ch;
      i = esc.end;
      continue;
    }
    if (next === "\r") {
      i += raw[i + 2] === "\n" ? 3 : 2;
      continue;
    }
    if (next === "\n" || next === "\u2028" || next === "\u2029") {
      i += 2;
      continue;
    }
    if (next === "n") out += "\n";
    else if (next === "r") out += "\r";
    else if (next === "t") out += "\t";
    else if (next === "b") out += "\b";
    else if (next === "f") out += "\f";
    else if (next === "v") out += "\v";
    else if (next === "0") out += "\0";
    else out += next;
    i += 2;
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
    let ch;
    if (text[i] === "\\") {
      const esc = decodeUnicodeEscapeAt(text, i);
      if (esc === undefined) return undefined;
      ch = esc.ch;
      if (first ? !isIdStart(ch) : !isIdChar(ch)) return undefined;
      i = esc.end;
    } else {
      ch = text[i] ?? "";
      if (first ? !isIdStart(ch) : !isIdChar(ch)) break;
      i += 1;
    }
    if (value.length < MAX_PREV_WORD) value += ch;
    first = false;
  }
  if (first) return undefined;
  return { value, end: i };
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
  const compoundOps = ["+=", "-=", "*=", "/=", "%=", "**=", "&=", "|=", "^=", "<<=", ">>=", ">>>=", "&&=", "||=", "??="];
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
    let isWrite = false;
    if (ch === "=" && next !== "=" && next !== ">") isWrite = true;
    else if (ch === "+" && next === "+") isWrite = true;
    else if (ch === "-" && next === "-") isWrite = true;
    else if (ch === "+" && next === "=") isWrite = true;
    else {
      for (const op of compoundOps) {
        if (op.length === 2 && masked.startsWith(op, after)) {
          isWrite = true;
          break;
        }
        if (op.length === 3 && masked.startsWith(op, after)) {
          isWrite = true;
          break;
        }
      }
    }
    // Exclude declaration initialisers (`const x =`, `let x =`, `var x =`):
    // a write follows a declaration keyword for the declarator name itself.
    // A plain assignment has no such keyword immediately before the name.
    // (An annotated declarator `let h: T = ...` fails the write test above
    // anyway — the `:` sits between name and `=`.)
    if (isWrite) {
      let back = start - 1;
      while (back >= 0 && isWhitespace(masked[back])) back -= 1;
      // CR #488: member assignments (`box.h = 2`, `this.h = ...`) write a
      // property, not the bare binding — skip when the name is preceded
      // by `.` (also covers `?.` chains ending at this name).
      if (back >= 0 && masked[back] === ".") continue;
      let kwStart = back;
      while (kwStart > 0 && isIdChar(masked[kwStart - 1])) kwStart -= 1;
      const kw = back >= 0 && isIdChar(masked[back]) ? masked.slice(kwStart, back + 1) : "";
      if (kw !== "const" && kw !== "let" && kw !== "var") {
        // CR #488: class-field initialisers (`class Box { h = 1; }`) DEFINE
        // a field; they do not write an outer same-named binding. Skip a
        // write whose nearest preceding `{` opens a class body. (Object-
        // literal shorthand `{ h: 1 }` never reaches here — no `=` follows
        // the name — and a method body `{ m() { h = 1; } }` has an inner
        // `{` whose opener is a method, not a class: classifyBraceKind
        // distinguishes. Function bodies likewise classify non-class.)
        let isClassField = false;
        let scan = back;
        let scanGuard = 0;
        while (scan >= 0 && scanGuard < 65536) {
          scanGuard += 1;
          const sc = masked[scan] ?? "";
          if (sc === "{") {
            isClassField = classifyBraceKind(masked, scan, 0) === "class";
            break;
          }
          if (sc === ";" || sc === "}") break;
          scan -= 1;
        }
        if (!isClassField) names.add(word);
      }
    }
  }
  return names;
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
  let s = trimWhitespace(raw);
  while (s.length >= 2 && s[0] === "(" && s[s.length - 1] === ")") {
    if (findMatching(s, 0, "(", ")") !== s.length - 1) break;
    s = trimWhitespace(s.slice(1, s.length - 1));
    if (s === "") return false;
  }
  if (s === "") return false;
  const first = s[0] ?? "";
  if (first === "'" || first === '"' || first === "`") {
    if (s.length < 2 || s[s.length - 1] !== first) return false;
    for (let i = 1; i < s.length - 1; i += 1) {
      if (!isWhitespace(s[i])) return false;
    }
    return true;
  }
  if (isDigit(first) || (first === "." && isDigit(s[1]))) {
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
  // Identifier / property path: name (.name | ?.name)*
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
    if ((bindingCounts.get(name) ?? 0) !== 1) {
      // Only matters when actually called in this body.
      let from = 0;
      for (;;) {
        const at = body.indexOf(name, from);
        if (at === -1) break;
        from = at + name.length;
        if (isIdChar(body[at - 1]) || isIdChar(body[at + name.length])) continue;
        let j = at + name.length;
        while (j < body.length && (body[j] === " " || body[j] === "\t" || body[j] === "\n" || body[j] === "\r")) j += 1;
        if (body[j] === "(" || (body[j] === "?" && body[j + 1] === ".")) return false;
      }
    }
  }
  return true;
}

/**
 * @param {string} raw
 * @param {Set<string>} [noopNames]
 * @returns {boolean}
 */
function isNoopCallStatement(raw, noopNames) {
  if (noopNames === undefined || noopNames.size === 0) return false;
  let s = trimWhitespace(raw);
  while (s.length >= 2 && s[0] === "(" && s[s.length - 1] === ")") {
    if (findMatching(s, 0, "(", ")") !== s.length - 1) break;
    s = trimWhitespace(s.slice(1, s.length - 1));
    if (s === "") return false;
  }
  if (startsWithWord(s, 0, "void")) {
    const rest = trimWhitespace(s.slice(4));
    return rest !== "" && isNoopCallStatement(rest, noopNames);
  }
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
  return splitTopLevel(rest, ",").every((declarator) => {
    const decl = trimWhitespace(declarator);
    if (decl === "") return false;
    // Find the top-level declarator `=` (not `==`, `=>`, `>=`, ...).
    let eq = -1;
    let paren = 0;
    let bracket = 0;
    let brace = 0;
    for (let i = 0; i < decl.length; i += 1) {
      const ch = decl[i] ?? "";
      if (ch === "(") paren += 1;
      else if (ch === ")") paren = Math.max(0, paren - 1);
      else if (ch === "[") bracket += 1;
      else if (ch === "]") bracket = Math.max(0, bracket - 1);
      else if (ch === "{") brace += 1;
      else if (ch === "}") brace = Math.max(0, brace - 1);
      else if (ch === "=" && paren === 0 && bracket === 0 && brace === 0) {
        const prev = decl[i - 1] ?? "";
        const next = decl[i + 1] ?? "";
        if (
          next !== "=" &&
          next !== ">" &&
          prev !== "=" &&
          prev !== "!" &&
          prev !== "<" &&
          prev !== ">"
        ) {
          eq = i;
          break;
        }
      }
    }
    if (eq === -1) return false;
    let namePart = trimWhitespace(splitTopLevel(decl.slice(0, eq), ":")[0] ?? "");
    if (namePart.endsWith("?")) namePart = trimWhitespace(namePart.slice(0, -1));
    if (!isSimpleIdentifierWord(namePart)) return false;
    const init = trimWhitespace(decl.slice(eq + 1));
    return init !== "" && isPureLiteralExpression(init);
  });
}

/**
 * @param {string} raw
 * @param {Set<string>} [noopNames]
 * @returns {boolean}
 */
function isNoopStatement(raw, noopNames) {
  const s = trimWhitespace(raw);
  if (s === "") return true;
  // #1195: redundant grouping parentheses around a noop expression
  // (`(void 0);`, `({});`) make it an expression statement, not a block.
  if (s[0] === "(" && findMatching(s, 0, "(", ")") === s.length - 1) {
    const inner = trimWhitespace(s.slice(1, s.length - 1));
    if (inner === "") return false;
    if (isNoopCallStatement(inner, noopNames)) return true;
    return isPureLiteralExpression(inner);
  }
  if (s[0] === "{") {
    const close = findMatching(s, 0, "{", "}");
    if (close !== s.length - 1) return false;
    return isNoopBody(s.slice(1, close), noopNames);
  }
  if (isNoopCallStatement(s, noopNames)) return true;
  // Control-flow keywords are identifier-shaped but effectful as statements
  // (`return;`, `break;`, ...); never read them as bare noop operands.
  for (const word of ["return", "break", "continue", "throw", "yield", "await"]) {
    if (startsWithWord(s, 0, word)) return false;
  }
  // #1305: mirror the promise judge — pure literal expressions (unary,
  // array/object literals, `void <pure>`, comma sequences of pures) and
  // dead declarations with pure literal initialisers hold no effectful
  // statement. Effectful forms (`foo()`, `x++`, effectful initialisers)
  // make isPureLiteralExpression/isDeadPureDeclaration return false.
  if (startsWithWord(s, 0, "void")) {
    const rest = trimWhitespace(s.slice(4));
    return rest !== "" && isPureLiteralExpression(rest);
  }
  if (isDeadPureDeclaration(s)) return true;
  return isPureLiteralExpression(s);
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
  let s = trimWhitespace(raw);
  while (s.length >= 2 && s[0] === "(" && s[s.length - 1] === ")") {
    if (findMatching(s, 0, "(", ")") !== s.length - 1) break;
    s = trimWhitespace(s.slice(1, s.length - 1));
    if (s === "") return false;
  }
  if (s === "") return false;
  if (isSimpleOperand(s)) return true;
  // SequenceExpression: a comma expression is pure iff every operand is
  // pure (`(0,1)`, `0,1` — #1305, flagged by both catch judges). Commas
  // nested in brackets/parens/braces are not top-level here, so array,
  // object and call separators never reach this branch as one operand.
  const sequenceParts = splitTopLevel(s, ",");
  if (sequenceParts.length > 1) {
    return sequenceParts.every((part) => isPureLiteralExpression(part));
  }
  // `void <pure>` has no side effect and mirrors the void noop family
  // when wrapped in grouping parentheses (`() => (void 0)`, #1195).
  if (startsWithWord(s, 0, "void")) {
    const rest = trimWhitespace(s.slice(4));
    return rest !== "" && isPureLiteralExpression(rest);
  }
  const first = s[0] ?? "";
  // Prefix ++/-- are effectful updates, not repeated unary +/- signs.
  if ((first === "+" || first === "-") && s[1] === first) return false;
  if (first === "-" || first === "+" || first === "!" || first === "~") {
    const rest = trimWhitespace(s.slice(1));
    return rest !== "" && isPureLiteralExpression(rest);
  }
  if (first === "{") {
    const close = findMatching(s, 0, "{", "}");
    if (close !== s.length - 1) return false;
    return splitTopLevel(s.slice(1, close), ",").every((entry) => isPureObjectEntry(entry));
  }
  if (first === "[") {
    const close = findMatching(s, 0, "[", "]");
    if (close !== s.length - 1) return false;
    return splitTopLevel(s.slice(1, close), ",").every((entry) => {
      const part = trimWhitespace(entry);
      return part === "" || isPureLiteralExpression(part);
    });
  }
  return false;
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
    if (ch === "<") {
      if (text[i + 1] === "=") continue;
      depth += 1;
    } else if (ch === ">") {
      if (i > 0 && text[i - 1] === "=") continue;
      if (text[i + 1] === "=") continue;
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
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
    if (ch === ">") {
      if (i > 0 && text[i - 1] === "=") continue;
      if (text[i + 1] === "=") continue;
      depth += 1;
    } else if (ch === "<") {
      if (text[i + 1] === "=") continue;
      depth -= 1;
      if (depth === 0) return i;
    }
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
  let i = skipWhitespace(masked, start);
  for (;;) {
    let advanced = false;
    for (const kw of TYPE_PREFIX_KEYWORDS) {
      if (startsWithWord(masked, i, kw)) {
        i = skipWhitespace(masked, i + kw.length);
        advanced = true;
        break;
      }
    }
    if (advanced) continue;
    if (masked[i] === "|" || masked[i] === "&") {
      i = skipWhitespace(masked, i + 1);
      continue;
    }
    break;
  }
  if (i >= masked.length) return -1;
  const ch = masked[i] ?? "";
  if (ch === "<") {
    const close = findMatchingAngleForward(masked, i);
    if (close === -1) return -1;
    i = skipWhitespace(masked, close + 1);
    return skipTypeAt(masked, i, depth + 1);
  }
  if (ch === "(") {
    const close = findMatching(masked, i, "(", ")");
    if (close === -1) return -1;
    i = close + 1;
    const next = skipWhitespace(masked, i);
    if (masked[next] === "=" && masked[next + 1] === ">") {
      const ret = skipTypeAt(masked, next + 2, depth + 1);
      if (ret === -1) return -1;
      i = ret;
    }
    return skipTypeTail(masked, i, depth);
  }
  if (ch === "{") {
    const close = findMatching(masked, i, "{", "}");
    if (close === -1) return -1;
    return skipTypeTail(masked, close + 1, depth);
  }
  if (ch === "[") {
    const close = findMatching(masked, i, "[", "]");
    if (close === -1) return -1;
    return skipTypeTail(masked, close + 1, depth);
  }
  if (ch === "'" || ch === '"' || ch === "`") {
    let j = i + 1;
    while (j < masked.length && masked[j] !== ch) j += 1;
    if (j >= masked.length) return -1;
    return skipTypeTail(masked, j + 1, depth);
  }
  if (isDigit(ch) || (ch === "." && isDigit(masked[i + 1]))) {
    let j = i + 1;
    while (j < masked.length) {
      const c = masked[j] ?? "";
      if (isIdChar(c) || c === "." || ((c === "+" || c === "-") && (masked[j - 1] === "e" || masked[j - 1] === "E"))) {
        j += 1;
      } else {
        break;
      }
    }
    return skipTypeTail(masked, j, depth);
  }
  if (isIdStart(ch)) {
    let j = i + 1;
    while (isIdChar(masked[j])) j += 1;
    const firstWord = masked.slice(i, j);
    if (firstWord === "import") {
      const callOpen = skipWhitespace(masked, j);
      if (masked[callOpen] === "(") {
        const callClose = findMatching(masked, callOpen, "(", ")");
        if (callClose === -1) return -1;
        j = callClose + 1;
      }
    }
    for (;;) {
      const k = skipWhitespace(masked, j);
      if (masked[k] === "<") {
        const close = findMatchingAngleForward(masked, k);
        if (close === -1) return -1;
        j = close + 1;
        continue;
      }
      if (masked[k] === ".") {
        const m = skipWhitespace(masked, k + 1);
        if (isIdStart(masked[m])) {
          let e = m + 1;
          while (isIdChar(masked[e])) e += 1;
          j = e;
          continue;
        }
      }
      break;
    }
    return skipTypeTail(masked, j, depth);
  }
  return -1;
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
    const c = masked[i] ?? "";
    if (c === "[") {
      const close = findMatching(masked, i, "[", "]");
      if (close === -1) return -1;
      i = close + 1;
      continue;
    }
    if (c === "<") {
      const close = findMatchingAngleForward(masked, i);
      if (close === -1) return -1;
      i = close + 1;
      continue;
    }
    if (c === "|" || c === "&") {
      const next = skipTypeAt(masked, i + 1, depth + 1);
      if (next === -1) return -1;
      i = next;
      continue;
    }
    if (c === "=" && masked[i + 1] === ">") {
      const next = skipTypeAt(masked, i + 2, depth + 1);
      if (next === -1) return -1;
      i = next;
      continue;
    }
    if (startsWithWord(masked, i, "extends")) {
      const bound = skipTypeAt(masked, i + "extends".length, depth + 1);
      if (bound === -1) return -1;
      const q = skipWhitespace(masked, bound);
      if (masked[q] !== "?") {
        i = bound;
        continue;
      }
      const trueType = skipTypeAt(masked, q + 1, depth + 1);
      if (trueType === -1) return -1;
      const colon = skipWhitespace(masked, trueType);
      if (masked[colon] !== ":") {
        i = trueType;
        continue;
      }
      const falseType = skipTypeAt(masked, colon + 1, depth + 1);
      if (falseType === -1) return -1;
      i = falseType;
      continue;
    }
    return i;
  }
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
  let s = trimWhitespace(rawArg);
  // #775: redundant grouping parentheses around a handler (`p.catch((() => {}))`)
  // do not change the handler shape. Peel only when the matching `)` for the
  // first `(` is the exact last char, so arrow params `(e) => ...` stay intact.
  while (s.length >= 2 && s[0] === "(" && findMatching(s, 0, "(", ")") === s.length - 1) {
    const inner = trimWhitespace(s.slice(1, -1));
    if (inner === "") break;
    s = inner;
  }
  if (s === "") return false;
  if (startsWithWord(s, 0, "async")) {
    const rest = trimWhitespace(s.slice(5));
    if (rest !== "") s = rest;
  }
  if (startsWithWord(s, 0, "function")) {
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
  if (noopNames !== undefined && isSimpleIdentifierWord(s) && noopNames.has(s)) return true;
  const arrow = findTopLevelArrow(s);
  if (arrow === -1) return false;
  const rhs = trimWhitespace(s.slice(arrow + 2));
  if (rhs === "") return false;
  if (rhs[0] === "{") {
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
  let j = prevSignificantIndex(masked, arrowEqAt - 1);
  if (j < 0) return null;
  if (masked[j] === ")") {
    const open = findMatchingBackward(masked, j, "(", ")");
    if (open < 0) return null;
    const beforeParen = prevSignificantIndex(masked, open - 1);
    if (beforeParen >= 0 && masked[beforeParen] === ":") {
      // Could be a value-arrow's parenthesized return type
      // `(x): (() => void) => ...`, or a function/method return annotation
      // `f(): () => T` where the current `()` are the arrow's own params.
      const p = prevSignificantIndex(masked, beforeParen - 1);
      if (p >= 0 && masked[p] === ")") {
        const paramsOpen = findMatchingBackward(masked, p, "(", ")");
        if (paramsOpen >= 0 && !isDeclarationParamGroup(masked, paramsOpen)) {
          return { kind: "paren", open: paramsOpen, close: p, before: paramsOpen - 1 };
        }
      }
      return { kind: "paren", open, close: j, before: open - 1 };
    }
    return { kind: "paren", open, close: j, before: open - 1 };
  }
  let k = j;
  let guard = 0;
  const limit = Math.max(0, arrowEqAt - 512);
  while (k >= limit && guard < 128) {
    guard += 1;
    const ch = masked[k] ?? "";
    if (isWhitespace(ch)) {
      k -= 1;
      continue;
    }
    if (ch === ":") {
      const p = prevSignificantIndex(masked, k - 1);
      if (p >= 0 && masked[p] === ")") {
        const open = findMatchingBackward(masked, p, "(", ")");
        if (open >= 0) return { kind: "paren", open, close: p, before: open - 1 };
      }
      return null;
    }
    if (ch === ")") {
      const open = findMatchingBackward(masked, k, "(", ")");
      if (open < 0) return null;
      const beforeParen = prevSignificantIndex(masked, open - 1);
      if (beforeParen >= 0 && masked[beforeParen] === ":") {
        const p = prevSignificantIndex(masked, beforeParen - 1);
        if (p >= 0 && masked[p] === ")") {
          const paramsOpen = findMatchingBackward(masked, p, "(", ")");
          if (paramsOpen >= 0 && !isDeclarationParamGroup(masked, paramsOpen)) {
            return { kind: "paren", open: paramsOpen, close: p, before: paramsOpen - 1 };
          }
        }
        return { kind: "paren", open, close: k, before: open - 1 };
      }
      return { kind: "paren", open, close: k, before: open - 1 };
    }
    if (ch === ">") {
      if (k > 0 && masked[k - 1] === "=") return null;
      const open = findMatchingAngleBackward(masked, k);
      if (open < 0) return null;
      k = open - 1;
      continue;
    }
    if (ch === "]" || ch === "}") {
      const open = findMatchingBackward(masked, k, ch === "]" ? "[" : "{", ch);
      if (open < 0) return null;
      k = open - 1;
      continue;
    }
    if (isIdChar(ch)) {
      let start = k;
      while (start > 0 && isIdChar(masked[start - 1])) start -= 1;
      const word = masked.slice(start, k + 1);
      const before = prevSignificantIndex(masked, start - 1);
      if (before >= 0 && masked[before] === ".") {
        k = before - 1;
        continue;
      }
      if (before >= 0 && masked[before] === ":") {
        const p = prevSignificantIndex(masked, before - 1);
        if (p >= 0 && masked[p] === ")") {
          const open = findMatchingBackward(masked, p, "(", ")");
          if (open >= 0) return { kind: "paren", open, close: p, before: open - 1 };
        }
        return null;
      }
      if (k === j) {
        if (before < 0) return { kind: "ident", name: word, start, before: start - 1 };
        const bch = masked[before] ?? "";
        if (bch === "|" || bch === "&" || bch === "." || bch === ">" || bch === "]" || bch === "<") {
          k = before;
          continue;
        }
        if (isIdChar(bch)) {
          let ps = before;
          while (ps > 0 && isIdChar(masked[ps - 1])) ps -= 1;
          const pw = masked.slice(ps, before + 1);
          if (pw === "async") return { kind: "ident", name: word, start, before: start - 1 };
          k = ps - 1;
          continue;
        }
        return { kind: "ident", name: word, start, before: start - 1 };
      }
      k = start - 1;
      continue;
    }
    if (ch === "|" || ch === "&" || ch === ".") {
      k -= 1;
      continue;
    }
    return null;
  }
  return null;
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
    let p = i + 1;
    while (p < close) {
      p = skipWhitespace(text, p);
      if (p >= close) break;
      const c = text[p] ?? "";
      if (c === ",") {
        p += 1;
        continue;
      }
      if (text.startsWith("...", p)) {
        p = parseBindingPattern(text, p + 3, add, depth + 1);
        p = skipToPatternDelimiter(text, p, close);
        continue;
      }
      if (c === "[") {
        const computedClose = findMatching(text, p, "[", "]");
        if (computedClose === -1) break;
        p = skipWhitespace(text, computedClose + 1);
        if (text[p] === ":") p = parseBindingPattern(text, p + 1, add, depth + 1);
        p = skipToPatternDelimiter(text, p, close);
        continue;
      }
      let keyEnd;
      let key;
      if (c === "'" || c === '"' || c === "`") {
        let q = p + 1;
        while (q < close && text[q] !== c) q += 1;
        keyEnd = Math.min(q + 1, close);
        key = text.slice(p + 1, q);
      } else if (isDigit(c)) {
        let q = p + 1;
        while (q < close && (isDigit(text[q]) || text[q] === ".")) q += 1;
        keyEnd = q;
        key = text.slice(p, q);
      } else if (isIdStart(c)) {
        let q = p + 1;
        while (q < close && isIdChar(text[q])) q += 1;
        keyEnd = q;
        key = text.slice(p, q);
      } else {
        p += 1;
        continue;
      }
      p = skipWhitespace(text, keyEnd);
      if (text[p] === ":") {
        p = parseBindingPattern(text, p + 1, add, depth + 1);
      } else if (isSimpleIdentifierWord(key)) {
        add(key);
      }
      p = skipToPatternDelimiter(text, p, close);
    }
    return close + 1;
  }
  if (ch === "[") {
    const close = findMatching(text, i, "[", "]");
    if (close === -1) return i + 1;
    let p = i + 1;
    while (p < close) {
      p = skipWhitespace(text, p);
      if (p >= close) break;
      const c = text[p] ?? "";
      if (c === ",") {
        p += 1;
        continue;
      }
      p = parseBindingPattern(text, p, add, depth + 1);
      p = skipToPatternDelimiter(text, p, close);
      if (text[p] === ",") p += 1;
    }
    return close + 1;
  }
  return i;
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
    let part = trimWhitespace(rawPart);
    if (part === "") continue;
    for (;;) {
      let stripped = false;
      for (const mod of ["public", "private", "protected", "readonly", "override"]) {
        if (startsWithWord(part, 0, mod)) {
          part = trimWhitespace(part.slice(mod.length));
          stripped = true;
        }
      }
      if (part.startsWith("...")) {
        part = trimWhitespace(part.slice(3));
        stripped = true;
      }
      if (!stripped) break;
    }
    if (part === "") continue;
    let cut = part.length;
    let paren = 0;
    let bracket = 0;
    let brace = 0;
    for (let i = 0; i < part.length; i += 1) {
      const ch = part[i] ?? "";
      if (ch === "(") paren += 1;
      else if (ch === ")") paren = Math.max(0, paren - 1);
      else if (ch === "[") bracket += 1;
      else if (ch === "]") bracket = Math.max(0, bracket - 1);
      else if (ch === "{") brace += 1;
      else if (ch === "}") brace = Math.max(0, brace - 1);
      else if ((ch === ":" || ch === "=") && paren === 0 && bracket === 0 && brace === 0) {
        cut = i;
        break;
      }
    }
    const pattern = trimWhitespace(part.slice(0, cut));
    if (pattern === "") continue;
    parseBindingPattern(pattern, 0, add, 0);
  }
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
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  const limit = masked.length;
  while (i < limit) {
    const ch = masked[i] ?? "";
    if (ch === "'" || ch === '"' || ch === "`") {
      let j = i + 1;
      while (j < limit && masked[j] !== ch) j += 1;
      if (j >= limit) return { kind: "end", index: limit };
      i = j + 1;
      continue;
    }
    if (ch === "(") {
      paren += 1;
      i += 1;
      continue;
    }
    if (ch === ")") {
      if (paren === 0) return { kind: "end", index: i };
      paren -= 1;
      i += 1;
      continue;
    }
    if (ch === "[") {
      bracket += 1;
      i += 1;
      continue;
    }
    if (ch === "]") {
      if (bracket === 0) return { kind: "end", index: i };
      bracket -= 1;
      i += 1;
      continue;
    }
    if (ch === "{") {
      brace += 1;
      i += 1;
      continue;
    }
    if (ch === "}") {
      if (brace === 0) return { kind: "end", index: i };
      brace -= 1;
      i += 1;
      continue;
    }
    if (paren === 0 && bracket === 0 && brace === 0) {
      if (ch === ",") return { kind: "comma", index: i };
      if (ch === ";" || ch === "\n" || ch === "\r") {
        if (ch !== ";") {
          // A leading comma on the next line continues the same declaration
          // (`const a = 1\n, b = 2`); otherwise this is an ASI boundary.
          const next = skipWhitespace(masked, i + 1);
          if (masked[next] === ",") return { kind: "comma", index: next };
        }
        return { kind: "end", index: i };
      }
    }
    i += 1;
  }
  return { kind: "end", index: limit };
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
  // Variable declarations: all top-level comma-separated declarator
  // patterns after const/let/var (e.g. `const x = 1, h = ...;`).
  for (const kw of ["const", "let", "var"]) {
    let from = 0;
    for (;;) {
      const at = masked.indexOf(kw, from);
      if (at === -1) break;
      from = at + kw.length;
      if (isIdChar(masked[at - 1]) || isIdChar(masked[at + kw.length]) || masked[at - 1] === ".") continue;
      let cursor = skipWhitespace(masked, at + kw.length);
      for (let declarator = 0; declarator < 128; declarator += 1) {
        if (
          !isIdStart(masked[cursor]) &&
          masked[cursor] !== "{" &&
          masked[cursor] !== "[" &&
          !masked.startsWith("...", cursor)
        ) {
          break;
        }
        const afterPattern = parseBindingPattern(masked, cursor, add, 0);
        if (afterPattern <= cursor) break;
        let next = skipWhitespace(masked, afterPattern);
        if (masked[next] === "!" || masked[next] === "?") {
          const afterModifier = skipWhitespace(masked, next + 1);
          if (
            masked[afterModifier] === ":" ||
            masked[afterModifier] === "=" ||
            masked[afterModifier] === "," ||
            masked[afterModifier] === ";" ||
            masked[afterModifier] === ")"
          ) {
            next = afterModifier;
          }
        }
        if (masked[next] === ":") {
          const typeEnd = skipTypeAt(masked, next + 1);
          if (typeEnd === -1) break;
          next = skipWhitespace(masked, typeEnd);
        }
        if (startsWithWord(masked, next, "of") || startsWithWord(masked, next, "in")) break;
        if (masked[next] === "=" && masked[next + 1] !== ">" && masked[next + 1] !== "=") {
          const sep = skipDeclaratorInitializer(masked, next + 1);
          if (sep.kind === "comma") {
            cursor = skipWhitespace(masked, sep.index + 1);
            continue;
          }
          break;
        }
        if (masked[next] === ",") {
          cursor = skipWhitespace(masked, next + 1);
          continue;
        }
        break;
      }
    }
  }
  // Function declarations/expressions: name binding and parameters.
  let from = 0;
  for (;;) {
    const at = masked.indexOf("function", from);
    if (at === -1) break;
    from = at + "function".length;
    if (isIdChar(masked[at - 1]) || isIdChar(masked[at + "function".length])) continue;
    let i = skipWhitespace(masked, at + "function".length);
    if (masked[i] === "*") i = skipWhitespace(masked, i + 1);
    if (isIdStart(masked[i])) {
      let j = i + 1;
      while (isIdChar(masked[j])) j += 1;
      add(masked.slice(i, j));
      i = skipWhitespace(masked, j);
    }
    if (masked[i] !== "(") continue;
    const close = findMatching(masked, i, "(", ")");
    if (close === -1) continue;
    collectParamBindings(masked, i + 1, close, add);
  }
  // Class declarations/named class expressions: `class Name ...`.
  from = 0;
  for (;;) {
    const at = masked.indexOf("class", from);
    if (at === -1) break;
    from = at + "class".length;
    if (isIdChar(masked[at - 1]) || isIdChar(masked[at + "class".length]) || masked[at - 1] === ".") continue;
    const i = skipWhitespace(masked, at + "class".length);
    if (!isIdStart(masked[i])) continue;
    let j = i + 1;
    while (isIdChar(masked[j])) j += 1;
    const name = masked.slice(i, j);
    if (name !== "extends" && name !== "implements") add(name);
  }
  // TS enum/namespace/module declarations: `enum Name ...`, `namespace A.B ...`.
  for (const kw of ["enum", "namespace", "module"]) {
    from = 0;
    for (;;) {
      const at = masked.indexOf(kw, from);
      if (at === -1) break;
      from = at + kw.length;
      if (isIdChar(masked[at - 1]) || isIdChar(masked[at + kw.length]) || masked[at - 1] === ".") continue;
      const i = skipWhitespace(masked, at + kw.length);
      if (!isIdStart(masked[i])) continue;
      let j = i + 1;
      while (isIdChar(masked[j])) j += 1;
      add(masked.slice(i, j));
    }
  }
  // Arrow functions: parenthesized or single identifier params.
  from = 0;
  for (;;) {
    const at = masked.indexOf("=>", from);
    if (at === -1) break;
    from = at + 2;
    const params = locateArrowParams(masked, at);
    if (params === null) continue;
    if (params.kind === "paren") {
      collectParamBindings(masked, params.open + 1, params.close, add);
    } else {
      add(params.name);
    }
  }
  // Catch parameters: `catch (e)`.
  from = 0;
  for (;;) {
    const at = masked.indexOf("catch", from);
    if (at === -1) break;
    from = at + "catch".length;
    if (isIdChar(masked[at - 1]) || isIdChar(masked[at + "catch".length]) || masked[at - 1] === ".") continue;
    const i = skipWhitespace(masked, at + "catch".length);
    if (masked[i] !== "(") continue;
    const close = findMatching(masked, i, "(", ")");
    if (close === -1) continue;
    collectParamBindings(masked, i + 1, close, add);
  }
  // Method/function-like parameter lists `name(...) [: Return] {` (covers
  // class/object methods and also re-counts function declaration params;
  // duplicate counts only make a name more conservatively shadowed).
  from = 0;
  for (;;) {
    const at = masked.indexOf("(", from);
    if (at === -1) break;
    from = at + 1;
    const before = prevSignificantIndex(masked, at - 1);
    if (before < 0 || !isIdChar(masked[before])) continue;
    let start = before;
    while (start > 0 && isIdChar(masked[start - 1])) start -= 1;
    const word = masked.slice(start, before + 1);
    if (NON_METHOD_PAREN_WORDS.has(word)) continue;
    const close = findMatching(masked, at, "(", ")");
    if (close === -1) continue;
    let after = skipWhitespace(masked, close + 1);
    if (masked[after] === ":") {
      const typeEnd = skipTypeAt(masked, after + 1);
      if (typeEnd === -1) continue;
      after = skipWhitespace(masked, typeEnd);
    }
    if (masked[after] !== "{") continue;
    collectParamBindings(masked, at + 1, close, add);
  }
  return counts;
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
  /** @type {Set<string>} */
  const names = new Set();
  /** @type {Map<string, number>} */
  const noopCounts = new Map();
  /**
   * @param {string} name
   */
  const recordNoop = (name) => {
    names.add(name);
    noopCounts.set(name, (noopCounts.get(name) ?? 0) + 1);
  };
  // #669 CR: declaration identity is its source OFFSET, not its name —
  // two same-named noop declarations in separate scopes must each count
  // (the final binding filter compares against the whole-file binding
  // count), while fixpoint re-visits of one declaration must not.
  /** @type {Set<number>} */
  const recordedDeclOffsets = new Set();
  // CR #488: reassigned names are collected BEFORE any recording pass
  // (function declarations included) so a reassigned noop is never
  // recorded in the first place — final-loop exclusion alone left
  // `function h() {} h = realHandler` classified via the declaration pass.
  /** @type {Set<string>} */
  const reassignedNames = collectReassignedNames(masked);
  // Whole-file binding counts are needed BEFORE the function pass too
  // (#669 CR: wrapper bodies calling a shadowed name must not classify).
  const allBindingsEarly = collectBindingCounts(masked);
  // Function declarations: `function name(...) { ... }` (async allowed).
  // Bounded fixpoint passes (#666): a wrapper whose whole body only calls
  // an already-collected noop (`function outer() { inner(); }`) is itself
  // a noop on a later pass; a mutually/self-recursive pair never gets a
  // base empty body, so it stays unrecorded and the passes terminate.
  for (let pass = 0; pass < 8; pass += 1) {
    let grew = false;
    let from = 0;
    for (;;) {
      const at = masked.indexOf("function", from);
      if (at === -1) break;
      from = at + "function".length;
      if (isIdChar(masked[at - 1])) continue;
      let i = skipWhitespace(masked, at + "function".length);
      if (masked[i] === "*") i = skipWhitespace(masked, i + 1);
      if (!isIdStart(masked[i])) continue;
      let j = i;
      while (isIdChar(masked[j])) j += 1;
      const name = masked.slice(i, j);
      if (recordedDeclOffsets.has(at)) continue;
      j = skipWhitespace(masked, j);
      if (masked[j] !== "(") continue;
      const closeParen = findMatching(masked, j, "(", ")");
      if (closeParen === -1) continue;
      j = skipWhitespace(masked, closeParen + 1);
      if (masked[j] === ":") {
        // Return-type annotation: parse the complete type so an object type
        // literal (`: {}` / `: { ok: boolean }`) is not mistaken for the body.
        const typeEnd = skipTypeAt(masked, j + 1);
        if (typeEnd === -1) continue;
        j = skipWhitespace(masked, typeEnd);
      }
      if (masked[j] !== "{") continue;
      const closeBrace = findMatching(masked, j, "{", "}");
      if (closeBrace === -1) continue;
      // #669 CR: a function wrapper's body may only call a noop through
      // an UNAMBIGUOUS binding: if the callee name has any other lexical
      // binding in the file (parameter, second declaration, ...), the
      // call may resolve elsewhere — leave unclassified. The final
      // filter alone removed the source name but kept the wrapper.
      const bodyOk = isNoopBody(masked.slice(j + 1, closeBrace), names) && callCalleesUnambiguous(masked.slice(j + 1, closeBrace), names, allBindingsEarly);
      if (bodyOk && !reassignedNames.has(name)) {
        recordNoop(name);
        recordedDeclOffsets.add(at);
        grew = true;
      }
    }
    if (!grew) break;
  }
  // CR #488 (continued): the variable-declaration passes below consult the
  // same reassignedNames set at record time, so alias propagation never
  // records through a reassigned name.
  // CR #488 (alias/shadow): whole-file binding counts are needed BEFORE the
  // alias passes (a source name with != 1 binding may resolve elsewhere).
  const allBindings = allBindingsEarly;
  // Variable declarations, repeated so alias chains resolve (bounded).
  for (let pass = 0; pass < 8; pass += 1) {
    let grew = false;
    for (const kw of ["const", "let", "var"]) {
      let f = 0;
      for (;;) {
        const at = masked.indexOf(kw, f);
        if (at === -1) break;
        f = at + kw.length;
        if (isIdChar(masked[at - 1]) || isIdChar(masked[at + kw.length]) || masked[at - 1] === ".") continue;
        let i = skipWhitespace(masked, at + kw.length);
        if (!isIdStart(masked[i])) continue;
        let j = i;
        while (isIdChar(masked[j])) j += 1;
        const name = masked.slice(i, j);
        if (recordedDeclOffsets.has(at)) continue;
        j = skipWhitespace(masked, j);
        if (masked[j] === ":") {
          // Type annotation: skip to the top-level `=` of the initialiser.
          let dParen = 0;
          let dBracket = 0;
          let dBrace = 0;
          let found = -1;
          for (let k = j + 1; k < masked.length; k += 1) {
            const c = masked[k] ?? "";
            if (c === "(") dParen += 1;
            else if (c === ")") dParen = Math.max(0, dParen - 1);
            else if (c === "[") dBracket += 1;
            else if (c === "]") dBracket = Math.max(0, dBracket - 1);
            else if (c === "{") dBrace += 1;
            else if (c === "}") dBrace = Math.max(0, dBrace - 1);
            else if (c === "=" && dParen === 0 && dBracket === 0 && dBrace === 0 && masked[k + 1] !== "=" && masked[k + 1] !== ">") {
              found = k;
              break;
            } else if ((c === ";" || c === ",") && dParen === 0 && dBracket === 0 && dBrace === 0) break;
          }
          if (found === -1) continue;
          j = found;
        }
        if (masked[j] !== "=" || masked[j + 1] === "=" || masked[j + 1] === ">") continue;
        const initStart = skipWhitespace(masked, j + 1);
        // Initialiser end: first top-level `;` or `,` (or unmatched `}`).
        let paren = 0;
        let bracket = 0;
        let brace = 0;
        let end = masked.length;
        for (let k = initStart; k < masked.length; k += 1) {
          const c = masked[k] ?? "";
          if (c === "(") paren += 1;
          else if (c === ")") paren = Math.max(0, paren - 1);
          else if (c === "[") bracket += 1;
          else if (c === "]") bracket = Math.max(0, bracket - 1);
          else if (c === "{") brace += 1;
          else if (c === "}") {
            if (brace === 0) { end = k; break; }
            brace -= 1;
          } else if ((c === ";" || c === ",") && paren === 0 && bracket === 0 && brace === 0) {
            end = k;
            break;
          }
        }
        const init = masked.slice(initStart, end);
        // Redundant grouping around an identifier (`const h = (noop)`) must
        // go through the same source-binding checks as a bare identifier;
        // otherwise a shadowed parameter alias is classified as its noop.
        let trimmed = trimWhitespace(init);
        while (
          trimmed.length >= 2 &&
          trimmed[0] === "(" &&
          findMatching(trimmed, 0, "(", ")") === trimmed.length - 1
        ) {
          const inner = trimWhitespace(trimmed.slice(1, -1));
          if (inner === "") break;
          trimmed = inner;
        }
        // CR #488 (alias/shadow): an alias is only as noop as its SOURCE
        // binding. If the source name has any other lexical binding in the
        // file (parameter, second declaration, ...), the identifier here
        // may resolve to that other binding — leave unclassified. The
        // unshadowed case (exactly one binding, the noop itself) keeps
        // working. Reassigned sources are likewise excluded via
        // reassignedNames, checked in recordNoop and here.
        const sourceBindingCount = isSimpleIdentifierWord(trimmed) ? (allBindings.get(trimmed) ?? 0) : 0;
        const sourceIsUnshadowedNoop =
          isSimpleIdentifierWord(trimmed) &&
          names.has(trimmed) &&
          sourceBindingCount === 1 &&
          !reassignedNames.has(trimmed);
        // #666: a non-identifier initialiser that only calls an already
        // collected noop (`const h = () => swallow();`) is a noop too.
        // Bare-identifier initialisers keep the CR #488 source-binding
        // guard above instead of the names shortcut inside the handler
        // judge (which would bypass the shadow check).
        const initIsNoop = isSimpleIdentifierWord(trimmed)
          ? isNoopPromiseHandler(init)
          : isNoopPromiseHandler(init, names);
        // #669 CR: non-identifier initialisers propagating noop status
        // through a wrapper call require the callee binding to be
        // unambiguous (exactly one binding, unreassigned) — a wrapper
        // calling a shadowed/parameter name stays unclassified.
        const initCalleesOk = isSimpleIdentifierWord(trimmed) || !initIsNoop || callCalleesUnambiguous(init, names, allBindings);
        if (
          (initIsNoop || sourceIsUnshadowedNoop) &&
          initCalleesOk &&
          !reassignedNames.has(name)
        ) {
          recordNoop(name);
          recordedDeclOffsets.add(at);
          grew = true;
        }
      }
    }
    if (!grew) break;
  }
  if (names.size === 0) return names;
  const bindings = allBindings;
  /** @type {Set<string>} */
  const resolved = new Set();
  for (const name of names) {
    if ((noopCounts.get(name) ?? 0) >= (bindings.get(name) ?? 0)) resolved.add(name);
  }
  return resolved;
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
  // Same-file noop handler names (#280/#666), computed at most once per
  // file and only when a handler/catch that could reference them is
  // encountered. Not keyed on the `catch` spelling: `.then(ok, h)` and
  // bracketed forms need it too.
  /** @type {Set<string> | undefined} */
  let cachedNoopNames;
  const getNoopNames = () => {
    if (cachedNoopNames === undefined) cachedNoopNames = collectNoopHandlerNames(masked);
    return cachedNoopNames;
  };
  let from = 0;
  for (;;) {
    const at = masked.indexOf("catch", from);
    if (at === -1) break;
    from = at + "catch".length;
    if (isIdChar(masked[at - 1])) continue;
    if (!startsWithWord(masked, at, "catch")) continue;
    const prevAt = prevNonWhitespaceIndex(masked, at);
    const prev = prevAt >= 0 ? (masked[prevAt] ?? "") : "";
    if (prev === ".") {
      // Promise handler: `.catch(...)` / `?.catch(...)`. Whitespace and
      // masked comments between the dot and `catch` still form a member
      // access; a `...` spread dot does not (#775).
      const spread =
        prevAt >= 2 && masked[prevAt - 1] === "." && masked[prevAt - 2] === ".";
      if (!spread) {
        const parenAt = promiseCallParenAt(masked, at + "catch".length);
        if (parenAt !== -1 && callHasNoopHandler(masked, parenAt, 0, getNoopNames)) offsets.push(at);
      }
      continue;
    }
    let i = skipWhitespace(masked, at + "catch".length);
    if (masked[i] === "(") {
      const end = findMatching(masked, i, "(", ")");
      if (end === -1) continue;
      i = skipWhitespace(masked, end + 1);
    }
    if (masked[i] !== "{") continue;
    const close = findMatching(masked, i, "{", "}");
    if (close === -1) continue;
    const catchBody = masked.slice(i + 1, close);
    // A noop-call body always contains a call paren; only then is the
    // same-file name index needed (#666), so plain noop-operand bodies
    // never pay for the collect.
    const noopNames = catchBody.includes("(") ? getNoopNames() : undefined;
    if (isNoopBody(catchBody, noopNames)) offsets.push(at);
  }
  // Two-arg promise form (#450): `.then(onFulfilled, onRejected)` —
  // only the SECOND argument is a rejection handler. The first argument
  // is a fulfilment mapper (e.g. Promise.race tags) and is never judged.
  let tFrom = 0;
  for (;;) {
    const at = masked.indexOf("then", tFrom);
    if (at === -1) break;
    tFrom = at + "then".length;
    if (isIdChar(masked[at - 1])) continue;
    if (!startsWithWord(masked, at, "then")) continue;
    const prevAt = prevNonWhitespaceIndex(masked, at);
    if (prevAt < 0 || masked[prevAt] !== ".") continue;
    if (prevAt >= 2 && masked[prevAt - 1] === "." && masked[prevAt - 2] === ".") continue;
    const parenAt = promiseCallParenAt(masked, at + "then".length);
    if (parenAt !== -1 && callHasNoopHandler(masked, parenAt, 1, getNoopNames)) offsets.push(at);
  }
  // Bracketed promise forms: `p["catch"](() => {})`, `p["then"](ok, () => {})`,
  // including computed string-concat keys and optional calls (#775).
  let bFrom = 0;
  for (;;) {
    const at = masked.indexOf("[", bFrom);
    if (at === -1) break;
    bFrom = at + 1;
    const br =
      bracketString(original, masked, at) ?? bracketComputedString(original, masked, at);
    if (br === undefined || (br.content !== "catch" && br.content !== "then")) continue;
    const parenAt = promiseCallParenAt(masked, br.end);
    if (
      parenAt !== -1 &&
      callHasNoopHandler(masked, parenAt, br.content === "catch" ? 0 : 1, getNoopNames)
    ) {
      offsets.push(at);
    }
  }
  return offsets;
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
    if (ch === "'" || ch === '"') {
      const quote = ch;
      i += 1;
      while (i < limit) {
        const c = original[i] ?? "";
        if (c === "\\") {
          i += 2;
          continue;
        }
        if (c === quote) {
          i += 1;
          break;
        }
        if (c === "\n" || c === "\r") break;
        i += 1;
      }
      continue;
    }
    if (ch === "`") {
      const nestedEnd = skipTemplateLiteralRegion(original, i, limit, depth + 1);
      if (nestedEnd === -1) return -1;
      i = nestedEnd;
      continue;
    }
    if (ch === "/" && original[i + 1] === "/") {
      i += 2;
      while (i < limit && original[i] !== "\n" && original[i] !== "\r") i += 1;
      continue;
    }
    if (ch === "/" && original[i + 1] === "*") {
      i += 2;
      while (i < limit && !(original[i] === "*" && original[i + 1] === "/")) i += 1;
      if (i < limit) i += 2;
      continue;
    }
    if (ch === "{") {
      braceDepth += 1;
      i += 1;
      continue;
    }
    if (ch === "}") {
      braceDepth -= 1;
      if (braceDepth === 0) return i;
      i += 1;
      continue;
    }
    i += 1;
  }
  return -1;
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
      content += decodeStringEscapes(original.slice(segStart, i));
      if (content.length > MAX_BRACKET_STRING) return undefined;
      return { content, end: i + 1 };
    }
    if (ch === "$" && original[i + 1] === "{") {
      content += decodeStringEscapes(original.slice(segStart, i));
      if (content.length > MAX_BRACKET_STRING) return undefined;
      const exprStart = i + 2;
      const close = findTemplateInterpolationClose(original, exprStart, maxEnd, depth + 1);
      if (close === -1) return undefined;
      const expr = parseConstantStringExpression(original, masked, exprStart, close, depth + 1);
      if (expr === undefined || expr.end > close) return undefined;
      // The interpolation-closing `}` is blanked in masked alongside the
      // following template raw text, so verify only whitespace remains in
      // the explicit [end, close) range (comments are masked whitespace).
      for (let k = expr.end; k < close; k += 1) {
        if (!isWhitespace(masked[k])) return undefined;
      }
      content += expr.content;
      if (content.length > MAX_BRACKET_STRING) return undefined;
      i = close + 1;
      segStart = i;
      continue;
    }
    i += 1;
  }
  return undefined;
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
  for (let guard = 0; guard < 8; guard += 1) {
    const kwAt = skipWhitespace(masked, end);
    if (kwAt >= limit) break;
    let kwLength = 0;
    if (startsWithWord(masked, kwAt, "as")) kwLength = 2;
    else if (startsWithWord(masked, kwAt, "satisfies")) kwLength = 9;
    if (kwLength === 0) break;
    if (kwAt + kwLength > limit) return undefined;
    const typeStart = skipWhitespace(masked, kwAt + kwLength);
    if (kwLength === 2 && startsWithWord(masked, typeStart, "const")) {
      end = typeStart + "const".length;
      if (end > limit) return undefined;
      continue;
    }
    const typeEnd = skipTypeAt(masked, typeStart);
    if (typeEnd === -1 || typeEnd > limit) return undefined;
    end = typeEnd;
  }
  return { content, end };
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
    const ch = masked[j];
    if (ch === "?" && masked[j + 1] === ".") {
      const ident = readIdentifierAt(masked, skipWhitespace(masked, j + 2));
      if (ident === undefined) return j;
      i = ident.end;
      continue;
    }
    if (ch === ".") {
      const ident = readIdentifierAt(masked, skipWhitespace(masked, j + 1));
      if (ident === undefined) return j;
      i = ident.end;
      continue;
    }
    if (ch === "[") {
      const br = bracketString(original, masked, j) ?? bracketComputedString(original, masked, j);
      if (br === undefined) return j;
      i = br.end;
      continue;
    }
    return j;
  }
  return skipWhitespace(masked, i);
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
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let ternary = 0;
  for (let i = start; i < limit; i += 1) {
    const ch = masked[i] ?? "";
    if (isWhitespace(ch)) {
      if (
        (ch === "\n" || ch === "\r") &&
        paren === 0 &&
        bracket === 0 &&
        brace === 0 &&
        ternary === 0
      ) {
        // Allow a conditional or short-circuit expression to continue on
        // the next line (`const t = cond\n ? test\n : other`,
        // `const t = cond\n || test`); look ahead only within the bounded
        // scan and ignore optional chaining `?.` (#774/#801).
        let next = i + 1;
        while (next < limit && isWhitespace(masked[next])) next += 1;
        const nextCh = next < limit ? (masked[next] ?? "") : "";
        const shortCircuitContinuation =
          next < limit &&
          (((nextCh === "|" && masked[next + 1] === "|") ||
            (nextCh === "&" && masked[next + 1] === "&") ||
            (nextCh === "?" && masked[next + 1] === "?")) &&
            masked[next + 2] !== "=");
        const conditionalContinuation =
          next < limit &&
          (((nextCh === "?" &&
            masked[next + 1] !== "." &&
            masked[next + 1] !== "?" &&
            masked[next - 1] !== "?") ||
            nextCh === ":") ||
            shortCircuitContinuation);
        if (!conditionalContinuation) return i;
      }
      continue;
    }
    if (ch === "(") {
      paren += 1;
      continue;
    }
    if (ch === ")") {
      if (paren === 0 && bracket === 0 && brace === 0) return i;
      paren = Math.max(0, paren - 1);
      continue;
    }
    if (ch === "[") {
      bracket += 1;
      continue;
    }
    if (ch === "]") {
      if (paren === 0 && bracket === 0 && brace === 0) return i;
      bracket = Math.max(0, bracket - 1);
      continue;
    }
    if (ch === "{") {
      brace += 1;
      continue;
    }
    if (ch === "}") {
      if (paren === 0 && bracket === 0 && brace === 0) return i;
      brace = Math.max(0, brace - 1);
      continue;
    }
    if (paren !== 0 || bracket !== 0 || brace !== 0) continue;
    if (
      ch === "?" &&
      masked[i + 1] !== "." &&
      masked[i + 1] !== "?" &&
      masked[i - 1] !== "?"
    ) {
      ternary += 1;
      continue;
    }
    if (ch === ":" && ternary > 0) {
      ternary -= 1;
      continue;
    }
    if (ch === ";" || ch === ",") return i;
  }
  return limit;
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
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let qAt = -1;
  let ternary = 0;
  for (let i = lo; i < hi; i += 1) {
    const ch = masked[i] ?? "";
    if (ch === "(") {
      paren += 1;
      continue;
    }
    if (ch === ")") {
      paren = Math.max(0, paren - 1);
      continue;
    }
    if (ch === "[") {
      bracket += 1;
      continue;
    }
    if (ch === "]") {
      bracket = Math.max(0, bracket - 1);
      continue;
    }
    if (ch === "{") {
      brace += 1;
      continue;
    }
    if (ch === "}") {
      brace = Math.max(0, brace - 1);
      continue;
    }
    if (paren !== 0 || bracket !== 0 || brace !== 0) continue;
    if (ch === "?") {
      const next = masked[i + 1] ?? "";
      if (next === "." || next === "?") continue;
      if (masked[i - 1] === "?") continue;
      if (qAt === -1) qAt = i;
      ternary += 1;
      continue;
    }
    if (ch === ":" && ternary > 0) {
      ternary -= 1;
      if (ternary === 0) return { q: qAt, colon: i };
    }
  }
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
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  for (let i = lo; i < hi; i += 1) {
    const ch = masked[i] ?? "";
    if (ch === "(") {
      paren += 1;
      continue;
    }
    if (ch === ")") {
      paren = Math.max(0, paren - 1);
      continue;
    }
    if (ch === "[") {
      bracket += 1;
      continue;
    }
    if (ch === "]") {
      bracket = Math.max(0, bracket - 1);
      continue;
    }
    if (ch === "{") {
      brace += 1;
      continue;
    }
    if (ch === "}") {
      brace = Math.max(0, brace - 1);
      continue;
    }
    if (paren !== 0 || bracket !== 0 || brace !== 0) continue;
    const next = masked[i + 1] ?? "";
    const isLogical =
      (ch === "|" && next === "|") ||
      (ch === "&" && next === "&") ||
      (ch === "?" && next === "?");
    if (!isLogical) continue;
    if (masked[i + 2] === "=") continue;
    if (ch === "?" && masked[i - 1] === "?") continue;
    return { opStart: i, opEnd: i + 2 };
  }
  return undefined;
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
  let i = skipWhitespace(masked, start);
  let root = "";
  /** @type {string | undefined} */
  let firstSeg;
  if (masked[i] === "(") {
    const close = findMatching(masked, i, "(", ")");
    if (close === -1) return undefined;
    const inner = parseReferenceChain(original, masked, i + 1, depth + 1);
    if (inner === undefined) return undefined;
    if (skipWhitespace(masked, inner.end) !== close) return undefined;
    root = inner.root;
    firstSeg = inner.firstSeg;
    i = close + 1;
  } else {
    const id = readIdentifierAt(masked, i);
    if (id === undefined) return undefined;
    root = id.value;
    i = id.end;
  }
  for (let guard = 0; guard < 32; guard += 1) {
    const j = skipWhitespace(masked, i);
    const ch = masked[j] ?? "";
    if (ch === "?" && masked[j + 1] === ".") {
      const k = skipWhitespace(masked, j + 2);
      if (masked[k] === "[") {
        const br =
          bracketString(original, masked, k) ?? bracketComputedString(original, masked, k);
        if (br === undefined) return undefined;
        if (firstSeg === undefined) firstSeg = br.content;
        i = br.end;
        continue;
      }
      const id = readIdentifierAt(masked, k);
      if (id === undefined) return undefined;
      if (firstSeg === undefined) firstSeg = id.value;
      i = id.end;
      continue;
    }
    if (ch === ".") {
      const id = readIdentifierAt(masked, skipWhitespace(masked, j + 1));
      if (id === undefined) return undefined;
      if (firstSeg === undefined) firstSeg = id.value;
      i = id.end;
      continue;
    }
    if (ch === "[") {
      const br =
        bracketString(original, masked, j) ?? bracketComputedString(original, masked, j);
      if (br === undefined) return undefined;
      if (firstSeg === undefined) firstSeg = br.content;
      i = br.end;
      continue;
    }
    break;
  }
  // TypeScript assertion suffixes on alias RHS (`test as typeof test`,
  // `test satisfies T`) preserve the reference root and must be consumed
  // before the exact-end check; otherwise aliases are missed (#774 review).
  for (let guard = 0; guard < 8; guard += 1) {
    const kwAt = skipWhitespace(masked, i);
    let kwLength = 0;
    if (startsWithWord(masked, kwAt, "as")) kwLength = 2;
    else if (startsWithWord(masked, kwAt, "satisfies")) kwLength = 9;
    if (kwLength === 0) break;
    const typeStart = skipWhitespace(masked, kwAt + kwLength);
    if (kwLength === 2 && startsWithWord(masked, typeStart, "const")) {
      i = typeStart + "const".length;
      continue;
    }
    const typeEnd = skipTypeAt(masked, typeStart);
    if (typeEnd === -1) return undefined;
    i = typeEnd;
  }
  const next = skipWhitespace(masked, i);
  if (masked[next] === "(") return undefined;
  return { root, firstSeg, end: i };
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
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let lastSig = "";
  let i = start;
  while (i < masked.length) {
    const ch = masked[i] ?? "";
    if (ch === "(") paren += 1;
    else if (ch === ")") {
      if (paren === 0) break;
      paren -= 1;
    } else if (ch === "[") bracket += 1;
    else if (ch === "]") {
      if (bracket === 0) break;
      bracket -= 1;
    } else if (ch === "{") brace += 1;
    else if (ch === "}") {
      if (brace === 0) break;
      brace -= 1;
    } else if ((ch === "," || ch === ";") && paren === 0 && bracket === 0 && brace === 0) break;
    else if (
      (ch === "\n" || ch === "\r") && paren === 0 && bracket === 0 && brace === 0 &&
      isArrowBodyAsiBoundary(masked, i, lastSig)
    ) {
      break;
    }
    if (!isWhitespace(ch)) lastSig = ch;
    i += 1;
  }
  return i;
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
      const openChar = ch === ")" ? "(" : ch === "]" ? "[" : "{";
      const closeChar = ch === ")" ? ")" : ch === "]" ? "]" : "}";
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
  if (opener === null || opener.ch !== "(") return null;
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
  let isExpression = false;
  const before = prevSignificantIndex(masked, kwAt - 1);
  if (before >= 0) {
    const beforeCh = masked[before] ?? "";
    if ("=(:,[!&|?+-*/%<>".includes(beforeCh)) {
      isExpression = true;
    } else if (isIdChar(beforeCh)) {
      let wordStart = before;
      while (wordStart > 0 && isIdChar(masked[wordStart - 1])) wordStart -= 1;
      const word = masked.slice(wordStart, before + 1);
      if (word === "async") {
        const beforeAsync = prevSignificantIndex(masked, wordStart - 1);
        isExpression =
          beforeAsync >= 0 && "=(:,[!&|?+-*/%<>".includes(masked[beforeAsync] ?? "");
      } else if (
        word === "return" || word === "typeof" || word === "await" || word === "yield" ||
        word === "case" || word === "in" || word === "of" || word === "instanceof"
      ) {
        isExpression = true;
      }
    }
  }
  if (!isExpression) return innermostEnclosingBraceRange(masked, kwAt);
  if (kw === "function") {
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
  if (kw === "class") {
    let paren = 0;
    let bracket = 0;
    for (let i = kwAt + "class".length; i < masked.length; i += 1) {
      const ch = masked[i] ?? "";
      if (ch === "(") paren += 1;
      else if (ch === ")") paren -= 1;
      else if (ch === "[") bracket += 1;
      else if (ch === "]") bracket -= 1;
      else if (ch === "{" && paren === 0 && bracket === 0) {
        const close = findMatching(masked, i, "{", "}");
        return [kwAt, close === -1 ? masked.length : close + 1];
      } else if (ch === ";" && paren === 0 && bracket === 0) break;
    }
  }
  return innermostEnclosingBraceRange(masked, kwAt);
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
  // Function declarations/expressions: parameter lists and their bodies.
  let from = 0;
  for (;;) {
    const at = masked.indexOf("function", from);
    if (at === -1) break;
    from = at + "function".length;
    if (isIdChar(masked[at - 1]) || isIdChar(masked[at + "function".length])) continue;
    let i = skipWhitespace(masked, at + "function".length);
    if (masked[i] === "*") i = skipWhitespace(masked, i + 1);
    if (isIdStart(masked[i])) {
      let j = i + 1;
      while (isIdChar(masked[j])) j += 1;
      i = skipWhitespace(masked, j);
    }
    if (masked[i] !== "(") continue;
    const close = findMatching(masked, i, "(", ")");
    if (close === -1) continue;
    if (paramListBindsRequire(masked, i, close)) scopes.push([i, bodyEndAfterParamList(masked, close)]);
  }
  // Arrow functions: parenthesized or single-identifier parameters.
  from = 0;
  for (;;) {
    const at = masked.indexOf("=>", from);
    if (at === -1) break;
    from = at + 2;
    const params = locateArrowParams(masked, at);
    if (params === null) continue;
    let binds = false;
    let start = 0;
    if (params.kind === "paren") {
      start = params.open;
      binds = paramListBindsRequire(masked, params.open, params.close);
    } else {
      start = params.start;
      binds = params.name === "require";
    }
    if (!binds) continue;
    const bodyStart = skipWhitespace(masked, at + 2);
    let end = arrowExpressionBodyEnd(masked, bodyStart);
    if (masked[bodyStart] === "{") {
      const close = findMatching(masked, bodyStart, "{", "}");
      end = close === -1 ? masked.length : close + 1;
    }
    scopes.push([start, end]);
  }
  // Method/constructor parameter lists `name(require) [: Return] { ... }`.
  from = 0;
  for (;;) {
    const at = masked.indexOf("(", from);
    if (at === -1) break;
    from = at + 1;
    const before = prevSignificantIndex(masked, at - 1);
    if (before < 0 || !isIdChar(masked[before])) continue;
    let wordStart = before;
    while (wordStart > 0 && isIdChar(masked[wordStart - 1])) wordStart -= 1;
    const word = masked.slice(wordStart, before + 1);
    if (NON_METHOD_PAREN_WORDS.has(word)) continue;
    const close = findMatching(masked, at, "(", ")");
    if (close === -1) continue;
    if (paramListBindsRequire(masked, at, close)) scopes.push([at, bodyEndAfterParamList(masked, close)]);
  }
  // Catch parameters: `catch (require) { ... }`.
  from = 0;
  for (;;) {
    const at = masked.indexOf("catch", from);
    if (at === -1) break;
    from = at + "catch".length;
    if (isIdChar(masked[at - 1]) || isIdChar(masked[at + "catch".length]) || masked[at - 1] === ".") continue;
    const i = skipWhitespace(masked, at + "catch".length);
    if (masked[i] !== "(") continue;
    const close = findMatching(masked, i, "(", ")");
    if (close === -1) continue;
    if (paramListBindsRequire(masked, i, close)) scopes.push([i, bodyEndAfterParamList(masked, close)]);
  }
  // Variable declarations binding `require` (incl. destructuring).
  for (const kw of ["const", "let", "var"]) {
    let kwFrom = 0;
    for (;;) {
      const at = masked.indexOf(kw, kwFrom);
      if (at === -1) break;
      kwFrom = at + kw.length;
      if (isIdChar(masked[at - 1]) || isIdChar(masked[at + kw.length]) || masked[at - 1] === ".") continue;
      let cursor = skipWhitespace(masked, at + kw.length);
      for (let declarator = 0; declarator < 128; declarator += 1) {
        if (
          !isIdStart(masked[cursor]) &&
          masked[cursor] !== "{" &&
          masked[cursor] !== "[" &&
          !masked.startsWith("...", cursor)
        ) {
          break;
        }
        let binds = false;
        const afterPattern = parseBindingPattern(masked, cursor, (name) => {
          if (name === "require") binds = true;
        }, 0);
        if (binds) {
          const forRange = kw === "var" ? null : forHeaderScopeRange(masked, at);
          scopes.push(forRange ?? innermostEnclosingBraceRange(masked, at));
        }
        if (afterPattern <= cursor) break;
        let next = skipWhitespace(masked, afterPattern);
        if (masked[next] === "!" || masked[next] === "?") {
          const afterModifier = skipWhitespace(masked, next + 1);
          if (
            masked[afterModifier] === ":" ||
            masked[afterModifier] === "=" ||
            masked[afterModifier] === "," ||
            masked[afterModifier] === ";" ||
            masked[afterModifier] === ")"
          ) {
            next = afterModifier;
          }
        }
        if (masked[next] === ":") {
          const typeEnd = skipTypeAt(masked, next + 1);
          if (typeEnd === -1) break;
          next = skipWhitespace(masked, typeEnd);
        }
        if (startsWithWord(masked, next, "of") || startsWithWord(masked, next, "in")) break;
        if (masked[next] === "=" && masked[next + 1] !== ">" && masked[next + 1] !== "=") {
          const sep = skipDeclaratorInitializer(masked, next + 1);
          if (sep.kind === "comma") {
            cursor = skipWhitespace(masked, sep.index + 1);
            continue;
          }
          break;
        }
        if (masked[next] === ",") {
          cursor = skipWhitespace(masked, next + 1);
          continue;
        }
        break;
      }
    }
  }
  // Function/class/enum/namespace/module declarations named `require`.
  for (const kw of ["function", "class", "enum", "namespace", "module"]) {
    let kwFrom = 0;
    for (;;) {
      const at = masked.indexOf(kw, kwFrom);
      if (at === -1) break;
      kwFrom = at + kw.length;
      if (isIdChar(masked[at - 1]) || isIdChar(masked[at + kw.length]) || masked[at - 1] === ".") continue;
      let i = skipWhitespace(masked, at + kw.length);
      if (kw === "function" && masked[i] === "*") i = skipWhitespace(masked, i + 1);
      if (!isIdStart(masked[i])) continue;
      let j = i + 1;
      while (isIdChar(masked[j])) j += 1;
      const name = masked.slice(i, j);
      if (name === "require") {
        scopes.push(namedDeclarationScopeRange(masked, at, kw));
      }
    }
  }
  return scopes;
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
  if (startsWithWord(masked, i, "await")) {
    i = skipWhitespace(masked, i + "await".length);
    if (i >= limit) return undefined;
  }
  if (masked[i] === "(") {
    const close = findMatching(masked, i, "(", ")");
    if (close === -1 || close >= limit) return undefined;
    const inner = parseModuleCallAt(original, masked, i + 1, close, depth + 1);
    if (inner === undefined || inner.end !== close) return undefined;
    return { specifier: inner.specifier, end: close + 1 };
  }
  const isImport = startsWithWord(masked, i, "import");
  // A locally bound/shadowed `require` (parameter or declaration) is not
  // the CommonJS loader, so its calls are not module imports.
  const isRequire = !isImport && startsWithWord(masked, i, "require") && !isLocallyBoundRequire(masked, i);
  if (!isImport && !isRequire) return undefined;
  i = skipWhitespace(masked, i + (isImport ? "import".length : "require".length));
  if (i >= limit || masked[i] !== "(") return undefined;
  const close = findMatching(masked, i, "(", ")");
  if (close === -1 || close >= limit) return undefined;
  const argStart = skipWhitespace(masked, i + 1);
  const lit = parseSimpleStringAt(original, masked, argStart);
  if (lit === undefined || lit.end > close) return undefined;
  const after = skipWhitespace(masked, lit.end);
  if (after !== close) {
    if (after >= close || masked[after] !== ",") return undefined;
    if (skipWhitespace(masked, after + 1) !== close) return undefined;
  }
  return { specifier: lit.content, end: close + 1 };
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
    if (inner !== undefined && inner.end === close) {
      return { specifier: inner.specifier, end: close + 1 };
    }
    const nested = parseModuleHeadAt(original, masked, i + 1, close);
    if (nested !== undefined && nested.end === close) {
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
  let lo = skipWhitespace(masked, start);
  let hi = limit;
  while (hi > lo && isWhitespace(masked[hi - 1])) hi -= 1;
  if (lo >= hi) return undefined;
  if (masked[lo] === "(" && findMatching(masked, lo, "(", ")") === hi - 1) {
    return parseModuleExpressionChain(original, masked, lo + 1, hi - 1, depth + 1);
  }
  const head = parseModuleHeadAt(original, masked, lo, hi);
  if (head === undefined) return undefined;
  let i = head.end;
  /** @type {string[]} */
  const segments = [];
  for (let guard = 0; guard < 32; guard += 1) {
    i = skipWhitespace(masked, i);
    if (i >= hi) break;
    const ch = masked[i] ?? "";
    if (ch === "?" && masked[i + 1] === ".") {
      const id = readIdentifierAt(masked, skipWhitespace(masked, i + 2));
      if (id === undefined || id.end > hi) return undefined;
      segments.push(id.value);
      i = id.end;
      continue;
    }
    if (ch === ".") {
      const id = readIdentifierAt(masked, skipWhitespace(masked, i + 1));
      if (id === undefined || id.end > hi) return undefined;
      segments.push(id.value);
      i = id.end;
      continue;
    }
    if (ch === "[") {
      const br = bracketString(original, masked, i);
      if (br === undefined || br.end > hi) return undefined;
      segments.push(br.content);
      i = br.end;
      continue;
    }
    break;
  }
  for (let guard = 0; guard < 8; guard += 1) {
    i = skipWhitespace(masked, i);
    if (i >= hi) break;
    let kwLength = 0;
    if (startsWithWord(masked, i, "as")) kwLength = 2;
    else if (startsWithWord(masked, i, "satisfies")) kwLength = 9;
    if (kwLength === 0) break;
    if (i + kwLength > hi) return undefined;
    const typeStart = skipWhitespace(masked, i + kwLength);
    if (kwLength === 2 && startsWithWord(masked, typeStart, "const")) {
      i = typeStart + "const".length;
      if (i > hi) return undefined;
      continue;
    }
    const typeEnd = skipTypeAt(masked, typeStart);
    if (typeEnd === -1 || typeEnd > hi) return undefined;
    i = typeEnd;
  }
  if (skipWhitespace(masked, i) !== hi) return undefined;
  return { specifier: head.specifier, segments };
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
  let lo = skipWhitespace(masked, start);
  let hi = limit;
  while (hi > lo && isWhitespace(masked[hi - 1])) hi -= 1;
  if (lo >= hi) return undefined;
  if (masked[lo] === "(" && findMatching(masked, lo, "(", ")") === hi - 1) {
    return parseAliasValue(original, masked, lo + 1, hi - 1, depth + 1);
  }
  const ternary = findAliasTernary(masked, lo, hi);
  if (ternary !== undefined) {
    const left = parseAliasValue(original, masked, ternary.q + 1, ternary.colon, depth + 1);
    const right = parseAliasValue(original, masked, ternary.colon + 1, hi, depth + 1);
    if (left === undefined && right === undefined) return undefined;
    /** @type {Array<{ root: string, firstSeg: string | undefined }>} */
    const refs = [];
    if (left !== undefined) refs.push(...left.refs);
    if (right !== undefined) refs.push(...right.refs);
    /** @type {Array<{ specifier: string, segments: string[] }>} */
    const moduleRefs = [];
    if (left !== undefined) moduleRefs.push(...left.moduleRefs);
    if (right !== undefined) moduleRefs.push(...right.moduleRefs);
    return {
      refs,
      moduleRefs,
      namespace:
        (left !== undefined && left.namespace) || (right !== undefined && right.namespace),
    };
  }
  const logical = findAliasLogical(masked, lo, hi);
  if (logical !== undefined) {
    const left = parseAliasValue(original, masked, lo, logical.opStart, depth + 1);
    const right = parseAliasValue(original, masked, logical.opEnd, hi, depth + 1);
    if (left === undefined && right === undefined) return undefined;
    /** @type {Array<{ root: string, firstSeg: string | undefined }>} */
    const refs = [];
    if (left !== undefined) refs.push(...left.refs);
    if (right !== undefined) refs.push(...right.refs);
    /** @type {Array<{ specifier: string, segments: string[] }>} */
    const moduleRefs = [];
    if (left !== undefined) moduleRefs.push(...left.moduleRefs);
    if (right !== undefined) moduleRefs.push(...right.moduleRefs);
    return {
      refs,
      moduleRefs,
      namespace:
        (left !== undefined && left.namespace) || (right !== undefined && right.namespace),
    };
  }
  const moduleExpr = parseModuleExpressionChain(original, masked, lo, hi, depth);
  if (moduleExpr !== undefined) {
    if (moduleExpr.segments.length === 0) {
      return {
        refs: [],
        moduleRefs: [],
        namespace: isTestModuleSpecifier(moduleExpr.specifier),
      };
    }
    return {
      refs: [],
      moduleRefs: isTestModuleSpecifier(moduleExpr.specifier) ? [moduleExpr] : [],
      namespace: false,
    };
  }
  const chain = parseReferenceChain(original, masked, lo, depth);
  if (chain === undefined) return undefined;
  if (chain.end !== hi) return undefined;
  return {
    refs: [{ root: chain.root, firstSeg: chain.firstSeg }],
    moduleRefs: [],
    namespace: false,
  };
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
    /** @type {string | undefined} */
    let key;
    let afterKey;
    if (ch === "[") {
      const br = bracketString(original, masked, i);
      if (br === undefined) {
        i = skipPatternEntry(masked, i, close);
        continue;
      }
      key = br.content;
      afterKey = br.end;
    } else if (ch === "'" || ch === '"' || ch === "`") {
      const lit = parseConstantStringExpression(original, masked, i, close, 0);
      if (lit === undefined) {
        i = skipPatternEntry(masked, i, close);
        continue;
      }
      key = lit.content;
      afterKey = lit.end;
    } else {
      const id = readIdentifierAt(masked, i);
      if (id === undefined) {
        i = skipPatternEntry(masked, i, close);
        continue;
      }
      key = id.value;
      afterKey = id.end;
    }
    const entryEnd = skipPatternEntry(masked, afterKey, close);
    let local = key;
    const colonAt = skipWhitespace(masked, afterKey);
    if (colonAt < close && masked[colonAt] === ":") {
      const target = readIdentifierAt(masked, skipWhitespace(masked, colonAt + 1));
      if (target === undefined) {
        i = entryEnd;
        continue;
      }
      local = target.value;
    }
    entries.push({ key, local });
    i = entryEnd;
  }
  return entries;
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
    let i = skipWhitespace(masked, close + 1);
    if (masked[i] === ":") {
      let j = i + 1;
      let depth = 0;
      let found = -1;
      while (j < masked.length && j - close < 4096) {
        const c = masked[j];
        if (c === "{" || c === "[" || c === "(" || c === "<") depth += 1;
        else if (c === "}" || c === "]" || c === ")" || c === ">") {
          if (depth === 0) break;
          depth -= 1;
        } else if (depth === 0 && c === "=") {
          found = j;
          break;
        } else if (depth === 0 && (c === ";" || c === ",")) break;
        j += 1;
      }
      if (found === -1) continue;
      i = found;
    }
    if (masked[i] !== "=" || masked[i + 1] === "=" || masked[i + 1] === ">") continue;
    const rhsStart = skipWhitespace(masked, i + 1);
    const rhsEnd = findRhsExprEnd(masked, rhsStart);
    const parsed = parseAliasValue(original, masked, rhsStart, rhsEnd, 0);
    if (parsed === undefined) continue;
    if (parsed.refs.length === 0 && parsed.moduleRefs.length === 0 && !parsed.namespace) continue;
    list.push({ open, close, parsed });
  }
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
  // Import bindings from test-runner modules.
  let from = 0;
  for (;;) {
    const at = masked.indexOf("import", from);
    if (at === -1) break;
    from = at + "import".length;
    if (isIdChar(masked[at - 1]) || isIdChar(masked[at + "import".length])) continue;
    let quoteAt = -1;
    const limit = Math.min(masked.length, at + 1024);
    for (let j = at + "import".length; j < limit; j += 1) {
      const c = masked[j];
      if (c === ";" || c === "(") break;
      if (c === "'" || c === '"') {
        quoteAt = j;
        break;
      }
    }
    if (quoteAt === -1) continue;
    const lit = parseSimpleStringAt(original, masked, quoteAt);
    if (lit === undefined || !isTestModuleSpecifier(lit.content)) continue;
    const seg = masked.slice(at + "import".length, quoteAt);
    const starAt = seg.indexOf("*");
    if (starAt >= 0) {
      const asWord = readIdentifierAt(seg, skipWhitespace(seg, starAt + 1));
      if (asWord !== undefined && asWord.value === "as") {
        const ns = readIdentifierAt(seg, skipWhitespace(seg, asWord.end));
        if (ns !== undefined) namespaces.add(ns.value);
      }
    }
    const braceOpen = seg.indexOf("{");
    const braceClose = seg.lastIndexOf("}");
    if (braceOpen >= 0 && braceClose > braceOpen) {
      for (const entry of seg.slice(braceOpen + 1, braceClose).split(",")) {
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
        if (orig !== undefined && local !== undefined) {
          if (TEST_RECEIVER_WORDS.has(orig)) names.add(local);
          else if (SKIPPED_CALLABLE_WORDS.has(orig)) skipped.add(local);
        }
      }
    }
    // Default import: first binding word before `{`/`*`.
    const headEnd = braceOpen >= 0 ? braceOpen : starAt >= 0 ? starAt : seg.length;
    const headFirst = readIdentifierAt(seg, skipWhitespace(seg, 0));
    if (headFirst !== undefined && headFirst.value !== "type" && headFirst.end <= headEnd) {
      names.add(headFirst.value);
    }
  }
  // Simple assignment aliases, grouping parentheses, conditional branches,
  // dynamic test-runner imports and require()/module member chains
  // (#774/#764/#1194).
  /** @type {Array<{ lhs: string, refs: Array<{ root: string, firstSeg: string | undefined }>, moduleRefs: Array<{ specifier: string, segments: string[] }>, namespace: boolean }>} */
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
    const prevAt = prevNonWhitespaceIndex(masked, wordStart);
    if (prevAt >= 0 && masked[prevAt] === ".") continue;
    const eq = skipWhitespace(masked, word.end);
    if (masked[eq] !== "=" || masked[eq + 1] === "=" || masked[eq + 1] === ">") continue;
    if (eq > 0 && "=<>!+-*/%&|^".includes(masked[eq - 1] ?? "")) continue;
    const rhsStart = skipWhitespace(masked, eq + 1);
    const rhsEnd = findRhsExprEnd(masked, rhsStart);
    const parsed = parseAliasValue(original, masked, rhsStart, rhsEnd, 0);
    if (parsed === undefined) continue;
    if (parsed.refs.length === 0 && parsed.moduleRefs.length === 0 && !parsed.namespace) continue;
    bindings.push({
      lhs: word.value,
      refs: parsed.refs,
      moduleRefs: parsed.moduleRefs,
      namespace: parsed.namespace,
    });
  }
  // Destructured namespace bindings (`const { test: t } = require(...)`,
  // `const { xit: f } = bt`, `const { test: t } = await import("bun:test")`)
  // and destructured test-receiver aliases (#1194).
  const destructured = collectDestructuredAssignments(original, masked).map((item) => ({
    parsed: item.parsed,
    entries: destructuredPatternBindings(original, masked, item.open, item.close),
  }));
  let changed = true;
  for (let pass = 0; changed && pass < 64; pass += 1) {
    changed = false;
    for (const binding of bindings) {
      if (binding.namespace && !namespaces.has(binding.lhs)) {
        namespaces.add(binding.lhs);
        changed = true;
      }
      for (const ref of binding.refs) {
        if (
          !names.has(binding.lhs) &&
          (names.has(ref.root) ||
            (namespaces.has(ref.root) &&
              ref.firstSeg !== undefined &&
              TEST_RECEIVER_WORDS.has(ref.firstSeg)))
        ) {
          names.add(binding.lhs);
          changed = true;
        }
        if (
          !skipped.has(binding.lhs) &&
          (skipped.has(ref.root) ||
            (namespaces.has(ref.root) &&
              ref.firstSeg !== undefined &&
              SKIPPED_CALLABLE_WORDS.has(ref.firstSeg)))
        ) {
          skipped.add(binding.lhs);
          changed = true;
        }
      }
      for (const modRef of binding.moduleRefs) {
        if (!isTestModuleSpecifier(modRef.specifier)) continue;
        const first = modRef.segments[0];
        if (modRef.segments.length !== 1 || first === undefined) continue;
        if (TEST_RECEIVER_WORDS.has(first) && !names.has(binding.lhs)) {
          names.add(binding.lhs);
          changed = true;
        }
        if (SKIPPED_CALLABLE_WORDS.has(first) && !skipped.has(binding.lhs)) {
          skipped.add(binding.lhs);
          changed = true;
        }
      }
    }
    for (const item of destructured) {
      if (item.entries.length === 0) continue;
      const wholeNamespace =
        item.parsed.namespace ||
        item.parsed.refs.some(
          (ref) => ref.firstSeg === undefined && namespaces.has(ref.root),
        );
      if (!wholeNamespace) continue;
      for (const entry of item.entries) {
        if (TEST_RECEIVER_WORDS.has(entry.key) && !names.has(entry.local)) {
          names.add(entry.local);
          changed = true;
        }
        if (SKIPPED_CALLABLE_WORDS.has(entry.key) && !skipped.has(entry.local)) {
          skipped.add(entry.local);
          changed = true;
        }
      }
    }
  }
  return { names, namespaces, skipped };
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
  let pos = accessPos;
  /** @type {string | undefined} */
  let root;
  let rootStart = -1;
  for (let guard = 0; guard < 32; guard += 1) {
    const at = prevNonWhitespaceIndex(masked, pos);
    if (at < 0) return undefined;
    const ch = masked[at];
    if (ch === ".") {
      pos = at;
      continue;
    }
    if (ch === "?") {
      pos = at;
      continue;
    }
    if (ch === "]") {
      const open = findMatchingBackward(masked, at, "[", "]");
      if (open < 0) return undefined;
      // #669 CR: decode a static bracket member (`bt["test"]`) so the
      // namespace check sees "test"; dynamic keys stay null (unknown).
      const br = bracketString(original, masked, open) ?? bracketComputedString(original, masked, open);
      segments.unshift(br === undefined ? null : br.content);
      pos = open;
      continue;
    }
    if (ch === ")") {
      // Grouping parentheses around a receiver are transparent:
      // `(test).only`, `((test)).only`, `(bt.test).only` (#774).
      // Reject call results (`makeTest().only`, `wrap(test).only`) when
      // the char before the matching `(` can end a call/expression.
      const open = findMatchingBackward(masked, at, "(", ")");
      if (open < 0) return undefined;
      const beforeOpenAt = prevNonWhitespaceIndex(masked, open);
      if (beforeOpenAt >= 0) {
        const beforeOpen = masked[beforeOpenAt] ?? "";
        if (isIdChar(beforeOpen) || beforeOpen === "\\") {
          const beforeWord = wordEndingAt(masked, beforeOpenAt + 1);
          const wordPrefixAt =
            beforeWord === undefined ? -1 : prevNonWhitespaceIndex(masked, beforeWord.start);
          const afterPropertyDot =
            wordPrefixAt >= 0 && masked[wordPrefixAt] === ".";
          if (
            beforeWord === undefined ||
            afterPropertyDot ||
            !NON_CALLEE_RECEIVER_KEYWORDS.has(beforeWord.value)
          ) {
            return undefined;
          }
        } else if (
          beforeOpen === ")" ||
          beforeOpen === "]" ||
          beforeOpen === "}" ||
          beforeOpen === "'" ||
          beforeOpen === '"' ||
          beforeOpen === "`"
        ) {
          return undefined;
        }
      }
      // #1194: a grouped dynamic import / require expression is a module
      // namespace receiver, e.g. `(await import("bun:test")).test.only`.
      const mod = parseModuleExpressionChain(original, masked, open, at + 1, 0);
      if (mod !== undefined) {
        if (!isTestModuleSpecifier(mod.specifier)) return undefined;
        const combined = [...mod.segments, ...segments];
        const first = combined[0];
        if (first !== undefined && first !== null && TEST_RECEIVER_WORDS.has(first)) {
          return { start: open };
        }
        return undefined;
      }
      pos = at;
      continue;
    }
    if (!isIdChar(ch) && ch !== "\\") return undefined;
    const word = wordEndingAt(masked, at + 1);
    if (word === undefined) return undefined;
    const before = prevNonWhitespaceIndex(masked, word.start);
    if (before >= 0 && masked[before] === ".") {
      segments.unshift(word.value);
      let cursor = before;
      const q = prevNonWhitespaceIndex(masked, cursor);
      if (q >= 0 && masked[q] === "?") cursor = q;
      pos = cursor;
      continue;
    }
    root = word.value;
    rootStart = word.start;
    break;
  }
  if (root === undefined) return undefined;
  if (testish.names.has(root)) return { start: rootStart };
  if (testish.namespaces.has(root)) {
    const first = segments[0];
    if (first !== undefined && first !== null && TEST_RECEIVER_WORDS.has(first)) return { start: rootStart };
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
    /** @type {string | undefined} */
    let key;
    if (ch === "[") {
      const br = bracketComputedString(original, masked, i) ?? bracketString(original, masked, i);
      if (br === undefined) {
        i = skipPatternEntry(masked, i, close);
        continue;
      }
      key = br.content;
      i = br.end;
    } else if (ch === "'" || ch === '"' || ch === "`") {
      const lit = parseSimpleStringAt(original, masked, i);
      if (lit === undefined) {
        i = skipPatternEntry(masked, i, close);
        continue;
      }
      key = lit.content;
      i = lit.end;
      for (;;) {
        const j = skipWhitespace(masked, i);
        if (masked[j] !== "+") break;
        const part = parseSimpleStringAt(original, masked, skipWhitespace(masked, j + 1));
        if (part === undefined) break;
        key += part.content;
        i = part.end;
      }
    } else {
      const id = readIdentifierAt(masked, i);
      if (id === undefined) {
        i = skipPatternEntry(masked, i, close);
        continue;
      }
      key = id.value;
      i = id.end;
    }
    if (FOCUSED_OR_SKIPPED_WORDS.has(key)) return true;
    i = skipPatternEntry(masked, i, close);
  }
  return false;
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
    const parsed = item.parsed;
    let srcTestish = false;
    for (const ref of parsed.refs) {
      if (testish.names.has(ref.root)) {
        srcTestish = true;
        break;
      }
      if (
        testish.namespaces.has(ref.root) &&
        ref.firstSeg !== undefined &&
        TEST_RECEIVER_WORDS.has(ref.firstSeg)
      ) {
        srcTestish = true;
        break;
      }
    }
    if (!srcTestish) {
      for (const modRef of parsed.moduleRefs) {
        if (
          isTestModuleSpecifier(modRef.specifier) &&
          modRef.segments.length >= 1 &&
          modRef.segments[0] !== undefined &&
          TEST_RECEIVER_WORDS.has(modRef.segments[0])
        ) {
          srcTestish = true;
          break;
        }
      }
    }
    if (!srcTestish) continue;
    if (destructuredPatternHasModifier(original, masked, item.open, item.close)) return true;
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
  // Destructured bindings from a test receiver (#666).
  if (hasTestishDestructuredModifier(original, masked, testish)) return true;
  // Dotted forms: `.skip(...)`, `.skipIf(cond)(...)`, `.if(cond)(...)`,
  // `.only (`, `.skip\n(`, `.only.concurrent(`, whitespace/newline/comment
  // between the dot and the modifier (`test. skip`, `test.\nskip`,
  // `test./*c*/skip`, #507), and unicode-escaped identifiers
  // (`.\u0073kip(...)`, #506). #666: on a test receiver the modifier
  // obtained as a value (`const o = test.only`) flags without a call.
  let from = 0;
  for (;;) {
    const at = masked.indexOf(".", from);
    if (at === -1) break;
    from = at + 1;
    const ident = readIdentifierAt(masked, skipWhitespace(masked, at + 1));
    if (
      ident !== undefined &&
      FOCUSED_OR_SKIPPED_WORDS.has(ident.value) &&
      ((isModifierCall(original, masked, ident.end)) ||
        isTestishModifierValue(original, masked, at, ident.end, testish))
    ) {
      return true;
    }
  }
  // Bracketed forms: `test["only"](...)`, `test [ 'skip' ] (...)`,
  // `test["skipIf"](...)`, escaped strings (`test["\u0073kip"]`, #506),
  // and string-concat keys (`test["sk" + "ip"]`, #666).
  from = 0;
  for (;;) {
    const at = masked.indexOf("[", from);
    if (at === -1) break;
    from = at + 1;
    const br = bracketString(original, masked, at) ?? bracketComputedString(original, masked, at);
    if (br === undefined) continue;
    if (
      FOCUSED_OR_SKIPPED_WORDS.has(br.content) &&
      ((isModifierCall(original, masked, br.end)) ||
        isTestishModifierValue(original, masked, at, br.end, testish))
    ) {
      return true;
    }
  }
  // Bare forms: `xit (`, `xdescribe\n(`, `xtest(`, renamed test-runner
  // import aliases, plus binding the skipped callable to a name
  // (`const f = xit`, #666/#773; plain `=` RHS only).
  for (const word of testish.skipped) {
    from = 0;
    for (;;) {
      const at = masked.indexOf(word, from);
      if (at === -1) break;
      from = at + word.length;
      if (isIdChar(masked[at - 1])) continue;
      if (!startsWithWord(masked, at, word)) continue;
      // Property-name references (`worker.run()`) are not bare skipped
      // callables (#773 review).
      const memberOwner = prevNonWhitespaceIndex(masked, at);
      if (memberOwner >= 0 && masked[memberOwner] === ".") continue;
      if (masked[skipWhitespace(masked, at + word.length)] === "(") return true;
      let prevAt = prevNonWhitespaceIndex(masked, at);
      for (let guard = 0; guard < 16 && prevAt >= 0 && masked[prevAt] === "("; guard += 1) {
        prevAt = prevNonWhitespaceIndex(masked, prevAt);
      }
      if (
        prevAt >= 0 &&
        masked[prevAt] === "=" &&
        masked[prevAt + 1] !== "=" &&
        masked[prevAt + 1] !== ">" &&
        (prevAt === 0 || !"=<>!".includes(masked[prevAt - 1] ?? ""))
      ) {
        return true;
      }
    }
  }
  return false;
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
    if (ch === ">") {
      if (i > 0 && masked[i - 1] === "=") continue;
      if (masked[i + 1] === "=") continue;
      depth += 1;
    } else if (ch === "<") {
      if (masked[i + 1] === "=") continue;
      if (depth === 0) return i;
      depth -= 1;
    }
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
  if (isIdChar(masked[p])) {
    let tokenStart = p;
    for (;;) {
      while (tokenStart > 0 && isIdChar(masked[tokenStart - 1])) tokenStart -= 1;
      const beforeDot = prevSignificantIndex(masked, tokenStart - 1);
      if (beforeDot >= 0 && masked[beforeDot] === ".") {
        const beforeName = prevSignificantIndex(masked, beforeDot - 1);
        if (beforeName >= 0 && isIdChar(masked[beforeName])) {
          tokenStart = beforeName;
          continue;
        }
      }
      break;
    }
    const beforeToken = prevSignificantIndex(masked, tokenStart - 1);
    if (beforeToken >= 0 && isIdChar(masked[beforeToken])) {
      let wStart = beforeToken;
      while (wStart > 0 && isIdChar(masked[wStart - 1])) wStart -= 1;
      const word = masked.slice(wStart, beforeToken + 1);
      if (isTypeAngleLeadWord(word)) return true;
      if (word === "const" || word === "let" || word === "var" || word === "return") return false;
    }
    const after = skipWhitespace(masked, close + 1);
    if (masked[after] === "(") return true;
    return isTypeContextAt(masked, tokenStart, depth + 1);
  }
  if (masked[p] === "=") {
    const after = skipWhitespace(masked, close + 1);
    return masked[after] === "(";
  }
  return false;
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
      const openChar = ch === ")" ? "(" : ch === "]" ? "[" : "{";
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
  let guard = 0;
  while (i >= limit && guard < 2048) {
    guard += 1;
    const ch = masked[i] ?? "";
    if (isWhitespace(ch)) {
      i -= 1;
      continue;
    }
    if (ch === ")" || ch === "]" || ch === "}") {
      const openChar = ch === ")" ? "(" : ch === "]" ? "[" : "{";
      const open = findMatchingBackward(masked, i, openChar, ch);
      if (open < 0) return false;
      i = open - 1;
      continue;
    }
    if (ch === "?") {
      const prev = i > 0 ? (masked[i - 1] ?? "") : "";
      const next = masked[i + 1] ?? "";
      if (next === "?" || next === "." || next === ":" || prev === "?") {
        i -= 2;
        continue;
      }
      return true;
    }
    if (ch === ";" || ch === "{" || ch === "}" || ch === "," || ch === "(" || ch === "[" || ch === "=") {
      return false;
    }
    i -= 1;
  }
  return false;
}

/** Declaration/modifier keywords whose statement can carry a type annotation. */
const TYPE_DECL_WORDS = new Set(["let", "const", "var", "function", "class", "declare", "using"]);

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
  let i = colonAt - 1;
  let checkedLhs = false;
  let guard = 0;
  while (i >= limit && guard < 2048) {
    guard += 1;
    const ch = masked[i] ?? "";
    if (isWhitespace(ch)) {
      i -= 1;
      continue;
    }
    if (ch === ")" || ch === "]" || ch === "}") {
      const openChar = ch === ")" ? "(" : ch === "]" ? "[" : "{";
      const open = findMatchingBackward(masked, i, openChar, ch);
      if (open < limit) return false;
      i = open - 1;
      if (!checkedLhs) checkedLhs = true;
      continue;
    }
    if (ch === ";" || ch === "{" || ch === "}" || ch === "(" || ch === "[" || ch === "," || ch === "=") {
      return false;
    }
    if (isIdChar(ch)) {
      let start = i;
      while (start > boundary + 1 && isIdChar(masked[start - 1])) start -= 1;
      const word = masked.slice(start, i + 1);
      const before = prevSignificantIndex(masked, start - 1);
      if (before >= 0 && masked[before] === ".") {
        i = before - 1;
        continue;
      }
      if (!checkedLhs) {
        checkedLhs = true;
        i = start - 1;
        continue;
      }
      if (TYPE_DECL_WORDS.has(word)) return true;
      if (word === "case" || word === "default" || word === "return" || word === "throw" || word === "break" || word === "continue") {
        return false;
      }
      i = start - 1;
      continue;
    }
    i -= 1;
  }
  return false;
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
  if (ch === "=") {
    if (isTypeAliasEquals(masked, before)) return "type";
    const angleOpen = findEnclosingAngleOpen(masked, before);
    if (angleOpen >= 0 && isAngleTypeArgs(masked, angleOpen, depth + 1)) return "type";
    return "other";
  }
  if (ch === "|" || ch === "&" || ch === "(" || ch === "," || ch === "<") {
    return isTypeContextAt(masked, braceAt, depth + 1) ? "type" : "other";
  }
  if (ch === ">") {
    if (before > 0 && masked[before - 1] === "=") {
      return isTypeContextAt(masked, braceAt, depth + 1) ? "type" : "other";
    }
    const open = findMatchingAngleBackward(masked, before);
    if (open < 0) return "other";
    return classifyDeclarationHeaderBrace(masked, prevSignificantIndex(masked, open - 1), depth + 1);
  }
  if (isIdChar(ch)) {
    return classifyDeclarationHeaderBrace(masked, before, depth + 1);
  }
  return "other";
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
  let guard = 0;
  while (i >= limit && guard < 256) {
    guard += 1;
    const ch = masked[i] ?? "";
    if (isWhitespace(ch)) {
      i -= 1;
      continue;
    }
    if (ch === ")" || ch === "]" || ch === "}") {
      const openChar = ch === ")" ? "(" : ch === "]" ? "[" : "{";
      const open = findMatchingBackward(masked, i, openChar, ch);
      if (open < 0) return "other";
      i = prevSignificantIndex(masked, open - 1);
      continue;
    }
    if (ch === ">") {
      if (i > 0 && masked[i - 1] === "=") return "other";
      const open = findMatchingAngleBackward(masked, i);
      if (open < 0) return "other";
      i = prevSignificantIndex(masked, open - 1);
      continue;
    }
    if (ch === "{" || ch === "}" || ch === ";" || ch === "=" || ch === "," || ch === ":" || ch === "?") {
      return "other";
    }
    if (isIdChar(ch)) {
      let start = i;
      while (start > 0 && isIdChar(masked[start - 1])) start -= 1;
      const word = masked.slice(start, i + 1);
      const before = prevSignificantIndex(masked, start - 1);
      if (before >= 0 && masked[before] === ".") {
        i = before - 1;
        continue;
      }
      if (word === "interface") return "type";
      if (word === "class") return "class";
      if (
        word === "enum" || word === "namespace" || word === "module" ||
        word === "function" || word === "if" || word === "for" ||
        word === "while" || word === "switch" || word === "catch" ||
        word === "with" || word === "else" || word === "do" ||
        word === "try" || word === "finally" || word === "return" ||
        word === "const" || word === "let" || word === "var" ||
        word === "new" || word === "typeof" || word === "await" ||
        word === "yield" || word === "throw"
      ) {
        return "other";
      }
      i = before;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "<") return "other";
    i -= 1;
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
  let guard = 0;
  while (i >= limit && guard < 2048) {
    guard += 1;
    const ch = masked[i] ?? "";
    if (isWhitespace(ch)) {
      i -= 1;
      continue;
    }
    if (ch === ")" || ch === "]" || ch === "}") {
      const openChar = ch === ")" ? "(" : ch === "]" ? "[" : "{";
      const open = findMatchingBackward(masked, i, openChar, ch);
      if (open < 0) return false;
      i = open - 1;
      continue;
    }
    if (ch === ">") {
      if (i > 0 && masked[i - 1] === "=") {
        i -= 2;
        continue;
      }
      const open = findMatchingAngleBackward(masked, i);
      if (open < 0) return false;
      i = open - 1;
      continue;
    }
    if (
      ch === ";" || ch === "{" || ch === "}" || ch === "," || ch === "=" ||
      ch === "(" || ch === "[" || ch === ":" || ch === "?"
    ) {
      return false;
    }
    if (isIdChar(ch)) {
      let start = i;
      while (start > 0 && isIdChar(masked[start - 1])) start -= 1;
      const word = masked.slice(start, i + 1);
      const before = prevSignificantIndex(masked, start - 1);
      if (before >= 0 && masked[before] === ".") {
        i = before - 1;
        continue;
      }
      if (word === "extends") return true;
      if (VALUE_BOUNDARY_WORDS.has(word)) return false;
      i = start - 1;
      continue;
    }
    i -= 1;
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
  let i = colonAt - 1;
  let guard = 0;
  let nestedConditionals = 0;
  while (i >= limit && guard < 2048) {
    guard += 1;
    const ch = masked[i] ?? "";
    if (isWhitespace(ch)) {
      i -= 1;
      continue;
    }
    if (ch === ")" || ch === "]" || ch === "}") {
      const openChar = ch === ")" ? "(" : ch === "]" ? "[" : "{";
      const open = findMatchingBackward(masked, i, openChar, ch);
      if (open < 0) return false;
      i = open - 1;
      continue;
    }
    if (ch === ">") {
      if (i > 0 && masked[i - 1] === "=") {
        i -= 2;
        continue;
      }
      const open = findMatchingAngleBackward(masked, i);
      if (open < 0) return false;
      i = open - 1;
      continue;
    }
    if (ch === "?") {
      const prev = i > 0 ? (masked[i - 1] ?? "") : "";
      const next = masked[i + 1] ?? "";
      if (next === ":") return false;
      if (prev === "?" || next === "?" || next === ".") {
        i -= 1;
        continue;
      }
      if (nestedConditionals > 0) {
        nestedConditionals -= 1;
        i -= 1;
        continue;
      }
      return isConditionalTypeQuestion(masked, i, depth + 1);
    }
    if (ch === ":") {
      // A colon before the matching '?' belongs to a nested conditional
      // type's false branch (e.g. `A ? B ? C : D : E`); keep scanning.
      nestedConditionals += 1;
      i -= 1;
      continue;
    }
    if (ch === ";" || ch === "{" || ch === "}" || ch === "," || ch === "=" || ch === "(" || ch === "[") {
      return false;
    }
    i -= 1;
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
  let guard = 0;
  while (i >= limit && guard < 2048) {
    guard += 1;
    const ch = masked[i] ?? "";
    if (isWhitespace(ch)) {
      i -= 1;
      continue;
    }
    if (ch === ")") {
      const open = findMatchingBackward(masked, i, "(", ")");
      if (open < 0) return false;
      i = prevSignificantIndex(masked, open - 1);
      continue;
    }
    if (ch === "]" || ch === "}") {
      const openChar = ch === "]" ? "[" : "{";
      const open = findMatchingBackward(masked, i, openChar, ch);
      if (open < 0) return false;
      i = prevSignificantIndex(masked, open - 1);
      continue;
    }
    if (ch === ">") {
      if (i > 0 && masked[i - 1] === "=") {
        const before = skipArrowLeft(masked, i - 1);
        if (before < 0) return false;
        i = prevSignificantIndex(masked, before);
        continue;
      }
      const open = findMatchingAngleBackward(masked, i);
      if (open < 0) return false;
      i = prevSignificantIndex(masked, open - 1);
      continue;
    }
    if (ch === "(") return isTypeContextAt(masked, i, depth + 1);
    if (ch === "[") return isTypeContextAt(masked, i, depth + 1);
    if (ch === "{") return classifyBraceKind(masked, i, depth + 1) !== "other";
    if (ch === "<") return isAngleTypeArgs(masked, i, depth + 1);
    if (ch === ":") {
      if (isColonTypeAnnotation(masked, i, depth + 1)) return true;
      return isConditionalTypeColon(masked, i, depth + 1);
    }
    if (ch === "=") {
      if (i + 1 < masked.length && masked[i + 1] === ">") {
        const before = skipArrowLeft(masked, i);
        if (before < 0) return false;
        i = prevSignificantIndex(masked, before);
        continue;
      }
      const prev = i > 0 ? (masked[i - 1] ?? "") : "";
      const next = masked[i + 1] ?? "";
      if (
        next === "=" || prev === "=" || prev === "!" || prev === "+" ||
        prev === "-" || prev === "*" || prev === "/" || prev === "%" ||
        prev === "&" || prev === "|" || prev === "^"
      ) {
        return false;
      }
      if (isTypeAliasEquals(masked, i)) return true;
      const angleOpen = findEnclosingAngleOpen(masked, i);
      if (angleOpen >= 0 && isAngleTypeArgs(masked, angleOpen, depth + 1)) return true;
      return false;
    }
    if (ch === ";") return false;
    if (ch === "," || ch === "." || ch === "|" || ch === "&") {
      i -= 1;
      continue;
    }
    if (isIdChar(ch)) {
      let start = i;
      while (start > 0 && isIdChar(masked[start - 1])) start -= 1;
      const word = masked.slice(start, i + 1);
      const before = prevSignificantIndex(masked, start - 1);
      if (before >= 0 && masked[before] === ".") {
        i = before - 1;
        continue;
      }
      if (TYPE_CONTEXT_WORDS.has(word)) return true;
      if (VALUE_BOUNDARY_WORDS.has(word)) return false;
      i = prevSignificantIndex(masked, start - 1);
      continue;
    }
    if (ch === "?") return isConditionalTypeQuestion(masked, i, depth + 1);
    if (ch === "!" || ch === "+" || ch === "-" || ch === "*" || ch === "/" || ch === "%" || ch === "^" || ch === "~") {
      return false;
    }
    i -= 1;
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
    let p = at - 1;
    while (p >= 0 && isWhitespace(masked[p])) p -= 1;
    const prevCh = p >= 0 ? (masked[p] ?? "") : "";
    if (prevCh === "" || prevCh === ".") continue;
    let wStart = p + 1;
    while (wStart > 0 && isIdChar(masked[wStart - 1])) wStart -= 1;
    const prevWord = masked.slice(wStart, p + 1);
    if (isInsideTemplateLiteralType(masked, at)) {
      // `typeof any` in a template type is a type query over the value
      // identifier `any`, not an explicit any type.
      if (prevWord === "typeof") continue;
      return true;
    }
    // `any` as a parameter/property NAME after a comma (`(a: T, any: U)`,
    // `{ a: T, any: U }`, `(a: T, any?)`), as a first function-type
    // parameter (`(any: string) => void`) or as a tuple label
    // (`[any: string]`) is followed by its annotation/optional marker, not
    // a type use; `[string, any?]` / `[any?]` are optional tuple element
    // TYPEs and must stay flagged.
    const afterAny = skipWhitespace(masked, at + 3);
    const nextToken = masked[afterAny] ?? "";
    if (prevCh === ",") {
      if (nextToken === ":" || nextToken === "!") continue;
      if (nextToken === "?") {
        const afterQuestion = skipWhitespace(masked, afterAny + 1);
        const afterQ = masked[afterQuestion] ?? "";
        if (afterQ === ":" || afterQ === "!" || afterQ === "=") continue;
        let paren = 0;
        let bracket = 0;
        let brace = 0;
        let enclosing = "other";
        for (let j = at - 1; j >= 0; j -= 1) {
          const ch = masked[j];
          if (ch === ")") paren += 1;
          else if (ch === "(") {
            if (paren === 0) { enclosing = "paren"; break; }
            paren -= 1;
          } else if (ch === "]") bracket += 1;
          else if (ch === "[") {
            if (bracket === 0) { enclosing = "bracket"; break; }
            bracket -= 1;
          } else if (ch === "}") brace += 1;
          else if (ch === "{") {
            if (brace === 0) { enclosing = "brace"; break; }
            brace -= 1;
          }
        }
        if (enclosing !== "bracket") continue;
      }
    } else if ((prevCh === "(" || prevCh === "[") && (nextToken === ":" || nextToken === "!")) {
      continue;
    } else if ((prevCh === "(" || prevCh === "[") && nextToken === "?") {
      const afterQuestion = skipWhitespace(masked, afterAny + 1);
      const afterQ = masked[afterQuestion] ?? "";
      if (prevCh === "[") {
        if (afterQ === ":" || afterQ === "!" || afterQ === "=") continue;
      } else if (afterQ === ":" || afterQ === "!" || afterQ === "=" || afterQ === "," || afterQ === ")") {
        continue;
      }
    }
    if (
      prevWord === "as" ||
      prevWord === "extends" ||
      prevWord === "satisfies" ||
      prevWord === "is" ||
      prevWord === "readonly" ||
      prevWord === "keyof"
    ) {
      return true;
    }
    // Mapped-type key constraint `{ [K in any]: V }`: `in` is type-only
    // in a type context; value `in` operators (`k in any`, for-in) stay
    // unflagged through isTypeContextAt. Computed class member names are
    // value expressions even though the class body classifies as a type
    // context for isTypeContextAt, so they are excluded here.
    if (prevWord === "in" && !isInsideComputedClassMemberName(masked, at) && isTypeContextAt(masked, at, 0)) return true;
    if (prevCh === "(") {
      // Call argument `f(any)` vs grouping/tuple `(any)`: a call's paren
      // follows an operand (identifier, `)`, `]`); anything else groups.
      let q = p - 1;
      while (q >= 0 && isWhitespace(masked[q])) q -= 1;
      const beforeParen = q >= 0 ? (masked[q] ?? "") : "";
      if (isIdChar(beforeParen) || beforeParen === ")" || beforeParen === "]" || beforeParen === ".") continue;
      // CR #488: a parenthesized VALUE must not terminate the scan — if the
      // context is not a type context, keep scanning for later violations.
      if (isTypeContextAt(masked, p, 0)) return true;
      continue;
    }
    // CR #488: value positions after these punctuation forms must NOT be
    // flagged merely for the punctuation: object values (`{ n: any }`),
    // array elements (`[any]`), bitwise-or (`flags | any`), ternary
    // branches (`flag ? any : 0`). They are type positions only when the
    // enclosing context is a type context — ask isTypeContextAt, which
    // classifies a `:` via isColonTypeAnnotation (object type literal vs
    // value object) or conditional-type false branch (#1064), a `?` via
    // conditional-type true branch (never a value ternary), the `[`/`{`
    // openers via brace/angle classification, and `|`/`&`/`,` as
    // transparent continuations.
    if (prevCh === ":" || prevCh === "|" || prevCh === "&" || prevCh === "[" || prevCh === "?") {
      if (isTypeContextAt(masked, at, 0)) return true;
      continue;
    }
    if (prevCh === "=" || prevCh === "," || (prevCh === ">" && p > 0 && masked[p - 1] === "=")) {
      if (isTypeContextAt(masked, at, 0)) return true;
      continue;
    }
    if (prevCh === "<") {
      return true;
    }
  }
}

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
  for (const needle of ["@ts-ignore", "@ts-nocheck", "@ts-expect-error"]) {
    let from = 0;
    let commentIndex = 0;
    for (;;) {
      const at = original.indexOf(needle, from);
      if (at === -1) break;
      from = at + needle.length;
      while (
        commentIndex < comments.length &&
        (comments[commentIndex]?.end ?? 0) <= at
      ) {
        commentIndex += 1;
      }
      const comment = comments[commentIndex];
      if (comment === undefined || at < comment.start || at + needle.length > comment.end) continue;
      const lineStart = original.lastIndexOf("\n", at - 1) + 1;
      const prefix = trimWhitespace(original.slice(lineStart, at));
      if (prefix === "" || prefix.endsWith("//") || prefix.endsWith("/*") || prefix.endsWith("*")) return true;
    }
  }
  return false;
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
    if (entry.name === "node_modules") continue;
    const path = join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      const rel = relative(ROOT, path);
      let targetReal;
      try {
        targetReal = realpathSync(path);
      } catch {
        violations.push(`${rel}: broken symlink (fail-closed; not followed)`);
        continue;
      }
      if (!canonicalRoots.some((rootReal) => isWithinLintRoot(rootReal, targetReal))) {
        violations.push(`${rel}: symlinked path escapes lint roots (fail-closed; not followed)`);
        continue;
      }
      let targetStat;
      try {
        targetStat = statSync(path);
      } catch {
        violations.push(`${rel}: broken symlink (fail-closed; not followed)`);
        continue;
      }
      if (targetStat.isDirectory()) {
        walk(path, canonicalRoots, visited);
      } else if (
        targetStat.isFile() &&
        (SOURCE_EXTENSIONS.some((ext) => entry.name.endsWith(ext)) ||
          SOURCE_EXTENSIONS.some((ext) => targetReal.endsWith(ext)))
      ) {
        check(path);
      }
      continue;
    }
    if (entry.isDirectory()) walk(path, canonicalRoots, visited);
    else if (entry.isFile() && SOURCE_EXTENSIONS.some((ext) => entry.name.endsWith(ext))) check(path);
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
  /**
   * @param {string} marker
   * @param {(at: number) => number} segmentStart
   */
  function scan(marker, segmentStart) {
    let from = 0;
    for (;;) {
      const at = text.indexOf(marker, from);
      if (at === -1) return;
      from = at + marker.length;
      // Left boundary: a marker glued to more path/name chars on its left
      // (e.g. the prose `relative/home/…`) is not a rooted home path.
      const prev = at > 0 ? text[at - 1] : undefined;
      if (prev !== undefined && (isLocalPathUserChar(prev) || prev === "/")) continue;
      const segStart = segmentStart(at);
      if (segStart < 0) continue;
      const end = localPathSegmentEnd(text, segStart);
      if (end !== -1) spans.push({ start: at, end });
    }
  }
  for (const root of LOCAL_PATH_ROOTS) {
    scan(root, (at) => at + root.length);
  }
  // #1197: file-URL home roots are case-insensitive (including mixed-case
  // drive-rooted forms such as `file:///c:/users/<user>`), and the scheme
  // itself is matched case-insensitively like the localhost branch below.
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] !== "f" && text[i] !== "F") continue;
    if (!startsWithIgnoreCaseAt(text, i, "file:///")) continue;
    const prev = i > 0 ? text[i - 1] : undefined;
    if (prev !== undefined && (isLocalPathUserChar(prev) || prev === "/")) continue;
    const rest = i + "file:///".length;
    let segStart = -1;
    for (const fileRoot of LOCAL_PATH_FILE_ROOTS) {
      if (startsWithIgnoreCaseAt(text, rest, fileRoot)) {
        segStart = rest + fileRoot.length;
        break;
      }
    }
    if (segStart === -1 && isAsciiLetter(text[rest]) && text[rest + 1] === ":") {
      const afterDriveSep = localPathSeparatorRunEnd(text, rest + 2);
      const driveWord =
        afterDriveSep === -1 ? undefined : localPathAsciiWordAt(text, afterDriveSep);
      if (driveWord !== undefined) {
        const lowered = driveWord.word.toLowerCase();
        if (lowered === "users" || lowered === "home") {
          const afterRootSep = localPathSeparatorRunEnd(text, driveWord.end);
          if (afterRootSep !== -1) segStart = afterRootSep;
        }
      }
    }
    if (segStart === -1) continue;
    const end = localPathSegmentEnd(text, segStart);
    if (end !== -1) spans.push({ start: i, end });
  }
  // #666 (separator mixes): a rooted home/Users path where any separator
  // in the run may be `/` or `\` — a backslash after the root word, a
  // leading backslash, and runs of either. Only the first char of a
  // separator run can start
  // a match, and a user/path char glued on its left (relative prose such
  // as `relative/home/…`, or an authority segment of an ordinary URL)
  // rejects it, mirroring the scan() left boundary above.
  for (let i = 0; i < text.length; i += 1) {
    if (!isPathSeparatorChar(text[i])) continue;
    const prev = i > 0 ? text[i - 1] : undefined;
    if (prev !== undefined && (isLocalPathUserChar(prev) || isPathSeparatorChar(prev))) continue;
    const afterSep = localPathSeparatorRunEnd(text, i);
    if (afterSep === -1) continue;
    const rootWord = localPathAsciiWordAt(text, afterSep);
    if (rootWord === undefined) continue;
    const loweredRoot = rootWord.word.toLowerCase();
    if (loweredRoot !== "home" && loweredRoot !== "users") continue;
    const afterRootSep = localPathSeparatorRunEnd(text, rootWord.end);
    if (afterRootSep === -1) continue;
    const end = localPathSegmentEnd(text, afterRootSep);
    if (end !== -1) spans.push({ start: i, end });
  }
  // #666 (Windows drive-rooted): `<letter>:` + separator run + Users/home
  // (case-insensitive) + separator run + concrete username. A letter or
  // separator glued on the left rejects; `<user>` placeholders and bare
  // roots yield no username segment and stay legal.
  for (let i = 0; i + 2 < text.length; i += 1) {
    if (!isAsciiLetter(text[i]) || text[i + 1] !== ":") continue;
    const prev = i > 0 ? text[i - 1] : undefined;
    if (
      prev !== undefined &&
      (isLocalPathUserChar(prev) ||
        prev === ":" ||
        (isPathSeparatorChar(prev) && !isAllowedDriveRootPrefix(text, i - 1)))
    ) {
      continue;
    }
    const afterSep = localPathSeparatorRunEnd(text, i + 2);
    if (afterSep === -1) continue;
    const rootWord = localPathAsciiWordAt(text, afterSep);
    if (rootWord === undefined) continue;
    const lowered = rootWord.word.toLowerCase();
    if (lowered !== "users" && lowered !== "home") continue;
    const afterRootSep = localPathSeparatorRunEnd(text, rootWord.end);
    if (afterRootSep === -1) continue;
    const end = localPathSegmentEnd(text, afterRootSep);
    if (end !== -1) spans.push({ start: i, end });
  }
  // #666 (localhost file URLs): `file://localhost/` + home/Users/root +
  // concrete username, or the same with an embedded drive-rooted Users
  // path after the host. The host comparison is case-insensitive; any
  // other host (or a non-home path such as `/etc/…`) is not this leg.
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] !== "f" && text[i] !== "F") continue;
    if (!startsWithIgnoreCaseAt(text, i, "file://")) continue;
    const prev = i > 0 ? text[i - 1] : undefined;
    if (prev !== undefined && (isLocalPathUserChar(prev) || isPathSeparatorChar(prev))) continue;
    const hostStart = i + "file://".length;
    let hostEnd = hostStart;
    while (hostEnd < text.length && isLocalPathUserChar(text[hostEnd])) hostEnd += 1;
    if (text.slice(hostStart, hostEnd).toLowerCase() !== "localhost") continue;
    const afterHostSep = localPathSeparatorRunEnd(text, hostEnd);
    if (afterHostSep === -1) continue;
    let userStart = -1;
    if (isAsciiLetter(text[afterHostSep]) && text[afterHostSep + 1] === ":") {
      const afterDriveSep = localPathSeparatorRunEnd(text, afterHostSep + 2);
      const driveWord = afterDriveSep === -1 ? undefined : localPathAsciiWordAt(text, afterDriveSep);
      if (driveWord !== undefined) {
        const lowered = driveWord.word.toLowerCase();
        if (lowered === "users" || lowered === "home") {
          const afterRootSep = localPathSeparatorRunEnd(text, driveWord.end);
          if (afterRootSep !== -1) userStart = afterRootSep;
        }
      }
    }
    if (userStart === -1) {
      const rootWord = localPathAsciiWordAt(text, afterHostSep);
      if (rootWord !== undefined) {
        const lowered = rootWord.word.toLowerCase();
        if (lowered === "home" || lowered === "users" || lowered === "root") {
          const afterRootSep = localPathSeparatorRunEnd(text, rootWord.end);
          if (afterRootSep !== -1) userStart = afterRootSep;
        }
      }
    }
    if (userStart === -1) continue;
    const end = localPathSegmentEnd(text, userStart);
    if (end !== -1) spans.push({ start: i, end });
  }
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
  let rel = entry.split("\\").join("/");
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
    if (p < pattern.length) {
      const pc = pattern[p] ?? "";
      if (pc === "*") {
        star = p;
        p += 1;
        starText = t;
        continue;
      }
      if (pc === "?") {
        p += 1;
        t += 1;
        continue;
      }
      if (pc === "[") {
        let close = p + 1;
        let negate = false;
        const first = pattern[close] ?? "";
        if (first === "!" || first === "^") {
          negate = true;
          close += 1;
        }
        let classEnd = close;
        while (classEnd < pattern.length && pattern[classEnd] !== "]") classEnd += 1;
        if (classEnd < pattern.length) {
          const ch = text[t] ?? "";
          let matched = false;
          let k = close;
          while (k < classEnd) {
            const lo = pattern[k] ?? "";
            if (k + 2 < classEnd && pattern[k + 1] === "-") {
              const hi = pattern[k + 2] ?? "";
              if (ch >= lo && ch <= hi) matched = true;
              k += 3;
              continue;
            }
            if (ch === lo) matched = true;
            k += 1;
          }
          if (matched !== negate) {
            p = classEnd + 1;
            t += 1;
            continue;
          }
        }
      } else if (pc === text[t]) {
        p += 1;
        t += 1;
        continue;
      }
    }
    if (star >= 0) {
      starText += 1;
      p = star + 1;
      t = starText;
      continue;
    }
    return false;
  }
  while (p < pattern.length && pattern[p] === "*") p += 1;
  return p === pattern.length;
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
  /**
   * Recursively collect shipped files under `dirRel` ("" is package root).
   * Symlinked directories are not traversed; unreadable directories fail
   * closed via `found`.
   * @param {string} dirRel
   * @param {(rel: string) => void} onFile
   */
  const walkDir = (dirRel, onFile) => {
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
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      const rel = dirRel === "" ? entry.name : `${dirRel}/${entry.name}`;
      if (isGeneratedDistPath(rel)) continue;
      if (entry.isSymbolicLink()) {
        let targetIsFile = false;
        try {
          targetIsFile = statSync(join(ROOT, rel)).isFile();
        } catch {
          targetIsFile = true; // broken symlink: keep it in scope to fail closed on read
        }
        if (targetIsFile) onFile(rel);
        continue;
      }
      if (entry.isDirectory()) walkDir(rel, onFile);
      else if (entry.isFile()) onFile(rel);
    }
  };
  const rawFiles = Array.isArray(pkg?.files) ? pkg.files : null;
  if (rawFiles === null) {
    // Absent/non-array `files`: fail closed by scanning the whole tree.
    walkDir("", (rel) => included.add(rel));
  } else {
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
    for (const pattern of positives) {
      if (pattern === ".") {
        walkDir("", (rel) => included.add(rel));
        continue;
      }
      const magicIndex = findGlobMagicIndex(pattern);
      if (magicIndex === -1) {
        let stats;
        try {
          stats = statSync(join(ROOT, pattern));
        } catch (error) {
          const code =
            error !== null && typeof error === "object" && "code" in error
              ? String(error.code)
              : "";
          if (code !== "ENOENT" && code !== "ENOTDIR") {
            found.push(
              `${pattern}: cannot stat shipped entry for LOCAL-PATHS leg (fail-closed): ${String(error)}`,
            );
          }
          continue;
        }
        if (stats.isDirectory()) {
          walkDir(pattern, (rel) => included.add(rel));
        } else if (stats.isFile() && !isGeneratedDistPath(pattern)) {
          included.add(pattern);
        }
        continue;
      }
      const slashIndex = pattern.lastIndexOf("/", magicIndex);
      const prefixDir = slashIndex > 0 ? pattern.slice(0, slashIndex) : "";
      if (prefixDir !== "") {
        let prefixStats;
        try {
          prefixStats = statSync(join(ROOT, prefixDir));
        } catch {
          continue;
        }
        if (!prefixStats.isDirectory()) continue;
      }
      walkDir(prefixDir, (rel) => {
        if (shippedPatternMatches(pattern, rel)) included.add(rel);
      });
    }
    for (const pattern of negatives) {
      for (const rel of [...included]) {
        if (shippedPatternMatches(pattern, rel)) included.delete(rel);
      }
    }
  }
  // npm always packs files referenced by `main` and `bin` even when they
  // are absent from `files` (#1196).
  /** @type {string[]} */
  const entryTargets = [];
  if (typeof pkg?.main === "string" && pkg.main.length > 0) entryTargets.push(pkg.main);
  if (typeof pkg?.bin === "string" && pkg.bin.length > 0) {
    entryTargets.push(pkg.bin);
  } else if (pkg?.bin !== null && typeof pkg?.bin === "object" && !Array.isArray(pkg.bin)) {
    for (const target of Object.values(pkg.bin)) {
      if (typeof target === "string" && target.length > 0) entryTargets.push(target);
    }
  }
  for (const target of entryTargets) {
    const pattern = normalizeShippedPattern(target);
    if (pattern === "" || pattern === "." || isUnsafeShippedPattern(pattern)) continue;
    let stats;
    try {
      stats = statSync(join(ROOT, pattern));
    } catch (error) {
      const code =
        error !== null && typeof error === "object" && "code" in error
          ? String(error.code)
          : "";
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        found.push(
          `${pattern}: cannot stat shipped entry for LOCAL-PATHS leg (fail-closed): ${String(error)}`,
        );
      }
      continue;
    }
    if (stats.isDirectory()) {
      walkDir(pattern, (rel) => included.add(rel));
    } else if (stats.isFile() && !isGeneratedDistPath(pattern)) {
      included.add(pattern);
    }
  }
  // npm always packs package.json and root README*/LICENSE*/LICENCE* files
  // even when omitted from `files` or malformed (#932/#1009).
  included.add("package.json");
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
  /** @type {Set<string>} */
  const checked = new Set();
  /**
   * @param {string} rel
   */
  const checkFile = (rel) => {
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
  };
  for (const rel of [...included].sort((a, b) => a.localeCompare(b))) {
    if (isGeneratedDistPath(rel)) continue;
    checkFile(rel);
  }
  return found;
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
