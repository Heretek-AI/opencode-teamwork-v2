import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Deterministic repo-only guards for 2026-12-25 P3 docs-gt (#688/#738/#759/
 * #760/#761/#762/#777/#778).
 *
 * Reads only committed repository files (no host binary, SQLite store,
 * network access, or agy execution). Each guard fails on the pre-fix
 * docs/config and passes once the documented surface matches shipped
 * reality.
 */

const REPO_ROOT = join(import.meta.dir, "..", "..");

function readRepo(rel: string): string {
  return readFileSync(join(REPO_ROOT, rel), "utf8");
}

const GT = readRepo("docs/GROUND_TRUTH.md");
const SECURITY = readRepo("SECURITY.md");
const PACKAGE_JSON_TEXT = readRepo("package.json");
const CODEOWNERS = readRepo(".github/CODEOWNERS");

function sectionBetween(
  text: string,
  startHeading: RegExp,
  endHeading: RegExp,
): string {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => startHeading.test(line));
  if (start < 0) return "";
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (endHeading.test(lines[i] ?? "")) {
      end = i;
      break;
    }
  }
  return lines.slice(start + 1, end).join("\n");
}

const GT_S41 = sectionBetween(GT, /^### 4\.1/, /^### 4\.2/);
const GT_S8 = sectionBetween(GT, /^## 8\./, /^## 9\./);
const GT_S11 = sectionBetween(GT, /^## 11\./, /^## /);

function windowsAround(text: string, needle: string, radius: number): string[] {
  const windows: string[] = [];
  let from = 0;
  while (from <= text.length) {
    const index = text.indexOf(needle, from);
    if (index < 0) break;
    windows.push(
      text.slice(
        Math.max(0, index - radius),
        Math.min(text.length, index + needle.length + radius),
      ),
    );
    from = index + needle.length;
  }
  return windows;
}

function bulletBlocks(section: string): string[] {
  const blocks: string[] = [];
  let current: string[] = [];
  const flush = (): void => {
    if (current.length > 0) {
      blocks.push(current.join("\n"));
      current = [];
    }
  };
  for (const line of section.split("\n")) {
    if (/^#{1,6}\s/.test(line)) {
      flush();
      continue;
    }
    if (/^-\s+/.test(line)) {
      flush();
      current.push(line);
      continue;
    }
    if (current.length > 0) current.push(line);
  }
  flush();
  return blocks;
}

function tokenSegments(
  text: string,
  pattern: RegExp,
): Array<{ token: string; segment: string }> {
  const tokens = Array.from(text.matchAll(pattern), (match) => {
    const start = match.index ?? 0;
    return { token: match[0], start, end: start + match[0].length };
  });
  return tokens.map((token, index) => {
    const next = tokens[index + 1];
    return {
      token: token.token,
      segment: text.slice(token.end, next ? next.start : text.length),
    };
  });
}

describe("2026-12-25 P3 docs-gt guards (#688/#738/#759/#760/#761/#762/#777/#778)", () => {
  test("#688 GT §8 central summary index records 26 columns, summarystore_meta(key,value), 10 tables and dated recount", () => {
    const problems: string[] = [];
    const centralBlocks = bulletBlocks(GT_S8).filter((block) =>
      /conversation_summaries|summarystore_meta|Central index|conversations_fts/i.test(
        block,
      ),
    );
    if (centralBlocks.length === 0) {
      problems.push(
        "GT §8 omits the central conversation_summaries index bullet",
      );
    } else {
      const passage = centralBlocks.join("\n\n");
      if (
        !/conversation_summaries/.test(passage) ||
        !/\b26\s*[- ]?columns?\b|\b26\s+columns?\b/i.test(passage)
      ) {
        problems.push(
          "GT §8 does not record 26 columns for conversation_summaries",
        );
      }
      if (!passage.includes("summarystore_meta")) {
        problems.push("GT §8 omits the summarystore_meta table");
      } else {
        const metaWindows = windowsAround(passage, "summarystore_meta", 160);
        if (
          !metaWindows.some(
            (window) => /\bkey\b/i.test(window) && /\bvalue\b/i.test(window),
          )
        ) {
          problems.push(
            "GT §8 does not list summarystore_meta columns (key, value)",
          );
        }
      }
      const requiredTables = [
        "conversation_summaries",
        "summarystore_meta",
        "conversation_parents",
        "conversations_fts",
        "search_schema_version",
      ];
      const missingTables = requiredTables.filter(
        (table) => !passage.includes(table),
      );
      if (missingTables.length > 0) {
        problems.push(
          `GT §8 central index omits tables: ${missingTables.join(", ")}`,
        );
      }
      const shadowNames = [
        "conversations_fts_config",
        "conversations_fts_content",
        "conversations_fts_data",
        "conversations_fts_docsize",
        "conversations_fts_idx",
      ];
      const explicitShadows = shadowNames.every((name) =>
        passage.includes(name),
      );
      const shadowPrefixes = ["config", "content", "data", "docsize", "idx"];
      const suffixShadows =
        /\bshadows?\b/i.test(passage) &&
        shadowPrefixes.every((suffix) =>
          new RegExp(`\\b${suffix}\\b`).test(passage),
        );
      const shadowWorded =
        /(?:\b(?:five|5)\b[^.\n]{0,30}\bshadows?\b|\bshadows?\b[^.\n]{0,30}\b(?:five|5)\b)/i.test(
          passage,
        );
      if (!explicitShadows && !suffixShadows && !shadowWorded) {
        problems.push(
          "GT §8 central index must enumerate the five FTS5 shadow tables (config/content/data/docsize/idx) or state five shadow tables",
        );
      }
      if (
        !/(?:\b(?:10|ten)\s+(?:SQLite\s+)?(?:tables?|objects?|relations?)\b|tables?\s*\(\s*(?:10|ten)\s*\)|(?:table|object|relation)\s+count\s*(?:=|:|is|of)?\s*(?:10|ten)\b|count\s*(?:=|:|is|of)?\s*(?:10|ten)\s+(?:tables?|objects?|relations?)\b)/i.test(
          passage,
        )
      ) {
        problems.push(
          "GT §8 does not record the 10-table central index table/object count",
        );
      }
      const newColumns = [
        "parent_conversation_id",
        "nesting_depth",
        "spawner_conversation_id",
        "coordinator",
        "has_waiting_steps",
      ];
      const missingColumns = newColumns.filter(
        (column) => !new RegExp(`\\b${column}\\b`).test(passage),
      );
      if (missingColumns.length > 0) {
        problems.push(
          `GT §8 central index omits new conversation_summaries columns: ${missingColumns.join(", ")}`,
        );
      }
      if (!passage.includes("2026-12-25")) {
        problems.push(
          "GT §8 central index lacks the 2026-12-25 recount date",
        );
      }
      if (!/(?:16,?031,?744)\s*B\b/i.test(passage)) {
        problems.push(
          "GT §8 central index lacks the 2026-12-25 recount size 16,031,744 B",
        );
      }
      const stale21Matches = Array.from(
        passage.matchAll(/\b21\s*[- ]?\s*columns?\b/gi),
      );
      const unqualified21 = stale21Matches.filter((match) => {
        const index = match.index ?? 0;
        const window = passage.slice(
          Math.max(0, index - 200),
          index + match[0].length + 200,
        );
        return !/superseded|superseding|older|old\b|prior|previous|pre-?migration|predecessor|formerly|earlier|legacy|previously/i.test(
          window,
        );
      });
      if (unqualified21.length > 0) {
        problems.push(
          "GT §8 presents the stale 21-column conversation_summaries claim without superseded/pre-migration context",
        );
      }
      if (!/host-owned/i.test(passage)) {
        problems.push(
          "GT §8 central index loses the host-owned hedge",
        );
      }
      if (!/no repo (?:model|store)/i.test(passage)) {
        problems.push(
          "GT §8 central index loses the no-repo-model hedge",
        );
      }
      if (!/schema|shape/i.test(passage)) {
        problems.push(
          "GT §8 central index loses the schema/shape-only hedge",
        );
      }
      if (
        !/no row (?:contents|values)|without (?:reading )?rows|never row/i.test(
          passage,
        )
      ) {
        problems.push(
          "GT §8 central index loses the no-row-contents-read hedge",
        );
      }
    }
    expect(
      problems,
      "GT §8 must record the 26-column conversation_summaries schema with summarystore_meta(key,value), 10 tables and dated recount",
    ).toEqual([]);
  });

  test("#738 GT §8 records singular AGY_CLI_MODEL_EXPERIMENT_PROFILE @0x93ef67f ×1 and explains the 32-byte/Server exited boundary artifact", () => {
    const problems: string[] = [];
    const envBlocks = bulletBlocks(GT_S8).filter((block) =>
      /Undocumented env gates|Omitted-inventory|Tier wildcard split/i.test(
        block,
      ),
    );
    if (envBlocks.length === 0) {
      problems.push("GT §8 lacks the env-gate inventory bullet");
    } else {
      const envInventory = envBlocks.join("\n\n");
      const envTokens = tokenSegments(
        envInventory,
        /\b(?:AGY|JETSKI|ANTIGRAVITY)_[A-Z0-9_]+\b/g,
      );
      const singularOccurrences = envTokens.filter(
        (entry) => entry.token === "AGY_CLI_MODEL_EXPERIMENT_PROFILE",
      );
      if (singularOccurrences.length === 0) {
        problems.push(
          "GT §8 env-gate inventory does not list the real singular AGY_CLI_MODEL_EXPERIMENT_PROFILE token",
        );
      } else if (
        !singularOccurrences.some(
          (entry) =>
            entry.segment.includes("0x93ef67f") &&
            /×\s*1(?!\d)/.test(entry.segment),
        )
      ) {
        problems.push(
          "GT §8 env-gate inventory must bind singular AGY_CLI_MODEL_EXPERIMENT_PROFILE to @0x93ef67f (×1)",
        );
      }
      if (/\bAGY_CLI_MODEL_EXPERIMENT_PROFILES\b/.test(envInventory)) {
        problems.push(
          "GT §8 env-gate inventory still lists phantom plural AGY_CLI_MODEL_EXPERIMENT_PROFILES as a gate",
        );
      }
    }
    if (
      /AGY_CLI_MODEL_EXPERIMENT_PROFILES(?![A-Z0-9_])[^\n]{0,100}(?:0x93ef67f|×\s*1)/.test(
        GT_S8,
      )
    ) {
      problems.push(
        "GT §8 still presents AGY_CLI_MODEL_EXPERIMENT_PROFILES as a gated literal with offset/count",
      );
    }
    const explanationWindows = [
      ...windowsAround(GT_S8, "AGY_CLI_MODEL_EXPERIMENT_PROFILE", 800),
      ...windowsAround(GT_S8, "Server exited", 500),
    ];
    const explains = explanationWindows.some(
      (window) =>
        /(?:32[- ]?(?:byte|bytes|B)\b|0x20\b|length[^.\n]{0,20}(?:32|0x20))/i.test(
          window,
        ) &&
        /Server exited/i.test(window) &&
        /boundary|adjacent|concatenat|artifact|first byte|next literal|next string|reads? across|spill/i.test(
          window,
        ) &&
        /(?:^|[^A-Za-z0-9_])S(?:[^A-Za-z0-9_]|$)|byte\s*(?:32|33)|first byte|trailing\s+`?S`?/i.test(
          window,
        ),
    );
    if (!explains) {
      problems.push(
        "GT §8 does not explain the phantom plural as a 32-byte (0x20-length) literal whose trailing S is the adjacent `Server exited` boundary artifact",
      );
    }
    expect(
      problems,
      "GT §8 must list singular AGY_CLI_MODEL_EXPERIMENT_PROFILE @0x93ef67f ×1 and explain the 32-byte/Server exited boundary artifact",
    ).toEqual([]);
  });

  test("#759 GT §8 view.json schema documents optional reel/feedback_ack/now, closed top level and global unique ids", () => {
    const problems: string[] = [];
    const viewBlocks = bulletBlocks(GT_S8).filter((block) =>
      /view\.json|view schema|feedback_ack|reel\s*[{(:]|Narrator|closed[- ]top|global(?:ly)? unique|duplicate id/i.test(
        block,
      ),
    );
    if (viewBlocks.length === 0) {
      problems.push("GT §8 omits the Narrator view.json schema bullet");
    } else {
      const passage = viewBlocks.join("\n\n");
      const requiredKeys = [
        "version",
        "as_of_seq",
        "updated_at",
        "headline",
        "phase",
        "attention",
        "workstreams",
        "milestones",
        "risks",
        "goal",
        "running_summary",
        "threads",
      ];
      const missingKeys = requiredKeys.filter(
        (key) => !passage.includes(key),
      );
      if (missingKeys.length > 0) {
        problems.push(
          `GT §8 view.json schema omits required keys: ${missingKeys.join(", ")}`,
        );
      }
      if (!/threads\[1-6\]/.test(passage)) {
        problems.push("GT §8 view.json schema omits threads[1-6]");
      }
      if (
        !(
          /phase/.test(passage) &&
          /label/.test(passage) &&
          /index/.test(passage) &&
          /total/.test(passage)
        )
      ) {
        problems.push(
          "GT §8 view.json schema omits phase{label,index,total}",
        );
      }
      if (!/optional/i.test(passage)) {
        problems.push(
          "GT §8 view.json schema does not mark the host-SKILL fields optional (reel/feedback_ack/now)",
        );
      }
      for (const field of ["reel", "feedback_ack", "now"]) {
        const optional = windowsAround(passage, field, 1200).some((window) =>
          /optional/i.test(window),
        );
        if (!optional) {
          problems.push(
            `GT §8 view.json does not mark top-level ${field} optional`,
          );
        }
      }
      const reelOk = windowsAround(passage, "reel", 800).some(
        (window) =>
          /frames/i.test(window) &&
          /2\s*[-–—]\s*24/.test(window) &&
          /string|object/i.test(window),
      );
      if (!reelOk) {
        problems.push(
          "GT §8 view.json reel must be optional with frames[2-24] string/object entries",
        );
      }
      const ackOk = windowsAround(passage, "feedback_ack", 350).some(
        (window) =>
          /\bthrough_seq\b/.test(window) && /\btext\b/.test(window),
      );
      if (!ackOk) {
        problems.push(
          "GT §8 view.json feedback_ack must document {through_seq,text}",
        );
      }
      const nowOk = windowsAround(passage, "now", 350).some(
        (window) =>
          /\bmember\b/i.test(window) &&
          /string/i.test(window) &&
          /(?:≥\s*1|>=\s*1|at least one|one or more|\b1\s*\+|non-?empty)/i.test(
            window,
          ),
      );
      if (!nowOk) {
        problems.push(
          "GT §8 view.json now must document {member:string} with at least one entry",
        );
      }
      const closedOk =
        /closed[- ](?:top[- ]level|key|keys|shape)|closed top level|closed-key|unknown (?:top-level )?keys?[^.\n]{0,60}(?:rejected|fail)|rejects? (?:unknown|extra) (?:top-level )?keys?/i.test(
          passage,
        );
      if (!closedOk) {
        problems.push(
          "GT §8 view.json schema omits the closed top level (unknown keys rejected) rule",
        );
      }
      if (!/\^\[a-z0-9-\]\{1,40\}\$/.test(passage)) {
        problems.push(
          "GT §8 view.json schema omits the id pattern ^[a-z0-9-]{1,40}$",
        );
      }
      const globalUniqueOk =
        /(?:global(?:ly)?|whole document|across (?:the )?(?:whole )?document|anywhere in (?:the )?(?:view|document)|cross-list)/i.test(
          passage,
        ) &&
        /(?:duplicate|repeated)[^.\n]{0,80}(?:reject|fail|invalid|error)|(?:reject|fail|invalid)[^.\n]{0,80}(?:duplicate|repeated)/i.test(
          passage,
        );
      if (!globalUniqueOk) {
        problems.push(
          "GT §8 view.json schema omits global unique ids across the whole document (duplicate rejected)",
        );
      }
      if (!/(?:<\s*64\s*KB|64\s*KB|65,?536\s*(?:B|bytes?))/i.test(passage)) {
        problems.push(
          "GT §8 view.json schema omits the <64KB size limit",
        );
      }
      if (
        !/prescribed/i.test(passage) ||
        !/unobserved/i.test(passage) ||
        !/(?:skill text|not live-proven|unproven|not live)/i.test(passage)
      ) {
        problems.push(
          "GT §8 view.json schema must preserve the prescribed/unobserved (skill-text, not live-proven) hedge",
        );
      }
    }
    expect(
      problems,
      "GT §8 must document view.json optional reel/feedback_ack/now, closed top level and global unique ids while preserving the prescribed/unobserved hedge",
    ).toEqual([]);
  });

  test("#760 GT §11 documents wide v3 projectKey writes and v3/v2/v1 dual-read with legacy suffix shapes", () => {
    const problems: string[] = [];
    const projectBlocks = bulletBlocks(GT_S11).filter((block) =>
      /projectKey/i.test(block),
    );
    const passage = projectBlocks.join("\n\n");
    if (passage === "") {
      problems.push(
        "GT §11 omits the projectKey store-key description",
      );
    } else {
      const staleLines = passage
        .split("\n")
        .filter(
          (line) =>
            /projectKey\s+v2\b[^\n]{0,120}v1\s+dual-read/i.test(line) &&
            !/\bv3\b/i.test(line),
        );
      if (staleLines.length > 0) {
        problems.push(
          "GT §11 retains the stale 'projectKey v2 ... with v1 dual-read' claim",
        );
      }
      if (!/\bv3\b/i.test(passage)) {
        problems.push(
          "GT §11 does not document the wide v3 projectKey write key",
        );
      }
      if (
        !/(?:\b23\b[^.\n]{0,40}\bslug\b|\bslug\b[^.\n]{0,40}\b23\b|23[- ]char)/i.test(
          passage,
        )
      ) {
        problems.push(
          "GT §11 does not record the 23-char slug in the wide v3 projectKey",
        );
      }
      if (
        !/(?:\b16\b[^.\n]{0,30}\bhex\b|16[- ]hex|\b16\s+hex\b)/i.test(
          passage,
        )
      ) {
        problems.push(
          "GT §11 does not record the 16-hex suffix in the wide v3 projectKey",
        );
      }
      if (!/(?:64[- ]bit|SHA-?256)/i.test(passage)) {
        problems.push(
          "GT §11 does not record the SHA-256 / 64-bit basis of the v3 suffix",
        );
      }
      if (!/\b(?:listing|resolve)\b/i.test(passage)) {
        problems.push(
          "GT §11 does not describe listing/resolve store-key enumeration",
        );
      }
      if (!/dual[- ]read|reads?[^.\n]{0,40}legacy/i.test(passage)) {
        problems.push(
          "GT §11 does not describe dual-read of legacy project keys",
        );
      }
      for (const version of ["v3", "v2", "v1"]) {
        if (!new RegExp(`\\b${version}\\b`).test(passage)) {
          problems.push(
            `GT §11 projectKey description omits ${version}`,
          );
        }
      }
      const v2Windows = windowsAround(passage, "v2", 360);
      if (
        !v2Windows.some(
          (window) =>
            /(?:31\s*\+\s*8|31[- ]char[^.\n]{0,30}8|\b31\b[^.\n]{0,20}\b8\b)/i.test(
              window,
            ) && /git[- ]parent/i.test(window),
        )
      ) {
        problems.push(
          "GT §11 does not describe legacy v2 as git-parent 31+8",
        );
      }
      const v1Windows = windowsAround(passage, "v1", 360);
      if (
        !v1Windows.some(
          (window) =>
            /(?:31\s*\+\s*8|31[- ]char[^.\n]{0,30}8|\b31\b[^.\n]{0,20}\b8\b)/i.test(
              window,
            ) && /checkout[- ]dir/i.test(window),
        )
      ) {
        problems.push(
          "GT §11 does not describe legacy v1 as checkout-dir 31+8",
        );
      }
    }
    expect(
      problems,
      "GT §11 must document wide v3 projectKey writes and v3/v2/v1 listing/resolve dual-read",
    ).toEqual([]);
  });

  test("#761 GT §4.1 wake rule covers @#channel, own-post exclusion, @#main refusal, unknown/archived channels and mentionsOnly:false", () => {
    const problems: string[] = [];
    const wakeBlocks = bulletBlocks(GT_S41).filter((block) =>
      /Wake rule|wake contract|wake semantics|mentionsOnly|@#channel|@#main|own posts?|doorbell/i.test(
        block,
      ),
    );
    const passage = wakeBlocks.join("\n\n");
    if (passage === "") {
      problems.push("GT §4.1 omits the wake-rule bullet");
    } else {
      const requiredMentions: Array<{ label: string; pattern: RegExp }> = [
        { label: "@own-name", pattern: /@own-name\b/i },
        { label: "@exact", pattern: /@exact\b|\bexact\b/i },
        { label: "@prefix", pattern: /@prefix\b/i },
        { label: "@all", pattern: /@all\b/i },
        { label: "@#channel", pattern: /@#channel\b/i },
      ];
      for (const mention of requiredMentions) {
        if (!mention.pattern.test(passage)) {
          problems.push(
            `GT §4.1 wake rule omits ${mention.label}`,
          );
        }
      }
      const ownExcluded =
        /own[ -]?posts?[^.\n]{0,80}(?:never|excluded|excludes|excluding|ignored|do(?:es)? not|doesn't|are not|not wake)|(?:excluded|excludes|excluding|never wake|does not wake|do not wake|ignoring)[^.\n]{0,80}own[ -]?posts?|own[ -]?post exclusion/i.test(
          passage,
        );
      if (!ownExcluded) {
        problems.push(
          "GT §4.1 wake rule omits own-post exclusion",
        );
      }
      const mainWindows = windowsAround(passage, "@#main", 180);
      if (mainWindows.length === 0) {
        problems.push(
          "GT §4.1 wake rule omits @#main refusal",
        );
      } else if (
        !mainWindows.some((window) =>
          /refus|reject|not (?:a )?wake|never wake|no wake|ignored|invalid|does not wake|doesn't wake/i.test(
            window,
          ),
        )
      ) {
        problems.push(
          "GT §4.1 wake rule mentions @#main without refusal/never-wake semantics",
        );
      }
      const noWakePattern =
        /wakes?\s+nobody|nobody\s+(?:is\s+)?woken|never\s+wake|no\s+wake|does\s+not\s+wake|do\s+not\s+wake|doesn't\s+wake|not\s+wake|ignored/i;
      const archivedOk = windowsAround(passage, "archived", 320).some(
        (window) => /channel/i.test(window) && noWakePattern.test(window),
      );
      const unknownOk = windowsAround(passage, "unknown", 320).some(
        (window) => /channel/i.test(window) && noWakePattern.test(window),
      );
      if (!archivedOk || !unknownOk) {
        problems.push(
          "GT §4.1 wake rule must state unknown/archived channels wake nobody",
        );
      }
      const mentionsWindows = windowsAround(passage, "mentionsOnly", 450);
      const mentionsFalse = mentionsWindows.some((window) =>
        /false/i.test(window),
      );
      if (!mentionsFalse) {
        problems.push(
          "GT §4.1 wake rule omits mentionsOnly:false subscribed/visible-channel wakes",
        );
      } else if (
        !mentionsWindows.some(
          (window) =>
            /false/i.test(window) &&
            /subscrib|visible|member(?:'s)? view|readable/i.test(window) &&
            /wake|any post|every post|all posts|deliver/i.test(window) &&
            /own|excluded|excludes|excluding|never|archived|unknown/i.test(window),
        )
      ) {
        problems.push(
          "GT §4.1 mentionsOnly:false must describe subscribed/visible channel any-post wakes with own/archived exclusions",
        );
      }
    }
    expect(
      problems,
      "GT §4.1 must document the full wake contract (@own-name|@exact|@prefix|@all|@#channel, own exclusion, @#main refusal, unknown/archived no-wake, mentionsOnly:false)",
    ).toEqual([]);
  });

  test("#762 GT §4.1 worker states include error (waiting|working|stopped|killed|error)", () => {
    const problems: string[] = [];
    const stateWindows = windowsAround(GT_S41, "Worker states", 320);
    if (stateWindows.length === 0) {
      problems.push("GT §4.1 omits the Worker states list");
    } else {
      const states = ["waiting", "working", "stopped", "killed", "error"];
      const hasAll = stateWindows.some((window) =>
        states.every((state) =>
          new RegExp(`(?:^|[^a-z])${state}(?:[^a-z]|$)`).test(window),
        ),
      );
      if (!hasAll) {
        problems.push(
          "GT §4.1 worker states list must include error: waiting|working|stopped|killed|error",
        );
      }
      const staleFour = stateWindows.some(
        (window) =>
          /waiting\s*\|\s*working\s*\|\s*stopped\s*\|\s*killed/i.test(
            window,
          ) && !/\berror\b/i.test(window),
      );
      if (staleFour) {
        problems.push(
          "GT §4.1 retains the stale four-state worker list waiting|working|stopped|killed",
        );
      }
    }
    expect(
      problems,
      "GT §4.1 must list worker states waiting|working|stopped|killed|error",
    ).toEqual([]);
  });

  test("#777 package.json description and SECURITY.md version labels match v1.2.0 reality", () => {
    const problems: string[] = [];
    let pkg: { version?: unknown; description?: unknown } = {};
    try {
      const parsed = JSON.parse(PACKAGE_JSON_TEXT) as unknown;
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        !Array.isArray(parsed)
      ) {
        pkg = parsed as { version?: unknown; description?: unknown };
      } else {
        problems.push("package.json is not a JSON object");
      }
    } catch (error) {
      const message =
        error instanceof Error ? error.message : String(error);
      problems.push(`package.json is not valid JSON: ${message}`);
    }
    const version = typeof pkg.version === "string" ? pkg.version : "";
    if (version !== "1.2.0") {
      problems.push(
        `package.json version is ${version || "(missing)"}, expected 1.2.0`,
      );
    }
    const description =
      typeof pkg.description === "string" ? pkg.description : "";
    if (description === "") {
      problems.push("package.json lacks a description");
    } else {
      if (/\bM2\b|\bscaffold\b/i.test(description)) {
        problems.push(
          "package.json description still claims 'M2 scaffold'",
        );
      }
      const capabilityPattern =
        /\b(?:board|channels?|workspaces?|worktrees?|workflows?|coordinator|workers?|monitor|narrator|verifier|plugins?|tools?|cli|registry|store|lifecycle|runs?|multi-agent)\b/gi;
      const capabilities = new Set(
        Array.from(description.matchAll(capabilityPattern), (match) =>
          match[0].toLowerCase(),
        ),
      );
      const fullSystemPhrase =
        /(?:full|complete|production|tier 3)[^.\n]{0,80}(?:system|swarm|orchestration)|(?:system|swarm|orchestration)[^.\n]{0,80}(?:full|complete|production|tier 3)/i.test(
          description,
        );
      if (capabilities.size < 2 && !fullSystemPhrase) {
        problems.push(
          `package.json description does not describe the full shipped system (capabilities found: ${capabilities.size > 0 ? Array.from(capabilities).join(", ") : "none"})`,
        );
      }
    }
    if (/\b0\.1\.0\b/.test(SECURITY)) {
      problems.push("SECURITY.md still carries stale 0.1.0 version labels");
    }
    if (version !== "" && !SECURITY.includes(version)) {
      problems.push(
        `SECURITY.md does not name the current package version ${version}`,
      );
    }
    const heading =
      SECURITY.split("\n").find((line) => /^#\s+/.test(line)) ?? "";
    const headingVersions = heading.match(/\b\d+\.\d+\.\d+\b/g) ?? [];
    if (
      version !== "" &&
      headingVersions.some((headingVersion) => headingVersion !== version)
    ) {
      problems.push(
        `SECURITY.md heading names stale version(s) ${headingVersions.join(", ")} (expected ${version})`,
      );
    }
    expect(
      problems,
      "package.json description and SECURITY.md must match v1.2.0 reality with no M2-scaffold/0.1.0 labels",
    ).toEqual([]);
  });

  test("#778 CODEOWNERS owns release/build/config guards, has no stale rules or OIDC claim, and workflows do not use id-token", () => {
    const problems: string[] = [];
    const trackedResult = spawnSync("git", ["ls-files", "-z"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    if (trackedResult.status !== 0) {
      problems.push(
        `git ls-files failed: ${String(trackedResult.stderr ?? "")}`,
      );
    } else {
      const tracked = (trackedResult.stdout ?? "")
        .split("\0")
        .filter((file) => file !== "");
      if (tracked.length === 0) {
        problems.push("git ls-files returned no tracked files");
      }
      const rules = parseCodeowners(CODEOWNERS);
      const finalOwnersFor = (file: string): string[] => {
        let finalOwners: string[] = [];
        for (const rule of rules) {
          if (codeownersPatternMatches(rule.pattern, file)) {
            finalOwners = rule.owners;
          }
        }
        return finalOwners;
      };
      const requiredFiles = [
        "package.json",
        "tsconfig.json",
        "tsconfig.build.json",
        "bun.lock",
        "lefthook.yml",
      ];
      for (const file of requiredFiles) {
        if (!tracked.includes(file)) {
          problems.push(
            `expected tracked repository file ${file} is missing from git ls-files`,
          );
        }
        const owners = finalOwnersFor(file);
        if (!owners.includes("@BillyOutlast")) {
          problems.push(
            `${file} is not owned by @BillyOutlast in CODEOWNERS (resolved owners: ${owners.length > 0 ? owners.join(" ") : "unowned"})`,
          );
        }
      }
      const existingProtected = tracked.filter(
        (file) =>
          file === ".github/CODEOWNERS" ||
          file.startsWith(".github/workflows/") ||
          file.startsWith("scripts/") ||
          file.startsWith("src/"),
      );
      const hasExistingGroup = (predicate: (file: string) => boolean): boolean =>
        existingProtected.some(predicate);
      if (
        !hasExistingGroup((file) => file === ".github/CODEOWNERS") ||
        !hasExistingGroup((file) => file.startsWith(".github/workflows/")) ||
        !hasExistingGroup((file) => file.startsWith("scripts/")) ||
        !hasExistingGroup((file) => file.startsWith("src/"))
      ) {
        problems.push(
          "expected existing protected paths (.github/workflows, .github/CODEOWNERS, scripts, src) to contain tracked files",
        );
      }
      const unownedExisting = existingProtected.filter(
        (file) => !finalOwnersFor(file).includes("@BillyOutlast"),
      );
      if (unownedExisting.length > 0) {
        problems.push(
          `existing protected paths lost @BillyOutlast ownership: ${unownedExisting.slice(0, 10).join(", ")}`,
        );
      }
      const staleRules = rules.filter(
        (rule) =>
          !tracked.some((file) =>
            codeownersPatternMatches(rule.pattern, file),
          ),
      );
      if (staleRules.length > 0) {
        problems.push(
          `CODEOWNERS rules do not match any tracked file: ${staleRules.map((rule) => `${rule.line}:${rule.pattern}`).join(", ")}`,
        );
      }
      if (/OIDC/i.test(CODEOWNERS)) {
        problems.push(
          "CODEOWNERS still carries the stale OIDC-bearing publish job claim (no workflow uses id-token)",
        );
      }
      const workflowFiles = tracked.filter((file) =>
        file.startsWith(".github/workflows/"),
      );
      if (workflowFiles.length === 0) {
        problems.push("no tracked .github/workflows files found");
      }
      const oidcWorkflows = workflowFiles.filter((file) =>
        /id-token/i.test(readRepo(file)),
      );
      if (oidcWorkflows.length > 0) {
        problems.push(
          `workflows now use id-token (${oidcWorkflows.join(", ")}); reconcile CODEOWNERS OIDC comment`,
        );
      }
    }
    expect(
      problems,
      "CODEOWNERS must own package.json/tsconfig/bun.lock/lefthook alongside existing protected paths, keep only tracked-file rules, and drop the stale OIDC claim",
    ).toEqual([]);
  });
});

type CodeownersRule = { pattern: string; owners: string[]; line: number };

function parseCodeowners(text: string): CodeownersRule[] {
  const rules: CodeownersRule[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = (lines[i] ?? "").replace(/#.*$/, "").trim();
    if (line === "") continue;
    const parts = line.split(/\s+/);
    const pattern = parts[0] ?? "";
    if (pattern === "") continue;
    rules.push({ pattern, owners: parts.slice(1), line: i + 1 });
  }
  return rules;
}

function globBodyToRegExpSource(pattern: string): string {
  let out = "";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i] ?? "";
    if (ch === "*") {
      out += ".*";
      if (pattern[i + 1] === "*") i += 1;
    } else if (ch === "?") {
      out += ".";
    } else {
      out += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  return out;
}

function codeownersPatternMatches(pattern: string, file: string): boolean {
  let normalized = pattern;
  const directoryPattern = normalized.endsWith("/");
  if (directoryPattern) normalized = normalized.slice(0, -1);
  const anchored = normalized.startsWith("/");
  if (anchored) normalized = normalized.slice(1);
  const body = globBodyToRegExpSource(normalized);
  const prefix = anchored ? "^" : "(?:^|.*/)";
  if (directoryPattern) {
    return new RegExp(prefix + body + "/").test(file);
  }
  return new RegExp(prefix + body + "$").test(file);
}
