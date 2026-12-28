#!/usr/bin/env node
/**
 * Release preflight for the tag-triggered npm trusted-publishing workflow.
 *
 * Validates the manifest fields npm's OIDC trusted publishing depends on
 * (`repository.url` must exactly match the GitHub repository, and only
 * `publishConfig.access` may be set because npm applies the tarball's
 * publishConfig during publish), the CHANGELOG entry for the version, and —
 * on a tag push or with `--tag` — that the tag matches `package.json`.
 *
 * Usage: node scripts/check-release.mjs [--require-clean] [--tag <tag>]
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const REPOSITORY_URL = /^git\+https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\.git$/;
const TAG_NAME = /^v[0-9A-Za-z][0-9A-Za-z._-]{0,63}$/;

/**
 * @param {string} message
 * @returns {never}
 */
function fail(message) {
  console.error(`check-release: ${message}`);
  process.exit(1);
}

/**
 * @param {string} value
 * @returns {string}
 */
function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * @param {string[]} argv
 * @returns {{ requireClean: boolean, tag: string | null }}
 */
function parseArgs(argv) {
  let requireClean = false;
  let tag = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--require-clean") {
      requireClean = true;
      continue;
    }
    if (arg === "--tag") {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) fail("--tag requires a value");
      tag = next;
      i += 1;
      continue;
    }
    fail(`unknown argument: ${String(arg)}`);
  }
  return { requireClean, tag };
}

const { requireClean, tag: tagOption } = parseArgs(process.argv.slice(2));

let pkg;
try {
  pkg = JSON.parse(readFileSync(`${ROOT}/package.json`, "utf8"));
} catch (error) {
  fail(`cannot read package.json (${error instanceof Error ? error.message : String(error)})`);
}

if (pkg === null || typeof pkg !== "object" || Array.isArray(pkg)) {
  fail("package.json is not an object");
}
if (typeof pkg.name !== "string" || pkg.name.length === 0) {
  fail("package.json name must be a non-empty string");
}
if (typeof pkg.version !== "string" || !SEMVER.test(pkg.version)) {
  fail(`package.json version is not a valid semver version: ${JSON.stringify(pkg.version)}`);
}

const repositoryUrl = pkg.repository?.url;
if (typeof repositoryUrl !== "string" || !REPOSITORY_URL.test(repositoryUrl)) {
  fail(`package.json repository.url must be a git+https GitHub URL: ${JSON.stringify(repositoryUrl)}`);
}
const githubRepository = process.env.GITHUB_REPOSITORY;
if (typeof githubRepository === "string" && githubRepository.length > 0) {
  const expected = `git+https://github.com/${githubRepository}.git`;
  if (repositoryUrl !== expected) {
    fail(`package.json repository.url ${JSON.stringify(repositoryUrl)} does not match ${JSON.stringify(expected)}`);
  }
}

const publishConfig = pkg.publishConfig;
if (publishConfig === null || typeof publishConfig !== "object" || Array.isArray(publishConfig)) {
  fail("package.json publishConfig must be an object with access: \"public\"");
}
const forbiddenPublishConfig = Object.keys(publishConfig).filter((key) => key !== "access");
if (forbiddenPublishConfig.length > 0) {
  fail(`publishConfig has forbidden key(s) ${forbiddenPublishConfig.join(", ")}; only "access" is allowed`);
}
if (publishConfig.access !== "public") {
  fail(`publishConfig.access must be "public": ${JSON.stringify(publishConfig.access)}`);
}

let changelog;
try {
  changelog = readFileSync(`${ROOT}/CHANGELOG.md`, "utf8");
} catch (error) {
  fail(`cannot read CHANGELOG.md (${error instanceof Error ? error.message : String(error)})`);
}
const entry = new RegExp(`^## \\[${escapeRegExp(pkg.version)}\\] - \\d{4}-\\d{2}-\\d{2}`, "m");
if (!entry.test(changelog)) {
  fail(`CHANGELOG.md has no dated "## [${pkg.version}]" entry`);
}

if (requireClean) {
  let status;
  try {
    status = execFileSync("git", ["status", "--porcelain"], { cwd: ROOT, encoding: "utf8" });
  } catch (error) {
    fail(`git status failed (${error instanceof Error ? error.message : String(error)})`);
  }
  if (status.trim().length > 0) {
    fail(`worktree is not clean:\n${status.trim()}`);
  }
}

const envTag =
  process.env.GITHUB_REF_TYPE === "tag" && typeof process.env.GITHUB_REF_NAME === "string"
    ? process.env.GITHUB_REF_NAME
    : null;
const tag = tagOption ?? envTag;
if (tag !== null) {
  if (!TAG_NAME.test(tag)) {
    fail(`invalid release tag name: ${JSON.stringify(tag)}`);
  }
  const expected = `v${pkg.version}`;
  if (tag !== expected) {
    fail(`tag ${tag} does not match package.json ${expected}`);
  }
}

console.log(`release checks ok: ${pkg.name}@${pkg.version}${tag === null ? "" : ` (tag ${tag})`}`);
