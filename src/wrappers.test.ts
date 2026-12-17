// SPDX-License-Identifier: MIT
// Part of unbash-walker.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parse as parseBash } from "unbash";
import { extractAllCommandsFromAST } from "./extract.ts";
import { getBasename, getCommandArgs } from "./resolve.ts";
import type { CommandRef } from "./types.ts";
import { expandWrapperCommands, formatWrapperDisplay } from "./wrappers.ts";

/** Parse a script, extract + expand wrappers, return commands as "name arg arg" strings. */
function expanded(raw: string): string[] {
  const ast = parseBash(raw);
  const refs = extractAllCommandsFromAST(ast, raw);
  const { commands } = expandWrapperCommands(refs);
  return commands.map((c) => {
    const name = getBasename(c);
    const args = getCommandArgs(c);
    return [name, ...args].join(" ").trim();
  });
}

/** Parse a script and return its first CommandRef, unexpanded. */
function firstRef(raw: string): CommandRef {
  const ast = parseBash(raw);
  const ref = extractAllCommandsFromAST(ast, raw)[0];
  assert.ok(ref, `no command ref for ${JSON.stringify(raw)}`);
  return ref;
}

describe("expandWrapperCommands", () => {
  describe("sh/bash -c", () => {
    it("expands `sh -c 'git push --force'` to include inner command", () => {
      const out = expanded("sh -c 'git push --force'");
      assert.ok(
        out.includes("git push --force"),
        `got: ${JSON.stringify(out)}`,
      );
    });

    it("expands bash -c with multiple chained commands", () => {
      const out = expanded('bash -c "echo hi && rm -rf /"');
      assert.ok(out.includes("echo hi"), `got: ${JSON.stringify(out)}`);
      assert.ok(out.includes("rm -rf /"), `got: ${JSON.stringify(out)}`);
    });

    it("expands zsh -c like sh -c", () => {
      const out = expanded("zsh -c 'ls -la'");
      assert.ok(out.includes("ls -la"), `got: ${JSON.stringify(out)}`);
    });
  });

  describe("sudo / env", () => {
    it("strips sudo and exposes the inner command", () => {
      const out = expanded("sudo rm /tmp/x");
      assert.ok(out.includes("rm /tmp/x"), `got: ${JSON.stringify(out)}`);
    });

    it("strips env and exposes the inner command", () => {
      const out = expanded("env VAR=x cmd a b");
      assert.ok(out.includes("cmd a b"), `got: ${JSON.stringify(out)}`);
    });

    it("keeps a quoted sh -c script whole under sudo", () => {
      const out = expanded("sudo sh -c 'rm -rf /'");
      assert.ok(out.includes("rm -rf /"), `got: ${JSON.stringify(out)}`);
      assert.ok(
        !out.includes("rm"),
        `bare rm surfaced: ${JSON.stringify(out)}`,
      );
    });

    it("keeps a quoted argument as one word under sudo", () => {
      const out = expanded("sudo rm 'my file'");
      assert.ok(out.includes("rm my file"), `got: ${JSON.stringify(out)}`);
      assert.ok(
        !out.some((s) => s.startsWith("my ") || s === "rm my"),
        `got: ${JSON.stringify(out)}`,
      );
    });

    it("does not split a quoted argument at a separator under sudo", () => {
      const out = expanded("sudo echo 'a; rm -rf /'");
      assert.ok(
        !out.includes("rm -rf /"),
        `quoted text surfaced as a command: ${JSON.stringify(out)}`,
      );
    });

    it("handles sudo flags with value args", () => {
      // -u root consumes a value; sub-command starts after it.
      const out = expanded("sudo -u root rm /tmp/x");
      assert.ok(out.includes("rm /tmp/x"), `got: ${JSON.stringify(out)}`);
    });
  });

  describe("run0", () => {
    it("strips run0 and exposes the inner command", () => {
      const out = expanded("run0 rm /tmp/x");
      assert.ok(out.includes("rm /tmp/x"), `got: ${JSON.stringify(out)}`);
    });

    it("skips short options that take a separate value", () => {
      const out = expanded("run0 -u root -g wheel -D /etc rm /tmp/x");
      assert.ok(out.includes("rm /tmp/x"), `got: ${JSON.stringify(out)}`);
    });

    it("skips long options that take a separate value", () => {
      const out = expanded(
        "run0 --user root --setenv FOO=bar --property CPUQuota=50% rm /tmp/x",
      );
      assert.ok(out.includes("rm /tmp/x"), `got: ${JSON.stringify(out)}`);
    });

    it("skips long options written as --opt=value", () => {
      const out = expanded("run0 --chdir=/etc --unit=x rm /tmp/x");
      assert.ok(out.includes("rm /tmp/x"), `got: ${JSON.stringify(out)}`);
    });

    it("skips boolean options without eating the command", () => {
      const out = expanded("run0 --pipe -n --via-shell rm /tmp/x");
      assert.ok(out.includes("rm /tmp/x"), `got: ${JSON.stringify(out)}`);
    });

    it("expands through nested sh -c", () => {
      const out = expanded(
        "run0 sh -c 'rm -f /etc/x; systemctl daemon-reload'",
      );
      assert.ok(out.includes("rm -f /etc/x"), `got: ${JSON.stringify(out)}`);
      assert.ok(
        out.includes("systemctl daemon-reload"),
        `got: ${JSON.stringify(out)}`,
      );
    });

    it("yields no sub-command for bare run0 (interactive shell)", () => {
      const out = expanded("run0 --pty");
      assert.deepEqual(out, ["run0 --pty"]);
    });

    it("does not expand run0 when it is only an argument", () => {
      const out = expanded("echo run0 rm /tmp/x");
      assert.deepEqual(out, ["echo run0 rm /tmp/x"]);
    });
  });

  describe("xargs / nice / nohup / strace", () => {
    it("expands xargs", () => {
      const out = expanded("xargs -n 1 rm");
      assert.ok(out.includes("rm"), `got: ${JSON.stringify(out)}`);
    });

    it("expands nice", () => {
      const out = expanded("nice -n 10 make build");
      assert.ok(out.includes("make build"), `got: ${JSON.stringify(out)}`);
    });

    it("expands nohup", () => {
      const out = expanded("nohup node server.js");
      assert.ok(out.includes("node server.js"), `got: ${JSON.stringify(out)}`);
    });

    it("expands strace (passthrough with -e value flag)", () => {
      const out = expanded("strace -e trace=open cmd arg1");
      assert.ok(
        out.some((s) => /^cmd arg1/.test(s)),
        `expected a 'cmd arg1' entry; got: ${JSON.stringify(out)}`,
      );
    });
  });

  describe("find -exec / fd -x", () => {
    it("extracts the -exec body from find", () => {
      const out = expanded("find . -exec rm {} \\;");
      assert.ok(
        out.some((s) => s.startsWith("rm")),
        `got: ${JSON.stringify(out)}`,
      );
    });

    it("keeps a quoted sh -c script whole inside find -exec", () => {
      const out = expanded("find . -exec sh -c 'rm -rf \"$1\"' _ {} \\;");
      assert.ok(
        out.some((s) => s.startsWith("rm -rf")),
        `got: ${JSON.stringify(out)}`,
      );
    });

    it("extracts the -ok body from find (interactive variant of -exec)", () => {
      const out = expanded("find . -ok rm {} \\;");
      assert.ok(
        out.some((s) => s.startsWith("rm")),
        `got: ${JSON.stringify(out)}`,
      );
    });

    it("extracts the -x body from fd", () => {
      const out = expanded("fd . -e ts -x rm");
      assert.ok(
        out.some((s) => s.startsWith("rm")),
        `got: ${JSON.stringify(out)}`,
      );
    });

    it("extracts the --exec body from fd (long form)", () => {
      const out = expanded("fd . --exec rm {}");
      assert.ok(
        out.some((s) => s.startsWith("rm")),
        `got: ${JSON.stringify(out)}`,
      );
    });

    it("extracts the -X body from fd (capital, batch form)", () => {
      const out = expanded("fd . -X rm {}");
      assert.ok(
        out.some((s) => s.startsWith("rm")),
        `got: ${JSON.stringify(out)}`,
      );
    });

    it("extracts the --exec-batch body from fd (long, batch form)", () => {
      const out = expanded("fd . --exec-batch rm {}");
      assert.ok(
        out.some((s) => s.startsWith("rm")),
        `got: ${JSON.stringify(out)}`,
      );
    });
  });

  describe("nested wrappers", () => {
    it("double-expands `sudo sh -c '...'` to at least reveal the inner shell + git", () => {
      const out = expanded("sudo sh -c 'git push --force'");
      // The outer sudo is kept, the inner sh -c is revealed, and the
      // double-expansion bottoms out in a `git`-named command. Note: the
      // passthrough wrapper re-joins args as a space-separated string before
      // reparsing, which loses the original `'git push --force'` quoting —
      // a known pi-guard-inherited limitation. The guardrail still sees
      // enough structure to match on `sh -c` and inner `git`.
      assert.ok(
        out.some((s) => s.startsWith("sh -c")),
        `expected an 'sh -c ...' entry; got: ${JSON.stringify(out)}`,
      );
      assert.ok(
        out.some((s) => s.startsWith("git")),
        `expected a 'git' entry; got: ${JSON.stringify(out)}`,
      );
    });
  });

  describe("timeout / gtimeout / stdbuf / command", () => {
    // The bug these pin: `timeout 60 gh pr merge 1` used to expand to nothing,
    // so a guard only ever saw a command named `timeout`. Every row therefore
    // asserts the INNER command is present, not just that no bogus name is.
    it("skips the duration positional", () => {
      const out = expanded("timeout 60 gh pr merge 1");
      assert.ok(out.includes("gh pr merge 1"), `got: ${JSON.stringify(out)}`);
    });

    it("skips -k with its separate value and the duration", () => {
      const out = expanded("timeout -k 5 10s gh pr merge 1");
      assert.ok(out.includes("gh pr merge 1"), `got: ${JSON.stringify(out)}`);
    });

    it("skips an attached short value (-sKILL)", () => {
      const out = expanded("timeout -sKILL 60 gh pr merge 1");
      assert.ok(out.includes("gh pr merge 1"), `got: ${JSON.stringify(out)}`);
    });

    it("skips a long flag with a separate value (--signal KILL)", () => {
      const out = expanded("timeout --signal KILL 60 gh pr merge 1");
      assert.ok(out.includes("gh pr merge 1"), `got: ${JSON.stringify(out)}`);
    });

    it("skips a long flag with an attached value (--signal=KILL)", () => {
      const out = expanded("timeout --signal=KILL 60 gh pr merge 1");
      assert.ok(out.includes("gh pr merge 1"), `got: ${JSON.stringify(out)}`);
    });

    it("does not let a boolean long flag eat the duration", () => {
      const out = expanded("timeout --foreground 30s git push --force");
      assert.ok(
        out.includes("git push --force"),
        `got: ${JSON.stringify(out)}`,
      );
    });

    it("still finds the sub-command when a flag follows the duration", () => {
      // Coreutils does not permute, so this shape runs nothing; tolerating it
      // shows an extra `gh` instead of hiding the real one. The in-loop scan is
      // what makes it resolve — a second pass would stop at `-s`.
      const out = expanded("timeout 60 -s KILL gh pr merge 1");
      assert.ok(out.includes("gh pr merge 1"), `got: ${JSON.stringify(out)}`);
    });

    it("works after an earlier command in the same chain", () => {
      const out = expanded("cd /tmp && timeout 1s git push --force");
      assert.ok(
        out.includes("git push --force"),
        `got: ${JSON.stringify(out)}`,
      );
    });

    it("keeps the quoting of a nested sh -c script", () => {
      const out = expanded("timeout 60 sh -c 'rm -rf /'");
      assert.ok(out.includes("rm -rf /"), `got: ${JSON.stringify(out)}`);
      assert.ok(
        !out.includes("rm"),
        `bare rm surfaced: ${JSON.stringify(out)}`,
      );
    });

    it("expands through a nested bash -c", () => {
      const out = expanded("timeout 60 bash -c 'gh pr merge 1'");
      assert.ok(out.includes("gh pr merge 1"), `got: ${JSON.stringify(out)}`);
    });

    it("stays aligned with a redirect inside the args", () => {
      const out = expanded("timeout 2>/dev/null 60 gh");
      assert.ok(out.includes("gh"), `got: ${JSON.stringify(out)}`);
    });

    it("expands through sudo to the inner timeout and its command", () => {
      const out = expanded("sudo timeout 60 rm -rf /x");
      assert.ok(
        out.includes("timeout 60 rm -rf /x"),
        `got: ${JSON.stringify(out)}`,
      );
      assert.ok(out.includes("rm -rf /x"), `got: ${JSON.stringify(out)}`);
    });

    it("resolves a path-qualified timeout", () => {
      const out = expanded("/opt/homebrew/bin/timeout 60 gh pr merge 1");
      assert.ok(out.includes("gh pr merge 1"), `got: ${JSON.stringify(out)}`);
    });

    it("resolves a path-qualified gtimeout", () => {
      const out = expanded("/opt/homebrew/bin/gtimeout 60 gh pr merge 1");
      assert.ok(out.includes("gh pr merge 1"), `got: ${JSON.stringify(out)}`);
    });

    it("skips gtimeout's own flags, not only timeout's", () => {
      const out = expanded("gtimeout -s KILL 60 gh pr merge 1");
      assert.ok(out.includes("gh pr merge 1"), `got: ${JSON.stringify(out)}`);
    });

    it("resolves a path-qualified existing wrapper (sudo)", () => {
      const out = expanded("/usr/bin/sudo gh pr merge 1");
      assert.ok(out.includes("gh pr merge 1"), `got: ${JSON.stringify(out)}`);
    });

    it("skips a long stdbuf mode with a separate value", () => {
      const out = expanded("stdbuf --output L gh pr merge 1");
      assert.ok(out.includes("gh pr merge 1"), `got: ${JSON.stringify(out)}`);
    });

    it("skips an attached stdbuf mode (-oL)", () => {
      const out = expanded("stdbuf -oL gh pr merge 1");
      assert.ok(out.includes("gh pr merge 1"), `got: ${JSON.stringify(out)}`);
    });

    it("skips an attached stdbuf mode behind a path", () => {
      const out = expanded("/usr/bin/stdbuf -oL gh pr merge 1");
      assert.ok(out.includes("gh pr merge 1"), `got: ${JSON.stringify(out)}`);
    });

    it("skips gstdbuf's long mode, not only stdbuf's", () => {
      const out = expanded("gstdbuf --output L gh pr merge 1");
      assert.ok(out.includes("gh pr merge 1"), `got: ${JSON.stringify(out)}`);
    });

    it("does not surface an inner gh for `command -v gh` (a lookup, not a run)", () => {
      const out = expanded("command -v gh");
      assert.equal(
        out.length,
        1,
        `expected one command, got: ${JSON.stringify(out)}`,
      );
      assert.ok(
        !out.some((s) => s.split(" ")[0] === "gh"),
        `gh surfaced: ${JSON.stringify(out)}`,
      );
    });

    it("does not surface an inner gh for `command -V gh` either", () => {
      const out = expanded("command -V gh");
      assert.equal(
        out.length,
        1,
        `expected one command, got: ${JSON.stringify(out)}`,
      );
      assert.ok(
        !out.some((s) => s.split(" ")[0] === "gh"),
        `gh surfaced: ${JSON.stringify(out)}`,
      );
    });

    it("expands `command gh pr merge 1` to the command it runs", () => {
      const out = expanded("command gh pr merge 1");
      assert.ok(out.includes("gh pr merge 1"), `got: ${JSON.stringify(out)}`);
    });

    it("leaves the `time` keyword alone (unbash strips it; no wrapper needed)", () => {
      const out = expanded("time gh pr merge 1");
      assert.ok(out.includes("gh pr merge 1"), `got: ${JSON.stringify(out)}`);
      assert.ok(
        !out.some((s) => s.split(" ")[0] === "time"),
        `time surfaced as a command: ${JSON.stringify(out)}`,
      );
    });

    it("treats `--` as an option terminator (deterministic, no crash)", () => {
      const raw = "timeout -- 60 gh pr merge 1";
      const out = expanded(raw);
      assert.deepEqual(expanded(raw), out);
      assert.ok(
        out[0]?.startsWith("timeout"),
        `expected the wrapper first, got: ${JSON.stringify(out)}`,
      );
      assert.ok(out.includes("gh pr merge 1"), `got: ${JSON.stringify(out)}`);
    });

    it("handles a quoted duration", () => {
      const out = expanded('timeout "60" gh pr merge 1');
      assert.ok(out.includes("gh pr merge 1"), `got: ${JSON.stringify(out)}`);
    });

    it("does not throw on a command named like an Object.prototype member", () => {
      // The registry is a plain object: `toString` must not resolve to
      // Object.prototype.toString and blow up in the spec switch.
      assert.deepEqual(expanded("toString rm -rf /x"), ["toString rm -rf /x"]);
      assert.deepEqual(expanded("/usr/bin/toString rm -rf /x"), [
        "toString rm -rf /x",
      ]);
    });
  });

  describe("edge cases", () => {
    it("leaves non-wrapper commands unchanged", () => {
      const out = expanded("git push --force");
      assert.deepEqual(out, ["git push --force"]);
    });

    it("silently ignores bare `xargs` with no sub-command", () => {
      const out = expanded("xargs");
      assert.deepEqual(out, ["xargs"]);
    });

    it("keeps the original wrapper command in the output (for rule checks)", () => {
      const out = expanded("sudo rm /tmp/x");
      assert.ok(out.includes("sudo rm /tmp/x"), `got: ${JSON.stringify(out)}`);
      assert.ok(out.includes("rm /tmp/x"), `got: ${JSON.stringify(out)}`);
    });
  });

  describe("false-positive regressions", () => {
    it("does not treat `sudo` appearing in an argument as a wrapper", () => {
      // `echo` is not a wrapper; `sudo` is just an arg here. We must not
      // recurse into "sudo rm /tmp/x" and pretend there's a real `rm`.
      const out = expanded("echo sudo rm /tmp/x");
      assert.equal(
        out.length,
        1,
        `expected one command, got: ${JSON.stringify(out)}`,
      );
      assert.ok(
        out[0]?.startsWith("echo"),
        `expected 'echo ...', got: ${JSON.stringify(out)}`,
      );
    });

    it("does not match wrapper names with prefix/suffix variants", () => {
      // `my-sudo-wrapper` contains "sudo" as a substring but is a
      // different executable. Matching must be whole-basename.
      const out = expanded("my-sudo-wrapper arg");
      assert.equal(
        out.length,
        1,
        `expected one command, got: ${JSON.stringify(out)}`,
      );
      assert.ok(
        out[0]?.startsWith("my-sudo-wrapper"),
        `expected 'my-sudo-wrapper ...', got: ${JSON.stringify(out)}`,
      );
    });

    it("does not match `findutils` or similar as `find`", () => {
      const out = expanded("findutils -exec rm {} \\;");
      // Whole-basename match: `findutils` must not trigger find's exec
      // extraction. Single entry in output.
      assert.equal(
        out.length,
        1,
        `expected one command, got: ${JSON.stringify(out)}`,
      );
    });
  });
});

describe("formatWrapperDisplay", () => {
  it("elides the sub-command of timeout after its duration", () => {
    const out = formatWrapperDisplay(firstRef("timeout 60 gh pr merge 1"));
    assert.equal(out, "timeout 60 ...");
  });

  it("keeps a path-qualified wrapper's name but still elides the sub-command", () => {
    // Before the basename lookup this fell back to formatCommand and showed
    // the whole command instead of the elision.
    const out = formatWrapperDisplay(
      firstRef("/opt/homebrew/bin/timeout 60 gh pr merge 1"),
    );
    assert.equal(out, "/opt/homebrew/bin/timeout 60 ...");
    assert.ok(!out.includes("gh"), `sub-command not elided: ${out}`);
  });

  it("resolves an existing wrapper behind a path too (sudo)", () => {
    const out = formatWrapperDisplay(firstRef("/usr/bin/sudo gh pr merge 1"));
    assert.equal(out, "/usr/bin/sudo ...");
  });

  it("shows the command itself when no sub-command was found", () => {
    // Nothing is elided because nothing was extracted: `command -v gh` only
    // looks `gh` up, so a trailing `...` would imply a ref that never exists.
    assert.equal(
      formatWrapperDisplay(firstRef("command -v gh")),
      "command -v gh",
    );
  });

  it("falls back to formatCommand for a non-wrapper", () => {
    const out = formatWrapperDisplay(firstRef("git push --force"));
    assert.equal(out, "git push --force");
  });
});
