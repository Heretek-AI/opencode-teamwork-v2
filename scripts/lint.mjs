#!/usr/bin/env node
/**
 * Zero-dependency lint for the greenfield tree (M2):
 *  1. no imports/refs into legacy_quarantine/ from src/ or tests/
 *  2. no focused/skipped tests (.skip/.skipIf/.only/.if/xit/xdescribe,
 *     incl. spaces/newlines/comments after the dot, bracketed, chained
 *     and unicode/hex-escaped call forms; #506/#507) in src/ or tests/
 *  3. no fail-open empty catch blocks in src/: a try/catch body, or a
 *     promise `.catch(...)` handler, that after stripping comments holds
 *     no effectful statement (empty, `;`-only, comment-only, or made only
 *     of noop statements such as `void 0;` / a bare literal or identifier).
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
 *    empty or a simple noop operand (`void <operand>`, bare literal or
 *    identifier/property path, parenthesized operand, or nested empty
 *    block). Anything else (return/throw/assign/call/control flow/...)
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
 *  - .skip/.skipIf/.only/.if are recognised after `.` (whitespace,
 *    newlines and comments between the dot and the modifier word are
 *    skipped — comments are masked to whitespace, #507) or `[...]` as
 *    modifier words (bracket contents are read back from the original
 *    text at the masked offsets — JS string escapes `\uXXXX`/`\u{...}`/
 *    `\xXX` and escaped identifiers such as `.\u0073kip` are decoded,
 *    #506), each followed — after optional whitespace/comments and
 *    optional further `.member`/`[...]` chain segments — by a call `(`.
 *    `xit`/`xdescribe` likewise allow whitespace before `(`.
 *  - No unbounded-input regexes: all scans are indexOf/char loops over
 *    the masked text (see the S8786 note below), and bracket-string
 *    extraction is capped so per-candidate work stays bounded.
 *
 * CLI behaviour is unchanged: run as a script it scans src/+tests/ under
 * the package root and exits 1 listing violations. Importing the module
 * (main-guard below) runs nothing and exposes the helpers for tests.
 */
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, relative } from "node:path";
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
 * template interpolations `${...}` is kept.
 * @param {string} text
 * @returns {string}
 */
export function maskNonCode(text) {
  const out = text.split("");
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
      while (i < text.length && text[i] !== "\n" && text[i] !== "\r") {
        blank(i);
        i += 1;
      }
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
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
  return out.join("");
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
 * when malformed. Bounded to at most 6 hex digits for the brace form.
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
    let digits = 0;
    while (i < text.length && digits < 7) {
      const digit = hexDigitValue(text[i]);
      if (digit < 0) break;
      value = value * 16 + digit;
      digits += 1;
      i += 1;
    }
    if (digits === 0 || digits > 6 || text[i] !== "}" || value > 0x10ffff) return undefined;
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
 * If a bracketed string (`["..."]` / `['...']` / `` [`...`] ``) starts at
 * `at` in the masked text, return its decoded contents and the index just
 * past `]`. Bounded to MAX_BRACKET_STRING so per-candidate work is capped;
 * JS escapes are decoded so `["\u0073kip"]` compares as `skip` (#506).
 * @param {string} original
 * @param {string} masked
 * @param {number} at
 * @returns {{content: string, end: number} | undefined}
 */
function bracketString(original, masked, at) {
  const i = skipWhitespace(masked, at + 1);
  const quote = masked[i];
  if (quote !== "'" && quote !== '"' && quote !== "`") return undefined;
  let j = i + 1;
  while (j < masked.length && j - i <= MAX_BRACKET_STRING && masked[j] !== quote) j += 1;
  if (j >= masked.length || masked[j] !== quote) return undefined;
  const k = skipWhitespace(masked, j + 1);
  if (masked[k] !== "]") return undefined;
  return { content: decodeStringEscapes(original.slice(i + 1, j)), end: k + 1 };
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
 * @param {string} raw
 * @returns {boolean}
 */
function isNoopStatement(raw) {
  const s = trimWhitespace(raw);
  if (s === "") return true;
  if (s[0] === "{") {
    const close = findMatching(s, 0, "{", "}");
    if (close !== s.length - 1) return false;
    return isNoopBody(s.slice(1, close));
  }
  if (startsWithWord(s, 0, "void")) {
    const rest = trimWhitespace(s.slice(4));
    return rest !== "" && isSimpleOperand(rest);
  }
  // Control-flow keywords are identifier-shaped but effectful as statements
  // (`return;`, `break;`, ...); never read them as bare noop operands.
  for (const word of ["return", "break", "continue", "throw", "yield", "await"]) {
    if (startsWithWord(s, 0, word)) return false;
  }
  return isSimpleOperand(s);
}

/**
 * A (masked) catch body is a swallow iff every top-level statement in it
 * is empty or a noop statement.
 * @param {string} body
 * @returns {boolean}
 */
function isNoopBody(body) {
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
    if (!isNoopStatement(stmt)) return false;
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
 * application thereof, or an object/array literal built only from
 * pure literal expressions (#450). Any call, computed key, spread, or
 * operator expression is NOT pure and keeps the handler unflagged.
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
  const first = s[0] ?? "";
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
 * Handler shapes that swallow a promise rejection with no effect:
 * arrow/function with a noop `{...}` body, `=> void <operand>`,
 * `=> undefined`, or an expression body that is a pure literal
 * expression (`=> null`, `=> 42`, `=> x`, `=> ({})`, ... — the #450
 * family mirroring try/catch bare literals), plus an identifier bound
 * in the same file to one of those shapes (#280, see
 * collectNoopHandlerNames). Everything else is left alone.
 * @param {string} rawArg masked handler argument (first call argument)
 * @param {Set<string>} [noopNames] same-file noop handler names
 * @returns {boolean}
 */
function isNoopPromiseHandler(rawArg, noopNames) {
  let s = trimWhitespace(rawArg);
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
    return isNoopBody(s.slice(braceAt + 1, closeBrace));
  }
  if (noopNames !== undefined && isSimpleIdentifierWord(s) && noopNames.has(s)) return true;
  const arrow = findTopLevelArrow(s);
  if (arrow === -1) return false;
  const rhs = trimWhitespace(s.slice(arrow + 2));
  if (rhs === "") return false;
  if (rhs[0] === "{") {
    const close = findMatching(rhs, 0, "{", "}");
    if (close === -1 || trimWhitespace(rhs.slice(close + 1)) !== "") return false;
    return isNoopBody(rhs.slice(1, close));
  }
  if (startsWithWord(rhs, 0, "void")) {
    const rest = trimWhitespace(rhs.slice(4));
    return rest !== "" && isSimpleOperand(rest);
  }
  if (rhs === "undefined") return true;
  return isPureLiteralExpression(rhs);
}

/**
 * Names bound in this masked file to a noop promise handler (#280):
 * function declarations with noop bodies and const/let/var initialisers
 * that are noop handlers or aliases of an already-collected name
 * (bounded fixpoint passes for alias chains). Best-effort linear scan:
 * a TS type annotation (`const h: T = ...`, `function h(): void {...}`)
 * is skipped to the `=`/`{`, and exotic shapes simply stay unjudged.
 * @param {string} masked
 * @returns {Set<string>}
 */
function collectNoopHandlerNames(masked) {
  /** @type {Set<string>} */
  const names = new Set();
  // Function declarations: `function name(...) { ... }` (async allowed).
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
    j = skipWhitespace(masked, j);
    if (masked[j] !== "(") continue;
    const closeParen = findMatching(masked, j, "(", ")");
    if (closeParen === -1) continue;
    j = skipWhitespace(masked, closeParen + 1);
    if (masked[j] === ":") {
      // Return-type annotation: skip to the body brace.
      const braceAt = masked.indexOf("{", j);
      if (braceAt === -1) continue;
      j = braceAt;
    }
    if (masked[j] !== "{") continue;
    const closeBrace = findMatching(masked, j, "{", "}");
    if (closeBrace === -1) continue;
    if (isNoopBody(masked.slice(j + 1, closeBrace))) names.add(name);
  }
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
        if (names.has(name)) continue;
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
        const trimmed = trimWhitespace(init);
        if (isNoopPromiseHandler(init) || (isSimpleIdentifierWord(trimmed) && names.has(trimmed))) {
          names.add(name);
          grew = true;
        }
      }
    }
    if (!grew) break;
  }
  return names;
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
 * additionally resolving same-file noop handler names (#280).
 * @param {string} masked
 * @param {number} parenAt
 * @param {number} argIndex
 * @param {Set<string>} [noopNames] same-file noop handler names (#280)
 * @returns {boolean}
 */
function callHasNoopHandler(masked, parenAt, argIndex, noopNames) {
  const arg = callArgText(masked, parenAt, argIndex);
  if (arg === null) return false;
  return isNoopPromiseHandler(arg, noopNames);
}

/**
 * @param {string} original
 * @param {string} masked
 * @returns {number[]}
 */
function findEmptyCatchOffsetsInMasked(original, masked) {
  /** @type {number[]} */
  const offsets = [];
  // Same-file noop handler names for identifier `.catch(handler)` (#280),
  // computed once per file and only when a catch spelling is present.
  const noopNames = masked.includes("catch") ? collectNoopHandlerNames(masked) : undefined;
  let from = 0;
  for (;;) {
    const at = masked.indexOf("catch", from);
    if (at === -1) break;
    from = at + "catch".length;
    const prev = masked[at - 1];
    if (isIdChar(prev)) continue;
    if (prev === ".") {
      // Promise handler: `.catch(...)` / `?.catch(...)`.
      const parenAt = skipWhitespace(masked, at + "catch".length);
      if (masked[parenAt] === "(" && callHasNoopHandler(masked, parenAt, 0, noopNames)) offsets.push(at);
      continue;
    }
    if (isIdChar(masked[at + "catch".length])) continue; // e.g. `catcher`
    let i = skipWhitespace(masked, at + "catch".length);
    if (masked[i] === "(") {
      const end = findMatching(masked, i, "(", ")");
      if (end === -1) continue;
      i = skipWhitespace(masked, end + 1);
    }
    if (masked[i] !== "{") continue;
    const close = findMatching(masked, i, "{", "}");
    if (close === -1) continue;
    if (isNoopBody(masked.slice(i + 1, close))) offsets.push(at);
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
    if (masked[at - 1] !== ".") continue;
    if (!startsWithWord(masked, at, "then")) continue;
    const parenAt = skipWhitespace(masked, at + "then".length);
    if (masked[parenAt] === "(" && callHasNoopHandler(masked, parenAt, 1, noopNames)) offsets.push(at);
  }
  // Bracketed promise forms: `p["catch"](() => {})`, `p["then"](ok, () => {})`.
  let bFrom = 0;
  for (;;) {
    const at = masked.indexOf("[", bFrom);
    if (at === -1) break;
    bFrom = at + 1;
    const br = bracketString(original, masked, at);
    if (br === undefined || (br.content !== "catch" && br.content !== "then")) continue;
    const parenAt = skipWhitespace(masked, br.end);
    if (
      masked[parenAt] === "(" &&
      callHasNoopHandler(masked, parenAt, br.content === "catch" ? 0 : 1, noopNames)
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

/**
 * @param {string} original
 * @param {string} masked
 * @returns {boolean}
 */
function hasFocusedOrSkippedInMasked(original, masked) {
  // Dotted forms: `.skip(...)`, `.skipIf(cond)(...)`, `.if(cond)(...)`,
  // `.only (`, `.skip\n(`, `.only.concurrent(`, whitespace/newline/comment
  // between the dot and the modifier (`test. skip`, `test.\nskip`,
  // `test./*c*/skip`, #507), and unicode-escaped identifiers
  // (`.\u0073kip(...)`, #506).
  let from = 0;
  for (;;) {
    const at = masked.indexOf(".", from);
    if (at === -1) break;
    from = at + 1;
    const ident = readIdentifierAt(masked, skipWhitespace(masked, at + 1));
    if (
      ident !== undefined &&
      FOCUSED_OR_SKIPPED_WORDS.has(ident.value) &&
      isModifierCall(original, masked, ident.end)
    ) {
      return true;
    }
  }
  // Bracketed forms: `test["only"](...)`, `test [ 'skip' ] (...)`,
  // `test["skipIf"](...)`, escaped strings (`test["\u0073kip"]`, #506).
  from = 0;
  for (;;) {
    const at = masked.indexOf("[", from);
    if (at === -1) break;
    from = at + 1;
    const br = bracketString(original, masked, at);
    if (br === undefined) continue;
    if (
      FOCUSED_OR_SKIPPED_WORDS.has(br.content) &&
      isModifierCall(original, masked, br.end)
    ) {
      return true;
    }
  }
  // Bare forms: `xit (`, `xdescribe\n(`.
  for (const word of ["xdescribe", "xit"]) {
    from = 0;
    for (;;) {
      const at = masked.indexOf(word, from);
      if (at === -1) break;
      from = at + word.length;
      if (isIdChar(masked[at - 1])) continue;
      if (!startsWithWord(masked, at, word)) continue;
      if (masked[skipWhitespace(masked, at + word.length)] === "(") return true;
    }
  }
  return false;
}

/**
 * True when `text` focuses/skips a test in any recognised spelling
 * (including `.skipIf`/`.if`, chained and escaped forms — #506).
 * @param {string} text
 * @returns {boolean}
 */
export function hasFocusedOrSkippedTest(text) {
  return hasFocusedOrSkippedInMasked(text, maskNonCode(text));
}

/**
 * Explicit `any` in a type position in masked text (#281): a standalone
 * `any` word whose previous non-whitespace token is a type introducer
 * (`:`, `<`, `,`, `(`, `|`, `&`, `[`, `=`, `?`) or one of the keywords
 * `as`/`extends`/`satisfies`/`is`/`readonly`/`keyof` (#508). Member access
 * (`x.any`), calls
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
    if (prevCh === "(") {
      // Call argument `f(any)` vs grouping/tuple `(any)`: a call's paren
      // follows an operand (identifier, `)`, `]`); anything else groups.
      let q = p - 1;
      while (q >= 0 && isWhitespace(masked[q])) q -= 1;
      const beforeParen = q >= 0 ? (masked[q] ?? "") : "";
      if (isIdChar(beforeParen) || beforeParen === ")" || beforeParen === "]" || beforeParen === ".") continue;
      return true;
    }
    if (prevCh === ":" || prevCh === "<" || prevCh === "," || prevCh === "|" || prevCh === "&" || prevCh === "[" || prevCh === "=" || prevCh === "?") {
      return true;
    }
  }
}

/**
 * `@ts-ignore`/`@ts-nocheck`/`@ts-expect-error` directive in comment
 * position (#281/#509): the occurrence must sit in masked-out (non-code)
 * text and its line prefix must end at a comment opener (`//`, `/*`, or a
 * docblock `*`), so the same spelling inside a string literal is not
 * flagged.
 * @param {string} original
 * @param {string} masked
 * @returns {boolean}
 */
function hasTsIgnoreInText(original, masked) {
  for (const needle of ["@ts-ignore", "@ts-nocheck", "@ts-expect-error"]) {
    let from = 0;
    for (;;) {
      const at = original.indexOf(needle, from);
      if (at === -1) break;
      from = at + needle.length;
      const m = masked[at];
      if (m === undefined || !isWhitespace(m)) continue;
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
 * @returns {boolean}
 */
function hasExplicitAnyOrTsIgnoreInMasked(original, masked) {
  return hasExplicitAnyInMasked(masked) || hasTsIgnoreInText(original, masked);
}

/**
 * True when `text` uses an explicit `any` type or a
 * `@ts-ignore`/`@ts-nocheck`/`@ts-expect-error` directive (#281/#509;
 * gated in src/ only).
 * @param {string} text
 * @returns {boolean}
 */
export function hasExplicitAnyOrTsIgnore(text) {
  return hasExplicitAnyOrTsIgnoreInMasked(text, maskNonCode(text));
}

/** @type {string[]} */
const violations = [];

/**
 * @param {string} path
 */
function check(path) {
  const rel = relative(ROOT, path);
  const text = readFileSync(path, "utf8");
  if (LEGACY_REF.test(text)) violations.push(`${rel}: references legacy_quarantine/ (forbidden in greenfield tree)`);
  const masked = maskNonCode(text);
  if (hasFocusedOrSkippedInMasked(text, masked)) violations.push(`${rel}: focused/skipped test (.skip/.skipIf/.only/.if/xit/xdescribe)`);
  if (rel.startsWith("src/") && findEmptyCatchOffsetsInMasked(text, masked).length > 0) violations.push(`${rel}: empty catch block (fail-open)`);
  if (rel.startsWith("src/") && hasExplicitAnyOrTsIgnoreInMasked(text, masked)) violations.push(`${rel}: explicit any or @ts-ignore/@ts-nocheck/@ts-expect-error (no-suppression gate, #281)`);
}

/**
 * @param {string} dir
 */
function walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules") continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path);
    else if (SOURCE_EXTENSIONS.some((ext) => entry.name.endsWith(ext))) check(path);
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
 */
const LOCAL_PATH_ROOTS = ["/home/", "/Users/"];
const LOCAL_PATH_FILE_ROOTS = ["home/", "Users/", "root/"];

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
  scan("file:///", (at) => {
    const rest = at + "file:///".length;
    for (const fileRoot of LOCAL_PATH_FILE_ROOTS) {
      if (text.startsWith(fileRoot, rest)) return rest + fileRoot.length;
    }
    return -1;
  });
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
 * Scan every shipped file named by package.json `files` for machine-local
 * paths (#420). Generated `dist/` output is excluded: it is rebuilt from
 * the listed `src/` entries by scripts/build.mjs (prepack), so its content
 * is source-owned and scanning it would race the rebuild; the listed src
 * entries themselves ARE scanned. Missing entries are skipped (dist may
 * legitimately not exist before a build). Directory entries are walked
 * for source-extension files.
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
  const files = Array.isArray(pkg?.files) ? pkg.files : [];
  /**
   * @param {string} rel
   */
  const checkFile = (rel) => {
    let text;
    try {
      text = readFileSync(join(ROOT, rel), "utf8");
    } catch {
      return;
    }
    for (const offset of findMachineLocalPathOffsets(text)) {
      found.push(
        `${rel}:${lineOfOffset(text, offset)}: machine-local path in shipped file (use ~ / repo-relative form)`,
      );
    }
  };
  for (const entry of files) {
    if (typeof entry !== "string" || entry.startsWith("dist/")) continue;
    const abs = join(ROOT, entry);
    if (!existsSync(abs)) continue;
    let isDir = false;
    try {
      isDir = statSync(abs).isDirectory();
    } catch {
      continue;
    }
    if (!isDir) {
      checkFile(entry);
      continue;
    }
    /** @param {string} dirRel */
    const walkShipped = (dirRel) => {
      for (const child of readdirSync(join(ROOT, dirRel), { withFileTypes: true })) {
        const childRel = `${dirRel}/${child.name}`;
        if (child.isDirectory()) walkShipped(childRel);
        else checkFile(childRel);
      }
    };
    walkShipped(entry);
  }
  return found;
}

function runMain() {
  for (const dir of SOURCE_DIRS) {
    const target = join(ROOT, dir);
    // Only an absent top-level dir is tolerated; traversal errors inside an
    // existing tree propagate and fail lint (CodeRabbit #111).
    if (!existsSync(target)) continue;
    walk(target);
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
