#!/usr/bin/env node
/**
 * Zero-dependency lint for the greenfield tree (M2):
 *  1. no imports/refs into legacy_quarantine/ from src/ or tests/
 *  2. no focused/skipped tests (.skip( .only( xit( xdescribe() in src/ or tests/
 *  3. no fail-open empty catch blocks (`catch {}`) in src/
 * Exits 1 listing every violation; otherwise prints a one-line summary.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

// fileURLToPath decodes %20 etc.; URL.pathname keeps escapes and breaks
// scans on spaced checkout paths (CodeRabbit #111).
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SOURCE_DIRS = ["src", "tests"];
const SKIP_TEST = /\.skip\(|\.only\(|\bxit\(|\bxdescribe\(/;
const LEGACY_REF = /legacy_quarantine/;
// Single-char JS whitespace test (\s semantics incl. U+00A0/U+2028/U+FEFF):
// linear Set lookup, no regex — importing the old \s* regex here would
// reintroduce the S8786 super-linear pattern this scanner replaced.
const CATCH_WHITESPACE = new Set([
  " ", "\t", "\n", "\v", "\f", "\r", "\u00a0", "\u1680", "\u2000", "\u2001",
  "\u2002", "\u2003", "\u2004", "\u2005", "\u2006", "\u2007", "\u2008",
  "\u2009", "\u200a", "\u2028", "\u2029", "\u202f", "\u205f", "\u3000", "\ufeff",
]);

function isCatchWhitespace(ch) {
  return CATCH_WHITESPACE.has(ch);
}

function skipCatchWhitespace(text, i) {
  let at = i;
  while (at < text.length && isCatchWhitespace(text[at])) at += 1;
  return at;
}

// Index just past the matching ")" for the "(" at `start`, or -1 if unclosed.
function catchParenEnd(text, start) {
  let depth = 0;
  for (let i = start; i < text.length; i += 1) {
    if (text[i] === "(") depth += 1;
    else if (text[i] === ")") {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

// Index of the "{" opening a catch body at/after `start` (after an optional
// parenthesized binding), or -1 when the shape does not match.
function catchBodyStart(text, start) {
  let i = skipCatchWhitespace(text, start);
  if (text[i] === "(") {
    const end = catchParenEnd(text, i);
    if (end === -1) return -1;
    i = skipCatchWhitespace(text, end);
  }
  return text[i] === "{" ? i : -1;
}

function isEmptyCatchBody(text, braceAt) {
  const i = skipCatchWhitespace(text, braceAt + 1);
  return text[i] === "}";
}

// Linear scanner for empty catch blocks: find "catch", skip whitespace,
// optionally skip a parenthesized binding (to its matching close paren),
// skip whitespace, then expect "{" + whitespace + "}".
function hasEmptyCatch(text) {
  let from = 0;
  for (;;) {
    const at = text.indexOf("catch", from);
    if (at === -1) return false;
    const braceAt = catchBodyStart(text, at + "catch".length);
    if (braceAt !== -1 && isEmptyCatchBody(text, braceAt)) return true;
    from = at + "catch".length;
  }
}

const violations = [];

function walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules") continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path);
    else if (/\.(ts|js|mjs)$/.test(entry.name)) check(path);
  }
}

function check(path) {
  const rel = relative(ROOT, path);
  const text = readFileSync(path, "utf8");
  if (LEGACY_REF.test(text)) violations.push(`${rel}: references legacy_quarantine/ (forbidden in greenfield tree)`);
  if (SKIP_TEST.test(text)) violations.push(`${rel}: focused/skipped test (.skip/.only/xit/xdescribe)`);
  if (rel.startsWith("src/") && hasEmptyCatch(text)) violations.push(`${rel}: empty catch block (fail-open)`);
}

for (const dir of SOURCE_DIRS) {
  const target = join(ROOT, dir);
  // Only an absent top-level dir is tolerated; traversal errors inside an
  // existing tree propagate and fail lint (CodeRabbit #111).
  if (!existsSync(target)) continue;
  walk(target);
}

if (violations.length > 0) {
  for (const v of violations) console.error(v);
  process.exit(1);
}
console.log("lint: ok (no legacy refs, no skipped/focused tests, no empty catch in src/)");
