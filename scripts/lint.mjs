#!/usr/bin/env node
/**
 * Zero-dependency lint for the greenfield tree (M2):
 *  1. no imports/refs into legacy_quarantine/ from src/ or tests/
 *  2. no focused/skipped tests (.skip( .only( xit( xdescribe() in src/ or tests/
 *  3. no fail-open empty catch blocks (`catch {}`) in src/
 * Exits 1 listing every violation; otherwise prints a one-line summary.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname;
const SOURCE_DIRS = ["src", "tests"];
const SKIP_TEST = /\.skip\(|\.only\(|\bxit\(|\bxdescribe\(/;
const LEGACY_REF = /legacy_quarantine/;
const EMPTY_CATCH = /catch\s*(\([^)]*\))?\s*\{\s*\}/;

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
  if (rel.startsWith("src/") && EMPTY_CATCH.test(text)) violations.push(`${rel}: empty catch block (fail-open)`);
}

for (const dir of SOURCE_DIRS) {
  try {
    walk(join(ROOT, dir));
  } catch {
    // Directory created later in the milestone layout; nothing to lint yet.
  }
}

if (violations.length > 0) {
  for (const v of violations) console.error(v);
  process.exit(1);
}
console.log("lint: ok (no legacy refs, no skipped/focused tests, no empty catch in src/)");
