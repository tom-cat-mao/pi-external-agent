/**
 * Pure fleet model (`src/fleet.ts`) and usage meter (`src/meter.ts`) tests.
 * No processes, no pi stubs. Run with `node --test test/fleet-model.test.ts`.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
	buildFleetSnapshot,
	displayWidth,
	fitDisplay,
	formatContextLabel,
	formatFleetFooterStatus,
	formatFleetReport,
	formatFleetStatusHeader,
	modelDisplayOf,
	truncateDisplay,
} from "../src/fleet.ts";
import { createMeter } from "../src/meter.ts";
import { IDLE_REAP_MS, type DispatchReceipt, type Task } from "../src/hub/shared.ts";
import type { SessionDriver } from "../src/drivers/base.ts";

function makeReceipt(model: DispatchReceipt["model"] = { forwarded: false, note: "none" }): DispatchReceipt {
	return {
		version: 1,
		executable: "pi",
		argv: [],
		promptArgIndex: 0,
		prompt: "do something",
		cwd: "/tmp",
		cwdForwardedToCli: false,
		stdin: "jsonrpc",
		shell: false,
		agent: "pi",
		provider: "test",
		requestedMode: "readonly",
		effectivePolicy: null,
		readOnlyEnforcement: "harness-enforced",
		model,
		effort: { forwarded: false, note: "none" },
		notify: "off",
		watchdogMs: 0,
		environment: "inherited from Pi process; values hidden",
		transport: "persistent",
	};
}

function makeTask(overrides: Partial<Task> & { id: string }): Task {
	return {
		agent: "pi",
		task: "do something",
		cwd: "/tmp",
		mode: "readonly",
		dispatch: makeReceipt(),
		state: "running",
		proc: null,
		transport: "persistent",
		answerStartIndex: 0,
		sessionAlive: true,
		startedAt: 1_000,
		lastEventAt: 1_000,
		lastMeaningfulEventAt: 1_000,
		meaningfulIntervals: [],
		events: [],
		stderr: "",
		exitCode: null,
		notify: "off",
		notified: false,
		watchdogMs: 0,
		lastWatchdogNoticeAt: 0,
		watchdogNotices: 0,
		eventSeq: 0,
		relayDepth: 0,
		relaysReceived: 0,
		dispatched: true,
		...overrides,
	};
}

function stubDriver(fields: Partial<SessionDriver>): SessionDriver {
	return fields as SessionDriver;
}

test("fleet partition: active/inactive/ended partition dispatched, refused counted separately", () => {
	const tasks: Task[] = [
		makeTask({ id: "oneshot-running", transport: "oneshot" }),
		makeTask({ id: "persist-running", state: "running" }),
		makeTask({
			id: "done-idle",
			state: "done",
			sessionAlive: true,
			driver: stubDriver({ alive: true }),
		}),
		makeTask({
			id: "failed-idle",
			state: "failed",
			sessionAlive: true,
			driver: stubDriver({ alive: true }),
		}),
		makeTask({
			id: "stopped-ended",
			state: "stopped",
			sessionAlive: true,
			driver: stubDriver({ alive: true }),
		}),
		makeTask({
			id: "driver-dead-ended",
			state: "done",
			sessionAlive: true,
			driver: stubDriver({ alive: false }),
		}),
		makeTask({ id: "reaped-ended", state: "done", sessionAlive: false }),
		makeTask({
			id: "refused-row",
			state: "failed",
			dispatched: false,
			sessionAlive: false,
			dispatch: makeReceipt(),
		}),
	];

	const snap = buildFleetSnapshot(tasks, undefined, 5_000);
	const byId = new Map(snap.rows.map((row) => [row.id, row]));

	assert.equal(byId.get("oneshot-running")?.bucket, "active");
	assert.equal(byId.get("oneshot-running")?.statusLabel, "active");
	assert.equal(byId.get("persist-running")?.bucket, "active");
	assert.equal(byId.get("done-idle")?.bucket, "inactive");
	assert.equal(byId.get("done-idle")?.statusLabel, "inactive");
	assert.equal(byId.get("failed-idle")?.bucket, "inactive");
	assert.equal(byId.get("stopped-ended")?.bucket, "ended");
	assert.equal(byId.get("stopped-ended")?.statusLabel, "stopped");
	assert.equal(byId.get("driver-dead-ended")?.bucket, "ended");
	assert.equal(byId.get("driver-dead-ended")?.statusLabel, "done");
	assert.equal(byId.get("reaped-ended")?.bucket, "ended");

	const refused = byId.get("refused-row")!;
	assert.equal(refused.refused, true);
	assert.equal(refused.statusLabel, "refused");

	const { counts } = snap;
	assert.equal(counts.dispatched, 7);
	assert.equal(counts.active, 2);
	assert.equal(counts.inactive, 2);
	assert.equal(counts.ended, 3);
	assert.equal(counts.refused, 1);
	assert.equal(counts.done, 3);
	assert.equal(counts.failed, 1);
	assert.equal(counts.stopped, 1);
	assert.equal(counts.active + counts.inactive + counts.ended, counts.dispatched);
	assert.equal(snap.rows.length, tasks.length);
});

test("fleet idleRemainingMs counts down with now and clamps at 0", () => {
	const endedAt = 100_000;
	const task = makeTask({ id: "idle", state: "done", endedAt, lastEventAt: endedAt });
	const first = buildFleetSnapshot([task], undefined, 120_000).rows[0]!.idleRemainingMs;
	const second = buildFleetSnapshot([task], undefined, 150_000).rows[0]!.idleRemainingMs;
	assert.equal(first, endedAt + IDLE_REAP_MS - 120_000);
	assert.equal(second, endedAt + IDLE_REAP_MS - 150_000);
	assert.ok(second! < first!);
	const clamped = buildFleetSnapshot([task], undefined, endedAt + IDLE_REAP_MS + 50_000).rows[0]!.idleRemainingMs;
	assert.equal(clamped, 0);

	// Falls back to lastEventAt when endedAt is absent; undefined for non-inactive rows.
	const noEnded = makeTask({ id: "idle-no-end", state: "done", endedAt: undefined, lastEventAt: 90_000 });
	assert.equal(
		buildFleetSnapshot([noEnded], undefined, 100_000).rows[0]!.idleRemainingMs,
		90_000 + IDLE_REAP_MS - 100_000,
	);
	const active = makeTask({ id: "act", state: "running" });
	assert.equal(buildFleetSnapshot([active], undefined, 100_000).rows[0]!.idleRemainingMs, undefined);
});

test("fleet rows sort active -> inactive -> ended -> refused, stable within each group (not by time)", () => {
	const tasks: Task[] = [
		makeTask({ id: "ended-1", state: "done", sessionAlive: false, startedAt: 9000 }),
		makeTask({ id: "active-1", state: "running", startedAt: 5000 }),
		makeTask({ id: "refused-1", state: "failed", dispatched: false, startedAt: 4000 }),
		makeTask({ id: "inactive-1", state: "done", startedAt: 100 }),
		makeTask({ id: "active-2", state: "running", startedAt: 1 }),
		makeTask({ id: "ended-2", state: "stopped", startedAt: 8000 }),
		makeTask({ id: "inactive-2", state: "done", startedAt: 50 }),
		makeTask({ id: "refused-2", state: "failed", dispatched: false, startedAt: 2 }),
	];
	const ids = buildFleetSnapshot(tasks).rows.map((r) => r.id);
	assert.deepEqual(ids, [
		"active-1",
		"active-2",
		"inactive-1",
		"inactive-2",
		"ended-1",
		"ended-2",
		"refused-1",
		"refused-2",
	]);
});

test("fleet brief prefers brief over template task and escapes terminal controls onto one line", () => {
	const wrapped = makeTask({
		id: "brief-task",
		brief: "user goal\x1b[31m!\x1b[0m\nsecond\tline",
		task: "TEMPLATE PREAMBLE: long instructions ... user goal",
	});
	const row = buildFleetSnapshot([wrapped]).rows[0]!;
	assert.equal(row.brief.includes("TEMPLATE PREAMBLE"), false);
	assert.equal(row.brief.includes("\x1b"), false);
	assert.equal(row.brief.includes("\n"), false);
	assert.equal(row.brief.includes("\t"), false);
	assert.ok(row.brief.includes("\\x1B"));
	assert.ok(row.brief.startsWith("user goal"));

	const plain = buildFleetSnapshot([makeTask({ id: "p", brief: "user goal" })]).rows[0]!;
	assert.equal(plain.brief, "user goal");
	const fallback = buildFleetSnapshot([makeTask({ id: "f", task: "raw task text" })]).rows[0]!;
	assert.equal(fallback.brief, "raw task text");
});

test("fleet model precedence: driver.currentModel > observedModel > forwarded requested > default", () => {
	const requested = { requested: "req-m", forwarded: true, note: "forwarded" };
	const full = makeTask({
		id: "m1",
		driver: stubDriver({ currentModel: "drv/m" }),
		observedModel: "ev/m",
		dispatch: makeReceipt(requested),
	});
	const row1 = buildFleetSnapshot([full]).rows[0]!;
	assert.equal(row1.modelLabel, "drv/m");
	assert.equal(row1.modelSource, "observed");
	assert.equal(row1.requestedModel, "req-m");

	const observedOnly = modelDisplayOf(makeTask({ id: "m2", observedModel: "ev/m", dispatch: makeReceipt(requested) }));
	assert.deepEqual(observedOnly, { label: "ev/m", source: "observed", requested: "req-m" });

	const reqOnly = buildFleetSnapshot([makeTask({ id: "m3", dispatch: makeReceipt(requested) })]).rows[0]!;
	assert.equal(reqOnly.modelLabel, "req-m");
	assert.equal(reqOnly.modelSource, "requested");
	assert.equal(reqOnly.requestedModel, "req-m");

	const unforwarded = buildFleetSnapshot([
		makeTask({ id: "m4", dispatch: makeReceipt({ requested: "req-m", forwarded: false, note: "refused" }) }),
	]).rows[0]!;
	assert.equal(unforwarded.modelLabel, "default");
	assert.equal(unforwarded.modelSource, "default");
	assert.equal("requestedModel" in unforwarded, false);

	const fallbackDefault = buildFleetSnapshot([makeTask({ id: "m5" })]).rows[0]!;
	assert.equal(fallbackDefault.modelLabel, "default");
	assert.equal(fallbackDefault.modelSource, "default");
});

test("fleet context precedence and formatContextLabel formatting", () => {
	const task = makeTask({
		id: "ctx",
		contextTokens: 777,
		driver: stubDriver({ contextWindow: 1_048_576, contextTokens: 50_000 }),
	});
	const row = buildFleetSnapshot([task]).rows[0]!;
	assert.equal(row.contextWindow, 1_048_576);
	assert.equal(row.contextTokens, 50_000);

	const label = formatContextLabel(row.contextTokens, row.contextWindow)!;
	assert.ok(label.includes("1.0M"));
	assert.ok(label.includes("%"));

	// Driver without contextTokens falls back to task.contextTokens; contextWindow still from driver.
	const fallback = buildFleetSnapshot([
		makeTask({ id: "ctx2", contextTokens: 777, driver: stubDriver({ contextWindow: 200_000 }) }),
	]).rows[0]!;
	assert.equal(fallback.contextTokens, 777);
	assert.equal(fallback.contextWindow, 200_000);
	assert.equal(formatContextLabel(undefined, undefined), undefined);
});

test("fleet usage totals from meter are attached and totalsFor returns deep copies", () => {
	const meter = createMeter();
	assert.equal(meter.totalsFor("missing"), undefined);

	meter.record("t1", { source: "pi", in: 10, out: 2, cached: 3, costUsd: 0.01 });
	meter.record("t1", { source: "claude", in: 5 });

	const snap = buildFleetSnapshot([makeTask({ id: "t1" }), makeTask({ id: "t2" })], meter.totalsFor);
	const rowT1 = snap.rows.find((r) => r.id === "t1")!;
	const rowT2 = snap.rows.find((r) => r.id === "t2")!;
	assert.deepEqual(rowT1.usage, {
		in: 15,
		out: 2,
		cached: 3,
		costUsd: 0.01,
		sources: ["pi", "claude"],
		samples: 2,
	});
	// No totals recorded for t2: spread of `{ usage: totalsFor(...) }` keeps key undefined, no crash.
	assert.equal(rowT2.usage, undefined);

	rowT1.usage!.sources.push("mutated");
	(rowT1.usage as { in?: number }).in = 999;
	const reread = meter.totalsFor("t1")!;
	assert.deepEqual(reread, {
		in: 15,
		out: 2,
		cached: 3,
		costUsd: 0.01,
		sources: ["pi", "claude"],
		samples: 2,
	});
	assert.equal(meter.snapshot().totals.in, 15);
});

test("fleet displayWidth, truncateDisplay, fitDisplay handle CJK and narrow widths", () => {
	assert.equal(displayWidth("你好世界"), 8);
	assert.equal(displayWidth("abcd"), 4);

	const cut = truncateDisplay("你好世界", 5);
	assert.ok(displayWidth(cut) <= 5);
	assert.ok(cut.endsWith("…"));
	assert.equal(cut, "你好…");

	const fitted = fitDisplay("ab", 6);
	assert.equal(displayWidth(fitted), 6);
	assert.equal(fitted.length, 6);
	assert.equal(fitted, "ab    ");

	const cjkFit = fitDisplay("你好世界", 5);
	assert.ok(displayWidth(cjkFit) <= 5);
	assert.ok(displayWidth(cjkFit) >= 0);
	assert.ok(displayWidth(cjkFit) <= 5);

	for (const width of [0, 1, 2, 3]) {
		const t = truncateDisplay("你好世界", width);
		const f = fitDisplay("你好世界", width);
		assert.ok(displayWidth(t) <= width);
		assert.ok(displayWidth(f) <= width);
	}
	assert.equal(truncateDisplay("你好世界", 0), "");
	assert.equal(fitDisplay("你好世界", 0), "");
	assert.equal(truncateDisplay("你好世界", 1), "…");
});

test("fleet status header, report, and footer status formatting", () => {
	const emptySnap = buildFleetSnapshot([], undefined, 1_000);
	assert.equal(formatFleetFooterStatus(emptySnap), undefined);
	assert.match(formatFleetReport(emptySnap), /No external agent tasks/);

	const tasks = [
		makeTask({ id: "row-active", state: "running", driver: stubDriver({ currentModel: "prov/active-model" }) }),
		makeTask({ id: "row-req", state: "done", sessionAlive: false, dispatch: makeReceipt({ requested: "req-only", forwarded: true, note: "" }) }),
	];
	const snap = buildFleetSnapshot(tasks, undefined, 1_000);

	const header = formatFleetStatusHeader(snap);
	const firstLine = header.split("\n")[0]!;
	assert.ok(firstLine.startsWith("Fleet: "));
	for (const token of ["dispatched", "active", "inactive (idle sessions)", "ended"]) {
		assert.ok(firstLine.includes(token), `header missing ${token}`);
	}

	const report = formatFleetReport(snap);
	assert.ok(report.includes("Meaning: active = running a turn"));
	for (const row of snap.rows) {
		assert.ok(report.includes(row.id));
		assert.ok(report.includes(row.modelLabel));
	}

	const footer = formatFleetFooterStatus(snap);
	assert.equal(typeof footer, "string");
	assert.ok(footer!.length > 0);
	assert.ok(footer!.startsWith("agents "));
});

test("formatContextCompact fits table columns and formatContextLabel keeps full detail form", async () => {
	const { formatContextCompact, formatContextLabel } = await import("../src/fleet.ts");
	assert.equal(formatContextCompact(4200, 1048576), "4.2k/1.0M");
	assert.equal(formatContextCompact(30051, 360000), "30k/360k");
	assert.equal(formatContextCompact(4200, undefined), "ctx 4.2k");
	assert.equal(formatContextLabel(4200, 1048576), "ctx 4.2k/1.0M (0%)");
});
