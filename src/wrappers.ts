// SPDX-License-Identifier: MIT
// Originally authored by Jason Diamond as part of jdiamond/pi-guard.
// Extracted and repackaged by cad0p as unbash-walker, with additional
// effective-cwd walker. See README for acknowledgments.

import { parse as parseBash } from "unbash";
import type { ExtractCtx } from "./extract.ts";
import { createExtractCtx, extractAllCommandsFromAST } from "./extract.ts";
import { formatCommand } from "./format.ts";
import { getBasename, getCommandArgs, getCommandName } from "./resolve.ts";
import type { CommandRef } from "./types.ts";

/**
 * Describes how a wrapper command embeds a sub-command.
 *
 * - "passthrough": The first non-flag/non-var-assignment argument (and everything
 *   after it) is a sub-command with its own arguments. Flags that consume a value
 *   are listed in `flagArgs` so we can skip past their values.
 *   Wrappers whose own leading positional words are values (not the
 *   sub-command) declare how many in `leadingPositionals`.
 *   Examples: xargs, sudo, run0, nice, nohup, env, strace, timeout, stdbuf
 *
 * - "flag": A specific flag (e.g. `-c`) takes a string argument that is parsed
 *   as a bash script. The resulting commands are extracted and checked independently.
 *   Examples: bash -c, sh -c, zsh -c
 *
 * - "exec": The sub-command appears after one of `keywords` and runs until
 *   end-of-args (if `terminators` is null) or until a terminator token.
 *   Example: find . -exec rm {} \;  (keywords: ["-exec", "-ok"], terminators: [";", "\;", "+"])
 *   Example: fd . -e ts -x rm {}    (keywords: ["-x", "--exec", "-X", "--exec-batch"], terminators: null)
 */
export type WrapperSpec =
  | {
      type: "passthrough";
      flagArgs?: string[];
      skipVarAssignments?: boolean;
      /** Leading positional words that are the wrapper's own values, not the
       * sub-command: `timeout 60 git push` has one (the duration). They are
       * only spent on words that do not start with `-`.
       * Default: 0. */
      leadingPositionals?: number;
    }
  | { type: "flag"; flag: string; flagArgs?: string[] }
  | { type: "exec"; keywords: string[]; terminators: string[] | null };

/** Value-consuming flags of GNU `timeout` and its mac twin `gtimeout`. */
const TIMEOUT_FLAG_ARGS = ["-s", "--signal", "-k", "--kill-after"];
/** Value-consuming flags of GNU `stdbuf` and its mac twin `gstdbuf`. */
const STDBUF_FLAG_ARGS = ["-i", "--input", "-o", "--output", "-e", "--error"];

/**
 * Registry of wrapper commands and how to extract sub-commands from them.
 * Key is the command's BASENAME: lookups fall back to `getBasename`, so
 * `/opt/homebrew/bin/timeout` finds `timeout`. A caller who extends this
 * exported record at runtime keeps working — an exact key wins and the
 * basename is only the fallback.
 */
export const WRAPPER_COMMANDS: Record<string, WrapperSpec> = {
  xargs: {
    type: "passthrough",
    // Only flags that consume a separate value argument.
    // Boolean flags (-o, -p, -r, -t, -x) are intentionally omitted.
    flagArgs: [
      "-a",
      "-d",
      "-E",
      "-e",
      "-I",
      "-i",
      "-L",
      "-l",
      "-n",
      "-P",
      "-s",
    ],
  },
  sudo: {
    type: "passthrough",
    // Only flags that consume a separate value argument.
    // Boolean flags (-A, -h, -K, -k, -n, -S, -V, -v) are intentionally omitted.
    flagArgs: ["-C", "-D", "-g", "-l", "-p", "-r", "-U", "-u"],
  },
  run0: {
    type: "passthrough",
    // systemd's sudo replacement. Only options that consume a value are
    // listed (from `run0 --help`, systemd 262); `--opt=value` needs no entry.
    // Boolean options (-h, -V, -n, -k, -K, -v, -i, --no-ask-password,
    // --no-pager, --slice-inherit, --via-shell, --pty, --pty-late, --pipe,
    // --empower) are intentionally omitted.
    flagArgs: [
      "-u",
      "--user",
      "-g",
      "--group",
      "-D",
      "--chdir",
      "--nice",
      "--machine",
      "--unit",
      "--property",
      "--description",
      "--slice",
      "--setenv",
      "--background",
      "--shell-prompt-prefix",
      "--lightweight",
      "--area",
    ],
  },
  nice: { type: "passthrough", flagArgs: ["-n"] },
  nohup: { type: "passthrough" },
  env: {
    type: "passthrough",
    // -v is --debug (boolean); only flags that consume a value are listed.
    // Note: `-C DIR` is also modelled by cwdTracker's env modifier (in
    // trackers/cwd.ts) so the outer `env` ref's recorded cwd reflects the
    // -C target. Inner ref surfaced here still inherits sessionCwd today —
    // see the wrapper-interaction follow-up note in trackers/cwd.ts.
    flagArgs: ["-C", "-S", "-u"],
    skipVarAssignments: true,
  },
  strace: {
    type: "passthrough",
    flagArgs: ["-o", "-O", "-p", "-S", "-e", "-E"],
  },
  // GNU coreutils `timeout DURATION COMMAND [ARG]...`: the duration is the
  // wrapper's own first positional. -s/--signal and -k/--kill-after consume a
  // value; short AND long spellings are listed because takesValue compares
  // with the dashes stripped. Boolean flags (--foreground, --preserve-status,
  // -v/--verbose) are intentionally omitted.
  timeout: {
    type: "passthrough",
    leadingPositionals: 1,
    flagArgs: TIMEOUT_FLAG_ARGS,
  },
  // coreutils-on-mac name for `timeout` — same argument shape.
  gtimeout: {
    type: "passthrough",
    leadingPositionals: 1,
    flagArgs: TIMEOUT_FLAG_ARGS,
  },
  // coreutils `stdbuf [OPTION]... COMMAND`: -i/--input, -o/--output and
  // -e/--error each consume a buffering mode (`-oL`, `-o L`, `--output=L`
  // all mean the same). Boolean flags (--help, --version) omitted.
  stdbuf: {
    type: "passthrough",
    flagArgs: STDBUF_FLAG_ARGS,
  },
  // coreutils-on-mac name for `stdbuf` — same argument shape.
  gstdbuf: {
    type: "passthrough",
    flagArgs: STDBUF_FLAG_ARGS,
  },
  // POSIX `command`: -v/-V take the name to LOOK UP and never run it, so
  // `command -v gh` must not surface an inner `gh`. -p is boolean.
  command: { type: "passthrough", flagArgs: ["-v", "-V"] },
  bash: {
    type: "flag",
    flag: "-c",
    flagArgs: ["--init-file", "--rcfile", "-D"],
  },
  sh: { type: "flag", flag: "-c" },
  zsh: { type: "flag", flag: "-c" },
  find: {
    type: "exec",
    keywords: ["-exec", "-ok"],
    terminators: [";", "\\;", "+"],
  },
  fd: {
    type: "exec",
    keywords: ["-x", "--exec", "-X", "--exec-batch"],
    terminators: null,
  },
};

/** Tracks which wrapper commands had sub-commands extracted. Used by
 * formatWrapperDisplay to replace the sub-command portion with `...`. */
export type ExpansionResult = {
  commands: CommandRef[];
  expandedWrappers: Set<CommandRef>;
};

/**
 * Given a list of CommandRefs, expand any wrapper commands by extracting
 * their sub-commands. The original wrapper command is kept — it still needs
 * its own rule check. Sub-commands are recursively expanded for nested wrappers
 * (e.g. `sudo xargs rm`).
 *
 * Degenerate cases (wrapper with no sub-command, e.g. bare `xargs`) are
 * silently ignored — the wrapper itself is still checked against rules.
 */
export function expandWrapperCommands(commands: CommandRef[]): ExpansionResult {
  const expandedWrappers = new Set<CommandRef>();
  // Start group IDs after the highest existing group
  const maxGroupId = commands.reduce(
    (max, cmd) => Math.max(max, cmd.group ?? 0),
    -1,
  );
  const ctx: ExtractCtx = { nextGroupId: maxGroupId + 1 };
  const result = doExpand(commands, expandedWrappers, ctx);
  return { commands: result, expandedWrappers };
}

function doExpand(
  commands: CommandRef[],
  expandedWrappers: Set<CommandRef>,
  ctx: ExtractCtx,
): CommandRef[] {
  const result: CommandRef[] = [...commands];

  for (const cmd of commands) {
    // Look the spec up by BASENAME (the written name is tried first, so a
    // caller's own path-shaped key still matches): an operator bounding a
    // command writes the full path (`/opt/homebrew/bin/timeout`,
    // `/usr/bin/sudo`). The trade is that a local script named `timeout`
    // unwraps as coreutils `timeout` — that shows the guard more, never less.
    const spec = getWrapperSpec(cmd);
    if (!spec) continue;

    const subCommands = extractSubCommands(cmd, spec, ctx);
    if (subCommands.length > 0) {
      expandedWrappers.add(cmd);
      result.push(...doExpand(subCommands, expandedWrappers, ctx));
    }
  }

  return result;
}

/**
 * Registry lookup that never yields an `Object.prototype` member. A command
 * named `toString` or `constructor` is a plausible filename, and the proto
 * member is truthy but has no `type`, which would throw in the switch.
 *
 * The written name is tried first and the basename second: the registry's own
 * keys are basenames, so `/opt/homebrew/bin/timeout` finds `timeout`, while a
 * caller who extended the exported record with a path-shaped key keeps it.
 */
function getWrapperSpec(cmd: CommandRef): WrapperSpec | undefined {
  const written = getCommandName(cmd);
  if (Object.hasOwn(WRAPPER_COMMANDS, written)) {
    return WRAPPER_COMMANDS[written];
  }
  const basename = getBasename(cmd);
  return Object.hasOwn(WRAPPER_COMMANDS, basename)
    ? WRAPPER_COMMANDS[basename]
    : undefined;
}

/**
 * Extract sub-commands from a wrapper command based on its spec.
 */
function extractSubCommands(
  cmd: CommandRef,
  spec: WrapperSpec,
  ctx: ExtractCtx,
): CommandRef[] {
  switch (spec.type) {
    case "passthrough":
      return extractPassthrough(cmd, spec, ctx);
    case "flag":
      return extractFlag(cmd, spec.flag, spec.flagArgs, ctx);
    case "exec":
      return extractExec(cmd, spec.keywords, spec.terminators, ctx);
  }
}

/**
 * Scan past a passthrough wrapper's own flags to find where the sub-command starts.
 * Returns the index of the first sub-command argument, or args.length if none found.
 *
 * Handles:
 * 1. Combined short flags with value: -n1 (xargs style)
 * 2. Flags with separate values: -n 1, -u root
 * 3. Long flags with values: --rcfile=file, --rcfile file
 * 4. NAME=VALUE var assignments (for env and similar)
 * 5. The wrapper's own leading positionals: timeout's duration
 */
function scanPassthroughBoundary(
  args: string[],
  flagArgs?: string[],
  skipVarAssignments = false,
  leadingPositionals = 0,
): number {
  let i = 0;
  let positionalsLeft = leadingPositionals;
  while (i < args.length) {
    const arg = args[i];
    if (arg === undefined) break;

    if (skipVarAssignments && isVarAssignment(arg)) {
      i++;
      continue;
    }

    if (!arg.startsWith("-")) {
      if (positionalsLeft > 0) {
        // Spend the budget inside the scan, not in a second pass, so a flag
        // placed AFTER the wrapper's own positional cannot turn that value
        // into the command: `timeout 60 -s KILL gh pr merge 1` still resolves
        // `gh`. Coreutils itself does not permute, so that shape runs nothing
        // — the tolerance costs an extra ref, which is the safe direction.
        positionalsLeft--;
        i++;
        continue;
      }
      break;
    }

    const span = flagSpan(arg, i, args, flagArgs);
    if (
      span === 2 &&
      skipVarAssignments &&
      isVarAssignment(args[i + 1] ?? "")
    ) {
      i++;
    } else {
      i += span;
    }
  }
  return i;
}

/**
 * The wrapper's arguments as they appear in the source, quotes and escapes
 * kept. Re-parsing a sub-command must start from this text: joining the
 * decoded values would split a quoted argument into several words, so
 * `sudo sh -c 'rm -rf /'` would surface as `sh -c rm -rf /` and the inner
 * `sh -c` would expose a bare `rm`.
 */
function getRawArgs(cmd: CommandRef): string[] {
  return cmd.node.suffix.map((word) => word.text);
}

/**
 * For passthrough wrappers: skip the wrapper's own flags (and optionally
 * NAME=VALUE var assignments), then parse the remaining arguments as a
 * command string.
 *
 * Example: `xargs -0 rm -rf /some/dir` → parse `rm -rf /some/dir`
 */
function extractPassthrough(
  cmd: CommandRef,
  spec: {
    flagArgs?: string[];
    skipVarAssignments?: boolean;
    leadingPositionals?: number;
  },
  ctx?: ExtractCtx,
): CommandRef[] {
  const args = getCommandArgs(cmd);
  const i = scanPassthroughBoundary(
    args,
    spec.flagArgs,
    spec.skipVarAssignments ?? false,
    spec.leadingPositionals ?? 0,
  );
  if (i >= args.length) return [];
  return parseSubCommandString(getRawArgs(cmd).slice(i).join(" "), ctx);
}

/**
 * For flag-based wrappers: find the target flag and parse its string
 * argument as a bash script.
 *
 * Example: `bash -c 'rm -rf /'` → parse `rm -rf /`
 */
function extractFlag(
  cmd: CommandRef,
  targetFlag: string,
  flagArgs?: string[],
  ctx?: ExtractCtx,
): CommandRef[] {
  const args = getCommandArgs(cmd);

  let i = 0;
  while (i < args.length) {
    const arg = args[i];

    if (arg === targetFlag) {
      const scriptArg = args[i + 1];
      return scriptArg ? parseSubCommandString(scriptArg, ctx) : [];
    }

    if (arg?.startsWith("-")) {
      i += flagSpan(arg, i, args, flagArgs);
      continue;
    }

    // Non-flag arg before our target flag — positional argument.
    // For bash, `bash script.sh` is non-wrapped usage; stop looking.
    i++;
  }

  return [];
}

/**
 * For exec-style wrappers (find): extract command(s) between -exec/-ok
 * and their terminators (`;`, `\;`, or `+`).
 *
 * Example: `find . -name '*.ts' -exec rm {} \;` → parse `rm {}`
 */
/** Collect arguments between an exec keyword and its terminator. Terminators
 * are matched on the decoded `args`; the collected parts are the source
 * text from `rawArgs` (see getRawArgs). */
function collectExecCommand(
  args: string[],
  rawArgs: string[],
  startIdx: number,
  terminators: string[] | null,
): { parts: string[]; nextIdx: number } {
  const parts: string[] = [];
  let i = startIdx;
  while (i < args.length) {
    const part = args[i];
    if (part === undefined) break;
    if (terminators?.includes(part)) return { parts, nextIdx: i + 1 };
    parts.push(rawArgs[i] ?? part);
    i++;
  }
  return { parts, nextIdx: i };
}

function extractExec(
  cmd: CommandRef,
  keywords: string[],
  terminators: string[] | null,
  ctx?: ExtractCtx,
): CommandRef[] {
  const args = getCommandArgs(cmd);
  const rawArgs = getRawArgs(cmd);
  const results: CommandRef[] = [];

  let i = 0;
  while (i < args.length) {
    const arg = args[i];
    if (arg === undefined) break;
    if (keywords.includes(arg)) {
      const { parts, nextIdx } = collectExecCommand(
        args,
        rawArgs,
        i + 1,
        terminators,
      );
      i = nextIdx;
      if (parts.length > 0) {
        results.push(...parseSubCommandString(parts.join(" "), ctx));
      }
      continue;
    }
    i++;
  }

  return results;
}

/**
 * Parse a command string and extract all top-level commands from it.
 * Uses the provided context for group ID allocation, or creates a fresh one.
 */
function parseSubCommandString(str: string, ctx?: ExtractCtx): CommandRef[] {
  try {
    const ast = parseBash(str);
    return extractAllCommandsFromAST(ast, str, ctx ?? createExtractCtx());
  } catch {
    // If we can't parse the sub-command string, we can't check it.
    // Return empty — the caller will still check the wrapper command
    // itself against rules.
    return [];
  }
}

/**
 * Check whether a flag consumes a value argument.
 *
 * Handles both long and short forms:
 * - `-n` matches flagArgs entry `-n` or `n`
 * - `--rcfile` matches flagArgs entry `--rcfile` or `rcfile`
 */
function takesValue(flag: string, flagArgs?: string[]): boolean {
  if (!flagArgs) return false;

  const stripped = flag.replace(/^-+/, "");
  return flagArgs.some((fa) => fa.replace(/^-+/, "") === stripped);
}

/** Check whether an argument is a NAME=VALUE variable assignment. */
function isVarAssignment(arg: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(arg);
}

/**
 * Returns how many argument positions the flag at args[i] consumes.
 * Returns 2 when the flag takes a separate value argument and the
 * next arg does not itself look like a flag.
 */
function flagSpan(
  arg: string,
  i: number,
  args: string[],
  flagArgs?: string[],
): number {
  if (arg.includes("=")) return 1;
  // Combined short flag with value: -n1
  if (
    arg.length > 2 &&
    !arg.startsWith("--") &&
    takesValue(arg.slice(0, 2), flagArgs)
  )
    return 1;
  if (takesValue(arg, flagArgs) && i + 1 < args.length) {
    const next = args[i + 1];
    if (next && !next.startsWith("-")) return 2;
  }
  return 1;
}

/**
 * Format a wrapper command for display, replacing the sub-command portion
 * with `...` to avoid duplicating the same command name in the prompt.
 *
 * Example: `xargs -0 rm -rf /dir` → `xargs -0 ...`
 * Example: `bash -c 'rm -rf /'` → `bash -c ...`
 * Example: `find . -exec rm {} \;` → `find . -exec ...`
 */
export function formatWrapperDisplay(cmd: CommandRef): string {
  // The WRITTEN name keeps the display faithful (`/opt/homebrew/bin/timeout`);
  // the spec is looked up exactly like the expansion does, basename included.
  const name = getCommandName(cmd);
  const args = getCommandArgs(cmd);
  const spec = getWrapperSpec(cmd);
  if (!spec) return formatCommand(cmd);

  switch (spec.type) {
    case "passthrough": {
      // No sub-command found: render the command itself (redirects included)
      // rather than an elision that implies something was extracted.
      return formatPassthroughDisplay(name, args, spec) ?? formatCommand(cmd);
    }
    case "flag":
      return formatFlagDisplay(name, args, spec);
    case "exec":
      return formatExecDisplay(name, args, spec.keywords);
  }
}

function formatPassthroughDisplay(
  name: string,
  args: string[],
  spec: {
    flagArgs?: string[];
    skipVarAssignments?: boolean;
    leadingPositionals?: number;
  },
): string | null {
  const i = scanPassthroughBoundary(
    args,
    spec.flagArgs,
    spec.skipVarAssignments ?? false,
    spec.leadingPositionals ?? 0,
  );
  if (i >= args.length) return null;
  return [name, ...args.slice(0, i), "..."].join(" ");
}

function formatFlagDisplay(
  name: string,
  args: string[],
  spec: { flag: string; flagArgs?: string[] },
): string {
  const parts: string[] = [name];

  let i = 0;
  while (i < args.length) {
    const arg = args[i];

    if (arg === spec.flag) {
      parts.push(arg, "...");
      return parts.join(" ");
    }

    if (arg?.startsWith("-")) {
      const span = flagSpan(arg, i, args, spec.flagArgs);
      for (let j = 0; j < span; j++) parts.push(args[i + j] ?? "");
      i += span;
      continue;
    }

    // Non-flag arg before target flag — positional arg
    parts.push(arg ?? "");
    i++;
  }

  // Never found the target flag — no sub-command to elide
  return parts.join(" ");
}

function formatExecDisplay(
  name: string,
  args: string[],
  keywords: string[],
): string {
  const displayParts: string[] = [name];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) break;
    if (keywords.includes(arg)) {
      displayParts.push(arg);
      displayParts.push("...");
      return displayParts.join(" ");
    }
    displayParts.push(arg);
  }

  // No keyword found — just return as-is
  return displayParts.join(" ");
}
