import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// #1308: all five shipped agent prompts misstated the teamwork_board_read
// `sinceSeq` default as 0. Ground truth is the shipped plugin schema
// description in src/plugin/index.ts ("Without since/sinceSeq the most
// recent `limit` messages are returned; with one, the oldest `limit`
// after it", BOARD_READ_DEFAULT_LIMIT = 20): an omitted cursor returns
// the most recent `limit` (default 20), an explicit cursor returns the
// oldest `limit` after it. Omitted != 0. These pins match that semantics
// robustly (case-insensitive, hyphen/space tolerant) on the board_read
// segment of each prompt, not one brittle exact sentence.

const REPO_ROOT = join(import.meta.dir, "..", "..");
const AGENT_FILES = ["coordinator.md", "worker.md", "narrator.md", "monitor.md", "verifier.md"] as const;

function normalized(file: (typeof AGENT_FILES)[number]): string {
  return readFileSync(join(REPO_ROOT, "agents", file), "utf8").replace(/\s+/g, " ");
}

// The board_read transcription: from `teamwork_board_read` in the required-
// parameters inventory up to the following `teamwork_board_wait`.
function boardReadSegment(file: (typeof AGENT_FILES)[number]): string {
  const text = normalized(file);
  const header = text.indexOf("Required parameters");
  const start = text.indexOf("`teamwork_board_read`", header);
  const end = text.indexOf("`teamwork_board_wait`", start);
  if (header === -1 || start === -1 || end === -1) {
    throw new Error(`${file}: board_read transcription segment not found`);
  }
  return text.slice(start, end);
}

describe("#1308 board_read sinceSeq semantics in agent prompts", () => {
  for (const file of AGENT_FILES) {
    test(`${file}: does not claim a sinceSeq default of 0`, () => {
      const segment = boardReadSegment(file);
      expect(
        segment,
        `${file}: board_read segment must not claim sinceSeq defaults to 0 (#1308)`,
      ).not.toMatch(/sinceSeq[^;]{0,120}default\s+0\b/i);
      expect(normalized(file), `${file}: must not retain "default 0" for sinceSeq (#1308)`).not.toMatch(
        /sinceSeq \(non-negative integer, default 0\)/i,
      );
    });

    test(`${file}: states omitted sinceSeq returns the most recent limit (default 20)`, () => {
      const segment = boardReadSegment(file);
      expect(
        segment,
        `${file}: omitted sinceSeq must state most-recent semantics (#1308)`,
      ).toMatch(/omitted[^;]{0,80}most[-\s]recent/i);
      expect(
        segment,
        `${file}: omitted sinceSeq must bind most-recent to \`limit\` and 20 (#1308)`,
      ).toMatch(/most[-\s]recent[^;]{0,80}`limit`[^;]{0,40}\b20\b/i);
    });

    test(`${file}: states an explicit sinceSeq returns the oldest limit after the cursor`, () => {
      const segment = boardReadSegment(file);
      expect(
        segment,
        `${file}: explicit/given sinceSeq must state oldest-after-cursor semantics (#1308)`,
      ).toMatch(/(given|explicit)[^;]{0,80}oldest/i);
      expect(segment, `${file}: explicit sinceSeq must state oldest \`limit\` after cursor (#1308)`).toMatch(
        /oldest[-\s]`limit`[-\s]after[-\s]cursor/i,
      );
    });
  }

  test("#1308/#456: five installed prompts stay within the shared 6200-word budget", () => {
    let totalWords = 0;
    let coordinatorWords = 0;
    for (const file of AGENT_FILES) {
      const words = normalized(file).split(/\s+/).filter(Boolean).length;
      totalWords += words;
      if (file === "coordinator.md") coordinatorWords = words;
    }
    expect(coordinatorWords, `coordinator word budget (#456), got ${coordinatorWords}`).toBeLessThanOrEqual(6200);
    expect(totalWords, `installed prompt word budget (#456), got ${totalWords}`).toBeLessThanOrEqual(6200);
  });
});
