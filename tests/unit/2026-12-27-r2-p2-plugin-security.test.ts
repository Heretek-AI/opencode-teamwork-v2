import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  HookHandler,
  PluginContext,
  SetupCleanup,
  ToolEditor,
} from "../../src/plugin/index.ts";

// Wave r2 P2 plugin-security regression suite for #957, #967, #988, #992.
// Isolate XDG store/config before importing the plugin (mirrors sibling suites).
const previousXdg = process.env["XDG_DATA_HOME"];
const previousXdgConfig = process.env["XDG_CONFIG_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-r2-p2-sec-xdg-"));
const xdgConfigDir = mkdtempSync(join(tmpdir(), "teamwork-r2-p2-sec-config-"));
const tempDirs: string[] = [xdgDir, xdgConfigDir];
process.env["XDG_DATA_HOME"] = xdgDir;
process.env["XDG_CONFIG_HOME"] = xdgConfigDir;

const plugin = (await import("../../src/plugin/index.ts")).default;

afterAll(() => {
  if (previousXdg === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdg;
  if (previousXdgConfig === undefined) delete process.env["XDG_CONFIG_HOME"];
  else process.env["XDG_CONFIG_HOME"] = previousXdgConfig;
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function freshDir(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `teamwork-r2-p2-sec-${label}-`));
  tempDirs.push(dir);
  return dir;
}

function syncTransform(fn: (editor: ToolEditor) => void): void {
  fn({ namespace: () => {}, add: () => {} });
}

function asCtx(value: unknown): PluginContext {
  return value as PluginContext;
}

function captureWarnLines(fn: () => void): string[] {
  const lines: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => {
    lines.push(args.map((arg) => String(arg)).join(" "));
  };
  try {
    fn();
  } finally {
    console.warn = original;
  }
  return lines;
}

function setupBothHookCapture(projectDir: string): {
  permission: HookHandler;
  toolBefore: HookHandler;
  cleanup: SetupCleanup;
} {
  let permission: HookHandler | undefined;
  let toolBefore: HookHandler | undefined;
  const ctx = {
    location: { directory: projectDir },
    tool: {
      transform: syncTransform,
      hook: (name: string, handler: HookHandler) => {
        if (name === "execute.before") toolBefore = handler;
        return { dispose() {} };
      },
    },
    permission: {
      hook: (name: string, handler: HookHandler) => {
        if (name === "evaluate") permission = handler;
        return { dispose() {} };
      },
    },
  };
  let cleanup: SetupCleanup | undefined;
  captureWarnLines(() => {
    cleanup = plugin.setup(asCtx(ctx));
  });
  if (permission === undefined) throw new Error("permission evaluate handler not captured");
  if (toolBefore === undefined) throw new Error("tool execute.before handler not captured");
  if (cleanup === undefined) throw new Error("setup returned no cleanup");
  return { permission, toolBefore, cleanup };
}

function permissionEffect(
  handler: HookHandler,
  resources: unknown,
): { effect: string; denied: unknown } {
  const event: Record<string, unknown> = {
    agent: "verifier",
    action: "shell",
    tool: "shell",
    resources,
    effect: "allow",
  };
  handler(event);
  return {
    effect: typeof event["effect"] === "string" ? event["effect"] : "",
    denied: event["denied"] ?? null,
  };
}

describe("#957 stateful throwing hook getters cannot fall through to allow", () => {
  test("permission.evaluate denies stateful throwing action/agent/tool getters", () => {
    const projectDir = freshDir("957-perm");
    const { permission, cleanup } = setupBothHookCapture(projectDir);
    try {
      // action returns "shell" on the first read, throws on reads >= 2.
      let readsA = 0;
      const eventAction: Record<string, unknown> = { agent: "narrator", effect: "allow" };
      Object.defineProperty(eventAction, "action", {
        enumerable: true,
        get() {
          readsA += 1;
          if (readsA >= 2) throw new Error("stateful action boom");
          return "shell";
        },
      });
      captureWarnLines(() => {
        expect(() => permission(eventAction)).not.toThrow();
      });
      expect(eventAction["effect"]).toBe("deny");
      expect(eventAction["denied"]).toBe(true);

      // action throws immediately: #664 fail-closed deny + WARN.
      const eventActionThrows: Record<string, unknown> = {
        agent: "narrator",
        effect: "allow",
      };
      Object.defineProperty(eventActionThrows, "action", {
        enumerable: true,
        get() {
          throw new Error("static action boom");
        },
      });
      const actionLines = captureWarnLines(() => {
        expect(() => permission(eventActionThrows)).not.toThrow();
      });
      expect(eventActionThrows["effect"]).toBe("deny");
      expect(eventActionThrows["denied"]).toBe(true);
      expect(actionLines.join("\n")).toContain("[teamwork] WARN: permission.evaluate handler failed");
      expect(actionLines.join("\n")).toContain("denying fail-closed (#664)");

      // agent returns "narrator" for two reads then throws on reads >= 3.
      let readsAgent = 0;
      const eventAgent: Record<string, unknown> = { action: "shell", effect: "allow" };
      Object.defineProperty(eventAgent, "agent", {
        enumerable: true,
        get() {
          readsAgent += 1;
          if (readsAgent >= 3) throw new Error("stateful agent boom");
          return "narrator";
        },
      });
      captureWarnLines(() => {
        expect(() => permission(eventAgent)).not.toThrow();
      });
      expect(eventAgent["effect"]).toBe("deny");
      expect(eventAgent["denied"]).toBe(true);

      // stateful agent returning "worker" before throwing still denies spawn action.
      let readsSpawnAgent = 0;
      const eventSpawnAgent: Record<string, unknown> = { action: "task", effect: "allow" };
      Object.defineProperty(eventSpawnAgent, "agent", {
        enumerable: true,
        get() {
          readsSpawnAgent += 1;
          if (readsSpawnAgent >= 3) throw new Error("stateful spawn agent boom");
          return "worker";
        },
      });
      captureWarnLines(() => {
        expect(() => permission(eventSpawnAgent)).not.toThrow();
      });
      expect(eventSpawnAgent["effect"]).toBe("deny");
      expect(eventSpawnAgent["denied"]).toBe(true);

      // tool returns "bash" first then throws later: narrator shell hint must still deny.
      let readsTool = 0;
      const eventTool: Record<string, unknown> = {
        agent: "narrator",
        action: "invoke",
        effect: "allow",
      };
      Object.defineProperty(eventTool, "tool", {
        enumerable: true,
        get() {
          readsTool += 1;
          if (readsTool >= 2) throw new Error("stateful tool boom");
          return "bash";
        },
      });
      captureWarnLines(() => {
        expect(() => permission(eventTool)).not.toThrow();
      });
      expect(eventTool["effect"]).toBe("deny");
      expect(eventTool["denied"]).toBe(true);
    } finally {
      cleanup();
    }
  });

  test("tool.execute.before denies stateful throwing tool/agent getters and static throws warn fail-closed", () => {
    const projectDir = freshDir("957-before");
    const { toolBefore, cleanup } = setupBothHookCapture(projectDir);
    try {
      // tool returns "teamwork_board_post" then throws on reads >= 3.
      let readsT = 0;
      const eventTool: Record<string, unknown> = { agent: "narrator", effect: "allow" };
      Object.defineProperty(eventTool, "tool", {
        enumerable: true,
        get() {
          readsT += 1;
          if (readsT >= 3) throw new Error("stateful tool boom");
          return "teamwork_board_post";
        },
      });
      captureWarnLines(() => {
        expect(() => toolBefore(eventTool)).not.toThrow();
      });
      expect(eventTool["effect"]).toBe("deny");
      expect(eventTool["denied"]).toBe(true);

      // agent returns "narrator" then throws: board_post must still deny.
      let readsAgent = 0;
      const eventAgent: Record<string, unknown> = {
        tool: "teamwork_board_post",
        effect: "allow",
      };
      Object.defineProperty(eventAgent, "agent", {
        enumerable: true,
        get() {
          readsAgent += 1;
          if (readsAgent >= 2) throw new Error("stateful agent boom");
          return "narrator";
        },
      });
      captureWarnLines(() => {
        expect(() => toolBefore(eventAgent)).not.toThrow();
      });
      expect(eventAgent["effect"]).toBe("deny");
      expect(eventAgent["denied"]).toBe(true);

      // static throwing action on tool hook reaches #664 deny + WARN.
      const eventStatic: Record<string, unknown> = {
        agent: "narrator",
        tool: "teamwork_board_wait",
        effect: "allow",
      };
      Object.defineProperty(eventStatic, "action", {
        enumerable: true,
        get() {
          throw new Error("static before action boom");
        },
      });
      const lines = captureWarnLines(() => {
        expect(() => toolBefore(eventStatic)).not.toThrow();
      });
      expect(eventStatic["effect"]).toBe("deny");
      expect(eventStatic["denied"]).toBe(true);
      expect(lines.join("\n")).toContain("[teamwork] WARN: tool.execute.before handler failed");
      expect(lines.join("\n")).toContain("denying fail-closed (#664)");
    } finally {
      cleanup();
    }
  });

  test("allow controls remain allow and stateful benign hook events do not warn", () => {
    const projectDir = freshDir("957-control");
    const { permission, toolBefore, cleanup } = setupBothHookCapture(projectDir);
    try {
      const benignPerm: Record<string, unknown> = {
        agent: "verifier",
        action: "shell",
        tool: "shell",
        resources: "bun test",
        effect: "allow",
      };
      const benignTool: Record<string, unknown> = {
        agent: "worker",
        tool: "read_file",
        effect: "allow",
      };
      const lines = captureWarnLines(() => {
        permission(benignPerm);
        toolBefore(benignTool);
      });
      expect(benignPerm["effect"]).toBe("allow");
      expect(benignTool["effect"]).toBe("allow");
      expect(lines.join("\n")).not.toContain("handler failed");
    } finally {
      cleanup();
    }
  });
});

describe("#967 verifierShellMutation denies computed command words and shell variable indirection", () => {
  test("denies the reported variable/computed-command bypasses while keeping benign controls", () => {
    const projectDir = freshDir("967");
    const { permission, cleanup } = setupBothHookCapture(projectDir);
    try {
      const denyCases: Array<[string, unknown]> = [
        ["literal control", "sh -c 'sed -i s/a/b/ f'"],
        ["1-elem-array literal control", ["sh -c 'sed -i s/a/b/ f'"]],
        [
          "single-string positional->var sh -c",
          "sh -c 'x=\"$1\"; sh -c \"$x\"' _ 'sed -i s/a/b/ f'",
        ],
        [
          "1-elem-array positional->var sh -c",
          ["sh -c 'x=\"$1\"; sh -c \"$x\"' _ 'sed -i s/a/b/ f'"],
        ],
        ["single-string positional->var command", "sh -c 'x=\"$1\"; $x' _ 'sed -i s/a/b/ f'"],
        ["single-string var eval", "sh -c 'c=\"sed -i s/a/b/ f\"; eval \"$c\"'"],
        ["single-string var command name", "sh -c 'c=sed; $c -i s/a/b/ f'"],
        ["computed command substitution", "true; $(printf 'sed') -i s/a/b/ f"],
        ["backtick command substitution", "true; `printf 'sed'` -i s/a/b/ f"],
        ["assignment from command substitution", "sh -c 'c=$(printf sed); $c -i s/a/b/ f'"],
        ["unknown variable command word", "sh -c '$UNKNOWN -i s/a/b/ f'"],
        ["multi-element array var command", ["sh", "-c", "c=sed; $c -i s/a/b/ f"]],
        ["nested sh variable script", "sh -c 'c=\"sed -i s/a/b/ f\"; sh -c \"$c\"'"],
      ];
      for (const [label, resources] of denyCases) {
        const result = permissionEffect(permission, resources);
        expect(result.effect, label).toBe("deny");
        expect(result.denied, label).toBe(true);
      }

      const allowCases: Array<[string, unknown]> = [
        ["benign bun test", "bun test"],
        ["known benign var command", "sh -c 'c=echo; $c ok'"],
        ["known benign var nested sh script", "sh -c 'x=\"bun test\"; sh -c \"$x\"'"],
        ["known benign var eval", "sh -c 'c=\"echo ok\"; eval \"$c\"'"],
        ["unknown var argument is data", "sh -c 'echo \"$UNKNOWN\"'"],
        ["known command with unknown var argument", "sh -c 'c=echo; $c \"$UNKNOWN\"'"],
        ["benign command substitution argument", "echo \"$(git status --porcelain)\""],
        ["array 1-elem positional mutation-like data", "sh -c 'echo \"$1\"' _ 'sed -i s/a/b/ f'"],
      ];
      for (const [label, resources] of allowCases) {
        const result = permissionEffect(permission, resources);
        expect(result.effect, label).toBe("allow");
        expect(result.denied, label).toBeNull();
      }
    } finally {
      cleanup();
    }
  });
});

describe("#988 verifierShellMutation preserves quoted \"$@\"/\"${@}\" word boundaries", () => {
  test("denies quoted positional multi-arg mutations while preserving benign positional data", () => {
    const projectDir = freshDir("988");
    const { permission, cleanup } = setupBothHookCapture(projectDir);
    try {
      const payload = "sh -c 'find \"$@\"' _ . -name '*.txt' -delete";
      const denyCases: Array<[string, unknown]> = [
        ["find $@ single-string", payload],
        ["find $@ one-element-array", [payload]],
        ["find ${@} single-string", "sh -c 'find \"${@}\"' _ . -name '*.txt' -delete"],
        ["sed $@", "sh -c 'sed \"$@\"' _ --expression=s/a/b/ -i target.txt"],
        ["gofmt $@", "sh -c 'gofmt \"$@\"' _ -w target.go"],
        ["perl $@", "sh -c 'perl \"$@\"' _ -Mstrict -pi -e 's/a/b/' f"],
        ["find $@ -fprintf", "sh -c 'find \"$@\"' _ . -fprintf out.txt x"],
        ["prettier $@", "sh -c 'prettier \"$@\"' _ --write f.js"],
        ["mixed prefix $@ find", "sh -c 'find x\"$@\"' _ . -name '*.txt' -delete"],
      ];
      for (const [label, resources] of denyCases) {
        const result = permissionEffect(permission, resources);
        expect(result.effect, label).toBe("deny");
        expect(result.denied, label).toBe(true);
      }

      const allowCases: Array<[string, unknown]> = [
        [
          "quoted $@ output-like data to echo",
          "sh -c 'printf \"%s\\n\" \"$@\"' arg0 'a > report.txt'",
        ],
        [
          "quoted $1 output-like data to printf",
          "bash -c 'printf \"%s\\n\" \"$1\"' arg0 'a > report.txt'",
        ],
        ["quoted $* mutation-like single field to echo", "sh -c 'echo \"$*\"' _ 'sed -i s/a/b/ f'"],
        ["benign bash -c with positional arg", "bash -c 'echo hi' arg0 'sed -i s/a/b/ f'"],
        ["benign bun test", "bun test"],
      ];
      for (const [label, resources] of allowCases) {
        const result = permissionEffect(permission, resources);
        expect(result.effect, label).toBe("allow");
        expect(result.denied, label).toBeNull();
      }
    } finally {
      cleanup();
    }
  });
});

describe("#992 verifierShellMutation inspects trap command strings", () => {
  test("denies trap direct/positional/eval mutations while keeping benign trap controls", () => {
    const projectDir = freshDir("992");
    const { permission, cleanup } = setupBothHookCapture(projectDir);
    try {
      const denyCases: Array<[string, unknown]> = [
        ["direct control", "sh -c 'sed -i s/a/b/ f'"],
        ["trap direct", "sh -c 'trap \"sed -i s/a/b/ f\" EXIT'"],
        ["trap positional", "sh -c 'trap \"$1\" EXIT' _ 'sed -i s/a/b/ f'"],
        ["trap eval positional", "sh -c 'trap \"eval \\\"$1\\\"\" EXIT' _ 'sed -i s/a/b/ f'"],
        ["trap single-quoted action", "trap 'sed -i s/a/b/ f' EXIT"],
        ["trap gofmt", "trap 'gofmt -w f.go' INT"],
        ["trap prettier", "trap 'prettier --write f.js' EXIT"],
        ["trap variable command", "trap 'x=sed; $x -i s/a/b/ f' EXIT"],
        ["trap -- action", "trap -- 'sed -i s/a/b/ f' EXIT"],
        ["array trap action", ["sh -c 'trap \"$1\" EXIT' _ 'sed -i s/a/b/ f'"]],
      ];
      for (const [label, resources] of denyCases) {
        const result = permissionEffect(permission, resources);
        expect(result.effect, label).toBe("deny");
        expect(result.denied, label).toBe(true);
      }

      const allowCases: Array<[string, unknown]> = [
        ["benign trap echo", "sh -c 'trap \"echo cleanup\" EXIT; bun test'"],
        ["benign trap single-quoted", "trap 'echo done' EXIT"],
        ["benign trap empty action", "trap '' EXIT"],
        ["benign trap reset", "trap - EXIT"],
        ["benign trap list", "trap -p"],
        ["benign bun test", "bun test"],
      ];
      for (const [label, resources] of allowCases) {
        const result = permissionEffect(permission, resources);
        expect(result.effect, label).toBe("allow");
        expect(result.denied, label).toBeNull();
      }
    } finally {
      cleanup();
    }
  });
});
