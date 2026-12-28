/**
 * Pure, cross-CLI fleet model and text formatting for external-agent tasks.
 *
 * Pi-free by construction: no runtime imports from pi packages, no I/O, no
 * timers. Both the TUI surfaces (src/fleet-ui.ts) and the LLM-facing status text
 * (hub/tools.ts, hub/reporting.ts) read the same snapshot so a human and the
 * model never disagree about what is running or what model it uses.
 *
 * Session buckets partition dispatched tasks disjointly and exhaustively:
 *   active   — a turn is running right now (task.state === "running")
 *   inactive — persistent session alive and idle, reusable via follow_up
 *   ended    — session/process closed (reclaimed, exited, stopped or failed)
 * active + inactive + ended === dispatched always. Adapter-refusal rows that
 * never dispatched are counted separately as `refused`, never in `dispatched`.
 */

import type { UsageTotals } from "./meter.ts";
import {
	IDLE_REAP_MS,
	errorsOf,
	escapeTerminalControls,
	stallClock,
	type Task,
} from "./hub/shared.ts";

export type FleetBucket = "active" | "inactive" | "ended";
export type FleetModelSource = "observed" | "requested" | "default";

export interface FleetCounts {
	dispatched: number;
	active: number;
	inactive: number;
	ended: number;
	/** Non-running task outcomes (last turn outcome for still-idle sessions). */
	done: number;
	failed: number;
	stopped: number;
	/** Adapter-refusal rows in the registry that never actually dispatched. */
	refused: number;
}

export interface FleetRow {
	task: Task;
	id: string;
	agent: string;
	transport: "persistent" | "oneshot";
	/** True when this row is an adapter refusal that never dispatched. */
	refused: boolean;
	bucket: FleetBucket;
	/** Compact per-row label: active | inactive | done | failed | stopped | refused. */
	statusLabel: string;
	/** Clean single-line prompt summary (control-escaped, template prefix excluded when available). */
	brief: string;
	modelLabel: string;
	modelSource: FleetModelSource;
	requestedModel?: string;
	contextWindow?: number;
	contextTokens?: number;
	compacting: boolean;
	sessionAlive: boolean;
	startedAt: number;
	endedAt?: number;
	quietMs: number;
	/** Remaining idle lifetime before the 30m reap for inactive rows, in ms. */
	idleRemainingMs?: number;
	usage?: UsageTotals;
	lastError?: string;
	lastActivity?: string;
}

export interface FleetSnapshot {
	counts: FleetCounts;
	/** Sorted active -> inactive -> ended (stable within each group); refused rows last. */
	rows: FleetRow[];
	now: number;
}

/** Whether a settled task's persistent session is still alive and reusable for follow-up. */
export function isReusableIdleSession(task: Task): boolean {
	return task.state !== "running" && task.state !== "stopped" && task.sessionAlive && task.driver?.alive !== false;
}

/** Map one task to its disjoint session bucket (active / inactive / ended). */
export function sessionBucketOf(task: Task): FleetBucket {
	if (task.state === "running") return "active";
	if (isReusableIdleSession(task)) return "inactive";
	return "ended";
}

/**
 * Best truthful model label for a task: CLI-confirmed live/observed model first,
 * then the requested/forwarded model (marked `requested`, not yet confirmed),
 * then `"default"` when neither is known. Never invents a model identifier.
 */
export function modelDisplayOf(task: Task): { label: string; source: FleetModelSource; requested?: string } {
	const clean = (value: string): string => escapeTerminalControls(value).replace(/\s+/g, " ").trim();
	const modelReceipt = task.dispatch?.model;
	const requested =
		modelReceipt && modelReceipt.forwarded && typeof modelReceipt.requested === "string" && modelReceipt.requested
			? clean(modelReceipt.requested)
			: undefined;
	const liveRaw = task.driver?.currentModel ?? task.observedModel;
	const live = typeof liveRaw === "string" && liveRaw ? clean(liveRaw) : "";
	if (live) {
		return { label: live, source: "observed", ...(requested ? { requested } : {}) };
	}
	if (requested) return { label: requested, source: "requested", requested };
	return { label: "default", source: "default", ...(requested ? { requested } : {}) };
}

/** Clean, control-safe one-line task brief (prefers pre-template `brief`). */
export function cleanBriefOf(task: Task): string {
	const raw = typeof task.brief === "string" && task.brief.trim() ? task.brief : task.task;
	const cleaned = escapeTerminalControls(String(raw ?? "")).replace(/\s+/g, " ").trim();
	return cleaned || "(empty task)";
}

function isMeaningfulKind(kind: string): boolean {
	return kind === "message" || kind === "reasoning" || kind === "tool";
}

function groupRank(row: FleetRow): number {
	if (row.refused) return 3;
	if (row.bucket === "active") return 0;
	if (row.bucket === "inactive") return 1;
	return 2;
}

/** Build the current fleet snapshot from the task registry's tasks. */
export function buildFleetSnapshot(
	source: Iterable<Task>,
	totalsFor?: (taskId: string) => UsageTotals | undefined,
	now: number = stallClock.now(),
): FleetSnapshot {
	const counts: FleetCounts = {
		dispatched: 0,
		active: 0,
		inactive: 0,
		ended: 0,
		done: 0,
		failed: 0,
		stopped: 0,
		refused: 0,
	};
	const rows: FleetRow[] = [];

	for (const task of source) {
		const dispatched = task.dispatched !== false;
		const bucket = sessionBucketOf(task);
		const model = modelDisplayOf(task);
		const contextWindow = task.driver?.contextWindow;
		const contextTokens = task.driver?.contextTokens ?? task.contextTokens;
		const lastMeaningful = [...task.events].reverse().find((e) => isMeaningfulKind(e.kind));
		const errs = errorsOf(task);
		const lastError = task.spawnError || (errs ? errs : undefined);

		let statusLabel: string;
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
		const idleRemainingMs =
			bucket === "inactive"
				? Math.max(0, (typeof endedAt === "number" ? endedAt : task.lastEventAt) + IDLE_REAP_MS - now)
				: undefined;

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
			...(model.requested ? { requestedModel: model.requested } : {}),
			...(typeof contextWindow === "number" && contextWindow > 0 ? { contextWindow } : {}),
			...(typeof contextTokens === "number" && contextTokens >= 0 ? { contextTokens } : {}),
			compacting: task.driver?.isCompacting === true,
			sessionAlive: task.sessionAlive && task.driver?.alive !== false,
			startedAt: task.startedAt,
			...(typeof endedAt === "number" ? { endedAt } : {}),
			quietMs: Math.max(0, now - task.lastEventAt),
			...(idleRemainingMs !== undefined ? { idleRemainingMs } : {}),
			...(totalsFor ? { usage: totalsFor(task.id) } : {}),
			...(lastError ? { lastError } : {}),
			...(lastMeaningful ? { lastActivity: lastMeaningful.text.replace(/\s+/g, " ").trim().slice(0, 240) } : {}),
		});
	}

	// Array.prototype.sort is stable: insertion order holds within each bucket.
	rows.sort((a, b) => groupRank(a) - groupRank(b));
	return { counts, rows, now };
}

/** Compact token count formatting (1.0M, 12.3k, 842), no decimals below 1k. */
export function formatTokensCompact(count: number): string {
	if (count < 1000) return String(Math.round(count));
	if (count < 1_000_000) {
		return count < 10_000 ? `${(count / 1000).toFixed(1)}k` : `${Math.round(count / 1000)}k`;
	}
	return `${(count / 1_000_000).toFixed(1)}M`;
}

/** Human context-window occupancy string, or undefined when nothing was reported. */
export function formatContextLabel(contextTokens: number | undefined, contextWindow: number | undefined): string | undefined {
	if (typeof contextTokens === "number" && contextTokens >= 0 && typeof contextWindow === "number" && contextWindow > 0) {
		const pct = Math.round((contextTokens / contextWindow) * 100);
		return `ctx ${formatTokensCompact(contextTokens)}/${formatTokensCompact(contextWindow)} (${pct}%)`;
	}
	if (typeof contextTokens === "number" && contextTokens >= 0) return `ctx ${formatTokensCompact(contextTokens)}`;
	if (typeof contextWindow === "number" && contextWindow > 0) return `window ${formatTokensCompact(contextWindow)}`;
	return undefined;
}

/** Compact context label for table columns (e.g. `4.2k/1.0M`), without percentage. */
export function formatContextCompact(contextTokens: number | undefined, contextWindow: number | undefined): string | undefined {
	if (typeof contextTokens === "number" && contextTokens >= 0 && typeof contextWindow === "number" && contextWindow > 0) {
		return `${formatTokensCompact(contextTokens)}/${formatTokensCompact(contextWindow)}`;
	}
	return formatContextLabel(contextTokens, contextWindow);
}

/** The shared one-line count summary. `withLegend` spells out what `inactive` means. */
export function formatFleetCountsLine(snapshot: FleetSnapshot, withLegend = false): string {
	const { counts } = snapshot;
	const inactive = `inactive${withLegend ? " (idle sessions)" : ""}`;
	return (
		`${counts.dispatched} dispatched · ${counts.active} active · ${counts.inactive} ${inactive} · ${counts.ended} ended` +
		(counts.refused > 0 ? ` · ${counts.refused} refused` : "")
	);
}

/** One line for `external_agent_status` list output (read by the main LLM). */
export function formatFleetStatusHeader(snapshot: FleetSnapshot): string {
	const lines = [`Fleet: ${formatFleetCountsLine(snapshot, true)}`];
	const { done, failed, stopped } = snapshot.counts;
	if (done + failed + stopped > 0) {
		lines.push(`Turn outcomes so far: ${done} done · ${failed} failed · ${stopped} stopped (inactive sessions can still follow up)`);
	}
	return lines.join("\n");
}

/** Multi-line plain-text fleet report for /external_agent_fleet outside TUI and tests. */
export function formatFleetReport(snapshot: FleetSnapshot): string {
	const lines = [
		`External agents — ${formatFleetCountsLine(snapshot, true)}`,
		`Turn outcomes: ${snapshot.counts.done} done · ${snapshot.counts.failed} failed · ${snapshot.counts.stopped} stopped`,
		"Meaning: active = running a turn · inactive = session alive & idle (follow-up ready, 30m idle reclaim) · ended = session/process closed",
	];
	if (snapshot.rows.length === 0) {
		lines.push("No external agent tasks in this session.");
		return lines.join("\n");
	}
	for (const row of snapshot.rows.slice(0, 40)) {
		const ctx = formatContextLabel(row.contextTokens, row.contextWindow);
		const model = `${row.modelLabel}${row.modelSource === "requested" ? " (requested)" : ""}`;
		const usage = row.usage ? ` · in/out ${row.usage.in ?? 0}/${row.usage.out ?? 0}` : "";
		lines.push(
			`${row.id} · ${row.statusLabel} · ${row.agent} · model ${model}${ctx ? ` · ${ctx}` : ""}${usage} · ${truncateDisplay(row.brief, 100)}`,
		);
	}
	if (snapshot.rows.length > 40) lines.push(`… +${snapshot.rows.length - 40} more`);
	return lines.join("\n");
}

/** Very short footer status text (fits alongside other extensions' statuses). */
export function formatFleetFooterStatus(snapshot: FleetSnapshot): string | undefined {
	const { counts } = snapshot;
	if (counts.dispatched === 0 && counts.refused === 0) return undefined;
	if (counts.active + counts.inactive > 0) {
		return `agents ${counts.active} run/${counts.inactive} idle/${counts.ended} end`;
	}
	return `agents ${counts.ended}/${counts.dispatched} ended`;
}

// ---------------------------------------------------------------------------
// Display-width helpers (CJK-aware, no ANSI involved because segments are fitted
// to their plain-text column budget BEFORE theme colors are applied).
// ---------------------------------------------------------------------------

function codePointWidth(cp: number): number {
	// Zero-width joiners / variation selectors / combining marks
	if ((cp >= 0x0300 && cp <= 0x036f) || (cp >= 0x200b && cp <= 0x200d) || (cp >= 0xfe00 && cp <= 0xfe0f)) return 0;
	// East Asian Wide / Fullwidth and common emoji blocks
	if (
		(cp >= 0x1100 && cp <= 0x115f) ||
		(cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
		(cp >= 0xac00 && cp <= 0xd7a3) ||
		(cp >= 0xf900 && cp <= 0xfaff) ||
		(cp >= 0xfe10 && cp <= 0xfe19) ||
		(cp >= 0xfe30 && cp <= 0xfe6f) ||
		(cp >= 0xff00 && cp <= 0xff60) ||
		(cp >= 0xffe0 && cp <= 0xffe6) ||
		(cp >= 0x1f300 && cp <= 0x1f64f) ||
		(cp >= 0x1f900 && cp <= 0x1f9ff) ||
		(cp >= 0x20000 && cp <= 0x3fffd)
	) {
		return 2;
	}
	return 1;
}

/** Terminal column width of plain text (call on uncolored text). */
export function displayWidth(text: string): number {
	let width = 0;
	for (const ch of text) width += codePointWidth(ch.codePointAt(0)!);
	return width;
}

/** Truncate plain text to at most `maxCols` terminal columns, adding `…` when cut. */
export function truncateDisplay(text: string, maxCols: number): string {
	if (maxCols <= 0) return "";
	if (displayWidth(text) <= maxCols) return text;
	const budget = maxCols - 1; // reserve 1 column for …
	if (budget <= 0) return "…";
	let out = "";
	let used = 0;
	for (const ch of text) {
		const w = codePointWidth(ch.codePointAt(0)!);
		if (used + w > budget) break;
		out += ch;
		used += w;
	}
	return `${out}…`;
}

/** Fit plain text to exactly `width` columns (truncate or space-pad). */
export function fitDisplay(text: string, width: number): string {
	if (width <= 0) return "";
	const cut = truncateDisplay(text, width);
	const pad = Math.max(0, width - displayWidth(cut));
	return cut + " ".repeat(pad);
}
