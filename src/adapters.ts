/**
 * External coding agent adapters.
 *
 * Each adapter knows two things and nothing else:
 *   - buildDispatch: how to spell and describe a headless, structured-output invocation
 *   - parseEvent: how to turn one stdout line into a normalized event
 * Everything else (spawn, monitoring, abort, bookkeeping) is shared in hub/registry.ts.
 *
 * Capabilities as currently wired:
 *   codex     -> OpenAI; yolo workhorse with its own sandbox tiers (read-only / workspace-write / danger-full-access)
 *   kimi      -> Moonshot; yolo default, all three tiers over its ACP session: readonly is plan
 *                mode (its guard vetoes Write/Edit) plus the driver rejecting permission
 *                prompts, write is auto, yolo is yolo. Its one-shot print spelling rejects
 *                every permission flag and forces Never Ask, so that spelling is yolo-only.
 *                Why: .agents/notes/implemented/2026-09-21-kimi-acp-driver.md
 *   codebuddy -> Tencent; Claude-Code-compatible surface, yolo default (all tiers open);
 *                ACP session tiers are dontAsk/acceptEdits/fullAccess (one-shot yolo is
 *                bypassPermissions); readonly adds --settings rules + Bash hook.
 *                Why: .agents/notes/implemented/2026-09-07-codebuddy-readonly-hook.md
 *   claude    -> Anthropic; Claude-Code-compatible surface via pi's own gateway, yolo default
 *                (all tiers open), driven as a stream-json persistent session.
 *                Why: .agents/notes/implemented/2026-09-19-claude-adapter-modernization.md
 *   qoder     -> yolo default, stream-json driven; steering is version-gated.
 *                Why: .agents/notes/implemented/2026-09-15-qoder-steering-version-gate.md
 *   dsh       -> DeepSeek harness; yolo default, all three tiers pinned by a
 *                --patch overlay over the permission row and enforced by dsh's
 *                own sandbox. Production runs use the ACP session driver; the
 *                one-shot headless adapter is legacy/internal only.
 *
 * Effort flags as currently supported (hub/registry.ts refuses anything else):
 *   pi        -> --thinking <off|minimal|low|medium|high|xhigh|max>
 *   codebuddy -> --effort <minimal|low|medium|high|xhigh|max> on one-shot ("off" refused
 *                there); inside an ACP session session/set_config_option thought_level
 *                (<disabled|minimal|low|medium|high|xhigh|max>) validated per model
 *   claude    -> --effort <low|medium|high|xhigh|max>
 *   codex     -> --effort <off|minimal|low|medium|high|xhigh|max> (0.180 exec flag, aliases reasoning_effort; "off" -> "none")
 *   kimi      -> none on the one-shot path (refused, see KIMI_ONESHOT_EFFORT_REFUSAL);
 *                inside an ACP session: session/set_config_option thinking <level>, sent
 *                verbatim and validated against the vocabulary session/new advertises
 *   qoder     -> --reasoning-effort <off|low|medium|high|xhigh|max> (no "minimal")
 *   dsh       -> none on the one-shot path (refused, see DSH_ONESHOT_EFFORT_REFUSAL);
 *                inside an ACP session: session/set_config_option reasoning_effort <off|low|high|max>
 */

import { fileURLToPath } from "node:url";
import { dshOverlayPath, prepareDshLaunch, type DshProfile } from "./dsh-launch.ts";

export type AgentId = "codex" | "pi" | "kimi" | "codebuddy" | "claude" | "qoder" | "dsh";

/** Permission mode requested at dispatch; each adapter maps it to real CLI flags. */
export type Mode = "readonly" | "write" | "yolo";

/**
 * Reasoning effort, normalized across CLIs. Not every adapter supports every
 * level (or any level): Adapter.supportedEfforts is the allowlist, hub/registry.ts
 * refuses anything outside it. "off" is spelled "none" in the codex family.
 */
export const EFFORT_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORT_LEVELS)[number];

/**
 * Wire spellings of the normalized effort scale, exported so the persistent
 * session drivers in drivers/ can map with the same vocabulary the
 * one-shot buildDispatch paths use instead of re-deriving it.
 *
 * codex: "off" is spelled "none" (both `exec --effort` and app-server `turn/start`).
 */
export const CODEX_SUPPORTED_EFFORTS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const satisfies readonly Effort[];

export function codexEffortToken(effort: Effort): string {
	if (!(CODEX_SUPPORTED_EFFORTS as readonly string[]).includes(effort)) {
		throw new Error(`codex: unsupported reasoning effort ${JSON.stringify(effort)}`);
	}
	return effort === "off" ? "none" : effort;
}

export function codexSandboxMode(mode: Mode): string {
	if (mode === "readonly") return "read-only";
	if (mode === "write") return "workspace-write";
	if (mode === "yolo") return "danger-full-access";
	throw new Error(`codex: unsupported mode ${JSON.stringify(mode)} (expected readonly, write, or yolo)`);
}

/**
 * dsh's DeepSeek-native primary effort tokens only — not the ACP resolution
 * rule. The ACP reasoning_effort selector is model-dependent; sessions resolve
 * against dshEffortCandidates instead. DeepSeek-native scale:
 *   off->off  minimal->low  low->low  medium->high  high->high
 *   xhigh->max  max->max
 */
const DSH_EFFORT_TOKENS: Record<Effort, string> = {
	off: "off",
	minimal: "low",
	low: "low",
	medium: "high",
	high: "high",
	xhigh: "max",
	max: "max",
};

export function dshEffortToken(effort: Effort): string {
	return DSH_EFFORT_TOKENS[effort];
}

/**
 * Exact-first candidate tokens for dsh's ACP reasoning_effort selector, resolved
 * against the selected model's advertised vocabulary. DeepSeek-native and pi-ai
 * vocabularies differ (off/none/disabled vs low/medium/high, xhigh vs max), so the
 * first candidate present in the model's list wins. "" is never a candidate:
 * dsh spells Provider default as "", which can mean thinking enabled — never off.
 */
const DSH_EFFORT_CANDIDATES: Record<Effort, readonly string[]> = {
	off: ["off", "none", "disabled"],
	minimal: ["minimal", "low"],
	low: ["low"],
	medium: ["medium", "high"],
	high: ["high"],
	xhigh: ["xhigh", "max"],
	max: ["max"],
};

export function dshEffortCandidates(effort: Effort): string[] {
	return [...DSH_EFFORT_CANDIDATES[effort]];
}

/** The codex-vocabulary value dsh reads from DSH_PERMISSION_MODE. */
export function dshPermissionMode(mode: Mode): string {
	return mode === "readonly" ? "read-only" : mode === "write" ? "workspace-write" : "danger-full-access";
}

/**
 * Why an effort request is refused on dsh's legacy one-shot path. The headless
 * profile has no effort flag, while an ACP session sets reasoning_effort over
 * the protocol. The adapter refuses here rather than dropping the override
 * silently; production dsh runs over ACP.
 */
export const DSH_ONESHOT_EFFORT_REFUSAL =
	"dsh forwards reasoning effort only inside an ACP session (session/set_config_option reasoning_effort); " +
	"its one-shot headless profile has no effort knob, so the request is refused rather than dropped. " +
	"Drop the effort parameter, or run dsh over its persistent session.";

/** Token counts a CLI reports for one result, in the meter's field names. */
export interface CliUsage {
	/** Input (prompt-side) tokens, as reported by the target CLI; not billing. */
	in?: number;
	/** Output (completion-side) tokens, as reported by the target CLI; not billing. */
	out?: number;
	/** Cached input tokens the target CLI reported reusing; not billing. */
	cached?: number;
}

/** Normalized event extracted from an agent's stdout stream. */
export interface AgentEvent {
	/** "message" = model prose, "reasoning" = thinking, "tool" = tool activity,
	 *  "usage" = token accounting, "warning" = non-fatal notice, "error" = fatal failure.
	 *
	 *  The warning/error split matters: codex reports benign notices (ignored config
	 *  keys, skill-budget trimming) as `item.type === "error"` while still exiting 0
	 *  and producing a correct answer. Treating those as failures marks good runs bad. */
	kind: "message" | "reasoning" | "tool" | "usage" | "warning" | "error";
	text: string;
	/** CLI self-reported token accounting carried by the same record as this event
	 *  (claude-family result records today). Absent when the record has none. */
	usage?: CliUsage;
	/** Cost in USD as reported by the target CLI; not billing. Only records that
	 *  self-report one carry it, and a placeholder 0 is not attached (it adds
	 *  nothing to a total). */
	costUsd?: number;
	/** Model identifier reported by the CLI itself (provider/id when both are reported). */
	model?: string;
	/** Context-window occupancy in tokens, computed from CLI-reported usage fields. */
	contextTokens?: number;
}

export interface BuildArgsInput {
	task: string;
	cwd: string;
	/** Requested permission mode; the adapter maps it to real CLI flags. */
	mode: Mode;
	model?: string;
	/** Requested reasoning effort; the adapter maps it to real CLI flags. */
	effort?: Effort;
	/** pi only: explicit `-e` extension paths or `builtin:<name>` entries. */
	extensions?: string[];
	/** pi only: false omits `--no-extensions` so pi loads its configured extensions. */
	noExtensions?: boolean;
}

export interface PiExtensionOptions {
	extensions?: string[];
	noExtensions?: boolean;
}

const PI_NON_LOCAL_EXTENSION_PREFIXES = ["npm:", "git:", "github:", "http:", "https:", "ssh:", "builtin:"] as const;

/** Matches pi's isLocalPath(): package, git, URL and builtin: sources resolve outside plain path lookup. */
export function isPiLocalExtensionSource(entry: string): boolean {
	const trimmed = entry.trim();
	return !PI_NON_LOCAL_EXTENSION_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

/** Shape/character rules for raw `extensions` entries; normalization runs only on valid input. */
export function piExtensionEntriesError(entries: unknown): string | undefined {
	if (entries === undefined) return undefined;
	if (!Array.isArray(entries)) return "pi extensions must be an array of strings.";
	for (const entry of entries) {
		if (typeof entry !== "string") return "pi extensions entries must be strings (file/directory paths or builtin:<name>).";
		const trimmed = entry.trim();
		if (!trimmed) return "pi extensions entries must be non-empty strings (omit extensions or pass [] for none).";
		if (trimmed.includes("\0")) return "pi extensions entries must not contain NUL bytes.";
		if (/[\r\n]/.test(trimmed)) return "pi extensions entries must be single-line (no CR or LF characters).";
	}
	return undefined;
}

/** Trimmed, order-preserving, exact-deduped `-e` list; empty/invalid lists collapse to undefined. */
export function normalizePiExtensions(entries: unknown): string[] | undefined {
	if (!Array.isArray(entries)) return undefined;
	const seen = new Set<string>();
	const out: string[] = [];
	for (const entry of entries) {
		if (typeof entry !== "string") continue;
		const trimmed = entry.trim();
		if (!trimmed || /[\0\r\n]/.test(trimmed)) continue;
		if (seen.has(trimmed)) continue;
		seen.add(trimmed);
		out.push(trimmed);
	}
	return out.length > 0 ? out : undefined;
}

/** True for log prefixes that name noise rather than a failure cause. */
function isStderrNoisePrefix(line: string): boolean {
	return /^(warning\b|warn\b|hint\b|note\b|npm warn\b|npm notice\b)/i.test(line);
}

/** Pick the most informative stderr line (prefer real error lines over warnings/hints) for a one-line summary. */
export function piStderrErrorLine(text: string): string {
	const lines = text
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);
	const errorLine = lines.find((line) => !isStderrNoisePrefix(line) && /\b(error|failed|failure|exception|fatal)\b/i.test(line));
	const chosen = errorLine ?? lines.find((line) => !isStderrNoisePrefix(line)) ?? lines[0] ?? "";
	return chosen.slice(0, 500);
}

/**
 * `--no-extensions` stays the default even alongside `-e`: pi's `--no-extensions`
 * disables discovery/configured/built-in extensions only, and explicit `-e` paths
 * still load (pi dedupes merged paths by canonical path).
 */
export function piExtensionFlags(options: PiExtensionOptions = {}): string[] {
	const flags: string[] = [];
	if (options.noExtensions !== false) flags.push("--no-extensions");
	for (const extension of normalizePiExtensions(options.extensions) ?? []) flags.push("-e", extension);
	return flags;
}

/** Receipt fragment naming the active pi extension policy and `-e` entries. */
export function piExtensionPolicySuffix(options: PiExtensionOptions = {}): string {
	const explicit = normalizePiExtensions(options.extensions) ?? [];
	if (options.noExtensions !== false && explicit.length === 0) {
		return "; --no-extensions (discovery, configured and built-in extensions off)";
	}
	if (options.noExtensions === false) {
		return explicit.length > 0
			? `; default pi extensions enabled (no --no-extensions) plus explicit -e: ${explicit.join(", ")}`
			: "; default pi extensions enabled (no --no-extensions)";
	}
	return `; --no-extensions (discovery and built-in extensions off) with explicit -e: ${explicit.join(", ")}`;
}

function piToolPolicy(mode: Mode): string {
	return mode === "readonly"
		? "--tools read,grep,find,ls (edit/write/bash and extension tools never registered)"
		: "full built-in tools; pi has no sandbox (write and yolo are equivalent)";
}

/**
 * How a readonly turn is really bounded, named by whoever does the bounding.
 * The target harness is not always it: claude's `dontAsk` CLI mode denies
 * every tool the user did not pre-approve before a driver permission callback
 * could be reached.
 */
export const READ_ONLY_ENFORCEMENTS = [
	"harness-enforced",
	"best-effort",
	"cli-mode",
	"driver-rejected-prompts",
	"plan-mode-guard",
	"not-enforced",
	"not-applicable",
] as const;
export type ReadOnlyEnforcement = (typeof READ_ONLY_ENFORCEMENTS)[number];

export interface AdapterDispatch {
	argv: string[];
	promptArgIndex: number;
	cwdForwardedToCli: boolean;
	effectivePolicy: string | null;
	readOnlyEnforcement: ReadOnlyEnforcement;
	model: {
		requested?: string;
		forwarded: boolean;
		note: string;
	};
	effort: {
		requested?: string;
		forwarded: boolean;
		note: string;
	};
	/**
	 * Extra environment this dispatch needs, merged OVER process.env by both
	 * spawn paths (never a replacement). A key whose value is `undefined` is
	 * DELETED from the child's environment instead of being passed through —
	 * see mergeSpawnEnv. dsh is the adapter that uses it: the requested
	 * permission tier travels as DSH_PERMISSION_MODE, and an inherited
	 * DSH_HOME is deleted, because a value exported in the user's shell would
	 * otherwise point dsh at a different home than the one the overlay was
	 * written into.
	 */
	env?: Record<string, string | undefined>;
	/**
	 * A non-fatal notice about this dispatch's environment. hub/registry.ts
	 * records it as a task warning event, which is where non-fatal notices are
	 * surfaced (external_agent_status: "non-fatal warnings"). dsh returns it
	 * from its composition anchor: the offline probe found the composed config
	 * disagreeing with what the adapter provisioned (the permission row not
	 * pinned to our overlay, a replaced sandbox/approval row), so the requested
	 * tier may not be the one in force. readonly/write turn that warning into a
	 * refusal; only yolo may run with it.
	 */
	warning?: string;
	/**
	 * Set when this dispatch cannot run as asked — not a bad argv, but a request
	 * the adapter refuses to spell out. hub/registry.ts fails the dispatch with
	 * this reason instead of spawning a process that cannot work, so a refusal
	 * is never a silent drop. dsh returns it for an effort request on the
	 * legacy one-shot path (no effort knob exists there), for an overlay that
	 * cannot be created, and for readonly/write when the composition cannot
	 * prove the requested sandbox tier.
	 */
	refusal?: string;
}

/**
 * Merge an adapter's env over the inherited environment for a spawn. An
 * `undefined` value is a deliberate DELETION: Node would drop the key on its
 * own, but the intent has to be expressible, because a variable the adapter
 * must not let through (dsh's DSH_HOME) can be sitting in the user's shell.
 */
export function mergeSpawnEnv(base: NodeJS.ProcessEnv, extra: Record<string, string | undefined>): NodeJS.ProcessEnv {
	const merged: NodeJS.ProcessEnv = { ...base };
	for (const [key, value] of Object.entries(extra)) {
		// Windows environment variables are case-insensitive, and process.env
		// keeps whatever casing the OS reports: an override or a deletion has to
		// find the variant already there, or the child ends up with both.
		const upper = key.toUpperCase();
		for (const existing of Object.keys(merged)) {
			if (existing !== key && existing.toUpperCase() === upper) delete merged[existing];
		}
		if (value === undefined) delete merged[key];
		else merged[key] = value;
	}
	return merged;
}

export interface Adapter {
	id: AgentId;
	bin: string;
	/** Human-facing note surfaced to the model so it can choose sensibly. */
	provider: string;
	/** What this agent is for; surfaced in the tool description so pi picks the right one. */
	useFor: string;
	/** Mode applied when the caller does not specify one. */
	defaultMode: Mode;
	/** Highest mode this adapter may run; requests above it are refused. */
	maxMode: Mode;
	/** Lowest mode this adapter accepts; requests below it are refused. Default "readonly". */
	minMode?: Mode;
	/** Effort levels this adapter can forward, ascending. Undefined = no control; requests refused. */
	supportedEfforts?: readonly Effort[];
	/** Whether the agent's harness can actually enforce read-only. */
	enforcesReadOnly: boolean;
	/**
	 * The enforcement a readonly turn's receipt reports, when the target
	 * harness is not the enforcer: claude's `dontAsk` CLI mode ("cli-mode").
	 * "driver-rejected-prompts" remains in the enum as a legacy label that no
	 * current adapter emits. Unset means the harness's own layer — a sandbox,
	 * a tool allowlist, settings rules — is the enforcer.
	 */
	readonlyEnforcement?: ReadOnlyEnforcement;
	/**
	 * Why this adapter's mode floor exists, in its own terms. A dispatch below
	 * the floor is refused with this note attached, so the caller reads the
	 * real reason instead of guessing at one.
	 */
	minModeNote?: string;
	/** Known-degraded adapters are still callable but flagged in the tool output. */
	degraded?: string;
	/**
	 * Persistent-session capability. Set for every agent drivers/ drives over
	 * a long-lived connection (see SESSION_DRIVERS / hasSessionDriver); the hub's
	 * registry picks the persistent transport for exactly those agents and the oneshot
	 * buildDispatch/parseEvent path for the rest — there is no fallback between
	 * the two. The tool description is built from the adapter table's steer /
	 * followUp flags and does not include these notes; steerNote feeds the
	 * receipt's effective-policy line.
	 */
	session?: {
		/** Mid-run guidance is possible for this agent. */
		steer: boolean;
		/** The same session survives turn end, so follow-up keeps its context. */
		followUp: boolean;
		/** How mid-run guidance is delivered; injected at a step boundary, never an immediate interrupt. */
		steerNote: string;
	};
	sessionPolicy?: (mode: Mode) => string;
	buildDispatch(input: BuildArgsInput): AdapterDispatch;
	/** Return null for lines that carry no useful signal. */
	parseEvent(line: string): AgentEvent | null;
	/** Optional per-process stateful parser (for streams where error events can be retried). */
	createEventParser?(): (line: string) => AgentEvent | null;
	/** Optional final-answer extraction when the stream alone is ambiguous. */
	finalAnswer?(events: AgentEvent[]): string | undefined;
}

// ---------------------------------------------------------------------------
// Codex — JSONL on stdout via `exec --json`
// ---------------------------------------------------------------------------

/** Shared receipt shape for the effort field; the no-request note is uniform. */
function effortReceipt(effort: Effort | undefined, forwarded: boolean, note: string): AdapterDispatch["effort"] {
	return effort ? { requested: effort, forwarded, note } : { forwarded: false, note: "No effort override requested; the target CLI/config default applies." };
}

function parseCodexLine(line: string): AgentEvent | null {
	let obj: any;
	try {
		obj = JSON.parse(line);
	} catch {
		return null;
	}

	if (obj.type === "turn.completed" && obj.usage) {
		const u = obj.usage;
		return {
			kind: "usage",
			text: `in=${u.input_tokens ?? 0} out=${u.output_tokens ?? 0} cached=${u.cached_input_tokens ?? 0}`,
		};
	}
	if (obj.type === "turn.failed") {
		const message = obj.error?.message ?? obj.message;
		return message ? { kind: "error", text: String(message) } : { kind: "error", text: "codex turn failed" };
	}
	if (obj.type === "error") {
		return obj.message ? { kind: "error", text: String(obj.message) } : { kind: "error", text: "codex stream error" };
	}
	// Emit item content once, on completion; command/file items emit on started so long
	// running tools are visible. Never parse non-JSON stderr here — exec --json writes
	// "Reading additional input from stdin..." to stderr.
	const item = obj.item;
	if (!item) return null;
	if (obj.type === "item.started") {
		if (item.type === "command_execution") return { kind: "tool", text: `$ ${item.command ?? ""}`.trim() };
		if (item.type === "file_change") {
			const paths = Array.isArray(item.changes) ? item.changes.map((c: any) => c?.path).filter(Boolean).join(", ") : "";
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

function codexFamily(
	id: AgentId,
	bin: string,
	provider: string,
	useFor: string,
	// codex is driven over `app-server` (persistent session).
	session?: Adapter["session"],
): Adapter {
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
			// All three modes are real sandbox policies in this family, not prompt requests.
			const sandbox = codexSandboxMode(mode);
			argv.push("--sandbox", sandbox);
			if (model) argv.push("--model", model);
			const token = effort !== undefined ? codexEffortToken(effort) : undefined;
			if (token) argv.push("--effort", token);
			argv.push(task);
			return {
				argv,
				promptArgIndex: argv.length - 1,
				cwdForwardedToCli: true,
				effectivePolicy: `--sandbox ${sandbox}`,
				readOnlyEnforcement: mode === "readonly" ? "harness-enforced" : "not-applicable",
				model: model
					? { requested: model, forwarded: true, note: "Passed to the target CLI as --model." }
					: { forwarded: false, note: "No model override requested; target CLI/config selects the model." },
				effort: effortReceipt(
					effort,
					true,
					`Passed as --effort ${token} (${effort === "off" ? "off is spelled none in this family" : "0.180 exec flag, alias reasoning_effort"}).`,
				),
			};
		},
		parseEvent: parseCodexLine,
	};
}

// ---------------------------------------------------------------------------
// Claude Code family (codebuddy, claude)
// ---------------------------------------------------------------------------

/**
 * Token accounting out of a claude-family result record, using Claude Code's
 * stream-json field names: `usage: { input_tokens, output_tokens,
 * cache_read_input_tokens, ... }`. `cached` is cache READS;
 * `cache_creation_input_tokens` is a cache write and is deliberately not
 * folded in. Fields the record does not carry stay absent — never defaulted.
 */
function claudeUsage(rec: any): CliUsage | undefined {
	const u = rec.usage;
	if (!u || typeof u !== "object") return undefined;
	const usage: CliUsage = {};
	if (typeof u.input_tokens === "number") usage.in = u.input_tokens;
	if (typeof u.output_tokens === "number") usage.out = u.output_tokens;
	if (typeof u.cache_read_input_tokens === "number") usage.cached = u.cache_read_input_tokens;
	return Object.keys(usage).length > 0 ? usage : undefined;
}

/**
 * Shared trap for this family's result record: an API failure comes back as
 *   { "subtype": "success", "is_error": true, "result": "API Error: 524 ..." }
 * Trusting `subtype` alone would swallow the error as a valid answer.
 */
function claudeResultEvent(rec: any): AgentEvent {
	const text = typeof rec.result === "string" ? rec.result : "";
	const failed = rec.is_error === true || /^API Error/i.test(text) || (Array.isArray(rec.errors) && rec.errors.length > 0);
	const detail = Array.isArray(rec.errors) && rec.errors.length > 0 ? rec.errors.join("; ") : text;

	const event: AgentEvent = failed ? { kind: "error", text: detail || "agent reported is_error without detail" } : { kind: "message", text };

	// The same record also carries the run's CLI-reported accounting (a failed
	// run's burned tokens included). Attached only when actually present: an
	// absent field must stay absent, so nothing is invented for records that do
	// not report it.
	const usage = claudeUsage(rec);
	if (usage) event.usage = usage;
	// A cost of exactly 0 is not surfaced. It adds nothing to an accumulated
	// total, and attaching it would change the event shape (and any deep-equal
	// against it) for every record carrying the Claude-Code-shaped default
	// zero — qoder's persistent session driver routes its result records
	// through this same parser. Every non-zero reported amount passes through.
	if (typeof rec.total_cost_usd === "number" && rec.total_cost_usd !== 0) event.costUsd = rec.total_cost_usd;
	return event;
}

/**
 * claude emits its result as ONE compact single-line JSON object (possibly an
 * array of records), so line-framed parsing plus the close-time buffer flush
 * in hub/registry.ts works. codebuddy's `--output-format json` is PRETTY-PRINTED
 * multi-line JSON instead (133 lines for a one-word answer, verified on
 * 2.117.1): every line fails JSON.parse individually and the trailing flush
 * sees only the final "]", so the answer never surfaces. codebuddy therefore
 * dispatches with stream-json (NDJSON, realtime) and parses per line below.
 */
function parseClaudeFamilyLine(line: string): AgentEvent | null {
	let obj: any;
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

/**
 * NDJSON variant for codebuddy stream-json. Line shapes (verified 2.117.1):
 *   {"type":"system","subtype":"init"|"status"}        -> noise
 *   {"type":"file-history-snapshot"}                     -> noise
 *   {"type":"assistant","message":{"content":[blocks]}} -> tool_use = live signal
 *   {"type":"user","message":{...}}                       -> tool results, noise
 *   {"type":"result",subtype,is_error,result,usage}      -> final answer / error
 * Assistant text blocks are deliberately skipped: the result record carries
 * the same prose, and emitting both would double every answer.
 */
function parseClaudeFamilyStreamLine(line: string): AgentEvent | null {
	let obj: any;
	try {
		obj = JSON.parse(line);
	} catch {
		return null;
	}

	if (obj.type === "result") return claudeResultEvent(obj);

	// An API-level retry rides along on an assistant record. It is not an
	// answer and not an error — the CLI is still working — but a silent
	// retry loop looks like a stalled task, so surface it as a warning.
	if (obj.api_retry && typeof obj.api_retry === "object") {
		const retry = obj.api_retry;
		const detail = [retry.error_status ? `status ${retry.error_status}` : "", retry.category ? String(retry.category) : ""].filter(Boolean).join(", ");
		return {
			kind: "warning",
			text: `api retry ${retry.attempt ?? "?"}/${retry.max_retries ?? "?"}${detail ? ` (${detail})` : ""}`,
		};
	}

	if (obj.type === "assistant" && Array.isArray(obj.message?.content)) {
		const calls = obj.message.content
			.filter((b: any) => b?.type === "tool_use")
			.map((b: any) => `${b.name ?? "tool"} ${JSON.stringify(b.input ?? {})}`.slice(0, 200));
		if (calls.length > 0) return { kind: "tool", text: calls.join("; ") };
	}
	return null;
}

/**
 * Runtime-built `--settings` JSON for the codebuddy readonly tier (ACP session
 * runs under dontAsk; one-shot default mode passes the same settings). Verified
 * on CodeBuddy 2.192 ACP: settings allow/deny rules, subagent tool denies
 * (Agent/Task/DelegateTool) and the PreToolUse Bash hook deny silently — no
 * request_permission round-trip, and the turn keeps running. --settings cannot
 * passes rules inline without writing user settings files, and Bash stays out
 * of permissions.deny so the hook runs to classify read-only commands.
 * The Bash hook path is resolved from this module's directory at call time, so
 * it stays correct wherever the extension is installed.
 */
export function buildReadonlySettings(): string {
	const hookPath = fileURLToPath(new URL("../hooks/codebuddy-readonly.js", import.meta.url));
	const quotedHookPath = `'${hookPath.replaceAll("'", `'\\''`)}'`;
	return JSON.stringify({
		permissions: {
			allow: ["Read", "Grep", "Glob", "NotebookRead", "WebSearch", "WebFetch"],
			deny: ["Edit", "Write", "MultiEdit", "NotebookEdit", "NotebookWrite", "PowerShell", "Agent", "Task", "DelegateTool"],
		},
		hooks: {
			PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: `node ${quotedHookPath}` }] }],
		},
	});
}

function claudeFamily(
	id: AgentId,
	bin: string,
	provider: string,
	useFor: string,
	supportedEfforts: readonly Effort[],
	outputFormat: "json" | "stream-json",
	// When set, the yolo tier opens and becomes the default (codebuddy, claude);
	// unset leaves the adapter capped at write.
	yoloPermissionMode?: string,
	degraded?: string,
	// Persistent-session capability: codebuddy over ACP, claude over the
	// stream-json channel. Unset leaves the adapter on the one-shot path.
	session?: Adapter["session"],
	// codebuddy only: when set, the readonly tier runs default mode with this
	// runtime-built --settings JSON (silent allow/deny rules + Bash hook)
	// instead of plan mode — plan's permission requests, once auto-rejected by
	// the ACP driver, cancel the whole turn.
	readonlySettings?: () => string,
	// For stream-json persistent sessions, use dontAsk/acceptEdits/bypassPermissions
	// mapping; for json one-shot, use plan/acceptEdits/yoloPermissionMode.
	streamJsonMapping = false,
	// Set when a readonly turn is bounded by something other than the target
	// harness's own permission layer, so the receipt names what really bounds
	// it (claude: the dontAsk CLI mode).
	readonlyEnforcement?: ReadOnlyEnforcement,
): Adapter {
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
			// "plan" mode is enforced by the harness; it cannot write or run commands.
			// "acceptEdits" auto-approves file edits only. bypassPermissions (codebuddy)
			// runs everything — the codex danger-full-access analogue; verified headless
			// on 2.143.1 (Write executed without prompts, permission_denials empty).
			// codebuddy readonly overrides plan (readonlySettings set): default mode +
			// --settings deny rules refuse silently, so a readonly run neither prompts
			// nor dies on a permission request.
			const settingsJson = mode === "readonly" && !streamJsonMapping ? readonlySettings?.() : undefined;
			const permissionMode = settingsJson
				? "default"
				: streamJsonMapping
					? mode === "readonly"
						? "dontAsk"
						: mode === "write"
							? "acceptEdits"
							: "bypassPermissions"
					: mode === "readonly"
						? "plan"
						: mode === "write"
							? "acceptEdits"
							: (yoloPermissionMode ?? "acceptEdits");
			argv.push("--permission-mode", permissionMode);
			if (settingsJson) argv.push("--settings", settingsJson);
			if (model) argv.push("--model", model);
			if (effort) argv.push("--effort", effort);
			return {
				argv,
				promptArgIndex: 1,
				cwdForwardedToCli: false,
				effectivePolicy: settingsJson
					? "--permission-mode default --settings (allow/deny rules + PreToolUse Bash hook; denies are silent)"
					: `--permission-mode ${permissionMode}`,
				readOnlyEnforcement: mode === "readonly" ? (readonlyEnforcement ?? "harness-enforced") : "not-applicable",
				model: model
					? { requested: model, forwarded: true, note: "Passed to the target CLI as --model." }
					: { forwarded: false, note: "No model override requested; target CLI/config selects the model." },
				effort: effortReceipt(effort, true, "Passed to the target CLI as --effort."),
			};
		},
		parseEvent: outputFormat === "stream-json" ? parseClaudeFamilyStreamLine : parseClaudeFamilyLine,
	};
}

// ---------------------------------------------------------------------------
// Kimi — ACP sessions carry real tiers; the print spelling is yolo-only
// ---------------------------------------------------------------------------

/**
 * Why a mode below yolo is refused on kimi's one-shot spelling. `-p` rejects
 * every permission flag (options.ts:79-87 throws OptionConflictError for
 * --yolo/--auto/--plan) and the print path forces Never Ask (auto) —
 * run-v2-print.ts:481 setMode('auto') — so that spelling selects no tier at
 * all: not below yolo, and not above it either, since Never Ask is more
 * permissive than yolo (Ask When Needed). Static [[permission.rules]] denies
 * still bind. The ACP session is where the tiers are real, and it is the path
 * every dispatch takes.
 */
const KIMI_ONESHOT_TIER_REFUSAL =
	"kimi's one-shot print spelling is yolo-only: -p rejects every permission flag and forces Never Ask (auto), so it can select no tier at all. " +
	"Over its ACP session the tiers are real (readonly is plan mode plus the driver rejecting permission prompts), and that is the path a dispatch takes.";

/**
 * Why an effort request is refused on the one-shot spelling: print mode has no
 * effort knob at all (the level travels as the session's `thinking` config
 * option over ACP), so forwarding it here would drop it silently.
 */
const KIMI_ONESHOT_EFFORT_REFUSAL =
	"kimi forwards reasoning effort only inside its ACP session (session/set_config_option thinking); " +
	"its one-shot print spelling has no effort knob, so the request is refused rather than dropped. " +
	"Drop the effort parameter, or run kimi over its persistent session.";

/**
 * What a kimi session's tier really bounds. readonly is plan mode — the guard
 * vetoes Write/Edit before approval, which is what makes the label true: in
 * every other mode `git-cwd-write-approve` silently approves in-workspace
 * writes and edits, and the driver rejecting every permission request is the
 * fail-closed backstop behind the guard.
 *
 * The two upper tiers are not the same mechanism, and the receipt must not
 * claim they are: in `auto` the dangerous-command guard short-circuits and
 * `auto-mode-approve` then approves every tool call, so a dangerous Bash
 * command runs with no ask at all — while `yolo` is the mode where that ask
 * survives and the driver allows it. AskUserQuestion runs the other way:
 * denied in auto, approved in yolo.
 */
function kimiSessionPolicy(mode: Mode): string {
	if (mode === "readonly") {
		return (
			"kimi plan mode (2.11.1): plan guard vetoes direct Write/Edit (plan file excepted), TaskStop and CronCreate/CronDelete before approval, " +
			"and the driver rejects every session/request_permission; read-only Bash and allow-listed read tools run unasked. " +
			"Delegated subagents do not inherit plan state and can write inside a git workspace without an ask"
		);
	}
	if (mode === "write") {
		return (
			"kimi auto mode (Never Ask): auto-mode-approve approves tool calls so dangerous Bash runs unasked and user ask rules do not prompt; " +
			"AskUserQuestion is denied by policy; deny rules and managed deny/ask rules still bind (managed asks are allowed by driver)"
		);
	}
	return (
		"kimi yolo mode (upstream Ask When Needed): dangerous-command, sensitive-file, .git and user/managed ask asks survive and the driver " +
		"allows once; AskUserQuestion is answered with its first option"
	);
}

const kimiAdapter: Adapter = {
	id: "kimi",
	bin: "kimi",
	provider: "Moonshot",
	useFor:
		"Execution workhorse like codex and pi: code writing and task execution. " +
		"All three tiers run over its ACP session; write (auto) skips asks and yolo keeps dangerous asks that the driver approves.",
	defaultMode: "yolo",
	maxMode: "yolo",
	// The one-shot spelling's floor does not apply to the session path, which
	// serves every tier (see KIMI_ONESHOT_TIER_REFUSAL for the print-mode floor).
	supportedEfforts: EFFORT_LEVELS,
	session: {
		steer: true,
		followUp: true,
		steerNote:
			"_session/steering when initialize top-level _meta.steering.supported is true (otherwise steer refuses and follow-up works); concurrent session/prompt is never used for steer",
	},
	sessionPolicy: kimiSessionPolicy,
	// Not a sandbox: the plan-mode guard plus the driver's rejections are the
	// two layers a readonly run stands on, and the receipt names both.
	readonlyEnforcement: "plan-mode-guard",
	enforcesReadOnly: true,
	buildDispatch({ task, mode, model, effort }) {
		const argv = ["-p", task, "--output-format", "stream-json"];
		if (model) argv.push("--model", model);
		const dispatch: AdapterDispatch = {
			argv,
			promptArgIndex: 1,
			cwdForwardedToCli: false,
			// The requested "yolo" is not what runs: print mode overrides the
			// permission mode to Never Ask (auto) and skips config.toml's
			// default_permission_mode entirely. Static deny rules still bind.
			effectivePolicy: `-p forces Never Ask (auto); config.toml's default_permission_mode is not consulted; static deny rules still apply`,
			readOnlyEnforcement: "not-applicable",
			model: model
				? {
						requested: model,
						forwarded: true,
						note: "Passed to kimi as --model (a model alias from config.toml; the flag exists since kimi-code 0.36.x).",
					}
				: { forwarded: false, note: "No model override requested; kimi's default_model in config.toml applies." },
			effort: effortReceipt(effort, false, `NOT forwarded on this path: ${KIMI_ONESHOT_EFFORT_REFUSAL}`),
		};
		// Both refusals are this spelling's own: the session path serves every
		// tier and forwards effort, so neither is a kimi-wide limit.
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
		let obj: any;
		try {
			obj = JSON.parse(line);
		} catch {
			return null;
		}

		if (obj.role === "assistant") {
			if (Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0) {
				const calls = obj.tool_calls
					.map((c: any) => `${c?.function?.name ?? "tool"} ${typeof c?.function?.arguments === "string" ? c.function.arguments : ""}`.trim())
					.join("; ");
				return { kind: "tool", text: calls.slice(0, 200) };
			}
			if (typeof obj.content === "string" && obj.content.trim()) {
				return { kind: "message", text: obj.content };
			}
			return null;
		}
		return null;
	},
};

export function qoderEffortArg(effort: string): string {
	// Qoder's canonical supportedEfforts token is "none" ("off"/"disabled" are aliases normalized by vo()).
	return effort === "off" ? "none" : effort;
}

function qoderResultUsage(rec: any): CliUsage | undefined {
	const usage = claudeUsage(rec);
	if (!usage) return undefined;
	if (!usage.in && !usage.out && !usage.cached) return undefined; // Qoder zeroes token counts unless internal expose flag set
	return usage;
}

function qoderResultEvent(rec: any): AgentEvent {
	const text = typeof rec.result === "string" ? rec.result : "";
	const nonSuccessSubtype = typeof rec.subtype === "string" && rec.subtype !== "success";
	const errors = Array.isArray(rec.errors)
		? rec.errors.filter((item: unknown): item is string => typeof item === "string" && item.trim().length > 0)
		: [];
	const failed = rec.is_error === true || nonSuccessSubtype || errors.length > 0 || /^API Error/i.test(text);
	const detail =
		errors.length > 0
			? errors.join("; ")
			: text ||
				(typeof rec.error_message === "string" && rec.error_message.trim() ? rec.error_message.trim() : "") ||
				(typeof rec.terminal_reason === "string" && rec.terminal_reason.trim() ? rec.terminal_reason : "") ||
				(nonSuccessSubtype ? String(rec.subtype) : "");
	const event: AgentEvent = failed
		? { kind: "error", text: detail || "agent reported is_error without detail" }
		: { kind: "message", text };
	const usage = qoderResultUsage(rec);
	if (usage) event.usage = usage;
	// Qoder 1.2.7 hardcodes total_cost_usd: 0 (accounting uses total_credits), so this never fires in practice
	// but stays faithful if a future build reports real USD.
	if (typeof rec.total_cost_usd === "number" && rec.total_cost_usd !== 0) event.costUsd = rec.total_cost_usd;
	return event;
}

function parseQoderStreamLine(line: string): AgentEvent | null {
	try {
		const obj = JSON.parse(line);
		if (obj && typeof obj === "object" && obj.type === "result") {
			if (typeof obj.subtype === "string" || obj.is_error === true) return qoderResultEvent(obj);
			return null;
		}
	} catch {
		// fall through to shared non-result parser
	}
	return parseClaudeFamilyStreamLine(line);
}

export function qoderPermissionArgs(mode: Mode): string[] {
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
			'{"disableAllHooks":true}',
		);
	}
	return argv;
}

function qoderEffectivePolicy(mode: Mode): string {
	if (mode === "readonly") {
		return "--permission-mode dont_ask (asks are denied, never auto-approved) + --tools Read,Grep,Glob,WebSearch,WebFetch + --settings disableAllHooks; MCP servers disabled; Agent launches denied";
	}
	if (mode === "write") {
		return "--permission-mode accept_edits (in-directory edits auto-approved; every other permission request is refused, never auto-allowed); headless -p/non-TTY cwd is auto-trusted and session init permissionMode is verified";
	}
	return "--permission-mode bypass_permissions (no sandbox); headless -p/non-TTY cwd is auto-trusted and session init permissionMode is verified";
}

const qoderAdapter: Adapter = {
	id: "qoder",
	bin: "qodercli",
	provider: "Qoder (Alibaba)",
	useFor:
		"Full coding agent with a Claude-Code-compatible CLI surface. All tiers are open and yolo is the default, like codex; " +
		"readonly is harness-enforced through dont_ask plus a built-in tool allowlist. Reach for it for a third independent " +
		"executor or reviewer, or when the user names Qoder.",
	defaultMode: "yolo",
	maxMode: "yolo",
	supportedEfforts: ["off", "low", "medium", "high", "xhigh", "max"],
	session: {
		steer: true,
		followUp: true,
		steerNote:
			'stream-json priority "next" (step boundary of the active turn on qodercli >= 1.2.6 concurrent input pump), never "now" or an interrupt; ' +
			"unstarted steers left at turn end are cancelled via cancel_async_message; steering needs a stable qodercli >= 1.2.6",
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
			model: model
				? { requested: model, forwarded: true, note: "Passed to the target CLI as --model." }
				: { forwarded: false, note: "No model override requested; target CLI/config selects the model." },
			effort: effortReceipt(
				effort,
				true,
				"Passed to the target CLI as --reasoning-effort (public \"off\" is normalized to Qoder's canonical token \"none\"; Qoder also accepts disabled/off aliases, minimal is not offered).",
			),
		};
	},
	parseEvent: parseQoderStreamLine,
};

// ---------------------------------------------------------------------------
// dsh — DeepSeek harness. Production runs use the ACP session driver; the
// headless one-shot adapter below is retained only for the uniform adapter
// interface and internal tests.
//
// Production ACP facts, verified against dsh 0.4.0-rc.1:
//   - `dsh --profile acp` is standard ACP v1 over stdio;
//   - session/new advertises configOptions model and reasoning_effort;
//   - model and effort travel via session/set_config_option; reasoning_effort
//     resolves exact-first from dshEffortCandidates and fails closed when none
//     is advertised (pi-ai routes advertise off/low/medium/high/xhigh);
//   - one prompt at a time is allowed and no steer method is advertised.
//
// Permission modes are carried in DSH_PERMISSION_MODE:
//   readonly -> read-only
//   write    -> workspace-write
//   yolo     -> danger-full-access
// dsh's sandbox enforces the file-effect mode. src/dsh-launch.ts writes the
// last `--patch` overlay, which replaces the permission row with the three
// extension presets and a defaultPreset expression reading the same env. The
// permission service pins that preset into each fresh session, so a profile's
// own default cannot outrank the requested tier. Composition findings are
// warnings for yolo and refusals for readonly/write.
// ---------------------------------------------------------------------------

/**
 * The dsh profile a one-shot run boots. One constant, because the spawn's argv
 * and the anchor probe have to name the same composition.
 */
const DSH_ONESHOT_PROFILE: DshProfile = "headless";

const dshAdapter: Adapter = {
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
		steerNote: "none: dsh ACP permits only one in-flight prompt and advertises no steer method, so guidance waits for the turn to end and must use follow-up",
	},
	sessionPolicy: (mode) =>
		`DSH_PERMISSION_MODE=${dshPermissionMode(mode)} with --patch replacing dsh's permission row config ` +
		"(the three presets are restated and defaultPreset reads that variable, so a profile default cannot outrank it; " +
		"dsh's own sandbox enforces the tier; " +
		(mode === "yolo"
			? "the driver allows permission escalations, as this tier is full access)"
			: "the driver selects the reject_once option for session/request_permission escalations, denying that sandbox escalation so the tier boundary fails closed while the turn continues)"),
	enforcesReadOnly: true,
	buildDispatch({ task, mode, model, effort }) {
		// The overlay path is a pure function of the home directory — spelling it
		// here touches no filesystem, so even a refusal below can report the exact
		// command the caller would otherwise run. --patch precedes the task: the
		// launcher parses it, not dsh's task argument.
		const overlay = dshOverlayPath();
		const argv = ["--profile", DSH_ONESHOT_PROFILE, "--patch", overlay, task];
		const dispatch: AdapterDispatch = {
			argv,
			promptArgIndex: argv.length - 1,
			cwdForwardedToCli: false,
			effectivePolicy:
				`DSH_PERMISSION_MODE=${dshPermissionMode(mode)} with --patch ${overlay} replacing dsh's permission row config ` +
				"(defaultPreset reads that variable and the sandbox/approval rows are anchored to it)",
			readOnlyEnforcement: mode === "readonly" ? "harness-enforced" : "not-applicable",
			model: model
				? {
						requested: model,
						forwarded: false,
						note: "NOT forwarded on the legacy one-shot path: it has no model flag. Production ACP sessions select an advertised model over session/set_config_option.",
					}
				: { forwarded: false, note: "No model override requested; the run profile selects the model." },
			effort: effortReceipt(effort, false, `NOT forwarded: ${DSH_ONESHOT_EFFORT_REFUSAL}`),
		};
		// The transport split first (it is the caller's to fix, and independent of
		// this machine's state), then provisioning. Both are refusals, not throws:
		// hub/registry.ts fails the dispatch with the reason they carry, and a
		// refusal never hands out an env — there is nothing to merge.
		if (effort) return { ...dispatch, refusal: DSH_ONESHOT_EFFORT_REFUSAL };
		// The probe runs under the same profile this dispatch boots: the
		// composition is per profile, so the anchor has to read the right one.
		const launch = prepareDshLaunch(DSH_ONESHOT_PROFILE, mode);
		if (!launch.ok) return { ...dispatch, refusal: launch.reason };
		return {
			...dispatch,
			...(launch.warning ? { warning: launch.warning } : {}),
			// DSH_HOME is deleted rather than set: the overlay above already names
			// the home, and an inherited value would point the child at a home
			// neither provisioned nor anchored.
			env: { DSH_PERMISSION_MODE: dshPermissionMode(mode), DSH_HOME: undefined },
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
		// A bare prefix carries no thinking text. Reporting it would put an empty
		// event into the log, and the hub counts reasoning as progress for the
		// stall watchdog, so noise would reset a stall clock for nothing.
		if (reasoning) return reasoning[1] ? { kind: "reasoning", text: reasoning[1] } : null;
		return { kind: "message", text: line };
	},
};

// ---------------------------------------------------------------------------
// Pi — a child pi process; verified by hand on 2026-07-31 with a real
// `pi --mode json --no-session --no-extensions --tools read,grep,find,ls` run
// ---------------------------------------------------------------------------

/**
 * pi has no OS sandbox, so the permission tiers map onto its tool allowlist:
 *   readonly   -> --tools read,grep,find,ls (edit/write/bash are never registered;
 *                                          this is harness-level enforcement)
 *   write/yolo -> no --tools flag           (full built-in tools; write and yolo
 *                                          are equivalent because bash is unrestricted)
 * `--no-extensions` remains the default so a child cannot dispatch grandchildren
 * on its own. Callers can opt out (`noExtensions: false`) or pass explicit `-e`
 * entries in write/yolo; readonly keeps the fixed built-in tool allowlist.
 */
/**
 * Stateful parser for pi's JSON event stream: an attempt that ends in
 * `stopReason:"error"` may still be retried and recover. Hold the error until
 * `agent_settled` so only a run that actually settles in error emits `error`.
 */
export function createPiEventParser(): (line: string) => AgentEvent | null {
	let pendingError: string | undefined;
	return (line: string): AgentEvent | null => {
		let obj: any;
		try {
			obj = JSON.parse(line);
		} catch {
			return null;
		}
		if (!obj || typeof obj !== "object") return null;
		if (obj.type === "agent_start" || obj.type === "turn_start") pendingError = undefined;
		if (obj.type === "message_end" && obj.message?.role === "assistant") {
			pendingError =
				obj.message.stopReason === "error"
					? typeof obj.message.errorMessage === "string" && obj.message.errorMessage
						? obj.message.errorMessage
						: "assistant response stopped with error"
					: undefined;
			if (obj.message.stopReason === "error") return null;
		}
		if (obj.type === "auto_retry_end" && obj.success === false) return null;
		if (obj.type === "agent_settled") {
			if (!pendingError) return null;
			const text = pendingError.slice(0, 500);
			pendingError = undefined;
			return { kind: "error", text };
		}
		return piAdapter.parseEvent(line);
	};
}

const piAdapter: Adapter = {
	id: "pi",
	bin: "pi",
	provider: "pi itself (child process)",
	useFor:
		"Execution workhorse like codex, with a fully configurable model: the model parameter is passed " +
		"to the child pi as --model (any provider/id from pi's own catalog, e.g. deepseek-v4-flash, with " +
		"optional :<thinking> suffix). Full built-in tools by default; pi has no sandbox, so write and yolo are equivalent.",
	defaultMode: "yolo",
	maxMode: "yolo",
	supportedEfforts: EFFORT_LEVELS,
	// `pi --mode rpc` (verified 0.85.1). The argv prompt is NOT executed in rpc
	// mode — the task must be sent as {"type":"prompt"} on stdin once the
	// process is up, which is also what makes a same-session follow-up possible.
	session: {
		steer: true,
		followUp: true,
		steerNote: "steer command; delivered after the current tool calls finish, before the next model call",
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
			model: model
				? {
						requested: model,
						forwarded: true,
						note: "Passed to the child pi as --model; accepts provider/id patterns and a :<thinking> suffix.",
					}
				: { forwarded: false, note: "No model override requested; the child pi uses its configured default model." },
			effort: effortReceipt(
				effort,
				true,
				"Passed to the child pi as --thinking (clamped to the model's thinkingLevelMap when unsupported; persistent sessions warn on clamp). If model also carries :<thinking>, both are passed.",
			),
		};
	},
	createEventParser: createPiEventParser,
	parseEvent(line) {
		let obj: any;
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
			// pi's JSON mode can exit 0 on a failed assistant response; without this
			// error event both one-shot and RPC paths would report a dead run as done.
			if (obj.message.stopReason === "error") {
				const detail =
					typeof obj.message.errorMessage === "string" && obj.message.errorMessage
						? obj.message.errorMessage
						: "assistant response stopped with error";
				return { kind: "error", text: detail.slice(0, 500) };
			}
			// Deliberate cancels are classified by the transport (stopTask / abort).
			if (obj.message.stopReason === "aborted") return null;
			const content = obj.message.content;
			if (!Array.isArray(content)) return null;
			const text = content
				.filter((b: any) => b?.type === "text")
				.map((b: any) => b.text)
				.join("\n");
			if (text) return { kind: "message", text };
			const thinking = content
				.filter((b: any) => b?.type === "thinking")
				.map((b: any) => b.thinking)
				.join("\n");
			return thinking ? { kind: "reasoning", text: thinking } : null;
		}
		if (obj.type === "tool_execution_start") {
			return { kind: "tool", text: `${obj.toolName} ${JSON.stringify(obj.args ?? "")}`.slice(0, 200) };
		}
		if (obj.type === "turn_end") {
			const u = obj.message?.usage;
			if (!u) return null;
			const where = obj.message?.provider && obj.message?.model ? ` (${obj.message.provider}/${obj.message.model})` : "";
			const event: AgentEvent = {
				kind: "usage",
				text: `in=${u.input ?? 0} out=${u.output ?? 0} cached=${u.cacheRead ?? 0}${where}`,
			};
			const usage: CliUsage = {};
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
				const total =
					typeof u.totalTokens === "number" && u.totalTokens > 0
						? u.totalTokens
						: (u.input ?? 0) + (u.output ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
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
	},
};

// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------

/**
 * Effective policy of a persistent claude stream-json session, which pairs
 * the CLI permission mode with `--permission-prompts host`: residual host
 * prompts are answered by the driver, not shown to a human.
 */
export function claudeSessionPolicy(mode: Mode): string {
	if (mode === "readonly") {
		return "persistent claude stream-json: --permission-mode dontAsk with --permission-prompts host. The CLI itself denies unapproved tools and skips can_use_tool callbacks; permissions.allow rules, read-only Bash auto-approval and configured hooks still apply, and the driver's can_use_tool deny is only a backstop.";
	}
	if (mode === "write") {
		return "persistent claude stream-json: --permission-mode acceptEdits with --permission-prompts host. File edits auto-approve in the CLI and every residual can_use_tool prompt reaching the driver is auto-allowed (broader than acceptEdits alone); deny rules and hooks still bind.";
	}
	return "persistent claude stream-json: --permission-mode bypassPermissions with --permission-prompts host. Permission checks are bypassed in the CLI and any residual host can_use_tool prompts (for example explicit ask rules or safety checks) are auto-allowed by the driver.";
}

const CODEBUDDY_ONESHOT_EFFORT_OFF_REFUSAL =
	'codebuddy one-shot passes effort as --effort <minimal|low|medium|high|xhigh|max>, and the CLI silently ignores "--effort off" ' +
	"(verified 2.192.0). Thinking-off is applied over the persistent ACP session as session/set_config_option thought_level=disabled " +
	"when the selected model advertises it. Drop effort or run codebuddy over its persistent session.";

function codebuddySessionPolicy(mode: Mode): string {
	if (mode === "readonly") {
		return (
			"CodeBuddy ACP readonly: --permission-mode dontAsk + --settings allow/deny rules (write tools, PowerShell and Agent/Task/DelegateTool denied) " +
			"+ PreToolUse read-only Bash hook (dontAsk and hook denies are silent tool refusals that keep the turn alive; Bash hook allows are heuristic " +
			"best-effort, not an OS sandbox; driver selects reject on stray permission asks, which denies and cancels that prompt turn on CLI stdio)"
		);
	}
	if (mode === "write") {
		return (
			"CodeBuddy ACP write: --permission-mode acceptEdits + driver allows residual permission asks with allow_once. " +
			"Not a workspace-write boundary: acceptEdits auto-approves Edit tools without a directory check, and Bash asks are driver-allowed."
		);
	}
	return (
		"CodeBuddy ACP yolo: --permission-mode fullAccess (session mode=fullAccess, skips permission and dangerous-command prompts; " +
		"permissions.deny still highest priority). Steer uses session/steer with contentBlocks."
	);
}

const codebuddyBase = claudeFamily(
	"codebuddy",
	"codebuddy",
	"Tencent CodeBuddy",
	"Fast repository explorer that leans toward codebase understanding and locating feature modules, " +
		"but is a full execution agent too: all tiers open, yolo by default (fullAccess over ACP, bypassPermissions one-shot).",
	// Session path supports off via thought_level=disabled when the selected model advertises it;
	// one-shot --effort off is refused in buildDispatch below.
	EFFORT_LEVELS,
	"stream-json",
	"bypassPermissions",
	undefined,
	{
		steer: true,
		followUp: true,
		steerNote:
			"session/steer RPC with contentBlocks: steered:true queues guidance into the active turn for the next model step boundary (not confirmed applied); steered:false is not applied",
	},
	buildReadonlySettings,
	false,
	"best-effort",
);

const codebuddyAdapter: Adapter = {
	...codebuddyBase,
	sessionPolicy: codebuddySessionPolicy,
	buildDispatch(input) {
		const dispatch = codebuddyBase.buildDispatch(input);
		if (input.effort !== "off") return dispatch;
		return {
			...dispatch,
			argv: dispatch.argv.filter((token, index, all) => token !== "--effort" && all[index - 1] !== "--effort"),
			effort: effortReceipt(input.effort, false, `NOT forwarded on one-shot: ${CODEBUDDY_ONESHOT_EFFORT_OFF_REFUSAL}`),
			refusal: CODEBUDDY_ONESHOT_EFFORT_OFF_REFUSAL,
		};
	},
};

export const ADAPTERS: Record<AgentId, Adapter> = {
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
			steerNote: "turn/steer on the active turn; injected at the next model step boundary",
		},
	),
	pi: piAdapter,
	kimi: kimiAdapter,
	codebuddy: codebuddyAdapter,
	claude: {
		...claudeFamily(
			"claude",
			"claude",
			"Anthropic",
			"Full coding agent on the Claude Code CLI, driven over stream-json with steer/follow-up like codebuddy: all tiers open, " +
				"yolo default. Shares pi's own gateway, so no model diversity.",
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
				steerNote:
					"LF-framed user messages with uuid; sent as priority next / shouldQuery false to fold into the active turn's tool loop at the next step boundary, " +
					"or miss (stay queued as context for a later turn) when it misses the active loop; never starts a turn and is not confirmed applied",
			},
			undefined, // no readonlySettings for claude
			true, // use stream-json mapping
			// readonly is bounded by the CLI itself: under dontAsk claude denies
			// every tool the user has not pre-approved, so the driver's
			// can_use_tool deny is a backstop the CLI preempts, not the enforcer.
			// User permissions.allow rules and claude's read-only Bash heuristics
			// still apply under dontAsk (see docs/adapters.md).
			"cli-mode",
		),
		sessionPolicy: claudeSessionPolicy,
	},
	qoder: qoderAdapter,
	dsh: dshAdapter,
};

export const AGENT_IDS = Object.keys(ADAPTERS) as AgentId[];
