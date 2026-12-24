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
 * specifiers in the bundles back to `node:` form after bundling and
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
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  if (result.stdout !== null && result.stdout.length > 0) {
    process.stderr.write(result.stdout);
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

/**
 * Rewrite bare builtin specifiers (`from "fs"`, `import("path")`, ...)
 * to their `node:` form in a finished bundle, keeping the header claim
 * above true for the shipped artifact (#666). `--target=bun` is kept for
 * the bundles themselves (CLI shebang, `import.meta.main`); only the
 * specifier spelling is normalized afterwards, and a residual bare
 * builtin fails the build instead of shipping a false claim.
 * @param {string} file bundle path inside dist/
 */
function normalizeBuiltinSpecifiers(file) {
  const pattern = /\b(from|import|require)(\s*\(?\s*)(["'])([A-Za-z0-9_/.-]+)\3/g;
  const text = readFileSync(file, "utf8");
  let rewritten = "";
  let lastIndex = 0;
  for (const match of text.matchAll(pattern)) {
    const specifier = match[4] ?? "";
    if (!BARE_BUILTIN_SPECIFIERS.has(specifier)) continue;
    const quote = match[3] ?? '"';
    rewritten += text.slice(lastIndex, match.index);
    rewritten += `${match[1] ?? ""}${match[2] ?? ""}${quote}node:${specifier}${quote}`;
    lastIndex = match.index + match[0].length;
  }
  rewritten += text.slice(lastIndex);
  if (rewritten !== text) writeFileSync(file, rewritten);
  for (const match of rewritten.matchAll(pattern)) {
    const specifier = match[4] ?? "";
    if (BARE_BUILTIN_SPECIFIERS.has(specifier)) {
      fail(`bundle ${file} still references bare builtin specifier "${specifier}" (node:-only claim)`);
    }
  }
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

try {
  main();
} catch (error) {
  if (!(error instanceof BuildFailure)) throw error;
  // Setting exitCode instead of calling process.exit lets queued stderr
  // writes (child diagnostics + this failure line) flush before exit.
  console.error(`build: ${error.message}`);
  process.exitCode = 1;
}
