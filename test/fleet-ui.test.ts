import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import type { Component } from "@earendil-works/pi-tui";
import type { Task } from "../src/hub/shared.ts";
import { taskRegistry, tasks } from "../src/hub/registry.ts";
import {
	FLEET_STATUS_KEY,
	FLEET_WIDGET_KEY,
	createFleetOverlayComponent,
	createFleetUi,
	renderFleetWidgetLines,
	type FleetTheme,
	type FleetUiSession,
} from "../src/fleet-ui.ts";
import { buildFleetSnapshot, displayWidth } from "../src/fleet.ts";

const plainTheme: FleetTheme = {
	fg: (_c, t) => t,
	bold: (t) => t,
};

const ansiTheme: FleetTheme = {
	fg: (c, t) => `\u001b[31m[${c}]${t}\u001b[0m`,
	bold: (t) => `\u001b[1m${t}\u001b[22m`,
};

let seq = 0;
const addedIds = new Set<string>();
const sessions: FleetUiSession[] = [];

function makeTask(over: Partial<Task> = {}): Task {
	const id = over.id ?? `test-fui-${process.pid}-${++seq}`;
	const now = Date.now();
	const task = {
		id,
		agent: "pi",
		task: `brief for ${id}`,
		cwd: `/tmp/${id}`,
		mode: "readonly",
		dispatch: {
			model: { requested: "requested/model-x", forwarded: true },
			provider: "p",
			argv: [],
			prompt: "",
		},
		state: "running",
		proc: null,
		transport: "persistent",
		answerStartIndex: 0,
		sessionAlive: true,
		startedAt: now - 60_000,
		lastEventAt: now - 5_000,
		lastMeaningfulEventAt: now - 5_000,
		meaningfulIntervals: [],
		events: [],
		stderr: "",
		exitCode: null,
		notify: "steer",
		notified: false,
		watchdogMs: 0,
		lastWatchdogNoticeAt: 0,
		watchdogNotices: 0,
		eventSeq: 0,
		relayDepth: 0,
		relaysReceived: 0,
		brief: `brief for ${id}`,
		...over,
	} as unknown as Task;
	return task;
}

function addTask(over: Partial<Task> = {}): Task {
	const t = makeTask(over);
	tasks.set(t.id, t);
	addedIds.add(t.id);
	return t;
}

function makeSession(options?: Parameters<typeof createFleetUi>[0]): FleetUiSession {
	const s = createFleetUi(options);
	sessions.push(s);
	return s;
}

function flushMicrotasks(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve));
}

afterEach(() => {
	for (const s of sessions.splice(0)) {
		try {
			s.onSessionShutdown({ reason: "quit" });
		} catch {
			// cleanup best-effort
		}
	}
	for (const id of addedIds) tasks.delete(id);
	addedIds.clear();
	taskRegistry.notifyFleet = undefined;
	taskRegistry.fleetWidgetMode = undefined;
});

test("renderFleetWidgetLines fits width 40/80/120/20, bounds line count, and renders header/model/brief/+N more", () => {
	const rows = [];
	for (let i = 0; i < 8; i++) {
		const t = makeTask({
			id: `test-fui-row-${i}`,
			brief: `任务 brief number ${i} with a very long description of the change being made ${"x".repeat(60)}`,
		});
		if (i % 2 === 1) {
			t.state = "done";
			t.sessionAlive = false;
		}
		rows.push(t);
	}
	rows[0]!.observedModel = "claude-sonnet-4";
	const snap = buildSnapshot(rows);

	for (const width of [40, 80, 120, 20]) {
		const plain = renderFleetWidgetLines(snap, width, plainTheme);
		assert.ok(plain.length <= 7, `width ${width} line count ${plain.length}`);
		assert.equal(plain.length, 1 + 5 + 1);
		for (const line of plain) {
			assert.ok(displayWidth(line) <= width, `width ${width}: "${line}" exceeds (${displayWidth(line)})`);
		}
		assert.match(plain[0]!, /External agents · /);
		assert.ok(plain.at(-1)!.includes("+3 more"), plain.at(-1));
		if (width >= 40) assert.ok(plain.at(-1)!.includes("+3 more ·"));
		const ansi = renderFleetWidgetLines(snap, width, ansiTheme);
		assert.ok(ansi.length <= 7);
		assert.deepEqual(ansi, renderFleetWidgetLines(snap, width, ansiTheme));

		if (width >= 80) {
			assert.ok(plain.some((l) => l.includes("claude-sonnet-4")), `model visible at width ${width}`);
			assert.ok(plain[0]!.includes("8 dispatched · 4 active"), plain[0]);
		}
		if (width === 20 || width === 40) {
			assert.ok(!plain[1]!.includes("claude-sonnet-4"), `model dropped at narrow width ${width}`);
		}
	}

	const few = renderFleetWidgetLines(buildSnapshot(rows.slice(0, 2)), 80, plainTheme);
	assert.equal(few.length, 3);
	assert.ok(!few.some((l) => l.includes("more ·")));
});

function buildSnapshot(rows: Task[]) {
	return buildFleetSnapshot(rows, undefined, Date.now());
}

test("snapshot labels and widget colors map active/inactive/done/failed/stopped/refused", () => {
	const active = addTask({ id: "test-fui-c-active", state: "running", sessionAlive: true });
	const inactive = addTask({ id: "test-fui-c-inact", state: "done", sessionAlive: true, endedAt: Date.now() });
	const done = addTask({ id: "test-fui-c-done", state: "done", sessionAlive: false, endedAt: Date.now() });
	const failed = addTask({ id: "test-fui-c-fail", state: "failed", sessionAlive: false, endedAt: Date.now() });
	const stopped = addTask({ id: "test-fui-c-stop", state: "stopped", sessionAlive: false, endedAt: Date.now() });
	const refused = addTask({ id: "test-fui-c-refu", state: "failed", dispatched: false, sessionAlive: false });
	void active;
	void stopped;

	const snap = buildFleetSnapshot([active, inactive, done, failed, stopped, refused], undefined, Date.now());
	const byId = new Map(snap.rows.map((r) => [r.id, r]));
	assert.equal(byId.get(active.id)!.statusLabel, "active");
	assert.equal(byId.get(active.id)!.bucket, "active");
	assert.equal(byId.get(inactive.id)!.statusLabel, "inactive");
	assert.equal(byId.get(inactive.id)!.bucket, "inactive");
	assert.equal(byId.get(done.id)!.statusLabel, "done");
	assert.equal(byId.get(done.id)!.bucket, "ended");
	assert.equal(byId.get(failed.id)!.statusLabel, "failed");
	assert.equal(byId.get(stopped.id)!.statusLabel, "stopped");
	assert.equal(byId.get(refused.id)!.statusLabel, "refused");
	assert.equal(refused.id in Object.fromEntries([]), false);

	const taggedTheme: FleetTheme = {
		fg: (c, t) => `<${c}>${t}</>`,
		bold: (t) => t,
	};
	const expected: Array<[Task, string, string]> = [
		[active, "active", "accent"],
		[inactive, "inactive", "muted"],
		[done, "done", "success"],
		[failed, "failed", "error"],
		[stopped, "stopped", "warning"],
		[refused, "refused", "dim"],
	];
	const lines = renderFleetWidgetLines(snap, 100, taggedTheme, 10);
	for (const [task, label, color] of expected) {
		const line = lines.find((l) => l.includes(task.id))!;
		assert.ok(line, `line for ${task.id}`);
		assert.ok(line.includes(`<${color}>${label.padEnd(8)}</>`), `${task.id} expected ${color} got: ${line}`);
	}
});

interface FakeTuiHost {
	ctx: Record<string, unknown>;
	setWidgetCalls: Array<{ key: string; isMount: boolean }>;
	setStatusCalls: Array<{ key: string; value: string | undefined }>;
	components: Array<{ render(width: number): readonly string[]; dispose(): void; invalidate(): void }>;
	mountedWidgets: Map<string, { render(width: number): readonly string[]; dispose(): void; invalidate(): void }>;
	requestRenderCount: () => number;
}

function makeFakeTuiHost(): FakeTuiHost {
	const setWidgetCalls: Array<{ key: string; isMount: boolean }> = [];
	const setStatusCalls: Array<{ key: string; value: string | undefined }> = [];
	const components: FakeTuiHost["components"] = [];
	const mountedWidgets = new Map<string, FakeTuiHost["components"][number]>();
	let renders = 0;
	const fakeTui = {
		terminal: { rows: 30 },
		requestRender() {
			renders += 1;
		},
	};
	const ui = {
		setWidget(key: string, content: unknown, _opts?: unknown) {
			const isMount = typeof content === "function";
			setWidgetCalls.push({ key, isMount });
			// Mirrors pi InteractiveMode.removeExisting: delete/dispose existing key
			// on both unmount and replacement so map size reflects live widgets.
			const previous = mountedWidgets.get(key);
			if (previous) {
				previous.dispose();
				mountedWidgets.delete(key);
			}
			if (isMount) {
				const factory = content as (t: unknown, th: FleetTheme) => Component & { dispose(): void };
				const comp = factory(fakeTui, plainTheme);
				components.push(comp);
				mountedWidgets.set(key, comp);
			}
		},
		setStatus(key: string, value: string | undefined) {
			setStatusCalls.push({ key, value });
		},
	};
	return {
		ctx: { mode: "tui", hasUI: true, ui },
		setWidgetCalls,
		setStatusCalls,
		components,
		mountedWidgets,
		requestRenderCount: () => renders,
	};
}

test("controller onSessionStart ignores non-TUI / partial contexts and does not steal notifyFleet", () => {
	const sentinel = () => {};
	taskRegistry.notifyFleet = sentinel;
	const s = makeSession();
	s.onSessionStart(undefined);
	s.onSessionStart({});
	s.onSessionStart(null);
	let called = 0;
	s.onSessionStart({ mode: "rpc", hasUI: true, ui: { setWidget() { called++; }, setStatus() {} } });
	s.onSessionStart({ mode: "tui", ui: { setStatus() {} } });
	assert.equal(called, 0);
	assert.equal(taskRegistry.notifyFleet, sentinel);
	assert.doesNotThrow(() => s.onSessionShutdown({ reason: "quit" }));
	assert.equal(taskRegistry.notifyFleet, sentinel);
	taskRegistry.notifyFleet = undefined;
});

test("controller mounts once in auto, coalesces notify storms, unmounts on ended, survives reload without UI calls on shutdown", async () => {
	addTask({ state: "running", brief: "running task" });
	const host = makeFakeTuiHost();
	const s = makeSession();
	s.onSessionStart(host.ctx);
	assert.equal(taskRegistry.notifyFleet !== undefined, true);
	assert.equal(host.setWidgetCalls.filter((c) => c.isMount).length, 1);
	assert.equal(host.setStatusCalls.at(-1)!.key, FLEET_STATUS_KEY);

	const handler = taskRegistry.notifyFleet!;
	for (let i = 0; i < 20; i++) handler();
	handler();
	await flushMicrotasks();
	assert.equal(host.setWidgetCalls.filter((c) => c.isMount).length, 1);
	assert.ok(host.requestRenderCount() > 0);
	assert.ok(host.components[0]!.render(60).length > 0);

	// Settle to ended -> auto mode hides widget, status shows ended summary.
	const t = tasks.get([...addedIds][0]!)!;
	t.state = "done";
	t.sessionAlive = false;
	t.endedAt = Date.now();
	const oldComp = host.components[0]!;
	handler();
	handler();
	await flushMicrotasks();
	const unmountCalls = host.setWidgetCalls.filter((c) => c.key === FLEET_WIDGET_KEY && !c.isMount);
	assert.equal(unmountCalls.length, 1);
	assert.equal(host.mountedWidgets.size, 0, "auto-hide unmount deletes widget from host map");
	assert.equal(host.setWidgetCalls.filter((c) => c.isMount).length, 1);
	assert.match(String(host.setStatusCalls.at(-1)!.value), /ended/);

	// Host disposal of replaced/unmounted component must not unmount or mutate state.
	assert.doesNotThrow(() => {
		oldComp.dispose();
		oldComp.dispose();
	});
	assert.equal(host.setWidgetCalls.length, 2); // 1 mount + 1 unmount (+0 from dispose)
	// Note: setWidgetCalls records key FLEET_WIDGET_KEY for both mount and unmount.
	handler();
	await flushMicrotasks();
	assert.equal(host.setWidgetCalls.filter((c) => c.isMount).length, 1);

	// Reload cycle: active task again -> shutdown does no UI calls, drops notifyFleet identity, re-start remounts.
	t.state = "running";
	t.sessionAlive = true;
	t.endedAt = undefined;
	const beforeShutdownWidget = host.setWidgetCalls.length;
	const beforeShutdownStatus = host.setStatusCalls.length;
	s.onSessionStart(host.ctx);
	assert.ok(host.setWidgetCalls.filter((c) => c.isMount).length >= 2);
	const mountCountBeforeReload = host.setWidgetCalls.filter((c) => c.isMount).length;
	const wBefore = host.setWidgetCalls.length;
	const sBefore = host.setStatusCalls.length;
	s.onSessionShutdown({ reason: "reload" });
	await flushMicrotasks();
	assert.equal(host.setWidgetCalls.length, wBefore);
	assert.equal(host.setStatusCalls.length, sBefore);
	assert.equal(taskRegistry.notifyFleet, undefined);
	assert.ok(beforeShutdownWidget > 0 && wBefore >= beforeShutdownWidget);
	assert.ok(sBefore > beforeShutdownStatus, "re-activation before reload updated status line");
	const staleWidgetBeforeReload = host.mountedWidgets.get(FLEET_WIDGET_KEY);
	assert.ok(staleWidgetBeforeReload, "host widget map holds pre-reload widget until host clears or replaces it");

	s.onSessionStart(host.ctx);
	assert.equal(taskRegistry.notifyFleet !== undefined, true);
	assert.equal(host.setWidgetCalls.filter((c) => c.isMount).length, mountCountBeforeReload + 1);
	assert.equal(host.mountedWidgets.size, 1, "after reload remount exactly one live widget exists in host map");
	assert.notEqual(host.mountedWidgets.get(FLEET_WIDGET_KEY), staleWidgetBeforeReload, "remount replaced stale widget instance");
	s.onSessionShutdown({ reason: "quit" });
});

test("controller mode transitions and cycleWidgetMode cycle auto -> always -> off -> auto with visibility rules", async () => {
	taskRegistry.fleetWidgetMode = undefined;
	const endedOnly = addTask({ state: "done", sessionAlive: false, endedAt: Date.now() });
	const host = makeFakeTuiHost();
	const s = makeSession();
	s.onSessionStart(host.ctx);
	// auto hidden for ended-only dispatched task, footer status still updated
	assert.equal(host.setWidgetCalls.filter((c) => c.isMount).length, 0);
	assert.ok(host.setStatusCalls.at(-1));

	assert.equal(s.cycleWidgetMode(), "always");
	assert.equal(taskRegistry.fleetWidgetMode, "always");
	// always visible iff dispatched > 0 (even with 0 active/inactive)
	assert.equal(host.setWidgetCalls.filter((c) => c.isMount).length, 1);

	assert.equal(s.cycleWidgetMode(), "off");
	assert.equal(taskRegistry.fleetWidgetMode, "off");
	assert.equal(host.setWidgetCalls.filter((c) => !c.isMount).length, 1);

	assert.equal(s.cycleWidgetMode(host.ctx), "auto");
	assert.equal(taskRegistry.fleetWidgetMode, "auto");
	assert.equal(host.setWidgetCalls.filter((c) => c.isMount).length, 1); // still no active/inactive

	void endedOnly;
	s.onSessionShutdown();
});

test("overlay renders bounded lines at width 50 and wide width, navigates/clamps, toggles details, handles keybindings", () => {
	const items: Task[] = [];
	for (let i = 0; i < 30; i++) {
		const t = makeTask({
			id: `test-fui-ov-${String(i).padStart(2, "0")}`,
			brief: `Overlay brief ${i} ${"描述".repeat(20)}`,
			state: i === 0 ? "running" : i < 5 ? "done" : "stopped",
			sessionAlive: i > 0 && i < 5,
			endedAt: i === 0 ? undefined : Date.now(),
			observedModel: i % 3 === 0 ? undefined : "model/observed-1",
			contextTokens: 42_000,
			driver: { contextWindow: 200_000, alive: true } as Task["driver"],
			...(i === 2 ? { spawnError: "boom \u001b[31m red\nline" } : {}),
		});
		tasks.set(t.id, t);
		addedIds.add(t.id);
		items.push(t);
	}

	const tui = { requestRender() {}, terminal: { rows: 24 } };
	const comp = createFleetOverlayComponent({ tui, theme: plainTheme, done: () => {} });

	for (const width of [50, 120]) {
		const lines = comp.render(width);
		assert.ok(lines.length <= Math.floor(24 * 0.82), `lines ${lines.length} vs budget`);
		for (const line of lines) {
			assert.ok(displayWidth(line) <= width, `overlay width ${width} overflow (${displayWidth(line)}): ${line}`);
			assert.ok(!line.includes("\u001b[31m red"), "raw ESC from lastError must be escaped");
		}
	}

	const selectedLine = () => comp.render(120).find((l) => l.startsWith(">"))!;
	const rowIdOf = (line: string) => (line.match(/test-fui-ov-\d\d/) ?? [""])[0]!;

	assert.equal(rowIdOf(selectedLine()), "test-fui-ov-00");
	// Clamp at top
	comp.handleInput("k");
	assert.equal(rowIdOf(selectedLine()), "test-fui-ov-00");

	comp.handleInput("j");
	assert.equal(rowIdOf(selectedLine()), "test-fui-ov-01");
	comp.handleInput("\x1b[B");
	assert.equal(rowIdOf(selectedLine()), "test-fui-ov-02");
	comp.handleInput("\x1bOA");
	assert.equal(rowIdOf(selectedLine()), "test-fui-ov-01");
	comp.handleInput("\x1b[A");
	assert.equal(rowIdOf(selectedLine()), "test-fui-ov-00");

	for (let i = 0; i < 50; i++) comp.handleInput("j");
	assert.equal(rowIdOf(selectedLine()), "test-fui-ov-29");
	assert.ok(comp.render(120).some((l) => l.includes("more above")));

	// Toggle details off -> single summary line, brief detail line disappears.
	const taskRowRe = /^..(active|inactive|done|failed|stopped|refused) /;
	const withDetailsRows = comp.render(120).filter((l) => taskRowRe.test(l)).length;
	comp.handleInput("\t");
	const compact = comp.render(120);
	assert.ok(compact.filter((l) => taskRowRe.test(l)).length > withDetailsRows, "compact mode gives more room to list");
	assert.ok(!compact.some((l) => l.startsWith("brief:")));
	comp.handleInput("\r");
	assert.ok(comp.render(120).some((l) => l.startsWith("brief:")));

	// Confirm toggles details again via keybindings; custom keybinding up works.
	const kb = {
		matches(data: string, action: string) {
			if (action === "tui.select.up") return data === "CUSTOM_UP";
			if (action === "tui.select.confirm") return data === "SPACE";
			return false;
		},
	};
	comp.handleInput("k");
	const beforeCustom = rowIdOf(selectedLine());
	const kbComp = createFleetOverlayComponent({ tui, theme: plainTheme, done: () => {}, keybindings: kb });
	kbComp.handleInput("j");
	assert.equal(rowIdOf(kbComp.render(120).find((l) => l.startsWith(">"))!), "test-fui-ov-01");
	kbComp.handleInput("CUSTOM_UP");
	assert.equal(rowIdOf(kbComp.render(120).find((l) => l.startsWith(">"))!), "test-fui-ov-00");
	kbComp.handleInput("SPACE");
	assert.ok(!kbComp.render(120).some((l) => l.startsWith("brief:")));
	void beforeCustom;

	// Throwing keybindings must not break raw keys.
	const throwingKb = { matches() { throw new Error("kb down"); } };
	const rawComp = createFleetOverlayComponent({ tui, theme: plainTheme, done: () => {}, keybindings: throwingKb });
	rawComp.handleInput("j");
	assert.equal(rowIdOf(rawComp.render(120).find((l) => l.startsWith(">"))!), "test-fui-ov-01");
});

test("overlay x closes only inactive non-refused sessions once, w cycles widget mode, close keys call done once", () => {
	const active = addTask({ id: "test-fui-x-active", state: "running", sessionAlive: true });
	const inactive = addTask({ id: "test-fui-x-inact", state: "done", sessionAlive: true, endedAt: Date.now() });
	addTask({ id: "test-fui-x-refu", state: "failed", dispatched: false, sessionAlive: false });

	const closeCalls: Task[] = [];
	const closeIdleSession = (t: Task): boolean => {
		closeCalls.push(t);
		t.sessionAlive = false;
		return true;
	};
	let doneCalls = 0;
	const tui = { requestRender() {}, terminal: { rows: 30 } };
	const comp = createFleetOverlayComponent({
		tui,
		theme: plainTheme,
		done: () => { doneCalls++; },
		closeIdleSession,
	});

	// Row 0 is active
	comp.handleInput("x");
	assert.equal(closeCalls.length, 0);

	// Row 1 is inactive (sorted active -> inactive -> ended -> refused)
	comp.handleInput("j");
	comp.handleInput("x");
	assert.equal(closeCalls.length, 1);
	assert.equal(closeCalls[0]!.id, inactive.id);
	// Bucket became ended after close -> second x does not call again
	comp.handleInput("x");
	assert.equal(closeCalls.length, 1);
	void active;

	// w cycles mode without closing overlay
	taskRegistry.fleetWidgetMode = undefined;
	comp.handleInput("w");
	assert.equal(taskRegistry.fleetWidgetMode, "always");
	comp.handleInput("w");
	assert.equal(taskRegistry.fleetWidgetMode, "off");
	comp.handleInput("w");
	assert.equal(taskRegistry.fleetWidgetMode, "auto");
	assert.equal(doneCalls, 0);

	// dispose() is an idempotent no-op and never calls done
	comp.dispose();
	comp.dispose();
	assert.equal(doneCalls, 0);

	for (const key of ["\x1b", "q", "\x03"]) {
		let calls = 0;
		const c = createFleetOverlayComponent({ tui, theme: plainTheme, done: () => { calls++; } });
		c.handleInput(key);
		c.handleInput(key);
		c.handleInput("q");
		c.handleInput("\x03");
		assert.equal(calls, 1, `close key ${JSON.stringify(key)}`);
	}

	// cancel via keybindings
	let kbDone = 0;
	const kbComp = createFleetOverlayComponent({
		tui,
		theme: plainTheme,
		done: () => { kbDone++; },
		keybindings: { matches: (_d, a) => a === "tui.select.cancel" },
	});
	kbComp.handleInput("whatever");
	kbComp.handleInput("whatever");
	assert.equal(kbDone, 1);
});

test("openCommand TUI custom overlay factory, w key syncing widget mode, error fallback, and non-TUI notify", async () => {
	addTask({ state: "running", brief: "open command task" });
	let customOpts: unknown;
	let overlayComp: (Component & { dispose(): void }) | undefined;
	let doneFn: ((r?: unknown) => void) | undefined;
	let customDoneCalls = 0;
	const renders = { count: 0 };
	const host = makeFakeTuiHost();
	(host.ctx.ui as Record<string, unknown>).custom = async (
		factory: (tui: unknown, theme: FleetTheme, kb: unknown, done: (r?: unknown) => void) => Component & { dispose(): void },
		opts: unknown,
	) => {
		customOpts = opts;
		const comp = factory(host.ctx ? { requestRender() { renders.count++; }, terminal: { rows: 40 } } : {}, plainTheme, undefined, (r?: unknown) => {
			customDoneCalls++;
			void r;
		});
		overlayComp = comp;
		return comp;
	};

	const closeIdleSession = (t: Task): boolean => {
		t.sessionAlive = false;
		return true;
	};
	const s = makeSession({ closeIdleSession });
	await s.openCommand(host.ctx);
	assert.ok(overlayComp);
	assert.deepEqual(customOpts, {
		overlay: true,
		overlayOptions: { anchor: "center", width: "88%", maxHeight: "82%", margin: 1 },
	});
	overlayComp!.handleInput("w");
	assert.equal(taskRegistry.fleetWidgetMode, "always");
	overlayComp!.handleInput("\x1b");
	overlayComp!.handleInput("\x1b");
	assert.equal(customDoneCalls, 1);
	doneFn = undefined;
	void doneFn;

	// custom throws -> fallback notify
	let notifyCalls: Array<{ text: string; level: string }> = [];
	const errCtx = {
		mode: "tui",
		ui: {
			setWidget() {},
			custom() { throw new Error("no overlay"); },
			notify(text: string, level: string) { notifyCalls.push({ text, level }); },
		},
	};
	await s.openCommand(errCtx);
	assert.equal(notifyCalls.length, 1);
	assert.equal(notifyCalls[0]!.level, "info");
	assert.ok(notifyCalls[0]!.text.includes("External agents —"));
	notifyCalls = [];

	// Non-TUI notify
	const nonTuiNotify: string[] = [];
	await s.openCommand({ hasUI: true, ui: { notify: (text: string) => nonTuiNotify.push(text) } });
	assert.equal(nonTuiNotify.length, 1);
	assert.ok(nonTuiNotify[0]!.includes("External agents —"));

	await s.openCommand(undefined);
	await s.openCommand({ hasUI: false, ui: { notify: () => { throw new Error("should not notify"); } } });
	await s.openCommand({});
});
