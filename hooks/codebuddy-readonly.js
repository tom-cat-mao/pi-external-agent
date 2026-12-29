#!/usr/bin/env node
// CodeBuddy PreToolUse read-only hook: allowlisted read tools and heuristic read-only Bash commands.
const SAFE_CMDS = new Set([
  "ls", "cat", "head", "tail", "grep", "rg", "egrep", "fgrep", "find", "pwd", "echo", "printf",
  "wc", "file", "stat", "tree", "jq", "which", "whereis", "printenv", "date", "uname",
  "basename", "dirname", "realpath", "readlink", "sort", "uniq", "diff", "comm", "tr", "cut",
  "column", "du", "df", "ps", "whoami", "id",
]);
const GIT_READ_SUBCMDS = new Set([
  "status", "diff", "log", "show", "rev-parse", "ls-files", "ls-tree", "cat-file",
  "grep", "rev-list", "describe", "name-rev", "for-each-ref",
]);
const FIND_WRITE_FLAGS = /^(-delete|-exec|-execdir|-ok|-okdir|-fls|-fprint|-fprint0|-fprintf)$/;
const FORBIDDEN_TOKENS = /(?:^|\s)(--output(?:=|\s|$)|--exec(?:=|\s|$))/;

function allowedGit(subTokens) {
  // tokens[0] === "git"; reject config/exec overrides, only skip -C <dir> and read-only globals
  let i = 1;
  while (i < subTokens.length) {
    const t = subTokens[i];
    if (t === "-C") {
      if (!subTokens[i + 1] || subTokens[i + 1].startsWith("-")) return false;
      i += 2;
      continue;
    }
    if (t === "--no-pager" || t === "--no-color" || t === "--literal-pathspecs") { i += 1; continue; }
    break;
  }
  const sub = subTokens[i];
  if (!sub || !GIT_READ_SUBCMDS.has(sub)) {
    if (sub === "branch") {
      const rest = subTokens.slice(i + 1);
      const okFlags = new Set(["-a", "-r", "-l", "--all", "--remotes", "--list", "--show-current", "-v", "-vv", "--verbose", "--no-color"]);
      return rest.every((t) => okFlags.has(t));
    }
    if (sub === "tag") {
      const rest = subTokens.slice(i + 1);
      if (!rest.some((t) => t === "-l" || t === "--list")) return false;
      return rest.every((t, idx) => t === "-l" || t === "--list" || (idx === 1 && rest[0] !== "-l" ? false : !t.startsWith("-")));
    }
    if (sub === "remote") {
      const rest = subTokens.slice(i + 1);
      return rest.length === 1 && rest[0] === "-v" || (rest.length === 2 && rest[0] === "get-url" && !rest[1].startsWith("-"));
    }
    return false;
  }
  return true;
}

function allowedSimple(cmdName, subTokens) {
  const rest = subTokens.slice(1);
  if (cmdName === "find" && rest.some((t) => FIND_WRITE_FLAGS.test(t))) return false;
  if (cmdName === "sort" && rest.some((t) => t === "-o" || t.startsWith("--output") || /^-[a-zA-Z]*o/.test(t))) return false;
  if (cmdName === "uniq") {
    const nonFlags = rest.filter((t) => !t.startsWith("-"));
    if (nonFlags.length > 1) return false;
  }
  if (cmdName === "date" && rest.some((t) => t === "-s" || t.startsWith("--set"))) return false;
  return true;
}

function hasDangerousFlag(tokens) {
  for (const raw of tokens) {
    const t = raw.replace(/^['"]|['"]$/g, "");
    if (t === "--pre" || t.startsWith("--pre=")) return true;
    if (t === "-exec" || t === "-execdir" || t === "--exec" || t.startsWith("--exec=")) return true;
    if (t === "--settings" || t.startsWith("--settings=") || t === "--permission-mode" || t.startsWith("--permission-mode=")) return true;
    if (t.includes(".codebuddy/settings")) return true;
  }
  return false;
}

function decideBash(cmd) {
  if (typeof cmd !== "string" || !cmd.trim()) return "deny";
  if (cmd.includes("\0")) return "deny";
  if (/>>?|<<<?|<\(|&>/.test(cmd)) return "deny";
  if (/\$\(|`/.test(cmd)) return "deny";
  if (FORBIDDEN_TOKENS.test(cmd)) return "deny";
  // Reject background '&' as well as chain/pipe operators; reject empty segments (e.g. trailing '&&').
  const rawParts = cmd.split(/&&|\|\||[;|&\n]/);
  const subs = rawParts.map((s) => s.trim());
  if (subs.length === 0 || subs.some((s) => !s)) return "deny";
  for (const sub of subs) {
    const tokens = sub.split(/\s+/);
    const firstToken = tokens[0] || "";
    const first = firstToken.replace(/^.*\//, "");
    if (!first) return "deny";
    if (hasDangerousFlag(tokens)) return "deny";
    if (first === "git") {
      if (!allowedGit(tokens)) return "deny";
    } else {
      if (!SAFE_CMDS.has(first)) return "deny";
      if (!allowedSimple(first, tokens)) return "deny";
    }
  }
  return "allow";
}

function reply(permissionDecision, reason) {
  const out = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision } };
  if (reason) out.hookSpecificOutput.permissionDecisionReason = reason;
  return out;
}

let input = "";
process.stdin.on("data", (d) => (input += d));
process.stdin.on("end", () => {
  try {
    const p = JSON.parse(input);
    const tool = p.tool_name ?? p.toolName ?? "";
    const ti = p.tool_input ?? p.toolInput ?? {};
    const READ_TOOLS = new Set(["Read", "Grep", "Glob", "LS", "NotebookRead", "WebSearch", "WebFetch"]);
    const WRITE_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit", "NotebookWrite"]);
    if (READ_TOOLS.has(tool)) { process.stdout.write(JSON.stringify(reply("allow"))); return; }
    if (WRITE_TOOLS.has(tool)) { process.stdout.write(JSON.stringify(reply("deny", "Write tool blocked by read-only policy"))); return; }
    if (tool === "Bash") {
      const d = decideBash(ti.command);
      process.stdout.write(JSON.stringify(reply(d, d === "allow" ? undefined : "Blocked by read-only Bash policy")));
      return;
    }
    process.stdout.write(JSON.stringify(reply("deny", "Tool not in read-only policy")));
  } catch {
    process.stdout.write(JSON.stringify(reply("deny", "Invalid hook input")));
  }
});
