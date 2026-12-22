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
 * `node:` builtins.
 *
 * Artifacts: dist/core/index.js (tsc), dist/plugin/index.js and
 * dist/cli/index.js (single-file bundles). `dist/` is gitignored;
 * `bun run build` / `prepack` regenerate it.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// resolve() strips the trailing slash fileURLToPath keeps for the root
// URL, so dirname(DIST_DIR) below compares equal to ROOT exactly.
const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const DIST_DIR = join(ROOT, "dist");

/**
 * @param {string} message
 */
function fail(message) {
  console.error(`build: ${message}`);
  process.exit(1);
}

/**
 * @param {string} label
 * @param {string} command
 * @param {string[]} args
 */
function runStep(label, command, args) {
  const result = spawnSync(command, args, { cwd: ROOT, stdio: "inherit" });
  if (result.error !== undefined) {
    fail(`${label} could not start (${result.error.message}); command: ${command} ${args.join(" ")}`);
  }
  if (result.status !== 0) {
    fail(`${label} exited with code ${result.status ?? "unknown"}`);
  }
}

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

console.log("build: ok (dist/core/index.js via tsc; dist/plugin/index.js + dist/cli/index.js bundled standalone; bin chmod 0755)");
