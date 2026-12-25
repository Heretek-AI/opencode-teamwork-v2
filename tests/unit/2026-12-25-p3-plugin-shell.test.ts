import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HookHandler, PluginContext } from "../../src/plugin/index.ts";

// Isolate the XDG store in a temp dir BEFORE dynamically importing the plugin
// (mirrors tests/unit/2026-12-25-p2-plugin-workflow-guard.test.ts).
const previousXdg = process.env["XDG_DATA_HOME"];
const xdgDir = mkdtempSync(join(tmpdir(), "teamwork-p3-shell-xdg-"));
const projectDir = mkdtempSync(join(tmpdir(), "teamwork-p3-shell-proj-"));
process.env["XDG_DATA_HOME"] = xdgDir;

const pluginModule = await import("../../src/plugin/index.ts");
const plugin = pluginModule.default;

afterAll(() => {
  if (previousXdg === undefined) delete process.env["XDG_DATA_HOME"];
  else process.env["XDG_DATA_HOME"] = previousXdg;
  rmSync(xdgDir, { recursive: true, force: true });
  rmSync(projectDir, { recursive: true, force: true });
});

function evaluatePermission(event: Record<string, unknown>): string {
  let handler: HookHandler | undefined;
  const ctx: PluginContext = {
    location: { directory: projectDir },
    tool: {
      transform: (fn) => fn({ namespace: () => {}, add: () => {} }),
      execute: { before: () => {} },
    },
    permission: {
      hook: (name: unknown, h: unknown) => {
        if (name === "evaluate" && typeof h === "function") handler = h as HookHandler;
      },
    },
    log: { warn: () => {}, info: () => {} },
  };
  const cleanup = plugin.setup(ctx);
  try {
    if (!handler) throw new Error("permission evaluate handler not registered");
    handler(event);
    return typeof event["effect"] === "string" ? event["effect"] : "";
  } finally {
    cleanup();
  }
}

function shellEffect(command: string, agent = "verifier", action = "shell"): string {
  return evaluatePermission({
    agent,
    action,
    resources: [command],
    effect: "allow",
  });
}

function shellResourcesEffect(resources: unknown, agent = "verifier", action = "shell"): string {
  return evaluatePermission({
    agent,
    action,
    resources,
    effect: "allow",
  });
}

function expectShellEffect(command: string, expected: "allow" | "deny"): void {
  expect(shellEffect(command), `verifier shell for ${JSON.stringify(command)}`).toBe(expected);
}

describe("#781 verifier shell mutation guard allows quoted/benign mutation text", () => {
  const allowCases: Array<[string, string]> = [
    ["quoted sed -i in bun test -t", 'bun test -t "sed -i fixture"'],
    ["quoted gofmt -w in grep pattern", 'grep -n "gofmt -w " src/plugin/index.ts'],
    ["quoted --fix in echo", 'echo "eslint --fix "'],
    ["quoted tee in echo", 'echo "tee out.txt"'],
    ["single-quoted sed --in-place in grep pattern", "grep -n 'sed --in-place' src/plugin/index.ts"],
    ["quoted clang-format -i in echo", 'echo "clang-format -i"'],
    ["quoted --fix in bun test -t", 'bun test -t "--fix"'],
    ["quoted tee traversal text in grep pattern", 'grep -n "tee /tmp/../repo/out" src/plugin/index.ts'],
  ];
  for (const [label, command] of allowCases) {
    test(`allows ${label}`, () => {
      expectShellEffect(command, "allow");
    });
  }

  test("allows quoted sed -i text in a chained command", () => {
    expectShellEffect('grep -n "sed -i" file && bun test', "allow");
  });
});

describe("#792 verifier shell mutation guard denies quoted sed/perl in-place forms", () => {
  const denyCases: Array<[string, string]> = [
    ["control: unquoted sed -i", "sed -i s/a/b/ x.ts"],
    ["sed -i''", "sed -i'' s/a/b/ x.ts"],
    ['sed -i""', 'sed -i"" s/a/b/ x.ts'],
    ["sed -i'' -e", "sed -i'' -e 's/a/b/' x.ts"],
    ["control: unquoted perl -pi -e", "perl -pi -e s/a/b/ x.ts"],
    ["perl -i'' -pe", "perl -i'' -pe s/a/b/ x.ts"],
    ['perl -i"" -pe', 'perl -i"" -pe s/a/b/ x.ts'],
    ["perl -pi'' -e", "perl -pi'' -e s/a/b/ x.ts"],
    ["single-quoted -i", "sed '-i' s/a/b/ x.ts"],
    ["double-quoted -i", 'sed "-i" s/a/b/ x.ts'],
  ];
  for (const [label, command] of denyCases) {
    test(`denies ${label}`, () => {
      expectShellEffect(command, "deny");
    });
  }

  test("denies quoted sed -i'' in a chained command", () => {
    expectShellEffect("bun test && sed -i'' s/a/b/ x.ts", "deny");
  });
});

describe("verifier shell mutation guard preservation controls", () => {
  test("denies existing GNU --in-place and sed/perl in-place forms", () => {
    for (const command of [
      "sed --in-place s/a/b/ src/x.ts",
      "sed --in-place=.bak s/a/b/ src/x.ts",
      "sed -e s/a/b/ --in-place src/x.ts",
      "sed --in-place='' s/a/b/ src/x.ts",
      "perl -i -pe s/a/b/ src/x.ts",
    ]) {
      expectShellEffect(command, "deny");
    }
  });

  test("denies existing redirection and tee writes to worktree files", () => {
    for (const command of [
      "bun test >| src/x.ts",
      "bun test >& src/x.ts",
      "bun test >&src/x.ts",
      "bun test > /tmp/../repo/src/x.ts",
      "bun test | tee /tmp/../repo/src/x.ts",
      "printf ok > result.txt",
      'printf ok > "result.txt"',
      "bun test 2>&1 | tee out.txt",
      "bun test | tee out.txt",
      "bun test >> results.txt",
      "bun test > results.txt",
    ]) {
      expectShellEffect(command, "deny");
    }
  });

  test("denies existing formatter write flags", () => {
    for (const command of [
      "gofmt -w ./...",
      "clang-format -i src/x.ts",
      "prettier --write src/",
      "eslint --fix src/",
    ]) {
      expectShellEffect(command, "deny");
    }
  });

  test("allows existing benign shell and /tmp redirection forms", () => {
    for (const command of [
      "bun test",
      "bun test 2>&1",
      "bun test >&2",
      "bun test 2>&-",
      "bun test > /tmp/out.txt",
      "bun test > /dev/null",
      "bun test | tee /tmp/out.txt",
      "grep -n '=>' src/plugin/index.ts",
      'grep -n "a > b" src/plugin/index.ts',
      "echo a \\> b",
      "cp src/a.ts /tmp/a.ts",
    ]) {
      expectShellEffect(command, "allow");
    }
  });

  test("non-verifier shell mutations stay allowed and verifier read actions stay allowed", () => {
    expect(shellEffect("sed -i s/a/b/ src/x.ts", "worker")).toBe("allow");
    expect(shellEffect("sed -i s/a/b/ src/x.ts", "verifier", "read")).toBe("allow");
  });
});

describe("verifier shell mutation guard parses command substitutions", () => {
  const denyCases: Array<[string, string]> = [
    ["double-quoted $(...) running sed -i", 'echo "$(sed -i s/a/b/ x.ts)"'],
    ["backtick running sed -i", "echo `sed -i s/a/b/ x.ts`"],
    ["assignment $(...) running sed -i", 'x="$(sed -i s/a/b/ x.ts)"'],
    ["$(...) running tee", 'echo "$(tee out.txt)"'],
    ["$(...) running prettier --write", 'echo "$(prettier --write src/x.ts)"'],
    ["bash -c with $(...) running sed -i", `bash -c 'echo "$(sed -i s/a/b/ x.ts)"'`],
    ["nested $(...) running sed -i", 'echo "$(echo "$(sed -i s/a/b/ x.ts)")"'],
    ["unterminated $(...) stays total and denies sed -i", 'echo "$(sed -i s/a/b/ x.ts"'],
  ];
  for (const [label, command] of denyCases) {
    test(`denies ${label}`, () => {
      expectShellEffect(command, "deny");
    });
  }

  const allowCases: Array<[string, string]> = [
    ["single-quoted $(...) literal", "echo '$(sed -i s/a/b/ x.ts)'"],
    ["escaped $(...) in double quotes literal", 'echo "\\$(sed -i s/a/b/ x.ts)"'],
    ["escaped backtick in double quotes literal", 'echo "\\`sed -i s/a/b/ x.ts\\`"'],
    ["benign $(git status --porcelain)", 'echo "$(git status --porcelain)"'],
    ["unterminated benign $(...) stays total", 'echo "$(bun test"'],
  ];
  for (const [label, command] of allowCases) {
    test(`allows ${label}`, () => {
      expectShellEffect(command, "allow");
    });
  }
});

describe("verifier shell mutation guard unwraps wrappers and control constructs", () => {
  const denyCases: Array<[string, string]> = [
    ["sudo prefix", "sudo sed -i s/a/b/ x.ts"],
    ["sudo -u value option", "sudo -u root sed -i s/a/b/ x.ts"],
    ["nice -n prefix", "nice -n 10 sed -i s/a/b/ x.ts"],
    ["nice --adjustment= form", "nice --adjustment=10 sed -i s/a/b/ x.ts"],
    ["timeout duration prefix", "timeout 5 sed -i s/a/b/ x.ts"],
    ["timeout -s value option", "timeout -s KILL 5 sed -i s/a/b/ x.ts"],
    ["stdbuf -oL prefix", "stdbuf -oL sed -i s/a/b/ x.ts"],
    ["find -exec ... +", "find . -exec sed -i s/a/b/ x.ts {} +"],
    ["find -exec ... semicolon", "find . -exec sed -i s/a/b/ x.ts {} \\;"],
    ["find -execdir ... semicolon", "find . -execdir sed -i s/a/b/ x.ts {} \\;"],
    ["xargs sed -i", "echo foo | xargs sed -i s/a/b/ x.ts"],
    ["xargs -I value option", "xargs -I {} sed -i s/a/b/ x.ts"],
    ["watch wrapped command", "watch -n 2 sed -i s/a/b/ x.ts"],
    ["busybox applet", "busybox sed -i s/a/b/ x.ts"],
    ["setsid prefix", "setsid sed -i s/a/b/ x.ts"],
    ["ionice prefix", "ionice -c 2 sed -i s/a/b/ x.ts"],
    ["if/then construct", "if true; then sed -i s/a/b/ x.ts; fi"],
    ["function with parentheses", "f() { sed -i s/a/b/ x.ts; }; f"],
    ["function keyword declaration", "function f { sed -i s/a/b/ x.ts; }"],
    ["brace group", "{ sed -i s/a/b/ x.ts; }"],
    ["negation prefix", "! sed -i s/a/b/ x.ts"],
    ["sudo tee", "sudo tee out.txt"],
    ["xargs tee", "echo foo | xargs tee out.txt"],
    ["find -exec tee", "find . -exec tee out.txt \\;"],
    ["sudo prettier --write", "sudo prettier --write src/"],
  ];
  for (const [label, command] of denyCases) {
    test(`denies ${label}`, () => {
      expectShellEffect(command, "deny");
    });
  }

  const allowCases: Array<[string, string]> = [
    ["find -exec grep quoted sed -i text", 'find . -exec grep "sed -i" {} \\;'],
    ["if/then bun test", "if true; then bun test; fi"],
    ["benign $(git status --porcelain)", 'echo "$(git status --porcelain)"'],
    ["sudo bun test", "sudo bun test"],
    ["timeout bun test", "timeout 5 bun test"],
  ];
  for (const [label, command] of allowCases) {
    test(`allows ${label}`, () => {
      expectShellEffect(command, "allow");
    });
  }
});

describe("verifier shell mutation guard joins multi-resource commands", () => {
  test("denies split sed -i resources", () => {
    expect(shellResourcesEffect(["sed", "-i", "s/a/b/", "x.ts"])).toBe("deny");
  });

  test("denies a mutation in one of several resource parts", () => {
    expect(shellResourcesEffect(["bun test", "eslint --fix src/"])).toBe("deny");
  });

  test("allows split benign resources", () => {
    expect(shellResourcesEffect(["bun", "test"])).toBe("allow");
  });
});

describe("verifier shell mutation guard parses arithmetic expansions", () => {
  const allowCases: Array<[string, string]> = [
    ["double-quoted arithmetic greater-than comparison", 'echo "$((1 > 2))"'],
    ["unquoted arithmetic with spaces", "echo $((1 + 2))"],
    ["unquoted arithmetic less-than comparison", "echo $((1 < 2))"],
    ["nested arithmetic parentheses", 'echo "$(( 1 + (2 * 3) ))"'],
    ["arithmetic inside double-quoted parameter expansion", 'echo "${x:-$((1 > 2))}"'],
    ["nested arithmetic expansion", 'echo "$((1 + $((2 > 1))))"'],
    ["arithmetic shift operators stay in the word", 'echo "$((1 >> 2 << 3))"'],
    ["arithmetic as a printf argument", "printf '%s' $((1 > 2))"],
    ["arithmetic followed by a second command", 'echo $((1 + 2)); echo "$((3 > 4))"'],
    ["benign command substitution inside arithmetic", 'echo "$(( $(git status --porcelain) ))"'],
    ["escaped dollar in arithmetic stays literal", 'echo "$(( \\$(sed -i s/a/b/ x.ts) ))"'],
    ["escaped backtick in arithmetic stays literal", 'echo "$(( \\`sed -i s/a/b/ x.ts\\` ))"'],
    ["escaped arithmetic paren stays literal", 'echo "$(( 1 \\) > 2 ))"'],
    ["arithmetic comparison with an allowed /tmp redirect", 'echo "$((1 > 2))" > /tmp/out.txt'],
    ["unterminated arithmetic stays total", 'echo "$((1 > 2"'],
    ["unterminated unquoted arithmetic stays total", "echo $((1 > 2"],
  ];
  for (const [label, command] of allowCases) {
    test(`allows ${label}`, () => {
      expectShellEffect(command, "allow");
    });
  }

  const denyCases: Array<[string, string]> = [
    [
      "single-quoted substitution text inside arithmetic is not literal in Bash",
      "echo \"$(( 'x$(sed -i s/a/b/ x.ts)' == 'y' ))\"",
    ],
    ["double-quoted arithmetic embedded substitution", 'echo "$(( $(sed -i s/a/b/ x.ts) ))"'],
    ["backtick substitution inside arithmetic", 'echo "$(( `sed -i s/a/b/ x.ts` ))"'],
    ["unquoted arithmetic embedded substitution", "echo $(( $(sed -i s/a/b/ x.ts) ))"],
    [
      "nested command substitution inside arithmetic",
      'echo "$(( 1 + $(echo $(sed -i s/a/b/ x.ts)) ))"',
    ],
    [
      "embedded formatter write inside arithmetic",
      'echo "$(( $(prettier --write src/x.ts) ))"',
    ],
    [
      "unterminated arithmetic embedded mutation substitution",
      'echo "$(( $(sed -i s/a/b/ x.ts"',
    ],
    [
      "double-escaped dollar substitution inside arithmetic",
      'echo "$(( \\\\$(sed -i s/a/b/ x.ts) ))"',
    ],
    [
      "double-quoted substitution inside arithmetic",
      'echo "$(( "x$(sed -i s/a/b/ x.ts)" == "y" ))"',
    ],
    [
      "arithmetic embedded mutation with real file redirect",
      'echo "$(( $(sed -i s/a/b/ x.ts) ))" > out.txt',
    ],
  ];
  for (const [label, command] of denyCases) {
    test(`denies ${label}`, () => {
      expectShellEffect(command, "deny");
    });
  }

  test("deeply nested arithmetic expansions stay total and allow benign compares", () => {
    const depth = 200;
    const nested = 'echo "' + "$((".repeat(depth) + "1 > 2" + "))".repeat(depth) + '"';
    expectShellEffect(nested, "allow");
    const embedded =
      'echo "' + "$((".repeat(depth) + "$(sed -i s/a/b/ x.ts)" + "))".repeat(depth) + '"';
    expectShellEffect(embedded, "deny");
  });

  test("deeply nested command substitutions inside arithmetic stay total", () => {
    const depth = 80;
    const command = "echo $(( " + "$(".repeat(depth) + "git status" + ")".repeat(depth) + " ))";
    expect(["allow", "deny"]).toContain(shellEffect(command));
  });
});

describe("verifier shell mutation guard handles wrapper value options", () => {
  const denyCases: Array<[string, string]> = [
    ["env --argv0 spaced sed", "env --argv0 foo sed -i s/a/b/ x.ts"],
    ["env -a spaced sed", "env -a foo sed -i s/a/b/ x.ts"],
    ["env --env0-from spaced sed", "env --env0-from file sed -i s/a/b/ x.ts"],
    ["env --argv0=form sed", "env --argv0=foo sed -i s/a/b/ x.ts"],
    ["env -a attached sed", "env -afoo sed -i s/a/b/ x.ts"],
    ["env --env0-from=form sed", "env --env0-from=file sed -i s/a/b/ x.ts"],
    ["env -u spaced sed", "env -u FOO sed -i s/a/b/ x.ts"],
    ["env -u attached sed", "env -uFOO sed -i s/a/b/ x.ts"],
    ["env --unset spaced sed", "env --unset FOO sed -i s/a/b/ x.ts"],
    ["env --unset=form sed", "env --unset=FOO sed -i s/a/b/ x.ts"],
    ["env -C spaced sed", "env -C /tmp sed -i s/a/b/ x.ts"],
    ["env -C attached sed", "env -C/tmp sed -i s/a/b/ x.ts"],
    ["env --chdir spaced sed", "env --chdir /tmp sed -i s/a/b/ x.ts"],
    ["env short cluster -ia sed", "env -ia foo sed -i s/a/b/ x.ts"],
    ["env -S attached split string", "env -S'sed -i s/a/b/ x.ts'"],
    ["npx --cache spaced prettier", "npx --cache /tmp prettier --write src/"],
    ["npx --cache=form prettier", "npx --cache=/tmp prettier --write src/"],
    ["npx --registry spaced prettier", "npx --registry http://127.0.0.1:9 prettier --write src/"],
    ["npx --shell spaced prettier", "npx --shell /bin/sh prettier --write src/"],
    ["npx -p attached prettier", "npx -pfoo prettier --write src/"],
    ["npx -p spaced prettier", "npx -p foo prettier --write src/"],
    ["npx --call spaced script", "npx --call 'sed -i s/a/b/ x.ts'"],
    ["npx -c attached script", "npx -c'sed -i s/a/b/ x.ts'"],
    [
      "npm --registry spaced exec --call",
      "npm --registry http://127.0.0.1:9 exec --call 'sed -i s/a/b/ x.ts'",
    ],
    ["npm --cache spaced exec --call", "npm --cache /tmp exec --call 'sed -i s/a/b/ x.ts'"],
    ["npm --cache=form exec --call", "npm --cache=/tmp exec --call 'sed -i s/a/b/ x.ts'"],
    [
      "npm exec --registry spaced --call",
      "npm exec --registry http://127.0.0.1:9 --call 'sed -i s/a/b/ x.ts'",
    ],
    ["npm -C spaced exec --call", "npm -C /tmp exec --call 'sed -i s/a/b/ x.ts'"],
    ["npm -C attached exec --call", "npm -C/tmp exec --call 'sed -i s/a/b/ x.ts'"],
    ["npm --prefix spaced exec --call", "npm --prefix /tmp exec --call 'sed -i s/a/b/ x.ts'"],
    ["npm --yes false exec --call", "npm --yes false exec --call 'sed -i s/a/b/ x.ts'"],
    ["npm --color always exec --call", "npm --color always exec --call 'sed -i s/a/b/ x.ts'"],
    ["npm --browser value exec --call", "npm --browser firefox exec --call 'sed -i s/a/b/ x.ts'"],
    ["npm --call script before exec", "npm --call 'sed -i s/a/b/ x.ts' exec"],
    ["npm exec --cache spaced sed", "npm exec --cache /tmp sed -i s/a/b/ x.ts"],
    ["pnpm --reporter spaced exec sed", "pnpm --reporter silent exec sed -i s/a/b/ x.ts"],
    ["pnpm --reporter=form exec sed", "pnpm --reporter=silent exec sed -i s/a/b/ x.ts"],
    ["pnpm --cache-dir spaced exec sed", "pnpm --cache-dir /tmp exec sed -i s/a/b/ x.ts"],
    ["pnpm --store-dir spaced exec sed", "pnpm --store-dir /tmp exec sed -i s/a/b/ x.ts"],
    ["pnpm -C spaced exec sed", "pnpm -C /tmp exec sed -i s/a/b/ x.ts"],
    ["pnpm -C attached exec sed", "pnpm -C/tmp exec sed -i s/a/b/ x.ts"],
    ["pnpm -F spaced exec sed", "pnpm -F pkg exec sed -i s/a/b/ x.ts"],
    ["pnpm --reporter after exec sed", "pnpm exec --reporter silent sed -i s/a/b/ x.ts"],
    ["pnpm exec --shell-mode sed", "pnpm exec --shell-mode sed -i s/a/b/ x.ts"],
    ["pnpm exec -c shell-mode sed", "pnpm exec -c sed -i s/a/b/ x.ts"],
    ["pnpm exec -c quoted shell script", 'pnpm exec -c "sed -i s/a/b/ x.ts"'],
    ["pnpm exec --shell-mode quoted shell script", 'pnpm exec --shell-mode "sed -i s/a/b/ x.ts"'],
    ["pnpm dlx -c quoted shell script", 'pnpm dlx -c "sed -i s/a/b/ x.ts"'],
    [
      "pnpm --config.registry=form exec sed",
      "pnpm --config.registry=http://127.0.0.1:9 exec sed -i s/a/b/ x.ts",
    ],
    [
      "pnpm --config.registry spaced exec sed",
      "pnpm --config.registry http://127.0.0.1:9 exec sed -i s/a/b/ x.ts",
    ],
    [
      "pnpm --reporter spaced exec separator sed",
      "pnpm --reporter silent exec -- sed -i s/a/b/ x.ts",
    ],
    ["yarn --network-timeout spaced prettier", "yarn --network-timeout 10 prettier --write src/"],
    ["yarn --network-timeout=form prettier", "yarn --network-timeout=10 prettier --write src/"],
    ["yarn --cache-folder spaced prettier", "yarn --cache-folder /tmp prettier --write src/"],
    ["yarn --registry spaced prettier", "yarn --registry http://127.0.0.1:9 prettier --write src/"],
    ["yarn --cwd spaced prettier", "yarn --cwd /tmp prettier --write src/"],
    ["yarn -C spaced prettier", "yarn -C /tmp prettier --write src/"],
    ["bun --cwd spaced x prettier", "bun --cwd /tmp x prettier --write src/"],
    ["bun --cwd=form x prettier", "bun --cwd=/tmp x prettier --write src/"],
    ["bun --env-file spaced x prettier", "bun --env-file .env x prettier --write src/"],
    ["bun --env-file=form x prettier", "bun --env-file=.env x prettier --write src/"],
    ["bun --config spaced x prettier", "bun --config cfg.json x prettier --write src/"],
    ["bun -c spaced x prettier", "bun -c cfg.json x prettier --write src/"],
    ["bun -c attached x prettier", "bun -ccfg.json x prettier --write src/"],
    ["bun --preload spaced x prettier", "bun --preload ./x.ts x prettier --write src/"],
    ["bun -r spaced x prettier", "bun -r ./x.ts x prettier --write src/"],
    ["bun -r attached x prettier", "bun -r./x.ts x prettier --write src/"],
    ["bun exec script mutation", 'bun exec "sed -i s/a/b/ x.ts"'],
    ["bunx --cwd spaced prettier", "bunx --cwd /tmp prettier --write src/"],
    ["bunx --env-file spaced prettier", "bunx --env-file .env prettier --write src/"],
    ["sudo --user spaced sed", "sudo --user root sed -i s/a/b/ x.ts"],
    ["timeout --signal spaced sed", "timeout --signal KILL 5 sed -i s/a/b/ x.ts"],
    ["stdbuf --output spaced sed", "stdbuf --output L sed -i s/a/b/ x.ts"],
    ["watch --interval spaced sed", "watch --interval 2 sed -i s/a/b/ x.ts"],
    ["watch --shotsdir spaced sed", "watch --shotsdir /tmp sed -i s/a/b/ x.ts"],
    ["xargs --max-args spaced sed", "xargs --max-args 1 sed -i s/a/b/ x.ts"],
    ["xargs --process-slot-var spaced sed", "xargs --process-slot-var X sed -i s/a/b/ x.ts"],
  ];
  for (const [label, command] of denyCases) {
    test(`denies ${label}`, () => {
      expectShellEffect(command, "deny");
    });
  }

  test("boolean wrapper options never consume the following command", () => {
    for (const command of [
      "npx --yes prettier --write src/",
      "npx -y prettier --write src/",
      "npx --no-install prettier --write src/",
      "npx --workspaces prettier --write src/",
      "npm --yes exec --call 'sed -i s/a/b/ x.ts'",
      "npm -y exec --call 'sed -i s/a/b/ x.ts'",
      "pnpm --yes exec sed -i s/a/b/ x.ts",
      "pnpm -y exec sed -i s/a/b/ x.ts",
      "yarn --silent prettier --write src/",
      "yarn --offline prettier --write src/",
      "bun --silent x prettier --write src/",
      "bun --bun x prettier --write src/",
      "bun -i x prettier --write src/",
      "bunx --silent prettier --write src/",
      "env -i sed -i s/a/b/ x.ts",
      "env --ignore-environment sed -i s/a/b/ x.ts",
    ]) {
      expectShellEffect(command, "deny");
    }
  });

  test("allows benign wrapped commands after value and boolean options", () => {
    for (const command of [
      "env -i bun test",
      "env --ignore-environment bun test",
      "npx --yes bun test",
      "npm --yes test",
      "npm --cache /tmp test",
      "pnpm --reporter silent test",
      "pnpm --cache-dir /tmp test",
      "yarn --network-timeout 10 test",
      "bun --cwd /tmp test",
      "bun --env-file .env run build",
      "bun --cwd /tmp exec bun test",
      "bunx --cwd /tmp bun test",
      'pnpm exec -c "echo hi"',
      'pnpm exec --shell-mode "bun test"',
      'pnpm dlx -c "bun test"',
      "sudo --user root bun test",
      "watch --shotsdir /tmp bun test",
    ]) {
      expectShellEffect(command, "allow");
    }
  });
});
