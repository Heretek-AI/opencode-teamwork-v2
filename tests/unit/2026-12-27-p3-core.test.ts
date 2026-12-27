import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  RunError,
  createRun,
  loadRun,
  setRunTitle,
  type RunErrorCode,
} from "../../src/core/index.ts";

// Wave P3 (2026-12-27) core regression tests for #910.

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

function makeBase(label: string) {
  const root = mkdtempSync(join(tmpdir(), `teamwork-20261227-p3-core-${label}-`));
  tempDirs.push(root);
  const project = join(root, "proj");
  const xdgDataHome = join(root, "xdg");
  mkdirSync(project, { recursive: true });
  mkdirSync(xdgDataHome, { recursive: true });
  return { root, project, opts: { xdgDataHome } };
}

function expectCode(fn: () => unknown, code: RunErrorCode): void {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(RunError);
    expect((err as RunError).code).toBe(code);
    return;
  }
  throw new Error(`expected RunError(${code}), but call succeeded`);
}

describe("#910 parseRunRecord title non-empty parity with setRunTitle", () => {
  test("loadRun rejects empty and whitespace-only titles with invalid_json", () => {
    const base = makeBase("910-title");
    const run = createRun(base.project, { runId: "title-empty-repro", ...base.opts });
    const runPath = join(run.runDir, "run.json");
    const original = JSON.parse(readFileSync(runPath, "utf8")) as Record<string, unknown>;

    for (const bad of ["", " ", "   ", "\u00a0"]) {
      writeFileSync(runPath, JSON.stringify({ ...original, title: bad }));
      expectCode(() => loadRun(run.runDir, base.opts), "invalid_json");
      expectCode(() => setRunTitle(run.runDir, bad, base.opts), "invalid_input");
    }

    // Absent title and valid non-empty title remain readable.
    writeFileSync(runPath, JSON.stringify(original));
    expect(loadRun(run.runDir, base.opts).title).toBeUndefined();

    writeFileSync(runPath, JSON.stringify({ ...original, title: "Valid title" }));
    expect(loadRun(run.runDir, base.opts).title).toBe("Valid title");
  });
});
