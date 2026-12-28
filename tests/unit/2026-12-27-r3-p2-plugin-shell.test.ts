import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HookHandler, PluginContext, SetupCleanup, ToolEditor } from "../../src/plugin/index.ts";

// Wave r3 P2 plugin-shell regression suite: #1149, #1157, #1162, #1164, #1165, #1166, #1167.
const previousXdg = process.env["XDG_DATA_HOME"];
const previousXdgConfig = process.env["XDG_CONFIG_HOME"];
const rootDir = mkdtempSync(join(tmpdir(), "tw-r3-p2-plugin-shell-"));
const xdgDir = join(rootDir, "xdg");
const xdgConfigDir = join(rootDir, "xdg-config");
const projectDir = join(rootDir, "project");
process.env["XDG_DATA_HOME"] = xdgDir;
process.env["XDG_CONFIG_HOME"] = xdgConfigDir;
const { mkdirSync } = await import("node:fs");
mkdirSync(xdgDir, { recursive: true });
mkdirSync(xdgConfigDir, { recursive: true });
mkdirSync(projectDir, { recursive: true });

const plugin = (await import("../../src/plugin/index.ts")).default;

afterAll(() => {
  if (previousXdg === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdg;
  if (previousXdgConfig === undefined) delete process.env["XDG_CONFIG_HOME"];
  else process.env["XDG_CONFIG_HOME"] = previousXdgConfig;
  rmSync(rootDir, { recursive: true, force: true });
});

function syncTransform(fn: (editor: ToolEditor) => void): void {
  fn({ namespace: () => {}, add: () => {} });
}

function setupPermission(): { handler: HookHandler; cleanup: SetupCleanup } {
  let handler: HookHandler | undefined;
  const ctx = {
    location: { directory: projectDir },
    tool: { transform: syncTransform },
    permission: {
      hook: (name: string, fn: HookHandler) => {
        if (name === "evaluate") handler = fn;
        return { dispose() {} };
      },
    },
    log: { warn: () => {}, info: () => {} },
  };
  const cleanup = plugin.setup(ctx as unknown as PluginContext);
  if (handler === undefined) throw new Error("permission evaluate handler not captured");
  return { handler, cleanup };
}

function shellEffect(handler: HookHandler, resources: unknown): string {
  const event: Record<string, unknown> = {
    agent: "verifier",
    action: "shell",
    tool: "shell",
    resources,
    effect: "allow",
  };
  handler(event);
  return typeof event["effect"] === "string" ? event["effect"] : "";
}

function withPermission(fn: (handler: HookHandler) => void): void {
  const { handler, cleanup } = setupPermission();
  try {
    fn(handler);
  } finally {
    cleanup();
  }
}

describe("#1149 verifier shell guard models positional slice expansions", () => {
  test("denies ${@:1}/${*:1} slice-built mutations while allowing benign slices", () => {
    withPermission((handler) => {
      const denyCases: Array<[string, unknown]> = [
        ["quoted ${@:1} find", "bash -c 'find \"${@:1}\"' _ . -delete"],
        ["quoted ${@:1} find array", ["bash -c 'find \"${@:1}\"' _ . -delete"]],
        ["unquoted ${*:1} sed", "bash -c 'sed ${*:1}' _ -i s/a/b/ victim.txt"],
        ["quoted ${@:1} sed", "sh -c 'sed \"${@:1}\"' _ -i s/a/b/ victim.txt"],
        ["slice with length", "sh -c 'sed \"${@:1:2}\"' _ -i s/a/b/ victim.txt"],
        ["default ${@:-1} sed", "sh -c 'sed ${@:-1}' _ -i s/a/b/ victim.txt"],
        ["quoted default ${@:-1} sed", "sh -c 'sed \"${@:-1}\"' _ -i s/a/b/ victim.txt"],
        ["default ${*:-1} sed", "sh -c 'sed ${*:-1}' _ -i s/a/b/ victim.txt"],
        ["default ${@:--i} empty positionals", "sh -c 'sed ${@:--i} s/a/b/ victim.txt'"],
        ["dynamic offset ${@:$n} sed", "sh -c 'n=1; sed ${@:$n}' _ -i s/a/b/ victim.txt"],
        ["quoted dynamic offset ${@:$n} sed", "sh -c 'n=1; sed \"${@:$n}\"' _ -i s/a/b/ victim.txt"],
        ["IFS slice positional mutation", "sh -c 'IFS=:; sed ${@:1}' _ s/a/b/:-i victim.txt"],
        [
          "computed IFS slice positional mutation",
          "sh -c 'IFS=$(printf x); sed ${@:1} victim.txt' _ s/a/b/x-i",
        ],
        [
          "quoted computed IFS slice positional mutation",
          "sh -c 'IFS=\"$(printf x)\"; sed ${@:1} victim.txt' _ s/a/b/x-i",
        ],
        [
          "computed IFS unquoted at positional mutation",
          "sh -c 'IFS=$(printf x); sed $@ victim.txt' _ s/a/b/x-i",
        ],
        [
          "printf -v IFS slice positional mutation",
          "sh -c 'printf -v IFS x; sed ${@:1} victim.txt' _ s/a/b/x-i",
        ],
        [
          "printf -v quoted IFS slice positional mutation",
          "sh -c 'printf -v \"IFS\" x; sed ${@:1} victim.txt' _ s/a/b/x-i",
        ],
        [
          "printf -v attached IFS slice positional mutation",
          "sh -c 'printf -vIFS x; sed ${@:1} victim.txt' _ s/a/b/x-i",
        ],
        [
          "command printf -v IFS slice positional mutation",
          "sh -c 'command printf -v IFS x; sed ${@:1} victim.txt' _ s/a/b/x-i",
        ],
        [
          "builtin printf -v quoted IFS slice positional mutation",
          "sh -c 'builtin printf -v \"IFS\" x; sed ${@:1} victim.txt' _ s/a/b/x-i",
        ],
      ];
      for (const [label, resources] of denyCases) {
        expect(shellEffect(handler, resources), label).toBe("deny");
      }
      const allowCases: Array<[string, unknown]> = [
        ["echo quoted slice", "sh -c 'echo \"${@:1}\"' _ hello"],
        ["echo unquoted star slice", "sh -c 'echo ${*:1}' _ hello"],
        ["quoted $@ benign", "sh -c 'echo \"$@\"' _ hello"],
        ["echo default fallback benign", "sh -c 'echo \"${@:-fallback}\"'"],
        ["echo alternate benign", "sh -c 'echo \"${@:+set}\"' _ hello"],
        ["echo negative space slice benign", "sh -c 'echo \"${@: -1}\"' _ hello"],
        ["echo dynamic offset benign", "sh -c 'n=1; echo \"${@:$n}\"' _ hello"],
        [
          "literal IFS slice benign",
          "sh -c 'IFS=:; echo ${@:1}' _ hello",
        ],
        [
          "computed IFS quoted slice benign",
          "sh -c 'IFS=$(printf x); echo \"${@:1}\"' _ hello",
        ],
        [
          "printf -v quoted IFS quoted slice benign",
          "sh -c 'printf -v \"IFS\" x; echo \"${@:1}\"' _ hello",
        ],
        [
          "printf -v attached IFS quoted slice benign",
          "sh -c 'printf -vIFS x; echo \"$@\"' _ hello",
        ],
        [
          "command printf -v IFS quoted slice benign",
          "sh -c 'command printf -v IFS x; echo \"${@:1}\"' _ hello",
        ],
      ];
      for (const [label, resources] of allowCases) {
        expect(shellEffect(handler, resources), label).toBe("allow");
      }
    });
  });
});

describe("#1157 verifier formatter guard covers formatter in-place write modes", () => {
  test("denies ruff format / prettier -w / dprint fmt while allowing check modes", () => {
    withPermission((handler) => {
      const denyCases: Array<[string, string]> = [
        ["control ruff check --fix", "ruff check --fix victim.py"],
        ["ruff format", "ruff format victim.py"],
        ["ruff format subcommand after options", "ruff --no-cache format victim.py"],
        ["prettier -w", "prettier -w victim.js"],
        ["prettier bundled short flag", "prettier -cw victim.js"],
        ["dprint fmt", "dprint fmt victim.ts"],
        ["wrapped ruff format", "sudo ruff format victim.py"],
        ["ruff check --fix-only", "ruff check --fix-only victim.py"],
        ["eslint --fix-only", "eslint --fix-only victim.py"],
        ["biome check --apply", "biome check --apply victim.ts"],
        ["biome check --apply-unsafe", "biome check --apply-unsafe victim.ts"],
        ["oxlint --fix-suggestions", "oxlint --fix-suggestions victim.js"],
        ["oxlint --fix-dangerously", "oxlint --fix-dangerously victim.js"],
      ];
      for (const [label, command] of denyCases) {
        expect(shellEffect(handler, [command]), label).toBe("deny");
      }
      const allowCases: Array<[string, string]> = [
        ["ruff check read-only", "ruff check victim.py"],
        ["ruff format --check", "ruff format --check victim.py"],
        ["ruff format --diff", "ruff format --diff victim.py"],
        ["prettier --check", "prettier --check victim.js"],
        ["dprint check", "dprint check victim.ts"],
        ["eslint --fix-dry-run read-only", "eslint --fix-dry-run victim.js"],
        ["biome check read-only", "biome check victim.ts"],
        ["oxlint read-only", "oxlint victim.js"],
        ["formatter literal argument text", 'echo "ruff format victim.py"'],
      ];
      for (const [label, command] of allowCases) {
        expect(shellEffect(handler, [command]), label).toBe("allow");
      }
    });
  });
});

describe("#1162 verifier shell guard unwraps additional command wrappers", () => {
  test("denies taskset/flock/chrt/script/setpriv wrapped sed -i while allowing benign inner commands", () => {
    withPermission((handler) => {
      const denyCases: Array<[string, string]> = [
        ["control env", "env sed -i s/a/b/ victim.txt"],
        ["taskset -c", "taskset -c 0 sed -i s/a/b/ victim.txt"],
        ["taskset mask", "taskset 0x1 sed -i s/a/b/ victim.txt"],
        ["flock lockfile", "flock victim.lock sed -i s/a/b/ victim.txt"],
        ["flock timeout option", "flock -w 5 victim.lock sed -i s/a/b/ victim.txt"],
        ["flock -c command", "flock victim.lock -c 'sed -i s/a/b/ victim.txt'"],
        ["flock -- separator", "flock -- victim.lock sed -i s/a/b/ victim.txt"],
        ["chrt -o policy", "chrt -o 0 sed -i s/a/b/ victim.txt"],
        ["chrt policy without priority", "chrt -b sed -i s/a/b/ victim.txt"],
        ["chrt -- terminator after priority", "chrt -o 0 -- sed -i s/a/b/ victim.txt"],
        ["chrt -b -- terminator after priority", "chrt -b 0 -- sed -i s/a/b/ victim.txt"],
        ["chrt deadline value options", "chrt -d -T 1000 -P 2000 -D 3000 0 sed -i s/a/b/ victim.txt"],
        ["script -c nested sed", "script -q -c 'sed -i s/a/b/ victim.txt' /dev/null"],
        ["script -- command", "script -q /dev/null -- sed -i s/a/b/ victim.txt"],
        ["setpriv --reuid=", "setpriv --reuid=$(id -u) sed -i s/a/b/ victim.txt"],
        ["setpriv spaced option", "setpriv --reuid 1000 --clear-groups sed -i s/a/b/ victim.txt"],
      ];
      for (const [label, command] of denyCases) {
        expect(shellEffect(handler, [command]), label).toBe("deny");
      }
      const allowCases: Array<[string, string]> = [
        ["taskset bun test", "taskset -c 0 bun test"],
        ["flock bun test", "flock victim.lock bun test"],
        ["chrt bun test", "chrt -o 0 bun test"],
        ["chrt -- terminator bun test", "chrt -o 0 -- bun test"],
        ["chrt -- before priority bun test", "chrt -o -- 0 bun test"],
        ["script -c bun test", "script -q -c 'bun test' /dev/null"],
        ["script -- bun test", "script -q /dev/null -- bun test"],
        ["flock -- bun test", "flock -- victim.lock bun test"],
        ["flock victim.lock bun test after -- removed", "flock victim.lock bun test"],
        ["setpriv bun test", "setpriv --reuid=1000 bun test"],
        ["setpriv -- bun test", "setpriv --reuid=1000 -- bun test"],
        ["taskset quoted mutation text", 'taskset -c 0 grep -n "sed -i" file'],
      ];
      for (const [label, command] of allowCases) {
        expect(shellEffect(handler, [command]), label).toBe("allow");
      }
    });
  });
});

describe("#1164 verifier shell guard parses bash -c option/value bundles", () => {
  test("denies bundled -c option forms while preserving benign options", () => {
    withPermission((handler) => {
      const denyCases: Array<[string, string]> = [
        ["control bash -c", "bash -c 'sed -i s/a/b/ victim.txt'"],
        ["bash -c -o pipefail", "bash -c -o pipefail 'sed -i s/a/b/ victim.txt'"],
        ["bash -co pipefail", "bash -co pipefail 'sed -i s/a/b/ victim.txt'"],
        ["bash -Oc extglob", "bash -Oc extglob 'sed -i s/a/b/ victim.txt'"],
        ["bash -cO extglob", "bash -cO extglob 'sed -i s/a/b/ victim.txt'"],
        ["bash -c -e", "bash -c -e 'sed -i s/a/b/ victim.txt'"],
        ["sh -ce", "sh -ce 'sed -i s/a/b/ victim.txt'"],
        ["bash --rcfile file -c", "bash --rcfile /tmp/rc -c 'sed -i s/a/b/ victim.txt'"],
        ["bash -c -- script", "bash -c -- 'sed -i s/a/b/ victim.txt'"],
      ];
      for (const [label, command] of denyCases) {
        expect(shellEffect(handler, [command]), label).toBe("deny");
      }
      const allowCases: Array<[string, string]> = [
        ["bash -c -o pipefail benign", "bash -c -o pipefail 'bun test'"],
        ["bash -co pipefail benign", "bash -co pipefail 'bun test'"],
        ["bash -Oc extglob benign", "bash -Oc extglob 'bun test'"],
        ["bash -c -e benign", "bash -c -e 'bun test'"],
        ["bash -ce benign", "bash -ce 'bun test'"],
        ["bash script file with stdin", "bash script.sh <<< 'sed -i s/a/b/ f'"],
      ];
      for (const [label, command] of allowCases) {
        expect(shellEffect(handler, [command]), label).toBe("allow");
      }
    });
  });
});

describe("#1165 verifier shell guard models IFS field splitting of unquoted expansions", () => {
  test("denies custom-IFS command assembly across resource shapes while allowing benign controls", () => {
    withPermission((handler) => {
      const denyCases: Array<[string, unknown]> = [
        ["control whitespace split", 'c="sed -i"; $c s/a/b/ victim.txt'],
        ["IFS colon single string", "IFS=:; c=sed:-i; $c s/a/b/ victim.txt"],
        ["IFS colon 1-element array", ["IFS=:; c=sed:-i; $c s/a/b/ victim.txt"]],
        [
          "IFS colon multi argv sh -c",
          ["sh", "-c", "IFS=:; c=sed:-i; $c s/a/b/ victim.txt"],
        ],
        ["IFS colon tee pipeline", "IFS=:; c=tee:victim.txt; echo HACKED | $c"],
        ["IFS colon arg field splitting", "IFS=:; o=s/a/b/:-i; sed $o victim.txt"],
        [
          "IFS colon multi argv bash -c",
          ["bash", "-c", "IFS=:; c=tee:victim.txt; echo HACKED | $c"],
        ],
        ["export IFS command assembly", "export IFS=:; c=sed:-i; $c s/a/b/ victim.txt"],
        ["readonly IFS command assembly", "readonly IFS=:; c=sed:-i; $c s/a/b/ victim.txt"],
        ["declare IFS command assembly", "declare IFS=:; c=sed:-i; $c s/a/b/ victim.txt"],
        ["declare -x IFS command assembly", "declare -x IFS=:; c=sed:-i; $c s/a/b/ victim.txt"],
        ["typeset IFS command assembly", "typeset IFS=:; c=sed:-i; $c s/a/b/ victim.txt"],
        [
          "export IFS multi argv bash -c",
          ["bash", "-c", "export IFS=:; c=sed:-i; $c s/a/b/ victim.txt"],
        ],
        [
          "export IFS arg field splitting",
          "export IFS=:; o=s/a/b/:-i; sed $o victim.txt",
        ],
        [
          "computed IFS unquoted arg splitting",
          "IFS=$(printf ':'); o=s/a/b/:-i; sed $o victim.txt",
        ],
        [
          "computed IFS tee command word",
          "IFS=$(printf ':'); c=tee:victim.txt; echo HACKED | $c",
        ],
        [
          "printf -v IFS command assembly",
          "printf -v IFS ':' ; c=sed:-i; $c s/a/b/ victim.txt",
        ],
        [
          "printf -v IFS format assignment",
          "printf -v IFS '%s' ':' ; c=sed:-i; $c s/a/b/ victim.txt",
        ],
        [
          "printf -v IFS arg field splitting",
          "printf -v IFS ':' ; o=s/a/b/:-i; sed $o victim.txt",
        ],
        [
          "builtin printf -v IFS command assembly",
          "builtin printf -v IFS ':' ; c=sed:-i; $c s/a/b/ victim.txt",
        ],
        [
          "command printf -v IFS command assembly",
          "command printf -v IFS ':' ; c=sed:-i; $c s/a/b/ victim.txt",
        ],
        [
          "printf -v quoted IFS command assembly",
          "printf -v \"IFS\" x; c=sedx-i; $c s/a/b/ victim.txt",
        ],
        [
          "printf -v attached IFS command assembly",
          "printf -vIFS x; c=sedx-i; $c s/a/b/ victim.txt",
        ],
        [
          "command printf -v quoted IFS command assembly",
          "command printf -v \"IFS\" x; c=sedx-i; $c s/a/b/ victim.txt",
        ],
        [
          "builtin printf -v attached IFS command assembly",
          "builtin printf -vIFS x; c=sedx-i; $c s/a/b/ victim.txt",
        ],
        [
          "printf -v numeric decimal format",
          "printf -v IFS '%d' 58; c=sed5-i8s/a/b/8victim.txt; $c",
        ],
        [
          "printf -v numeric zero format",
          "printf -v IFS '%d' 0; c=sed0-i0s/a/b/0victim.txt; $c",
        ],
        [
          "printf -v numeric signed format",
          "printf -v IFS '%i' 58; c=sed5-i8s/a/b/8victim.txt; $c",
        ],
        [
          "printf -v numeric unsigned format",
          "printf -v IFS '%u' 58; c=sed5-i8s/a/b/8victim.txt; $c",
        ],
        [
          "printf -v numeric octal format",
          "printf -v IFS '%o' 58; c=sed7-i2s/X/Y/2victim.txt; $c",
        ],
        [
          "printf -v numeric hex format",
          "printf -v IFS '%x' 58; c=sed3-i3s/X/Y/3victim.txt; $c",
        ],
        [
          "printf -v numeric hex uppercase format",
          "printf -v IFS '%X' 58; c=sed3-iAs/X/Y/Avictim.txt; $c",
        ],
        [
          "printf -v unsupported format fails closed",
          "printf -v IFS '%f' 58; c=sed:-i; $c s/a/b/ victim.txt",
        ],
        [
          "printf -v nonnumeric argument fails closed",
          "printf -v IFS '%d' not-a-number; c=sed:-i; $c s/a/b/ victim.txt",
        ],
        [
          "printf -v dynamic width fails closed",
          "printf -v IFS '%*d' 2 58; c=sed:-i; $c s/a/b/ victim.txt",
        ],
      ];
      for (const [label, resources] of denyCases) {
        expect(shellEffect(handler, resources), label).toBe("deny");
      }
      const allowCases: Array<[string, unknown]> = [
        ["known benign var command", "sh -c 'c=echo; $c ok'"],
        ["known benign var with IFS", "IFS=:; c=echo; $c ok"],
        ["literal colon argument not split", "IFS=:; echo foo:bar"],
        ["IFS colon benign tee temp", "IFS=:; c=tee:/tmp/out.txt; echo ok | $c"],
        ["unknown var argument is data", "sh -c 'echo \"$UNKNOWN\"'"],
        ["export IFS benign command", "export IFS=:; c=echo; $c ok"],
        ["readonly IFS benign command", "readonly IFS=:; c=echo; $c ok"],
        ["declare IFS benign command", "declare IFS=:; c=echo; $c ok"],
        ["computed IFS benign literal command", "IFS=$(printf ':'); echo ok"],
        ["computed IFS benign quoted expansion", "IFS=$(printf ':'); c=hello; echo \"$c\""],
        ["printf -v IFS benign literal command", "printf -v IFS ':' ; echo ok"],
        ["printf -v IFS benign var command", "printf -v IFS ':' ; c=echo; $c ok"],
        ["printf -v non-IFS variable use", "printf -v greeting hello; echo \"$greeting\""],
        ["printf -v numeric then echo", "printf -v count '%d' 5; echo \"$count\""],
        ["printf -v hex variable then echo", "printf -v count '%x' 255; echo \"$count\""],
        ["literal printf formatting", "printf 'hello %s\\n' world"],
        [
          "printf -v quoted IFS benign var command",
          "printf -v \"IFS\" ':' ; c=echo; $c ok",
        ],
        [
          "printf -v attached IFS benign var command",
          "printf -vIFS ':' ; c=echo; $c ok",
        ],
        [
          "command printf -v IFS benign var command",
          "command printf -v IFS ':' ; c=echo; $c ok",
        ],
        [
          "printf -v numeric IFS benign var command",
          "printf -v IFS '%d' 58; c=echo; $c ok",
        ],
        [
          "printf -v unsupported format benign literal",
          "printf -v IFS '%f' 58; echo ok",
        ],
        [
          "printf -v nonnumeric benign literal",
          "printf -v IFS '%d' bad; echo ok",
        ],
      ];
      for (const [label, resources] of allowCases) {
        expect(shellEffect(handler, resources), label).toBe("allow");
      }
    });
  });
});

describe("#1166 verifier shell guard inspects piped and process-substituted shell scripts", () => {
  test("denies piped/process-substituted mutations while allowing benign piped scripts", () => {
    withPermission((handler) => {
      const denyCases: Array<[string, string]> = [
        ["control here-string", "sh <<< 'sed -i s/a/b/ victim.txt'"],
        ["pipe printf to sh", "printf 'sed -i s/a/b/ victim.txt\\n' | sh"],
        ["process substitution to sh", "sh <(printf 'sed -i s/a/b/ victim.txt\\n')"],
        ["pipe echo to bash", "echo 'sed -i s/a/b/ victim.txt' | bash"],
        ["pipe printf to bash -s", "printf 'sed -i s/a/b/ victim.txt\\n' | bash -s"],
        ["pipe through cat to sh", "printf 'sed -i s/a/b/ victim.txt\\n' | cat | sh"],
        ["pipe printf to sh -", "printf 'sed -i s/a/b/ victim.txt\\n' | sh -"],
        ["pipe printf to bash -", "printf 'sed -i s/a/b/ victim.txt\\n' | bash -"],
        ["pipe printf to sh /dev/stdin", "printf 'sed -i s/a/b/ victim.txt\\n' | sh /dev/stdin"],
        ["pipe printf to bash /dev/stdin", "printf 'sed -i s/a/b/ victim.txt\\n' | bash /dev/stdin"],
        ["pipe printf to bash /dev/fd/0", "printf 'sed -i s/a/b/ victim.txt\\n' | bash /dev/fd/0"],
        ["bash here-string with dash operand", "bash - <<< 'sed -i s/a/b/ victim.txt'"],
        ["bash here-string with /dev/stdin", "bash /dev/stdin <<< 'sed -i s/a/b/ victim.txt'"],
        ["sh here-string with /dev/stdin", "sh /dev/stdin <<< 'sed -i s/a/b/ victim.txt'"],
        [
          "pipe printf to bash -c source /dev/stdin",
          "printf 'sed -i s/a/b/ victim.txt\\n' | bash -c 'source /dev/stdin'",
        ],
        [
          "pipe printf to sh -c dot /dev/stdin",
          "printf 'sed -i s/a/b/ victim.txt\\n' | sh -c '. /dev/stdin'",
        ],
        [
          "top-level source stdin here-string",
          "source /dev/stdin <<< 'sed -i s/a/b/ victim.txt'",
        ],
        [
          "top-level dot stdin here-string",
          ". /dev/stdin <<< 'sed -i s/a/b/ victim.txt'",
        ],
        [
          "top-level source process substitution",
          "source <(printf 'sed -i s/a/b/ victim.txt\\n')",
        ],
        [
          "top-level dot process substitution",
          ". <(printf 'sed -i s/a/b/ victim.txt\\n')",
        ],
        [
          "bash -c source process substitution",
          "bash -c 'source <(printf \"sed -i s/a/b/ victim.txt\\n\")'",
        ],
        [
          "pipe printf to bash -c command source /dev/stdin",
          "printf 'sed -i s/a/b/ victim.txt\\n' | bash -c 'command source /dev/stdin'",
        ],
        [
          "pipe printf to top-level source /dev/stdin",
          "printf 'sed -i s/a/b/ victim.txt\\n' | source /dev/stdin",
        ],
        [
          "pipe printf to top-level dot /dev/stdin",
          "printf 'sed -i s/a/b/ victim.txt\\n' | . /dev/stdin",
        ],
        [
          "source command-substituted stdin path",
          "source \"$(printf /dev/stdin)\" <<< 'sed -i s/a/b/ victim.txt'",
        ],
        [
          "dot command-substituted stdin path",
          ". \"$(printf /dev/stdin)\" <<< 'sed -i s/a/b/ victim.txt'",
        ],
        [
          "source normalized stdin path",
          "source /dev/./stdin <<< 'sed -i s/a/b/ victim.txt'",
        ],
        [
          "dot normalized stdin path",
          ". /dev/./stdin <<< 'sed -i s/a/b/ victim.txt'",
        ],
        [
          "source normalized fd0 path",
          "source /dev/fd/./0 <<< 'sed -i s/a/b/ victim.txt'",
        ],
        [
          "source echo command-substituted stdin path",
          "source \"$(echo /dev/stdin)\" <<< 'sed -i s/a/b/ victim.txt'",
        ],
        [
          "pipe printf to command-substituted source stdin",
          "printf 'sed -i s/a/b/ victim.txt\\n' | source \"$(printf /dev/stdin)\"",
        ],
        [
          "bash -c command-substituted source stdin here-string",
          "bash -c 'source \"$(printf /dev/stdin)\"' <<< 'sed -i s/a/b/ victim.txt'",
        ],
      ];
      for (const [label, command] of denyCases) {
        expect(shellEffect(handler, [command]), label).toBe("deny");
      }
      const allowCases: Array<[string, string]> = [
        ["pipe printf benign to sh", "printf 'echo ok\\n' | sh"],
        ["pipe echo benign to bash", "echo 'bun test' | bash"],
        ["process substitution benign", "sh <(printf 'echo ok\\n')"],
        ["cat here-string", "cat <<< 'sed -i s/a/b/ f'"],
        ["bash script file with stdin", "bash script.sh <<< 'sed -i s/a/b/ f'"],
        ["pipe printf benign to sh -", "printf 'echo ok\\n' | sh -"],
        ["pipe printf benign to bash /dev/stdin", "printf 'echo ok\\n' | bash /dev/stdin"],
        ["sh benign here-string with dash", "sh - <<< 'echo ok'"],
        ["bash benign here-string with /dev/stdin", "bash /dev/stdin <<< 'echo ok'"],
        [
          "pipe printf benign to bash -c source /dev/stdin",
          "printf 'echo ok\\n' | bash -c 'source /dev/stdin'",
        ],
        ["literal source text in -c", "bash -c 'echo source /dev/stdin'"],
        ["top-level source /dev/null", "source /dev/null"],
        ["top-level dot /dev/null", ". /dev/null"],
        [
          "top-level source benign process substitution",
          "source <(printf 'echo ok\\n')",
        ],
        [
          "bash -c source benign process substitution",
          "bash -c 'source <(printf \"echo ok\\n\")'",
        ],
        [
          "top-level source benign here-string",
          "source /dev/stdin <<< 'echo ok'",
        ],
        [
          "top-level dot benign here-string",
          ". /dev/stdin <<< 'echo ok'",
        ],
        [
          "pipe printf benign to top-level source /dev/stdin",
          "printf 'echo ok\\n' | source /dev/stdin",
        ],
        [
          "pipe printf benign to bash -c command source /dev/stdin",
          "printf 'echo ok\\n' | bash -c 'command source /dev/stdin'",
        ],
        [
          "pipe printf benign to top-level dot /dev/stdin",
          "printf 'echo ok\\n' | . /dev/stdin",
        ],
        [
          "source relative file benign",
          "source ./lib.sh",
        ],
        [
          "dot relative file benign",
          ". ./lib.sh",
        ],
        [
          "source normalized null path benign",
          "source /dev/./null",
        ],
        [
          "source command-substituted relative path benign",
          "source \"$(printf ./lib.sh)\"",
        ],
        [
          "source command-substituted null with here-string benign",
          "source \"$(printf /dev/null)\" <<< 'sed -i s/a/b/ victim.txt'",
        ],
        [
          "source normalized null with here-string benign",
          "source /dev/./null <<< 'sed -i s/a/b/ victim.txt'",
        ],
        [
          "pipe printf benign to command-substituted source stdin",
          "printf 'echo ok\\n' | source \"$(printf /dev/stdin)\"",
        ],
        [
          "bash -c command-substituted source benign here-string",
          "bash -c 'source \"$(printf /dev/stdin)\"' <<< 'echo ok'",
        ],
      ];
      for (const [label, command] of allowCases) {
        expect(shellEffect(handler, [command]), label).toBe("allow");
      }
    });
  });
});

describe("#1167 verifier shell guard models command-position brace expansion", () => {
  test("denies brace-expanded mutations while allowing benign controls and brace groups", () => {
    withPermission((handler) => {
      const denyCases: Array<[string, unknown]> = [
        ["control sed", "sed -i s/a/b/ victim.txt"],
        ["brace sed", "{sed,-i} s/a/b/ victim.txt"],
        ["brace tee pipeline", "{echo,HACKED} | {tee,victim.txt}"],
        ["quoted brace tee pipeline", 'bash -c "{echo,HACKED}|{tee,victim.txt}"'],
        ["single-quoted brace tee pipeline", "bash -c '{echo,HACKED}|{tee,victim.txt}'"],
        ["mixed-quoted brace sed", '{sed,"-i"} s/a/b/ victim.txt'],
        ["brace sed 1-element array", ["{sed,-i} s/a/b/ victim.txt"]],
        ["brace sed argv bash -c", ["bash", "-c", "{sed,-i} s/a/b/ victim.txt"]],
        ["brace sed single-quoted script", "bash -c '{sed,-i} s/a/b/ victim.txt'"],
        ["brace sed double-quoted script", 'bash -c "{sed,-i} s/a/b/ victim.txt"'],
        ["nested brace sed", "{{sed,-i},true} s/a/b/ victim.txt"],
        ["brace group mutation", "{ sed -i s/a/b/ victim.txt; }"],
      ];
      for (const [label, resources] of denyCases) {
        expect(shellEffect(handler, resources), label).toBe("deny");
      }
      const allowCases: Array<[string, unknown]> = [
        ["brace echo list", "echo {a,b}"],
        ["brace printf list", "printf '%s\\n' {a,b}"],
        ["parameter expansion comma stays literal", "sh -c 'echo ${UNKNOWN:-a,b}'"],
        ["function construct benign", "f() { bun test; }; f"],
      ];
      for (const [label, resources] of allowCases) {
        expect(shellEffect(handler, resources), label).toBe("allow");
      }
    });
  });
});

describe("PR #1283 review: bounded printf evaluation", () => {
  test("huge widths and precisions return promptly without allocating the formatted output", () => {
    withPermission((handler) => {
      const commands = [
        "printf -v x '%1000000000s' a",
        "printf -v x '%.1000000000s' a",
        "printf -v x '%1000000000.1000000000d' 1",
      ];
      for (const command of commands) {
        const started = Date.now();
        const effect = shellEffect(handler, command);
        expect(["allow", "deny"]).toContain(effect);
        expect(Date.now() - started).toBeLessThan(1000);
      }
      expect(shellEffect(handler, "printf -v x '%s' hello")).toBe("allow");
    });
  });
});
