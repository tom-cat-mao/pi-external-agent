import type { Component } from "@earendil-works/pi-tui";
import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	type FleetRow,
	type FleetSnapshot,
	buildFleetSnapshot,
	formatContextCompact,
	formatContextLabel,
	formatFleetCountsLine,
	formatFleetFooterStatus,
	formatFleetReport,
	fitDisplay,
	truncateDisplay,
} from "./fleet.ts";
import { IDLE_REAP_MS, escapeTerminalControls, fmtDuration, type FleetWidgetMode, type Task } from "./hub/shared.ts";
import { taskRegistry, tasks } from "./hub/registry.ts";

export const FLEET_WIDGET_KEY = "external-agent-fleet";
export const FLEET_STATUS_KEY = "external-agent";

export type FleetTheme = { fg: Theme["fg"]; bold: Theme["bold"] };
type ThemeColorName = Parameters<Theme["fg"]>[0];

export interface FleetUiOptions {
	closeIdleSession?: (task: Task) => boolean;
	getTotalsFor?: (taskId: string) => import("./meter.ts").UsageTotals | undefined;
}

export interface FleetUiSession {
	onSessionStart(ctx: unknown): void;
	onSessionShutdown(event?: { reason?: string }): void;
	openCommand(ctx: unknown): Promise<void>;
	cycleWidgetMode(ctx?: unknown): FleetWidgetMode;
}

const PLAIN_THEME: FleetTheme = {
	fg: (_color, text) => text,
	bold: (text) => text,
};

const OVERLAY_OPTIONS = {
	overlay: true as const,
	overlayOptions: { anchor: "center" as const, width: "88%", maxHeight: "82%", margin: 1 },
};

function isTuiContext(value: unknown): value is { mode: string; ui: Record<string, any> } {
	if (!value || typeof value !== "object") return false;
	const ctx = value as { mode?: unknown; ui?: unknown };
	return ctx.mode === "tui" && !!ctx.ui && typeof ctx.ui === "object" && typeof (ctx.ui as Record<string, unknown>).setWidget === "function";
}

function statusColor(row: FleetRow): ThemeColorName {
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

function coloredSegment(text: string, color: ThemeColorName | undefined, theme: FleetTheme, bold = false): string {
	const out = color ? theme.fg(color, text) : text;
	return bold ? theme.bold(out) : out;
}

function isVisibleMode(mode: FleetWidgetMode, snap: FleetSnapshot): boolean {
	if (mode === "off") return false;
	if (mode === "always") return snap.counts.dispatched > 0;
	return snap.counts.active + snap.counts.inactive > 0;
}

function nextModeOf(mode: FleetWidgetMode): FleetWidgetMode {
	return mode === "auto" ? "always" : mode === "always" ? "off" : "auto";
}

/**
 * Widget lines: 1 header + up to maxTaskRows task rows + optional "+N more" line.
 * Every plain segment is fitted BEFORE applying theme colors, so ANSI escapes
 * never inflate column widths and no rendered line wraps.
 */
export function renderFleetWidgetLines(
	snapshot: FleetSnapshot,
	width: number,
	theme: FleetTheme,
	maxTaskRows = 5,
): string[] {
	const w = Math.max(0, Math.floor(width));
	if (w === 0) return [];
	const limit = Math.max(0, Math.floor(maxTaskRows));
	const lines: string[] = [
		theme.bold(theme.fg("accent", truncateDisplay(`External agents · ${formatFleetCountsLine(snapshot, false)}`, w))),
	];
	const shown = snapshot.rows.slice(0, limit);
	for (const row of shown) {
		if (w < 10) {
			lines.push(theme.fg("text", truncateDisplay(`${row.statusLabel} ${row.brief}`, w)));
			continue;
		}
		const fixed: Array<{ text: string; cols: number; color: ThemeColorName }> = [
			{ text: row.statusLabel, cols: 8, color: statusColor(row) },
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
		lines.push(theme.fg("dim", truncateDisplay(`+${snapshot.rows.length - limit} more · /external_agent_fleet`, w)));
	}
	return lines;
}

export interface FleetOverlayOptions {
	tui?: { requestRender?: () => void; terminal?: { rows?: number } } | undefined;
	theme?: FleetTheme | undefined;
	keybindings?: { matches?(data: string, action: string): boolean } | undefined;
	done: (result?: unknown) => void;
	closeIdleSession?: ((task: Task) => boolean) | undefined;
	getSnapshot?: (() => FleetSnapshot) | undefined;
	getTotalsFor?: ((taskId: string) => import("./meter.ts").UsageTotals | undefined) | undefined;
	onCycleWidgetMode?: (() => FleetWidgetMode) | undefined;
	onRefresh?: (() => void) | undefined;
}

/** Build a row from fixed plain-text column budgets + a flexible final column, coloring after fitting. */
function renderColumns(
	fixed: Array<{ text: string; cols: number; color?: ThemeColorName }>,
	last: { text: string; color?: ThemeColorName },
	width: number,
	theme: FleetTheme,
	boldLast = false,
): string {
	const fixedCols = fixed.reduce((sum, seg) => sum + seg.cols, 0);
	const lastCols = width - fixedCols - fixed.length;
	if (lastCols < 1) return coloredSegment(truncateDisplay(last.text, width), last.color, theme);
	const parts = fixed.map((seg) => coloredSegment(fitDisplay(seg.text, seg.cols), seg.color, theme));
	parts.push(coloredSegment(fitDisplay(last.text, lastCols), last.color, theme, boldLast));
	return parts.join(" ");
}

export function createFleetOverlayComponent(opts: FleetOverlayOptions): Component & { dispose(): void } {
	const theme = opts.theme ?? PLAIN_THEME;
	const getSnapshot =
		opts.getSnapshot ??
		(() => buildFleetSnapshot(tasks.values(), opts.getTotalsFor ?? ((id) => taskRegistry.meter?.totalsFor(id))));

	let selected = 0;
	let scrollOffset = 0;
	let showDetails = true;
	let closed = false;
	let disposed = false;

	const requestRender = (): void => {
		try {
			opts.tui?.requestRender?.();
		} catch {
			// host render scheduling is best-effort
		}
	};

	const close = (): void => {
		if (closed) return;
		closed = true;
		try {
			opts.done(undefined);
		} catch {
			// closing must never throw back into key dispatch
		}
	};

	const kbMatches = (data: string, action: string): boolean => {
		try {
			return typeof opts.keybindings?.matches === "function" ? Boolean(opts.keybindings.matches(data, action)) : false;
		} catch {
			return false;
		}
	};

	const overlayColumns = (width: number) => {
		const fixed: Array<{ text: string; label: string; cols: number }> = [
			{ text: ">", label: " ", cols: 1 },
			{ text: "", label: "status", cols: 8 },
		];
		if (width >= 36) fixed.push({ text: "", label: "task", cols: width >= 100 ? 14 : 10 });
		if (width >= 64) fixed.push({ text: "", label: "agent", cols: 8 });
		if (width >= 84) fixed.push({ text: "", label: "model", cols: width >= 96 ? 24 : 18 });
		if (width >= 108) fixed.push({ text: "", label: "ctx", cols: 11 });
		return fixed;
	};

	return {
		invalidate(): void {
			// render() always recomputes from a fresh snapshot
		},
		dispose(): void {
			disposed = true;
		},
		render(rawWidth: number): string[] {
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
				theme.bold(theme.fg("accent", truncateDisplay(`External agents — ${formatFleetCountsLine(snap, false)}`, width))),
				theme.fg(
					"muted",
					truncateDisplay(
						`Turn outcomes: ${counts.done} done · ${counts.failed} failed · ${counts.stopped} stopped` +
							(counts.refused > 0 ? ` · ${counts.refused} refused` : ""),
						width,
					),
				),
				theme.fg(
					"dim",
					truncateDisplay(
						`active = running · inactive = idle session (reusable, ${Math.round(IDLE_REAP_MS / 60_000)}m reap) · ended = closed`,
						width,
					),
				),
			];

			const detailLines: string[] = [];
			const selectedRow = count > 0 ? snap.rows[selected] : undefined;
			if (!selectedRow) {
				detailLines.push(theme.fg("dim", truncateDisplay("No task selected", width)));
			} else if (!showDetails) {
				detailLines.push(
					theme.fg(
						"text",
						truncateDisplay(`> ${selectedRow.id} · ${selectedRow.statusLabel} · ${selectedRow.modelLabel} · ${selectedRow.brief}`, width),
					),
				);
			} else {
				const sourceText =
					selectedRow.modelSource === "observed"
						? "observed"
						: selectedRow.modelSource === "requested"
							? "requested, unconfirmed"
							: "default";
				const modelText =
					`model: ${escapeTerminalControls(selectedRow.modelLabel)} (${sourceText})` +
					(selectedRow.requestedModel && selectedRow.requestedModel !== selectedRow.modelLabel
						? ` · requested: ${escapeTerminalControls(selectedRow.requestedModel)}`
						: "");
				let sessionText = `session: ${selectedRow.bucket}`;
				if (selectedRow.bucket === "inactive") {
					sessionText += ` · idle left ${fmtDuration(selectedRow.idleRemainingMs ?? 0)}`;
				} else if (selectedRow.bucket === "active") {
					sessionText += ` · quiet ${fmtDuration(selectedRow.quietMs)}`;
				}
				if (selectedRow.compacting) sessionText += " · compacting";

				const ctxLabel = formatContextLabel(selectedRow.contextTokens, selectedRow.contextWindow);
				const u = selectedRow.usage;
				const usageText = u
					? `in/out/cached ${u.in ?? 0}/${u.out ?? 0}/${u.cached ?? 0}` +
						(typeof u.costUsd === "number" ? ` · $${u.costUsd.toFixed(4)}` : "")
					: "";
				const ctxUsage = [ctxLabel, usageText].filter((part): part is string => Boolean(part)).join(" · ") || "ctx/usage: —";

				detailLines.push(
					theme.fg("text", truncateDisplay(`brief: ${selectedRow.brief}`, width)),
					theme.fg("text", truncateDisplay(modelText, width)),
					theme.fg("muted", truncateDisplay(sessionText, width)),
					theme.fg("muted", truncateDisplay(ctxUsage, width)),
					theme.fg("dim", truncateDisplay(`cwd: ${escapeTerminalControls(selectedRow.task.cwd ?? "")}`, width)),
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
			const nonListLines =
				headerLines.length + (showColumnHeader ? 1 : 0) + 1 + detailLines.length + 1;
			const listRows = Math.max(
				1,
				Math.min(
					14,
					Math.max(3, Math.floor(termRows * 0.82) - 10 - detailLines.length),
					maxOverlayLines - nonListLines,
				),
			);

			if (count > 0) {
				if (selected < scrollOffset) scrollOffset = selected;
				if (selected >= scrollOffset + listRows) scrollOffset = selected - listRows + 1;
				scrollOffset = Math.max(0, Math.min(Math.max(0, count - listRows), scrollOffset));
			}

			const out = [...headerLines];
			if (showColumnHeader) {
				const fixedPlain = cols.map((c) => ({ text: c.label, cols: c.cols, color: "muted" as ThemeColorName }));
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
						const color: ThemeColorName | undefined =
							colIdx === 0 ? (isSel ? "accent" : undefined) : c.label === "status" ? statusColor(row) : c.label === "task" ? "text" : "muted";
						return { text, cols: c.cols, color };
					});
					out.push(renderColumns(fixed, { text: row.brief, color: isSel ? "text" : "dim" }, width, theme));
				});
			}

			const above = count > 0 ? scrollOffset : 0;
			const below = count > 0 ? Math.max(0, count - (scrollOffset + listRows)) : 0;
			const scrollText =
				(above > 0 ? `+${above} more above` : "top") +
				` · ${count > 0 ? `${selected + 1}/${count}` : "0/0"} · ` +
				(below > 0 ? `+${below} more below` : "end");
			out.push(theme.fg("dim", truncateDisplay(scrollText, width)));
			out.push(...detailLines);
			const mode = taskRegistry.fleetWidgetMode ?? "auto";
			out.push(
				theme.fg(
					"dim",
					truncateDisplay(`↑/↓ or j/k select · Enter/Tab details · x close idle session · w widget:${mode} · q/Esc close`, width),
				),
			);
			return out.slice(0, maxOverlayLines);
		},
		handleInput(data: string): void {
			if (closed || disposed) return;
			if (kbMatches(data, "tui.select.cancel") || data === "\x1b" || data === "q" || data === "\x03") {
				close();
				return;
			}
			if (kbMatches(data, "tui.select.up") || data === "\x1b[A" || data === "\x1bOA" || data === "k") {
				const count = getSnapshot().rows.length;
				selected = count > 0 ? Math.max(0, selected - 1) : 0;
				requestRender();
				return;
			}
			if (kbMatches(data, "tui.select.down") || data === "\x1b[B" || data === "\x1bOB" || data === "j") {
				const count = getSnapshot().rows.length;
				selected = count > 0 ? Math.min(count - 1, selected + 1) : 0;
				requestRender();
				return;
			}
			if (kbMatches(data, "tui.select.confirm") || data === "\r" || data === "\n" || data === "\t") {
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
						// close failure is non-fatal; overlay refreshes from live state
					}
					try {
						opts.onRefresh?.();
					} catch {
						// best-effort controller sync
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
						// fall back to registry toggle below
						taskRegistry.fleetWidgetMode = nextModeOf(taskRegistry.fleetWidgetMode ?? "auto");
					}
				} else {
					taskRegistry.fleetWidgetMode = nextModeOf(taskRegistry.fleetWidgetMode ?? "auto");
				}
				requestRender();
			}
		},
	};
}

export function createFleetUi(options: FleetUiOptions = {}): FleetUiSession {
	let ctxRef: { mode: string; ui: Record<string, any> } | undefined;
	let tuiRef: { requestRender?: () => void } | undefined;
	let widgetMounted = false;
	let timer: ReturnType<typeof setInterval> | undefined;
	let pendingMicrotask = false;
	let generation = 0;
	let sessionActive = false;

	const getSnapshot = (): FleetSnapshot =>
		buildFleetSnapshot(tasks.values(), options.getTotalsFor ?? ((id) => taskRegistry.meter?.totalsFor(id)));

	const clearTimer = (): void => {
		if (timer !== undefined) {
			clearInterval(timer);
			timer = undefined;
		}
	};

	const syncTimer = (snap: FleetSnapshot): void => {
		const shouldRun = sessionActive && !!ctxRef && (widgetMounted || snap.counts.active > 0);
		if (shouldRun && timer === undefined) {
			timer = setInterval(() => {
				refresh();
			}, 2000);
			timer.unref?.();
		} else if (!shouldRun) {
			clearTimer();
		}
	};

	const applyToContext = (target: { mode: string; ui: Record<string, any> }, snap: FleetSnapshot): void => {
		const visible = isVisibleMode(taskRegistry.fleetWidgetMode ?? "auto", snap);
		if (visible && !widgetMounted) {
			widgetMounted = true;
			try {
				target.ui.setWidget(
					FLEET_WIDGET_KEY,
					(tui: { requestRender?: () => void }, theme: FleetTheme) => {
						tuiRef = tui;
						return {
							render(renderWidth: number): string[] {
								return renderFleetWidgetLines(getSnapshot(), renderWidth, theme ?? PLAIN_THEME, 5);
							},
							invalidate(): void {},
							dispose(): void {
								// Controller owns timer/flags; host disposal on unmount or reload is local only.
							},
						};
					},
					{ placement: "aboveEditor" },
				);
			} catch {
				widgetMounted = false;
			}
		} else if (!visible && widgetMounted) {
			widgetMounted = false;
			tuiRef = undefined;
			try {
				target.ui.setWidget(FLEET_WIDGET_KEY, undefined);
			} catch {
				// host may already have cleared widgets
			}
		}

		if (typeof target.ui.setStatus === "function") {
			try {
				const status = snap.counts.dispatched === 0 ? undefined : formatFleetFooterStatus(snap);
				target.ui.setStatus(FLEET_STATUS_KEY, status);
			} catch {
				// status line is best-effort
			}
		}
	};

	const refresh = (): void => {
		if (!sessionActive || !ctxRef) return;
		const snap = getSnapshot();
		applyToContext(ctxRef, snap);
		syncTimer(snap);
		if (widgetMounted) {
			try {
				tuiRef?.requestRender?.();
			} catch {
				// best-effort repaint
			}
		}
	};

	const scheduleRefresh = (): void => {
		if (!sessionActive || !ctxRef || pendingMicrotask) return;
		pendingMicrotask = true;
		const gen = generation;
		queueMicrotask(() => {
			pendingMicrotask = false;
			if (gen !== generation || !sessionActive || !ctxRef) return;
			refresh();
		});
	};

	const boundHandler = (): void => scheduleRefresh();

	const session: FleetUiSession = {
		onSessionStart(ctx: unknown): void {
			if (sessionActive || timer !== undefined) {
				session.onSessionShutdown();
			}
			if (!isTuiContext(ctx)) return;
			ctxRef = ctx;
			tuiRef = undefined;
			widgetMounted = false;
			sessionActive = true;
			generation += 1;
			taskRegistry.notifyFleet = boundHandler;
			refresh();
		},

		onSessionShutdown(_event?: { reason?: string }): void {
			sessionActive = false;
			clearTimer();
			generation += 1;
			pendingMicrotask = false;
			widgetMounted = false;
			tuiRef = undefined;
			ctxRef = undefined;
			if (taskRegistry.notifyFleet === boundHandler) {
				taskRegistry.notifyFleet = undefined;
			}
		},

		async openCommand(ctx: unknown): Promise<void> {
			if (isTuiContext(ctx) && typeof ctx.ui.custom === "function") {
				try {
					await ctx.ui.custom(
						(tui: unknown, theme: FleetTheme, keybindings: unknown, done: (result?: unknown) => void) =>
							createFleetOverlayComponent({
								tui: tui as { requestRender?: () => void; terminal?: { rows?: number } },
								theme: theme ?? PLAIN_THEME,
								keybindings: keybindings as { matches?(data: string, action: string): boolean } | undefined,
								done,
								closeIdleSession: options.closeIdleSession,
								getSnapshot,
								onCycleWidgetMode: () => session.cycleWidgetMode(),
								onRefresh: refresh,
							}),
						OVERLAY_OPTIONS,
					);
					return;
				} catch {
					if (typeof ctx.ui.notify === "function") {
						try {
							ctx.ui.notify(formatFleetReport(getSnapshot()), "info");
						} catch {
							// fall through silently on notify failure
						}
					}
					return;
				}
			}
			const candidate = ctx as { hasUI?: unknown; ui?: { notify?: unknown } } | undefined;
			if (candidate?.hasUI && typeof candidate.ui?.notify === "function") {
				try {
					(candidate.ui.notify as (text: string, level: string) => void)(formatFleetReport(getSnapshot()), "info");
				} catch {
					// non-TUI notify is best-effort
				}
			}
		},

		cycleWidgetMode(ctx?: unknown): FleetWidgetMode {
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
							// best-effort repaint
						}
					}
				}
			}
			return next;
		},
	};

	return session;
}
