import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { SESSION_DRIVERS } from "../src/drivers/index.ts";
import type { Task } from "../src/hub/shared.ts";

const STUBS: Record<string, string> = {
	"@earendil-works/pi-coding-agent": `export function keyHint(key, description) { return key + " " + description; }`,
	"@earendil-works/pi-ai": `export function StringEnum(values, options) { return Object.assign({ type: "string", enum: Array.from(values) }, options || {}); }`,
	"@earendil-works/pi-tui": `export class Text { constructor(text, x, y) { this.text = text; this.x = x; this.y = y; } }`,
	typebox: `export const Type = {
		Object(properties, options) { return Object.assign({ type: "object", properties }, options || {}); },
		Optional(schema) { return schema; },
		String(options) { return Object.assign({ type: "string" }, options || {}); },
		Number(options) { return Object.assign({ type: "number" }, options || {}); },
		Boolean(options) { return Object.assign({ type: "boolean" }, options || {}); },
		Array(items, options) { return Object.assign({ type: "array", items }, options || {}); },
	};`,
};

const moduleHooks = registerHooks({
	resolve(specifier, context, nextResolve) {
		if (Object.prototype.hasOwnProperty.call(STUBS, specifier)) return { url: `stub:${specifier}`, shortCircuit: true };
		return nextResolve(specifier, context);
	},
	load(url, context, nextLoad) {
		if (url.startsWith("stub:")) return { format: "module", source: STUBS[url.slice(5)], shortCircuit: true };
		return nextLoad(url, context);
	},
});

const hub = (await import("../src/index.ts")) as { default: (pi: unknown) => void };
const reg = await import("../src/hub/registry.ts");
const { buildFleetSnapshot, sessionBucketOf } = await import("../src/fleet.ts");
moduleHooks.deregister();

const tmpRoot = mkdtempSync(path.join(tmpdir(), "fleet-int-"));
const sessionDir = path.join(tmpRoot, "session");
mkdirSync(sessionDir, { recursive: true });

const tools = new Map<string, any>();
const lifecycle = new Map<string, (...args: any[]) => any>();
const allToolNames = [
	"external_agent_start",
	"external_agent_status",
	"external_agent_stop",
	"external_agent_wait",
	"external_agent_compare",
	"external_agent_steer",
	"external_agent_follow_up",
];
let activeTools = [...allToolNames];

const mockCtx = {
	cwd: tmpRoot,
	sessionManager: { getSessionDir: () => sessionDir },
	ui: { notify() {} },
	mode: "print",
	hasUI: false,
};

const piHost = {
	registerTool: (tool: any) => tools.set(tool.name, tool),
	registerMessageRenderer: () => {},
	registerCommand: () => {},
	on: (event: string, handler: (...args: any[]) => any) => lifecycle.set(event, handler),
	sendMessage: () => {},
	exec: async () => ({ stdout: "", stderr: "", code: 0 }),
	getActiveTools: () => [...activeTools],
	setActiveTools: (names: string[]) => {
		activeTools = [...names];
	},
};

hub.default(piHost);

const savedPiDriver = SESSION_DRIVERS.pi;
const savedKimiDriver = SESSION_DRIVERS.kimi;

type TurnOutcomeLike = { status: "done" | "failed" | "cancelled"; error?: string };

interface MockSessionHandle {
	driver: any;
	killCalls: number;
	contextTokensValue?: number;
	contextWindowValue?: number;
	isCompactingValue?: boolean;
	aliveState: boolean;
	emitTurnEnd(outcome: TurnOutcomeLike): void;
	emitEvent(event: Record<string, unknown>): void;
	emitExit(code: number | null): void;
}

function createMockSessionHandle(): MockSessionHandle {
	let onEvent: ((event: any) => void) | undefined;
	let onTurnEnd: ((outcome: TurnOutcomeLike) => void) | undefined;
	let onExit: ((code: number | null) => void) | undefined;
	const handle: MockSessionHandle = {
		killCalls: 0,
		aliveState: true,
		driver: undefined,
		emitTurnEnd: (outcome) => onTurnEnd?.(outcome),
		emitEvent: (event) => onEvent?.(event),
		emitExit: (code) => {
			handle.aliveState = false;
			onExit?.(code);
		},
		driver: {
			argv: [],
			cwdForwardedToCli: true,
			stdinFormat: "jsonrpc",
			stderr: "",
			get alive() {
				return handle.aliveState;
			},
			currentModel: undefined,
			get contextTokens() {
				return handle.contextTokensValue;
			},
			get contextWindow() {
				return handle.contextWindowValue;
			},
			get isCompacting() {
				return handle.isCompactingValue;
			},
			buildArgv: () => [],
			start: async () => {},
			steer: async () => ({ accepted: true }),
			followUp: async () => {},
			cancel: async () => {},
			kill: () => {
				handle.killCalls += 1;
				handle.aliveState = false;
			},
			onEvent: (cb: (event: any) => void) => {
				onEvent = cb;
			},
			onTurnEnd: (cb: (outcome: TurnOutcomeLike) => void) => {
				onTurnEnd = cb;
			},
			onExit: (cb: (code: number | null) => void) => {
				onExit = cb;
			},
		},
	};
	return handle;
}

let mockSessions: MockSessionHandle[] = [];

function installPiMockDriver(): MockSessionHandle[] {
	mockSessions = [];
	SESSION_DRIVERS.pi = (() => {
		const handle = createMockSessionHandle();
		mockSessions.push(handle);
		return handle.driver;
	}) as typeof SESSION_DRIVERS.pi;
	return mockSessions;
}

async function call(name: string, params: Record<string, unknown>, cwd = tmpRoot): Promise<any> {
	const tool = tools.get(name);
	assert.ok(tool, `missing tool ${name}`);
	return await tool.execute("call-id", params, undefined, undefined, { ...mockCtx, cwd });
}

function resultText(result: any): string {
	return result.content.map((block: { text: string }) => block.text).join("\n");
}

async function flushMicrotasks(): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
	activeTools = [...allToolNames];
	reg.sessionShutdown({ reason: "quit" } as any);
	lifecycle.get("session_start")!({ reason: "startup" }, mockCtx);
});

afterEach(async () => {
	SESSION_DRIVERS.pi = savedPiDriver;
	SESSION_DRIVERS.kimi = savedKimiDriver;
	lifecycle.get("session_shutdown")!({ reason: "quit" });
	await flushMicrotasks();
});

test("fleet: empty status stays exact; list header, counts, brief and model labels reflect fleet buckets", async () => {
	const empty = await call("external_agent_status", {});
	assert.equal(resultText(empty), "No external agent tasks in this session.");
	assert.deepEqual(empty.details, {});

	const handles = installPiMockDriver();
	const projectTemplates = path.join(tmpRoot, ".pi", "external-agent", "templates");
	mkdirSync(projectTemplates, { recursive: true });
	writeFileSync(path.join(projectTemplates, "brief-test.md"), "---\nversion: 3\n---\nTEMPLATE_HEADER {{TASK}} TEMPLATE_FOOTER\n");

	const rawPrompt = "RAW_BRIEF_PROMPT keep this line";
	const started = await call("external_agent_start", {
		agent: "pi",
		task: rawPrompt,
		template: "brief-test",
		model: "prov/req-model",
		mode: "readonly",
		cwd: tmpRoot,
		notify: "off",
	});
	const taskA = reg.tasks.get(started.details.task.taskId)!;
	assert.equal(taskA.brief, rawPrompt);
	assert.match(taskA.task, /TEMPLATE_HEADER/);
	assert.equal(taskA.dispatched, true);

	const taskB = reg.startTask("pi", "second task brief", tmpRoot, "readonly", "off", 0, undefined, undefined, {
		brief: "second clean brief",
	});
	handles[1].emitTurnEnd({ status: "done" });
	assert.equal(taskB.state, "done");

	const taskC = reg.startTask("pi", "third task", tmpRoot, "readonly", "off", 0);
	handles[2].emitTurnEnd({ status: "done" });
	assert.equal(reg.closeIdleSession(taskC), true);

	reg.pushEvent(taskB, {
		kind: "usage",
		text: "usage",
		usage: { in: 12, out: 3 },
		costUsd: 0.25,
		model: "prov/obs-model",
		contextTokens: 500,
	});
	assert.deepEqual(reg.meter.totalsFor(taskB.id), { in: 12, out: 3, costUsd: 0.25, sources: ["pi"], samples: 1 });

	const listed = await call("external_agent_status", {});
	const text = resultText(listed);
	const lines = text.split("\n");
	assert.equal(lines[0], "Fleet: 3 dispatched · 1 active · 1 inactive (idle sessions) · 1 ended");
	assert.equal(lines[1], "Turn outcomes so far: 2 done · 0 failed · 0 stopped (inactive sessions can still follow up)");
	const lineA = lines.find((line) => line.includes(`[${taskA.id}]`))!;
	assert.ok(lineA.includes(" — pi [active · model prov/req-model (requested)]: "), lineA);
	assert.ok(lineA.includes(rawPrompt), lineA);
	assert.ok(!lineA.includes("TEMPLATE_HEADER"), lineA);
	const lineB = lines.find((line) => line.includes(`[${taskB.id}]`))!;
	assert.ok(lineB.includes(" — pi [inactive · model prov/obs-model]: second clean brief"), lineB);
	const lineC = lines.find((line) => line.includes(`[${taskC.id}]`))!;
	assert.ok(lineC.includes("[ended ·"), lineC);
});

test("fleet: adapter-refusal rows have dispatched=false, stay out of dispatchTotal and never feed usage", async () => {
	installPiMockDriver();
	delete SESSION_DRIVERS.kimi;
	const refusedResult = await call("external_agent_start", {
		agent: "kimi",
		task: "refused raw prompt",
		mode: "readonly",
		cwd: tmpRoot,
		notify: "off",
	});
	const id = refusedResult.details.task.taskId;
	const row = reg.tasks.get(id)!;
	assert.equal(row.state, "failed");
	assert.equal(row.dispatched, false);
	assert.equal(reg.meter.snapshot().dispatchTotal, 0);
	assert.deepEqual(reg.meter.snapshot().refusedTotal, { "adapter refusal": 1 });

	reg.pushEvent(row, { kind: "usage", text: "late", usage: { in: 99 }, costUsd: 5 });
	assert.equal(reg.meter.totalsFor(id), undefined);
	assert.equal(reg.meter.snapshot().totals.in, undefined);

	const listed = resultText(await call("external_agent_status", {}));
	assert.equal(listed.split("\n")[0], "Fleet: 0 dispatched · 0 active · 0 inactive (idle sessions) · 0 ended · 1 refused");
	assert.ok(!listed.includes("Turn outcomes so far:"), listed);
});

test("fleet: meter and fleetWidgetMode survive reload, reset on /new, and detached late events cannot write", async () => {
	installPiMockDriver();
	let firstNotifications = 0;
	reg.taskRegistry.fleetWidgetMode = "always";
	reg.taskRegistry.notifyFleet = () => {
		firstNotifications += 1;
	};

	const oldTask = reg.startTask("pi", "metered turn", tmpRoot, "readonly", "off", 0);
	const oldId = oldTask.id;
	reg.pushEvent(oldTask, { kind: "usage", text: "u", usage: { in: 7, out: 2 }, model: "prov/m1" });
	assert.equal(reg.meter.totalsFor(oldId)!.in, 7);
	await flushMicrotasks();
	const callsBeforeReload = firstNotifications;
	assert.ok(callsBeforeReload > 0, "notifyFleet fires after state changes");

	lifecycle.get("session_shutdown")!({ reason: "reload" });
	assert.equal(reg.taskRegistry.notifyFleet, undefined);
	assert.equal(reg.taskRegistry.fleetWidgetMode, "always");
	assert.equal(reg.meter.snapshot().dispatchTotal, 1);
	assert.equal(reg.meter.totalsFor(oldId)!.in, 7);
	assert.equal(reg.tasks.get(oldId), oldTask);

	reg.notifyFleetChanged();
	await flushMicrotasks();
	assert.equal(firstNotifications, callsBeforeReload, "old session callback dropped on reload shutdown");

	lifecycle.get("session_start")!({ reason: "reload" }, mockCtx);
	assert.equal(reg.meter.snapshot().dispatchTotal, 1);
	let reboundNotifications = 0;
	reg.taskRegistry.notifyFleet = () => {
		reboundNotifications += 1;
	};
	reg.pushEvent(oldTask, { kind: "message", text: "more", model: "prov/m2" });
	await flushMicrotasks();
	assert.ok(reboundNotifications > 0, "rebound callback receives later transitions");
	assert.equal(oldTask.observedModel, "prov/m2");

	lifecycle.get("session_shutdown")!({ reason: "new" });
	assert.equal(reg.meter.snapshot().dispatchTotal, 0);
	assert.equal(reg.meter.totalsFor(oldId), undefined);
	assert.equal(reg.tasks.size, 0);
	assert.equal(reg.taskRegistry.sequence, 0);
	assert.equal(reg.taskRegistry.fleetWidgetMode, undefined);
	assert.equal(reg.taskRegistry.notifyFleet, undefined);

	lifecycle.get("session_start")!({ reason: "new" }, mockCtx);
	const freshTask = reg.startTask("pi", "fresh turn reusing id", tmpRoot, "readonly", "off", 0);
	assert.equal(freshTask.id, oldId, "sequence reset reuses the taskId");
	assert.notEqual(freshTask, oldTask);
	assert.equal(freshTask.dispatched, true);
	assert.equal(reg.meter.snapshot().dispatchTotal, 1);

	reg.pushEvent(oldTask, { kind: "usage", text: "stale", usage: { in: 999 }, costUsd: 42 });
	assert.equal(reg.meter.totalsFor(freshTask.id), undefined);
	assert.equal(reg.meter.snapshot().totals.in, undefined);
	assert.equal(reg.meter.snapshot().totals.costUsd, undefined);
});

test("fleet: detailReport keeps session: lines and adds session state, model provenance and context lines", async () => {
	const handles = installPiMockDriver();
	const task = reg.startTask("pi", "inspect me", tmpRoot, "readonly", "off", 0, "prov/want", undefined, {
		brief: "inspect me",
	});
	const handle = handles[0];
	handle.contextWindowValue = 20_000;
	reg.pushEvent(task, {
		kind: "usage",
		text: "u",
		model: "prov/live",
		contextTokens: 2_000,
		usage: { in: 4 },
	});

	let single = resultText(await call("external_agent_status", { taskId: task.id }));
	assert.match(single, /session: alive \(external_agent_follow_up once settled/);
	assert.match(single, /session state: active — running a turn/);
	assert.match(single, /model: prov\/live \(reported by CLI\) · requested: prov\/want/);
	assert.match(single, /context: ctx 2\.0k\/20k \(10%\)/);

	handle.contextTokensValue = 5_000;
	handle.isCompactingValue = true;
	single = resultText(await call("external_agent_status", { taskId: task.id }));
	assert.match(single, /session state: active — running a turn \(compacting\)/);
	assert.match(single, /context: ctx 5\.0k\/20k \(25%\)/);

	handle.isCompactingValue = false;
	handle.contextTokensValue = undefined;
	handle.emitTurnEnd({ status: "done" });
	await task.finalizePromise;
	single = resultText(await call("external_agent_status", { taskId: task.id }));
	assert.match(single, /session state: inactive — alive idle session, follow-up ready, reclaims in /);

	assert.equal(reg.closeIdleSession(task), true);
	single = resultText(await call("external_agent_status", { taskId: task.id }));
	assert.match(single, /session: reclaimed — follow-ups are refused, dispatch a new task/);
	assert.match(single, /session state: ended — session\/process closed/);

	const defaultModelTask = reg.startTask("pi", "default model task", tmpRoot, "readonly", "off", 0);
	const defaultStatus = resultText(await call("external_agent_status", { taskId: defaultModelTask.id }));
	assert.match(defaultStatus, /model: default \(CLI default not yet reported\)/);
});

test("fleet: closeIdleSession refuses running tasks and closes only idle live sessions once", async () => {
	const handles = installPiMockDriver();
	const task = reg.startTask("pi", "close idle me", tmpRoot, "readonly", "off", 0);
	const handle = handles[0];

	assert.equal(reg.closeIdleSession(task), false);
	assert.equal(handle.killCalls, 0);
	assert.equal(sessionBucketOf(task), "active");

	handle.emitTurnEnd({ status: "done" });
	assert.equal(sessionBucketOf(task), "inactive");
	assert.equal(reg.closeIdleSession(task), true);
	assert.equal(handle.killCalls, 1);
	assert.equal(task.sessionAlive, false);
	assert.equal(reg.tasks.get(task.id), task);
	const row = buildFleetSnapshot(reg.tasks.values()).rows.find((r) => r.id === task.id)!;
	assert.equal(row.bucket, "ended");
	assert.equal(row.sessionAlive, false);
	assert.equal(reg.closeIdleSession(task), false);
	assert.equal(handle.killCalls, 1);

	const detached = { ...task, id: task.id } as Task;
	assert.equal(reg.closeIdleSession(detached), false);

	const runningToStop = reg.startTask("pi", "stop me", tmpRoot, "readonly", "off", 0);
	assert.equal(reg.stopTask(runningToStop), true);
	assert.equal(sessionBucketOf(runningToStop), "ended");
});

test("fleet: notifyFleetChanged coalesces bursts and swallows UI callback errors", async () => {
	let calls = 0;
	reg.taskRegistry.notifyFleet = () => {
		calls += 1;
		throw new Error("ui boom");
	};
	reg.notifyFleetChanged();
	reg.notifyFleetChanged();
	reg.notifyFleetChanged();
	assert.equal(calls, 0, "deferred to a microtask");
	await flushMicrotasks();
	assert.equal(calls, 1, "burst coalesced and exception swallowed");
});

test("follow-up race: turn that settles synchronously during followUp is not dropped", async () => {
	const handles = installPiMockDriver();
	const task = reg.startTask("pi", "initial", tmpRoot, "readonly", "off", 0);
	const handle = handles[0];
	handle.emitTurnEnd({ status: "done" });
	await task.finalizePromise;

	handle.driver.followUp = async (_message: string) => {
		handle.emitTurnEnd({ status: "done" });
	};
	await reg.runFollowUpTurn(task, "second turn");
	assert.equal(task.state, "done");
	assert.equal(typeof task.endedAt, "number");
	await task.finalizePromise;
});

test("follow-up race: concurrent failed settle survives followUp rejection (no blind rollback)", async () => {
	const handles = installPiMockDriver();
	const task = reg.startTask("pi", "initial", tmpRoot, "readonly", "off", 0);
	const handle = handles[0];
	handle.emitTurnEnd({ status: "done" });
	await task.finalizePromise;

	handle.driver.followUp = async () => {
		handle.emitTurnEnd({ status: "failed", error: "boom" });
		throw new Error("rejected");
	};
	await assert.rejects(reg.runFollowUpTurn(task, "second turn"), /rejected/);
	assert.equal(task.state, "failed");
	assert.match(task.spawnError ?? "", /boom/);
	assert.equal(typeof task.endedAt, "number");
	await task.finalizePromise;
});

test("follow-up race: plain rejection with no events restores prior settled state and idle timer", async () => {
	const handles = installPiMockDriver();
	const task = reg.startTask("pi", "initial", tmpRoot, "readonly", "off", 0);
	const handle = handles[0];
	handle.emitTurnEnd({ status: "done" });
	await task.finalizePromise;
	task.notified = true;
	task.exitCode = 0;
	task.watchdogNotices = 2;
	const prior = {
		state: task.state,
		endedAt: task.endedAt,
		notified: task.notified,
		exitCode: task.exitCode,
		answerStartIndex: task.answerStartIndex,
		lastEventAt: task.lastEventAt,
		lastMeaningfulEventAt: task.lastMeaningfulEventAt,
		watchdogNotices: task.watchdogNotices,
	};

	handle.driver.followUp = async () => {
		throw new Error("plain rejection");
	};
	await assert.rejects(reg.runFollowUpTurn(task, "retry me"), /plain rejection/);
	assert.equal(task.state, prior.state);
	assert.equal(task.endedAt, prior.endedAt);
	assert.equal(task.notified, prior.notified);
	assert.equal(task.exitCode, prior.exitCode);
	assert.equal(task.answerStartIndex, prior.answerStartIndex);
	assert.equal(task.lastEventAt, prior.lastEventAt);
	assert.equal(task.lastMeaningfulEventAt, prior.lastMeaningfulEventAt);
	assert.equal(task.watchdogNotices, prior.watchdogNotices);
	assert.ok(task.idleReapTimer, "idle reap timer re-armed after rollback");
	assert.equal(reg.closeIdleSession(task), true);
	assert.equal(task.idleReapTimer, undefined);

	const bare = { ...task, driver: undefined } as Task;
	await assert.rejects(reg.runFollowUpTurn(bare, "x"), /no session driver/);
});

test("follow-up tool and relay paths use runFollowUpTurn and report already-settled turns truthfully", async () => {
	const handles = installPiMockDriver();
	const started = await call("external_agent_start", {
		agent: "pi",
		task: "follow up via tool",
		mode: "readonly",
		cwd: tmpRoot,
		notify: "off",
	});
	const id = started.details.task.taskId;
	const task = reg.tasks.get(id)!;
	const handle = handles[0];
	handle.emitTurnEnd({ status: "done" });
	await task.finalizePromise;

	handle.driver.followUp = async () => {};
	const continued = await call("external_agent_follow_up", { taskId: id, message: "keep going" });
	assert.match(resultText(continued), new RegExp(`Continued ${id} \\(pi\\) in the same session; it is running again\\.`));
	assert.equal(task.state, "running");
	handle.emitTurnEnd({ status: "done" });
	await task.finalizePromise;

	handle.driver.followUp = async () => {
		handle.emitTurnEnd({ status: "done" });
	};
	const settledEarly = await call("external_agent_follow_up", { taskId: id, message: "instant turn" });
	assert.equal(resultText(settledEarly), `${id} (pi) follow-up turn already settled (done) in the same session.`);
	assert.deepEqual(settledEarly.details, { continued: true, taskId: id, state: "done" });

	handle.driver.followUp = async () => {
		throw new Error("nope");
	};
	const rejected = await call("external_agent_follow_up", { taskId: id, message: "again" });
	assert.match(resultText(rejected), new RegExp(`Follow-up rejected for ${id}: nope`));
	assert.equal(task.state, "done");

	const source = reg.startTask("pi", "source task", tmpRoot, "readonly", "off", 0);
	reg.pushEvent(source, { kind: "message", text: "SOURCE_ANSWER with enough text to relay." });
	handles[1].emitTurnEnd({ status: "done" });
	await source.finalizePromise;

	const relayRejected = await call("external_agent_follow_up", {
		taskId: id,
		fromTaskId: source.id,
		purpose: "combine",
	});
	assert.equal(relayRejected.details.relayed, false);
	assert.match(resultText(relayRejected), new RegExp(`${id} did not take the relay as a follow-up: nope`));
	assert.equal(task.state, "done");
});

test("fleet: start rejection after onExit does not overwrite spawnError or run finalize twice", async () => {
	const handle = createMockSessionHandle();
	let task!: import("../src/hub/shared.ts").Task;
	let capturedFinalize: Promise<void> | undefined;
	handle.driver.start = async () => {
		await Promise.resolve();
		task.stderr = "child stderr root cause";
		handle.emitExit(1);
		capturedFinalize = task.finalizePromise;
		throw new Error("late start rejection");
	};
	SESSION_DRIVERS.pi = (() => handle.driver) as typeof SESSION_DRIVERS.pi;
	task = reg.startTask("pi", "fails at start", tmpRoot, "readonly", "off", 0);
	await task.finalizePromise;
	await flushMicrotasks();
	assert.equal(task.state, "failed");
	assert.equal(task.spawnError, "child stderr root cause");
	assert.equal(task.finalizePromise, capturedFinalize, "startFinalize must not run twice");
	assert.equal(task.sessionAlive, false);
});
