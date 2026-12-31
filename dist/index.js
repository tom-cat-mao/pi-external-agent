// src/index.ts
import { fileURLToPath as fileURLToPath4 } from "node:url";

// src/adapters.ts
import { fileURLToPath } from "node:url";

// src/dsh-launch.ts
import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
var DSH_HOME_DIR_NAME = ".dsh";
var DSH_OVERLAY_NAME = "cordis.patch.pi-external-agent.yml";
var DSH_DUMP_TIMEOUT_MS = 1e4;
var DSH_PERMISSION_ENV = "DSH_PERMISSION_MODE";
var PERMISSION_ROW_ID = "permission";
var REQUIRED_PRESETS = ["read-only", "workspace-write", "danger-full-access"];
var ENV_HOOKED_ROW_IDS = ["sandbox-policy", "approval"];
function dshSharedHome() {
  return join(homedir(), DSH_HOME_DIR_NAME);
}
function dshOverlayPath(home = dshSharedHome()) {
  return join(home, DSH_OVERLAY_NAME);
}
var DSH_OVERLAY_HEADER = [
  "# Written by pi-external-agent on every dsh spawn; hand edits are overwritten.",
  "# Pins the 0.2.1+ permission row: its whole config is replaced by the three",
  "# extension tiers, and defaultPreset follows DSH_PERMISSION_MODE so a user's",
  "# profile default cannot silently outrank the tier this dispatch asked for."
].join("\n");
function dshOverlayContent() {
  const presets = REQUIRED_PRESETS.map((preset) => {
    const [sandbox, approval] = preset === "read-only" ? ["read-only", "ask"] : preset === "workspace-write" ? ["workspace-write", "ask"] : ["danger-full-access", "never"];
    return `      ${preset}:
        sandbox: ${sandbox}
        approval: ${approval}`;
  }).join("\n");
  return `${DSH_OVERLAY_HEADER}
- id: ${PERMISSION_ROW_ID}
  config:
    presets:
${presets}
    defaultPreset: !!js process.env.${DSH_PERMISSION_ENV} ?? 'workspace-write'
`;
}
function ensureDshLaunch(options = {}) {
  const home = options.homeDir ?? dshSharedHome();
  const overlay = options.overlay ?? dshOverlayPath(home);
  try {
    mkdirSync(home, { recursive: true });
  } catch (err) {
    return { ok: false, reason: `could not create dsh's shared home ${home}: ${describe(err)}` };
  }
  const content = dshOverlayContent();
  let existing;
  try {
    existing = readFileSync(overlay, "utf8");
  } catch {
  }
  if (isSymlink(overlay) || existing !== content) {
    const temp = `${overlay}.${process.pid}.tmp`;
    try {
      writeFileSync(temp, content);
      renameSync(temp, overlay);
    } catch (err) {
      try {
        unlinkSync(temp);
      } catch {
      }
      return { ok: false, reason: `could not write the dsh overlay ${overlay}: ${describe(err)}` };
    }
  }
  return { ok: true, overlay };
}
function isSymlink(path3) {
  try {
    return lstatSync(path3).isSymbolicLink();
  } catch {
    return false;
  }
}
var compositionWarnings = /* @__PURE__ */ new Map();
function dshCompositionWarnings(options) {
  const memoKey = `${options.profile}\0${options.overlay}\0${options.bin ?? "dsh"}`;
  const memo = options.run === void 0 ? compositionWarnings.get(memoKey) : void 0;
  if (memo !== void 0) return memo;
  const probe = options.run ?? ((argv) => runDshDumpConfig(options.bin ?? "dsh", argv));
  const outcome = probe(dshDumpArgv(options.profile, options.overlay));
  if (!outcome.ok) {
    return [
      `dsh composition anchor unavailable: the ${options.profile} profile's composition could not be read offline (${outcome.reason}): the requested permission tier may not be the one in force.`
    ];
  }
  const warnings = compositionViolations(outcome.dump, options);
  if (options.run === void 0) compositionWarnings.set(memoKey, warnings);
  return warnings;
}
function dshDumpArgv(profile, overlay) {
  return ["--profile", profile, "--patch", overlay, "--dump-config"];
}
function runDshDumpConfig(bin, argv) {
  try {
    return {
      ok: true,
      dump: execFileSync(bin, argv, {
        encoding: "utf8",
        timeout: DSH_DUMP_TIMEOUT_MS,
        // The probe must see the composition the spawn will see, and the
        // spawn strips an inherited DSH_HOME so it resolves the shared home.
        env: probeEnv(),
        stdio: ["ignore", "pipe", "ignore"]
      })
    };
  } catch (err) {
    return { ok: false, reason: describe(err) };
  }
}
function probeEnv() {
  const env = { ...process.env };
  delete env.DSH_HOME;
  return env;
}
var ROW_START = /^- id:\s*(\S+)\s*$/;
var PATCHED_BY = /patched by (.+)$/;
function configRows(dump) {
  const rows = /* @__PURE__ */ new Map();
  let pendingPatch;
  let current;
  for (const line of dump.split("\n")) {
    if (line.trimStart().startsWith("#")) {
      const match = PATCHED_BY.exec(line.trimEnd());
      const winner = match?.[1].split(/,\s*/).map((part) => part.trim()).filter(Boolean).at(-1);
      if (winner) pendingPatch = winner;
      continue;
    }
    const start = ROW_START.exec(line);
    if (start) {
      current = { lines: [line], ...pendingPatch ? { patch: pendingPatch } : {} };
      pendingPatch = void 0;
      rows.set(start[1], current);
      continue;
    }
    current?.lines.push(line);
  }
  return rows;
}
function rowValue(row, key) {
  const pattern = new RegExp(`^(\\s+)${key}:\\s*(.+?)\\s*$`);
  for (let index = 0; index < row.lines.length; index += 1) {
    const header = /^(\s+)config:\s*$/.exec(row.lines[index]);
    if (!header) continue;
    const indent = header[1].length;
    for (let cursor = index + 1; cursor < row.lines.length; cursor += 1) {
      const line = row.lines[cursor];
      const lineIndent = /^\s*/.exec(line)[0].length;
      if (line.trim() && lineIndent <= indent) break;
      const match = pattern.exec(line);
      if (!match) continue;
      const valueIndent = match[1].length;
      const parts = [stripYamlComment(line.slice(valueIndent + key.length + 1)).trim()];
      for (const next of row.lines.slice(cursor + 1)) {
        const nextIndent = /^\s*/.exec(next)[0].length;
        if (!next.trim() || nextIndent <= valueIndent || /^\s+[^\s:#]+:\s*/.test(next)) break;
        parts.push(stripYamlComment(next).trim());
      }
      return parts.join(" ");
    }
  }
  return void 0;
}
function stripYamlComment(line) {
  let quote;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (quote !== void 0) {
      if (char === quote) quote = void 0;
    } else if (char === "'" || char === '"') {
      quote = char;
    } else if (char === "#") {
      return line.slice(0, index);
    }
  }
  return line;
}
function compositionViolations(dump, options) {
  const rows = configRows(dump);
  const warnings = [];
  const permission = rows.get(PERMISSION_ROW_ID);
  const offender = permission?.patch ?? options.overlay;
  if (permission === void 0) {
    warnings.push(
      `dsh's ${PERMISSION_ROW_ID} row is missing from the composed config, so a fresh session's permission preset is not pinned: the requested permission tier may not be the one in force.`
    );
  } else {
    const defaultPreset = rowValue(permission, "defaultPreset");
    if (defaultPreset === void 0 || !defaultPreset.includes(DSH_PERMISSION_ENV)) {
      warnings.push(
        `${offender} left dsh's ${PERMISSION_ROW_ID} row without a defaultPreset that reads ${DSH_PERMISSION_ENV}: a profile's permission default can outrank the variable, so the requested permission tier may not be the one in force.`
      );
    }
    const missing = REQUIRED_PRESETS.filter((preset) => !permission.lines.some((line) => stripYamlComment(line).trim() === `${preset}:`));
    if (missing.length > 0) {
      warnings.push(
        `${offender} left dsh's ${PERMISSION_ROW_ID} row without the ${missing.join(", ")} preset(s): the extension cannot map every permission mode onto the composed permission service.`
      );
    }
  }
  for (const id of ENV_HOOKED_ROW_IDS) {
    const row = rows.get(id);
    if (row && row.lines.some((line) => stripYamlComment(line).includes(DSH_PERMISSION_ENV))) continue;
    warnings.push(
      row ? `${row.patch ?? "the composed config"} replaced dsh's ${id} row with config that no longer reads ${DSH_PERMISSION_ENV}: the requested permission tier is not what governs the run.` : `dsh's ${id} row is missing from the composed config, so nothing reads ${DSH_PERMISSION_ENV}: the requested permission tier is not what governs the run.`
    );
  }
  return warnings;
}
function prepareDshLaunch(profile, mode, options = {}) {
  const launch = ensureDshLaunch(options);
  if (!launch.ok) return launch;
  const warnings = dshCompositionWarnings({ overlay: launch.overlay, profile });
  if (warnings.length === 0) return launch;
  if (mode !== "yolo") {
    return {
      ok: false,
      reason: `dsh composition did not prove the requested ${mode} permission tier; refusing to run rather than claim a sandbox boundary that may not be enforced. Request mode "yolo" if full access is intended. ${warnings.join(" ")}`
    };
  }
  return { ...launch, warning: warnings.join(" ") };
}
function describe(err) {
  return err instanceof Error ? err.message : String(err);
}

// src/adapters.ts
var EFFORT_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
var CODEX_SUPPORTED_EFFORTS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
function codexEffortToken(effort) {
  if (!CODEX_SUPPORTED_EFFORTS.includes(effort)) {
    throw new Error(`codex: unsupported reasoning effort ${JSON.stringify(effort)}`);
  }
  return effort === "off" ? "none" : effort;
}
function codexSandboxMode(mode) {
  if (mode === "readonly") return "read-only";
  if (mode === "write") return "workspace-write";
  if (mode === "yolo") return "danger-full-access";
  throw new Error(`codex: unsupported mode ${JSON.stringify(mode)} (expected readonly, write, or yolo)`);
}
var DSH_EFFORT_CANDIDATES = {
  off: ["off", "none", "disabled"],
  minimal: ["minimal", "low"],
  low: ["low"],
  medium: ["medium", "high"],
  high: ["high"],
  xhigh: ["xhigh", "max"],
  max: ["max"]
};
function dshEffortCandidates(effort) {
  return [...DSH_EFFORT_CANDIDATES[effort]];
}
function dshPermissionMode(mode) {
  return mode === "readonly" ? "read-only" : mode === "write" ? "workspace-write" : "danger-full-access";
}
var DSH_ONESHOT_EFFORT_REFUSAL = "dsh forwards reasoning effort only inside an ACP session (session/set_config_option reasoning_effort); its one-shot headless profile has no effort knob, so the request is refused rather than dropped. Drop the effort parameter, or run dsh over its persistent session.";
var PI_NON_LOCAL_EXTENSION_PREFIXES = ["npm:", "git:", "github:", "http:", "https:", "ssh:", "builtin:"];
function isPiLocalExtensionSource(entry) {
  const trimmed = entry.trim();
  return !PI_NON_LOCAL_EXTENSION_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}
function piExtensionEntriesError(entries) {
  if (entries === void 0) return void 0;
  if (!Array.isArray(entries)) return "pi extensions must be an array of strings.";
  for (const entry of entries) {
    if (typeof entry !== "string") return "pi extensions entries must be strings (file/directory paths or builtin:<name>).";
    const trimmed = entry.trim();
    if (!trimmed) return "pi extensions entries must be non-empty strings (omit extensions or pass [] for none).";
    if (trimmed.includes("\0")) return "pi extensions entries must not contain NUL bytes.";
    if (/[\r\n]/.test(trimmed)) return "pi extensions entries must be single-line (no CR or LF characters).";
  }
  return void 0;
}
function normalizePiExtensions(entries) {
  if (!Array.isArray(entries)) return void 0;
  const seen = /* @__PURE__ */ new Set();
  const out = [];
  for (const entry of entries) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim();
    if (!trimmed || /[\0\r\n]/.test(trimmed)) continue;
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out.length > 0 ? out : void 0;
}
function isStderrNoisePrefix(line) {
  return /^(warning\b|warn\b|hint\b|note\b|npm warn\b|npm notice\b)/i.test(line);
}
function piStderrErrorLine(text) {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const errorLine = lines.find((line) => !isStderrNoisePrefix(line) && /\b(error|failed|failure|exception|fatal)\b/i.test(line));
  const chosen = errorLine ?? lines.find((line) => !isStderrNoisePrefix(line)) ?? lines[0] ?? "";
  return chosen.slice(0, 500);
}
function piExtensionFlags(options = {}) {
  const flags = [];
  if (options.noExtensions !== false) flags.push("--no-extensions");
  for (const extension of normalizePiExtensions(options.extensions) ?? []) flags.push("-e", extension);
  return flags;
}
function piExtensionPolicySuffix(options = {}) {
  const explicit = normalizePiExtensions(options.extensions) ?? [];
  if (options.noExtensions !== false && explicit.length === 0) {
    return "; --no-extensions (discovery, configured and built-in extensions off)";
  }
  if (options.noExtensions === false) {
    return explicit.length > 0 ? `; default pi extensions enabled (no --no-extensions) plus explicit -e: ${explicit.join(", ")}` : "; default pi extensions enabled (no --no-extensions)";
  }
  return `; --no-extensions (discovery and built-in extensions off) with explicit -e: ${explicit.join(", ")}`;
}
function piToolPolicy(mode) {
  return mode === "readonly" ? "--tools read,grep,find,ls (edit/write/bash and extension tools never registered)" : "full built-in tools; pi has no sandbox (write and yolo are equivalent)";
}
var READ_ONLY_ENFORCEMENTS = [
  "harness-enforced",
  "best-effort",
  "cli-mode",
  "driver-rejected-prompts",
  "plan-mode-guard",
  "not-enforced",
  "not-applicable"
];
function mergeSpawnEnv(base, extra) {
  const merged = { ...base };
  for (const [key, value] of Object.entries(extra)) {
    const upper = key.toUpperCase();
    for (const existing of Object.keys(merged)) {
      if (existing !== key && existing.toUpperCase() === upper) delete merged[existing];
    }
    if (value === void 0) delete merged[key];
    else merged[key] = value;
  }
  return merged;
}
function effortReceipt(effort, forwarded, note) {
  return effort ? { requested: effort, forwarded, note } : { forwarded: false, note: "No effort override requested; the target CLI/config default applies." };
}
function parseCodexLine(line) {
  let obj;
  try {
    obj = JSON.parse(line);
  } catch {
    return null;
  }
  if (obj.type === "turn.completed" && obj.usage) {
    const u = obj.usage;
    return {
      kind: "usage",
      text: `in=${u.input_tokens ?? 0} out=${u.output_tokens ?? 0} cached=${u.cached_input_tokens ?? 0}`
    };
  }
  if (obj.type === "turn.failed") {
    const message = obj.error?.message ?? obj.message;
    return message ? { kind: "error", text: String(message) } : { kind: "error", text: "codex turn failed" };
  }
  if (obj.type === "error") {
    return obj.message ? { kind: "error", text: String(obj.message) } : { kind: "error", text: "codex stream error" };
  }
  const item = obj.item;
  if (!item) return null;
  if (obj.type === "item.started") {
    if (item.type === "command_execution") return { kind: "tool", text: `$ ${item.command ?? ""}`.trim() };
    if (item.type === "file_change") {
      const paths = Array.isArray(item.changes) ? item.changes.map((c) => c?.path).filter(Boolean).join(", ") : "";
      return { kind: "tool", text: `edit ${paths}`.trim() };
    }
    return null;
  }
  if (obj.type !== "item.completed") return null;
  switch (item.type) {
    case "agent_message":
      return item.text ? { kind: "message", text: item.text } : null;
    case "reasoning":
      return item.text ? { kind: "reasoning", text: item.text } : null;
    case "error": {
      if (!item.message) return null;
      const warning = item.severity === "warning" || /warning/i.test(String(item.message));
      return { kind: warning ? "warning" : "error", text: String(item.message) };
    }
    default:
      return null;
  }
}
function codexFamily(id, bin, provider, useFor, session) {
  return {
    id,
    bin,
    provider,
    useFor,
    defaultMode: "yolo",
    maxMode: "yolo",
    // Codex models may advertise "max" in model/list; per-model checks run at session start.
    supportedEfforts: [...CODEX_SUPPORTED_EFFORTS],
    session,
    enforcesReadOnly: true,
    buildDispatch({ task, cwd, mode, model, effort }) {
      const argv = ["exec", "--json", "--skip-git-repo-check", "-C", cwd];
      const sandbox = codexSandboxMode(mode);
      argv.push("--sandbox", sandbox);
      if (model) argv.push("--model", model);
      const token = effort !== void 0 ? codexEffortToken(effort) : void 0;
      if (token) argv.push("--effort", token);
      argv.push(task);
      return {
        argv,
        promptArgIndex: argv.length - 1,
        cwdForwardedToCli: true,
        effectivePolicy: `--sandbox ${sandbox}`,
        readOnlyEnforcement: mode === "readonly" ? "harness-enforced" : "not-applicable",
        model: model ? { requested: model, forwarded: true, note: "Passed to the target CLI as --model." } : { forwarded: false, note: "No model override requested; target CLI/config selects the model." },
        effort: effortReceipt(
          effort,
          true,
          `Passed as --effort ${token} (${effort === "off" ? "off is spelled none in this family" : "0.180 exec flag, alias reasoning_effort"}).`
        )
      };
    },
    parseEvent: parseCodexLine
  };
}
function claudeUsage(rec) {
  const u = rec.usage;
  if (!u || typeof u !== "object") return void 0;
  const usage = {};
  if (typeof u.input_tokens === "number") usage.in = u.input_tokens;
  if (typeof u.output_tokens === "number") usage.out = u.output_tokens;
  if (typeof u.cache_read_input_tokens === "number") usage.cached = u.cache_read_input_tokens;
  return Object.keys(usage).length > 0 ? usage : void 0;
}
function claudeResultEvent(rec) {
  const text = typeof rec.result === "string" ? rec.result : "";
  const failed = rec.is_error === true || /^API Error/i.test(text) || Array.isArray(rec.errors) && rec.errors.length > 0;
  const detail = Array.isArray(rec.errors) && rec.errors.length > 0 ? rec.errors.join("; ") : text;
  const event = failed ? { kind: "error", text: detail || "agent reported is_error without detail" } : { kind: "message", text };
  const usage = claudeUsage(rec);
  if (usage) event.usage = usage;
  if (typeof rec.total_cost_usd === "number" && rec.total_cost_usd !== 0) event.costUsd = rec.total_cost_usd;
  return event;
}
function parseClaudeFamilyLine(line) {
  let obj;
  try {
    obj = JSON.parse(line);
  } catch {
    return null;
  }
  const records = Array.isArray(obj) ? obj : [obj];
  for (const rec of records) {
    if (rec?.type !== "result") continue;
    return claudeResultEvent(rec);
  }
  return null;
}
function parseClaudeFamilyStreamLine(line) {
  let obj;
  try {
    obj = JSON.parse(line);
  } catch {
    return null;
  }
  if (obj.type === "result") return claudeResultEvent(obj);
  if (obj.api_retry && typeof obj.api_retry === "object") {
    const retry = obj.api_retry;
    const detail = [retry.error_status ? `status ${retry.error_status}` : "", retry.category ? String(retry.category) : ""].filter(Boolean).join(", ");
    return {
      kind: "warning",
      text: `api retry ${retry.attempt ?? "?"}/${retry.max_retries ?? "?"}${detail ? ` (${detail})` : ""}`
    };
  }
  if (obj.type === "assistant" && Array.isArray(obj.message?.content)) {
    const calls = obj.message.content.filter((b) => b?.type === "tool_use").map((b) => `${b.name ?? "tool"} ${JSON.stringify(b.input ?? {})}`.slice(0, 200));
    if (calls.length > 0) return { kind: "tool", text: calls.join("; ") };
  }
  return null;
}
function buildReadonlySettings() {
  const hookPath = fileURLToPath(new URL("../hooks/codebuddy-readonly.js", import.meta.url));
  const quotedHookPath = `'${hookPath.replaceAll("'", `'\\''`)}'`;
  return JSON.stringify({
    permissions: {
      allow: ["Read", "Grep", "Glob", "NotebookRead", "WebSearch", "WebFetch"],
      deny: ["Edit", "Write", "MultiEdit", "NotebookEdit", "NotebookWrite", "PowerShell", "Agent", "Task", "DelegateTool"]
    },
    hooks: {
      PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: `node ${quotedHookPath}` }] }]
    }
  });
}
function claudeFamily(id, bin, provider, useFor, supportedEfforts, outputFormat, yoloPermissionMode, degraded, session, readonlySettings, streamJsonMapping = false, readonlyEnforcement) {
  return {
    id,
    bin,
    provider,
    useFor,
    defaultMode: yoloPermissionMode ? "yolo" : "readonly",
    maxMode: yoloPermissionMode ? "yolo" : "write",
    supportedEfforts,
    session,
    enforcesReadOnly: true,
    readonlyEnforcement,
    degraded,
    buildDispatch({ task, mode, model, effort }) {
      const argv = ["-p", task, "--output-format", outputFormat];
      if (id === "claude" && outputFormat === "stream-json") argv.push("--verbose");
      const settingsJson = mode === "readonly" && !streamJsonMapping ? readonlySettings?.() : void 0;
      const permissionMode = settingsJson ? "default" : streamJsonMapping ? mode === "readonly" ? "dontAsk" : mode === "write" ? "acceptEdits" : "bypassPermissions" : mode === "readonly" ? "plan" : mode === "write" ? "acceptEdits" : yoloPermissionMode ?? "acceptEdits";
      argv.push("--permission-mode", permissionMode);
      if (settingsJson) argv.push("--settings", settingsJson);
      if (model) argv.push("--model", model);
      if (effort) argv.push("--effort", effort);
      return {
        argv,
        promptArgIndex: 1,
        cwdForwardedToCli: false,
        effectivePolicy: settingsJson ? "--permission-mode default --settings (allow/deny rules + PreToolUse Bash hook; denies are silent)" : `--permission-mode ${permissionMode}`,
        readOnlyEnforcement: mode === "readonly" ? readonlyEnforcement ?? "harness-enforced" : "not-applicable",
        model: model ? { requested: model, forwarded: true, note: "Passed to the target CLI as --model." } : { forwarded: false, note: "No model override requested; target CLI/config selects the model." },
        effort: effortReceipt(effort, true, "Passed to the target CLI as --effort.")
      };
    },
    parseEvent: outputFormat === "stream-json" ? parseClaudeFamilyStreamLine : parseClaudeFamilyLine
  };
}
var KIMI_ONESHOT_TIER_REFUSAL = "kimi's one-shot print spelling is yolo-only: -p rejects every permission flag and forces Never Ask (auto), so it can select no tier at all. Over its ACP session the tiers are real (readonly is plan mode plus the driver rejecting permission prompts), and that is the path a dispatch takes.";
var KIMI_ONESHOT_EFFORT_REFUSAL = "kimi forwards reasoning effort only inside its ACP session (session/set_config_option thinking); its one-shot print spelling has no effort knob, so the request is refused rather than dropped. Drop the effort parameter, or run kimi over its persistent session.";
function kimiSessionPolicy(mode) {
  if (mode === "readonly") {
    return "kimi plan mode (2.11.1): plan guard vetoes direct Write/Edit (plan file excepted), TaskStop and CronCreate/CronDelete before approval, and the driver rejects every session/request_permission; read-only Bash and allow-listed read tools run unasked. Delegated subagents do not inherit plan state and can write inside a git workspace without an ask";
  }
  if (mode === "write") {
    return "kimi auto mode (Never Ask): auto-mode-approve approves tool calls so dangerous Bash runs unasked and user ask rules do not prompt; AskUserQuestion is denied by policy; deny rules and managed deny/ask rules still bind (managed asks are allowed by driver)";
  }
  return "kimi yolo mode (upstream Ask When Needed): dangerous-command, sensitive-file, .git and user/managed ask asks survive and the driver allows once; AskUserQuestion is answered with its first option";
}
var kimiAdapter = {
  id: "kimi",
  bin: "kimi",
  provider: "Moonshot",
  useFor: "Execution workhorse like codex and pi: code writing and task execution. All three tiers run over its ACP session; write (auto) skips asks and yolo keeps dangerous asks that the driver approves.",
  defaultMode: "yolo",
  maxMode: "yolo",
  // The one-shot spelling's floor does not apply to the session path, which
  // serves every tier (see KIMI_ONESHOT_TIER_REFUSAL for the print-mode floor).
  supportedEfforts: EFFORT_LEVELS,
  session: {
    steer: true,
    followUp: true,
    steerNote: "_session/steering when initialize top-level _meta.steering.supported is true (otherwise steer refuses and follow-up works); concurrent session/prompt is never used for steer"
  },
  sessionPolicy: kimiSessionPolicy,
  // Not a sandbox: the plan-mode guard plus the driver's rejections are the
  // two layers a readonly run stands on, and the receipt names both.
  readonlyEnforcement: "plan-mode-guard",
  enforcesReadOnly: true,
  buildDispatch({ task, mode, model, effort }) {
    const argv = ["-p", task, "--output-format", "stream-json"];
    if (model) argv.push("--model", model);
    const dispatch = {
      argv,
      promptArgIndex: 1,
      cwdForwardedToCli: false,
      // The requested "yolo" is not what runs: print mode overrides the
      // permission mode to Never Ask (auto) and skips config.toml's
      // default_permission_mode entirely. Static deny rules still bind.
      effectivePolicy: `-p forces Never Ask (auto); config.toml's default_permission_mode is not consulted; static deny rules still apply`,
      readOnlyEnforcement: "not-applicable",
      model: model ? {
        requested: model,
        forwarded: true,
        note: "Passed to kimi as --model (a model alias from config.toml; the flag exists since kimi-code 0.36.x)."
      } : { forwarded: false, note: "No model override requested; kimi's default_model in config.toml applies." },
      effort: effortReceipt(effort, false, `NOT forwarded on this path: ${KIMI_ONESHOT_EFFORT_REFUSAL}`)
    };
    if (mode !== "yolo") return { ...dispatch, refusal: KIMI_ONESHOT_TIER_REFUSAL };
    if (effort) return { ...dispatch, refusal: KIMI_ONESHOT_EFFORT_REFUSAL };
    return dispatch;
  },
  // stream-json in kimi-code 0.36.x emits OpenAI-style chat records, one per
  // line — this is NOT the Claude-Code-shaped format an earlier revision
  // parsed ({"type":"assistant","message":{"content":[blocks]}}), and the
  // old parser silently dropped every answer after the format changed:
  //   {"role":"meta","type":"system.version",...}          -> noise
  //   {"role":"assistant","tool_calls":[{"function":{name,arguments}}]} -> tool
  //   {"role":"tool","tool_call_id":...,"content":...}     -> tool result, noise
  //   {"role":"assistant","content":"<string>"}           -> the answer prose
  //   {"role":"meta","type":"session.resume_hint",...}      -> noise
  // `-p` reports no usage or token figures on any record, so the meter has
  // nothing to count for kimi and no usage branch belongs here.
  // Failures go to stderr as bare `error: ...` lines with a non-zero exit, and
  // only stdout reaches parseEvent (hub/registry.ts reads stderr separately),
  // so a bare stdout line is a tool-output echo, never the answer or an error.
  parseEvent(line) {
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      return null;
    }
    if (obj.role === "assistant") {
      if (Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0) {
        const calls = obj.tool_calls.map((c) => `${c?.function?.name ?? "tool"} ${typeof c?.function?.arguments === "string" ? c.function.arguments : ""}`.trim()).join("; ");
        return { kind: "tool", text: calls.slice(0, 200) };
      }
      if (typeof obj.content === "string" && obj.content.trim()) {
        return { kind: "message", text: obj.content };
      }
      return null;
    }
    return null;
  }
};
function qoderEffortArg(effort) {
  return effort === "off" ? "none" : effort;
}
function qoderResultUsage(rec) {
  const usage = claudeUsage(rec);
  if (!usage) return void 0;
  if (!usage.in && !usage.out && !usage.cached) return void 0;
  return usage;
}
function qoderResultEvent(rec) {
  const text = typeof rec.result === "string" ? rec.result : "";
  const nonSuccessSubtype = typeof rec.subtype === "string" && rec.subtype !== "success";
  const errors = Array.isArray(rec.errors) ? rec.errors.filter((item) => typeof item === "string" && item.trim().length > 0) : [];
  const failed = rec.is_error === true || nonSuccessSubtype || errors.length > 0 || /^API Error/i.test(text);
  const detail = errors.length > 0 ? errors.join("; ") : text || (typeof rec.error_message === "string" && rec.error_message.trim() ? rec.error_message.trim() : "") || (typeof rec.terminal_reason === "string" && rec.terminal_reason.trim() ? rec.terminal_reason : "") || (nonSuccessSubtype ? String(rec.subtype) : "");
  const event = failed ? { kind: "error", text: detail || "agent reported is_error without detail" } : { kind: "message", text };
  const usage = qoderResultUsage(rec);
  if (usage) event.usage = usage;
  if (typeof rec.total_cost_usd === "number" && rec.total_cost_usd !== 0) event.costUsd = rec.total_cost_usd;
  return event;
}
function parseQoderStreamLine(line) {
  try {
    const obj = JSON.parse(line);
    if (obj && typeof obj === "object" && obj.type === "result") {
      if (typeof obj.subtype === "string" || obj.is_error === true) return qoderResultEvent(obj);
      return null;
    }
  } catch {
  }
  return parseClaudeFamilyStreamLine(line);
}
function qoderPermissionArgs(mode) {
  const permissionMode = mode === "readonly" ? "dont_ask" : mode === "write" ? "accept_edits" : "bypass_permissions";
  const argv = ["--permission-mode", permissionMode];
  if (mode === "readonly") {
    argv.push(
      "--tools",
      "Read,Grep,Glob,WebSearch,WebFetch",
      "--disallowed-tools",
      "mcp__*,Agent",
      "--strict-mcp-config",
      "--mcp-config",
      '{"mcpServers":{}}',
      "--settings",
      '{"disableAllHooks":true}'
    );
  }
  return argv;
}
function qoderEffectivePolicy(mode) {
  if (mode === "readonly") {
    return "--permission-mode dont_ask (asks are denied, never auto-approved) + --tools Read,Grep,Glob,WebSearch,WebFetch + --settings disableAllHooks; MCP servers disabled; Agent launches denied";
  }
  if (mode === "write") {
    return "--permission-mode accept_edits (in-directory edits auto-approved; every other permission request is refused, never auto-allowed); headless -p/non-TTY cwd is auto-trusted and session init permissionMode is verified";
  }
  return "--permission-mode bypass_permissions (no sandbox); headless -p/non-TTY cwd is auto-trusted and session init permissionMode is verified";
}
var qoderAdapter = {
  id: "qoder",
  bin: "qodercli",
  provider: "Qoder (Alibaba)",
  useFor: "Full coding agent with a Claude-Code-compatible CLI surface. All tiers are open and yolo is the default, like codex; readonly is harness-enforced through dont_ask plus a built-in tool allowlist. Reach for it for a third independent executor or reviewer, or when the user names Qoder.",
  defaultMode: "yolo",
  maxMode: "yolo",
  supportedEfforts: ["off", "low", "medium", "high", "xhigh", "max"],
  session: {
    steer: true,
    followUp: true,
    steerNote: 'stream-json priority "next" (step boundary of the active turn on qodercli >= 1.2.6 concurrent input pump), never "now" or an interrupt; unstarted steers left at turn end are cancelled via cancel_async_message; steering needs a stable qodercli >= 1.2.6'
  },
  sessionPolicy: qoderEffectivePolicy,
  enforcesReadOnly: true,
  buildDispatch({ task, mode, model, effort }) {
    const argv = ["-p", task, "--output-format", "stream-json", ...qoderPermissionArgs(mode)];
    if (model) argv.push("--model", model);
    if (effort) argv.push("--reasoning-effort", qoderEffortArg(effort));
    return {
      argv,
      promptArgIndex: 1,
      cwdForwardedToCli: false,
      effectivePolicy: qoderEffectivePolicy(mode),
      readOnlyEnforcement: mode === "readonly" ? "harness-enforced" : "not-applicable",
      model: model ? { requested: model, forwarded: true, note: "Passed to the target CLI as --model." } : { forwarded: false, note: "No model override requested; target CLI/config selects the model." },
      effort: effortReceipt(
        effort,
        true,
        `Passed to the target CLI as --reasoning-effort (public "off" is normalized to Qoder's canonical token "none"; Qoder also accepts disabled/off aliases, minimal is not offered).`
      )
    };
  },
  parseEvent: parseQoderStreamLine
};
var DSH_ONESHOT_PROFILE = "headless";
var dshAdapter = {
  id: "dsh",
  bin: "dsh",
  provider: "DeepSeek harness (dsh)",
  useFor: "Execution workhorse on a DeepSeek-native harness; dsh's own sandbox enforces the requested permission tier.",
  defaultMode: "yolo",
  maxMode: "yolo",
  supportedEfforts: EFFORT_LEVELS,
  session: {
    steer: false,
    followUp: true,
    steerNote: "none: dsh ACP permits only one in-flight prompt and advertises no steer method, so guidance waits for the turn to end and must use follow-up"
  },
  sessionPolicy: (mode) => `DSH_PERMISSION_MODE=${dshPermissionMode(mode)} with --patch replacing dsh's permission row config (the three presets are restated and defaultPreset reads that variable, so a profile default cannot outrank it; dsh's own sandbox enforces the tier; ` + (mode === "yolo" ? "the driver allows permission escalations, as this tier is full access)" : "the driver selects the reject_once option for session/request_permission escalations, denying that sandbox escalation so the tier boundary fails closed while the turn continues)"),
  enforcesReadOnly: true,
  buildDispatch({ task, mode, model, effort }) {
    const overlay = dshOverlayPath();
    const argv = ["--profile", DSH_ONESHOT_PROFILE, "--patch", overlay, task];
    const dispatch = {
      argv,
      promptArgIndex: argv.length - 1,
      cwdForwardedToCli: false,
      effectivePolicy: `DSH_PERMISSION_MODE=${dshPermissionMode(mode)} with --patch ${overlay} replacing dsh's permission row config (defaultPreset reads that variable and the sandbox/approval rows are anchored to it)`,
      readOnlyEnforcement: mode === "readonly" ? "harness-enforced" : "not-applicable",
      model: model ? {
        requested: model,
        forwarded: false,
        note: "NOT forwarded on the legacy one-shot path: it has no model flag. Production ACP sessions select an advertised model over session/set_config_option."
      } : { forwarded: false, note: "No model override requested; the run profile selects the model." },
      effort: effortReceipt(effort, false, `NOT forwarded: ${DSH_ONESHOT_EFFORT_REFUSAL}`)
    };
    if (effort) return { ...dispatch, refusal: DSH_ONESHOT_EFFORT_REFUSAL };
    const launch = prepareDshLaunch(DSH_ONESHOT_PROFILE, mode);
    if (!launch.ok) return { ...dispatch, refusal: launch.reason };
    return {
      ...dispatch,
      ...launch.warning ? { warning: launch.warning } : {},
      // DSH_HOME is deleted rather than set: the overlay above already names
      // the home, and an inherited value would point the child at a home
      // neither provisioned nor anchored.
      env: { DSH_PERMISSION_MODE: dshPermissionMode(mode), DSH_HOME: void 0 }
    };
  },
  // Legacy one-shot stdout is plain text; this parser is retained for the
  // uniform adapter interface but is not dsh's production transport. Every
  // non-empty line is answer prose, and hub/registry.ts joins the message
  // events back with newlines. Reasoning normally streams on stderr, but a
  // line carrying that prefix on stdout is still classified as reasoning.
  parseEvent(line) {
    const trimmed = line.trim();
    if (!trimmed) return null;
    const reasoning = /^dsh:\s*reasoning:\s*(.*)$/.exec(trimmed);
    if (reasoning) return reasoning[1] ? { kind: "reasoning", text: reasoning[1] } : null;
    return { kind: "message", text: line };
  }
};
function createPiEventParser() {
  let pendingError;
  return (line) => {
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      return null;
    }
    if (!obj || typeof obj !== "object") return null;
    if (obj.type === "agent_start" || obj.type === "turn_start") pendingError = void 0;
    if (obj.type === "message_end" && obj.message?.role === "assistant") {
      pendingError = obj.message.stopReason === "error" ? typeof obj.message.errorMessage === "string" && obj.message.errorMessage ? obj.message.errorMessage : "assistant response stopped with error" : void 0;
      if (obj.message.stopReason === "error") return null;
    }
    if (obj.type === "auto_retry_end" && obj.success === false) return null;
    if (obj.type === "agent_settled") {
      if (!pendingError) return null;
      const text = pendingError.slice(0, 500);
      pendingError = void 0;
      return { kind: "error", text };
    }
    return piAdapter.parseEvent(line);
  };
}
var piAdapter = {
  id: "pi",
  bin: "pi",
  provider: "pi itself (child process)",
  useFor: "Execution workhorse like codex, with a fully configurable model: the model parameter is passed to the child pi as --model (any provider/id from pi's own catalog, e.g. deepseek-v4-flash, with optional :<thinking> suffix). Full built-in tools by default; pi has no sandbox, so write and yolo are equivalent.",
  defaultMode: "yolo",
  maxMode: "yolo",
  supportedEfforts: EFFORT_LEVELS,
  // `pi --mode rpc` (verified 0.85.1). The argv prompt is NOT executed in rpc
  // mode — the task must be sent as {"type":"prompt"} on stdin once the
  // process is up, which is also what makes a same-session follow-up possible.
  session: {
    steer: true,
    followUp: true,
    steerNote: "steer command; delivered after the current tool calls finish, before the next model call"
  },
  sessionPolicy: piToolPolicy,
  enforcesReadOnly: true,
  buildDispatch({ task, mode, model, effort, extensions, noExtensions }) {
    const argv = ["--mode", "json", "--no-session", ...piExtensionFlags({ extensions, noExtensions })];
    const readOnly = mode === "readonly";
    if (readOnly) argv.push("--tools", "read,grep,find,ls");
    if (model) argv.push("--model", model);
    if (effort) argv.push("--thinking", effort);
    argv.push(task);
    return {
      argv,
      promptArgIndex: argv.length - 1,
      cwdForwardedToCli: false,
      effectivePolicy: piToolPolicy(mode) + piExtensionPolicySuffix({ extensions, noExtensions }),
      readOnlyEnforcement: readOnly ? "harness-enforced" : "not-applicable",
      model: model ? {
        requested: model,
        forwarded: true,
        note: "Passed to the child pi as --model; accepts provider/id patterns and a :<thinking> suffix."
      } : { forwarded: false, note: "No model override requested; the child pi uses its configured default model." },
      effort: effortReceipt(
        effort,
        true,
        "Passed to the child pi as --thinking (clamped to the model's thinkingLevelMap when unsupported; persistent sessions warn on clamp). If model also carries :<thinking>, both are passed."
      )
    };
  },
  createEventParser: createPiEventParser,
  parseEvent(line) {
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      return null;
    }
    if (obj.type === "compaction_start") {
      const reason = typeof obj.reason === "string" ? obj.reason : "auto";
      return { kind: "tool", text: `compaction started (${reason})` };
    }
    if (obj.type === "compaction_end") {
      const reason = typeof obj.reason === "string" ? ` (${obj.reason})` : "";
      if (obj.aborted === true) return { kind: "warning", text: `compaction aborted${reason}` };
      if (typeof obj.errorMessage === "string" && obj.errorMessage) {
        return { kind: "warning", text: `compaction failed${reason}: ${obj.errorMessage}`.slice(0, 300) };
      }
      return { kind: "tool", text: `compaction finished${reason}` };
    }
    if (obj.type === "message_end" && obj.message?.role === "assistant") {
      if (obj.message.stopReason === "error") {
        const detail = typeof obj.message.errorMessage === "string" && obj.message.errorMessage ? obj.message.errorMessage : "assistant response stopped with error";
        return { kind: "error", text: detail.slice(0, 500) };
      }
      if (obj.message.stopReason === "aborted") return null;
      const content = obj.message.content;
      if (!Array.isArray(content)) return null;
      const text = content.filter((b) => b?.type === "text").map((b) => b.text).join("\n");
      if (text) return { kind: "message", text };
      const thinking = content.filter((b) => b?.type === "thinking").map((b) => b.thinking).join("\n");
      return thinking ? { kind: "reasoning", text: thinking } : null;
    }
    if (obj.type === "tool_execution_start") {
      return { kind: "tool", text: `${obj.toolName} ${JSON.stringify(obj.args ?? "")}`.slice(0, 200) };
    }
    if (obj.type === "turn_end") {
      const u = obj.message?.usage;
      if (!u) return null;
      const where = obj.message?.provider && obj.message?.model ? ` (${obj.message.provider}/${obj.message.model})` : "";
      const event = {
        kind: "usage",
        text: `in=${u.input ?? 0} out=${u.output ?? 0} cached=${u.cacheRead ?? 0}${where}`
      };
      const usage = {};
      if (typeof u.input === "number") usage.in = u.input;
      if (typeof u.output === "number") usage.out = u.output;
      if (typeof u.cacheRead === "number") usage.cached = u.cacheRead;
      if (Object.keys(usage).length > 0) event.usage = usage;
      if (typeof u.cost?.total === "number" && u.cost.total > 0) event.costUsd = u.cost.total;
      if (typeof obj.message?.provider === "string" && obj.message.provider && typeof obj.message?.model === "string" && obj.message.model) {
        event.model = `${obj.message.provider}/${obj.message.model}`;
      } else if (typeof obj.message?.model === "string" && obj.message.model) {
        event.model = obj.message.model;
      }
      if (obj.message?.stopReason !== "error" && obj.message?.stopReason !== "aborted") {
        const total = typeof u.totalTokens === "number" && u.totalTokens > 0 ? u.totalTokens : (u.input ?? 0) + (u.output ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
        if (total > 0) event.contextTokens = total;
      }
      return event;
    }
    if (obj.type === "auto_retry_start") {
      return { kind: "warning", text: `retry ${obj.attempt}/${obj.maxAttempts}: ${obj.errorMessage ?? ""}`.trim() };
    }
    if (obj.type === "auto_retry_end" && obj.success === false) {
      return { kind: "error", text: obj.finalError ?? "retries exhausted" };
    }
    return null;
  }
};
function claudeSessionPolicy(mode) {
  if (mode === "readonly") {
    return "persistent claude stream-json: --permission-mode dontAsk with --permission-prompts host. The CLI itself denies unapproved tools and skips can_use_tool callbacks; permissions.allow rules, read-only Bash auto-approval and configured hooks still apply, and the driver's can_use_tool deny is only a backstop.";
  }
  if (mode === "write") {
    return "persistent claude stream-json: --permission-mode acceptEdits with --permission-prompts host. File edits auto-approve in the CLI and every residual can_use_tool prompt reaching the driver is auto-allowed (broader than acceptEdits alone); deny rules and hooks still bind.";
  }
  return "persistent claude stream-json: --permission-mode bypassPermissions with --permission-prompts host. Permission checks are bypassed in the CLI and any residual host can_use_tool prompts (for example explicit ask rules or safety checks) are auto-allowed by the driver.";
}
var CODEBUDDY_ONESHOT_EFFORT_OFF_REFUSAL = 'codebuddy one-shot passes effort as --effort <minimal|low|medium|high|xhigh|max>, and the CLI silently ignores "--effort off" (verified 2.192.0). Thinking-off is applied over the persistent ACP session as session/set_config_option thought_level=disabled when the selected model advertises it. Drop effort or run codebuddy over its persistent session.';
function codebuddySessionPolicy(mode) {
  if (mode === "readonly") {
    return "CodeBuddy ACP readonly: --permission-mode dontAsk + --settings allow/deny rules (write tools, PowerShell and Agent/Task/DelegateTool denied) + PreToolUse read-only Bash hook (dontAsk and hook denies are silent tool refusals that keep the turn alive; Bash hook allows are heuristic best-effort, not an OS sandbox; driver selects reject on stray permission asks, which denies and cancels that prompt turn on CLI stdio)";
  }
  if (mode === "write") {
    return "CodeBuddy ACP write: --permission-mode acceptEdits + driver allows residual permission asks with allow_once. Not a workspace-write boundary: acceptEdits auto-approves Edit tools without a directory check, and Bash asks are driver-allowed.";
  }
  return "CodeBuddy ACP yolo: --permission-mode fullAccess (session mode=fullAccess, skips permission and dangerous-command prompts; permissions.deny still highest priority). Steer uses session/steer with contentBlocks.";
}
var codebuddyBase = claudeFamily(
  "codebuddy",
  "codebuddy",
  "Tencent CodeBuddy",
  "Fast repository explorer that leans toward codebase understanding and locating feature modules, but is a full execution agent too: all tiers open, yolo by default (fullAccess over ACP, bypassPermissions one-shot).",
  // Session path supports off via thought_level=disabled when the selected model advertises it;
  // one-shot --effort off is refused in buildDispatch below.
  EFFORT_LEVELS,
  "stream-json",
  "bypassPermissions",
  void 0,
  {
    steer: true,
    followUp: true,
    steerNote: "session/steer RPC with contentBlocks: steered:true queues guidance into the active turn for the next model step boundary (not confirmed applied); steered:false is not applied"
  },
  buildReadonlySettings,
  false,
  "best-effort"
);
var codebuddyAdapter = {
  ...codebuddyBase,
  sessionPolicy: codebuddySessionPolicy,
  buildDispatch(input) {
    const dispatch = codebuddyBase.buildDispatch(input);
    if (input.effort !== "off") return dispatch;
    return {
      ...dispatch,
      argv: dispatch.argv.filter((token, index, all) => token !== "--effort" && all[index - 1] !== "--effort"),
      effort: effortReceipt(input.effort, false, `NOT forwarded on one-shot: ${CODEBUDDY_ONESHOT_EFFORT_OFF_REFUSAL}`),
      refusal: CODEBUDDY_ONESHOT_EFFORT_OFF_REFUSAL
    };
  }
};
var ADAPTERS = {
  codex: codexFamily(
    "codex",
    "codex",
    "OpenAI",
    "Primary workhorse for code writing and task execution. Runs unsandboxed (yolo) by default, which real implementation work usually requires.",
    // `codex app-server` (experimental; verified 0.180.0) takes the same
    // ReasoningEffort vocabulary and also spells "off" as "none".
    {
      steer: true,
      followUp: true,
      steerNote: "turn/steer on the active turn; injected at the next model step boundary"
    }
  ),
  pi: piAdapter,
  kimi: kimiAdapter,
  codebuddy: codebuddyAdapter,
  claude: {
    ...claudeFamily(
      "claude",
      "claude",
      "Anthropic",
      "Full coding agent on the Claude Code CLI, driven over stream-json with steer/follow-up like codebuddy: all tiers open, yolo default. Shares pi's own gateway, so no model diversity.",
      ["low", "medium", "high", "xhigh", "max"],
      "stream-json",
      // claude-family supports bypassPermissions for yolo mode
      "bypassPermissions",
      // Statically aligned with Claude Code 2.1.358 / SDK 0.3.358 and
      // fixture-tested only; no real claude endpoint was executed.
      "not live-tested; fixture-tested only (protocol statically aligned with Claude Code 2.1.358 / SDK 0.3.358)",
      {
        steer: true,
        followUp: true,
        steerNote: "LF-framed user messages with uuid; sent as priority next / shouldQuery false to fold into the active turn's tool loop at the next step boundary, or miss (stay queued as context for a later turn) when it misses the active loop; never starts a turn and is not confirmed applied"
      },
      void 0,
      // no readonlySettings for claude
      true,
      // use stream-json mapping
      // readonly is bounded by the CLI itself: under dontAsk claude denies
      // every tool the user has not pre-approved, so the driver's
      // can_use_tool deny is a backstop the CLI preempts, not the enforcer.
      // User permissions.allow rules and claude's read-only Bash heuristics
      // still apply under dontAsk (see docs/adapters.md).
      "cli-mode"
    ),
    sessionPolicy: claudeSessionPolicy
  },
  qoder: qoderAdapter,
  dsh: dshAdapter
};
var AGENT_IDS = Object.keys(ADAPTERS);

// src/hub/shared.ts
var MAX_EVENTS = 400;
var ARCHIVE_INLINE_CHARS = 4e3;
var MODE_RANK = { readonly: 0, write: 1, yolo: 2 };
var MAX_ANSWER_CHARS = 5e4;
var MAX_STDERR_CHARS = 8e3;
var NOTIFY_PREVIEW_CHARS = 2e3;
var LAZY_TOOL_NAMES = [
  "external_agent_wait",
  "external_agent_compare",
  "external_agent_steer",
  "external_agent_follow_up"
];
function isLazyTool(name) {
  return LAZY_TOOL_NAMES.includes(name);
}
var DEFAULT_WATCHDOG_MS = 15 * 6e4;
var WATCHDOG_SCAN_INTERVAL_MS = 3e4;
var MAX_WATCHDOG_NOTICES = 3;
var STALL_FACTOR = 8;
var STALL_FLOOR_MS = 3 * 6e4;
var STALL_SAMPLE_MIN = 5;
var MEANINGFUL_INTERVAL_WINDOW = 16;
var STRUGGLE_MS = 5 * 6e4;
var WAIT_DEFAULT_TIMEOUT_S = 600;
var WAIT_MAX_TIMEOUT_S = 3600;
var WAIT_ANSWER_PREVIEW_CHARS = 8e3;
var COMPARE_MIN_AGENTS = 2;
var COMPARE_MAX_AGENTS = 8;
var COMPARE_POLL_INTERVAL_MS = 500;
var IDLE_REAP_MS = 30 * 6e4;
var CANCEL_ESCALATE_MS = 2e3;
var RELAY_MAX_ANCHORS = 12;
var stallClock = { now: () => Date.now() };
var INHERITED_ENVIRONMENT_NOTICE = "inherited from Pi process; values hidden";
function modeDisplay(mode) {
  return mode === "readonly" ? "read-only" : mode.toUpperCase();
}
function fmtDuration(ms) {
  const s = Math.round(ms / 1e3);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return `${m}m${String(s % 60).padStart(2, "0")}s`;
}
function truncate(text, limit) {
  if (text.length <= limit) return { text, truncated: false };
  return { text: `${text.slice(0, limit)}
\u2026 [truncated ${text.length - limit} chars]`, truncated: true };
}
function escapeTerminalControls(text) {
  return text.replace(/\x1b/g, "\\x1B").replace(/\t/g, "\\t").replace(/\r/g, "\\r").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u0080-\u009f]/g, (char) => `\\x${char.charCodeAt(0).toString(16).padStart(2, "0").toUpperCase()}`).replace(/[\u202a-\u202e\u2066-\u2069]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0").toUpperCase()}`);
}
function quoteArg(arg) {
  return JSON.stringify(escapeTerminalControls(arg));
}
function modelDisplay(receipt) {
  if (receipt.model.forwarded) return `requested ${escapeTerminalControls(receipt.model.requested ?? "(unknown)")}; forwarded`;
  if (receipt.model.requested) return `requested ${escapeTerminalControls(receipt.model.requested)}; not forwarded`;
  return "not requested; target CLI/config selects it";
}
function effortDisplay(receipt) {
  if (receipt.effort.forwarded) return `requested ${escapeTerminalControls(receipt.effort.requested ?? "(unknown)")}; forwarded`;
  if (receipt.effort.requested) return `requested ${escapeTerminalControls(receipt.effort.requested)}; not forwarded`;
  return "not requested; target CLI/config default applies";
}
function enforcementDisplay(receipt) {
  switch (receipt.readOnlyEnforcement) {
    case "harness-enforced":
      return "harness-enforced";
    case "best-effort":
      return "best-effort (settings deny rules + read-only Bash hook heuristic; not an OS sandbox)";
    case "cli-mode":
      return "cli-mode (dontAsk denies everything not pre-approved)";
    case "driver-rejected-prompts":
      return "driver-rejected prompts (no tier pinned by target harness)";
    case "plan-mode-guard":
      return "plan-mode guard (Write/Edit vetoed) + driver-rejected prompts (fail-closed backstop)";
    case "not-enforced":
      return "NOT enforced by target harness";
    default:
      return "not applicable (write/yolo mode)";
  }
}
function sessionReadOnlyEnforcement(agent, mode) {
  if (mode !== "readonly") return "not-applicable";
  return ADAPTERS[agent].readonlyEnforcement ?? "harness-enforced";
}
function freezeDispatchReceipt(receipt) {
  return Object.freeze({
    ...receipt,
    argv: Object.freeze([...receipt.argv]),
    model: Object.freeze({ ...receipt.model }),
    effort: Object.freeze({ ...receipt.effort })
  });
}
function copyDispatchReceipt(receipt) {
  return {
    ...receipt,
    argv: [...receipt.argv],
    model: { ...receipt.model },
    effort: { ...receipt.effort }
  };
}
function dispatchSummary(receipt, taskId) {
  const persistent = receipt.transport === "persistent";
  const canSteer = ADAPTERS[receipt.agent]?.session?.steer === true;
  const steeringSupport = receipt.agent === "qoder" ? "follow-up; steering subject to CLI compatibility" : receipt.agent === "kimi" ? "follow-up; steering when session advertises _meta.steering.supported" : canSteer ? "steer + follow-up" : "follow-up only";
  const lines = [
    `provider: ${escapeTerminalControls(receipt.provider)}`,
    `transport: ${persistent ? `persistent session (${steeringSupport})` : "one-shot process"}`,
    `requested mode: ${receipt.requestedMode}`,
    `effective policy: ${receipt.effectivePolicy === null ? "none" : escapeTerminalControls(receipt.effectivePolicy)}`,
    `readonly: ${enforcementDisplay(receipt)}`,
    `spawn cwd: ${escapeTerminalControls(receipt.cwd)}`,
    ...receipt.worktree ? [`worktree: ${escapeTerminalControls(receipt.worktree.path)} (branch ${escapeTerminalControls(receipt.worktree.branch)}; base ${escapeTerminalControls(receipt.worktree.base)})`] : [],
    `model: ${modelDisplay(receipt)}`,
    `effort: ${effortDisplay(receipt)}`,
    `notify: ${receipt.notify} (Pi-only; not sent to the target CLI)`,
    // notify "off" means no stall notice will be delivered — the receipt must not
    // claim otherwise. The quiet clock itself still runs: a blocking wait reads it.
    receipt.notify === "off" ? "watchdog: not delivered (notify off; a blocking wait still returns early when quiet)" : `watchdog: ${receipt.watchdogMs > 0 ? `stall notice after ${fmtDuration(receipt.watchdogMs)} quiet` : "disabled"} (Pi-only)`,
    `environment: ${escapeTerminalControls(receipt.environment)}`,
    persistent ? `stdio: stdin ${receipt.stdin} (bidirectional session); stdout/stderr piped; prompt sent over the protocol` : `stdio: stdin ${receipt.stdin}; stdout/stderr piped; shell ${receipt.shell ? "true" : "false"}`
  ];
  if (taskId) lines.unshift(`task id: ${escapeTerminalControls(taskId)}`);
  return lines;
}
function taskSnapshot(task) {
  return {
    taskId: task.id,
    agent: task.agent,
    state: task.state,
    cwd: task.cwd,
    notify: task.notify,
    startedAt: task.startedAt,
    endedAt: task.endedAt,
    exitCode: task.exitCode,
    spawnError: task.spawnError,
    dispatch: copyDispatchReceipt(task.dispatch),
    transport: task.transport,
    sessionAlive: task.sessionAlive
  };
}
function answerOf(task) {
  return task.events.slice(task.answerStartIndex).filter((e) => e.kind === "message").map((e) => e.text).join("\n").trim();
}
function allAnswersOf(task) {
  return task.events.filter((e) => e.kind === "message").map((e) => e.text).join("\n").trim();
}
function errorsOf(task) {
  return task.events.filter((e) => e.kind === "error").map((e) => e.text).join("; ");
}
function warningsOf(task) {
  return task.events.filter((e) => e.kind === "warning").map((e) => e.text).join("; ");
}
function usageOf(task) {
  const u = task.events.filter((e) => e.kind === "usage");
  return u.length > 0 ? u[u.length - 1].text : void 0;
}
function summarize(task) {
  const now = stallClock.now();
  const elapsed = fmtDuration((task.endedAt ?? now) - task.startedAt);
  const parts = [`[${task.id}] ${task.state} \xB7 ${elapsed}`];
  if (task.state === "running") {
    const stale = now - task.lastEventAt;
    parts.push(`quiet for ${fmtDuration(stale)}`);
  }
  const usage = usageOf(task);
  if (usage) parts.push(usage);
  return parts.join(" \xB7 ");
}
function isMode(value) {
  return value === "readonly" || value === "write" || value === "yolo";
}
function isNotifyMode(value) {
  return value === "steer" || value === "followUp" || value === "nextTurn" || value === "off";
}
function isEffort(value) {
  return typeof value === "string" && EFFORT_LEVELS.includes(value);
}
function isTaskState(value) {
  return value === "running" || value === "done" || value === "failed" || value === "stopped";
}
function isTransport(value) {
  return value === "oneshot" || value === "persistent";
}
function isDispatchReceipt(value) {
  if (!value || typeof value !== "object") return false;
  const receipt = value;
  const persistent = receipt.transport === "persistent";
  if (receipt.transport !== void 0 && !isTransport(receipt.transport)) return false;
  return receipt.version === 1 && typeof receipt.executable === "string" && Array.isArray(receipt.argv) && receipt.argv.every((arg) => typeof arg === "string") && typeof receipt.prompt === "string" && typeof receipt.cwd === "string" && typeof receipt.cwdForwardedToCli === "boolean" && (receipt.stdin === "ignored" || receipt.stdin === "jsonrpc" || receipt.stdin === "stream-json") && receipt.shell === false && typeof receipt.provider === "string" && typeof receipt.promptArgIndex === "number" && Number.isInteger(receipt.promptArgIndex) && (persistent ? receipt.promptArgIndex === -1 : receipt.promptArgIndex >= 0 && receipt.promptArgIndex < receipt.argv.length && receipt.argv[receipt.promptArgIndex] === receipt.prompt) && AGENT_IDS.includes(receipt.agent) && isMode(receipt.requestedMode) && (receipt.effectivePolicy === null || typeof receipt.effectivePolicy === "string") && READ_ONLY_ENFORCEMENTS.includes(receipt.readOnlyEnforcement) && !!receipt.model && typeof receipt.model === "object" && typeof receipt.model.forwarded === "boolean" && typeof receipt.model.note === "string" && (receipt.model.requested === void 0 || typeof receipt.model.requested === "string") && isNotifyMode(receipt.notify) && receipt.environment === INHERITED_ENVIRONMENT_NOTICE;
}
function isTaskSnapshot(value) {
  if (!value || typeof value !== "object") return false;
  const snapshot = value;
  return typeof snapshot.taskId === "string" && typeof snapshot.agent === "string" && isTaskState(snapshot.state) && typeof snapshot.cwd === "string" && isNotifyMode(snapshot.notify) && typeof snapshot.startedAt === "number" && (snapshot.endedAt === void 0 || typeof snapshot.endedAt === "number") && (snapshot.exitCode === null || typeof snapshot.exitCode === "number") && (snapshot.spawnError === void 0 || typeof snapshot.spawnError === "string") && (snapshot.transport === void 0 || isTransport(snapshot.transport)) && (snapshot.sessionAlive === void 0 || typeof snapshot.sessionAlive === "boolean") && isDispatchReceipt(snapshot.dispatch);
}
function taskPromptPreview(prompt, limit = 96) {
  const oneLine = escapeTerminalControls(prompt).replace(/\n/g, " \u21B5 ").trim();
  return oneLine.length > limit ? `${oneLine.slice(0, limit)}\u2026` : oneLine || "(empty task)";
}
function anchorRefs(text) {
  const found = text.match(/[\w./-]+\.[A-Za-z0-9]+:\d+(?:-\d+)?/g) ?? [];
  return [...new Set(found)].slice(0, RELAY_MAX_ANCHORS);
}

// src/fleet.ts
function isReusableIdleSession(task) {
  return task.state !== "running" && task.state !== "stopped" && task.sessionAlive && task.driver?.alive !== false;
}
function sessionBucketOf(task) {
  if (task.state === "running") return "active";
  if (isReusableIdleSession(task)) return "inactive";
  return "ended";
}
function modelDisplayOf(task) {
  const clean = (value) => escapeTerminalControls(value).replace(/\s+/g, " ").trim();
  const modelReceipt = task.dispatch?.model;
  const requested = modelReceipt && modelReceipt.forwarded && typeof modelReceipt.requested === "string" && modelReceipt.requested ? clean(modelReceipt.requested) : void 0;
  const liveRaw = task.driver?.currentModel ?? task.observedModel;
  const live = typeof liveRaw === "string" && liveRaw ? clean(liveRaw) : "";
  if (live) {
    return { label: live, source: "observed", ...requested ? { requested } : {} };
  }
  if (requested) return { label: requested, source: "requested", requested };
  return { label: "default", source: "default", ...requested ? { requested } : {} };
}
function cleanBriefOf(task) {
  const raw = typeof task.brief === "string" && task.brief.trim() ? task.brief : task.task;
  const cleaned = escapeTerminalControls(String(raw ?? "")).replace(/\s+/g, " ").trim();
  return cleaned || "(empty task)";
}
function isMeaningfulKind(kind) {
  return kind === "message" || kind === "reasoning" || kind === "tool";
}
function groupRank(row) {
  if (row.refused) return 3;
  if (row.bucket === "active") return 0;
  if (row.bucket === "inactive") return 1;
  return 2;
}
function buildFleetSnapshot(source, totalsFor, now = stallClock.now()) {
  const counts = {
    dispatched: 0,
    active: 0,
    inactive: 0,
    ended: 0,
    done: 0,
    failed: 0,
    stopped: 0,
    refused: 0
  };
  const rows = [];
  for (const task of source) {
    const dispatched = task.dispatched !== false;
    const bucket = sessionBucketOf(task);
    const model = modelDisplayOf(task);
    const contextWindow = task.driver?.contextWindow;
    const contextTokens = task.driver?.contextTokens ?? task.contextTokens;
    const lastMeaningful = [...task.events].reverse().find((e) => isMeaningfulKind(e.kind));
    const errs = errorsOf(task);
    const lastError = task.spawnError || (errs ? errs : void 0);
    let statusLabel;
    if (!dispatched) statusLabel = "refused";
    else if (bucket === "active") statusLabel = "active";
    else if (bucket === "inactive") statusLabel = "inactive";
    else statusLabel = task.state;
    if (!dispatched) {
      counts.refused += 1;
    } else {
      counts.dispatched += 1;
      counts[bucket] += 1;
      if (task.state === "done") counts.done += 1;
      else if (task.state === "failed") counts.failed += 1;
      else if (task.state === "stopped") counts.stopped += 1;
    }
    const endedAt = task.endedAt;
    const idleRemainingMs = bucket === "inactive" ? Math.max(0, (typeof endedAt === "number" ? endedAt : task.lastEventAt) + IDLE_REAP_MS - now) : void 0;
    rows.push({
      task,
      id: task.id,
      agent: task.agent,
      transport: task.transport,
      refused: !dispatched,
      bucket,
      statusLabel,
      brief: cleanBriefOf(task),
      modelLabel: model.label,
      modelSource: model.source,
      ...model.requested ? { requestedModel: model.requested } : {},
      ...typeof contextWindow === "number" && contextWindow > 0 ? { contextWindow } : {},
      ...typeof contextTokens === "number" && contextTokens >= 0 ? { contextTokens } : {},
      compacting: task.driver?.isCompacting === true,
      sessionAlive: task.sessionAlive && task.driver?.alive !== false,
      startedAt: task.startedAt,
      ...typeof endedAt === "number" ? { endedAt } : {},
      quietMs: Math.max(0, now - task.lastEventAt),
      ...idleRemainingMs !== void 0 ? { idleRemainingMs } : {},
      ...totalsFor ? { usage: totalsFor(task.id) } : {},
      ...lastError ? { lastError } : {},
      ...lastMeaningful ? { lastActivity: lastMeaningful.text.replace(/\s+/g, " ").trim().slice(0, 240) } : {}
    });
  }
  rows.sort((a, b) => groupRank(a) - groupRank(b));
  return { counts, rows, now };
}
function formatTokensCompact(count) {
  if (count < 1e3) return String(Math.round(count));
  if (count < 1e6) {
    return count < 1e4 ? `${(count / 1e3).toFixed(1)}k` : `${Math.round(count / 1e3)}k`;
  }
  return `${(count / 1e6).toFixed(1)}M`;
}
function formatContextLabel(contextTokens, contextWindow) {
  if (typeof contextTokens === "number" && contextTokens >= 0 && typeof contextWindow === "number" && contextWindow > 0) {
    const pct = Math.round(contextTokens / contextWindow * 100);
    return `ctx ${formatTokensCompact(contextTokens)}/${formatTokensCompact(contextWindow)} (${pct}%)`;
  }
  if (typeof contextTokens === "number" && contextTokens >= 0) return `ctx ${formatTokensCompact(contextTokens)}`;
  if (typeof contextWindow === "number" && contextWindow > 0) return `window ${formatTokensCompact(contextWindow)}`;
  return void 0;
}
function formatContextCompact(contextTokens, contextWindow) {
  if (typeof contextTokens === "number" && contextTokens >= 0 && typeof contextWindow === "number" && contextWindow > 0) {
    return `${formatTokensCompact(contextTokens)}/${formatTokensCompact(contextWindow)}`;
  }
  return formatContextLabel(contextTokens, contextWindow);
}
function formatFleetCountsLine(snapshot, withLegend = false) {
  const { counts } = snapshot;
  const inactive = `inactive${withLegend ? " (idle sessions)" : ""}`;
  return `${counts.dispatched} dispatched \xB7 ${counts.active} active \xB7 ${counts.inactive} ${inactive} \xB7 ${counts.ended} ended` + (counts.refused > 0 ? ` \xB7 ${counts.refused} refused` : "");
}
function formatFleetStatusHeader(snapshot) {
  const lines = [`Fleet: ${formatFleetCountsLine(snapshot, true)}`];
  const { done, failed, stopped } = snapshot.counts;
  if (done + failed + stopped > 0) {
    lines.push(`Turn outcomes so far: ${done} done \xB7 ${failed} failed \xB7 ${stopped} stopped (inactive sessions can still follow up)`);
  }
  return lines.join("\n");
}
function formatFleetReport(snapshot) {
  const lines = [
    `External agents \u2014 ${formatFleetCountsLine(snapshot, true)}`,
    `Turn outcomes: ${snapshot.counts.done} done \xB7 ${snapshot.counts.failed} failed \xB7 ${snapshot.counts.stopped} stopped`,
    "Meaning: active = running a turn \xB7 inactive = session alive & idle (follow-up ready, 30m idle reclaim) \xB7 ended = session/process closed"
  ];
  if (snapshot.rows.length === 0) {
    lines.push("No external agent tasks in this session.");
    return lines.join("\n");
  }
  for (const row of snapshot.rows.slice(0, 40)) {
    const ctx = formatContextLabel(row.contextTokens, row.contextWindow);
    const model = `${row.modelLabel}${row.modelSource === "requested" ? " (requested)" : ""}`;
    const usage = row.usage ? ` \xB7 in/out ${row.usage.in ?? 0}/${row.usage.out ?? 0}` : "";
    lines.push(
      `${row.id} \xB7 ${row.statusLabel} \xB7 ${row.agent} \xB7 model ${model}${ctx ? ` \xB7 ${ctx}` : ""}${usage} \xB7 ${truncateDisplay(row.brief, 100)}`
    );
  }
  if (snapshot.rows.length > 40) lines.push(`\u2026 +${snapshot.rows.length - 40} more`);
  return lines.join("\n");
}
function formatFleetFooterStatus(snapshot) {
  const { counts } = snapshot;
  if (counts.dispatched === 0 && counts.refused === 0) return void 0;
  if (counts.active + counts.inactive > 0) {
    return `agents ${counts.active} run/${counts.inactive} idle/${counts.ended} end`;
  }
  return `agents ${counts.ended}/${counts.dispatched} ended`;
}
function codePointWidth(cp) {
  if (cp >= 768 && cp <= 879 || cp >= 8203 && cp <= 8205 || cp >= 65024 && cp <= 65039) return 0;
  if (cp >= 4352 && cp <= 4447 || cp >= 11904 && cp <= 42191 && cp !== 12351 || cp >= 44032 && cp <= 55203 || cp >= 63744 && cp <= 64255 || cp >= 65040 && cp <= 65049 || cp >= 65072 && cp <= 65135 || cp >= 65280 && cp <= 65376 || cp >= 65504 && cp <= 65510 || cp >= 127744 && cp <= 128591 || cp >= 129280 && cp <= 129535 || cp >= 131072 && cp <= 262141) {
    return 2;
  }
  return 1;
}
function displayWidth(text) {
  let width = 0;
  for (const ch of text) width += codePointWidth(ch.codePointAt(0));
  return width;
}
function truncateDisplay(text, maxCols) {
  if (maxCols <= 0) return "";
  if (displayWidth(text) <= maxCols) return text;
  const budget = maxCols - 1;
  if (budget <= 0) return "\u2026";
  let out = "";
  let used = 0;
  for (const ch of text) {
    const w = codePointWidth(ch.codePointAt(0));
    if (used + w > budget) break;
    out += ch;
    used += w;
  }
  return `${out}\u2026`;
}
function fitDisplay(text, width) {
  if (width <= 0) return "";
  const cut = truncateDisplay(text, width);
  const pad = Math.max(0, width - displayWidth(cut));
  return cut + " ".repeat(pad);
}

// src/hub/registry.ts
import { execFile, spawn as spawn3 } from "node:child_process";
import { createHash as createHash2 } from "node:crypto";
import { existsSync } from "node:fs";
import { appendFile, mkdir as mkdir2, readFile as readFile2, readdir, stat } from "node:fs/promises";
import { homedir as homedir2 } from "node:os";
import { dirname, isAbsolute, join as join2, resolve } from "node:path";
import { fileURLToPath as fileURLToPath2 } from "node:url";
import { promisify } from "node:util";

// src/artifacts.ts
import { chmod, constants, mkdir, open, readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
var DEFAULT_MAX_BYTES = 16 * 1024;
var DEFAULT_MAX_LINES = 400;
var BYTE_RESERVE = 512;
var LINE_RESERVE = 2;
var EXCERPT_CHARS = 500;
var OMISSION_MARK = "[...]";
function sha256Hex(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}
function lineCount(text) {
  const split = text.split("\n");
  if (split.length > 1 && split[split.length - 1] === "") split.pop();
  return split.length;
}
function wholeLinesAtStart(text, limit) {
  const clipped = text.length <= limit ? text : text.slice(0, limit);
  const lastNewline = clipped.lastIndexOf("\n");
  return lastNewline === -1 ? clipped : clipped.slice(0, lastNewline + 1);
}
function wholeLinesAtEnd(text, limit) {
  const clipped = text.length <= limit ? text : text.slice(text.length - limit);
  const newline = clipped.indexOf("\n");
  const wholeLines = newline === -1 ? clipped : clipped.slice(newline + 1);
  return wholeLines.replace(/\n$/, "");
}
function excerpt(text, maxChars = EXCERPT_CHARS) {
  const trimmed = text.replace(/\s+$/, "");
  if (trimmed.length <= maxChars * 2) return trimmed;
  return `${wholeLinesAtStart(trimmed, maxChars)}
${OMISSION_MARK}
${wholeLinesAtEnd(trimmed, maxChars)}`;
}
async function ensureStored(rootDir, taskId, turnIndex, text) {
  const bytes = Buffer.from(text, "utf8");
  const sha256 = sha256Hex(text);
  const id = `ans_${sha256.slice(0, 12)}`;
  const dir = path.join(rootDir, "answers");
  const filePath = path.join(dir, `${taskId}-turn${turnIndex}.md`);
  await mkdir(dir, { recursive: true, mode: 448 });
  const existing = await writeExclusive(filePath, bytes);
  if (existing) {
    if (!existing.equals(bytes)) {
      throw new Error(`answer archive conflict at ${filePath}: stored content differs from the answer being archived`);
    }
    return { id, filePath, bytes: bytes.byteLength, lines: lineCount(text), sha256 };
  }
  await chmodBestEffort(filePath);
  return { id, filePath, bytes: bytes.byteLength, lines: lineCount(text), sha256 };
}
async function writeExclusive(filePath, bytes) {
  let handle;
  try {
    handle = await open(filePath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 384);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    return readFile(filePath);
  }
  try {
    await handle.writeFile(bytes);
  } finally {
    await handle.close();
  }
  return null;
}
async function chmodBestEffort(filePath) {
  try {
    await chmod(filePath, 384);
  } catch {
  }
}
function extractSummary(text) {
  const summary = section(text, "## Summary");
  if (summary === void 0) return void 0;
  if (section(text, "## Details") === void 0) return void 0;
  return summary;
}
function section(text, title) {
  const heading = new RegExp(`^${title}[ \\t]*$(\\r?\\n)?`, "m").exec(text);
  if (!heading) return void 0;
  const rest = text.slice(heading.index + heading[0].length);
  const end = rest.search(/^## /m);
  return (end === -1 ? rest : rest.slice(0, end)).trim();
}
function placeholderFor(meta, opts) {
  const handle = `[answer archived: ${meta.id} | ${meta.bytes} bytes | ${meta.lines} lines | sha256:${meta.sha256.slice(0, 8)} | recall: external_agent_status({taskId: "${meta.taskId}", offset})]`;
  const summary = opts?.summary?.trim();
  if (summary) return `${handle}
${summary}`;
  return meta.text ? `${handle}
${excerpt(meta.text)}` : handle;
}
async function readChunk(filePath, offset, limits = {}) {
  let start = Number.isFinite(offset) && offset > 0 ? Math.floor(offset) : 0;
  const maxBytes = limits.maxBytes ?? DEFAULT_MAX_BYTES - BYTE_RESERVE;
  const maxLines = limits.maxLines ?? DEFAULT_MAX_LINES - LINE_RESERVE;
  const buffer = await readFile(filePath);
  if (start >= buffer.byteLength) return { text: "", bytes: 0, lines: 0, nextOffset: buffer.byteLength, eof: true };
  while (start < buffer.byteLength && (buffer[start] & 192) === 128) start += 1;
  if (start >= buffer.byteLength) return { text: "", bytes: 0, lines: 0, nextOffset: buffer.byteLength, eof: true };
  const byteBudget = Math.min(Math.max(maxBytes, 1), buffer.byteLength - start);
  let cut = clampToCharacter(buffer, start + byteBudget);
  if (cut <= start) cut = charEnd(buffer, start);
  const text = buffer.toString("utf8", start, cut);
  const completeLines = lineCount(text);
  if (completeLines > maxLines) {
    const allowed = Math.max(1, maxLines);
    let newlines = 0;
    let end = -1;
    for (let index = 0; index < text.length; index += 1) {
      if (text[index] !== "\n") continue;
      newlines += 1;
      if (newlines === allowed) {
        end = index + 1;
        break;
      }
    }
    if (end !== -1) {
      const page = text.slice(0, end);
      const bytes = Buffer.byteLength(page, "utf8");
      return { text: page, bytes, lines: lineCount(page), nextOffset: start + bytes, eof: start + bytes >= buffer.byteLength };
    }
  }
  cut = start + Buffer.byteLength(text, "utf8");
  return { text, bytes: cut - start, lines: completeLines, nextOffset: cut, eof: cut >= buffer.byteLength };
}
function clampToCharacter(buffer, position) {
  let index = Math.min(position, buffer.byteLength);
  if (index >= buffer.byteLength) return buffer.byteLength;
  if ((buffer[index] & 192) !== 128) return index;
  while (index > 0 && (buffer[index] & 192) === 128) index -= 1;
  return index;
}
function charEnd(buffer, position) {
  let index = position + 1;
  while (index < buffer.byteLength && (buffer[index] & 192) === 128) index += 1;
  return index;
}

// src/keep-awake.ts
import { spawn } from "node:child_process";
function keepAwakeWhileRunning(pid, platform = process.platform) {
  if (platform !== "darwin" || !pid) return;
  try {
    const child = spawn("caffeinate", ["-i", "-w", String(pid)], { stdio: "ignore" });
    child.on("error", () => {
    });
    child.unref();
  } catch {
  }
}

// src/model-resolve.ts
var DEFAULT_MAX_LIST = 8;
var SMALL_CATALOG_LIMIT = 10;
function normalizeSep(text) {
  return text.trim().toLowerCase().replace(/[\s_-]+/g, "-").replace(/\/+/g, "/");
}
function tailSegment(text) {
  const idx = text.lastIndexOf("/");
  return idx === -1 ? text : text.slice(idx + 1);
}
function searchableText(choice) {
  const parts = [choice.provider, choice.id, choice.name, choice.label].filter(
    (part) => typeof part === "string" && part.length > 0
  );
  const joined = parts.join(" ");
  return {
    rawLower: joined.toLowerCase(),
    sepNorm: joined.trim().toLowerCase().replace(/[\s/_.-]+/g, "-")
  };
}
function tokenizeQuery(query) {
  return query.trim().toLowerCase().split(/[\s/_-]+/).filter((token) => token.length > 0);
}
function tokenMatches(token, text) {
  if (text.rawLower.includes(token)) return true;
  const dotNorm = token.replace(/\.+/g, "-");
  return dotNorm.length > 0 && text.sepNorm.includes(dotNorm);
}
function tier0Matches(query, choices) {
  const byValue = choices.filter((choice) => choice.value === query);
  if (byValue.length > 0) return byValue;
  return choices.filter((choice) => {
    if (choice.label === query) return true;
    if (choice.id === query || choice.name === query) return true;
    if (choice.provider && choice.name && `${choice.provider}/${choice.name}` === query) return true;
    if (choice.provider && choice.id && `${choice.provider}/${choice.id}` === query) return true;
    return false;
  });
}
function tier1Candidates(choice) {
  const raw = [
    choice.label,
    choice.id,
    choice.name,
    choice.provider && choice.name ? `${choice.provider}/${choice.name}` : void 0,
    choice.provider && choice.id ? `${choice.provider}/${choice.id}` : void 0
  ].filter((item) => typeof item === "string" && item.length > 0);
  const out = /* @__PURE__ */ new Set();
  for (const item of raw) {
    const norm = normalizeSep(item);
    if (!norm) continue;
    out.add(norm);
    const tail = tailSegment(norm);
    if (tail) out.add(tail);
  }
  return [...out];
}
function tier1Matches(query, choices) {
  const normQuery = normalizeSep(query);
  if (!normQuery) return [];
  return choices.filter((choice) => tier1Candidates(choice).includes(normQuery));
}
function tier2Matches(query, choices) {
  const tokens = tokenizeQuery(query);
  if (tokens.length === 0) return [];
  return choices.filter((choice) => {
    const text = searchableText(choice);
    return tokens.every((token) => tokenMatches(token, text));
  });
}
function bigramScore(a, b) {
  if (a.length < 2 || b.length < 2) return a && b && b.includes(a) ? 1 : 0;
  const counts = /* @__PURE__ */ new Map();
  for (let i = 0; i < a.length - 1; i++) {
    const bg = a.slice(i, i + 2);
    counts.set(bg, (counts.get(bg) ?? 0) + 1);
  }
  let overlap = 0;
  for (let i = 0; i < b.length - 1; i++) {
    const bg = b.slice(i, i + 2);
    const n = counts.get(bg) ?? 0;
    if (n > 0) {
      overlap += 1;
      counts.set(bg, n - 1);
    }
  }
  return 2 * overlap / (a.length - 1 + (b.length - 1));
}
function rankSuggestions(query, choices, limit = DEFAULT_MAX_LIST) {
  if (choices.length <= SMALL_CATALOG_LIMIT) return [...choices];
  const tokens = tokenizeQuery(query);
  const normQuery = normalizeSep(query);
  const scored = choices.map((choice, index) => {
    const text = searchableText(choice);
    let tokenHits = 0;
    for (const token of tokens) {
      if (tokenMatches(token, text)) tokenHits += 1;
    }
    const normLabel = normalizeSep(choice.label);
    const normTail = tailSegment(normLabel);
    const sim = Math.max(bigramScore(normQuery, normLabel), bigramScore(normQuery, normTail));
    return { choice, index, score: tokenHits * 2 + sim };
  });
  scored.sort((left, right) => right.score - left.score || left.index - right.index);
  return scored.slice(0, limit).map((entry) => entry.choice);
}
function resolveModel(query, choices) {
  const trimmed = query.trim();
  if (!trimmed || choices.length === 0) {
    return {
      ok: false,
      kind: "not-found",
      query,
      suggestions: rankSuggestions(query, choices)
    };
  }
  const t0 = tier0Matches(trimmed, choices);
  if (t0.length === 1) return { ok: true, choice: t0[0], exact: true };
  if (t0.length > 1) return { ok: false, kind: "ambiguous", query, matches: t0 };
  const t1 = tier1Matches(trimmed, choices);
  if (t1.length === 1) return { ok: true, choice: t1[0], exact: false };
  if (t1.length > 1) return { ok: false, kind: "ambiguous", query, matches: t1 };
  const t2 = tier2Matches(trimmed, choices);
  if (t2.length === 1) return { ok: true, choice: t2[0], exact: false };
  if (t2.length > 1) return { ok: false, kind: "ambiguous", query, matches: t2 };
  return {
    ok: false,
    kind: "not-found",
    query,
    suggestions: rankSuggestions(trimmed, choices)
  };
}
function formatCandidateList(candidates2, maxList = DEFAULT_MAX_LIST) {
  const shown = candidates2.slice(0, maxList).map((choice) => choice.label);
  const remaining = candidates2.length - shown.length;
  return remaining > 0 ? `${shown.join(", ")}, +${remaining} more` : shown.join(", ");
}
function formatModelResolveError(result, opts) {
  const maxList = opts.maxList ?? DEFAULT_MAX_LIST;
  if (result.kind === "ambiguous") {
    return `model "${result.query}" for ${opts.agent} is ambiguous (${result.matches.length} matches: ${formatCandidateList(result.matches, maxList)}); specify provider/id`;
  }
  if (opts.totalChoices === 0 || result.suggestions.length === 0) {
    return `model "${result.query}" not found for ${opts.agent} (no models available)`;
  }
  const label = opts.totalChoices <= SMALL_CATALOG_LIMIT ? "available" : "closest";
  return `model "${result.query}" not found for ${opts.agent}; ${label}: ${formatCandidateList(result.suggestions, maxList)}`;
}

// src/drivers/base.ts
import { spawn as spawn2 } from "node:child_process";
var MAX_STDERR_CHARS2 = 8e3;
var HANDSHAKE_TIMEOUT_MS = 3e4;
var COMMAND_TIMEOUT_MS = 2e4;
var MAX_THOUGHT_CHARS = 1500;
var StdioProcess = class {
  proc = null;
  spawnArgv = [];
  buffer = "";
  stderrText = "";
  exited = false;
  exitCode = null;
  spawnErrorMessage;
  exitCbs = [];
  get argv() {
    return [...this.spawnArgv];
  }
  get stderr() {
    return this.stderrText;
  }
  get alive() {
    return !this.exited && this.proc !== null && this.exitCode === null;
  }
  get spawnError() {
    return this.spawnErrorMessage;
  }
  /**
   * `extraEnv` is merged OVER process.env, never a replacement: a dialect
   * contributes what its CLI needs (dsh: DSH_PERMISSION_MODE) without taking
   * away the environment the process has to run in at all. An `undefined`
   * value DELETES that key from the child's environment (dsh: an inherited
   * DSH_HOME must not reach the process, or it would resolve a different home
   * than the provisioned one).
   */
  spawnProcess(executable, argv, cwd, extraEnv) {
    this.spawnArgv = argv;
    const proc = spawn2(executable, argv, {
      cwd,
      // stdin is a live protocol channel here, not the "ignore" of the one-shot path.
      stdio: ["pipe", "pipe", "pipe"],
      env: extraEnv ? mergeSpawnEnv(process.env, extraEnv) : process.env
    });
    this.proc = proc;
    keepAwakeWhileRunning(proc.pid);
    proc.stdout?.setEncoding("utf8");
    proc.stdout?.on("data", (chunk) => {
      this.buffer += chunk;
      const lines = this.buffer.split("\n");
      this.buffer = lines.pop() ?? "";
      for (const raw of lines) {
        const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
        if (!line.trim()) continue;
        try {
          this.handleLine(line);
        } catch {
        }
      }
    });
    proc.stderr?.setEncoding("utf8");
    proc.stderr?.on("data", (chunk) => {
      if (this.stderrText.length < MAX_STDERR_CHARS2) this.stderrText += chunk;
    });
    proc.stdin?.on("error", (err) => {
      this.spawnErrorMessage = `stdin: ${err.message}`;
      this.kill();
      this.finishExit(null);
    });
    proc.on("error", (err) => {
      this.spawnErrorMessage = err.message;
      this.finishExit(this.exitCode);
    });
    proc.on("close", (code) => {
      const tail = this.buffer.trim();
      this.buffer = "";
      if (tail) {
        try {
          this.handleLine(tail);
        } catch {
        }
      }
      this.finishExit(code);
    });
  }
  finishExit(code) {
    if (this.exited) return;
    this.exited = true;
    this.exitCode = code;
    this.onProcessExit();
    for (const cb of this.exitCbs) cb(code);
  }
  onExit(cb) {
    this.exitCbs.push(cb);
    if (this.exited) cb(this.exitCode);
  }
  kill() {
    const proc = this.proc;
    if (!proc || this.exited) return;
    try {
      proc.kill("SIGTERM");
    } catch {
    }
    setTimeout(() => {
      if (proc.exitCode === null && proc.signalCode === null) {
        try {
          proc.kill("SIGKILL");
        } catch {
        }
      }
    }, 3e3).unref?.();
  }
  writeLine(obj) {
    const stdin = this.proc?.stdin;
    if (!stdin || !this.alive) return;
    try {
      stdin.write(`${JSON.stringify(obj)}
`);
    } catch {
    }
  }
  /** Called once when the process goes away; drivers reject pending waiters here. */
  onProcessExit() {
  }
};
function errorDataDetails(data) {
  if (typeof data === "string") return data.slice(0, 500);
  if (!data || typeof data !== "object") return "";
  const details = data.details;
  if (typeof details === "string") return details.trim().slice(0, 500);
  if (details === void 0 || details === null) return "";
  try {
    const encoded = JSON.stringify(details);
    return encoded && encoded !== "{}" ? encoded.slice(0, 500) : "";
  } catch {
    return "";
  }
}
var JsonRpcConnection = class extends StdioProcess {
  nextId = 1;
  pending = /* @__PURE__ */ new Map();
  notificationCbs = [];
  requestCbs = [];
  onNotification(cb) {
    this.notificationCbs.push(cb);
  }
  /** Server -> client requests, e.g. ACP session/request_permission. */
  onRequest(cb) {
    this.requestCbs.push(cb);
  }
  /** timeoutMs <= 0 waits forever: a turn can legitimately run for hours. */
  request(method, params, timeoutMs = COMMAND_TIMEOUT_MS) {
    return this.enqueue(method, params, timeoutMs).promise;
  }
  /** Same as request, but exposes the id so a stale response can be ignored. */
  enqueue(method, params, timeoutMs) {
    const id = this.nextId++;
    const message = { jsonrpc: "2.0", id, method };
    if (params !== void 0) message.params = params;
    const failNow = (reject) => {
      reject(new Error(`${method}: ${this.spawnError ?? "session process is gone"}`));
    };
    const promise = new Promise((resolve4, reject) => {
      if (!this.alive && this.spawnError) return failNow(reject);
      const entry = { resolve: resolve4, reject, method };
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`${method}: timed out after ${Math.round(timeoutMs / 1e3)}s`));
        }, timeoutMs);
      }
      this.pending.set(id, entry);
      this.writeLine(message);
    });
    return { id, promise };
  }
  notify(method, params) {
    const message = { jsonrpc: "2.0", method };
    if (params !== void 0) message.params = params;
    this.writeLine(message);
  }
  respond(id, result) {
    this.writeLine({ jsonrpc: "2.0", id, result });
  }
  respondError(id, message, code = -32601) {
    this.writeLine({ jsonrpc: "2.0", id, error: { code, message } });
  }
  onProcessExit() {
    for (const [id, entry] of this.pending) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(new Error(`${entry.method}: session process exited`));
      this.pending.delete(id);
    }
  }
  handleLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;
    if (typeof msg.method === "string") {
      if (typeof msg.id === "number" || typeof msg.id === "string") {
        for (const cb of this.requestCbs) cb(msg);
        return;
      }
      for (const cb of this.notificationCbs) cb(msg.method, msg.params);
      return;
    }
    if (typeof msg.id === "number" && this.pending.has(msg.id)) {
      const entry = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (entry.timer) clearTimeout(entry.timer);
      if (msg.error) {
        const detail = typeof msg.error.message === "string" ? msg.error.message : JSON.stringify(msg.error);
        const hidden = errorDataDetails(msg.error.data);
        entry.reject(new Error(`${entry.method}: ${detail}${hidden ? ` \u2014 ${hidden}` : ""}`));
      } else {
        entry.resolve(msg.result);
      }
    }
  }
};
var BaseSessionDriver = class extends JsonRpcConnection {
  eventCbs = [];
  turnEndCbs = [];
  active = false;
  onEvent(cb) {
    this.eventCbs.push(cb);
  }
  onTurnEnd(cb) {
    this.turnEndCbs.push(cb);
  }
  emit(event) {
    if (!event?.text) return;
    for (const cb of this.eventCbs) cb(event);
  }
  /** Idempotent: only the first settle of a turn notifies. */
  settle(outcome) {
    if (!this.active) return;
    this.active = false;
    for (const cb of this.turnEndCbs) cb(outcome);
  }
  markActive() {
    this.active = true;
  }
  async steer(message) {
    if (!this.active) return { accepted: false, reason: "no turn is currently running" };
    return this.sendSteer(message);
  }
};

// src/drivers/pi-rpc.ts
var PI_EXTENSION_PROMPT_TIMEOUT_MS = 12e4;
function contextTokensOf(usage) {
  if (!usage || typeof usage !== "object") return void 0;
  if (typeof usage.totalTokens === "number" && usage.totalTokens > 0) return usage.totalTokens;
  const sum = (usage.input ?? 0) + (usage.output ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
  return sum > 0 ? sum : void 0;
}
var PiRpcDriver = class extends StdioProcess {
  cwdForwardedToCli = false;
  eventCbs = [];
  turnEndCbs = [];
  waiters = /* @__PURE__ */ new Map();
  commandSeq = 0;
  active = false;
  cancelRequested = false;
  runSeq = 0;
  modelSeen;
  contextWindowSeen;
  contextTokensSeen;
  compacting = false;
  lastStopReason;
  lastErrorMessage;
  get currentModel() {
    return this.modelSeen;
  }
  get contextWindow() {
    return this.contextWindowSeen;
  }
  get contextTokens() {
    return this.contextTokensSeen;
  }
  get isCompacting() {
    return this.compacting;
  }
  onEvent(cb) {
    this.eventCbs.push(cb);
  }
  onTurnEnd(cb) {
    this.turnEndCbs.push(cb);
  }
  buildArgv(input) {
    const argv = ["--mode", "rpc", "--no-session", ...piExtensionFlags(input)];
    if (input.mode === "readonly") argv.push("--tools", "read,grep,find,ls");
    if (input.model) argv.push("--model", input.model);
    if (input.effort) argv.push("--thinking", input.effort);
    return argv;
  }
  async start(input) {
    this.spawnProcess(ADAPTERS.pi.bin, this.buildArgv(input), input.cwd);
    const state = await this.command({ type: "get_state" }, 5e3).catch(() => void 0);
    if (state?.success) this.applyState(state.data);
    if (input.effort && state?.success && typeof state.data?.thinkingLevel === "string" && state.data.thinkingLevel !== input.effort) {
      this.emitEvent({
        kind: "warning",
        text: `pi clamped thinking effort "${input.effort}" to "${state.data.thinkingLevel}" for the resolved model`
      });
    }
    if (!this.alive || this.cancelRequested) {
      throw new Error(
        this.cancelRequested ? this.spawnError ?? "pi rpc session cancelled before the prompt could be sent" : this.processExitError("pi rpc session closed before the prompt could be sent")
      );
    }
    this.cancelRequested = false;
    this.lastStopReason = void 0;
    this.lastErrorMessage = void 0;
    this.markActive();
    const runSeqBefore = this.runSeq;
    const extensionsEnabled = input.noExtensions === false || (input.extensions?.length ?? 0) > 0;
    const res = await this.command(
      { type: "prompt", message: input.task },
      extensionsEnabled ? PI_EXTENSION_PROMPT_TIMEOUT_MS : COMMAND_TIMEOUT_MS
    );
    if (!res.success || res.data?.disposition === "handled") {
      if (this.runSeq === runSeqBefore) this.active = false;
      if (!res.success) {
        throw new Error(`pi rpc rejected the prompt: ${res.error ?? this.processExitError("unknown error")}`);
      }
      throw new Error("pi rpc handled the prompt as a command/input-hook without running a model turn");
    }
  }
  async followUp(message) {
    const wasActive = this.active;
    const runSeqBefore = this.runSeq;
    this.cancelRequested = false;
    this.lastStopReason = void 0;
    this.lastErrorMessage = void 0;
    this.markActive();
    const res = await this.command({ type: "prompt", message, streamingBehavior: "followUp" });
    if (!res.success || res.data?.disposition === "handled") {
      if (this.runSeq === runSeqBefore) this.active = wasActive;
      if (res.data?.disposition === "handled") {
        throw new Error("pi rpc handled the follow-up as a command/input-hook without running a model turn");
      }
      throw new Error(`pi rpc rejected the follow-up: ${res.error ?? this.spawnError ?? "unknown error"}`);
    }
  }
  async steer(message) {
    if (!this.active) return { accepted: false, reason: "no turn is currently running" };
    const res = await this.command({ type: "steer", message });
    if (!res.success) return { accepted: false, reason: res.error ?? "pi rpc rejected the steer" };
    if (res.data?.disposition === "handled") {
      return { accepted: false, reason: "pi input handler consumed the steer without queueing it" };
    }
    return { accepted: true, note: "queued for the next step boundary" };
  }
  async cancel() {
    if (!this.alive) return;
    this.cancelRequested = true;
    await this.command({ type: "clear_queue" }, 5e3).catch(() => void 0);
    await this.command({ type: "abort" }, 5e3).catch(() => void 0);
  }
  markActive() {
    this.active = true;
  }
  settle(outcome) {
    if (!this.active) return;
    this.active = false;
    this.cancelRequested = false;
    for (const cb of this.turnEndCbs) cb(outcome);
  }
  command(cmd, timeoutMs = COMMAND_TIMEOUT_MS) {
    const id = `c${++this.commandSeq}`;
    return new Promise((resolve4) => {
      if (!this.alive) {
        resolve4({ success: false, error: this.spawnError ?? "session process is not running" });
        return;
      }
      const timer = setTimeout(() => {
        this.waiters.delete(id);
        resolve4({ success: false, error: `timed out after ${Math.round(timeoutMs / 1e3)}s` });
      }, timeoutMs);
      timer.unref?.();
      this.waiters.set(id, { resolve: resolve4, timer });
      this.writeLine({ ...cmd, id });
    });
  }
  applyState(data) {
    if (!data || typeof data !== "object") return;
    const model = data.model;
    if (model && typeof model === "object") {
      if (typeof model.provider === "string" && model.provider && typeof model.id === "string" && model.id) {
        this.modelSeen = `${model.provider}/${model.id}`;
      } else if (typeof model.id === "string" && model.id) {
        this.modelSeen = model.id;
      }
      if (typeof model.contextWindow === "number" && model.contextWindow > 0) {
        this.contextWindowSeen = model.contextWindow;
      }
    }
  }
  observeAssistant(message) {
    if (!message || typeof message !== "object") return;
    if (typeof message.provider === "string" && message.provider && typeof message.model === "string" && message.model) {
      this.modelSeen = `${message.provider}/${message.model}`;
    } else if (typeof message.model === "string" && message.model) {
      this.modelSeen = message.model;
    }
    if (typeof message.stopReason === "string") this.lastStopReason = message.stopReason;
    if (typeof message.errorMessage === "string") this.lastErrorMessage = message.errorMessage;
    if (message.stopReason !== "error" && message.stopReason !== "aborted") {
      const tokens = contextTokensOf(message.usage);
      if (tokens !== void 0) this.contextTokensSeen = tokens;
    }
  }
  /** Prefer spawnError, then the most informative stderr line (skipping warnings/hints), over generic exit strings. */
  processExitError(fallback) {
    if (this.spawnError) return this.spawnError;
    return piStderrErrorLine(this.stderr) || fallback;
  }
  onProcessExit() {
    for (const [id, waiter] of this.waiters) {
      clearTimeout(waiter.timer);
      waiter.resolve({ success: false, error: this.processExitError("session process exited") });
      this.waiters.delete(id);
    }
    this.compacting = false;
    this.settle({ status: "failed", error: this.processExitError("pi rpc process exited before the turn ended") });
  }
  handleLine(line) {
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      return;
    }
    if (!obj || typeof obj !== "object") return;
    if (obj.type === "extension_ui_request") {
      if (typeof obj.id === "string" && (obj.method === "select" || obj.method === "confirm" || obj.method === "input" || obj.method === "editor")) {
        this.writeLine({ type: "extension_ui_response", id: obj.id, cancelled: true });
      }
      return;
    }
    if (obj.type === "extension_error") {
      const extensionPath = typeof obj.extensionPath === "string" && obj.extensionPath ? obj.extensionPath : "(unknown extension)";
      const eventName = typeof obj.event === "string" && obj.event ? ` ${obj.event}` : "";
      const detail = typeof obj.error === "string" ? obj.error : obj.error === void 0 ? "unknown error" : (() => {
        try {
          return JSON.stringify(obj.error);
        } catch {
          return String(obj.error);
        }
      })();
      this.emitEvent({ kind: "warning", text: `pi extension_error (${extensionPath}${eventName}): ${detail}` });
      return;
    }
    if (obj.type === "response") {
      const id = typeof obj.id === "string" ? obj.id : void 0;
      const waiter = id ? this.waiters.get(id) : void 0;
      if (!waiter) return;
      this.waiters.delete(id);
      clearTimeout(waiter.timer);
      waiter.resolve({ success: obj.success === true, error: typeof obj.error === "string" ? obj.error : void 0, data: obj.data });
      return;
    }
    if (obj.type === "agent_start") this.runSeq += 1;
    if (obj.type === "agent_start" || obj.type === "turn_start") {
      this.lastStopReason = void 0;
      this.lastErrorMessage = void 0;
      this.markActive();
    }
    if (obj.type === "compaction_start") this.compacting = true;
    if (obj.type === "compaction_end") this.compacting = false;
    if ((obj.type === "message_end" || obj.type === "turn_end") && obj.message?.role === "assistant") {
      this.observeAssistant(obj.message);
    }
    if (obj.type === "agent_settled") {
      this.compacting = false;
      const aborted = this.cancelRequested || obj.aborted === true || this.lastStopReason === "aborted";
      const failed = !aborted && this.lastStopReason === "error";
      if (failed) {
        this.emitEvent({
          kind: "error",
          text: (this.lastErrorMessage || "pi assistant response stopped with error").slice(0, 500)
        });
      }
      this.settle(
        aborted ? { status: "cancelled" } : failed ? { status: "failed", error: this.lastErrorMessage || "pi assistant response stopped with error" } : { status: "done" }
      );
      if (this.alive) {
        void this.command({ type: "get_state" }, 5e3).then((res) => {
          if (this.alive && res.success) this.applyState(res.data);
        }).catch(() => void 0);
      }
      return;
    }
    if (obj.type === "message_end" && obj.message?.role === "assistant" && obj.message?.stopReason === "error") return;
    if (obj.type === "auto_retry_end" && obj.success === false) return;
    const event = ADAPTERS.pi.parseEvent(line);
    if (event) this.emitEvent(event);
  }
  emitEvent(event) {
    for (const cb of this.eventCbs) cb(event);
  }
};

// src/drivers/codex-app-server.ts
var CODEX_SUBCOMMAND = "app-server";
var CODEX_METHODS = {
  initialize: "initialize",
  initialized: "initialized",
  threadStart: "thread/start",
  modelList: "model/list",
  turnStart: "turn/start",
  turnSteer: "turn/steer",
  turnInterrupt: "turn/interrupt"
};
var MAX_SETTLED_TURN_IDS = 256;
var CodexAppServerDriver = class extends BaseSessionDriver {
  cwdForwardedToCli = true;
  threadId;
  currentTurnId;
  settledTurnIds = /* @__PURE__ */ new Set();
  effort;
  agentId = "codex";
  modelSeen;
  contextWindowSeen;
  contextTokensSeen;
  get currentModel() {
    return this.modelSeen;
  }
  get contextWindow() {
    return this.contextWindowSeen;
  }
  get contextTokens() {
    return this.contextTokensSeen;
  }
  buildArgv() {
    return [CODEX_SUBCOMMAND];
  }
  async start(input) {
    this.effort = input.effort;
    const sandbox = codexSandboxMode(input.mode);
    this.spawnProcess(ADAPTERS[this.agentId].bin, this.buildArgv(), input.cwd);
    this.onNotification((method, params) => this.handleNotification(method, params));
    this.onRequest((msg) => this.handleServerRequest(msg));
    await this.request(
      CODEX_METHODS.initialize,
      {
        clientInfo: { name: "pi-external-agent", version: "1.0" },
        capabilities: { experimentalApi: true }
      },
      HANDSHAKE_TIMEOUT_MS
    );
    this.notify(CODEX_METHODS.initialized);
    const thread = await this.request(
      CODEX_METHODS.threadStart,
      {
        cwd: input.cwd,
        approvalPolicy: "never",
        sandbox,
        ...input.model ? { model: input.model } : {}
      },
      HANDSHAKE_TIMEOUT_MS
    );
    this.threadId = thread?.thread?.id;
    if (!this.threadId) throw new Error(`${this.agentId} app-server returned no thread id`);
    if (typeof thread?.thread?.model === "string" && thread.thread.model) this.modelSeen = thread.thread.model;
    if (input.effort !== void 0) {
      const token = codexEffortToken(input.effort);
      const targetModel = input.model ?? (this.modelSeen || void 0);
      if (targetModel) await this.assertEffortSupported(targetModel, token);
    }
    await this.startTurn(input.task);
  }
  async assertEffortSupported(model, token) {
    let cursor;
    const seenCursors = /* @__PURE__ */ new Set();
    do {
      const res = await this.request(
        CODEX_METHODS.modelList,
        { limit: 100, ...cursor ? { cursor } : {} },
        HANDSHAKE_TIMEOUT_MS
      );
      const models = Array.isArray(res?.data) ? res.data : [];
      const found = models.find((m) => m?.model === model || m?.id === model);
      if (found) {
        const options = Array.isArray(found.supportedReasoningEfforts) ? found.supportedReasoningEfforts : [];
        const supported = options.map((o) => typeof o === "string" ? o : o?.reasoningEffort).filter(Boolean);
        if (!supported.includes(token)) {
          throw new Error(
            `codex model "${found.model ?? model}" does not support reasoning effort "${token}" (advertised: ${supported.join(", ") || "none"}). Pass a supported effort or omit effort.`
          );
        }
        return;
      }
      const next = res?.nextCursor ?? res?.next_cursor;
      if (typeof next !== "string" || !next || seenCursors.has(next)) break;
      seenCursors.add(next);
      cursor = next;
    } while (cursor);
    throw new Error(
      `codex model/list did not advertise model "${model}"; cannot verify reasoning effort "${token}" before turn/start. Pass a model advertised by model/list or omit effort.`
    );
  }
  handleServerRequest(msg) {
    switch (msg.method) {
      case "item/commandExecution/requestApproval":
      case "item/fileChange/requestApproval":
        this.respond(msg.id, { decision: "decline" });
        return;
      case "execCommandApproval":
      case "applyPatchApproval":
        this.respond(msg.id, { decision: { denied: { rejection: "approvals are disabled for this session" } } });
        return;
      case "item/permissions/requestApproval":
        this.respond(msg.id, { permissions: {}, scope: "turn" });
        return;
      case "item/tool/requestUserInput":
        this.respond(msg.id, { answers: {} });
        return;
      case "mcpServer/elicitation/request":
        this.respond(msg.id, { action: "decline" });
        return;
      default:
        this.respondError(msg.id, `unsupported client request: ${msg.method}`, -32601);
        return;
    }
  }
  async followUp(message) {
    if (!this.threadId) throw new Error(`no ${this.agentId} thread to continue`);
    await this.startTurn(message);
  }
  async cancel() {
    if (!this.threadId || !this.currentTurnId || !this.alive) return;
    await this.request(CODEX_METHODS.turnInterrupt, { threadId: this.threadId, turnId: this.currentTurnId }, 5e3).catch(() => void 0);
  }
  async sendSteer(message) {
    if (!this.threadId || !this.currentTurnId) return { accepted: false, reason: `no active ${this.agentId} turn to steer` };
    const turnId = this.currentTurnId;
    try {
      const res = await this.request(
        CODEX_METHODS.turnSteer,
        {
          threadId: this.threadId,
          expectedTurnId: turnId,
          input: [{ type: "text", text: message }]
        },
        COMMAND_TIMEOUT_MS
      );
      return { accepted: true, note: `accepted for turn ${this.currentTurnId ?? turnId}` };
    } catch (err) {
      return { accepted: false, reason: err instanceof Error ? err.message : String(err) };
    }
  }
  async startTurn(text) {
    this.currentTurnId = void 0;
    this.markActive();
    const res = await this.request(
      CODEX_METHODS.turnStart,
      {
        threadId: this.threadId,
        input: [{ type: "text", text }],
        ...this.effort !== void 0 ? { effort: codexEffortToken(this.effort) } : {}
      },
      COMMAND_TIMEOUT_MS
    );
    const id = res?.turn?.id;
    if (this.active && (typeof id !== "string" || !this.settledTurnIds.has(id))) this.currentTurnId = id;
  }
  rememberSettledTurn(id) {
    if (!id) return;
    this.settledTurnIds.add(id);
    if (this.settledTurnIds.size > MAX_SETTLED_TURN_IDS) {
      const oldest = this.settledTurnIds.values().next().value;
      if (oldest !== void 0) this.settledTurnIds.delete(oldest);
    }
  }
  handleNotification(method, params) {
    if (params?.threadId && this.threadId && params.threadId !== this.threadId) return;
    switch (method) {
      case "turn/started": {
        const id = params?.turn?.id;
        if (id && this.settledTurnIds.has(id)) return;
        if (this.active) {
          if (id) this.currentTurnId = id;
        } else if (!id || !this.currentTurnId) {
          this.currentTurnId = id ?? this.currentTurnId;
          this.markActive();
        }
        return;
      }
      case "thread/started": {
        const model = params?.thread?.model;
        if (typeof model === "string" && model) this.modelSeen = model;
        return;
      }
      case "thread/tokenUsage/updated": {
        const usage = params?.tokenUsage;
        const lastTokens = usage?.last?.totalTokens;
        if (typeof lastTokens === "number" && lastTokens > 0) this.contextTokensSeen = lastTokens;
        const modelWindow = usage?.modelContextWindow;
        if (typeof modelWindow === "number" && modelWindow > 0) this.contextWindowSeen = modelWindow;
        return;
      }
      case "turn/completed": {
        const turn = params?.turn;
        const id = turn?.id;
        const status = turn?.status;
        if (id && this.settledTurnIds.has(id)) return;
        if (status === "inProgress") return;
        if (id && this.currentTurnId && id !== this.currentTurnId) return;
        this.rememberSettledTurn(id);
        this.currentTurnId = void 0;
        if (status === "completed") {
          this.settle({ status: "done" });
        } else if (status === "interrupted") {
          this.settle({ status: "cancelled", error: turn?.error?.message });
        } else if (status === "failed") {
          const message = turn?.error?.message ?? `${this.agentId} turn failed`;
          const details = typeof turn?.error?.additionalDetails === "string" ? turn.error.additionalDetails.trim() : "";
          this.settle({ status: "failed", error: details ? `${message} \u2014 ${details}` : message });
        } else {
          this.settle({ status: "failed", error: `codex turn ended with unrecognized status ${JSON.stringify(status)}` });
        }
        return;
      }
      case "item/completed":
        this.emit(codexItemEvent(params?.item));
        return;
      case "error": {
        const message = params?.error?.message ?? params?.message;
        this.emit(message ? { kind: params?.willRetry === true ? "warning" : "error", text: String(message).slice(0, 500) } : null);
        return;
      }
      case "warning":
      case "configWarning": {
        const text = params?.message ?? params?.summary ?? params?.warning?.message ?? params?.text;
        if (!text) return;
        const details = typeof params?.details === "string" && params.details ? ` \u2014 ${params.details}` : "";
        this.emit({ kind: "warning", text: `${String(text)}${details}`.slice(0, 500) });
        return;
      }
      default:
        return;
    }
  }
};
function codexItemEvent(item) {
  if (!item) return null;
  switch (item.type) {
    case "agentMessage":
      return typeof item.text === "string" && item.text ? { kind: "message", text: item.text } : null;
    case "reasoning": {
      const parts = [];
      if (Array.isArray(item.summary)) parts.push(...item.summary.filter((s) => typeof s === "string" && s));
      if (Array.isArray(item.content)) parts.push(...item.content.filter((s) => typeof s === "string" && s));
      const text = parts.join("\n");
      return text ? { kind: "reasoning", text: text.slice(0, MAX_THOUGHT_CHARS) } : null;
    }
    case "commandExecution":
      return { kind: "tool", text: `$ ${String(item.command ?? "")}`.trim().slice(0, 200) };
    case "fileChange": {
      const paths = Array.isArray(item.changes) ? item.changes.map((c) => c?.path).filter(Boolean).join(", ") : "";
      return { kind: "tool", text: `edit ${paths}`.trim().slice(0, 200) };
    }
    case "mcpToolCall":
      return { kind: "tool", text: `mcp ${[item.server, item.tool].filter(Boolean).join("/")}`.slice(0, 200) };
    case "webSearch":
      return { kind: "tool", text: `webSearch ${String(item.query ?? "")}`.trim().slice(0, 200) };
    case "collabAgentToolCall":
      return { kind: "tool", text: `collab ${String(item.tool ?? item.prompt ?? "")}`.trim().slice(0, 200) };
    default:
      return null;
  }
}

// src/drivers/acp.ts
var DEFAULT_ACP_ARGV = ["--acp"];
var ACP_METHODS = {
  initialize: "initialize",
  sessionNew: "session/new",
  sessionSetMode: "session/set_mode",
  sessionPrompt: "session/prompt",
  sessionCancel: "session/cancel",
  sessionSetConfigOption: "session/set_config_option",
  sessionSteer: "session/steer",
  requestPermission: "session/request_permission"
};
function extractMetaError(meta) {
  if (!meta || typeof meta !== "object") return void 0;
  const record = meta;
  const raw = record["codebuddy.ai/errorMessage"] ?? record.errorMessage ?? record.error;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const inner = raw.message;
    return typeof inner === "string" && inner.trim() ? inner.slice(0, 500) : void 0;
  }
  if (typeof raw !== "string" || !raw.trim()) return void 0;
  try {
    const inner = JSON.parse(raw);
    if (inner && typeof inner === "object" && !Array.isArray(inner)) {
      const message = inner.message;
      if (typeof message === "string" && message.trim()) return message.slice(0, 500);
      return void 0;
    }
    if (typeof inner === "string" && inner.trim()) return inner.slice(0, 500);
    return raw.slice(0, 500);
  } catch {
  }
  return raw.slice(0, 500);
}
function acpModelDisplayLabel(option, currentValue) {
  const visit = (raw) => {
    if (!Array.isArray(raw)) return void 0;
    for (const entry of raw) {
      if (!entry || typeof entry !== "object") continue;
      const record = entry;
      if (Array.isArray(record.options)) {
        const nested = visit(record.options);
        if (nested) return nested;
        continue;
      }
      const value = record.value ?? record.id;
      if (value === currentValue) {
        return typeof record.name === "string" && record.name ? record.name : currentValue;
      }
    }
    return void 0;
  };
  return visit(option.options ?? option.values) ?? currentValue;
}
var AcpDriver = class extends BaseSessionDriver {
  cwdForwardedToCli = true;
  sessionId;
  steerMethod;
  initResult;
  activePromptId;
  messageBuffer = "";
  thoughtBuffer = "";
  autoPermission = "allow";
  toolCalls = /* @__PURE__ */ new Map();
  dialect;
  modelSeen;
  contextWindowSeen;
  contextTokensSeen;
  get currentModel() {
    return this.modelSeen;
  }
  get contextWindow() {
    return this.contextWindowSeen;
  }
  get contextTokens() {
    return this.contextTokensSeen;
  }
  applyConfigOptions(configOptions) {
    if (!Array.isArray(configOptions)) return;
    const option = configOptions.find(
      (entry) => entry && typeof entry === "object" && (entry.id === "model" || entry.configId === "model" || entry.category === "model")
    );
    const value = option?.currentValue;
    if (typeof value !== "string" || !value) return;
    this.modelSeen = acpModelDisplayLabel(option, value);
  }
  constructor(dialect) {
    super();
    this.dialect = dialect;
  }
  buildArgv(input) {
    return [...this.dialect.acpArgv ?? DEFAULT_ACP_ARGV, ...this.dialect.baseArgv(input)];
  }
  async start(input) {
    this.autoPermission = (this.dialect.failClosedPermissionModes ?? ["readonly"]).includes(input.mode) ? "reject" : "allow";
    const prepared = this.dialect.prepare?.(input);
    this.spawnProcess(ADAPTERS[this.dialect.id].bin, this.buildArgv(input), input.cwd, prepared?.env);
    this.onNotification((method, params) => this.handleNotification(method, params));
    this.onRequest((msg) => this.handleRequest(msg));
    if (prepared?.warning) this.emit({ kind: "warning", text: prepared.warning });
    const init = await this.request(
      ACP_METHODS.initialize,
      {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          ...this.dialect.sessionNotices ? { session: { notices: {} } } : {}
        },
        clientInfo: { name: "pi-external-agent", version: "1.0" }
      },
      HANDSHAKE_TIMEOUT_MS
    );
    this.initResult = init;
    const meta = init?.agentCapabilities?._meta;
    if (meta && typeof meta === "object") {
      for (const value of Object.values(meta)) {
        const method = value?.sessionSteer?.method;
        if (typeof method === "string" && method) {
          this.steerMethod = method;
          break;
        }
      }
    }
    const created = await this.openSession(input);
    this.sessionId = created?.sessionId;
    if (!this.sessionId) throw new Error(`${this.dialect.id} ACP returned no sessionId`);
    this.applyConfigOptions(created?.configOptions);
    const configure = this.dialect.configureSession;
    if (configure) await this.configureSession(configure, input, created);
    this.startPrompt(input.task);
  }
  /**
   * session/new, with the dialect's chance to turn a failure into actionable
   * text: a logged-out kimi answers -32000, and the plumbing that rejects the
   * request carries the message but not the code.
   */
  async openSession(input) {
    try {
      return await this.request(ACP_METHODS.sessionNew, { cwd: input.cwd, mcpServers: [] }, HANDSHAKE_TIMEOUT_MS);
    } catch (err) {
      const failure = err instanceof Error ? err : new Error(String(err));
      const hint = this.dialect.sessionNewHint?.(failure);
      if (hint) throw new Error(hint);
      throw failure;
    }
  }
  /**
   * The configure phase: the one place that settles the session's mode, effort
   * and model — after session/new, before the first prompt, once per session.
   * The dialect performs the wire calls, the driver owns the timing and the
   * fail-closed policy: anything the dialect cannot settle fails the session
   * start, so no prompt is ever sent under a configuration the caller did not
   * ask for.
   */
  async configureSession(configure, input, created) {
    const sessionId = this.sessionId;
    if (!sessionId) throw new Error(`${this.dialect.id} ACP returned no sessionId`);
    const call = async (method, params) => {
      const result = await this.request(method, params, HANDSHAKE_TIMEOUT_MS);
      if (method === ACP_METHODS.sessionSetConfigOption && result && typeof result === "object") {
        this.applyConfigOptions(result.configOptions);
      }
      return result;
    };
    const setMode = async (modeId) => {
      try {
        await call(ACP_METHODS.sessionSetMode, { sessionId, modeId });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (this.dialect.benignModeRejection?.(message, modeId)) return;
        throw err;
      }
    };
    await configure({
      sessionId,
      mode: input.mode,
      model: input.model,
      effort: input.effort,
      configOptions: Array.isArray(created?.configOptions) ? created.configOptions : [],
      setMode,
      call
    });
  }
  async followUp(message) {
    if (!this.sessionId) throw new Error(`no ${this.dialect.id} session to continue`);
    if (this.activePromptId !== void 0) throw new Error("a turn is still running; use external_agent_steer instead");
    this.startPrompt(message);
  }
  async cancel() {
    if (!this.sessionId || !this.alive) return;
    this.notify(ACP_METHODS.sessionCancel, { sessionId: this.sessionId });
  }
  get steerUnavailableReason() {
    if (!this.dialect.steerExtension) return void 0;
    return this.dialect.steerExtension.isSupported(this.initResult) ? void 0 : this.dialect.steerExtension.unsupportedReason;
  }
  async steer(message) {
    if (this.steerUnavailableReason) return { accepted: false, reason: this.steerUnavailableReason };
    return super.steer(message);
  }
  async sendSteer(message) {
    if (!this.sessionId) return { accepted: false, reason: `no ${this.dialect.id} session` };
    if (this.dialect.steerExtension) {
      if (!this.active) return { accepted: false, reason: "no turn is currently running" };
      try {
        const res = await this.request(
          this.dialect.steerExtension.method,
          { sessionId: this.sessionId, prompt: [{ type: "text", text: message }] },
          COMMAND_TIMEOUT_MS
        );
        return this.dialect.steerExtension.parseResponse(res);
      } catch (err) {
        return { accepted: false, reason: err instanceof Error ? err.message : String(err) };
      }
    }
    if (this.dialect.steerRpc) {
      try {
        const res = await this.request(
          this.dialect.steerRpc.method,
          { sessionId: this.sessionId, ...this.dialect.steerRpc.buildParams(message) },
          COMMAND_TIMEOUT_MS
        );
        return this.dialect.steerRpc.parseResponse(res, message);
      } catch (err) {
        return { accepted: false, reason: err instanceof Error ? err.message : String(err) };
      }
    }
    if (this.steerMethod) {
      try {
        const res = await this.request(this.steerMethod, { sessionId: this.sessionId, prompt: [{ type: "text", text: message }] }, COMMAND_TIMEOUT_MS);
        const disposition = res?.disposition;
        if (disposition === "queued_followup") {
          return { accepted: true, note: "queued_followup: the turn had already moved on, so it runs as the next follow-up" };
        }
        return { accepted: true, note: disposition ? `disposition: ${disposition}` : "accepted for the next step boundary" };
      } catch (err) {
        return { accepted: false, reason: err instanceof Error ? err.message : String(err) };
      }
    }
    if (this.dialect.steerViaConcurrentPrompt === false) {
      return {
        accepted: false,
        reason: `${this.dialect.id} has no mid-run steering: a concurrent session/prompt is rejected, and no steer method is advertised`
      };
    }
    void this.request(ACP_METHODS.sessionPrompt, { sessionId: this.sessionId, prompt: [{ type: "text", text: message }] }, 0).catch(() => void 0);
    return {
      accepted: true,
      note: "sent as an extra prompt; injected at the next step boundary, or as a follow-up if the turn ends first"
    };
  }
  /**
   * Fire the turn's prompt and drive the settle from its response, which ACP
   * only sends once the turn finishes (it must never be awaited inline).
   */
  startPrompt(text) {
    this.resetTurnBuffers();
    this.markActive();
    const { id, promise } = this.enqueue(ACP_METHODS.sessionPrompt, { sessionId: this.sessionId, prompt: [{ type: "text", text }] }, 0);
    this.activePromptId = id;
    promise.then((result) => {
      if (id !== this.activePromptId) return;
      this.activePromptId = void 0;
      this.finishTurn(result?.stopReason, result?._meta);
    }).catch((err) => {
      if (id !== this.activePromptId) return;
      this.activePromptId = void 0;
      this.flushTurnBuffers();
      this.settle({ status: "failed", error: err.message });
    });
  }
  flushTurnBuffers() {
    if (this.messageBuffer.trim()) this.emit({ kind: "message", text: this.messageBuffer.trim() });
    if (this.thoughtBuffer.trim()) {
      this.emit({ kind: "reasoning", text: this.thoughtBuffer.trim().slice(0, MAX_THOUGHT_CHARS) });
    }
    this.resetTurnBuffers();
  }
  finishTurn(stopReason, meta) {
    this.flushTurnBuffers();
    const metaRecord = meta && typeof meta === "object" ? meta : void 0;
    const metaDetail = extractMetaError(meta);
    if (stopReason === "cancelled") {
      if (metaDetail && metaDetail.startsWith("Permission denied for tool")) {
        this.emit({ kind: "error", text: metaDetail });
        this.settle({ status: "failed", error: metaDetail });
      } else {
        this.settle(metaDetail ? { status: "cancelled", error: metaDetail } : { status: "cancelled" });
      }
      return;
    }
    if (stopReason === "refusal" || stopReason === "end_turn" && metaDetail) {
      const providerRefusal = metaRecord?.["codebuddy.ai/providerRefusal"] === true ? `provider refusal (finishReason=${String(metaRecord["codebuddy.ai/finishReason"] ?? "unknown")})` : void 0;
      const detail = metaDetail ?? providerRefusal ?? (stopReason === "refusal" ? "agent refused (no detail)" : void 0);
      if (detail) {
        this.emit({ kind: "error", text: detail });
        this.settle({ status: "failed", error: detail });
        return;
      }
    }
    if (stopReason === "max_tokens" || stopReason === "max_turn_requests") {
      this.emit({ kind: "warning", text: `turn stopped at ${stopReason}; final answer may be truncated` });
    }
    this.settle({ status: "done" });
  }
  resetTurnBuffers() {
    this.messageBuffer = "";
    this.thoughtBuffer = "";
    this.toolCalls.clear();
  }
  handleRequest(msg) {
    if (msg.method !== ACP_METHODS.requestPermission) {
      this.respondError(msg.id, `unsupported client request: ${msg.method}`);
      return;
    }
    const options = Array.isArray(msg.params?.options) ? msg.params.options : [];
    const hasId = (o) => Boolean(o && typeof o.optionId === "string" && o.optionId.length > 0);
    if (this.autoPermission === "reject") {
      const reject = options.find((o) => hasId(o) && o.optionId === "reject") ?? options.find(
        (o) => hasId(o) && (o.kind === "reject_once" || o.kind === "reject_always") && o.optionId !== "reject_and_exit_plan"
      ) ?? options.find(
        (o) => hasId(o) && typeof o.kind === "string" && o.kind.startsWith("reject") && o.optionId !== "reject_and_exit_plan"
      );
      if (reject) {
        this.respond(msg.id, { outcome: { outcome: "selected", optionId: reject.optionId } });
        return;
      }
      this.respond(msg.id, { outcome: { outcome: "cancelled" } });
      return;
    }
    const chosen = options.find((o) => hasId(o) && o.kind === "allow_once") ?? options.find((o) => hasId(o) && o.optionId === "allow") ?? options.find((o) => hasId(o) && typeof o.kind === "string" && o.kind.startsWith("allow")) ?? options.find((o) => hasId(o) && o.optionId.toLowerCase().includes("allow") && o.optionId !== "allow_always") ?? options.find((o) => hasId(o) && o.optionId.toLowerCase().includes("allow")) ?? options[0];
    if (!chosen) {
      this.respondError(msg.id, "no permission option available");
      return;
    }
    this.respond(msg.id, { outcome: { outcome: "selected", optionId: chosen.optionId ?? chosen.kind } });
  }
  handleNotification(method, params) {
    if (method !== "session/update") return;
    const update = params?.update;
    if (!update) return;
    switch (update.sessionUpdate) {
      case "agent_message_chunk": {
        const content = update.content;
        if (content?.type === "text" && typeof content.text === "string") this.messageBuffer += content.text;
        return;
      }
      case "notice": {
        const text = [update.title, update.description].filter((s) => typeof s === "string" && s.length > 0).join(": ").slice(0, 300) || "session notice";
        this.emit({ kind: "warning", text });
        return;
      }
      case "agent_thought_chunk": {
        const content = update.content;
        if (content?.type === "text" && typeof content.text === "string") this.thoughtBuffer += content.text;
        return;
      }
      case "tool_call": {
        const id = update.toolCallId;
        const title = String(update.title ?? update.name ?? "tool");
        if (update.rawInput && Object.keys(update.rawInput).length > 0) {
          this.emitTool(id, title, update.rawInput);
          return;
        }
        if (id) this.toolCalls.set(id, { title, emitted: false });
        return;
      }
      case "tool_call_update": {
        const id = update.toolCallId;
        const entry = id ? this.toolCalls.get(id) : void 0;
        if (!entry || entry.emitted) return;
        if (update.rawInput && Object.keys(update.rawInput).length > 0) {
          this.emitTool(id, entry.title, update.rawInput);
        } else if (update.status === "completed") {
          this.emitTool(id, entry.title, void 0);
        }
        return;
      }
      case "config_option_update": {
        this.applyConfigOptions(update.configOptions);
        return;
      }
      case "usage_update": {
        if (typeof update.used === "number") {
          this.contextTokensSeen = update.used;
          const size = typeof update.size === "number" ? `/${update.size}` : "";
          if (typeof update.size === "number" && update.size > 0) this.contextWindowSeen = update.size;
          this.emit({ kind: "usage", text: `ctx=${update.used}${size}` });
        }
        return;
      }
      default:
        return;
    }
  }
  emitTool(id, title, rawInput) {
    if (id) this.toolCalls.set(id, { title, emitted: true });
    const args = rawInput === void 0 ? "" : ` ${JSON.stringify(rawInput)}`;
    this.emit({ kind: "tool", text: `${title}${args}`.trim().slice(0, 200) });
  }
};

// src/drivers/stream-json.ts
import { randomUUID } from "node:crypto";
function contextWindowFromModelUsage(obj, model) {
  const usage = obj?.modelUsage;
  if (!usage || typeof usage !== "object" || Array.isArray(usage)) return void 0;
  const entries = Object.entries(usage).filter(([key]) => key !== QODER_SYNTHETIC_MODEL);
  if (entries.length === 0) return void 0;
  const chosen = (model ? entries.find(([key]) => key === model) : void 0) ?? entries[0];
  const record = chosen[1];
  const raw = record?.contextWindow ?? record?.context_window;
  return typeof raw === "number" && raw > 0 ? raw : void 0;
}
var CLAUDE_PERMISSION_MODES = {
  readonly: "dontAsk",
  write: "acceptEdits",
  yolo: "bypassPermissions"
};
var ClaudeStreamJsonDriver = class extends StdioProcess {
  cwdForwardedToCli = false;
  stdinFormat = "stream-json";
  eventCbs = [];
  turnEndCbs = [];
  controlWaiters = /* @__PURE__ */ new Map();
  steers = /* @__PURE__ */ new Set();
  cliCapabilities = /* @__PURE__ */ new Set();
  active = false;
  cancelRequested = false;
  turnStarted = false;
  bootFailure;
  truncated = false;
  initVersion;
  initRequestId;
  modelSeen;
  contextWindowSeen;
  lastContextTokens;
  lastUsageMessageId;
  lastCostTotal = 0;
  get currentModel() {
    return this.modelSeen;
  }
  get contextWindow() {
    return this.contextWindowSeen;
  }
  get contextTokens() {
    return this.lastContextTokens;
  }
  mode = "yolo";
  initResolve;
  initReject;
  controlSeq = 0;
  get steerUnavailableReason() {
    return void 0;
  }
  onEvent(cb) {
    this.eventCbs.push(cb);
  }
  onTurnEnd(cb) {
    this.turnEndCbs.push(cb);
  }
  buildArgv(input) {
    if (!Object.hasOwn(CLAUDE_PERMISSION_MODES, input.mode)) {
      throw new Error(`claude stream-json: unsupported permission mode ${String(input.mode)}`);
    }
    if (input.effort !== void 0 && !(ADAPTERS.claude.supportedEfforts ?? []).includes(input.effort)) {
      throw new Error(`claude stream-json: unsupported effort ${String(input.effort)}`);
    }
    const argv = [
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--input-format",
      "stream-json",
      "--permission-mode",
      CLAUDE_PERMISSION_MODES[input.mode],
      "--permission-prompts",
      "host"
    ];
    if (input.model) argv.push("--model", input.model);
    if (input.effort !== void 0) argv.push("--effort", input.effort);
    return argv;
  }
  async start(input) {
    const argv = this.buildArgv(input);
    this.mode = input.mode;
    this.bootFailure = void 0;
    this.lastCostTotal = 0;
    this.lastContextTokens = void 0;
    this.lastUsageMessageId = void 0;
    this.cliCapabilities.clear();
    this.steers.clear();
    const ready = this.awaitInit();
    this.spawnProcess(ADAPTERS.claude.bin, argv, input.cwd);
    const initId = `c${++this.controlSeq}`;
    this.initRequestId = initId;
    this.writeLine({ type: "control_request", request_id: initId, request: { subtype: "initialize" } });
    await ready;
    if (this.bootFailure) throw new Error(this.bootFailure);
    if (!this.alive) throw new Error(this.spawnError ?? "the claude session exited before the first turn");
    if (this.cancelRequested) return;
    this.turnStarted = true;
    this.markActive();
    this.sendUserMessage(input.task);
  }
  awaitInit() {
    let timer;
    const done = () => {
      if (timer) clearTimeout(timer);
      timer = void 0;
      this.initResolve = void 0;
      this.initReject = void 0;
    };
    return new Promise((resolve4, reject) => {
      this.initResolve = () => {
        done();
        resolve4();
      };
      this.initReject = (err) => {
        done();
        reject(err);
      };
      timer = setTimeout(() => {
        this.failBoot(`claude: initialize handshake timed out after ${HANDSHAKE_TIMEOUT_MS}ms`);
      }, HANDSHAKE_TIMEOUT_MS);
      timer.unref?.();
    });
  }
  async followUp(message) {
    if (!this.alive) throw new Error("the claude session process is gone");
    if (this.active) throw new Error("a turn is still running; use external_agent_steer instead");
    this.cancelRequested = false;
    this.markActive();
    this.sendUserMessage(message);
  }
  async steer(message) {
    if (!this.active) return { accepted: false, reason: "no turn is currently running" };
    if (!this.alive) return { accepted: false, reason: "the claude session process is gone" };
    this.steers.add(this.sendUserMessage(message, { priority: "next", shouldQuery: false }));
    return {
      accepted: true,
      note: "sent with priority next and shouldQuery false: queued for the next step boundary of the active turn, not confirmed applied. It never interrupts and never starts a turn of its own, so guidance that misses this turn stays as context for the next user message."
    };
  }
  async cancel() {
    if (!this.alive) return;
    this.cancelRequested = true;
    try {
      const response = await this.controlRequest({ subtype: "interrupt", cancel_queued: true }, 5e3);
      if (response?.subtype === "error") {
        this.emit({ kind: "warning", text: `claude interrupt request failed: ${String(response.error ?? "unknown error")}` });
        return;
      }
      const payload = response?.response;
      if (payload && typeof payload === "object") {
        if (Array.isArray(payload.cancelled)) {
          for (const id of payload.cancelled) if (typeof id === "string") this.steers.delete(id);
        }
        if (Array.isArray(payload.still_queued) && payload.still_queued.length > 0) {
          this.emit({
            kind: "warning",
            text: `claude interrupt left ${payload.still_queued.length} message(s) still-queued`
          });
        }
      }
    } catch (err) {
      this.emit({
        kind: "warning",
        text: `claude interrupt request failed or timed out: ${err instanceof Error ? err.message : String(err)}`
      });
    }
  }
  onProcessExit() {
    for (const [id, waiter] of this.controlWaiters) {
      clearTimeout(waiter.timer);
      waiter.resolve({ subtype: "error", error: this.spawnError ?? "session process exited" });
      this.controlWaiters.delete(id);
    }
    const stderrDetail = this.stderr.trim().split("\n").map((line) => line.trim()).find(Boolean);
    const message = this.spawnError ?? `the claude session exited before the handshake or the turn ended${stderrDetail ? `: ${stderrDetail.slice(0, 300)}` : ""}`;
    if (this.initResolve !== void 0) this.failBoot(message);
    this.settle({ status: "failed", error: message });
  }
  handleLine(line) {
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      return;
    }
    if (!obj || typeof obj !== "object") return;
    if (obj.type === "system" && obj.subtype === "init") {
      if (typeof obj.model === "string" && obj.model && obj.model !== QODER_SYNTHETIC_MODEL) this.modelSeen = obj.model;
      if (typeof obj.claude_code_version === "string" && obj.claude_code_version) this.initVersion = obj.claude_code_version;
      if (Array.isArray(obj.capabilities)) {
        for (const cap of obj.capabilities) if (typeof cap === "string") this.cliCapabilities.add(cap);
      }
      return;
    }
    if (obj.type === "assistant" && obj.parent_tool_use_id == null) {
      if (typeof obj.message?.model === "string" && obj.message.model && obj.message.model !== QODER_SYNTHETIC_MODEL) {
        this.modelSeen = obj.message.model;
      }
      if (obj.aborted === true) this.truncated = true;
      else if (Array.isArray(obj.message?.content)) this.truncated = false;
      const usage = obj.message?.usage;
      if (usage && typeof usage === "object") {
        const messageId = typeof obj.message?.id === "string" ? obj.message.id : void 0;
        if (messageId === void 0 || messageId !== this.lastUsageMessageId) {
          if (messageId !== void 0) this.lastUsageMessageId = messageId;
          const tokens = (typeof usage.input_tokens === "number" ? usage.input_tokens : 0) + (typeof usage.cache_read_input_tokens === "number" ? usage.cache_read_input_tokens : 0) + (typeof usage.cache_creation_input_tokens === "number" ? usage.cache_creation_input_tokens : 0);
          this.lastContextTokens = tokens;
        }
      }
    }
    if (obj.type === "control_request") {
      this.handleControlRequest(obj);
      return;
    }
    if (obj.type === "control_cancel_request") return;
    if (obj.type === "command_lifecycle") {
      this.handleCommandLifecycle(obj);
      return;
    }
    if (obj.type === "control_response") {
      if (this.initResolve !== void 0) {
        const response = obj.response;
        if (this.initRequestId !== void 0 && response?.request_id !== this.initRequestId) {
          this.handleControlResponse(obj);
          return;
        }
        if (response?.subtype === "success") {
          if (typeof response.response?.claude_code_version === "string") this.initVersion = response.response.claude_code_version;
          this.initResolve();
        } else {
          const detail = typeof response?.error === "string" && response.error ? response.error : JSON.stringify(response ?? {});
          this.failBoot(`claude rejected the initialize request: ${detail}`);
        }
        return;
      }
      this.handleControlResponse(obj);
      return;
    }
    if (obj.type === "result") {
      this.handleResult(line, obj);
      return;
    }
    const event = ADAPTERS.claude.parseEvent(line);
    if (event) this.emit(event);
  }
  handleCommandLifecycle(obj) {
    const uuid = obj.command_uuid;
    if (typeof uuid !== "string" || !this.steers.has(uuid)) return;
    if (obj.state === "completed") {
      this.steers.delete(uuid);
    } else if (obj.state === "cancelled" || obj.state === "discarded") {
      this.steers.delete(uuid);
      this.emit({ kind: "warning", text: `claude ${obj.state} the steer ${uuid}` });
    }
  }
  isTerminalResult(obj) {
    if (obj.subtype === "success") return true;
    return obj.subtype === "error_during_execution" || obj.subtype === "error_max_turns" || obj.subtype === "error_max_budget_usd" || obj.subtype === "error_max_structured_output_retries";
  }
  handleResult(line, obj) {
    if (!this.isTerminalResult(obj)) return;
    this.contextWindowSeen = contextWindowFromModelUsage(obj, this.modelSeen) ?? this.contextWindowSeen;
    const confirmed = Array.isArray(obj.user_message_uuids) ? obj.user_message_uuids : typeof obj.user_message_uuid === "string" ? [obj.user_message_uuid] : [];
    for (const id of confirmed) if (typeof id === "string") this.steers.delete(id);
    const malformedSuccess = obj.subtype === "success" && typeof obj.result !== "string";
    const event = malformedSuccess ? null : ADAPTERS.claude.parseEvent(line);
    const failed = malformedSuccess || event?.kind === "error";
    const failureMessage = malformedSuccess ? "claude reported a success result without string result text" : event?.text ?? "claude reported a failed result";
    if (event && typeof event.costUsd === "number") {
      const total = event.costUsd;
      const delta = total - this.lastCostTotal;
      if (delta > 0) {
        event.costUsd = delta;
        this.lastCostTotal = total;
      } else {
        delete event.costUsd;
      }
    }
    if (!this.active) {
      if (!this.turnStarted && failed) this.failBoot(failureMessage);
      return;
    }
    const cancelled = this.cancelRequested;
    if (event?.text && !(cancelled && failed)) this.emit(event);
    if (cancelled) {
      this.settle({ status: "cancelled" });
      return;
    }
    if (failed) {
      this.settle({ status: "failed", error: failureMessage });
      return;
    }
    if (this.truncated) {
      this.settle({ status: "cancelled" });
      return;
    }
    this.settle({ status: "done" });
  }
  failBoot(detail) {
    if (this.bootFailure) return;
    this.bootFailure = detail;
    this.initReject?.(new Error(detail));
    this.initResolve = void 0;
    this.initReject = void 0;
  }
  emit(event) {
    for (const cb of this.eventCbs) cb(event);
  }
  sendUserMessage(text, options) {
    const uuid = randomUUID();
    const message = {
      type: "user",
      message: { role: "user", content: [{ type: "text", text }] },
      parent_tool_use_id: null,
      uuid
    };
    if (options?.priority) message.priority = options.priority;
    if (options?.shouldQuery !== void 0) message.shouldQuery = options.shouldQuery;
    this.writeLine(message);
    return uuid;
  }
  controlRequest(request, timeoutMs) {
    const requestId = `c${++this.controlSeq}`;
    return new Promise((resolve4, reject) => {
      if (!this.alive && this.spawnError) {
        reject(new Error(this.spawnError));
        return;
      }
      const timer = setTimeout(() => {
        this.controlWaiters.delete(requestId);
        reject(new Error(`control request "${String(request.subtype ?? request.type)}" timed out after ${Math.round(timeoutMs / 1e3)}s`));
      }, timeoutMs);
      timer.unref?.();
      this.controlWaiters.set(requestId, { resolve: resolve4, timer });
      this.writeLine({ type: "control_request", request_id: requestId, request });
    });
  }
  handleControlResponse(obj) {
    const response = obj.response;
    const rawId = response?.request_id;
    const key = typeof rawId === "string" || typeof rawId === "number" ? String(rawId) : void 0;
    const waiter = key === void 0 ? void 0 : this.controlWaiters.get(key);
    if (!waiter || key === void 0) return;
    this.controlWaiters.delete(key);
    clearTimeout(waiter.timer);
    waiter.resolve(response);
  }
  handleControlRequest(obj) {
    const rawId = obj.request_id;
    const requestId = typeof rawId === "string" || typeof rawId === "number" ? rawId : void 0;
    const request = obj.request && typeof obj.request === "object" ? obj.request : {};
    const subtype = typeof request.subtype === "string" ? request.subtype : typeof request.type === "string" ? request.type : "unknown";
    if (requestId === void 0) {
      const detail = `claude sent a ${subtype} control request without a usable request_id`;
      if (!this.turnStarted) {
        this.failBoot(detail);
        return;
      }
      if (!this.active) {
        this.kill();
        return;
      }
      this.emit({ kind: "error", text: detail });
      this.settle({ status: "failed", error: detail });
      this.kill();
      return;
    }
    if (subtype === "can_use_tool") {
      const response = this.mode !== "write" && this.mode !== "yolo" ? {
        behavior: "deny",
        message: `${this.mode} mode does not auto-allow this tool, and pi-external-agent exposes no permission prompt channel.`,
        ...typeof request.tool_use_id === "string" ? { toolUseID: request.tool_use_id } : {}
      } : {
        behavior: "allow",
        updatedInput: request.input ?? {},
        ...typeof request.tool_use_id === "string" ? { toolUseID: request.tool_use_id } : {}
      };
      this.writeLine({ type: "control_response", response: { subtype: "success", request_id: requestId, response } });
      return;
    }
    if (subtype === "elicitation") {
      this.writeLine({
        type: "control_response",
        response: { subtype: "success", request_id: requestId, response: { action: "decline" } }
      });
      return;
    }
    if (subtype === "request_user_dialog") {
      this.emit({
        kind: "warning",
        text: `claude sent undeclared request_user_dialog ${String(request.dialog_kind ?? "unknown")}; left unanswered`
      });
      return;
    }
    this.writeLine({
      type: "control_response",
      response: { subtype: "error", request_id: requestId, error: `unsupported control request: ${subtype}` }
    });
  }
  markActive() {
    this.active = true;
    this.truncated = false;
    this.steers.clear();
  }
  settle(outcome) {
    if (!this.active) return;
    this.active = false;
    this.cancelRequested = false;
    for (const cb of this.turnEndCbs) cb(outcome);
  }
};
var QODER_INIT_TIMEOUT_MS = 12e4;
var QODER_CANCEL_TIMEOUT_MS = 5e3;
var QODER_SYNTHETIC_MODEL = "<synthetic>";
var QODER_STEER_BASELINE = "1.2.6";
var QODER_STEER_BASELINE_PARTS = [1, 2, 6];
var QODER_STEER_REFUSAL = "Mid-run steering over -p --input-format stream-json needs qodercli's concurrent stream-input pump (verified in 1.2.6 and 1.2.7); older 1.2.x builds ignore control/non-user stdin lines until the active turn ends. The baseline is our verified channel minimum, not a vendor-stated minimum. Follow-up, status and stop still work; install a newer qodercli and dispatch a new task to steer.";
function qoderStableVersion(value) {
  if (typeof value !== "string") return void 0;
  const match = value.trim().match(/^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/);
  if (!match) return void 0;
  const parts = [Number(match[1]), Number(match[2]), Number(match[3])];
  return parts.every(Number.isSafeInteger) ? parts : void 0;
}
function qoderVersionAtLeast(parts, baseline) {
  for (let index = 0; index < baseline.length; index += 1) {
    const value = parts[index] ?? 0;
    if (value !== baseline[index]) return value > baseline[index];
  }
  return true;
}
function qoderApiErrorText(record) {
  const content = record?.message?.content;
  const text = Array.isArray(content) ? content.filter((block) => block?.type === "text" && typeof block.text === "string").map((block) => block.text).join("\n").trim() : typeof content === "string" ? content.trim() : "";
  if (!text) return void 0;
  const wrapped = text.match(/^\[API Error:\s*([\s\S]*)\]$/);
  return (wrapped?.[1] ?? text).trim() || void 0;
}
var QODER_WIRE_PERMISSION_MODE = {
  readonly: "dontAsk",
  write: "acceptEdits",
  yolo: "bypassPermissions"
};
var QODER_PUBLIC_EFFORTS = /* @__PURE__ */ new Set(["off", "low", "medium", "high", "xhigh", "max"]);
var QODER_ERROR_SUBTYPES = /* @__PURE__ */ new Set([
  "error_during_execution",
  "error_max_turns",
  "error_max_budget_usd",
  "error_max_structured_output_retries"
]);
var QoderStreamJsonDriver = class extends StdioProcess {
  cwdForwardedToCli = false;
  stdinFormat = "stream-json";
  eventCbs = [];
  turnEndCbs = [];
  controlWaiters = /* @__PURE__ */ new Map();
  steers = /* @__PURE__ */ new Map();
  active = false;
  cancelRequested = false;
  turnStarted = false;
  booting = false;
  bootFailure;
  truncated = false;
  initVersion;
  modelSeen;
  contextWindowSeen;
  mode = "yolo";
  expectedPermissionMode = QODER_WIRE_PERMISSION_MODE.yolo;
  initResolve;
  initReject;
  controlSeq = 0;
  get currentModel() {
    return this.modelSeen;
  }
  get contextWindow() {
    return this.contextWindowSeen;
  }
  get steerUnavailableReason() {
    return this.steerBlock();
  }
  onEvent(cb) {
    this.eventCbs.push(cb);
  }
  onTurnEnd(cb) {
    this.turnEndCbs.push(cb);
  }
  buildArgv(input) {
    const argv = ["-p", "--output-format", "stream-json", "--input-format", "stream-json", ...qoderPermissionArgs(input.mode)];
    if (input.model) argv.push("--model", input.model);
    if (input.effort) {
      if (!QODER_PUBLIC_EFFORTS.has(input.effort)) {
        throw new Error(`qoder does not support reasoning effort "${input.effort}" (supported: off, low, medium, high, xhigh, max)`);
      }
      argv.push("--reasoning-effort", qoderEffortArg(input.effort));
    }
    return argv;
  }
  async start(input) {
    this.mode = input.mode;
    this.expectedPermissionMode = QODER_WIRE_PERMISSION_MODE[input.mode];
    const argv = this.buildArgv(input);
    const ready = this.awaitInit();
    this.booting = true;
    this.spawnProcess(ADAPTERS.qoder.bin, argv, input.cwd);
    this.turnStarted = true;
    this.markActive();
    this.sendUserMessage(input.task);
    try {
      await ready;
    } catch (error) {
      this.booting = false;
      if (this.cancelRequested) {
        this.active = false;
        this.kill();
        return;
      }
      this.kill();
      throw error instanceof Error ? error : new Error(String(error));
    }
    this.booting = false;
    if (this.bootFailure) {
      this.active = false;
      this.kill();
      throw new Error(`qoder failed before the first turn: ${this.bootFailure}`);
    }
    if (!this.alive) {
      this.active = false;
      throw new Error(this.spawnError ?? "the qoder session exited before the first turn completed session init");
    }
    if (this.cancelRequested) {
      this.active = false;
      this.kill();
    }
  }
  awaitInit() {
    let timer;
    const done = () => {
      if (timer) clearTimeout(timer);
      timer = void 0;
      this.initResolve = void 0;
      this.initReject = void 0;
    };
    return new Promise((resolve4, reject) => {
      this.initResolve = () => {
        done();
        resolve4();
      };
      this.initReject = (err) => {
        done();
        reject(err);
      };
      timer = setTimeout(() => {
        this.initReject?.(new Error(`qoder: no system/init record within ${Math.round(QODER_INIT_TIMEOUT_MS / 1e3)}s of first user message`));
      }, QODER_INIT_TIMEOUT_MS);
      timer.unref?.();
    });
  }
  async followUp(message) {
    if (!this.alive) throw new Error("the qoder session process is gone");
    if (this.active) throw new Error("a turn is still running; use external_agent_steer instead");
    this.cancelUnstartedSteers();
    this.cancelRequested = false;
    this.markActive();
    this.sendUserMessage(message);
  }
  async steer(message) {
    if (!this.active) return { accepted: false, reason: "no turn is currently running" };
    if (!this.alive) return { accepted: false, reason: "the qoder session process is gone" };
    const blocked = this.steerBlock();
    if (blocked) return { accepted: false, reason: `${blocked}. ${QODER_STEER_REFUSAL}` };
    const uuid = this.sendUserMessage(message, { priority: "next", shouldQuery: false });
    this.steers.set(uuid, { started: false });
    return {
      accepted: true,
      note: "sent with priority next: eligible for injection at the next model step boundary of the active turn, not confirmed applied. It never interrupts with priority now. Guidance arriving after the turn's last queue drain is cancelled via cancel_async_message at turn end where supported."
    };
  }
  steerBlock() {
    const announced = this.initVersion;
    if (announced === void 0) {
      return `qoder announced no qodercli_version in its system/init record, so the ${QODER_STEER_BASELINE} steering baseline cannot be confirmed`;
    }
    const parts = qoderStableVersion(announced);
    if (!parts) {
      return `qoder announced version "${announced}", which is not a stable release number, so the ${QODER_STEER_BASELINE} steering baseline cannot be confirmed`;
    }
    if (qoderVersionAtLeast(parts, QODER_STEER_BASELINE_PARTS)) return void 0;
    return `qoder announced version "${announced}", below the ${QODER_STEER_BASELINE} steering baseline`;
  }
  async cancel() {
    if (!this.alive) return;
    this.cancelRequested = true;
    const beforeInit = this.booting;
    await this.controlRequest(
      { type: "interrupt", subtype: "interrupt", cancel_queued: true },
      QODER_CANCEL_TIMEOUT_MS,
      "interrupt"
    ).catch(() => void 0);
    if (beforeInit || this.booting) {
      this.active = false;
      this.initReject?.(new Error("qoder start cancelled before session init"));
      this.kill();
    }
  }
  onProcessExit() {
    for (const [id, waiter] of this.controlWaiters) {
      clearTimeout(waiter.timer);
      waiter.resolve({ subtype: "error", error: this.spawnError ?? "session process exited" });
      this.controlWaiters.delete(id);
    }
    const stderrDetail = this.stderr.trim().split("\n").map((line) => line.trim()).find(Boolean);
    const message = this.spawnError ?? `the qoder session exited before the handshake or the turn ended${stderrDetail ? `: ${stderrDetail.slice(0, 300)}` : ""}`;
    this.initReject?.(new Error(message));
    this.settle({ status: "failed", error: message });
  }
  handleLine(line) {
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      return;
    }
    if (!obj || typeof obj !== "object") return;
    if (obj.type === "system" && obj.subtype === "init") {
      if (typeof obj.qodercli_version === "string") this.initVersion = obj.qodercli_version;
      if (typeof obj.model === "string" && obj.model && obj.model !== QODER_SYNTHETIC_MODEL) this.modelSeen = obj.model;
      if (obj.permissionMode !== this.expectedPermissionMode) {
        const detail = `qoder session init reported permissionMode ${JSON.stringify(obj.permissionMode)}, expected ${JSON.stringify(this.expectedPermissionMode)} for ${this.mode} mode (refusing to run under a fallback permission mode)`;
        if (this.booting) {
          this.failBoot(detail);
          this.active = false;
          this.kill();
        } else {
          this.emit({ kind: "error", text: detail });
          this.settle({ status: "failed", error: detail });
          this.kill();
        }
        return;
      }
      this.initResolve?.();
      return;
    }
    if (obj.type === "assistant" && obj.parent_tool_use_id == null) {
      if (typeof obj.message?.model === "string" && obj.message.model && obj.message.model !== QODER_SYNTHETIC_MODEL) {
        this.modelSeen = obj.message.model;
      }
      if (obj.aborted === true) this.truncated = true;
      else if (Array.isArray(obj.message?.content)) this.truncated = false;
      if (obj.isApiErrorMessage === true || obj.message?.model === QODER_SYNTHETIC_MODEL) {
        const detail = qoderApiErrorText(obj) ?? "qoder reported a model request failure";
        if (this.booting || !this.turnStarted) {
          this.failBoot(detail);
          return;
        }
        if (!this.active) return;
        this.emit({ kind: "error", text: detail });
        this.settle({ status: "failed", error: detail });
        return;
      }
    }
    if (obj.type === "command_lifecycle") {
      this.handleCommandLifecycle(obj);
      return;
    }
    if (obj.type === "control_request") {
      this.handleControlRequest(obj);
      return;
    }
    if (obj.type === "control_response") {
      this.handleControlResponse(obj);
      return;
    }
    if (obj.type === "control_cancel_request") return;
    if (obj.type === "result") {
      this.handleResult(line, obj);
      return;
    }
    const event = ADAPTERS.qoder.parseEvent(line);
    if (event) this.emit(event);
  }
  isTerminalResult(obj) {
    if (!obj || typeof obj !== "object" || typeof obj.subtype !== "string" || obj.subtype.length === 0) return false;
    if (obj.subtype === "success") return typeof obj.result === "string" || obj.is_error === true;
    return QODER_ERROR_SUBTYPES.has(obj.subtype) || obj.is_error === true;
  }
  handleResult(line, obj) {
    if (!this.isTerminalResult(obj)) return;
    this.contextWindowSeen = contextWindowFromModelUsage(obj, this.modelSeen) ?? this.contextWindowSeen;
    const event = ADAPTERS.qoder.parseEvent(line);
    const failed = obj.is_error === true || QODER_ERROR_SUBTYPES.has(obj.subtype) || event?.kind === "error";
    const fallbackDetail = (Array.isArray(obj.errors) ? obj.errors.filter((e) => typeof e === "string").join("; ") : "") || (typeof obj.error_message === "string" ? obj.error_message : "") || (typeof obj.result === "string" ? obj.result : "") || "qoder reported a failed result";
    const errorText = failed ? event?.kind === "error" && event.text ? event.text : fallbackDetail : "";
    if (this.booting && failed) {
      this.failBoot(errorText || fallbackDetail);
      return;
    }
    if (!this.active) {
      if (!this.turnStarted && failed) this.failBoot(errorText || fallbackDetail);
      return;
    }
    const cancelled = this.cancelRequested;
    if (!cancelled) {
      if (failed) this.emit({ kind: "error", text: errorText || fallbackDetail });
      else if (event) this.emit(event);
    }
    this.cancelUnstartedSteers();
    if (cancelled) {
      this.settle({ status: "cancelled" });
      return;
    }
    if (failed) {
      this.settle({ status: "failed", error: errorText || fallbackDetail });
      return;
    }
    if (this.truncated) {
      this.settle({ status: "cancelled" });
      return;
    }
    this.settle({ status: "done" });
  }
  handleCommandLifecycle(obj) {
    const commandUuid = typeof obj.command_uuid === "string" ? obj.command_uuid : void 0;
    if (!commandUuid) return;
    const tracked = this.steers.get(commandUuid);
    if (!tracked) return;
    if (obj.state === "discarded" || obj.state === "cancelled") {
      this.steers.delete(commandUuid);
      if (!this.cancelRequested) {
        this.emit({ kind: "warning", text: `qoder ${obj.state} the steer ${commandUuid}` });
      }
      return;
    }
    if (obj.state === "started") {
      tracked.started = true;
      return;
    }
    if (obj.state === "completed") this.steers.delete(commandUuid);
  }
  cancelUnstartedSteers() {
    if (!this.alive) return;
    for (const [uuid, meta] of [...this.steers.entries()]) {
      if (meta.started) continue;
      this.steers.delete(uuid);
      void this.controlRequest(
        { type: "cancel_async_message", subtype: "cancel_async_message", message_uuid: uuid },
        QODER_CANCEL_TIMEOUT_MS
      ).catch(() => void 0);
    }
  }
  failBoot(detail) {
    if (this.bootFailure) return;
    this.bootFailure = detail;
    this.initReject?.(new Error(detail));
  }
  emit(event) {
    for (const cb of this.eventCbs) cb(event);
  }
  sendUserMessage(text, options) {
    const uuid = randomUUID();
    const message = {
      type: "user",
      message: { role: "user", content: [{ type: "text", text }] },
      parent_tool_use_id: null,
      uuid
    };
    if (options) {
      message.priority = options.priority;
      message.shouldQuery = options.shouldQuery;
    }
    this.writeLine(message);
    return uuid;
  }
  controlRequest(request, timeoutMs, kind) {
    const requestId = `q${++this.controlSeq}`;
    return new Promise((resolve4, reject) => {
      if (!this.alive && this.spawnError) {
        reject(new Error(this.spawnError));
        return;
      }
      const timer = setTimeout(() => {
        this.controlWaiters.delete(requestId);
        reject(new Error(`control request "${String(request.subtype ?? request.type)}" timed out after ${Math.round(timeoutMs / 1e3)}s`));
      }, timeoutMs);
      timer.unref?.();
      this.controlWaiters.set(requestId, { resolve: resolve4, timer, kind });
      this.writeLine({ type: "control_request", request_id: requestId, request });
    });
  }
  handleControlResponse(obj) {
    const response = obj.response;
    const rawId = response?.request_id;
    const key = typeof rawId === "string" || typeof rawId === "number" ? String(rawId) : void 0;
    const waiter = key === void 0 ? void 0 : this.controlWaiters.get(key);
    if (!waiter || key === void 0) return;
    this.controlWaiters.delete(key);
    clearTimeout(waiter.timer);
    if (waiter.kind === "interrupt") this.warnStillQueued(response?.response);
    waiter.resolve(response);
  }
  warnStillQueued(payload) {
    const stillQueued = Array.isArray(payload?.still_queued) ? payload.still_queued.filter((id) => typeof id === "string") : [];
    if (stillQueued.length === 0) return;
    this.emit({
      kind: "warning",
      text: `the interrupt reported ${stillQueued.length} still-queued command(s); the session is being stopped`
    });
  }
  handleControlRequest(obj) {
    const rawId = obj.request_id;
    const requestId = typeof rawId === "string" || typeof rawId === "number" ? rawId : void 0;
    const request = obj.request && typeof obj.request === "object" ? obj.request : {};
    const subtype = typeof request.subtype === "string" ? request.subtype : typeof request.type === "string" ? request.type : "unknown";
    if (requestId === void 0) {
      const detail = `qoder sent a ${subtype} control request without a usable request_id, so it cannot be answered`;
      if (!this.turnStarted || this.booting) {
        this.failBoot(detail);
        return;
      }
      if (!this.active) {
        this.kill();
        return;
      }
      this.emit({ kind: "error", text: detail });
      this.settle({ status: "failed", error: detail });
      this.kill();
      return;
    }
    if (subtype === "can_use_tool") {
      const response = this.mode === "yolo" ? { behavior: "allow", updatedInput: request.input ?? {}, ...typeof request.tool_use_id === "string" ? { toolUseID: request.tool_use_id } : {} } : {
        behavior: "deny",
        message: `${this.mode} mode does not auto-allow this tool, and pi-external-agent exposes no permission prompt channel.`,
        ...typeof request.tool_use_id === "string" ? { toolUseID: request.tool_use_id } : {}
      };
      this.writeLine({ type: "control_response", response: { subtype: "success", request_id: requestId, response } });
      return;
    }
    this.writeLine({
      type: "control_response",
      response: { subtype: "error", request_id: requestId, error: `unsupported control request: ${subtype}` }
    });
  }
  markActive() {
    this.active = true;
    this.truncated = false;
    this.steers.clear();
  }
  settle(outcome) {
    if (!this.active) return;
    this.active = false;
    this.cancelRequested = false;
    for (const cb of this.turnEndCbs) cb(outcome);
  }
};

// src/drivers/index.ts
var DSH_ACP_PROFILE = "acp";
var KIMI_MODE_IDS = { readonly: "plan", write: "auto", yolo: "yolo" };
function kimiModeId(mode) {
  return KIMI_MODE_IDS[mode];
}
function kimiBenignModeRejection(message, modeId) {
  const requested = modeId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`\\balready\\b[\\s\\S]*\\bin\\b[\\s\\S]*\\b${requested}\\b`, "i").test(message);
}
function configOptionOf(configOptions, configId) {
  return configOptions.find((entry) => entry && typeof entry === "object" && (entry.id === configId || entry.configId === configId));
}
function optionValues(raw) {
  if (!Array.isArray(raw)) return [];
  const values = [];
  for (const entry of raw) {
    if (typeof entry === "string") {
      if (entry) values.push(entry);
      continue;
    }
    if (!entry || typeof entry !== "object") continue;
    const record = entry;
    if (Array.isArray(record.options)) {
      values.push(...optionValues(record.options));
      continue;
    }
    const value = record.value ?? record.id ?? record.name;
    if (typeof value === "string" && value) values.push(value);
  }
  return values;
}
function advertisedConfigValues(configOptions, configId) {
  const option = configOptionOf(configOptions, configId);
  return optionValues(option?.values ?? option?.options);
}
function modelChoices(configOptions) {
  const option = configOptionOf(configOptions, "model");
  const raw = option?.options ?? option?.values;
  if (!Array.isArray(raw)) return [];
  const choices = [];
  const visit = (entries, provider) => {
    for (const entry of entries) {
      if (!entry || typeof entry !== "object") continue;
      const record = entry;
      const group = typeof record.group === "string" ? record.group : provider;
      if (Array.isArray(record.options)) {
        visit(record.options, group);
        continue;
      }
      if (typeof record.value !== "string" || typeof record.name !== "string") continue;
      choices.push({ value: record.value, name: record.name, ...group === void 0 ? {} : { provider: group } });
    }
  };
  visit(raw);
  return choices;
}
function modelChoiceLabel(choice) {
  return choice.provider ? `${choice.provider}/${choice.name}` : choice.name;
}
function resolveModelChoice(configOptions, requested) {
  const choices = modelChoices(configOptions);
  if (choices.length === 0) {
    throw new Error(`dsh session/new advertised no model choices; cannot forward model "${requested}"`);
  }
  const candidates2 = choices.map((choice) => ({
    value: choice.value,
    label: modelChoiceLabel(choice),
    name: choice.name,
    provider: choice.provider
  }));
  const resolved = resolveModel(requested, candidates2);
  if (resolved.ok) {
    return {
      value: resolved.choice.value,
      name: resolved.choice.name ?? resolved.choice.label,
      ...resolved.choice.provider ? { provider: resolved.choice.provider } : {}
    };
  }
  if (resolved.kind === "ambiguous") {
    throw new Error(
      `dsh model "${requested}" is ambiguous across providers (${formatCandidateList(resolved.matches)}); pass provider/model or the exact advertised selector value`
    );
  }
  const label = choices.length <= 10 ? "available" : "closest";
  throw new Error(
    `dsh does not advertise model "${requested}" for this session; ${label}: ${formatCandidateList(resolved.suggestions)}`
  );
}
function kimiEffortRefusal(token, offered) {
  return `kimi does not offer thinking effort "${token}" on this session: ` + (offered.length > 0 ? `session/new advertised ${offered.join(", ")}.` : "session/new advertised no thinking vocabulary.") + " The request is refused rather than sent, and the session was not started.";
}
function kimiThinkingToken(effort) {
  return effort;
}
var KIMI_STEER_UNSUPPORTED_REASON = "kimi session did not advertise steering (initialize _meta.steering.supported !== true); use external_agent_follow_up after the current turn settles.";
function kimiSteerParseResponse(res) {
  const record = res ?? {};
  if (record.outcome === "injected") {
    return {
      accepted: true,
      note: "accepted by kimi _session/steering; guidance enters the steer loop at the next step boundary (not confirmed model-applied yet)"
    };
  }
  if (record.outcome === "promptRequired" && record.reason === "noRunningTurn") {
    return {
      accepted: false,
      reason: "active turn already ended before kimi could accept the steer (noRunningTurn); no prompt was auto-submitted"
    };
  }
  return {
    accepted: false,
    reason: `unexpected kimi _session/steering response (${JSON.stringify(res)?.slice(0, 120) ?? String(res)}); no guidance confirmed delivered`
  };
}
function kimiLoginHint(err) {
  if (!/\blog ?in\b|\bsign ?in\b|logged out|unauthori?zed|authenticat|credential|api[- ]?key/i.test(err.message)) return void 0;
  return `${err.message} \u2014 kimi is not signed in. Run \`kimi login\` and retry.`;
}
function codebuddyModeId(mode) {
  if (mode === "readonly") return "dontAsk";
  if (mode === "write") return "acceptEdits";
  return "fullAccess";
}
function codebuddyEffortToken(effort) {
  return effort === "off" ? "disabled" : effort;
}
function findCodebuddyConfigOption(configOptions, id, category) {
  return configOptions.find(
    (entry) => entry && typeof entry === "object" && (entry.id === id || entry.configId === id || category !== void 0 && entry.category === category)
  );
}
function codebuddyFlatValues(option) {
  if (!option) return [];
  const values = [];
  if (Array.isArray(option.values)) {
    for (const value of option.values) if (typeof value === "string" && value) values.push(value);
  }
  const visit = (raw) => {
    if (!Array.isArray(raw)) return;
    for (const entry of raw) {
      if (typeof entry === "string") {
        if (entry) values.push(entry);
        continue;
      }
      if (!entry || typeof entry !== "object") continue;
      const record = entry;
      if (Array.isArray(record.options)) visit(record.options);
      else if (typeof record.value === "string" && record.value) values.push(record.value);
    }
  };
  visit(option.options);
  return values;
}
var SESSION_DRIVERS = {
  pi: () => new PiRpcDriver(),
  codex: () => new CodexAppServerDriver(),
  codebuddy: () => new AcpDriver({
    id: "codebuddy",
    baseArgv: (input) => {
      if (input.mode === "readonly") {
        return ["--permission-mode", "dontAsk", "--settings", buildReadonlySettings()];
      }
      return ["--permission-mode", codebuddyModeId(input.mode)];
    },
    steerViaConcurrentPrompt: false,
    steerRpc: {
      method: ACP_METHODS.sessionSteer,
      buildParams: (message) => ({ contentBlocks: [{ type: "text", text: message }] }),
      parseResponse: (res) => {
        const record = res && typeof res === "object" ? res : void 0;
        if (record?.steered === true) {
          return {
            accepted: true,
            note: "accepted by codebuddy session/steer (steered:true); queued for the active turn at the next model step boundary (not confirmed model-applied yet)"
          };
        }
        const reason = typeof record?.reason === "string" ? record.reason : void 0;
        return {
          accepted: false,
          reason: `codebuddy session/steer not applied (${reason ?? "not steerable"}): active turn already ended or is not steerable`
        };
      }
    },
    configureSession: async ({ sessionId, mode, effort, model, configOptions, call }) => {
      let advertised = configOptions;
      const modeId = codebuddyModeId(mode);
      const modeRes = await call(ACP_METHODS.sessionSetConfigOption, { sessionId, configId: "mode", value: modeId });
      if (!Array.isArray(modeRes?.configOptions)) {
        throw new Error(`codebuddy session/set_config_option mode did not return configOptions; cannot verify mode "${modeId}" before prompt`);
      }
      advertised = modeRes.configOptions;
      const actualMode = findCodebuddyConfigOption(advertised, "mode", "mode")?.currentValue;
      if (actualMode !== modeId) {
        throw new Error(`codebuddy session mode after set_config_option is "${String(actualMode)}", expected "${modeId}"`);
      }
      if (model) {
        const offeredModels = codebuddyFlatValues(findCodebuddyConfigOption(advertised, "model", "model"));
        if (!offeredModels.includes(model)) {
          throw new Error(
            `codebuddy model "${model}" is not advertised by this session (available: ${offeredModels.join(", ") || "none"}). Refusing start.`
          );
        }
        const modelRes = await call(ACP_METHODS.sessionSetConfigOption, { sessionId, configId: "model", value: model });
        if (Array.isArray(modelRes?.configOptions)) advertised = modelRes.configOptions;
        const actualModel = findCodebuddyConfigOption(advertised, "model", "model")?.currentValue;
        if (actualModel !== model) {
          throw new Error(`codebuddy model after set_config_option is "${String(actualModel)}", expected "${model}"`);
        }
      }
      if (effort) {
        const token = codebuddyEffortToken(effort);
        const thoughtOption = findCodebuddyConfigOption(advertised, "thought_level");
        const offered = codebuddyFlatValues(thoughtOption);
        if (!thoughtOption || !offered.includes(token)) {
          const currentModel = String(findCodebuddyConfigOption(advertised, "model", "model")?.currentValue ?? model ?? "session-default");
          throw new Error(
            `codebuddy does not offer thought_level "${token}" on model "${currentModel}" (effort "${effort}", model-dependent options); advertised thought_level values: ${offered.join(", ") || "none"}. Refusing start rather than dropping effort.`
          );
        }
        const effortRes = await call(ACP_METHODS.sessionSetConfigOption, { sessionId, configId: "thought_level", value: token });
        if (!Array.isArray(effortRes?.configOptions)) {
          throw new Error(`codebuddy session/set_config_option thought_level "${token}" did not return configOptions to verify`);
        }
        advertised = effortRes.configOptions;
        const actualEffort = findCodebuddyConfigOption(advertised, "thought_level")?.currentValue;
        if (actualEffort !== token) {
          throw new Error(`codebuddy thought_level after set_config_option is "${String(actualEffort)}", expected "${token}"`);
        }
      }
    }
  }),
  claude: () => new ClaudeStreamJsonDriver(),
  qoder: () => new QoderStreamJsonDriver(),
  dsh: () => new AcpDriver({
    id: "dsh",
    // dsh spells the ACP entry as a profile rather than a flag, and --patch is
    // a LAUNCHER flag, so both belong in the entry argv. The overlay pins the
    // permission row before any session can be created.
    acpArgv: ["--profile", DSH_ACP_PROFILE, "--patch", dshOverlayPath()],
    // ACP config options carry the model and effort per session; there is no
    // startup model or effort flag on this CLI.
    baseArgv: () => [],
    // Provisioning runs before the spawn and is lazy/idempotent. readonly and
    // write refuse if the composition anchor cannot prove the permission row
    // and env hooks; yolo warns because it promises no confinement.
    prepare: (input) => {
      const launch = prepareDshLaunch(DSH_ACP_PROFILE, input.mode);
      if (!launch.ok) throw new Error(launch.reason);
      return {
        // DSH_HOME is deleted, not set: an ambient value would point the
        // child at a home that was neither provisioned nor anchored.
        env: { DSH_PERMISSION_MODE: dshPermissionMode(input.mode), DSH_HOME: void 0 },
        ...launch.warning ? { warning: launch.warning } : {}
      };
    },
    // readonly and write deny every permission escalation. write's guarantee
    // is workspace-write, not "workspace-write unless the model asks for
    // full access"; yolo is the only mode that may allow the escalation.
    failClosedPermissionModes: ["readonly", "write"],
    // One in-flight prompt is all ACP allows and dsh advertises no steer
    // method. Never pretend a second prompt is mid-run guidance.
    steerViaConcurrentPrompt: false,
    configureSession: async ({ sessionId, model, effort, configOptions, call }) => {
      let advertised = configOptions;
      if (model) {
        const choice = resolveModelChoice(configOptions, model);
        const updated = await call(ACP_METHODS.sessionSetConfigOption, {
          sessionId,
          configId: "model",
          value: choice.value
        });
        if (!Array.isArray(updated?.configOptions)) {
          throw new Error("dsh session/set_config_option model returned no configOptions");
        }
        advertised = updated.configOptions;
      }
      if (effort) {
        const offered = advertisedConfigValues(advertised, "reasoning_effort");
        const candidates2 = dshEffortCandidates(effort);
        const token = candidates2.find((candidate) => offered.includes(candidate));
        if (!token) {
          throw new Error(
            `dsh does not offer reasoning effort "${effort}" for this session (candidates tried: ${candidates2.join(", ")}): ` + (offered.length > 0 ? `the selected model advertised ${offered.join(", ")}.` : "the selected model advertised no reasoning_effort values.") + " The request is refused rather than downgraded, and the session was not started."
          );
        }
        const updatedEffort = await call(ACP_METHODS.sessionSetConfigOption, {
          sessionId,
          configId: "reasoning_effort",
          value: token
        });
        if (!Array.isArray(updatedEffort?.configOptions)) {
          throw new Error("dsh session/set_config_option reasoning_effort returned no configOptions");
        }
        const effortOption = updatedEffort.configOptions.find(
          (entry) => entry && typeof entry === "object" && (entry.id === "reasoning_effort" || entry.configId === "reasoning_effort")
        );
        if (!effortOption || effortOption.currentValue !== token) {
          throw new Error(
            `dsh session/set_config_option reasoning_effort did not apply "${token}" (currentValue ${String(effortOption?.currentValue)}); the session start is refused before any prompt.`
          );
        }
      }
    }
  }),
  kimi: () => new AcpDriver({
    id: "kimi",
    // `kimi acp` is a SUBCOMMAND (source-verified against kimi-code 2.11.1); the
    // `--acp` flag every other dialect but dsh uses does not exist here.
    acpArgv: ["acp"],
    // No startup flags at all: the model and the effort level travel per
    // session in the configure phase below.
    baseArgv: () => [],
    prepare: (input) => ({
      env: {
        // A self-update inside a spawned session would swap the binary
        // under a live process; the run must never trigger one.
        KIMI_CODE_NO_AUTO_UPDATE: "1",
        // Effort travels per session, so an ambient value must not be
        // the one in force. Only stripped when this start sets effort
        // itself: a request that named no level asked for no override,
        // and keeps the environment it was given.
        ...input.effort ? { KIMI_MODEL_THINKING_EFFORT: void 0 } : {}
      }
    }),
    // readonly is plan mode plus this driver refusing every permission
    // request; write/yolo let the harness's own asks through, because
    // those tiers permit them.
    failClosedPermissionModes: ["readonly"],
    // kimi's set_mode is not idempotent (plan while in plan throws) and a
    // session can boot in a mode of its own. Only a rejection that names
    // the requested mode as already in force is benign; any other mode,
    // effort or model rejection fails the start.
    benignModeRejection: kimiBenignModeRejection,
    sessionNewHint: kimiLoginHint,
    // Concurrent session/prompt during an active turn is rejected (-32600);
    // steering goes through _session/steering only when advertised.
    steerViaConcurrentPrompt: false,
    sessionNotices: true,
    steerExtension: {
      method: "_session/steering",
      isSupported: (init) => init?._meta?.steering?.supported === true,
      unsupportedReason: KIMI_STEER_UNSUPPORTED_REASON,
      parseResponse: kimiSteerParseResponse
    },
    configureSession: async ({ sessionId, mode, effort, model, configOptions, setMode, call }) => {
      await setMode(kimiModeId(mode));
      let advertised = configOptions;
      if (model) {
        const updated = await call(ACP_METHODS.sessionSetConfigOption, { sessionId, configId: "model", value: model });
        if (Array.isArray(updated?.configOptions)) advertised = updated.configOptions;
      }
      if (effort) {
        const token = kimiThinkingToken(effort);
        const offered = advertisedConfigValues(advertised, "thinking");
        if (!offered.includes(token)) throw new Error(kimiEffortRefusal(token, offered));
        await call(ACP_METHODS.sessionSetConfigOption, { sessionId, configId: "thinking", value: token });
      }
    }
  })
};
var SESSION_AGENT_IDS = Object.keys(SESSION_DRIVERS);
var STEER_AGENT_IDS = SESSION_AGENT_IDS.filter((id) => ADAPTERS[id].session?.steer);
var FOLLOWUP_AGENT_IDS = SESSION_AGENT_IDS.filter((id) => ADAPTERS[id].session?.followUp);
function hasSessionDriver(agent) {
  return SESSION_DRIVERS[agent] !== void 0;
}

// src/meter.ts
function emptyTotals() {
  return { sources: [], samples: 0 };
}
function addSample(totals, sample) {
  if (!totals.sources.includes(sample.source)) totals.sources.push(sample.source);
  totals.samples += 1;
  if (typeof sample.in === "number") totals.in = (totals.in ?? 0) + sample.in;
  if (typeof sample.out === "number") totals.out = (totals.out ?? 0) + sample.out;
  if (typeof sample.cached === "number") totals.cached = (totals.cached ?? 0) + sample.cached;
  if (typeof sample.costUsd === "number") totals.costUsd = (totals.costUsd ?? 0) + sample.costUsd;
}
function copyTotals(totals) {
  return { ...totals, sources: [...totals.sources] };
}
function createMeter() {
  const tasks2 = /* @__PURE__ */ new Map();
  const totals = emptyTotals();
  const dispatched = /* @__PURE__ */ new Set();
  const refused = /* @__PURE__ */ new Map();
  return {
    record(taskId, sample) {
      let bucket = tasks2.get(taskId);
      if (!bucket) {
        bucket = emptyTotals();
        tasks2.set(taskId, bucket);
      }
      addSample(bucket, sample);
      addSample(totals, sample);
    },
    snapshot() {
      const copies = {};
      for (const [taskId, bucket] of tasks2) copies[taskId] = copyTotals(bucket);
      return {
        tasks: copies,
        totals: copyTotals(totals),
        dispatchTotal: dispatched.size,
        refusedTotal: Object.fromEntries(refused)
      };
    },
    recordDispatch(taskId) {
      dispatched.add(taskId);
    },
    recordRefused(reason) {
      refused.set(reason, (refused.get(reason) ?? 0) + 1);
    },
    totalsFor(taskId) {
      const bucket = tasks2.get(taskId);
      return bucket ? copyTotals(bucket) : void 0;
    }
  };
}

// src/hub/registry.ts
var TASK_REGISTRY_KEY = /* @__PURE__ */ Symbol.for("pi.external-agent.task-registry.v1");
function getTaskRegistry() {
  const existing = Reflect.get(globalThis, TASK_REGISTRY_KEY);
  if (existing) {
    if (!(existing.tasks instanceof Map)) existing.tasks = /* @__PURE__ */ new Map();
    if (!Number.isInteger(existing.sequence) || (existing.sequence ?? 0) < 0) existing.sequence = 0;
    if (!(existing.pendingNotificationIds instanceof Set)) existing.pendingNotificationIds = /* @__PURE__ */ new Set();
    for (const task of existing.tasks.values()) {
      if (typeof task.lastMeaningfulEventAt !== "number") task.lastMeaningfulEventAt = task.lastEventAt;
      if (!Array.isArray(task.meaningfulIntervals)) task.meaningfulIntervals = [];
    }
    return existing;
  }
  const created = { tasks: /* @__PURE__ */ new Map(), sequence: 0, pendingNotificationIds: /* @__PURE__ */ new Set() };
  Reflect.set(globalThis, TASK_REGISTRY_KEY, created);
  return created;
}
var taskRegistry = getTaskRegistry();
var tasks = taskRegistry.tasks;
function currentMeter() {
  return taskRegistry.meter ??= createMeter();
}
var meter = {
  record: (taskId, sample) => currentMeter().record(taskId, sample),
  snapshot: () => currentMeter().snapshot(),
  recordDispatch: (taskId) => currentMeter().recordDispatch(taskId),
  recordRefused: (reason) => currentMeter().recordRefused(reason),
  totalsFor: (taskId) => currentMeter().totalsFor(taskId)
};
var fleetNotifyScheduled = false;
function notifyFleetChanged() {
  if (fleetNotifyScheduled) return;
  fleetNotifyScheduled = true;
  queueMicrotask(() => {
    fleetNotifyScheduled = false;
    try {
      taskRegistry.notifyFleet?.();
    } catch {
    }
  });
}
var finalizeHooks = {};
function meterUsageEvent(task, event) {
  if (tasks.get(task.id) !== task || task.dispatched === false) return;
  const sample = { source: task.agent };
  if (event.usage) {
    sample.in = event.usage.in;
    sample.out = event.usage.out;
    sample.cached = event.usage.cached;
  }
  if (typeof event.costUsd === "number") sample.costUsd = event.costUsd;
  if (sample.in === void 0 && sample.out === void 0 && sample.cached === void 0 && sample.costUsd === void 0) return;
  meter.record(task.id, sample);
}
function nextId(agent) {
  taskRegistry.sequence += 1;
  return `${agent}-${taskRegistry.sequence}`;
}
function parseSuggestedVerifyCommand(answer) {
  const match = /##\s*Suggested verify command\s*\n([\s\S]*?)(?:\n##\s|$)/i.exec(answer);
  const body = match?.[1]?.trim();
  if (!body) return void 0;
  const fenced = /```(?:bash|sh)?\s*\n([\s\S]*?)```/.exec(body);
  const command = (fenced ? fenced[1] : body).trim().split("\n")[0]?.trim();
  return command || void 0;
}
async function archiveTaskAnswer(task) {
  const answer = answerOf(task);
  if (!answer) return;
  const summary = extractSummary(answer);
  if (answer.length <= ARCHIVE_INLINE_CHARS && summary === void 0) return;
  if (!finalizeHooks.sessionDir) return;
  try {
    const stored = await ensureStored(join2(finalizeHooks.sessionDir, "external-agent"), task.id, task.archives?.length ?? 0, answer);
    (task.archives ??= []).push(stored);
  } catch (err) {
    task.archiveError = err instanceof Error ? err.message : String(err);
  }
}
async function maybeRunVerify(task) {
  let command = task.verifyCommand;
  let declaredByWorker = false;
  if (!command) {
    command = parseSuggestedVerifyCommand(answerOf(task));
    declaredByWorker = command !== void 0;
    if (command) task.verifyCommand = command;
  }
  if (!command) return;
  if (declaredByWorker && task.mode === "readonly") {
    task.verifyResult = {
      command,
      exitCode: null,
      outputTail: "",
      durationMs: 0,
      skipped: "worker-declared commands are not executed for readonly tasks"
    };
    return;
  }
  if (!finalizeHooks.exec) {
    task.verifyResult = { command, exitCode: null, outputTail: "", durationMs: 0, skipped: "pi.exec unavailable in this host" };
    return;
  }
  const started = Date.now();
  try {
    const result = await finalizeHooks.exec("bash", ["-lc", command], {
      cwd: task.cwd,
      timeout: (task.verifyTimeoutSeconds ?? 120) * 1e3
    });
    const output = [result.stdout, result.stderr].filter(Boolean).join("\n");
    task.verifyResult = {
      command,
      exitCode: result.code,
      outputTail: truncate(output.trim(), 1500).text,
      durationMs: Date.now() - started
    };
  } catch (err) {
    task.verifyResult = {
      command,
      exitCode: null,
      outputTail: "",
      durationMs: Date.now() - started,
      skipped: err instanceof Error ? err.message : String(err)
    };
  }
}
async function collectWorktreeDiff(task) {
  const worktree = task.worktree;
  if (!worktree) return;
  try {
    const [diff, status] = await Promise.all([runGit(["-C", worktree.path, "diff", "--stat", "HEAD"]), runGit(["-C", worktree.path, "status", "--porcelain"])]);
    const statLines = diff.stdout.trim().split("\n").filter(Boolean);
    const statTail = statLines.length > 0 ? statLines.slice(-3).join(" \xB7 ") : "no diff";
    const statusLines = status.stdout.trim() ? status.stdout.trim().split("\n").length : 0;
    worktree.diffStat = escapeTerminalControls(`${statTail} \xB7 ${statusLines} uncommitted/untracked`);
  } catch {
  }
}
function sha256Hex2(text) {
  return createHash2("sha256").update(text, "utf8").digest("hex");
}
async function appendBoardEntry(task) {
  if (!task.boardFile || task.state !== "done") return;
  const answer = answerOf(task);
  if (!answer) return;
  const archived = task.archives?.[task.archives.length - 1];
  const row = {
    ts: (/* @__PURE__ */ new Date()).toISOString(),
    taskId: task.id,
    agent: task.agent,
    mode: task.mode,
    claim: extractSummary(answer) ?? answer.slice(0, 200),
    anchors: anchorRefs(answer),
    answerRef: archived?.id ?? "inline",
    answerSha256: archived?.sha256 ?? sha256Hex2(answer),
    status: "unverified",
    supersedes: null
  };
  try {
    await mkdir2(dirname(task.boardFile), { recursive: true });
    await appendFile(task.boardFile, `${JSON.stringify(row)}
`, "utf8");
    task.boardWritten = true;
  } catch (err) {
    task.boardError = err instanceof Error ? err.message : String(err);
  }
}
async function finalizeAndNotify(task) {
  if (task.state === "done") {
    await archiveTaskAnswer(task);
    await maybeRunVerify(task);
    await collectWorktreeDiff(task);
    await appendBoardEntry(task);
  }
  task.retainedWorktrees = await retainedWorktreesLine();
  notifyTaskSettled(task);
}
function startFinalize(task) {
  task.finalizePromise = finalizeAndNotify(task);
}
function presentAnswer(task, inlineLimit) {
  const latest = task.archives?.[task.archives.length - 1];
  if (!latest) return truncate(answerOf(task), inlineLimit);
  const answer = answerOf(task);
  const text = placeholderFor({ ...latest, taskId: task.id, text: answer }, { summary: extractSummary(answer) });
  return { text, truncated: false };
}
function formatMeterSnapshot(snapshot) {
  const totals = snapshot.totals;
  const lines = [
    "external-agent stats (as reported by the target CLIs; not billing):",
    `dispatches: ${snapshot.dispatchTotal} \xB7 tokens in/out/cached: ${totals.in ?? 0}/${totals.out ?? 0}/${totals.cached ?? 0}` + (totals.costUsd !== void 0 ? ` \xB7 cost $${totals.costUsd.toFixed(4)}` : "")
  ];
  const refusals = Object.entries(snapshot.refusedTotal);
  if (refusals.length > 0) lines.push(`refusals: ${refusals.map(([reason, n]) => `${n}\xD7 ${reason}`).join("; ")}`);
  for (const [taskId, t] of Object.entries(snapshot.tasks)) {
    lines.push(
      `  ${taskId}: in/out/cached ${t.in ?? 0}/${t.out ?? 0}/${t.cached ?? 0}${t.costUsd !== void 0 ? ` \xB7 $${t.costUsd.toFixed(4)}` : ""} \xB7 ${t.samples} samples`
    );
  }
  return lines.join("\n");
}
function verifyLine(result) {
  if (result.skipped) return `verify: \`${result.command}\` \u2014 skipped (${result.skipped})`;
  return `verify: \`${result.command}\` \u2014 exit ${result.exitCode ?? "?"} in ${fmtDuration(result.durationMs)}`;
}
function notifyTaskSettled(task) {
  if (task.notified) return;
  if (task.notify === "off") {
    task.notified = true;
    return;
  }
  if (task.waiters?.size) return;
  if (!taskRegistry.notifySettled) {
    taskRegistry.pendingNotificationIds.add(task.id);
    return;
  }
  taskRegistry.notifySettled(task);
}
function notifySettled(pi, task) {
  if (task.notified) return;
  if (task.notify === "off") {
    task.notified = true;
    return;
  }
  const elapsed = fmtDuration((task.endedAt ?? Date.now()) - task.startedAt);
  const headline = `External agent ${task.id} (${task.agent}) ${task.state} after ${elapsed}.`;
  const lines = [headline];
  if (task.spawnError) lines.push(`spawn error: ${task.spawnError}`);
  const errs = errorsOf(task);
  if (errs) lines.push(`errors: ${truncate(errs, 500).text}`);
  const warns = warningsOf(task);
  if (warns) lines.push(`non-fatal warnings: ${truncate(warns, 400).text}`);
  if (task.worktree) lines.push(`worktree: ${task.worktree.path} (branch ${task.worktree.branch})`);
  if (task.state === "done") {
    if (task.verifyResult) lines.push(verifyLine(task.verifyResult));
    const preview = presentAnswer(task, NOTIFY_PREVIEW_CHARS);
    if (preview.text) {
      lines.push("", preview.text);
      if (preview.truncated) {
        lines.push(`[preview only \u2014 call external_agent_status taskId="${task.id}" for the full answer]`);
      }
    } else {
      lines.push(`No answer text was parsed. Inspect with external_agent_status taskId="${task.id}".`);
    }
  } else {
    lines.push(`Inspect with external_agent_status taskId="${task.id}".`);
  }
  if (task.retainedWorktrees) lines.push(task.retainedWorktrees);
  try {
    pi.sendMessage(
      {
        customType: "external-agent",
        content: lines.join("\n"),
        display: true,
        details: {
          kind: "external-agent-notification",
          taskId: task.id,
          agent: task.agent,
          state: task.state,
          exitCode: task.exitCode,
          task: taskSnapshot(task)
        }
      },
      {
        deliverAs: task.notify,
        triggerTurn: task.notify !== "nextTurn"
      }
    );
    task.notified = true;
    taskRegistry.pendingNotificationIds.delete(task.id);
  } catch {
    taskRegistry.pendingNotificationIds.add(task.id);
  }
}
function isMeaningfulEvent(event) {
  return event.kind === "message" || event.kind === "reasoning" || event.kind === "tool";
}
function lastMeaningfulExcerpt(task) {
  for (let index = task.events.length - 1; index >= 0; index -= 1) {
    const event = task.events[index];
    if (isMeaningfulEvent(event)) return event.text.replace(/\s+/g, " ").trim().slice(0, 120);
  }
  return "(none yet)";
}
function medianOf(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}
function effectiveStallMs(task) {
  if (task.meaningfulIntervals.length < STALL_SAMPLE_MIN) return task.watchdogMs;
  return Math.min(Math.max(STALL_FACTOR * medianOf(task.meaningfulIntervals), STALL_FLOOR_MS), task.watchdogMs);
}
function stallQuiet(task, now) {
  return task.watchdogMs > 0 && now - task.lastEventAt >= effectiveStallMs(task);
}
function stallStruggling(task, now) {
  return task.watchdogMs > 0 && task.lastEventAt > task.lastMeaningfulEventAt && now - task.lastMeaningfulEventAt >= STRUGGLE_MS;
}
function stallKind(task, now) {
  if (stallQuiet(task, now)) return "quiet";
  if (stallStruggling(task, now)) return "struggling";
  return null;
}
function stallAnchor(task, stall) {
  return stall === "quiet" ? task.lastEventAt : task.lastMeaningfulEventAt;
}
function stallPhrase(task, stall, now) {
  if (stall === "quiet") return `quiet for ${fmtDuration(now - task.lastEventAt)}`;
  return `only warnings/errors for ${fmtDuration(now - task.lastMeaningfulEventAt)}; last meaningful: ${lastMeaningfulExcerpt(task)}`;
}
function stallNoticeDue(task, now, stall) {
  const anchor = stallAnchor(task, stall);
  if (task.lastWatchdogNoticeAt > 0 && anchor > task.lastWatchdogNoticeAt) {
    task.watchdogNotices = 0;
  }
  if (task.watchdogNotices >= MAX_WATCHDOG_NOTICES && task.lastWatchdogNoticeAt > anchor) return false;
  const spacing = stall === "quiet" ? effectiveStallMs(task) : STRUGGLE_MS;
  if (task.lastWatchdogNoticeAt > anchor && now - task.lastWatchdogNoticeAt < spacing) return false;
  return true;
}
function claimStallNotice(task, now) {
  task.lastWatchdogNoticeAt = now;
  task.watchdogNotices += 1;
}
function notifyWatchdog(pi, task, stall) {
  const now = stallClock.now();
  const stalledFor = now - stallAnchor(task, stall);
  const elapsed = fmtDuration((task.endedAt ?? now) - task.startedAt);
  const reason = stall === "quiet" ? `has been quiet for ${fmtDuration(stalledFor)}` : `has shown only warnings/errors for ${fmtDuration(stalledFor)}; last meaningful: ${lastMeaningfulExcerpt(task)}`;
  const ordinal = task.watchdogNotices + 1;
  const lines = [
    `External agent ${task.id} (${task.agent}) is still running but ${reason} (elapsed ${elapsed}).`,
    stall === "quiet" ? "This is a stall warning, not a completion. No action is required if the quiet is expected." : "This is a stall warning, not a completion. No action is required if the retries are expected.",
    `Inspect with external_agent_status taskId="${task.id}", or stop it with external_agent_stop if you judge it stuck.`
  ];
  if (ordinal >= MAX_WATCHDOG_NOTICES) {
    lines.push(`This is stall notice ${ordinal}; further notices for this stall streak are suppressed.`);
  }
  try {
    pi.sendMessage(
      {
        customType: "external-agent",
        content: lines.join("\n"),
        display: true,
        details: {
          kind: "external-agent-watchdog",
          taskId: task.id,
          agent: task.agent,
          state: task.state,
          stall,
          stalledForMs: stalledFor,
          task: taskSnapshot(task)
        }
      },
      {
        deliverAs: task.notify === "nextTurn" ? "nextTurn" : "steer",
        triggerTurn: task.notify !== "nextTurn"
      }
    );
    claimStallNotice(task, now);
  } catch {
  }
}
function scanWatchdogs() {
  const deliver = taskRegistry.notifyWatchdog;
  if (!deliver) return;
  const now = stallClock.now();
  for (const task of tasks.values()) {
    if (task.state !== "running") continue;
    if (task.notify === "off") continue;
    if (task.waiters?.size) continue;
    const stall = stallKind(task, now);
    if (!stall) continue;
    if (!stallNoticeDue(task, now, stall)) continue;
    deliver(task, stall);
  }
}
var stallTestApi = {
  task: (id) => tasks.get(id),
  record: (task, event) => pushEvent(task, event),
  quiet: stallQuiet,
  struggling: stallStruggling,
  kind: stallKind,
  effectiveMs: effectiveStallMs
};
function ensureWatchdogTimer() {
  if (taskRegistry.watchdogTimer) return;
  const timer = setInterval(scanWatchdogs, WATCHDOG_SCAN_INTERVAL_MS);
  timer.unref?.();
  taskRegistry.watchdogTimer = timer;
}
var WORKTREE_DIR = join2(".external-agent", "worktrees");
var RETAINED_LIST_MAX = 5;
var RETAINED_LIST_SHOWN = 3;
var execFileAsync = promisify(execFile);
async function runGit(args) {
  const { stdout, stderr } = await execFileAsync("git", args, { encoding: "utf8" });
  return { stdout, stderr };
}
function gitErrorTail(err) {
  const shaped = err;
  const text = shaped?.stderr?.trim() || shaped?.stdout?.trim() || (err instanceof Error ? err.message : String(err));
  return escapeTerminalControls(text.replace(/\s+/g, " ").trim().slice(0, 300));
}
async function findGitTopLevel(cwd) {
  try {
    const toplevel = (await runGit(["-C", cwd, "rev-parse", "--show-toplevel"])).stdout.trim();
    if (!toplevel) return { ok: false, reason: `git rev-parse --show-toplevel in ${escapeTerminalControls(cwd)} returned nothing` };
    return { ok: true, toplevel };
  } catch (err) {
    return {
      ok: false,
      reason: `${escapeTerminalControls(cwd)} is not inside a git repository (${gitErrorTail(err)}), so isolate cannot give the task its own worktree`
    };
  }
}
async function pathExists(target) {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}
async function excludeRuntimeDir(base) {
  try {
    const gitDir = (await runGit(["-C", base, "rev-parse", "--git-dir"])).stdout.trim();
    const excludePath = join2(resolve(base, gitDir), "info", "exclude");
    const existing = await readFile2(excludePath, "utf8").catch(() => "");
    if (existing.split("\n").some((line) => line.trim() === ".external-agent/")) return;
    await appendFile(excludePath, `${existing && !existing.endsWith("\n") ? "\n" : ""}.external-agent/
`, "utf8");
  } catch {
  }
}
async function createTaskWorktree(worktree) {
  const existed = await pathExists(worktree.path);
  try {
    await runGit(["-C", worktree.base, "worktree", "add", worktree.path, "-b", worktree.branch]);
    await excludeRuntimeDir(worktree.base);
    return { ok: true };
  } catch (err) {
    if (!existed) {
      await runGit(["-C", worktree.base, "worktree", "remove", "--force", worktree.path]).catch(() => void 0);
    }
    return {
      ok: false,
      reason: `git worktree add failed for ${escapeTerminalControls(worktree.path)} (${gitErrorTail(err)})`
    };
  }
}
function formatAge(ageMs) {
  const minutes = Math.max(0, Math.floor(ageMs / 6e4));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}
async function retainedWorktreesLine() {
  const bases = /* @__PURE__ */ new Set();
  for (const task of tasks.values()) {
    if (task.worktree) bases.add(task.worktree.base);
  }
  const entries = [];
  for (const base of bases) {
    const root = join2(base, WORKTREE_DIR);
    let dirents;
    try {
      dirents = await readdir(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const dirent of dirents) {
      if (!dirent.isDirectory()) continue;
      try {
        const info = await stat(join2(root, dirent.name));
        entries.push({ name: `ea-${dirent.name}`, ageMs: Date.now() - info.mtimeMs });
      } catch {
      }
    }
  }
  if (entries.length === 0) return void 0;
  entries.sort((a, b) => b.ageMs - a.ageMs);
  const shown = entries.length > RETAINED_LIST_MAX ? entries.slice(0, RETAINED_LIST_SHOWN) : entries;
  const labels = shown.map((entry) => `${entry.name}(${formatAge(entry.ageMs)})`);
  if (shown.length < entries.length) labels.push(`+${entries.length - shown.length} more`);
  return `retained worktrees: ${labels.join(", ")}`;
}
function createTask(agent, taskText, cwd, mode, notify, watchdogMs, dispatch, transport, preallocatedId) {
  const id = preallocatedId ?? nextId(agent);
  const startedAt = stallClock.now();
  const task = {
    id,
    agent,
    task: taskText,
    cwd,
    mode,
    dispatch,
    state: "running",
    proc: null,
    transport,
    answerStartIndex: 0,
    sessionAlive: transport === "persistent",
    dispatched: false,
    startedAt,
    lastEventAt: startedAt,
    lastMeaningfulEventAt: startedAt,
    meaningfulIntervals: [],
    events: [],
    stderr: "",
    exitCode: null,
    notify,
    notified: false,
    watchdogMs,
    lastWatchdogNoticeAt: 0,
    watchdogNotices: 0,
    eventSeq: 0,
    relayDepth: 0,
    relaysReceived: 0
  };
  tasks.set(task.id, task);
  notifyFleetChanged();
  ensureWatchdogTimer();
  return task;
}
function startTask(agent, taskText, cwd, mode, notify, watchdogMs, model, effort, extras = {}) {
  return hasSessionDriver(agent) ? startPersistentTask(agent, taskText, cwd, mode, notify, watchdogMs, model, effort, extras) : startOneshotTask(agent, taskText, cwd, mode, notify, watchdogMs, model, effort, extras);
}
function applyExtras(task, extras) {
  if (extras.templateLabel) task.templateLabel = extras.templateLabel;
  if (extras.verifyCommand) task.verifyCommand = extras.verifyCommand;
  if (extras.verifyTimeoutSeconds !== void 0) task.verifyTimeoutSeconds = extras.verifyTimeoutSeconds;
  if (extras.worktree) task.worktree = extras.worktree;
  if (extras.brief !== void 0) task.brief = extras.brief;
}
function worktreeReceipt(worktree) {
  return worktree ? { worktree: { path: worktree.path, branch: worktree.branch, base: worktree.base } } : {};
}
function startPersistentTask(agent, taskText, cwd, mode, notify, watchdogMs, model, effort, extras = {}) {
  const adapter = ADAPTERS[agent];
  const driver = SESSION_DRIVERS[agent]();
  const requestedModel = extras.requestedModel ?? model;
  const normalizedExtensions = normalizePiExtensions(extras.extensions);
  const dispatch = freezeDispatchReceipt({
    version: 1,
    executable: adapter.bin,
    // The session startup command, not a one-shot argv: the prompt is not in
    // it (it goes over the protocol), hence promptArgIndex -1.
    argv: [],
    promptArgIndex: -1,
    prompt: taskText,
    cwd,
    cwdForwardedToCli: driver.cwdForwardedToCli,
    stdin: driver.stdinFormat ?? "jsonrpc",
    shell: false,
    agent,
    provider: adapter.provider,
    requestedMode: mode,
    effectivePolicy: (adapter.sessionPolicy?.(mode) ?? `${adapter.session?.steerNote ?? "session"} (persistent session)`) + (agent === "pi" ? piExtensionPolicySuffix({ extensions: normalizedExtensions, noExtensions: extras.noExtensions }) : ""),
    readOnlyEnforcement: sessionReadOnlyEnforcement(agent, mode),
    model: model ? {
      requested: requestedModel,
      forwarded: modelForwardedOnSession(agent),
      note: requestedModel && requestedModel !== model ? `Resolved "${requestedModel}" -> "${model}"; ${modelSessionNote(agent, model)}` : modelSessionNote(agent, model)
    } : { forwarded: false, note: "No model override requested; target CLI/config selects the model." },
    effort: effort ? {
      requested: effort,
      forwarded: effortForwardedOnSession(agent),
      note: effortSessionNote(agent, effort)
    } : { forwarded: false, note: "No effort override requested; the target CLI/config default applies." },
    notify,
    watchdogMs,
    environment: INHERITED_ENVIRONMENT_NOTICE,
    transport: "persistent",
    ...extras.templateLabel ? { template: extras.templateLabel } : {},
    ...worktreeReceipt(extras.worktree)
  });
  const task = createTask(agent, taskText, cwd, mode, notify, watchdogMs, dispatch, "persistent", extras.taskId);
  applyExtras(task, extras);
  recordDispatch(task);
  task.driver = driver;
  if (agent === "pi") {
    const packageSources = (normalizedExtensions ?? []).filter(
      (entry) => !isPiLocalExtensionSource(entry) && !entry.startsWith("builtin:")
    );
    if (packageSources.length > 0) {
      pushEvent(task, {
        kind: "warning",
        text: `pi -e package/URL sources are resolved by pi at startup and may fetch packages over the network (the 5s pre-prompt get_state probe is best-effort): ${packageSources.join(", ")}`
      });
    }
  }
  const syncDriverSnapshot = () => {
    if (driver.argv.length > 0) {
      task.dispatch = freezeDispatchReceipt({ ...task.dispatch, argv: driver.argv });
    }
    if (driver.stderr) {
      task.stderr = driver.stderr.slice(0, MAX_STDERR_CHARS);
    }
  };
  driver.onEvent((event) => {
    pushEvent(task, event);
  });
  driver.onTurnEnd((outcome) => {
    settlePersistentTask(task, outcome);
  });
  driver.onExit((code) => {
    syncDriverSnapshot();
    task.sessionAlive = false;
    task.exitCode = code;
    clearIdleReap(task);
    if (task.state === "running") {
      task.state = "failed";
      task.endedAt = Date.now();
      if (!task.spawnError) {
        task.spawnError = piStderrErrorFallback(task.stderr, code);
      }
      startFinalize(task);
    }
    notifyFleetChanged();
  });
  const startPromise = driver.start({
    task: taskText,
    cwd,
    mode,
    model,
    effort,
    extensions: normalizedExtensions,
    noExtensions: extras.noExtensions
  });
  syncDriverSnapshot();
  startPromise.then(() => {
    syncDriverSnapshot();
  }).catch((err) => {
    syncDriverSnapshot();
    if (task.state === "running") {
      task.state = "failed";
      task.endedAt = Date.now();
      task.spawnError = err instanceof Error ? err.message : String(err);
      startFinalize(task);
    }
    task.sessionAlive = false;
    driver.kill();
    notifyFleetChanged();
  });
  return task;
}
function effortForwardedOnSession(_agent) {
  return true;
}
function effortSessionNote(agent, effort) {
  if (agent === "codebuddy") {
    return `Set inside the ACP session after model selection as session/set_config_option thought_level=${codebuddyEffortToken(effort)} (off maps to disabled); the token is validated against the selected model's advertised thought_level options and verified by echoed currentValue; on an unadvertised or missing thought_level option the session start fails before any prompt.`;
  }
  if (agent === "dsh") {
    return `Set inside the ACP session after model selection via session/set_config_option reasoning_effort: exact-first candidate resolution sends the first candidate among [${dshEffortCandidates(effort).join(", ")}] present in the selected model's advertised configOptions; never sends an unadvertised value and never substitutes "" (provider default, which can mean thinking enabled) for off; if no candidate is advertised the session start fails before any prompt.`;
  }
  if (agent === "pi") {
    return `Passed as --thinking "${effort}"; pi clamps an unsupported level to the model's thinkingLevelMap (persistent sessions emit a warning naming the applied level when clamped).`;
  }
  if (agent === "qoder") {
    return `Passed as --reasoning-effort ${qoderEffortArg(effort)} on the session launch argv ("off" is normalized to "none"); validated locally before spawn, and minimal is refused before any process starts.`;
  }
  if (agent === "kimi") {
    return `Set inside the ACP session as session/set_config_option thinking=${kimiThinkingToken(effort)}; kimi advertises that vocabulary per session, and a level it does not offer fails the start rather than being sent \u2014 so this \`forwarded\` claim is asserted before the handshake, and the session either delivers the level or fails loudly; it is never silently dropped.`;
  }
  return `Passed to the persistent session for "${effort}".`;
}
function modelForwardedOnSession(agent) {
  return true;
}
function modelSessionNote(agent, model) {
  if (agent === "codebuddy") {
    return `Set inside the ACP session as session/set_config_option model=${model}; "${model}" is checked against the model options advertised in session and verified by echoed currentValue, or the start is refused before any prompt.`;
  }
  if (agent === "dsh") {
    return `Set inside the ACP session as session/set_config_option model; "${model}" is resolved against session/new's advertised model choices and the exact advertised selector value is sent, or the start is refused.`;
  }
  if (agent === "kimi") {
    return `Set inside the ACP session as session/set_config_option model=${model}; kimi takes a raw model id there, not a provider/model pair.`;
  }
  return "Passed to the persistent session at startup.";
}
function pushEvent(task, event) {
  task.events.push(event);
  if (task.events.length > MAX_EVENTS) {
    task.events.shift();
    if (task.answerStartIndex > 0) task.answerStartIndex -= 1;
  }
  const now = stallClock.now();
  if (isMeaningfulEvent(event)) {
    task.meaningfulIntervals.push(now - task.lastMeaningfulEventAt);
    if (task.meaningfulIntervals.length > MEANINGFUL_INTERVAL_WINDOW) task.meaningfulIntervals.shift();
    task.lastMeaningfulEventAt = now;
  }
  task.lastEventAt = now;
  task.eventSeq += 1;
  let modelChanged = false;
  if (typeof event.model === "string" && event.model) {
    modelChanged = task.observedModel !== event.model;
    task.observedModel = event.model;
  }
  if (typeof event.contextTokens === "number" && Number.isFinite(event.contextTokens)) {
    task.contextTokens = event.contextTokens;
  }
  meterUsageEvent(task, event);
  if (modelChanged || event.kind === "error") notifyFleetChanged();
}
function settlePersistentTask(task, outcome) {
  if (task.state !== "running") return;
  task.state = outcome.status === "cancelled" ? "stopped" : outcome.status;
  task.endedAt = Date.now();
  if (outcome.error) task.spawnError = outcome.error;
  startFinalize(task);
  if (task.state === "stopped") {
    reclaimSession(task);
    notifyFleetChanged();
    return;
  }
  scheduleIdleReap(task);
  notifyFleetChanged();
}
function scheduleIdleReap(task, delayMs = IDLE_REAP_MS) {
  clearIdleReap(task);
  task.idleReapTimer = setTimeout(() => reclaimSession(task), Math.max(0, delayMs));
  task.idleReapTimer.unref?.();
}
function clearIdleReap(task) {
  if (task.idleReapTimer) {
    clearTimeout(task.idleReapTimer);
    task.idleReapTimer = void 0;
  }
}
function reclaimSession(task) {
  clearIdleReap(task);
  if (!task.sessionAlive) return;
  task.sessionAlive = false;
  notifyFleetChanged();
  task.driver?.kill();
}
function closeIdleSession(task) {
  if (tasks.get(task.id) !== task) return false;
  if (task.state === "running" || !task.sessionAlive || task.driver?.alive === false) return false;
  reclaimSession(task);
  return true;
}
function beginFollowUpTurn(task) {
  task.answerStartIndex = task.events.length;
  task.state = "running";
  task.endedAt = void 0;
  task.notified = false;
  task.exitCode = null;
  task.spawnError = void 0;
  const now = stallClock.now();
  task.lastEventAt = now;
  task.lastMeaningfulEventAt = now;
  task.watchdogNotices = 0;
  clearIdleReap(task);
  notifyFleetChanged();
}
async function runFollowUpTurn(task, message) {
  if (!task.driver) throw new Error("no session driver");
  const driver = task.driver;
  const prior = {
    state: task.state,
    endedAt: task.endedAt,
    notified: task.notified,
    exitCode: task.exitCode,
    spawnError: task.spawnError,
    answerStartIndex: task.answerStartIndex,
    lastEventAt: task.lastEventAt,
    lastMeaningfulEventAt: task.lastMeaningfulEventAt,
    watchdogNotices: task.watchdogNotices
  };
  const seqBefore = task.eventSeq;
  beginFollowUpTurn(task);
  try {
    await driver.followUp(message);
  } catch (err) {
    if (task.state === "running" && task.eventSeq === seqBefore) {
      task.state = prior.state;
      task.endedAt = prior.endedAt;
      task.notified = prior.notified;
      task.exitCode = prior.exitCode;
      task.spawnError = prior.spawnError;
      task.answerStartIndex = prior.answerStartIndex;
      task.lastEventAt = prior.lastEventAt;
      task.lastMeaningfulEventAt = prior.lastMeaningfulEventAt;
      task.watchdogNotices = prior.watchdogNotices;
      clearIdleReap(task);
      if (task.sessionAlive && driver.alive) {
        const base = typeof prior.endedAt === "number" ? prior.endedAt : prior.lastEventAt;
        scheduleIdleReap(task, base + IDLE_REAP_MS - Date.now());
      }
    }
    notifyFleetChanged();
    throw err;
  }
}
function failBeforeStart(task, reason) {
  task.state = "failed";
  task.endedAt = Date.now();
  task.spawnError = reason;
  task.notified = true;
  task.finalizePromise = Promise.resolve();
  notifyFleetChanged();
  return task;
}
function startOneshotTask(agent, taskText, cwd, mode, notify, watchdogMs, model, effort, extras = {}) {
  const adapter = ADAPTERS[agent];
  const adapterDispatch = adapter.buildDispatch({
    task: taskText,
    cwd,
    mode,
    model,
    effort,
    extensions: extras.extensions,
    noExtensions: extras.noExtensions
  });
  if (!Number.isInteger(adapterDispatch.promptArgIndex) || adapterDispatch.promptArgIndex < 0 || adapterDispatch.argv[adapterDispatch.promptArgIndex] !== taskText) {
    throw new Error(`Adapter ${agent} produced an invalid dispatch receipt.`);
  }
  const requestedModel = extras.requestedModel ?? model;
  const dispatch = freezeDispatchReceipt({
    version: 1,
    executable: adapter.bin,
    argv: [...adapterDispatch.argv],
    promptArgIndex: adapterDispatch.promptArgIndex,
    prompt: taskText,
    cwd,
    cwdForwardedToCli: adapterDispatch.cwdForwardedToCli,
    stdin: "ignored",
    shell: false,
    agent,
    provider: adapter.provider,
    requestedMode: mode,
    effectivePolicy: adapterDispatch.effectivePolicy,
    readOnlyEnforcement: adapterDispatch.readOnlyEnforcement,
    model: model && requestedModel && requestedModel !== model ? {
      ...adapterDispatch.model,
      requested: requestedModel,
      note: `Resolved "${requestedModel}" -> "${model}"; ${adapterDispatch.model.note}`
    } : { ...adapterDispatch.model },
    effort: { ...adapterDispatch.effort },
    notify,
    watchdogMs,
    environment: INHERITED_ENVIRONMENT_NOTICE,
    transport: "oneshot",
    ...extras.templateLabel ? { template: extras.templateLabel } : {},
    ...worktreeReceipt(extras.worktree)
  });
  const task = createTask(agent, taskText, cwd, mode, notify, watchdogMs, dispatch, "oneshot", extras.taskId);
  applyExtras(task, extras);
  if (adapterDispatch.refusal) {
    meter.recordRefused("adapter refusal");
    return failBeforeStart(task, adapterDispatch.refusal);
  }
  if (adapterDispatch.warning) pushEvent(task, { kind: "warning", text: adapterDispatch.warning });
  recordDispatch(task);
  let proc;
  try {
    proc = spawn3(task.dispatch.executable, task.dispatch.argv, {
      cwd: task.dispatch.cwd,
      stdio: ["ignore", "pipe", "pipe"],
      // Adapter-contributed env is merged OVER the inherited environment,
      // never a replacement: it carries what the CLI needs (dsh's
      // DSH_PERMISSION_MODE) without removing the rest, and an undefined
      // value deletes a key instead (dsh: an inherited DSH_HOME, which
      // would resolve a different home than the provisioned one).
      env: adapterDispatch.env ? mergeSpawnEnv(process.env, adapterDispatch.env) : process.env
    });
  } catch (err) {
    return failBeforeStart(task, err instanceof Error ? err.message : String(err));
  }
  task.proc = proc;
  keepAwakeWhileRunning(proc.pid);
  proc.on("error", (err) => {
    if (task.state === "stopped") return;
    task.state = "failed";
    task.endedAt = Date.now();
    task.spawnError = err.message;
    startFinalize(task);
    notifyFleetChanged();
  });
  const parseEventLine = adapter.createEventParser?.() ?? ((line) => adapter.parseEvent(line));
  let buffer = "";
  proc.stdout?.setEncoding("utf8");
  proc.stdout?.on("data", (chunk) => {
    buffer += chunk;
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const raw of lines) {
      const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
      if (!line.trim()) continue;
      const event = parseEventLine(line);
      if (!event) continue;
      pushEvent(task, event);
    }
  });
  proc.stderr?.setEncoding("utf8");
  proc.stderr?.on("data", (chunk) => {
    if (task.stderr.length < MAX_STDERR_CHARS) task.stderr += chunk;
  });
  proc.on("close", (code) => {
    if (buffer.trim()) {
      const event = parseEventLine(buffer.trim());
      if (event) pushEvent(task, event);
    }
    task.exitCode = code;
    task.endedAt = Date.now();
    if (task.state === "stopped") {
      task.notified = true;
      notifyFleetChanged();
      return;
    }
    task.state = code === 0 && !errorsOf(task) ? "done" : "failed";
    startFinalize(task);
    notifyFleetChanged();
  });
  return task;
}
function stopTask(task) {
  if (task.state !== "running") return false;
  task.state = "stopped";
  task.endedAt = Date.now();
  if (task.transport === "persistent" && task.driver) {
    const driver = task.driver;
    void driver.cancel().catch(() => void 0).finally(() => {
      setTimeout(() => {
        if (task.sessionAlive) reclaimSession(task);
      }, CANCEL_ESCALATE_MS).unref?.();
    });
    task.notified = true;
    notifyFleetChanged();
    return true;
  }
  if (!task.proc) return false;
  try {
    task.proc.kill("SIGTERM");
    const proc = task.proc;
    setTimeout(() => {
      if (proc.exitCode === null && proc.signalCode === null) {
        try {
          proc.kill("SIGKILL");
        } catch {
        }
      }
    }, 3e3).unref?.();
  } catch {
    return false;
  }
  notifyFleetChanged();
  return true;
}
function piStderrErrorFallback(stderr, code) {
  return piStderrErrorLine(stderr) || `session process exited (exit code ${code ?? "unknown"})`;
}
function resolvePiLocalExtensionPath(entry, baseDir) {
  let value = entry.trim();
  if (value === "~") value = homedir2();
  else if (value.startsWith("~/")) value = join2(homedir2(), value.slice(2));
  if (value.startsWith("file://")) {
    try {
      value = fileURLToPath2(value);
    } catch {
    }
  }
  return isAbsolute(value) ? value : resolve(baseDir, value);
}
function validateDispatch(agent, mode, cwd, effort, conflictCwd = cwd, piExtensions = {}, sourceBaseCwd) {
  const adapter = ADAPTERS[agent];
  const explicitExtensions = normalizePiExtensions(piExtensions.extensions) ?? [];
  const rawHasExtensions = Array.isArray(piExtensions.extensions) ? piExtensions.extensions.length > 0 : piExtensions.extensions !== void 0;
  const touchesExtensionConfig = rawHasExtensions || piExtensions.noExtensions !== void 0;
  if (touchesExtensionConfig && agent !== "pi") {
    return { ok: false, reason: `extensions and noExtensions are pi-only options (requested agent "${agent}").` };
  }
  if (agent === "pi") {
    const entryError = piExtensionEntriesError(piExtensions.extensions);
    if (entryError) return { ok: false, reason: entryError };
    if (mode === "readonly" && (piExtensions.noExtensions === false || explicitExtensions.length > 0)) {
      return {
        ok: false,
        reason: "pi readonly cannot enable extensions: extension code runs unsandboxed at load and in hooks, and extension tools can shadow allowlisted names (e.g. 'read') even under --tools read,grep,find,ls. Use write/yolo knowing pi is unsandboxed, or agent 'qoder' in readonly for harness-pinned Read,Grep,Glob,WebSearch,WebFetch."
      };
    }
    const childCwd = conflictCwd;
    const localCheckBase = sourceBaseCwd ?? (existsSync(childCwd) ? childCwd : cwd);
    for (const entry of explicitExtensions) {
      if (!isPiLocalExtensionSource(entry)) continue;
      const resolved = resolvePiLocalExtensionPath(entry, localCheckBase);
      if (!existsSync(resolved)) {
        return {
          ok: false,
          reason: `pi extension path does not exist: ${entry} (checked at ${resolved} against ${localCheckBase}` + (localCheckBase !== childCwd ? `; pi resolves relative entries against child cwd ${childCwd}` : "") + `). Pass an existing file/directory (include the extension filename such as .ts) or builtin:<name>; prefer absolute paths.`
        };
      }
    }
  }
  const minMode = adapter.minMode ?? "readonly";
  if (MODE_RANK[mode] < MODE_RANK[minMode]) {
    return {
      ok: false,
      reason: `${agent} is ${minMode}-only (requested "${mode}")` + (adapter.minModeNote ? `: ${adapter.minModeNote}` : ".") + ` Pick an agent with a lower tier (${AGENT_IDS.filter((i) => (ADAPTERS[i].minMode ?? "readonly") === "readonly").join(", ")}).`
    };
  }
  if (MODE_RANK[mode] > MODE_RANK[adapter.maxMode]) {
    const reason = !adapter.enforcesReadOnly ? `${agent} has no harness-enforced sandbox, so ${mode} mode cannot be bounded. Run it read-only and apply changes yourself, or pick an agent that enforces read-only (${AGENT_IDS.filter((i) => ADAPTERS[i].enforcesReadOnly).join(", ")}).` : `${agent} is capped at "${adapter.maxMode}" mode (requested "${mode}").`;
    return { ok: false, reason };
  }
  if (effort) {
    const supported = adapter.supportedEfforts;
    if (!supported) {
      return {
        ok: false,
        reason: `${agent} has no reasoning-effort control. Drop the effort parameter or pick an agent that supports one (${AGENT_IDS.filter((i) => ADAPTERS[i].supportedEfforts).join(", ")}).`
      };
    }
    if (!supported.includes(effort)) {
      return { ok: false, reason: `${agent} supports effort levels ${supported.join(", ")} (requested "${effort}").` };
    }
  }
  if (mode !== "readonly") {
    const conflict = [...tasks.values()].find((t) => t.state === "running" && t.mode !== "readonly" && t.cwd === conflictCwd);
    if (conflict) {
      return {
        ok: false,
        reason: `${conflict.id} is already running a ${conflict.mode} task in ${escapeTerminalControls(conflictCwd)}. Stop it first (external_agent_stop) or dispatch to a different directory.`
      };
    }
  }
  return { ok: true };
}
var STEER_AGENTS = STEER_AGENT_IDS.join(", ") || "(none)";
var FOLLOWUP_AGENTS = FOLLOWUP_AGENT_IDS.join(", ") || "(none)";
function requireCapableTask(taskId, capability) {
  if (typeof taskId !== "string" || !taskId) {
    return { error: `Missing taskId. Known: ${[...tasks.keys()].join(", ") || "(none)"}` };
  }
  const task = tasks.get(taskId);
  if (!task) return { error: `Unknown taskId "${taskId}". Known: ${[...tasks.keys()].join(", ") || "(none)"}` };
  const supportedList = capability === "steer" ? STEER_AGENTS : FOLLOWUP_AGENTS;
  if (task.transport !== "persistent" || !task.driver) {
    return {
      error: `${task.agent} runs as a one-shot process, so it cannot be ${capability === "steer" ? "steered" : "continued"} (${task.id}). ${capability === "steer" ? "Steering" : "Follow-up"} is available for: ${supportedList}.`
    };
  }
  const supportedByAgent = capability === "steer" ? ADAPTERS[task.agent].session?.steer : ADAPTERS[task.agent].session?.followUp;
  if (!supportedByAgent) {
    return {
      error: `${task.agent} does not support ${capability === "steer" ? "mid-run steering" : "follow-up"} (${task.id}). ${capability === "steer" ? "Steering" : "Follow-up"} is available for: ${supportedList}.`
    };
  }
  return { task };
}
function toolListApiFrom(pi) {
  if (typeof pi.getActiveTools !== "function" || typeof pi.setActiveTools !== "function") return void 0;
  return { getActiveTools: () => pi.getActiveTools(), setActiveTools: (names) => pi.setActiveTools(names) };
}
function parkLazyTools(state) {
  const active = state.getActiveTools?.();
  if (!active || !state.setActiveTools) return;
  const parked = active.filter((name) => !isLazyTool(name));
  if (parked.length === active.length) return;
  state.setActiveTools(parked);
}
function addLazyTools(state) {
  const active = state.getActiveTools?.();
  if (!active || !state.setActiveTools) return;
  const missing = LAZY_TOOL_NAMES.filter((name) => !active.includes(name));
  if (missing.length > 0) state.setActiveTools([...active, ...missing]);
}
function activateLazyTools() {
  const state = taskRegistry.toolActivation;
  if (!state || state.activated) return false;
  state.activated = true;
  addLazyTools(state);
  return true;
}
function recordDispatch(task) {
  task.dispatched = true;
  meter.recordDispatch(task.id);
  if (activateLazyTools()) task.activatedNow = true;
  notifyFleetChanged();
}
function armToolActivation(pi, reason) {
  const api = toolListApiFrom(pi);
  const state = taskRegistry.toolActivation ??= { activated: false };
  state.getActiveTools = api?.getActiveTools;
  state.setActiveTools = api?.setActiveTools;
  if (reason === "reload" && state.activated) {
    addLazyTools(state);
    return;
  }
  state.activated = false;
  parkLazyTools(state);
}
function sessionStarted(pi, event) {
  taskRegistry.notifySettled = (task) => notifySettled(pi, task);
  taskRegistry.notifyWatchdog = (task, stall) => notifyWatchdog(pi, task, stall);
  ensureWatchdogTimer();
  armToolActivation(pi, event?.reason);
  for (const task of tasks.values()) task.waiters?.clear();
  for (const taskId of [...taskRegistry.pendingNotificationIds]) {
    const task = tasks.get(taskId);
    if (task) notifyTaskSettled(task);
    else taskRegistry.pendingNotificationIds.delete(taskId);
  }
  for (const task of tasks.values()) {
    if (!task.notified && task.state !== "running") notifyTaskSettled(task);
  }
  notifyFleetChanged();
}
function sessionShutdown(event) {
  taskRegistry.notifySettled = void 0;
  taskRegistry.notifyWatchdog = void 0;
  taskRegistry.notifyFleet = void 0;
  if (event.reason === "reload") return;
  taskRegistry.meter = void 0;
  taskRegistry.fleetWidgetMode = void 0;
  if (taskRegistry.watchdogTimer) {
    clearInterval(taskRegistry.watchdogTimer);
    taskRegistry.watchdogTimer = void 0;
  }
  taskRegistry.toolActivation = void 0;
  taskRegistry.pendingNotificationIds.clear();
  for (const task of tasks.values()) {
    clearIdleReap(task);
    stopTask(task);
    reclaimSession(task);
  }
  tasks.clear();
  taskRegistry.sequence = 0;
}

// src/fleet-ui.ts
var FLEET_WIDGET_KEY = "external-agent-fleet";
var FLEET_STATUS_KEY = "external-agent";
var PLAIN_THEME = {
  fg: (_color, text) => text,
  bold: (text) => text
};
var OVERLAY_OPTIONS = {
  overlay: true,
  overlayOptions: { anchor: "center", width: "88%", maxHeight: "82%", margin: 1 }
};
function isTuiContext(value) {
  if (!value || typeof value !== "object") return false;
  const ctx = value;
  return ctx.mode === "tui" && !!ctx.ui && typeof ctx.ui === "object" && typeof ctx.ui.setWidget === "function";
}
function statusColor(row) {
  if (row.refused || row.statusLabel === "refused") return "dim";
  switch (row.statusLabel) {
    case "active":
      return "accent";
    case "inactive":
      return "muted";
    case "done":
      return "success";
    case "failed":
      return "error";
    case "stopped":
      return "warning";
    default:
      return row.bucket === "active" ? "accent" : row.bucket === "inactive" ? "muted" : "dim";
  }
}
function coloredSegment(text, color, theme, bold = false) {
  const out = color ? theme.fg(color, text) : text;
  return bold ? theme.bold(out) : out;
}
function isVisibleMode(mode, snap) {
  if (mode === "off") return false;
  if (mode === "always") return snap.counts.dispatched > 0;
  return snap.counts.active + snap.counts.inactive > 0;
}
function nextModeOf(mode) {
  return mode === "auto" ? "always" : mode === "always" ? "off" : "auto";
}
function renderFleetWidgetLines(snapshot, width, theme, maxTaskRows = 5) {
  const w = Math.max(0, Math.floor(width));
  if (w === 0) return [];
  const limit = Math.max(0, Math.floor(maxTaskRows));
  const lines = [
    theme.bold(theme.fg("accent", truncateDisplay(`External agents \xB7 ${formatFleetCountsLine(snapshot, false)}`, w)))
  ];
  const shown = snapshot.rows.slice(0, limit);
  for (const row of shown) {
    if (w < 10) {
      lines.push(theme.fg("text", truncateDisplay(`${row.statusLabel} ${row.brief}`, w)));
      continue;
    }
    const fixed = [
      { text: row.statusLabel, cols: 8, color: statusColor(row) }
    ];
    if (w >= 26) fixed.push({ text: row.id, cols: 10, color: "text" });
    if (w >= 72) fixed.push({ text: row.modelLabel, cols: w >= 76 ? 24 : 20, color: "muted" });
    const briefCols = w - fixed.reduce((sum, seg) => sum + seg.cols, 0) - fixed.length;
    if (briefCols < 1) {
      lines.push(theme.fg("text", truncateDisplay(`${row.statusLabel} ${row.brief}`, w)));
      continue;
    }
    const parts = fixed.map((seg) => coloredSegment(fitDisplay(seg.text, seg.cols), seg.color, theme));
    parts.push(coloredSegment(fitDisplay(row.brief, briefCols), "dim", theme));
    lines.push(parts.join(" "));
  }
  if (snapshot.rows.length > limit) {
    lines.push(theme.fg("dim", truncateDisplay(`+${snapshot.rows.length - limit} more \xB7 /external_agent_fleet`, w)));
  }
  return lines;
}
function renderColumns(fixed, last, width, theme, boldLast = false) {
  const fixedCols = fixed.reduce((sum, seg) => sum + seg.cols, 0);
  const lastCols = width - fixedCols - fixed.length;
  if (lastCols < 1) return coloredSegment(truncateDisplay(last.text, width), last.color, theme);
  const parts = fixed.map((seg) => coloredSegment(fitDisplay(seg.text, seg.cols), seg.color, theme));
  parts.push(coloredSegment(fitDisplay(last.text, lastCols), last.color, theme, boldLast));
  return parts.join(" ");
}
function createFleetOverlayComponent(opts) {
  const theme = opts.theme ?? PLAIN_THEME;
  const getSnapshot = opts.getSnapshot ?? (() => buildFleetSnapshot(tasks.values(), opts.getTotalsFor ?? ((id) => taskRegistry.meter?.totalsFor(id))));
  let selected = 0;
  let scrollOffset = 0;
  let showDetails = true;
  let closed = false;
  let disposed = false;
  const requestRender = () => {
    try {
      opts.tui?.requestRender?.();
    } catch {
    }
  };
  const close = () => {
    if (closed) return;
    closed = true;
    try {
      opts.done(void 0);
    } catch {
    }
  };
  const kbMatches = (data, action) => {
    try {
      return typeof opts.keybindings?.matches === "function" ? Boolean(opts.keybindings.matches(data, action)) : false;
    } catch {
      return false;
    }
  };
  const overlayColumns = (width) => {
    const fixed = [
      { text: ">", label: " ", cols: 1 },
      { text: "", label: "status", cols: 8 }
    ];
    if (width >= 36) fixed.push({ text: "", label: "task", cols: width >= 100 ? 14 : 10 });
    if (width >= 64) fixed.push({ text: "", label: "agent", cols: 8 });
    if (width >= 84) fixed.push({ text: "", label: "model", cols: width >= 96 ? 24 : 18 });
    if (width >= 108) fixed.push({ text: "", label: "ctx", cols: 11 });
    return fixed;
  };
  return {
    invalidate() {
    },
    dispose() {
      disposed = true;
    },
    render(rawWidth) {
      const width = Math.max(0, Math.floor(rawWidth));
      if (width === 0) return [];
      const snap = getSnapshot();
      const count = snap.rows.length;
      if (count === 0) {
        selected = 0;
        scrollOffset = 0;
      } else {
        selected = Math.max(0, Math.min(count - 1, selected));
      }
      const { counts } = snap;
      const headerLines = [
        theme.bold(theme.fg("accent", truncateDisplay(`External agents \u2014 ${formatFleetCountsLine(snap, false)}`, width))),
        theme.fg(
          "muted",
          truncateDisplay(
            `Turn outcomes: ${counts.done} done \xB7 ${counts.failed} failed \xB7 ${counts.stopped} stopped` + (counts.refused > 0 ? ` \xB7 ${counts.refused} refused` : ""),
            width
          )
        ),
        theme.fg(
          "dim",
          truncateDisplay(
            `active = running \xB7 inactive = idle session (reusable, ${Math.round(IDLE_REAP_MS / 6e4)}m reap) \xB7 ended = closed`,
            width
          )
        )
      ];
      const detailLines = [];
      const selectedRow = count > 0 ? snap.rows[selected] : void 0;
      if (!selectedRow) {
        detailLines.push(theme.fg("dim", truncateDisplay("No task selected", width)));
      } else if (!showDetails) {
        detailLines.push(
          theme.fg(
            "text",
            truncateDisplay(`> ${selectedRow.id} \xB7 ${selectedRow.statusLabel} \xB7 ${selectedRow.modelLabel} \xB7 ${selectedRow.brief}`, width)
          )
        );
      } else {
        const sourceText = selectedRow.modelSource === "observed" ? "observed" : selectedRow.modelSource === "requested" ? "requested, unconfirmed" : "default";
        const modelText = `model: ${escapeTerminalControls(selectedRow.modelLabel)} (${sourceText})` + (selectedRow.requestedModel && selectedRow.requestedModel !== selectedRow.modelLabel ? ` \xB7 requested: ${escapeTerminalControls(selectedRow.requestedModel)}` : "");
        let sessionText = `session: ${selectedRow.bucket}`;
        if (selectedRow.bucket === "inactive") {
          sessionText += ` \xB7 idle left ${fmtDuration(selectedRow.idleRemainingMs ?? 0)}`;
        } else if (selectedRow.bucket === "active") {
          sessionText += ` \xB7 quiet ${fmtDuration(selectedRow.quietMs)}`;
        }
        if (selectedRow.compacting) sessionText += " \xB7 compacting";
        const ctxLabel = formatContextLabel(selectedRow.contextTokens, selectedRow.contextWindow);
        const u = selectedRow.usage;
        const usageText = u ? `in/out/cached ${u.in ?? 0}/${u.out ?? 0}/${u.cached ?? 0}` + (typeof u.costUsd === "number" ? ` \xB7 $${u.costUsd.toFixed(4)}` : "") : "";
        const ctxUsage = [ctxLabel, usageText].filter((part) => Boolean(part)).join(" \xB7 ") || "ctx/usage: \u2014";
        detailLines.push(
          theme.fg("text", truncateDisplay(`brief: ${selectedRow.brief}`, width)),
          theme.fg("text", truncateDisplay(modelText, width)),
          theme.fg("muted", truncateDisplay(sessionText, width)),
          theme.fg("muted", truncateDisplay(ctxUsage, width)),
          theme.fg("dim", truncateDisplay(`cwd: ${escapeTerminalControls(selectedRow.task.cwd ?? "")}`, width))
        );
        if (selectedRow.lastError) {
          detailLines.push(theme.fg("error", truncateDisplay(`error: ${escapeTerminalControls(selectedRow.lastError)}`, width)));
        } else if (selectedRow.lastActivity) {
          detailLines.push(theme.fg("dim", truncateDisplay(`last: ${escapeTerminalControls(selectedRow.lastActivity)}`, width)));
        }
      }
      const termRows = Math.max(8, Math.floor(Number(opts.tui?.terminal?.rows) || 30));
      const maxOverlayLines = Math.max(8, Math.floor(termRows * 0.82));
      const cols = overlayColumns(width);
      const showColumnHeader = count > 0;
      const nonListLines = headerLines.length + (showColumnHeader ? 1 : 0) + 1 + detailLines.length + 1;
      const listRows = Math.max(
        1,
        Math.min(
          14,
          Math.max(3, Math.floor(termRows * 0.82) - 10 - detailLines.length),
          maxOverlayLines - nonListLines
        )
      );
      if (count > 0) {
        if (selected < scrollOffset) scrollOffset = selected;
        if (selected >= scrollOffset + listRows) scrollOffset = selected - listRows + 1;
        scrollOffset = Math.max(0, Math.min(Math.max(0, count - listRows), scrollOffset));
      }
      const out = [...headerLines];
      if (showColumnHeader) {
        const fixedPlain = cols.map((c) => ({ text: c.label, cols: c.cols, color: "muted" }));
        const lastCols = width - fixedPlain.reduce((s, seg) => s + seg.cols, 0) - fixedPlain.length;
        const parts = fixedPlain.map((seg) => coloredSegment(fitDisplay(seg.text, seg.cols), seg.color, theme));
        if (lastCols > 0) parts.push(coloredSegment(fitDisplay("brief", lastCols), "muted", theme));
        out.push(parts.join(" "));
      }
      if (count === 0) {
        out.push(theme.fg("dim", truncateDisplay("(no external agent tasks in this session)", width)));
      } else {
        const windowRows = snap.rows.slice(scrollOffset, scrollOffset + listRows);
        windowRows.forEach((row, idx) => {
          const rowIndex = scrollOffset + idx;
          const isSel = rowIndex === selected;
          const fixed = cols.map((c, colIdx) => {
            let text = "";
            if (colIdx === 0) text = isSel ? ">" : " ";
            else if (c.label === "status") text = row.statusLabel;
            else if (c.label === "task") text = row.id;
            else if (c.label === "agent") text = row.agent;
            else if (c.label === "model") text = row.modelLabel;
            else if (c.label === "ctx") text = formatContextCompact(row.contextTokens, row.contextWindow) ?? "";
            const color = colIdx === 0 ? isSel ? "accent" : void 0 : c.label === "status" ? statusColor(row) : c.label === "task" ? "text" : "muted";
            return { text, cols: c.cols, color };
          });
          out.push(renderColumns(fixed, { text: row.brief, color: isSel ? "text" : "dim" }, width, theme));
        });
      }
      const above = count > 0 ? scrollOffset : 0;
      const below = count > 0 ? Math.max(0, count - (scrollOffset + listRows)) : 0;
      const scrollText = (above > 0 ? `+${above} more above` : "top") + ` \xB7 ${count > 0 ? `${selected + 1}/${count}` : "0/0"} \xB7 ` + (below > 0 ? `+${below} more below` : "end");
      out.push(theme.fg("dim", truncateDisplay(scrollText, width)));
      out.push(...detailLines);
      const mode = taskRegistry.fleetWidgetMode ?? "auto";
      out.push(
        theme.fg(
          "dim",
          truncateDisplay(`\u2191/\u2193 or j/k select \xB7 Enter/Tab details \xB7 x close idle session \xB7 w widget:${mode} \xB7 q/Esc close`, width)
        )
      );
      return out.slice(0, maxOverlayLines);
    },
    handleInput(data) {
      if (closed || disposed) return;
      if (kbMatches(data, "tui.select.cancel") || data === "\x1B" || data === "q" || data === "") {
        close();
        return;
      }
      if (kbMatches(data, "tui.select.up") || data === "\x1B[A" || data === "\x1BOA" || data === "k") {
        const count = getSnapshot().rows.length;
        selected = count > 0 ? Math.max(0, selected - 1) : 0;
        requestRender();
        return;
      }
      if (kbMatches(data, "tui.select.down") || data === "\x1B[B" || data === "\x1BOB" || data === "j") {
        const count = getSnapshot().rows.length;
        selected = count > 0 ? Math.min(count - 1, selected + 1) : 0;
        requestRender();
        return;
      }
      if (kbMatches(data, "tui.select.confirm") || data === "\r" || data === "\n" || data === "	") {
        showDetails = !showDetails;
        requestRender();
        return;
      }
      if (data === "x") {
        const snap = getSnapshot();
        const row = snap.rows[selected];
        if (row && row.bucket === "inactive" && !row.refused && opts.closeIdleSession) {
          try {
            opts.closeIdleSession(row.task);
          } catch {
          }
          try {
            opts.onRefresh?.();
          } catch {
          }
        }
        requestRender();
        return;
      }
      if (data === "w") {
        if (opts.onCycleWidgetMode) {
          try {
            opts.onCycleWidgetMode();
          } catch {
            taskRegistry.fleetWidgetMode = nextModeOf(taskRegistry.fleetWidgetMode ?? "auto");
          }
        } else {
          taskRegistry.fleetWidgetMode = nextModeOf(taskRegistry.fleetWidgetMode ?? "auto");
        }
        requestRender();
      }
    }
  };
}
function createFleetUi(options = {}) {
  let ctxRef;
  let tuiRef;
  let widgetMounted = false;
  let timer;
  let pendingMicrotask = false;
  let generation = 0;
  let sessionActive = false;
  const getSnapshot = () => buildFleetSnapshot(tasks.values(), options.getTotalsFor ?? ((id) => taskRegistry.meter?.totalsFor(id)));
  const clearTimer = () => {
    if (timer !== void 0) {
      clearInterval(timer);
      timer = void 0;
    }
  };
  const syncTimer = (snap) => {
    const shouldRun = sessionActive && !!ctxRef && (widgetMounted || snap.counts.active > 0);
    if (shouldRun && timer === void 0) {
      timer = setInterval(() => {
        refresh();
      }, 2e3);
      timer.unref?.();
    } else if (!shouldRun) {
      clearTimer();
    }
  };
  const applyToContext = (target, snap) => {
    const visible = isVisibleMode(taskRegistry.fleetWidgetMode ?? "auto", snap);
    if (visible && !widgetMounted) {
      widgetMounted = true;
      try {
        target.ui.setWidget(
          FLEET_WIDGET_KEY,
          (tui, theme) => {
            tuiRef = tui;
            return {
              render(renderWidth) {
                return renderFleetWidgetLines(getSnapshot(), renderWidth, theme ?? PLAIN_THEME, 5);
              },
              invalidate() {
              },
              dispose() {
              }
            };
          },
          { placement: "aboveEditor" }
        );
      } catch {
        widgetMounted = false;
      }
    } else if (!visible && widgetMounted) {
      widgetMounted = false;
      tuiRef = void 0;
      try {
        target.ui.setWidget(FLEET_WIDGET_KEY, void 0);
      } catch {
      }
    }
    if (typeof target.ui.setStatus === "function") {
      try {
        const status = snap.counts.dispatched === 0 ? void 0 : formatFleetFooterStatus(snap);
        target.ui.setStatus(FLEET_STATUS_KEY, status);
      } catch {
      }
    }
  };
  const refresh = () => {
    if (!sessionActive || !ctxRef) return;
    const snap = getSnapshot();
    applyToContext(ctxRef, snap);
    syncTimer(snap);
    if (widgetMounted) {
      try {
        tuiRef?.requestRender?.();
      } catch {
      }
    }
  };
  const scheduleRefresh = () => {
    if (!sessionActive || !ctxRef || pendingMicrotask) return;
    pendingMicrotask = true;
    const gen = generation;
    queueMicrotask(() => {
      pendingMicrotask = false;
      if (gen !== generation || !sessionActive || !ctxRef) return;
      refresh();
    });
  };
  const boundHandler = () => scheduleRefresh();
  const session = {
    onSessionStart(ctx) {
      if (sessionActive || timer !== void 0) {
        session.onSessionShutdown();
      }
      if (!isTuiContext(ctx)) return;
      ctxRef = ctx;
      tuiRef = void 0;
      widgetMounted = false;
      sessionActive = true;
      generation += 1;
      taskRegistry.notifyFleet = boundHandler;
      refresh();
    },
    onSessionShutdown(_event) {
      sessionActive = false;
      clearTimer();
      generation += 1;
      pendingMicrotask = false;
      widgetMounted = false;
      tuiRef = void 0;
      ctxRef = void 0;
      if (taskRegistry.notifyFleet === boundHandler) {
        taskRegistry.notifyFleet = void 0;
      }
    },
    async openCommand(ctx) {
      if (isTuiContext(ctx) && typeof ctx.ui.custom === "function") {
        try {
          await ctx.ui.custom(
            (tui, theme, keybindings, done) => createFleetOverlayComponent({
              tui,
              theme: theme ?? PLAIN_THEME,
              keybindings,
              done,
              closeIdleSession: options.closeIdleSession,
              getSnapshot,
              onCycleWidgetMode: () => session.cycleWidgetMode(),
              onRefresh: refresh
            }),
            OVERLAY_OPTIONS
          );
          return;
        } catch {
          if (typeof ctx.ui.notify === "function") {
            try {
              ctx.ui.notify(formatFleetReport(getSnapshot()), "info");
            } catch {
            }
          }
          return;
        }
      }
      const candidate = ctx;
      if (candidate?.hasUI && typeof candidate.ui?.notify === "function") {
        try {
          candidate.ui.notify(formatFleetReport(getSnapshot()), "info");
        } catch {
        }
      }
    },
    cycleWidgetMode(ctx) {
      const next = nextModeOf(taskRegistry.fleetWidgetMode ?? "auto");
      taskRegistry.fleetWidgetMode = next;
      const target = isTuiContext(ctx) ? ctx : ctxRef;
      if (target && target.mode === "tui") {
        const snap = getSnapshot();
        applyToContext(target, snap);
        if (sessionActive && target === ctxRef) {
          syncTimer(snap);
          if (widgetMounted) {
            try {
              tuiRef?.requestRender?.();
            } catch {
            }
          }
        }
      }
      return next;
    }
  };
  return session;
}

// src/hub/tools.ts
import { homedir as homedir5 } from "node:os";
import { join as join4, resolve as resolve3 } from "node:path";
import { StringEnum } from "@earendil-works/pi-ai";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";

// src/templates.ts
import { readFile as readFile3 } from "node:fs/promises";
import { homedir as homedir3 } from "node:os";
import path2 from "node:path";
import { fileURLToPath as fileURLToPath3 } from "node:url";
var TASK_PLACEHOLDER = "{{TASK}}";
var SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
var PROJECT_REL = path2.join(".pi", "external-agent", "templates");
var USER_REL = path2.join(".pi", "agent", "external-agent", "templates");
var BUILTIN_DIR = path2.join(path2.dirname(fileURLToPath3(import.meta.url)), "..", "templates");
function candidates(name, dirs) {
  const file = `${name}.md`;
  const found = [];
  if (dirs.projectDir) {
    found.push({ source: "project", file: path2.join(dirs.projectDir, PROJECT_REL, file) });
  }
  found.push({ source: "user", file: path2.join(dirs.homeDir ?? homedir3(), USER_REL, file) });
  found.push({ source: "builtin", file: path2.join(dirs.builtinDir ?? BUILTIN_DIR, file) });
  return found;
}
async function loadTemplate(name, dirs = {}) {
  if (!SAFE_NAME.test(name)) {
    throw new Error(`template name must be a plain file basename (letters, digits, dot, dash, underscore): got "${name}"`);
  }
  const tried = candidates(name, dirs);
  const absent = [];
  for (const { source, file } of tried) {
    let text;
    try {
      text = await readFile3(file, "utf8");
    } catch (error) {
      const code = error.code;
      if (code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR") {
        absent.push(file);
        continue;
      }
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`template "${name}" at ${file} could not be read: ${reason}`);
    }
    return { ...parseTemplate(text, name), source };
  }
  const listing = absent.map((file) => `  ${file}`).join("\n");
  throw new Error(`template "${name}" not found. Looked in:
${listing}`);
}
function applyTemplate(body, taskText) {
  const at = body.indexOf(TASK_PLACEHOLDER);
  if (at === -1) {
    throw new Error(`template body has no ${TASK_PLACEHOLDER} placeholder, so the task text has nowhere to go`);
  }
  if (body.indexOf(TASK_PLACEHOLDER, at + TASK_PLACEHOLDER.length) !== -1) {
    throw new Error(`template body has more than one ${TASK_PLACEHOLDER} placeholder; exactly one is required`);
  }
  return body.slice(0, at) + taskText + body.slice(at + TASK_PLACEHOLDER.length);
}
function parseTemplate(text, name) {
  const fields = /* @__PURE__ */ new Map();
  let body = text;
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  if (lines[0]?.trim() === "---") {
    let end = -1;
    for (let i = 1; i < lines.length; i++) {
      if (lines[i].trim() === "---") {
        end = i;
        break;
      }
    }
    if (end === -1) {
      throw new Error(`template "${name}" opens a frontmatter block that is never closed by a second --- line`);
    }
    for (const line of lines.slice(1, end)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const sep = trimmed.indexOf(":");
      if (sep === -1) continue;
      fields.set(trimmed.slice(0, sep).trim(), unquote(trimmed.slice(sep + 1).trim()));
    }
    body = lines.slice(end + 1).join("\n").trim();
  }
  return {
    name: fields.get("name") ?? name,
    version: parseVersion(fields.get("version"), name),
    description: fields.get("description") ?? "",
    body
  };
}
function parseVersion(raw, name) {
  if (raw === void 0 || raw === "") return 1;
  if (!/^[1-9]\d*$/.test(raw)) {
    throw new Error(`template "${name}" has version "${raw}"; frontmatter version must be a positive integer`);
  }
  return Number(raw);
}
function unquote(value) {
  const quote = value[0];
  if ((quote === '"' || quote === "'") && value.length > 1 && value.endsWith(quote)) {
    return value.slice(1, -1);
  }
  return value;
}

// src/hub/reporting.ts
import { createHash as createHash3 } from "node:crypto";
import { homedir as homedir4 } from "node:os";
import { join as join3, resolve as resolve2 } from "node:path";
import { keyHint } from "@earendil-works/pi-coding-agent";
var LAZY_ACTIVATION_NOTICE = `Tools ${LAZY_TOOL_NAMES.join(", ")} are now active.`;
function activationNotice(tasks2) {
  return tasks2.some((task) => task.activatedNow === true) ? LAZY_ACTIVATION_NOTICE : void 0;
}
function eventProfileLine(task, during) {
  const recent = during > 0 ? task.events.slice(-during) : [];
  const counts = /* @__PURE__ */ new Map();
  for (const event of recent) counts.set(event.kind, (counts.get(event.kind) ?? 0) + 1);
  const kinds = [...counts.entries()].map(([kind, n]) => `${kind}\xD7${n}`).join(", ");
  const last = recent[recent.length - 1];
  const tail = last ? `; last: ${last.text.replace(/\s+/g, " ").trim().slice(0, 120)}` : "";
  return `events during wait: ${during}${kinds ? ` (${kinds}${tail})` : " (none)"}`;
}
async function inventorySuffix() {
  const line = await retainedWorktreesLine();
  return line ? `
${line}` : "";
}
function detailReport(task, tailCount) {
  const lines = [];
  lines.push(summarize(task));
  lines.push(`agent: ${task.agent} (${ADAPTERS[task.agent].provider})`);
  lines.push(`mode: ${modeDisplay(task.mode)} \xB7 cwd: ${task.cwd}`);
  if (task.worktree) lines.push(`worktree: ${task.worktree.path} (branch ${task.worktree.branch})`);
  if (task.worktree?.diffStat) lines.push(`worktree diff: ${task.worktree.diffStat}`);
  if (task.exitCode !== null) lines.push(`exit: ${task.exitCode}`);
  if (task.spawnError) lines.push(`spawn error: ${task.spawnError}`);
  if (task.transport === "persistent") {
    const canSteer = ADAPTERS[task.agent].session?.steer === true;
    const blocked = task.driver?.steerUnavailableReason;
    const steering = blocked ? `steering unavailable: ${blocked}` : canSteer ? "external_agent_steer while running" : "no mid-run steer";
    lines.push(
      task.sessionAlive ? `session: alive (external_agent_follow_up once settled; ${steering})` : "session: reclaimed \u2014 follow-ups are refused, dispatch a new task"
    );
    if (task.relaysReceived > 0) lines.push(`relays received: ${task.relaysReceived}`);
  }
  const bucket = sessionBucketOf(task);
  if (bucket === "active") {
    lines.push(`session state: active \u2014 running a turn${task.driver?.isCompacting ? " (compacting)" : ""}`);
  } else if (bucket === "inactive") {
    const idleRemainingMs = Math.max(0, (task.endedAt ?? task.lastEventAt) + IDLE_REAP_MS - Date.now());
    lines.push(
      `session state: inactive \u2014 alive idle session, follow-up ready, reclaims in ${fmtDuration(idleRemainingMs)}`
    );
  } else {
    lines.push(`session state: ended \u2014 session/process closed`);
  }
  const model = modelDisplayOf(task);
  const modelLabel = escapeTerminalControls(model.label);
  const provenance = model.source === "observed" ? " (reported by CLI)" : model.source === "requested" ? " (requested, not yet confirmed by CLI)" : " (CLI default not yet reported)";
  const requestedNote = model.requested && model.requested !== model.label ? ` \xB7 requested: ${escapeTerminalControls(model.requested)}` : "";
  lines.push(`model: ${modelLabel}${provenance}${requestedNote}`);
  const ctxLabel = formatContextLabel(task.driver?.contextTokens ?? task.contextTokens, task.driver?.contextWindow);
  if (ctxLabel) lines.push(`context: ${ctxLabel}`);
  const errs = errorsOf(task);
  if (errs) lines.push(`agent errors: ${errs}`);
  if (task.templateLabel) lines.push(`template: ${task.templateLabel}`);
  if (task.verifyResult) {
    lines.push(verifyLine(task.verifyResult));
    if (task.verifyResult.outputTail) lines.push("verify output tail:", task.verifyResult.outputTail);
  }
  const warns = warningsOf(task);
  if (warns) lines.push(`non-fatal warnings: ${truncate(warns, 400).text}`);
  if (task.state === "running") {
    const tail = task.events.slice(-tailCount);
    if (tail.length > 0) {
      lines.push("", "recent activity:");
      for (const e of tail) {
        const oneLine = e.text.replace(/\s+/g, " ").slice(0, 200);
        lines.push(`  ${e.kind}: ${oneLine}`);
      }
    } else {
      lines.push("", "no parsed events yet");
    }
  } else {
    const answer = answerOf(task);
    const earlier = task.answerStartIndex > 0;
    if (answer) {
      const { text, truncated } = presentAnswer(task, MAX_ANSWER_CHARS);
      lines.push("", earlier ? "answer (latest turn):" : "answer:", text);
      if (truncated) lines.push("[answer was truncated]");
      if (task.archiveError) lines.push(`[archive unavailable: ${task.archiveError}; answer inlined]`);
      if (earlier) lines.push(`[earlier turns: ${allAnswersOf(task).length} chars across ${task.answerStartIndex} events \u2014 latest turn shown]`);
    } else {
      lines.push("", "no answer produced");
      const err = truncate(task.stderr.trim(), 1500);
      if (err.text) lines.push("stderr:", err.text);
    }
  }
  return lines.join("\n");
}
function renderReceipt(receipt, taskId, expanded, source) {
  const header = [
    `dispatch: ${source}`,
    `${escapeTerminalControls(taskId)} \xB7 ${escapeTerminalControls(receipt.agent)} \xB7 ${receipt.requestedMode}`,
    ...dispatchSummary(receipt)
  ];
  if (!expanded) {
    return `${header.slice(0, 3).join("\n")}
  ${taskPromptPreview(receipt.prompt)}
${keyHint("app.tools.expand", "to inspect dispatch")}`;
  }
  const argv = receipt.argv.map((arg, index) => `  [${index}] ${quoteArg(arg)}`).join("\n");
  const cwdForwardedLine = `cwd forwarded to CLI: ${receipt.cwdForwardedToCli ? "yes" : "no"}`;
  const argvBlock = receipt.transport === "persistent" ? ["argv passed to spawn (session startup; the task text is not an argument):", argv || "  (none)"] : ["argv passed to spawn:", argv || "  (none)"];
  return [
    ...header,
    cwdForwardedLine,
    `model detail: ${escapeTerminalControls(receipt.model.note)}`,
    `effort detail: ${escapeTerminalControls(receipt.effort.note)}`,
    "",
    "executable:",
    `  ${quoteArg(receipt.executable)}`,
    ...argvBlock,
    "",
    "task prompt (exact text; terminal controls escaped):",
    escapeTerminalControls(receipt.prompt) || "(empty task)"
  ].join("\n");
}
function renderTaskSnapshot(snapshot, expanded) {
  const title = `state: ${escapeTerminalControls(snapshot.state)}${snapshot.exitCode === null ? "" : ` \xB7 exit ${snapshot.exitCode}`}`;
  const receipt = renderReceipt(snapshot.dispatch, snapshot.taskId, expanded, "actual process dispatch");
  const errors = snapshot.spawnError ? `
spawn error: ${escapeTerminalControls(snapshot.spawnError)}` : "";
  return `${title}
${receipt}${errors}`;
}
function resultText(result) {
  return result.content.filter((block) => block.type === "text" && typeof block.text === "string").map((block) => escapeTerminalControls(block.text)).join("\n").trim();
}
function renderResultWithReceipt(result, receiptText, expanded) {
  const output = resultText(result);
  if (!expanded) return output || receiptText;
  return output ? `${output}

\u2500\u2500\u2500 Dispatch receipt \u2500\u2500\u2500
${receiptText}` : receiptText;
}
function receiptFromStartArgs(args, fallbackCwd) {
  const agent = typeof args.agent === "string" && AGENT_IDS.includes(args.agent) ? args.agent : void 0;
  const task = typeof args.task === "string" ? args.task : void 0;
  if (!agent || task === void 0) return void 0;
  const adapter = ADAPTERS[agent];
  const mode = isMode(args.mode) ? args.mode : adapter.defaultMode;
  const cwdInput = typeof args.cwd === "string" ? args.cwd.replace(/^@/, "") : fallbackCwd;
  const cwd = resolve2(fallbackCwd, cwdInput);
  const notify = isNotifyMode(args.notify) ? args.notify : "steer";
  const watchdogMs = typeof args.watchdog === "number" && Number.isFinite(args.watchdog) ? Math.max(0, args.watchdog) * 6e4 : DEFAULT_WATCHDOG_MS;
  const model = typeof args.model === "string" ? args.model : void 0;
  const effort = isEffort(args.effort) ? args.effort : void 0;
  const extensions = Array.isArray(args.extensions) && args.extensions.every((entry) => typeof entry === "string") ? normalizePiExtensions(args.extensions) : void 0;
  const noExtensions = typeof args.noExtensions === "boolean" ? args.noExtensions : void 0;
  if (hasSessionDriver(agent)) {
    const driver = SESSION_DRIVERS[agent]();
    return {
      version: 1,
      executable: adapter.bin,
      argv: driver.buildArgv({ task, cwd, mode, model, effort, extensions, noExtensions }),
      promptArgIndex: -1,
      prompt: task,
      cwd,
      cwdForwardedToCli: driver.cwdForwardedToCli,
      stdin: driver.stdinFormat ?? "jsonrpc",
      shell: false,
      agent,
      provider: adapter.provider,
      requestedMode: mode,
      effectivePolicy: (adapter.sessionPolicy?.(mode) ?? `${adapter.session?.steerNote ?? "session"} (persistent session)`) + (agent === "pi" ? piExtensionPolicySuffix({ extensions, noExtensions }) : ""),
      readOnlyEnforcement: sessionReadOnlyEnforcement(agent, mode),
      model: model ? { requested: model, forwarded: modelForwardedOnSession(agent), note: modelSessionNote(agent, model) } : { forwarded: false, note: "No model override requested; target CLI/config selects the model." },
      effort: effort ? { requested: effort, forwarded: effortForwardedOnSession(agent), note: effortSessionNote(agent, effort) } : { forwarded: false, note: "No effort override requested; the target CLI/config default applies." },
      notify,
      watchdogMs,
      environment: INHERITED_ENVIRONMENT_NOTICE,
      transport: "persistent"
    };
  }
  const adapterDispatch = adapter.buildDispatch({ task, cwd, mode, model, effort, extensions, noExtensions });
  return {
    version: 1,
    executable: adapter.bin,
    argv: [...adapterDispatch.argv],
    promptArgIndex: adapterDispatch.promptArgIndex,
    prompt: task,
    cwd,
    cwdForwardedToCli: adapterDispatch.cwdForwardedToCli,
    stdin: "ignored",
    shell: false,
    agent,
    provider: adapter.provider,
    requestedMode: mode,
    effectivePolicy: adapterDispatch.effectivePolicy,
    readOnlyEnforcement: adapterDispatch.readOnlyEnforcement,
    model: { ...adapterDispatch.model },
    effort: { ...adapterDispatch.effort },
    notify,
    watchdogMs,
    environment: INHERITED_ENVIRONMENT_NOTICE,
    transport: "oneshot"
  };
}
function compareSection(slot) {
  const head = `[${slot.index + 1}] ${escapeTerminalControls(slot.agent)}`;
  if (!slot.task) return [`${head} \xB7 refused`, `Refused: ${slot.reason ?? "unknown reason"}`];
  const task = slot.task;
  const lines = [
    `${head} \xB7 ${task.id} \xB7 ${task.state} \xB7 ${fmtDuration((task.endedAt ?? Date.now()) - task.startedAt)} \xB7 ${modeDisplay(task.mode)} \xB7 ${escapeTerminalControls(task.cwd)}`
  ];
  if (task.state === "done") {
    if (task.verifyResult) lines.push(verifyLine(task.verifyResult));
    const answer = presentAnswer(task, WAIT_ANSWER_PREVIEW_CHARS);
    lines.push(answer.text || `(no answer text was parsed \u2014 external_agent_status taskId="${task.id}")`);
    if (answer.truncated) {
      lines.push(
        `[answer truncated at ${WAIT_ANSWER_PREVIEW_CHARS} chars \u2014 external_agent_status taskId="${task.id}" has the full text]`
      );
    }
    return lines;
  }
  if (task.state === "running") {
    lines.push(`still running when the call returned (quiet for ${fmtDuration(Date.now() - task.lastEventAt)})`);
    return lines;
  }
  const detail = [task.spawnError, errorsOf(task)].filter((text) => Boolean(text)).join("; ");
  lines.push(detail || `${task.state} with no error detail \u2014 inspect external_agent_status taskId="${task.id}"`);
  return lines;
}
function compareResults(slots) {
  return slots.map((slot) => {
    const task = slot.task;
    if (!task) {
      return {
        index: slot.index,
        agent: slot.agent,
        refused: true,
        reason: slot.reason,
        mode: slot.mode,
        cwd: slot.cwd
      };
    }
    const result = {
      index: slot.index,
      agent: slot.agent,
      refused: false,
      taskId: task.id,
      state: task.state,
      mode: task.mode,
      cwd: task.cwd,
      dispatch: copyDispatchReceipt(task.dispatch)
    };
    if (task.state === "done") {
      const answer = presentAnswer(task, WAIT_ANSWER_PREVIEW_CHARS);
      if (answer.text) {
        result.answer = answer.text;
        result.answerTruncated = answer.truncated;
      }
    } else if (task.state !== "running") {
      result.reason = [task.spawnError, errorsOf(task)].filter((text) => Boolean(text)).join("; ") || `${task.state} with no error detail`;
    }
    return result;
  });
}
function compareReport(slots, timedOut, aborted, timeoutS) {
  const unsettled = slots.filter((slot) => slot.task?.state === "running");
  const lines = [
    `Compared ${slots.length} specs on one task with a sync blocking call. Answers below are verbatim and in request order \u2014 which ones agree, which disagree and which is better is your judgement to make: this tool never diffs, scores or ranks them.`
  ];
  for (const slot of slots) lines.push("", ...compareSection(slot));
  if (aborted) lines.push("", "The call was aborted before every agent settled.");
  else if (timedOut) lines.push("", `The ${fmtDuration(timeoutS * 1e3)} deadline passed before every agent settled.`);
  if (unsettled.length > 0) {
    const ids = unsettled.map((slot) => slot.task.id);
    lines.push(
      `Still running: ${ids.join(", ")}. Finish them with external_agent_wait taskIds=${JSON.stringify(ids)}, or end your turn: their completion and stall notifications were re-enabled, so settling will re-invoke you.`
    );
  }
  const refused = slots.filter((slot) => !slot.task).length;
  const counted = (state) => slots.filter((slot) => slot.task?.state === state).length;
  const counts = [
    `${slots.length} specs`,
    refused > 0 ? `${refused} refused` : null,
    slots.length - refused > 0 ? `${slots.length - refused} dispatched` : null,
    counted("done") > 0 ? `${counted("done")} done` : null,
    counted("failed") > 0 ? `${counted("failed")} failed` : null,
    counted("stopped") > 0 ? `${counted("stopped")} stopped` : null,
    unsettled.length > 0 ? `${unsettled.length} still running` : null
  ].filter((part) => part !== null);
  lines.push("", `summary: ${counts.join(" \xB7 ")}`);
  return lines.join("\n");
}
function rearmCompareNotifications(slots) {
  for (const slot of slots) {
    if (slot.task.state === "running") slot.task.notify = "steer";
  }
}
function boardFileFrom(param, sessionDir, cwd) {
  if (param === "") return void 0;
  if (typeof param === "string") return resolve2(cwd, param);
  return sessionDir ? join3(sessionDir, "external-agent", "board.jsonl") : void 0;
}
function boardDigest(slots, boardFile) {
  if (!boardFile) return void 0;
  const failure = slots.find((slot) => slot.task?.boardError)?.task?.boardError;
  if (failure) return `board: unavailable (${failure})`;
  const written = slots.filter((slot) => slot.task?.boardWritten).length;
  return `board: ${boardFile} (+${written} entries)`;
}
var RELAY_MAX_HOPS = 2;
var RELAY_DEFAULT_BYTES = 4e3;
var RELAY_MAX_BYTES = 16e3;
var RELAY_RECEIPT_CHARS = 500;
function isRelayPurpose(value) {
  return value === "reproduce" || value === "combine" || value === "challenge";
}
function sliceUtf8(text, offset, maxBytes) {
  const buffer = Buffer.from(text, "utf8");
  let start = offset > 0 ? Math.min(Math.floor(offset), buffer.byteLength) : 0;
  while (start < buffer.byteLength && (buffer[start] & 192) === 128) start += 1;
  let end = Math.min(buffer.byteLength, start + Math.max(1, Math.floor(maxBytes)));
  while (end > start && end < buffer.byteLength && (buffer[end] & 192) === 128) end -= 1;
  return buffer.toString("utf8", start, end);
}
async function relayEnvelope(source, target, purpose, excerpt2) {
  const anchors = anchorRefs(excerpt2);
  const message = [
    `from: ${source.id}`,
    `to: ${target.id}`,
    `purpose: ${purpose}`,
    "body:",
    excerpt2,
    "anchors:",
    ...anchors.length > 0 ? anchors.map((anchor) => `- ${anchor}`) : ["none"]
  ].join("\n");
  const loaded = await loadTemplate("relay-envelope", { projectDir: target.cwd, homeDir: homedir4() });
  return { text: applyTemplate(loaded.body, message), anchors };
}
async function relayAnswerToTask(params) {
  const targetId = typeof params.taskId === "string" ? params.taskId : "";
  const sourceId = typeof params.fromTaskId === "string" ? params.fromTaskId.trim() : "";
  const known = () => [...tasks.keys()].join(", ") || "(none)";
  const refuse = (reason, extra = {}) => ({
    content: [{ type: "text", text: `Relay refused: ${reason}` }],
    details: { kind: "external-agent-relay", relayed: false, fromTaskId: sourceId || void 0, taskId: targetId || void 0, reason, ...extra }
  });
  const target = tasks.get(targetId);
  if (!target) return refuse(`unknown taskId "${targetId}". Known: ${known()}`);
  const source = tasks.get(sourceId);
  if (!source) return refuse(`unknown fromTaskId "${sourceId}". Known: ${known()}`);
  if (source === target) return refuse(`${source.id} cannot relay to itself.`);
  if (params.purpose !== void 0 && !isRelayPurpose(params.purpose)) {
    return refuse(`purpose must be reproduce, combine or challenge (got "${String(params.purpose)}").`);
  }
  const purpose = isRelayPurpose(params.purpose) ? params.purpose : "combine";
  if (source.state === "running") return refuse(`${source.id} is still running, so it has no settled answer to relay.`);
  if (source.state === "stopped") return refuse(`${source.id} was stopped before it settled, so it has no answer to relay.`);
  if (source.relayDepth >= RELAY_MAX_HOPS) {
    return refuse(
      `${source.id} already sits ${source.relayDepth} hops from the coordinator and the limit is ${RELAY_MAX_HOPS}. Read its answer with external_agent_status taskId="${source.id}" and carry it yourself.`
    );
  }
  const maxBytes = typeof params.length === "number" && Number.isFinite(params.length) ? Math.min(Math.max(Math.floor(params.length), 1), RELAY_MAX_BYTES) : RELAY_DEFAULT_BYTES;
  const offset = typeof params.offset === "number" && Number.isFinite(params.offset) && params.offset > 0 ? Math.floor(params.offset) : 0;
  const archived = source.archives?.[source.archives.length - 1];
  let excerpt2;
  if (archived) {
    try {
      excerpt2 = (await readChunk(archived.filePath, offset, { maxBytes })).text;
    } catch (err) {
      return refuse(`the archived answer of ${source.id} could not be read: ${err instanceof Error ? err.message : String(err)}`);
    }
  } else {
    excerpt2 = sliceUtf8(answerOf(source), offset, maxBytes);
  }
  if (!excerpt2.trim()) {
    return refuse(
      `${source.id} has no answer text at offset ${offset} (${Buffer.byteLength(answerOf(source), "utf8")} bytes available).`
    );
  }
  const via = target.state === "running" ? "steer" : "followUp";
  const guard = requireCapableTask(target.id, via);
  if ("error" in guard) return refuse(guard.error);
  if (via === "steer") {
    const blocked = target.driver?.steerUnavailableReason;
    if (blocked) return refuse(`${target.id} cannot be steered: ${blocked}`);
  } else if (!target.sessionAlive || !target.driver?.alive) {
    return refuse(
      `The session process for ${target.id} has been reclaimed (idle for ${Math.round(IDLE_REAP_MS / 6e4)}m or stopped), so its conversation is gone. Dispatch a new task with a self-contained prompt instead.`
    );
  }
  let envelope;
  try {
    envelope = await relayEnvelope(source, target, purpose, excerpt2);
  } catch (err) {
    return refuse(`the relay envelope could not be built: ${err instanceof Error ? err.message : String(err)}`);
  }
  let note;
  if (via === "steer") {
    const result = await target.driver.steer(envelope.text);
    if (!result.accepted) return refuse(`${target.id} did not take the steer: ${result.reason}`, { via });
    note = result.note;
  } else {
    try {
      await runFollowUpTurn(target, envelope.text);
    } catch (err) {
      return refuse(`${target.id} did not take the relay as a follow-up: ${err instanceof Error ? err.message : String(err)}`, { via });
    }
  }
  target.relayDepth = Math.max(target.relayDepth, source.relayDepth + 1);
  target.relaysReceived += 1;
  pushEvent(target, { kind: "tool", text: `relay from ${source.id} (${purpose})`.slice(0, 200) });
  const bytes = Buffer.byteLength(excerpt2, "utf8");
  const sha256 = createHash3("sha256").update(excerpt2, "utf8").digest("hex");
  const waiting = target.notify === "off" ? `Poll external_agent_status taskId="${target.id}" once it settles: it was dispatched with notify off.` : `You will be notified when this turn settles; a wait that returns the answer suppresses that notification.`;
  const lines = [
    `relayed ${source.id}\u2192${target.id}: ${bytes} bytes \xB7 sha256:${sha256.slice(0, 8)} \xB7 via ${via} \xB7 hop ${target.relayDepth}`,
    escapeTerminalControls(excerpt2.slice(0, RELAY_RECEIPT_CHARS)),
    archived ? placeholderFor({ ...archived, taskId: source.id }) : "",
    `${target.id} ${via === "steer" ? "keeps running, with the message injected at its next step boundary" : "is running again in the same session"}. ${waiting}`,
    note ? `note: ${note}` : "",
    typeof params.message === "string" && params.message.trim() ? `note: your message parameter was not sent \u2014 fromTaskId composes the text from ${source.id}'s answer.` : ""
  ];
  return {
    content: [{ type: "text", text: lines.filter(Boolean).join("\n") }],
    details: {
      kind: "external-agent-relay",
      relayed: true,
      fromTaskId: source.id,
      taskId: target.id,
      state: target.state,
      via,
      purpose,
      bytes,
      sha256,
      anchors: envelope.anchors,
      hop: target.relayDepth,
      archiveId: archived?.id,
      note
    }
  };
}

// src/hub/tools.ts
var G_END_TURN = "Default: after dispatching tasks whose results you do not need now, end your turn \u2014 completion and stall notifications re-invoke you. Never sleep-poll.";
var G_WAIT_WHEN_NEEDED = "Use external_agent_wait only when the result is needed in this turn.";
var G_STEER = "Prefer external_agent_steer to correct a running task's approach; it is not an interrupt (it lands at the next step boundary) \u2014 if the turn already ended, use external_agent_follow_up.";
var G_FOLLOW_UP = "external_agent_follow_up continues the same session instead of re-dispatching work already done.";
var G_VERIFY_CLAIMS = "Treat external agent answers as claims to verify against the code, not as fact.";
var LAZY_ACTIVATION_LINE = `On the first dispatch that runs, ${LAZY_TOOL_NAMES.join(", ")} become active automatically.`;
function resolvePiModel(model, ctx) {
  const available = ctx?.modelRegistry?.getAvailable?.();
  if (!Array.isArray(available) || available.length === 0) {
    return { ok: true, resolved: model, requested: model };
  }
  let baseQuery = model;
  let thinkingSuffix = "";
  const colonIdx = model.lastIndexOf(":");
  if (colonIdx > 0) {
    const maybeLevel = model.slice(colonIdx + 1).toLowerCase();
    if (EFFORT_LEVELS.includes(maybeLevel)) {
      baseQuery = model.slice(0, colonIdx);
      thinkingSuffix = `:${maybeLevel}`;
    }
  }
  const choices = available.map((entry) => ({
    value: `${entry.provider}/${entry.id}`,
    label: `${entry.provider}/${entry.id}`,
    id: entry.id,
    name: entry.name || entry.id,
    provider: entry.provider
  }));
  const resolved = resolveModel(baseQuery, choices);
  if (resolved.ok) {
    return {
      ok: true,
      resolved: thinkingSuffix ? `${resolved.choice.value}${thinkingSuffix}` : resolved.choice.value,
      requested: model
    };
  }
  return {
    ok: false,
    reason: resolved.kind === "ambiguous" ? "model-ambiguous" : "model-not-found",
    message: formatModelResolveError(resolved, { agent: "pi", totalChoices: choices.length })
  };
}
function steerResultText(task, result) {
  if (!result.accepted) {
    return [
      `Steer not applied to ${task.id}: ${result.reason}`,
      result.accepted === false && /turn/i.test(result.reason) ? `The turn may have just ended \u2014 call external_agent_follow_up taskId="${task.id}" instead.` : ""
    ].filter(Boolean).join(" ");
  }
  return `Steering message queued for ${task.id} (${task.agent}). It is injected at the next step boundary, not immediately: whatever tool call is already running finishes first.`;
}
function registerHubTools(pi) {
  pi.registerTool({
    name: "external_agent_start",
    label: "External Agent",
    description: [
      "Dispatch a task to another coding agent CLI. Returns a taskId immediately; the agent runs in the",
      "background and notifies you when it settles. Start several and keep working. There is no wall-clock",
      "timeout, but a stall watchdog (default 15m quiet) also notifies you, so ending your turn while",
      "waiting is safe.",
      "Agent capability matrix, effort levels, permission tiers, templates, steer/follow-up support: read skill `external-agent` before dispatching.",
      LAZY_ACTIVATION_LINE,
      "Task text must be self-contained: the agent sees none of this conversation; state the goal, files and what to return.",
      "Concurrent write/yolo tasks in one directory are refused; effort is opt-in (see the effort parameter)."
    ].join(" "),
    promptSnippet: "Dispatch a task to an external agent CLI",
    promptGuidelines: [G_END_TURN, G_WAIT_WHEN_NEEDED, G_STEER, G_FOLLOW_UP, G_VERIFY_CLAIMS],
    parameters: Type.Object({
      agent: StringEnum(AGENT_IDS),
      task: Type.String({
        description: "Self-contained task text."
      }),
      cwd: Type.Optional(Type.String({ description: "Working directory. Defaults to the session cwd." })),
      mode: Type.Optional(
        StringEnum(["readonly", "write", "yolo"], {
          description: "readonly forbids mutations; write allows workspace edits; yolo removes the sandbox; omitted = the agent's own default."
        })
      ),
      model: Type.Optional(Type.String({ description: "Override the agent's model." })),
      effort: Type.Optional(
        StringEnum(EFFORT_LEVELS, {
          description: 'Opt-in reasoning-effort override: set it only when the user explicitly requests an effort level, never infer one from task complexity. Omit it to inherit the target CLI/config default ("off" is an override); per-agent ranges: see skill `external-agent`.'
        })
      ),
      notify: Type.Optional(
        StringEnum(["steer", "followUp", "nextTurn", "off"], {
          description: "Settle notification: steer (at the end of the current tool batch), followUp (when idle), nextTurn (next user message), off (never; poll external_agent_status)."
        })
      ),
      watchdog: Type.Optional(
        Type.Number({
          description: "Minutes of no activity before a stall notice (default 15; 0 disables)."
        })
      ),
      template: Type.Optional(
        Type.String({
          description: "Task template name; wraps the task with an output contract."
        })
      ),
      verify: Type.Optional(
        Type.Object(
          {
            command: Type.String(),
            timeoutSeconds: Type.Optional(Type.Number())
          },
          { description: "After settle, run this acceptance command and report its exit code (mechanical, no verdict)." }
        )
      ),
      isolate: Type.Optional(
        Type.Boolean({
          description: "Run in a fresh git worktree under .external-agent/worktrees"
        })
      ),
      noExtensions: Type.Optional(
        Type.Boolean({
          description: "pi only (write/yolo): false loads pi's configured/discovered/builtin extensions (omit --no-extensions; normal way to enable web search). Default true keeps --no-extensions."
        })
      ),
      extensions: Type.Optional(
        Type.Array(Type.String(), {
          description: "pi only (write/yolo): explicit -e files/dirs or builtin:<name> loaded even with --no-extensions (or alongside configured ones with noExtensions:false). Local paths must exist under task cwd. Prefer noExtensions:false for normal extensions; -e is for isolated subsets."
        })
      )
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const agent = typeof params.agent === "string" && AGENT_IDS.includes(params.agent) ? params.agent : void 0;
      if (!agent) throw new Error("Invalid external agent after tool-call interception.");
      if (typeof params.task !== "string") throw new Error("Invalid external-agent task after tool-call interception.");
      const adapter = ADAPTERS[agent];
      const mode = isMode(params.mode) ? params.mode : adapter.defaultMode;
      const cwdInput = typeof params.cwd === "string" ? params.cwd.replace(/^@/, "") : ctx.cwd;
      const cwd = resolve3(ctx.cwd, cwdInput);
      const notify = isNotifyMode(params.notify) ? params.notify : "steer";
      const watchdogMs = typeof params.watchdog === "number" && Number.isFinite(params.watchdog) ? Math.max(0, params.watchdog) * 6e4 : DEFAULT_WATCHDOG_MS;
      const model = typeof params.model === "string" ? params.model : void 0;
      const effort = isEffort(params.effort) ? params.effort : void 0;
      let taskCwd = cwd;
      let worktree;
      let preallocatedId;
      if (params.isolate === true) {
        const top = await findGitTopLevel(cwd);
        if (!top.ok) {
          meter.recordRefused("isolate-not-a-git-repo");
          return {
            content: [{ type: "text", text: `Refused: ${top.reason}` }],
            details: { refused: true }
          };
        }
        preallocatedId = nextId(agent);
        worktree = {
          path: join4(top.toplevel, WORKTREE_DIR, preallocatedId),
          branch: `ea-${preallocatedId}`,
          base: top.toplevel
        };
      }
      const rawExtensions = params.extensions;
      const noExtensions = typeof params.noExtensions === "boolean" ? params.noExtensions : void 0;
      const checked = validateDispatch(
        agent,
        mode,
        cwd,
        effort,
        worktree?.path ?? cwd,
        { extensions: rawExtensions, noExtensions },
        worktree ? worktree.base : cwd
      );
      if (!checked.ok) {
        meter.recordRefused(checked.reason);
        return {
          content: [{ type: "text", text: `Refused: ${checked.reason}` }],
          details: { refused: true }
        };
      }
      const extensions = normalizePiExtensions(rawExtensions);
      let dispatchModel = model;
      let requestedModel;
      if (agent === "pi" && model) {
        const piModel = resolvePiModel(model, ctx);
        if (!piModel.ok) {
          meter.recordRefused(piModel.reason);
          return {
            content: [{ type: "text", text: `Refused: ${piModel.message}` }],
            details: { refused: true }
          };
        }
        dispatchModel = piModel.resolved;
        requestedModel = piModel.requested;
      }
      try {
        finalizeHooks.sessionDir = ctx.sessionManager.getSessionDir() ?? void 0;
      } catch {
      }
      let taskText = params.task;
      let templateLabel;
      if (typeof params.template === "string" && params.template) {
        let loaded;
        try {
          loaded = await loadTemplate(params.template, { projectDir: cwd, homeDir: homedir5() });
        } catch (err) {
          meter.recordRefused("template-not-found");
          return {
            content: [{ type: "text", text: `Refused: ${err instanceof Error ? err.message : String(err)}` }],
            details: { refused: true }
          };
        }
        taskText = applyTemplate(loaded.body, taskText);
        templateLabel = `${loaded.name}@${loaded.version}`;
      }
      if (worktree) {
        const created = await createTaskWorktree(worktree);
        if (!created.ok) {
          meter.recordRefused("isolate-worktree-failed");
          return {
            content: [{ type: "text", text: `Refused: ${created.reason}` }],
            details: { refused: true }
          };
        }
        taskCwd = worktree.path;
      }
      const task = startTask(agent, taskText, taskCwd, mode, notify, watchdogMs, dispatchModel, effort, {
        templateLabel,
        taskId: preallocatedId,
        worktree,
        requestedModel,
        brief: params.task,
        verifyCommand: typeof params.verify?.command === "string" ? params.verify.command : void 0,
        verifyTimeoutSeconds: typeof params.verify?.timeoutSeconds === "number" && Number.isFinite(params.verify.timeoutSeconds) ? params.verify.timeoutSeconds : void 0,
        extensions,
        noExtensions
      });
      const notes = [];
      if (adapter.degraded) notes.push(`note: ${agent} is degraded \u2014 ${adapter.degraded}`);
      if (mode === "readonly" && !adapter.enforcesReadOnly) {
        notes.push(`warning: ${agent} cannot enforce read-only; it may still modify files`);
      }
      if (mode === "yolo") {
        notes.push("warning: yolo runs with no sandbox; the agent can modify or delete anything on this machine");
      }
      if (worktree) {
        notes.push(
          `worktree: ${worktree.path} (branch ${worktree.branch}) \u2014 the worker runs there, and the hub does not merge or delete it.`
        );
      }
      if (task.state === "failed") {
        return {
          content: [
            {
              type: "text",
              text: [`Failed to start ${agent}: ${task.spawnError ?? "unknown spawn error"}`, activationNotice([task])].filter(Boolean).join("\n")
            }
          ],
          details: { kind: "external-agent-start", task: taskSnapshot(task) }
        };
      }
      const persistent = task.transport === "persistent";
      const steerBlocked = task.driver?.steerUnavailableReason;
      const canSteer = adapter.session?.steer === true && !steerBlocked;
      const sessionNote = persistent ? canSteer ? `This session stays alive after it settles: steer it with external_agent_steer taskId="${task.id}" while it runs, or continue it with external_agent_follow_up taskId="${task.id}" (reclaimed after ${Math.round(IDLE_REAP_MS / 6e4)}m idle).` : `This session stays alive after it settles: continue it with external_agent_follow_up taskId="${task.id}" (reclaimed after ${Math.round(IDLE_REAP_MS / 6e4)}m idle). ${steerBlocked ? "Steering compatibility is pending initialization; inspect external_agent_status after startup for the result." : "It does not support mid-run steering."}` : null;
      return {
        content: [
          {
            type: "text",
            text: [
              `Started ${agent} as ${task.id} (${modeDisplay(task.mode)}) in ${escapeTerminalControls(taskCwd)}.`,
              ...notes,
              task.notify === "off" ? `No callback was requested, so poll external_agent_status taskId="${task.id}" at sparse intervals (at least 60s apart).` : [
                `If you need the result in this turn, call external_agent_wait with taskIds=["${task.id}"]; a wait that returns the answer suppresses that task's settle notification.`,
                task.watchdogMs > 0 ? `Otherwise end your turn now: you will be notified when it settles, and the stall watchdog (${Math.round(task.watchdogMs / 6e4)}m) will notify you if it goes quiet. Do not sleep-poll.` : "Otherwise end your turn now: you will be notified when it settles. Do not sleep-poll."
              ].join(" "),
              sessionNote,
              // The line this dispatch owes when it is the one that
              // brought the lazy four back (hub/reporting.ts owns it).
              activationNotice([task])
            ].filter(Boolean).join("\n")
          }
        ],
        details: { kind: "external-agent-start", task: taskSnapshot(task) }
      };
    },
    renderCall(args, theme, context) {
      const receipt = receiptFromStartArgs(args, context.cwd);
      if (!receipt) return new Text(theme.fg("error", "external-agent: invalid dispatch arguments"), 0, 0);
      const title = theme.fg("toolTitle", theme.bold("external-agent requested dispatch"));
      if (context.executionStarted && !context.expanded) {
        return new Text(`${title}
${theme.fg("dim", `${receipt.agent} \xB7 ${receipt.requestedMode} \xB7 ${taskPromptPreview(receipt.prompt)}`)}`, 0, 0);
      }
      return new Text(`${title}
${theme.fg("muted", renderReceipt(receipt, "pending", context.expanded, "requested dispatch (not yet executed)"))}`, 0, 0);
    },
    renderResult(result, { expanded }, theme, context) {
      const details = result.details;
      const snapshot = details && isTaskSnapshot(details.task) ? details.task : void 0;
      if (snapshot) {
        const status = snapshot.state === "failed" ? "error" : snapshot.state === "running" ? "warning" : "success";
        return new Text(theme.fg(status, renderResultWithReceipt(result, renderTaskSnapshot(snapshot, expanded), expanded)), 0, 0);
      }
      const receipt = receiptFromStartArgs(context.args, context.cwd);
      if (receipt) {
        return new Text(
          theme.fg(
            "muted",
            renderResultWithReceipt(
              result,
              renderReceipt(receipt, "unknown", expanded, "derived from original tool call; actual receipt unavailable"),
              expanded
            )
          ),
          0,
          0
        );
      }
      return new Text(theme.fg("toolOutput", resultText(result) || "(no output)"), 0, 0);
    }
  });
  pi.registerTool({
    name: "external_agent_status",
    label: "External Agent Status",
    description: [
      "Check background external agent tasks. Omit taskId to list all; one task shows elapsed and quiet time plus",
      "recent activity, and its answer once settled. A long quiet stretch means consider stopping it."
    ].join(" "),
    promptSnippet: "Check external agent tasks and answers",
    parameters: Type.Object({
      taskId: Type.Optional(Type.String()),
      tail: Type.Optional(Type.Number({ description: "Recent events to show. Default 8." })),
      offset: Type.Optional(
        Type.Number({ description: "Page the archived answer from this byte offset (from a recall hint)." })
      )
    }),
    async execute(_id, params) {
      if (tasks.size === 0) {
        return {
          content: [{ type: "text", text: "No external agent tasks in this session." }],
          details: {}
        };
      }
      if (params.taskId) {
        const task = tasks.get(String(params.taskId));
        if (!task) {
          return {
            content: [
              {
                type: "text",
                text: `Unknown taskId "${params.taskId}". Known: ${[...tasks.keys()].join(", ")}`
              }
            ],
            details: {}
          };
        }
        if (params.offset !== void 0) {
          const archived = task.archives?.[task.archives.length - 1];
          if (!archived) {
            return {
              content: [{ type: "text", text: `No archived answer for ${task.id} (answer stayed inline; use external_agent_status without offset).` }],
              details: {}
            };
          }
          try {
            const page = await readChunk(archived.filePath, Number(params.offset));
            const header = `[recall ${archived.id} offset=${Math.max(0, Math.floor(Number(params.offset)))} next_offset=${page.nextOffset} eof=${page.eof}]`;
            return {
              content: [{ type: "text", text: `${header}
${page.text}` }],
              details: {}
            };
          } catch (err) {
            return {
              content: [{ type: "text", text: `Recall failed for ${archived.id}: ${err instanceof Error ? err.message : String(err)}` }],
              details: {}
            };
          }
        }
        return {
          content: [{ type: "text", text: `${detailReport(task, Number(params.tail ?? 8))}${await inventorySuffix()}` }],
          details: {
            kind: "external-agent-status",
            task: taskSnapshot(task),
            requestedTail: Number(params.tail ?? 8)
          }
        };
      }
      const fleet = buildFleetSnapshot(tasks.values(), (id) => meter.totalsFor(id));
      const lines = [...tasks.values()].flatMap((t) => {
        const model = modelDisplayOf(t);
        const modelPart = `model ${escapeTerminalControls(model.label)}${model.source === "requested" ? " (requested)" : ""}`;
        const line = `${summarize(t)} \u2014 ${t.agent} [${sessionBucketOf(t)} \xB7 ${modelPart}]: ${taskPromptPreview(t.brief ?? t.task, 80)}`;
        return t.worktree ? [line, `  worktree: ${t.worktree.path} (branch ${t.worktree.branch})`] : [line];
      });
      return {
        content: [{ type: "text", text: `${formatFleetStatusHeader(fleet)}
${lines.join("\n")}${await inventorySuffix()}` }],
        details: {
          kind: "external-agent-status-list",
          tasks: [...tasks.values()].map(taskSnapshot)
        }
      };
    },
    renderCall(args, theme, _context) {
      const taskId = typeof args.taskId === "string" ? escapeTerminalControls(args.taskId) : "all tasks";
      const tail = typeof args.tail === "number" ? ` \xB7 tail ${args.tail}` : "";
      return new Text(theme.fg("toolTitle", theme.bold("external-agent status ")) + theme.fg("accent", `${taskId}${tail}`), 0, 0);
    },
    renderResult(result, { expanded }, theme, _context) {
      const details = result.details;
      if (details?.kind === "external-agent-status" && isTaskSnapshot(details.task)) {
        return new Text(theme.fg("toolOutput", renderResultWithReceipt(result, renderTaskSnapshot(details.task, expanded), expanded)), 0, 0);
      }
      if (details?.kind === "external-agent-status-list" && Array.isArray(details.tasks)) {
        const snapshots = details.tasks.filter(isTaskSnapshot);
        if (snapshots.length > 0) {
          const receiptText = expanded ? snapshots.map((snapshot) => renderTaskSnapshot(snapshot, true)).join("\n\n") : snapshots.map((snapshot) => `${escapeTerminalControls(snapshot.taskId)} \xB7 ${escapeTerminalControls(snapshot.agent)} \xB7 ${escapeTerminalControls(snapshot.state)}
  ${taskPromptPreview(snapshot.dispatch.prompt)}`).join("\n");
          return new Text(theme.fg("toolOutput", renderResultWithReceipt(result, receiptText, expanded)), 0, 0);
        }
      }
      return new Text(theme.fg("toolOutput", resultText(result) || "(no output)"), 0, 0);
    }
  });
  pi.registerTool({
    name: "external_agent_wait",
    label: "External Agent Wait",
    description: [
      "Block until external agent tasks settle or the timeout elapses; it returns early once every watched",
      "task is quiet past its watchdog. On settle it returns the answer and suppresses that task's notification."
    ].join(" "),
    promptGuidelines: [G_WAIT_WHEN_NEEDED],
    parameters: Type.Object({
      taskIds: Type.Array(Type.String(), { description: "Task ids from external_agent_start." }),
      timeout: Type.Optional(
        Type.Number({ description: `Seconds to wait at most (default ${WAIT_DEFAULT_TIMEOUT_S}, max ${WAIT_MAX_TIMEOUT_S}).` })
      ),
      mode: Type.Optional(
        StringEnum(["all", "any"], {
          description: "all (default) waits for every listed task; any returns when the first settles."
        })
      )
    }),
    async execute(_id, params, signal, onUpdate) {
      const requested = Array.isArray(params.taskIds) ? params.taskIds.map(String) : [];
      if (requested.length === 0) {
        return {
          content: [{ type: "text", text: "No taskIds given. Known: " + ([...tasks.keys()].join(", ") || "(none)") }],
          details: {}
        };
      }
      const unknown = requested.filter((id) => !tasks.has(id));
      const watched = requested.filter((id) => tasks.has(id)).map((id) => tasks.get(id));
      if (watched.length === 0) {
        return {
          content: [
            {
              type: "text",
              text: `Unknown taskIds: ${unknown.join(", ")}. Known: ${[...tasks.keys()].join(", ") || "(none)"}`
            }
          ],
          details: {}
        };
      }
      const waitAll = params.mode !== "any";
      const allNotifyOff = watched.every((t) => t.notify === "off");
      const token = /* @__PURE__ */ Symbol("wait");
      for (const task of watched) (task.waiters ??= /* @__PURE__ */ new Set()).add(token);
      const seqAtWait = new Map(watched.map((task) => [task, task.eventSeq]));
      try {
        const timeoutS = typeof params.timeout === "number" && Number.isFinite(params.timeout) ? Math.min(Math.max(params.timeout, 5), WAIT_MAX_TIMEOUT_S) : WAIT_DEFAULT_TIMEOUT_S;
        const deadline = stallClock.now() + timeoutS * 1e3;
        const report = (timedOut, aborted, stalled) => {
          const lines = [];
          if (unknown.length > 0) lines.push(`Unknown taskIds (ignored): ${unknown.join(", ")}`);
          if (aborted) {
            lines.push("Wait aborted before the tasks settled.");
          } else if (stalled) {
            const now = stallClock.now();
            const stalledFor = watched.filter((t) => t.state === "running").map((t) => `${t.id} ${stallPhrase(t, stallKind(t, now) ?? stalled, now)}`).join(", ");
            lines.push(
              `${stalledFor} \u2014 ` + (allNotifyOff ? "notify is off, so no stall notice will be delivered: wait again, steer/stop it, or poll external_agent_status." : "no stall notice can reach you while this call blocks: wait again, steer/stop it, or end your turn and rely on the watchdog.")
            );
          } else if (timedOut) {
            lines.push(
              allNotifyOff ? `Still running after ${fmtDuration(timeoutS * 1e3)}. Notifications are off for every watched task, so poll external_agent_status at sparse intervals; waiting again only blocks.` : `Still running after ${fmtDuration(timeoutS * 1e3)}. Wait again, do other work, or end your turn and rely on completion/stall notifications.`
            );
          }
          for (const task of watched) {
            lines.push(summarize(task));
            lines.push(eventProfileLine(task, task.eventSeq - (seqAtWait.get(task) ?? 0)));
            if (task.worktree) lines.push(`worktree: ${task.worktree.path} (branch ${task.worktree.branch})`);
            const warns = warningsOf(task);
            if (warns) lines.push(`non-fatal warnings: ${truncate(warns, 400).text}`);
            if (task.state !== "running") {
              if (task.retainedWorktrees) lines.push(task.retainedWorktrees);
              if (task.state === "done") {
                if (task.verifyResult) lines.push(verifyLine(task.verifyResult));
                const preview = presentAnswer(task, WAIT_ANSWER_PREVIEW_CHARS);
                if (preview.text) {
                  lines.push(preview.text);
                  if (preview.truncated) {
                    lines.push(`[preview only \u2014 call external_agent_status taskId="${task.id}" for the full answer]`);
                  }
                } else {
                  lines.push(`No answer text was parsed. Inspect with external_agent_status taskId="${task.id}".`);
                }
              } else {
                const errs = errorsOf(task);
                if (task.spawnError) lines.push(`spawn error: ${task.spawnError}`);
                if (errs) lines.push(`errors: ${truncate(errs, 500).text}`);
              }
            }
          }
          return lines.join("\n");
        };
        onUpdate?.({
          content: [
            {
              type: "text",
              text: `Waiting for ${watched.map((t) => t.id).join(", ")} (${waitAll ? "all" : "any"}, timeout ${timeoutS}s)`
            }
          ],
          details: {}
        });
        return await new Promise((resolvePromise) => {
          let finished = false;
          const finish = async (timedOut, aborted, stalled) => {
            if (finished) return;
            finished = true;
            clearInterval(timer);
            signal?.removeEventListener("abort", onAbort);
            await Promise.all(watched.map((t) => t.finalizePromise));
            for (const task of watched) {
              task.waiters?.delete(token);
              if (task.state === "running" || task.notified || task.notify === "off") continue;
              if (aborted) notifyTaskSettled(task);
              else {
                task.notified = true;
                taskRegistry.pendingNotificationIds.delete(task.id);
              }
            }
            resolvePromise({
              content: [{ type: "text", text: report(timedOut, aborted, stalled) }],
              details: {
                kind: "external-agent-wait",
                timedOut,
                aborted,
                stalled,
                tasks: watched.map(taskSnapshot)
              }
            });
          };
          const check = () => {
            const settled = watched.filter((t) => t.state !== "running");
            const condition = waitAll ? settled.length === watched.length : settled.length > 0;
            if (condition) return finish(false, false, false);
            const now = stallClock.now();
            if (now >= deadline) return finish(true, false, false);
            const running = watched.filter((t) => t.state === "running");
            if (running.length === 0) return;
            const stalls = running.map((t) => stallKind(t, now));
            if (stalls.some((stall) => stall === null)) return;
            if (!running.every((task, index) => stallNoticeDue(task, now, stalls[index]))) return;
            for (const task of running) claimStallNotice(task, now);
            return finish(false, false, stalls.every((stall) => stall === "quiet") ? "quiet" : "struggling");
          };
          const onAbort = () => finish(false, true, false);
          const timer = setInterval(check, 2e3);
          signal?.addEventListener("abort", onAbort);
          check();
        });
      } catch (err) {
        for (const task of watched) task.waiters?.delete(token);
        throw err;
      }
    }
  });
  pi.registerTool({
    name: "external_agent_compare",
    label: "External Agent Compare",
    description: [
      "Put one task to several agent CLIs in one blocking call (specs[].task overrides it per slot, with per-slot",
      "mode/model/effort/cwd/extensions/noExtensions); answers return side by side once they settle or time out. It never",
      "diffs, scores or ranks \u2014 judging is yours. A spec failing validation (unsupported mode or effort, write/yolo",
      "conflict in its cwd) is recorded as a refusal while the others still run. On timeout the receipt lists the",
      "taskIds still running: finish them with external_agent_wait or end your turn; their notifications re-invoke you."
    ].join(" "),
    promptGuidelines: [
      "Prefer external_agent_compare over chaining agents in a pipeline: disagreement between answers is the signal."
    ],
    parameters: Type.Object({
      task: Type.String({
        description: "Self-contained instruction sent to every agent."
      }),
      agents: Type.Array(
        Type.Object({
          agent: StringEnum(AGENT_IDS),
          task: Type.Optional(
            Type.String({ description: "Per-slot override of the shared task." })
          ),
          cwd: Type.Optional(
            Type.String({
              description: "Same semantics as external_agent_start.cwd."
            })
          ),
          mode: Type.Optional(
            StringEnum(["readonly", "write", "yolo"], {
              description: "Same semantics as external_agent_start.mode."
            })
          ),
          model: Type.Optional(Type.String({ description: "Same semantics as external_agent_start.model." })),
          effort: Type.Optional(
            StringEnum(EFFORT_LEVELS, {
              description: "Same semantics as external_agent_start.effort."
            })
          ),
          noExtensions: Type.Optional(
            Type.Boolean({ description: "Same semantics as external_agent_start.noExtensions (pi only)." })
          ),
          extensions: Type.Optional(
            Type.Array(Type.String(), { description: "Same semantics as external_agent_start.extensions (pi only)." })
          )
        }),
        {
          minItems: COMPARE_MIN_AGENTS,
          maxItems: COMPARE_MAX_AGENTS,
          description: `Two to ${COMPARE_MAX_AGENTS} agents to compare.`
        }
      ),
      timeout: Type.Optional(
        Type.Number({
          description: `Batch timeout seconds (default ${WAIT_DEFAULT_TIMEOUT_S}, max ${WAIT_MAX_TIMEOUT_S}).`
        })
      ),
      template: Type.Optional(
        Type.String({ description: "Same semantics as external_agent_start.template, per slot." })
      ),
      verify: Type.Optional(
        Type.Object(
          {
            command: Type.String(),
            timeoutSeconds: Type.Optional(Type.Number())
          },
          { description: "Same semantics as external_agent_start.verify, per slot." }
        )
      ),
      isolate: Type.Optional(
        Type.Boolean({
          description: "Same semantics as external_agent_start.isolate."
        })
      ),
      board: Type.Optional(
        Type.String({
          description: 'JSONL board for per-slot evidence rows ("" disables).'
        })
      )
    }),
    async execute(_id, params, signal, onUpdate, ctx) {
      const taskText = typeof params.task === "string" ? params.task : "";
      const specs = Array.isArray(params.agents) ? params.agents : [];
      const noRun = (text) => ({
        content: [{ type: "text", text }],
        details: { kind: "external-agent-compare", timedOut: false, aborted: false, results: [] }
      });
      if (specs.length < COMPARE_MIN_AGENTS) {
        return noRun(
          `Refused: external_agent_compare needs at least ${COMPARE_MIN_AGENTS} agent specs (got ${specs.length}). For a single agent use external_agent_start and external_agent_wait.`
        );
      }
      if (specs.length > COMPARE_MAX_AGENTS) {
        return noRun(
          `Refused: external_agent_compare accepts at most ${COMPARE_MAX_AGENTS} agent specs (got ${specs.length}). Compare them in batches instead.`
        );
      }
      const timeoutS = typeof params.timeout === "number" && Number.isFinite(params.timeout) ? Math.min(Math.max(params.timeout, 5), WAIT_MAX_TIMEOUT_S) : WAIT_DEFAULT_TIMEOUT_S;
      try {
        finalizeHooks.sessionDir = ctx.sessionManager.getSessionDir() ?? void 0;
      } catch {
      }
      const boardFile = boardFileFrom(params.board, finalizeHooks.sessionDir, ctx.cwd);
      let templateBody;
      let templateLabel;
      if (typeof params.template === "string" && params.template) {
        try {
          const loaded = await loadTemplate(params.template, { projectDir: ctx.cwd, homeDir: homedir5() });
          applyTemplate(loaded.body, "");
          templateBody = loaded.body;
          templateLabel = `${loaded.name}@${loaded.version}`;
        } catch (err) {
          meter.recordRefused("template-not-found");
          return noRun(`Refused: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      const extras = {
        templateLabel,
        verifyCommand: typeof params.verify?.command === "string" ? params.verify.command : void 0,
        verifyTimeoutSeconds: typeof params.verify?.timeoutSeconds === "number" && Number.isFinite(params.verify.timeoutSeconds) ? params.verify.timeoutSeconds : void 0
      };
      const slots = [];
      for (const [index, spec] of specs.entries()) {
        const agent = typeof spec?.agent === "string" && AGENT_IDS.includes(spec.agent) ? spec.agent : void 0;
        if (!agent) {
          slots.push({
            index,
            agent: typeof spec?.agent === "string" ? spec.agent : "(missing)",
            reason: `unknown agent. Known: ${AGENT_IDS.join(", ")}`
          });
          continue;
        }
        const adapter = ADAPTERS[agent];
        const mode = isMode(spec.mode) ? spec.mode : adapter.defaultMode;
        const cwdInput = typeof spec.cwd === "string" ? spec.cwd.replace(/^@/, "") : ctx.cwd;
        const cwd = resolve3(ctx.cwd, cwdInput);
        const model = typeof spec.model === "string" ? spec.model : void 0;
        const effort = isEffort(spec.effort) ? spec.effort : void 0;
        const rawExtensions = spec.extensions;
        const noExtensions = typeof spec.noExtensions === "boolean" ? spec.noExtensions : void 0;
        let slotCwd = cwd;
        let slotWorktree;
        let preallocatedId;
        if (params.isolate === true) {
          const top = await findGitTopLevel(cwd);
          if (!top.ok) {
            meter.recordRefused("isolate-not-a-git-repo");
            slots.push({ index, agent, reason: top.reason, mode, cwd });
            continue;
          }
          preallocatedId = nextId(agent);
          slotWorktree = {
            path: join4(top.toplevel, WORKTREE_DIR, preallocatedId),
            branch: `ea-${preallocatedId}`,
            base: top.toplevel
          };
        }
        const checked = validateDispatch(
          agent,
          mode,
          cwd,
          effort,
          slotWorktree?.path ?? cwd,
          { extensions: rawExtensions, noExtensions },
          slotWorktree ? slotWorktree.base : cwd
        );
        if (!checked.ok) {
          meter.recordRefused(checked.reason);
          slots.push({ index, agent, reason: checked.reason, mode, cwd });
          continue;
        }
        let dispatchModel = model;
        let requestedModel;
        if (agent === "pi" && model) {
          const piModel = resolvePiModel(model, ctx);
          if (!piModel.ok) {
            meter.recordRefused(piModel.reason);
            slots.push({ index, agent, reason: piModel.message, mode, cwd });
            continue;
          }
          dispatchModel = piModel.resolved;
          requestedModel = piModel.requested;
        }
        if (slotWorktree) {
          const created = await createTaskWorktree(slotWorktree);
          if (!created.ok) {
            meter.recordRefused("isolate-worktree-failed");
            slots.push({ index, agent, reason: created.reason, mode, cwd });
            continue;
          }
          slotCwd = slotWorktree.path;
        }
        const slotTask = typeof spec.task === "string" && spec.task ? spec.task : taskText;
        const task = startTask(
          agent,
          templateBody ? applyTemplate(templateBody, slotTask) : slotTask,
          slotCwd,
          mode,
          "off",
          DEFAULT_WATCHDOG_MS,
          dispatchModel,
          effort,
          {
            ...extras,
            taskId: preallocatedId,
            worktree: slotWorktree,
            requestedModel,
            brief: slotTask,
            extensions: normalizePiExtensions(rawExtensions),
            noExtensions
          }
        );
        if (boardFile) task.boardFile = boardFile;
        slots.push({ index, agent, task, mode, cwd });
      }
      const dispatched = slots.filter((slot) => slot.task !== void 0);
      if (dispatched.length > 0) {
        onUpdate?.({
          content: [
            {
              type: "text",
              text: `Comparing ${dispatched.map((slot) => slot.task.id).join(", ")} (timeout ${timeoutS}s)`
            }
          ],
          details: { kind: "external-agent-compare", timedOut: false, aborted: false, results: compareResults(slots) }
        });
      }
      let timedOut = false;
      let aborted = false;
      if (dispatched.length > 0) {
        const deadline = Date.now() + timeoutS * 1e3;
        const outcome = await new Promise((resolvePromise) => {
          const finish = (nextTimedOut, nextAborted) => {
            clearInterval(timer);
            signal?.removeEventListener("abort", onAbort);
            resolvePromise({ timedOut: nextTimedOut, aborted: nextAborted });
          };
          const check = () => {
            if (dispatched.every((slot) => slot.task.state !== "running")) return finish(false, false);
            if (Date.now() >= deadline) return finish(true, false);
          };
          const onAbort = () => finish(false, true);
          const timer = setInterval(check, COMPARE_POLL_INTERVAL_MS);
          signal?.addEventListener("abort", onAbort);
          check();
        });
        timedOut = outcome.timedOut;
        aborted = outcome.aborted;
        if (timedOut || aborted) rearmCompareNotifications(dispatched);
        await Promise.all(dispatched.map((slot) => slot.task.finalizePromise));
      }
      const digest = boardDigest(slots, boardFile);
      return {
        content: [
          {
            type: "text",
            text: [
              compareReport(slots, timedOut, aborted, timeoutS),
              digest,
              // A compare batch can be the dispatch that activated the
              // four (a host that parks nothing): the line rides this
              // result, not only external_agent_start's.
              activationNotice(dispatched.map((slot) => slot.task))
            ].filter(Boolean).join("\n")
          }
        ],
        details: { kind: "external-agent-compare", timedOut, aborted, results: compareResults(slots) }
      };
    },
    renderCall(args, theme, _context) {
      const specs = Array.isArray(args.agents) ? args.agents : [];
      const names = specs.map((spec) => typeof spec?.agent === "string" ? spec.agent : "?").join(" vs ");
      const preview = typeof args.task === "string" ? taskPromptPreview(args.task, 60) : "";
      return new Text(
        theme.fg("toolTitle", theme.bold("external-agent compare ")) + theme.fg("accent", `${names || "(no agents)"} \xB7 ${preview}`),
        0,
        0
      );
    },
    renderResult(result, { expanded }, theme, _context) {
      const details = result.details;
      const results = Array.isArray(details?.results) ? details.results : [];
      const unmet = details?.timedOut === true || details?.aborted === true || results.some((entry) => entry.refused || entry.state !== "done");
      const output = resultText(result) || "(no output)";
      if (!expanded || results.length === 0) {
        return new Text(theme.fg(unmet ? "warning" : "success", output), 0, 0);
      }
      const receipts = results.map(
        (entry) => entry.dispatch && entry.taskId ? renderReceipt(entry.dispatch, entry.taskId, true, "actual process dispatch") : `[${entry.index + 1}] ${escapeTerminalControls(entry.agent)} \xB7 refused: ${escapeTerminalControls(entry.reason ?? "unknown reason")}`
      ).join("\n\n");
      return new Text(theme.fg(unmet ? "warning" : "success", `${output}

\u2500\u2500\u2500 Dispatch receipts \u2500\u2500\u2500
${receipts}`), 0, 0);
    }
  });
  pi.registerTool({
    name: "external_agent_steer",
    label: "External Agent Steer",
    description: [
      "Send mid-run guidance to a running external agent task: correct the approach, narrow scope, add a constraint,",
      "or tell it to wrap up early (to cancel instead, use external_agent_stop). Qoder steering requires qodercli",
      "stable >= 1.2.6 and is refused with the reported version otherwise; support matrix: see skill `external-agent`.",
      "For a settled task, use external_agent_follow_up."
    ].join(" "),
    promptGuidelines: [G_STEER],
    parameters: Type.Object({
      taskId: Type.String({ description: "Task id from external_agent_start." }),
      message: Type.String({
        description: "Guidance to inject; it arrives as a new user message."
      })
    }),
    async execute(_id, params) {
      const guard = requireCapableTask(params.taskId, "steer");
      if ("error" in guard) {
        return { content: [{ type: "text", text: guard.error }], details: { steered: false } };
      }
      const task = guard.task;
      if (typeof params.message !== "string" || !params.message.trim()) {
        return { content: [{ type: "text", text: "A non-empty message is required." }], details: { steered: false } };
      }
      if (task.state !== "running") {
        return {
          content: [
            {
              type: "text",
              text: `${task.id} is not running (${task.state}). Use external_agent_follow_up taskId="${task.id}" to continue its session.`
            }
          ],
          details: { steered: false, taskId: task.id, state: task.state }
        };
      }
      const result = await task.driver.steer(params.message);
      if (!result.accepted) {
        return {
          content: [{ type: "text", text: steerResultText(task, result) }],
          details: { steered: false, taskId: task.id, state: task.state, reason: result.reason }
        };
      }
      pushEvent(task, { kind: "tool", text: `steer: ${params.message}`.slice(0, 200) });
      return {
        content: [{ type: "text", text: `${steerResultText(task, result)}${result.note ? ` (${result.note})` : ""}` }],
        details: { steered: true, taskId: task.id, state: task.state, note: result.note }
      };
    },
    renderCall(args, theme, _context) {
      const taskId = typeof args.taskId === "string" ? escapeTerminalControls(args.taskId) : "?";
      const preview = typeof args.message === "string" ? taskPromptPreview(args.message, 60) : "";
      return new Text(theme.fg("toolTitle", theme.bold("external-agent steer ")) + theme.fg("accent", `${taskId} \xB7 ${preview}`), 0, 0);
    }
  });
  pi.registerTool({
    name: "external_agent_follow_up",
    label: "External Agent Follow Up",
    description: [
      "Continue a settled external agent task in the SAME session: it still has everything it did and learned, so do",
      `not restate the task. It runs again and notifies you when the new turn settles. Supported: ${FOLLOWUP_AGENTS}.`,
      "Reclaimed after 30 minutes idle, and a follow-up is then refused \u2014 dispatch a new task.",
      "Relay protocol: see skill `external-agent`."
    ].join(" "),
    promptGuidelines: [G_FOLLOW_UP],
    parameters: Type.Object({
      taskId: Type.String({ description: "Task id from external_agent_start." }),
      message: Type.String({ description: "Follow-up text; ignored for a relay." }),
      fromTaskId: Type.Optional(Type.String({ description: "Relay source task; its answer becomes the message." })),
      purpose: Type.Optional(StringEnum(["reproduce", "combine", "challenge"], { description: "Relay intent." })),
      offset: Type.Optional(Type.Number({ description: "Start byte in the source answer." })),
      length: Type.Optional(Type.Number({ description: "Excerpt bytes (default 4000, max 16000)." }))
    }),
    async execute(_id, params) {
      if (params.fromTaskId != null) return await relayAnswerToTask(params);
      const guard = requireCapableTask(params.taskId, "followUp");
      if ("error" in guard) {
        return { content: [{ type: "text", text: guard.error }], details: { continued: false } };
      }
      const task = guard.task;
      if (typeof params.message !== "string" || !params.message.trim()) {
        return { content: [{ type: "text", text: "A non-empty message is required." }], details: { continued: false } };
      }
      if (task.state === "running") {
        const steerBlocked = task.driver?.steerUnavailableReason;
        const canSteer = ADAPTERS[task.agent].session?.steer === true && !steerBlocked;
        return {
          content: [
            {
              type: "text",
              text: canSteer ? `${task.id} is still running. Use external_agent_steer taskId="${task.id}" for mid-run guidance, or wait for it to settle.` : `${task.id} is still running. ${steerBlocked ? `Steering is unavailable: ${steerBlocked}.` : `${task.agent} does not support mid-run steering.`} Wait for it to settle, then follow up.`
            }
          ],
          details: { continued: false, taskId: task.id, state: task.state }
        };
      }
      if (!task.sessionAlive || !task.driver?.alive) {
        return {
          content: [
            {
              type: "text",
              text: `The session process for ${task.id} has been reclaimed (idle for ${Math.round(IDLE_REAP_MS / 6e4)}m or stopped), so its conversation is gone. Dispatch a new task with a self-contained prompt instead.`
            }
          ],
          details: { continued: false, taskId: task.id, state: task.state, sessionAlive: false }
        };
      }
      try {
        await runFollowUpTurn(task, params.message);
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `Follow-up rejected for ${task.id}: ${err instanceof Error ? err.message : String(err)}`
            }
          ],
          details: { continued: false, taskId: task.id, state: task.state }
        };
      }
      pushEvent(task, { kind: "tool", text: `follow-up: ${params.message}`.slice(0, 200) });
      if (task.state !== "running") {
        return {
          content: [
            {
              type: "text",
              text: `${task.id} (${task.agent}) follow-up turn already settled (${task.state}) in the same session.`
            }
          ],
          details: { continued: true, taskId: task.id, state: task.state }
        };
      }
      return {
        content: [
          {
            type: "text",
            text: [
              `Continued ${task.id} (${task.agent}) in the same session; it is running again.`,
              task.notify === "off" ? `No callback was requested, so poll external_agent_status taskId="${task.id}".` : `You will be notified when this turn settles; a wait that returns the answer suppresses that notification.`
            ].join(" ")
          }
        ],
        details: { continued: true, taskId: task.id, state: task.state }
      };
    },
    renderCall(args, theme, _context) {
      const taskId = typeof args.taskId === "string" ? escapeTerminalControls(args.taskId) : "?";
      const from = typeof args.fromTaskId === "string" ? escapeTerminalControls(args.fromTaskId) : void 0;
      const preview = from ? `${from}\u2192${taskId}` : `${taskId} \xB7 ${typeof args.message === "string" ? taskPromptPreview(args.message, 60) : ""}`;
      return new Text(
        theme.fg("toolTitle", theme.bold(from ? "external-agent relay " : "external-agent follow-up ")) + theme.fg("accent", preview),
        0,
        0
      );
    }
  });
  pi.registerMessageRenderer("external-agent", (message, { expanded, outputPad }, theme) => {
    const details = message.details;
    const content = typeof message.content === "string" ? escapeTerminalControls(message.content) : "";
    if (details && isTaskSnapshot(details.task)) {
      const receipt = renderTaskSnapshot(details.task, expanded);
      const text = expanded && content ? `${content}

\u2500\u2500\u2500 Dispatch receipt \u2500\u2500\u2500
${receipt}` : content || receipt;
      return new Text(theme.fg("toolOutput", text), outputPad, 0);
    }
    return new Text(theme.fg("customMessageText", content), outputPad, 0);
  });
  pi.registerTool({
    name: "external_agent_stop",
    label: "External Agent Stop",
    description: "Terminate a running external agent task by taskId, or every task with all=true \u2014 for a task you judge stuck or no longer need.",
    promptSnippet: "Stop a background external agent task",
    parameters: Type.Object({
      taskId: Type.Optional(Type.String()),
      all: Type.Optional(Type.Boolean())
    }),
    async execute(_id, params) {
      if (params.all) {
        const stopped = [...tasks.values()].filter((t) => stopTask(t)).map((t) => t.id);
        return {
          content: [
            { type: "text", text: stopped.length ? `Stopped: ${stopped.join(", ")}` : "Nothing was running." }
          ],
          details: { stopped }
        };
      }
      const task = params.taskId ? tasks.get(String(params.taskId)) : void 0;
      if (!task) {
        return {
          content: [{ type: "text", text: `Unknown or missing taskId. Known: ${[...tasks.keys()].join(", ")}` }],
          details: {}
        };
      }
      const ok = stopTask(task);
      return {
        content: [{ type: "text", text: ok ? `Stopped ${task.id}.` : `${task.id} was not running (${task.state}).` }],
        details: { taskId: task.id, state: task.state }
      };
    }
  });
}

// src/index.ts
var SKILL_PATH = fileURLToPath4(new URL("../skills/external-agent/SKILL.md", import.meta.url));
function index_default(pi) {
  registerHubTools(pi);
  pi.on("resources_discover", () => ({ skillPaths: [SKILL_PATH] }));
  finalizeHooks.exec = typeof pi.exec === "function" ? pi.exec.bind(pi) : void 0;
  pi.registerCommand?.("external_agent_stats", {
    description: "External-agent usage counters (CLI-reported; not billing).",
    handler: async (_args, ctx) => {
      ctx.ui?.notify?.(formatMeterSnapshot(meter.snapshot()), "info");
    }
  });
  const fleetUi = createFleetUi({
    closeIdleSession: (task) => closeIdleSession(task),
    getTotalsFor: (taskId) => meter.totalsFor(taskId)
  });
  pi.registerCommand?.("external_agent_fleet", {
    description: "Live fleet view: active/inactive/ended sessions, models, briefs. Pass 'widget' to cycle widget mode.",
    handler: async (args, ctx) => {
      if (typeof args === "string" && args.trim().toLowerCase() === "widget") {
        const mode = fleetUi.cycleWidgetMode(ctx);
        ctx.ui?.notify?.(`External agent widget mode: ${mode}`, "info");
        return;
      }
      await fleetUi.openCommand(ctx);
    }
  });
  pi.on("session_start", (event, ctx) => {
    sessionStarted(pi, event);
    fleetUi.onSessionStart(ctx);
  });
  pi.on("session_shutdown", (event) => {
    fleetUi.onSessionShutdown(event);
    sessionShutdown(event);
  });
}
export {
  index_default as default,
  scanWatchdogs,
  stallClock,
  stallTestApi
};
