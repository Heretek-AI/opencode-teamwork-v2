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
