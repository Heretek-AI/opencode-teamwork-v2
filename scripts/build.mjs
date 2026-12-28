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
    ch.charCodeAt(0) > 127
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
      i += 2;
      while (i < text.length && !isLineTerminatorChar(text[i] ?? "")) i += 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i += 1;
      if (i < text.length) i += 2;
      continue;
    }
    break;
  }
  return i;
}

/**
 * Resolve JS string/template escape sequences so escaped spellings like
 * `require("f\u0073")` are recognized as bare builtins (#1063).
 * @param {string} raw
 * @returns {string}
 */
function decodeStringLiteralContent(raw) {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i] ?? "";
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    i += 1;
    if (i >= raw.length) break;
    const esc = raw[i] ?? "";
    if (esc === "\r") {
      if (raw[i + 1] === "\n") i += 1;
      continue;
    }
    if (esc === "\n" || esc === "\u2028" || esc === "\u2029") continue;
    if (esc === "x") {
      const hex = raw.slice(i + 1, i + 3);
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        out += String.fromCharCode(Number.parseInt(hex, 16));
        i += 2;
      } else {
        out += "x";
      }
      continue;
    }
    if (esc === "u") {
      if (raw[i + 1] === "{") {
        const close = raw.indexOf("}", i + 2);
        const hex = close === -1 ? "" : raw.slice(i + 2, close);
        if (/^[0-9a-fA-F]+$/.test(hex)) {
          const codePoint = Number.parseInt(hex, 16);
          if (codePoint <= 0x10ffff) {
            out += String.fromCodePoint(codePoint);
            i = close;
          } else {
            out += "u";
          }
        } else {
          out += "u";
        }
      } else {
        const hex = raw.slice(i + 1, i + 5);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          out += String.fromCharCode(Number.parseInt(hex, 16));
          i += 4;
        } else {
          out += "u";
        }
      }
      continue;
    }
    switch (esc) {
      case "b":
        out += "\b";
        break;
      case "f":
        out += "\f";
        break;
      case "n":
        out += "\n";
        break;
      case "r":
        out += "\r";
        break;
      case "t":
        out += "\t";
        break;
      case "v":
        out += "\v";
        break;
      case "0":
        out += "\0";
        break;
      default:
        out += esc;
        break;
    }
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
      i += 1;
      continue;
    }
    if (ch === "]") {
      inClass = false;
      i += 1;
      continue;
    }
    if (ch === "/" && !inClass) {
      i += 1;
      while (i < text.length && isIdPartChar(text[i] ?? "")) i += 1;
      return i;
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
  /** @type {ScannedLiteral[]} */
  const specifiers = [];
  /** @type {Array<{ kind: "template" | "interp", depth: number }>} */
  const stack = [];
  /** @type {TokenKind} */
  let lastToken = "none";
  let lastKeyword = "";
  let lastKeywordWasForDeclaration = false;
  let inModuleClause = false;
  /** @type {Array<{ kind: "call" | "group" | "control" | "function-expr", keyword: string | null, openIndex: number, sawSemicolon: boolean, braceDepth: number }>} */
  const parenContext = [];
  /** @type {boolean[]} */
  const braceContext = [];
  let lastClosedControl = false;
  let lastClosedControlKeyword = null;
  let lastWasArrow = false;
  let lastWasOptionalChain = false;
  let inStatementStart = true;
  let pendingFuncExpr = false;
  let lastClosedFuncExpr = false;
  /** @type {Array<{ parenDepth: number, braceDepth: number }>} */
  const pendingClassExprDepths = [];
  /** @type {number[]} */
  const switchBodyDepths = [];
  /** @type {Array<{ braceDepth: number, parenDepth: number, ternaryDepth: number }>} */
  const pendingSwitchLabels = [];
  /** @type {{ braceDepth: number, parenDepth: number, ternaryDepth: number } | null} */
  let pendingLabelCandidate = null;
  /** @type {Array<{ braceDepth: number, parenDepth: number }>} */
  const ternaryDepths = [];
  let lineBreakBeforeToken = false;
  let i = 0;
  const n = text.length;
  while (i < n) {
    const top = stack[stack.length - 1];
    const ch = text[i] ?? "";
    if (top !== undefined && top.kind === "template") {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === "`") {
        stack.pop();
        i += 1;
        lastToken = "value";
        lastKeyword = "";
        inStatementStart = false;
        continue;
      }
      if (ch === "$" && text[i + 1] === "{") {
        stack.push({ kind: "interp", depth: 1 });
        i += 2;
        lastToken = "punct";
        lastKeyword = "";
        inModuleClause = false;
        inStatementStart = false;
        continue;
      }
      i += 1;
      continue;
    }
    if (isSpaceChar(ch)) {
      if (isLineTerminatorChar(ch)) lineBreakBeforeToken = true;
      i += 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      i += 2;
      while (i < n && !isLineTerminatorChar(text[i] ?? "")) i += 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < n && !(text[i] === "*" && text[i + 1] === "/")) {
        if (isLineTerminatorChar(text[i] ?? "")) lineBreakBeforeToken = true;
        i += 1;
      }
      if (i < n) i += 2;
      continue;
    }
    const lineBreakBefore = lineBreakBeforeToken;
    lineBreakBeforeToken = false;
    const asiAfterRestricted =
      lineBreakBefore &&
      (lastToken === "keyword" || lastToken === "value") &&
      ASI_RESTRICTED_KEYWORDS.has(lastKeyword);
    const afterControlParen = lastClosedControl;
    const afterControlKeyword = afterControlParen ? lastClosedControlKeyword : null;
    lastClosedControl = false;
    lastClosedControlKeyword = null;
    const afterArrow = lastWasArrow;
    lastWasArrow = false;
    const afterOptionalChain = lastWasOptionalChain;
    lastWasOptionalChain = false;
    const afterFuncExprParen = lastClosedFuncExpr;
    lastClosedFuncExpr = false;
    const pendingLabelBefore = pendingLabelCandidate;
    pendingLabelCandidate = null;
    if (ch === "/" && isRegexAllowed(lastToken, lastKeyword)) {
      const end = scanRegexLiteral(text, i);
      if (end !== -1) {
        i = end;
        lastToken = "value";
        lastKeyword = "";
        inStatementStart = false;
        continue;
      }
    }
    if (ch === "'" || ch === '"') {
      const lit = scanQuotedLiteral(text, i);
      if (lit === undefined) {
        i += 1;
        lastToken = "punct";
        lastKeyword = "";
        inStatementStart = false;
        continue;
      }
      i = lit.end;
      lastToken = "value";
      lastKeyword = "";
      inStatementStart = false;
      continue;
    }
    if (ch === "`") {
      stack.push({ kind: "template", depth: 0 });
      i += 1;
      continue;
    }
    if (isIdStartChar(ch)) {
      const start = i;
      i += 1;
      while (i < n && isIdPartChar(text[i] ?? "")) i += 1;
      const word = text.slice(start, i);
      /** @type {boolean} */
      const afterDot = lastToken === "dot";
      const declarationAfterLineBreak =
        (lineBreakBefore && lastToken === "value") || asiAfterRestricted;
      const topParen = parenContext[parenContext.length - 1];
      const inForHeader =
        topParen !== undefined &&
        topParen.kind === "control" &&
        topParen.keyword === "for" &&
        topParen.braceDepth === braceContext.length &&
        !topParen.sawSemicolon;
      const wordAtStatementStart = inStatementStart || asiAfterRestricted;
      if (!afterDot && wordAtStatementStart) {
        pendingLabelCandidate = {
          braceDepth: braceContext.length,
          parenDepth: parenContext.length,
          ternaryDepth: ternaryDepths.length,
        };
      }
      if (word === "require" && !afterDot) {
        const callOpen = findBuiltinCallOpen(text, start, i, parenContext);
        if (callOpen !== -1) {
          const lit = scanCallSpecifierArgument(text, callOpen);
          if (lit !== undefined) specifiers.push(lit);
        }
        lastToken = "value";
        lastKeyword = word;
        inModuleClause = false;
        inStatementStart = false;
        continue;
      } else if (word === "import" && lastToken !== "dot") {
        const k = skipTrivia(text, i);
        const next = text[k] ?? "";
        if (next === "'" || next === '"') {
          const lit = scanQuotedLiteral(text, k);
          if (lit !== undefined) {
            specifiers.push(lit);
            i = lit.end;
            lastToken = "value";
            lastKeyword = "";
            inModuleClause = false;
            inStatementStart = false;
            continue;
          }
        } else if (next === "(") {
          const lit = scanCallSpecifierArgument(text, k);
          if (lit !== undefined) specifiers.push(lit);
          inModuleClause = false;
          lastToken = "value";
          lastKeyword = "";
          inStatementStart = false;
          continue;
        } else if (next === "{" || next === "*" || isIdStartChar(next)) {
          inModuleClause = true;
        } else {
          inModuleClause = false;
        }
        lastToken = "keyword";
        lastKeyword = word;
        inStatementStart = false;
        continue;
      } else if (word === "export" && lastToken !== "dot") {
        const k = skipTrivia(text, i);
        let clause = false;
        if (text[k] === "{" || text[k] === "*") {
          clause = true;
        } else if (isIdStartChar(text[k] ?? "")) {
          if (text.slice(k, k + 4) === "type" && !isIdPartChar(text[k + 4] ?? "")) {
            const k2 = skipTrivia(text, k + 4);
            if (text[k2] === "{" || text[k2] === "*") clause = true;
          }
        }
        inModuleClause = clause;
        lastToken = "keyword";
        lastKeyword = word;
        inStatementStart = true;
        continue;
      } else if (word === "from" && lastToken !== "dot" && inModuleClause) {
        const k = skipTrivia(text, i);
        const next = text[k] ?? "";
        if (next === "'" || next === '"') {
          const lit = scanQuotedLiteral(text, k);
          if (lit !== undefined) {
            specifiers.push(lit);
            i = lit.end;
            lastToken = "value";
            lastKeyword = "";
            inModuleClause = false;
            inStatementStart = false;
            continue;
          }
        }
        lastToken = "value";
        lastKeyword = word;
        inStatementStart = false;
        continue;
      } else if (word === "function" && !afterDot) {
        if (!inStatementStart && !declarationAfterLineBreak) pendingFuncExpr = true;
        lastToken = "keyword";
        lastKeyword = word;
        inStatementStart = false;
        continue;
      } else if (word === "class" && !afterDot) {
        const nextChar = text[skipTrivia(text, i)] ?? "";
        if (
          !inStatementStart &&
          !declarationAfterLineBreak &&
          nextChar !== ":" &&
          nextChar !== "("
        ) {
          pendingClassExprDepths.push({
            parenDepth: parenContext.length,
            braceDepth: braceContext.length,
          });
        }
        lastToken = "keyword";
        lastKeyword = word;
        inStatementStart = false;
        continue;
      } else if (!afterDot && (word === "case" || word === "default")) {
        const switchDepth = switchBodyDepths[switchBodyDepths.length - 1];
        const isDefaultLabel =
          word !== "default" || text[skipTrivia(text, i)] === ":";
        if (
          switchDepth !== undefined &&
          braceContext.length === switchDepth &&
          (word === "case" || isDefaultLabel)
        ) {
          pendingSwitchLabels.push({
            braceDepth: braceContext.length,
            parenDepth: parenContext.length,
            ternaryDepth: ternaryDepths.length,
          });
        }
      }
      if (word === "await" && lastToken === "value" && lastKeyword === "for") {
        // `for await (...)`: keep the pending control-flow keyword so the
        // condition `)` restores statement position after it.
        continue;
      }
      // Track declaration keywords by position, not spelling: a binding
      // named `using` (e.g. `for (const using of /.../)`) must not suppress
      // the real for...of operator. `using` itself is only a declaration
      // keyword at the first for-header position when not directly followed
      // by the `of` operator (unless a second `of` names the binding).
      const firstForHeaderToken =
        topParen !== undefined && skipTrivia(text, topParen.openIndex + 1) === start;
      let wordIsForDeclarationKeyword =
        inForHeader && firstForHeaderToken && FOR_DECLARATION_WORDS.has(word);
      if (wordIsForDeclarationKeyword && word === "using") {
        const nextStart = skipTrivia(text, i);
        let nextEnd = nextStart;
        if (nextStart < n && isIdStartChar(text[nextStart] ?? "")) {
          nextEnd = nextStart + 1;
          while (nextEnd < n && isIdPartChar(text[nextEnd] ?? "")) nextEnd += 1;
        }
        const nextWord = nextEnd > nextStart ? text.slice(nextStart, nextEnd) : "";
        if (nextWord === "of") {
          const afterNext = skipTrivia(text, nextEnd);
          let afterEnd = afterNext;
          if (afterNext < n && isIdStartChar(text[afterNext] ?? "")) {
            afterEnd = afterNext + 1;
            while (afterEnd < n && isIdPartChar(text[afterEnd] ?? "")) afterEnd += 1;
          }
          const afterWord = afterEnd > afterNext ? text.slice(afterNext, afterEnd) : "";
          wordIsForDeclarationKeyword = afterWord === "of";
        }
      }
      // `of` is a regex-allowed keyword only as a for...of operator; in
      // expressions (`of / require("fs") / 2`) it is an identifier operand.
      /** @type {boolean} */
      const isForOfOperator =
        word === "of" &&
        inForHeader &&
        lastToken === "value" &&
        !(FOR_DECLARATION_WORDS.has(lastKeyword) && lastKeywordWasForDeclaration);
      /** @type {boolean} */
      const regexKeyword =
        (word !== "of" || isForOfOperator) &&
        REGEX_ALLOWED_WORDS.has(word) &&
        !afterDot;
      if (word === "async" && !afterDot) {
        // Preserve statement/expression position across `async` so
        // `async function` declarations stay blocks while `async function`
        // expressions remain expression values (#933).
        if (declarationAfterLineBreak) inStatementStart = true;
      } else if (
        !afterDot &&
        (word === "else" ||
          word === "do" ||
          word === "try" ||
          word === "finally" ||
          word === "default")
      ) {
        inStatementStart = true;
      } else {
        inStatementStart = false;
      }
      lastToken = regexKeyword ? "keyword" : "value";
      lastKeyword = afterDot ? "" : word;
      lastKeywordWasForDeclaration = afterDot ? false : wordIsForDeclarationKeyword;
      continue;
    }
    if (ch >= "0" && ch <= "9") {
      i = scanNumberLiteral(text, i);
      lastToken = "value";
      lastKeyword = "";
      inStatementStart = false;
      continue;
    }
    if (top !== undefined && top.kind === "interp") {
      if (ch === "{") {
        top.depth += 1;
      } else if (ch === "}") {
        top.depth -= 1;
        if (top.depth === 0) {
          stack.pop();
          i += 1;
          continue;
        }
      }
    }
    if (ch === "?" && text[i + 1] === ".") {
      i += 2;
      lastToken = "dot";
      lastKeyword = "";
      lastWasOptionalChain = true;
      inStatementStart = false;
      continue;
    }
    if (ch === "?" && text[i + 1] === "?") {
      i += 2;
      lastToken = "punct";
      lastKeyword = "";
      inStatementStart = false;
      continue;
    }
    if (ch === "?") {
      ternaryDepths.push({ braceDepth: braceContext.length, parenDepth: parenContext.length });
      i += 1;
      lastToken = "punct";
      lastKeyword = "";
      inStatementStart = false;
      continue;
    }
    if (ch === ":") {
      const pendingLabel = pendingSwitchLabels[pendingSwitchLabels.length - 1];
      if (
        pendingLabel !== undefined &&
        pendingLabel.braceDepth === braceContext.length &&
        pendingLabel.parenDepth === parenContext.length &&
        pendingLabel.ternaryDepth === ternaryDepths.length
      ) {
        pendingSwitchLabels.pop();
        i += 1;
        lastToken = "none";
        lastKeyword = "";
        inStatementStart = true;
        if (inModuleClause) inModuleClause = false;
        continue;
      }
      if (
        pendingLabelBefore !== null &&
        pendingLabelBefore.braceDepth === braceContext.length &&
        pendingLabelBefore.parenDepth === parenContext.length &&
        pendingLabelBefore.ternaryDepth === ternaryDepths.length
      ) {
        i += 1;
        lastToken = "none";
        lastKeyword = "";
        inStatementStart = true;
        if (inModuleClause) inModuleClause = false;
        continue;
      }
      const ternary = ternaryDepths[ternaryDepths.length - 1];
      if (
        ternary !== undefined &&
        ternary.braceDepth === braceContext.length &&
        ternary.parenDepth === parenContext.length
      ) {
        ternaryDepths.pop();
      }
      i += 1;
      lastToken = "punct";
      lastKeyword = "";
      inStatementStart = false;
      continue;
    }
    if (text.startsWith("...", i)) {
      i += 3;
      lastToken = "punct";
      lastKeyword = "";
      inStatementStart = false;
      if (inModuleClause) inModuleClause = false;
      continue;
    }
    if ((ch === "+" && text[i + 1] === "+") || (ch === "-" && text[i + 1] === "-")) {
      i += 2;
      if (lastToken !== "value") lastToken = "punct";
      lastKeyword = "";
      inStatementStart = false;
      if (inModuleClause) inModuleClause = false;
      continue;
    }
    if (ch === ".") {
      i += 1;
      lastToken = "dot";
      lastKeyword = "";
      inStatementStart = false;
      if (inModuleClause) inModuleClause = false;
      continue;
    }
    if (ch === "(") {
      const control =
        (lastToken === "keyword" || lastToken === "value") &&
        CONTROL_FLOW_PAREN_WORDS.has(lastKeyword);
      /** @type {"call" | "group" | "control" | "function-expr"} */
      let frameKind = "group";
      let frameKeyword = null;
      if (pendingFuncExpr) {
        frameKind = "function-expr";
        pendingFuncExpr = false;
      } else if (control) {
        frameKind = "control";
        frameKeyword = lastKeyword;
      } else if (lastToken === "value" || afterOptionalChain) {
        frameKind = "call";
      }
      parenContext.push({
        kind: frameKind,
        keyword: frameKeyword,
        openIndex: i,
        sawSemicolon: false,
        braceDepth: braceContext.length,
      });
      i += 1;
      lastToken = "punct";
      lastKeyword = "";
      inStatementStart = false;
      if (inModuleClause) inModuleClause = false;
      continue;
    }
    if (ch === ")") {
      // `)` ending a control-flow condition (`if (x) /re/`) returns to
      // statement position, where `/` starts a regex; a call/group `)`
      // still ends an operand (`(a) / b` is division) (#776).
      // `)` ending a function expression parameter list flags its body `{`
      // as an expression brace (#933).
      const closedFrame = parenContext.pop();
      const isFuncExpr = closedFrame?.kind === "function-expr";
      const control = closedFrame?.kind === "control";
      lastClosedControl = control;
      lastClosedControlKeyword = control ? closedFrame?.keyword ?? null : null;
      lastClosedFuncExpr = isFuncExpr;
      i += 1;
      lastToken = control ? "punct" : "value";
      lastKeyword = "";
      inStatementStart = control;
      if (inModuleClause) inModuleClause = false;
      continue;
    }
    if (ch === "]") {
      i += 1;
      lastToken = "value";
      lastKeyword = "";
      inStatementStart = false;
      if (inModuleClause) inModuleClause = false;
      continue;
    }
    if (ch === "{") {
      // Object-literal, function-expression, and class-expression braces end
      // an expression operand (following `/` is division); statement blocks
      // end at statement position (following `/` starts a regex) (#776/#933).
      let isClassExprBrace = false;
      const pendingClassExpr = pendingClassExprDepths[pendingClassExprDepths.length - 1];
      if (
        !afterFuncExprParen &&
        pendingClassExpr !== undefined &&
        pendingClassExpr.parenDepth === parenContext.length &&
        pendingClassExpr.braceDepth === braceContext.length
      ) {
        pendingClassExprDepths.pop();
        isClassExprBrace = true;
      }
      const objectBrace =
        isClassExprBrace ||
        afterFuncExprParen ||
        (!afterControlParen &&
          !afterArrow &&
          !asiAfterRestricted &&
          (lastToken === "punct" ||
            (lastToken === "keyword" && OBJECT_EXPR_KEYWORDS.has(lastKeyword))));
      braceContext.push(objectBrace);
      if (afterControlParen && afterControlKeyword === "switch") {
        switchBodyDepths.push(braceContext.length);
      }
      pendingFuncExpr = false;
      i += 1;
      lastToken = "punct";
      lastKeyword = "";
      inStatementStart = !objectBrace || afterFuncExprParen || isClassExprBrace;
      continue;
    }
    if (ch === "}") {
      const closingBraceDepth = braceContext.length;
      if (
        switchBodyDepths.length > 0 &&
        switchBodyDepths[switchBodyDepths.length - 1] === closingBraceDepth
      ) {
        switchBodyDepths.pop();
        while (
          pendingSwitchLabels.length > 0 &&
          (pendingSwitchLabels[pendingSwitchLabels.length - 1]?.braceDepth ?? 0) >=
            closingBraceDepth
        ) {
          pendingSwitchLabels.pop();
        }
      }
      const objectBrace = braceContext.pop() === true;
      pendingFuncExpr = false;
      i += 1;
      lastToken = objectBrace ? "value" : "punct";
      lastKeyword = "";
      inStatementStart = !objectBrace;
      continue;
    }
    if (ch === ";") {
      const topForFrame = parenContext[parenContext.length - 1];
      if (
        topForFrame !== undefined &&
        topForFrame.kind === "control" &&
        topForFrame.keyword === "for" &&
        topForFrame.braceDepth === braceContext.length
      ) {
        topForFrame.sawSemicolon = true;
      }
      pendingFuncExpr = false;
      i += 1;
      lastToken = "none";
      lastKeyword = "";
      inStatementStart = true;
      if (inModuleClause) inModuleClause = false;
      continue;
    }
    if (ch === "=" && text[i + 1] === ">") {
      i += 2;
      lastToken = "punct";
      lastKeyword = "";
      lastWasArrow = true;
      inStatementStart = false;
      if (inModuleClause) inModuleClause = false;
      continue;
    }
    if (ch === "*" || ch === ",") {
      i += 1;
      lastToken = "punct";
      lastKeyword = "";
      inStatementStart = false;
      continue;
    }
    i += 1;
    lastToken = "punct";
    lastKeyword = "";
    inStatementStart = false;
    if (inModuleClause) inModuleClause = false;
  }
  return specifiers;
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

  // #666: Bun strips `node:` in --target=bun output; restore the node:
  // spelling in both bundles (and fail if any bare builtin remains) so
  // the shipped artifacts match the header claim.
  normalizeBuiltinSpecifiers(join(DIST_DIR, "plugin", "index.js"));
  normalizeBuiltinSpecifiers(join(DIST_DIR, "cli", "index.js"));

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

  console.error("build: ok (dist/core/index.js via tsc; dist/plugin/index.js + dist/cli/index.js bundled standalone; bin chmod 0755)");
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
