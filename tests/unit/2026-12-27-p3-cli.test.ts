import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MINIMUM_BUN_VERSION, main } from "../../src/cli/index.ts";

// Wave P3 CLI remediation (2026-12-27):
// #917 doctor bun version floor check rejects prerelease suffix at floor triple

const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function makeTemp(label: string): string {
  const root = mkdtempSync(join(tmpdir(), `tw-p3-cli-20261227-${label}-`));
  tempRoots.push(root);
  return root;
}

async function runDoctorWithBun(bunVersion: string): Promise<{ code: number; out: string[]; err: string[] }> {
  const projectDir = makeTemp("bun-floor");
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(["doctor"], {
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
    projectDir,
    probeVersion: (cmd) =>
      cmd === "opencode" ? { status: "ok", version: "2.6.7" } : { status: "ok", version: "2.45.0" },
    bunVersion,
  });
  return { code, out, err };
}

describe("2026-12-27 P3 CLI #917: doctor bun version floor prerelease handling", () => {
  for (const belowFloor of [
    "1.4.4-canary.1",
    "1.4.4-rc.1",
    "1.4.4-canary.1+build.7",
    "1.4.3",
    "1.4.3-canary.1",
  ]) {
    test(`warns when bun version ${belowFloor} is below >=${MINIMUM_BUN_VERSION}`, async () => {
      const { code, out } = await runDoctorWithBun(belowFloor);
      expect(code).toBe(0);
      expect(out).toContain(`bun: ${belowFloor}`);
      expect(
        out.some(
          (line) =>
            line.startsWith(`WARN: bun version ${belowFloor} is below the required >=${MINIMUM_BUN_VERSION}`),
        ),
        `expected bun floor WARN for ${belowFloor}, got: ${JSON.stringify(out)}`,
      ).toBe(true);
    });
  }

  for (const atOrAboveFloor of ["1.4.4", "1.4.4+build.1", "1.4.5-canary.1", "1.5.0"]) {
    test(`does not warn when bun version ${atOrAboveFloor} satisfies >=${MINIMUM_BUN_VERSION}`, async () => {
      const { code, out } = await runDoctorWithBun(atOrAboveFloor);
      expect(code).toBe(0);
      expect(out).toContain(`bun: ${atOrAboveFloor}`);
      expect(
        out.some((line) => line.startsWith("WARN: bun version ")),
        `unexpected bun floor WARN for ${atOrAboveFloor}, got: ${JSON.stringify(out)}`,
      ).toBe(false);
    });
  }
});
