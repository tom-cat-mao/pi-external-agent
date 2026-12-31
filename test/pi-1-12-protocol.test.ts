/**
 * pi 1.12 protocol tests: pure `ADAPTERS.pi.parseEvent` shapes and real
 * `PiRpcDriver` behavior against a scripted mock `pi` executable on PATH.
 *
 * Run with `node --test test/pi-1-12-protocol.test.ts`.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ADAPTERS, type AgentEvent } from "../src/adapters.ts";
import { PI_EXTENSION_PROMPT_TIMEOUT_MS, PiRpcDriver } from "../src/drivers/pi-rpc.ts";
import { COMMAND_TIMEOUT_MS, type SessionStartInput, type TurnOutcome } from "../src/drivers/base.ts";

const parsePi = (obj: unknown): AgentEvent | null => ADAPTERS.pi.parseEvent(JSON.stringify(obj));

function assistantMessage(extra: Record<string, unknown>): Record<string, unknown> {
	return {
		type: "message_end",
		message: { role: "assistant", content: [{ type: "text", text: "partial answer" }], ...extra },
	};
}

// ---------------------------------------------------------------------------
// A) Pure piAdapter.parseEvent
// ---------------------------------------------------------------------------

test("pi parseEvent: stopReason error emits error event even when content has text", () => {
	const ev = parsePi(assistantMessage({ stopReason: "error", errorMessage: "provider exploded" }));
	assert.deepEqual(ev, { kind: "error", text: "provider exploded" });
});

test("pi parseEvent: stopReason error without errorMessage uses fallback detail", () => {
	const ev = parsePi(assistantMessage({ stopReason: "error", content: [{ type: "text", text: "half" }] }));
	assert.deepEqual(ev, { kind: "error", text: "assistant response stopped with error" });
});

test("pi parseEvent: stopReason aborted returns null even with partial text", () => {
	assert.equal(parsePi(assistantMessage({ stopReason: "aborted" })), null);
});

test("pi parseEvent: normal stopReason stop with text is unchanged", () => {
	assert.deepEqual(parsePi(assistantMessage({ stopReason: "stop", content: [{ type: "text", text: "final" }] })), {
		kind: "message",
		text: "final",
	});
});

test("pi parseEvent: turn_end full usage carries usage, cost, model, contextTokens and legacy text", () => {
	const ev = parsePi({
		type: "turn_end",
		message: {
			role: "assistant",
			provider: "p",
			model: "m",
			usage: { input: 100, output: 20, cacheRead: 30, cacheWrite: 5, totalTokens: 155, cost: { total: 0.0123 } },
		},
	});
	assert.deepEqual(ev, {
		kind: "usage",
		text: "in=100 out=20 cached=30 (p/m)",
		usage: { in: 100, out: 20, cached: 30 },
		costUsd: 0.0123,
		model: "p/m",
		contextTokens: 155,
	});
});

test("pi parseEvent: turn_end omits zero cost, absent cached key, and contextTokens on error/aborted/zero", () => {
	const base = { type: "turn_end" };
	const zeroCost = parsePi({
		...base,
		message: { role: "assistant", provider: "p", model: "m", usage: { input: 10, output: 2, totalTokens: 12, cost: { total: 0 } } },
	});
	assert.ok(zeroCost);
	assert.equal("costUsd" in zeroCost, false);
	assert.deepEqual(zeroCost.usage, { in: 10, out: 2 });
	assert.equal("cached" in zeroCost.usage!, false);

	const noTotal = parsePi({
		...base,
		message: { role: "assistant", usage: { input: 10, output: 5, cacheWrite: 2 } },
	});
	assert.equal(noTotal?.contextTokens, 17);
	assert.equal(noTotal?.model, undefined);

	for (const stopReason of ["error", "aborted"]) {
		const ev = parsePi({
			...base,
			message: { role: "assistant", stopReason, usage: { input: 10, output: 5, totalTokens: 15 } },
		});
		assert.ok(ev);
		assert.equal(ev.contextTokens, undefined);
	}

	const zeroTotal = parsePi({
		...base,
		message: { role: "assistant", usage: { input: 0, output: 0, cacheRead: 0, totalTokens: 0 } },
	});
	assert.ok(zeroTotal);
	assert.equal(zeroTotal.contextTokens, undefined);
});

test("pi parseEvent: compaction lifecycle maps to progress tool or warning", () => {
	assert.deepEqual(parsePi({ type: "compaction_start", reason: "overflow" }), {
		kind: "tool",
		text: "compaction started (overflow)",
	});
	assert.deepEqual(parsePi({ type: "compaction_end", reason: "overflow", aborted: false }), {
		kind: "tool",
		text: "compaction finished (overflow)",
	});
	const aborted = parsePi({ type: "compaction_end", reason: "overflow", aborted: true });
	assert.equal(aborted?.kind, "warning");
	const failed = parsePi({ type: "compaction_end", reason: "overflow", errorMessage: "context too large" });
	assert.equal(failed?.kind, "warning");
	assert.match(failed!.text, /context too large/);
});

// ---------------------------------------------------------------------------
// B) Real PiRpcDriver over a scripted mock `pi` executable
// ---------------------------------------------------------------------------

const MOCK_PI_SCRIPT = `#!/usr/bin/env node
const fs = require("node:fs");
const readline = require("node:readline");
const logFile = process.env.MOCK_LOG;
const scenario = JSON.parse(process.env.MOCK_SCENARIO || "{}");
const counts = Object.create(null);

const DEFAULT_STATE = {
  model: { provider: "mock-prov", id: "mock-model", contextWindow: 1048576 },
  isStreaming: false,
  thinkingLevel: "high",
};

function log(entry) {
  if (logFile) fs.appendFileSync(logFile, JSON.stringify(entry) + "\\n");
}
function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function runSpec(frame, spec) {
  const steps = Array.isArray(spec.steps) ? spec.steps : [];
  let replied = false;
  for (const step of steps) {
    if (step.delayMs) await sleep(step.delayMs);
    if (step.stderr) process.stderr.write(step.stderr);
    if (step.send) send(step.send);
    if (step.reply) {
      replied = true;
      send(Object.assign({ type: "response", command: frame.type, id: frame.id, success: true }, step.reply));
    }
    if (step.exit !== undefined) {
      setTimeout(() => process.exit(step.exit), 30);
      return;
    }
  }
  if (!replied && spec.respond !== false) {
    if (spec.response) {
      send(Object.assign({ type: "response", command: frame.type, id: frame.id, success: true }, spec.response));
    } else {
      const res = { type: "response", command: frame.type, id: frame.id, success: spec.success !== false };
      if (spec.error !== undefined) res.error = spec.error;
      if (spec.data !== undefined) res.data = spec.data;
      else if (frame.type === "get_state" && spec.success !== false) res.data = DEFAULT_STATE;
      send(res);
    }
  }
}

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let frame;
  try { frame = JSON.parse(line); } catch { return; }
  log(frame);
  const commands = scenario.commands || {};
  const raw = commands[frame.type];
  let spec = {};
  if (Array.isArray(raw)) {
    if (raw.length > 0) {
      const n = counts[frame.type] || 0;
      spec = raw[Math.min(n, raw.length - 1)] || {};
    }
  } else if (raw) {
    spec = raw;
  }
  counts[frame.type] = (counts[frame.type] || 0) + 1;
  void runSpec(frame, spec);
});
`;

interface MockAction {
	stderr?: string;
	send?: Record<string, unknown>;
	delayMs?: number;
	reply?: Record<string, unknown>;
	exit?: number;
}

interface MockSpec {
	steps?: MockAction[];
	respond?: boolean;
	response?: Record<string, unknown>;
	success?: boolean;
	error?: string;
	data?: unknown;
}

async function waitUntil(cond: () => boolean, timeoutMs = 4_000, intervalMs = 15): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!cond()) {
		if (Date.now() > deadline) throw new Error("timed out waiting for condition");
		await new Promise((resolve) => setTimeout(resolve, intervalMs));
	}
}

function readLog(logPath: string): Array<Record<string, any>> {
	try {
		return readFileSync(logPath, "utf8")
			.split("\n")
			.filter((line) => line.trim())
			.map((line) => JSON.parse(line) as Record<string, any>);
	} catch {
		return [];
	}
}

async function withMockPi(
	commands: Record<string, MockSpec | MockSpec[]>,
	body: (ctx: { driver: PiRpcDriver; logPath: string; events: AgentEvent[]; outcomes: TurnOutcome[] }) => Promise<void>,
): Promise<void> {
	const dir = mkdtempSync(path.join(tmpdir(), "pi-112-rpc-"));
	const bin = path.join(dir, "pi");
	const logPath = path.join(dir, "stdin.jsonl");
	writeFileSync(bin, MOCK_PI_SCRIPT);
	chmodSync(bin, 0o755);

	const savedPath = process.env.PATH;
	const savedLog = process.env.MOCK_LOG;
	const savedScenario = process.env.MOCK_SCENARIO;
	process.env.PATH = `${dir}${path.delimiter}${savedPath ?? ""}`;
	process.env.MOCK_LOG = logPath;
	process.env.MOCK_SCENARIO = JSON.stringify({ commands });

	const driver = new PiRpcDriver();
	const events: AgentEvent[] = [];
	const outcomes: TurnOutcome[] = [];
	driver.onEvent((ev) => events.push(ev));
	driver.onTurnEnd((outcome) => outcomes.push(outcome));

	try {
		await body({ driver, logPath, events, outcomes });
	} finally {
		driver.kill();
		if (savedPath === undefined) delete process.env.PATH;
		else process.env.PATH = savedPath;
		if (savedLog === undefined) delete process.env.MOCK_LOG;
		else process.env.MOCK_LOG = savedLog;
		if (savedScenario === undefined) delete process.env.MOCK_SCENARIO;
		else process.env.MOCK_SCENARIO = savedScenario;
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			/* best-effort cleanup */
		}
	}
}

const START_INPUT: SessionStartInput = {
	task: "hello child",
	cwd: tmpdir(),
	mode: "readonly",
	model: "req/model",
	effort: "high",
};

test("PiRpcDriver.buildArgv forwards readonly tools, model, and thinking", () => {
	const driver = new PiRpcDriver();
	assert.deepEqual(driver.buildArgv(START_INPUT), [
		"--mode",
		"rpc",
		"--no-session",
		"--no-extensions",
		"--tools",
		"read,grep,find,ls",
		"--model",
		"req/model",
		"--thinking",
		"high",
	]);
});

test("PiRpcDriver.start issues get_state before prompt and applies model/contextWindow before prompt resolves", async () => {
	await withMockPi(
		{ prompt: { steps: [{ delayMs: 250 }, { reply: {} }] } },
		async ({ driver, logPath }) => {
			const startPromise = driver.start(START_INPUT);
			await waitUntil(() => readLog(logPath).some((frame) => frame.type === "prompt"));
			// Prompt has arrived at the mock, whose response is still delayed.
			assert.equal(driver.currentModel, "mock-prov/mock-model");
			assert.equal(driver.contextWindow, 1048576);
			await startPromise;

			const commands = readLog(logPath).filter((frame) => typeof frame.type === "string");
			assert.deepEqual(
				commands.slice(0, 2).map((c) => [c.type, c.id]),
				[
					["get_state", "c1"],
					["prompt", "c2"],
				],
			);
			assert.equal(commands[1]!.message, "hello child");
			assert.deepEqual(driver.argv, driver.buildArgv(START_INPUT));
		},
	);
});

test("PiRpcDriver.start tolerates get_state failure and still runs prompt", async () => {
	await withMockPi(
		{ get_state: { success: false, error: "unknown command" } },
		async ({ driver, logPath }) => {
			await driver.start(START_INPUT);
			const commands = readLog(logPath).filter((frame) => typeof frame.type === "string");
			assert.deepEqual(
				commands.slice(0, 2).map((c) => c.type),
				["get_state", "prompt"],
			);
			assert.equal(driver.currentModel, undefined);
			assert.equal(driver.contextWindow, undefined);
		},
	);
});

test("PiRpcDriver full lifecycle: agent_end grace removal, compaction, usage and single settle", async () => {
	await withMockPi(
		{
			prompt: {
				steps: [
					{ reply: {} },
					{ send: { type: "agent_start" } },
					{ send: { type: "agent_end", willRetry: false } },
					{ send: { type: "tool_execution_start", toolName: "marker_after_agent_end", args: {} } },
				],
			},
			steer: [
				{ steps: [{ send: { type: "compaction_start", reason: "overflow" } }, { reply: {} }] },
				{
					steps: [
						{ send: { type: "compaction_end", reason: "overflow", aborted: false } },
						{
							send: {
								type: "turn_end",
								message: {
									role: "assistant",
									provider: "turn-prov",
									model: "turn-model",
									usage: { input: 120, output: 30, cacheRead: 10, totalTokens: 160 },
								},
							},
						},
						{ reply: {} },
					],
				},
				{
					steps: [
						{ send: { type: "agent_settled", aborted: false } },
						{ send: { type: "agent_settled", aborted: false } },
						{ reply: { data: { disposition: "queued" } } },
					],
				},
			],
		},
		async ({ driver, events, outcomes }) => {
			await driver.start(START_INPUT);
			await waitUntil(() => events.some((ev) => ev.text.startsWith("marker_after_agent_end")));

			// 1300ms > old 1s agent_end grace timer: driver must still be unsettled.
			await new Promise((resolve) => setTimeout(resolve, 1300));
			assert.deepEqual(outcomes, []);

			await driver.steer("begin compaction");
			await waitUntil(() => driver.isCompacting === true);
			assert.deepEqual(outcomes, []);

			await driver.steer("end compaction");
			await waitUntil(() => driver.contextTokens === 160);
			assert.equal(driver.isCompacting, false);
			assert.equal(driver.currentModel, "turn-prov/turn-model");
			assert.deepEqual(outcomes, []);

			await driver.steer("finish");
			await waitUntil(() => outcomes.length > 0);
			await new Promise((resolve) => setTimeout(resolve, 60));
			assert.deepEqual(outcomes, [{ status: "done" }]);
			assert.equal(driver.isCompacting, false);
		},
	);
});

test("PiRpcDriver settles cancelled on agent_settled aborted true", async () => {
	await withMockPi(
		{
			steer: { steps: [{ send: { type: "agent_settled", aborted: true } }, { reply: {} }] },
		},
		async ({ driver, outcomes }) => {
			await driver.start(START_INPUT);
			await driver.steer("trigger");
			await waitUntil(() => outcomes.length === 1);
			assert.deepEqual(outcomes, [{ status: "cancelled" }]);
		},
	);
});

test("PiRpcDriver settles failed on assistant stopReason error and emits error AgentEvent", async () => {
	await withMockPi(
		{
			steer: {
				steps: [
					{
						send: {
							type: "message_end",
							message: {
								role: "assistant",
								stopReason: "error",
								errorMessage: "provider exploded",
								usage: { totalTokens: 999 },
								content: [{ type: "text", text: "partial" }],
							},
						},
					},
					{ send: { type: "agent_settled", aborted: false } },
					{ reply: {} },
				],
			},
		},
		async ({ driver, events, outcomes }) => {
			await driver.start(START_INPUT);
			await driver.steer("trigger");
			await waitUntil(() => outcomes.length === 1);
			assert.deepEqual(outcomes, [{ status: "failed", error: "provider exploded" }]);
			assert.ok(events.some((ev) => ev.kind === "error" && ev.text === "provider exploded"));
			// Context tokens are not updated from an errored assistant message.
			assert.equal(driver.contextTokens, undefined);
		},
	);
});

test("PiRpcDriver cancel classifies pre-1.1 agent_settled without aborted field before abort reply arrives", async () => {
	await withMockPi(
		{
			abort: {
				steps: [{ send: { type: "agent_settled" } }, { delayMs: 300 }, { reply: {} }],
			},
		},
		async ({ driver, logPath, outcomes }) => {
			await driver.start(START_INPUT);
			const cancelPromise = driver.cancel();
			await waitUntil(() => outcomes.length === 1);
			assert.deepEqual(outcomes, [{ status: "cancelled" }]);
			// abort response has not arrived yet (300ms delay), proving cancelRequested drove classification.
			assert.equal(readLog(logPath).some((f) => f.type === "abort"), true);
			await cancelPromise;
			await new Promise((resolve) => setTimeout(resolve, 60));
			assert.deepEqual(outcomes, [{ status: "cancelled" }]);
		},
	);
});

test("PiRpcDriver rejects prompt and followUp handled dispositions without spurious done", async () => {
	await withMockPi(
		{ prompt: { data: { disposition: "handled" } } },
		async ({ driver, outcomes }) => {
			await assert.rejects(driver.start(START_INPUT), /handled.*without running a model turn/);
			await new Promise((resolve) => setTimeout(resolve, 40));
			assert.deepEqual(outcomes, []);
		},
	);

	await withMockPi(
		{
			prompt: [{}, { data: { disposition: "handled" } }],
		},
		async ({ driver, outcomes }) => {
			await driver.start(START_INPUT);
			await assert.rejects(driver.followUp("again"), /handled.*without running a model turn/);
			assert.deepEqual(outcomes, []);
		},
	);

	// Idle preflight failure on follow-up prompt (e.g. compaction): rejects with the
	// real error, NEVER falls back to bare follow_up (which would sit queued forever),
	// and restores driver.active to false so no turn hangs in active state.
	await withMockPi(
		{
			prompt: [
				{
					steps: [
						{ reply: { data: { disposition: "started" } } },
						{ send: { type: "agent_start" } },
						{ send: { type: "agent_settled", aborted: false } },
					],
				},
				{ success: false, error: "Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry." },
			],
		},
		async ({ driver, logPath, outcomes }) => {
			await driver.start(START_INPUT);
			await waitUntil(() => outcomes.length === 1);
			await assert.rejects(driver.followUp("during compaction"), /compaction is in progress/);
			const frames = readLog(logPath);
			assert.equal(frames.filter((f) => f.type === "follow_up").length, 0, "never sends bare follow_up");
			const prompts = frames.filter((f) => f.type === "prompt");
			assert.equal(prompts.length, 2);
			assert.equal(prompts[1]!.streamingBehavior, "followUp");
			assert.equal(outcomes.length, 1, "failed handoff does not emit a spurious turn settle");
			const steerAfter = await driver.steer("not running");
			assert.equal(steerAfter.accepted, false, "driver.active restored to idle after failed handoff");
		},
	);

	// Busy session: prompt with streamingBehavior followUp queues into live run and resolves.
	await withMockPi(
		{
			prompt: [{}, { data: { disposition: "queued" } }],
			steer: [{ data: { disposition: "queued" } }],
		},
		async ({ driver, logPath }) => {
			await driver.start(START_INPUT);
			await driver.followUp("queued via streamingBehavior");
			const frames = readLog(logPath);
			assert.equal(frames.filter((f) => f.type === "follow_up").length, 0);
			const prompts = frames.filter((f) => f.type === "prompt");
			assert.equal(prompts[1]!.streamingBehavior, "followUp");
			const steerNow = await driver.steer("still busy");
			assert.equal(steerNow.accepted, true, "queued follow-up leaves driver active");
		},
	);
});

test("PiRpcDriver steer dispositions: inactive, handled, queued", async () => {
	await withMockPi(
		{
			steer: [{ data: { disposition: "handled" } }, { data: { disposition: "queued" } }],
		},
		async ({ driver }) => {
			const inactive = await driver.steer("too early");
			assert.equal(inactive.accepted, false);

			await driver.start(START_INPUT);
			const handled = await driver.steer("consumed by input hook");
			assert.equal(handled.accepted, false);
			if (!handled.accepted) assert.match(handled.reason, /input handler/);

			const queued = await driver.steer("real steer");
			assert.equal(queued.accepted, true);
		},
	);
});

test("PiRpcDriver answers dialog extension_ui_request with cancelled response and emits no events", async () => {
	await withMockPi(
		{
			steer: {
				steps: [
					{ send: { type: "extension_ui_request", id: "u1", method: "select", options: ["a"] } },
					{ send: { type: "extension_ui_request", id: "u2", method: "editor", prefill: "x" } },
					{ send: { type: "extension_ui_request", id: "n1", method: "notify", message: "fyi" } },
					{ send: { type: "extension_ui_request", id: "n2", method: "setStatus", status: "ok" } },
					{ send: { type: "tool_execution_start", toolName: "after_ui", args: {} } },
					{ reply: {} },
				],
			},
		},
		async ({ driver, logPath, events }) => {
			await driver.start(START_INPUT);
			await driver.steer("go");
			await waitUntil(() => readLog(logPath).filter((f) => f.type === "extension_ui_response").length === 2);

			const responses = readLog(logPath).filter((f) => f.type === "extension_ui_response");
			assert.deepEqual(responses, [
				{ type: "extension_ui_response", id: "u1", cancelled: true },
				{ type: "extension_ui_response", id: "u2", cancelled: true },
			]);
			assert.deepEqual(events, [{ kind: "tool", text: 'after_ui {}' }]);
		},
	);
});

test("PiRpcDriver process exit mid-turn settles failed once, never done", async () => {
	await withMockPi(
		{
			steer: {
				respond: false,
				steps: [{ send: { type: "agent_start" } }, { delayMs: 30 }, { exit: 1 }],
			},
		},
		async ({ driver, outcomes }) => {
			await driver.start(START_INPUT);
			await driver.steer("trigger exit");
			await waitUntil(() => outcomes.length === 1);
			await new Promise((resolve) => setTimeout(resolve, 100));
			assert.equal(outcomes.length, 1);
			assert.equal(outcomes[0]!.status, "failed");
			assert.ok(outcomes[0]!.error);
		},
	);
});

test("PiRpcDriver preserves a concurrent cancel() issued during prompt preflight (0.85-style agent_settled)", async () => {
	await withMockPi(
		{
			prompt: [
				{
					steps: [
						{ delayMs: 250 },
						{ reply: { data: { disposition: "started" } } },
						{ send: { type: "agent_start" } },
						{ send: { type: "turn_start" } },
						{ send: { type: "agent_settled" } },
					],
				},
			],
			abort: [{ data: { ok: true } }],
		},
		async ({ driver, logPath, outcomes }) => {
			const startPromise = driver.start(START_INPUT);
			await waitUntil(() => readLog(logPath).some((f) => f.type === "prompt"));
			// cancel() runs while prompt preflight response is still 200ms away:
			// its abort command replies before the prompt response arrives.
			await driver.cancel();
			await startPromise;
			await waitUntil(() => outcomes.length === 1);
			assert.equal(outcomes[0]!.status, "cancelled", "cancelRequested must not be cleared after await prompt");
		},
	);
});

test("PiRpcDriver followUp rejection preserves concurrent cancel flag when run did not start", async () => {
	await withMockPi(
		{
			prompt: [{}, { success: false, error: "preflight rejected" }],
		},
		async ({ driver, logPath, outcomes }) => {
			await driver.start(START_INPUT);
			// Simulate first run already settled locally (idle session) before follow-up.
			driver["active"] = false;
			const framesBefore = readLog(logPath).length;
			await assert.rejects(driver.followUp("will fail"), /preflight rejected/);
			// An idle session that also got cancel() during handoff stays inactive and steer-refusing.
			const steerRes = await driver.steer("no");
			assert.equal(steerRes.accepted, false);
			const frames = readLog(logPath).slice(framesBefore);
			assert.ok(frames.some((f) => f.type === "prompt" && f.streamingBehavior === "followUp"));
			assert.equal(frames.filter((f) => f.type === "follow_up").length, 0);
			assert.equal(outcomes.length, 0);
		},
	);
});

test("PiRpcDriver rejects start promptly when child exits cleanly before answering get_state (no 5s/20s timer hang)", async () => {
	await withMockPi({ get_state: { steps: [{ exit: 0 }] } }, async ({ driver, outcomes }) => {
		const t0 = Date.now();
		await assert.rejects(driver.start(START_INPUT), /exited|closed|rejected|not running/i);
		const elapsed = Date.now() - t0;
		assert.ok(elapsed < 2_000, `start rejection took too long after clean child exit: ${elapsed}ms`);
		assert.equal(outcomes.length, 0);
	});
});

test("PiRpcDriver start failure before prompt surfaces child stderr reason and keeps spawn argv", async () => {
	await withMockPi(
		{
			get_state: {
				steps: [
					{ stderr: 'Error: Failed to load extension "/tmp/missing.ts": Extension path does not exist: /tmp/missing.ts\n' },
					{ exit: 1 },
				],
			},
		},
		async ({ driver }) => {
			await assert.rejects(driver.start(START_INPUT), /Failed to load extension.*missing\.ts/);
			assert.match(driver.stderr, /Extension path does not exist/);
			assert.ok(driver.argv.includes("--mode"));
		},
	);
});

test("PiRpcDriver exit after prompt started settles failed with stderr reason once", async () => {
	await withMockPi(
		{
			prompt: {
				steps: [
					{ send: { type: "agent_start" } },
					{ stderr: "Error: Extension tool-name conflict: web_search already registered\n" },
					{ exit: 1 },
				],
			},
		},
		async ({ driver, outcomes }) => {
			await assert.rejects(driver.start(START_INPUT), /Extension tool-name conflict/);
			await waitUntil(() => outcomes.length === 1);
			assert.equal(outcomes.length, 1);
			assert.equal(outcomes[0]?.status, "failed");
			assert.match(outcomes[0]?.error ?? "", /Extension tool-name conflict/);
		},
	);
});

test("PiRpcDriver maps extension_error frames to non-fatal warning events", async () => {
	await withMockPi(
		{
			prompt: {
				steps: [
					{ send: { type: "extension_error", extensionPath: "/tmp/hook.ts", event: "tool_call", error: "hook exploded" } },
					{ send: { type: "extension_error", extensionPath: "builtin:mcp", event: "session_start", error: { detail: 1 } } },
					{ reply: {} },
				],
			},
		},
		async ({ driver, events, outcomes }) => {
			await driver.start(START_INPUT);
			await waitUntil(() => events.filter((e) => e.kind === "warning").length >= 2);
			const warns = events.filter((e) => e.kind === "warning");
			assert.equal(warns.length, 2, JSON.stringify(events));
			assert.match(warns[0]!.text, /hook\.ts/);
			assert.match(warns[0]!.text, /tool_call/);
			assert.match(warns[0]!.text, /hook exploded/);
			assert.match(warns[1]!.text, /builtin:mcp/);
			assert.equal(events.filter((e) => e.kind === "error").length, 0);
			assert.equal(outcomes.length, 0, "extension_error alone must not settle a live turn as failed");
		},
	);
});

test("PiRpcDriver prompt RPC error wins over preceding stderr warnings", async () => {
	await withMockPi(
		{
			prompt: {
				success: false,
				error: "No API key configured",
				steps: [{ stderr: "Warning: benign install fallback warning\n" }],
			},
		},
		async ({ driver }) => {
			await assert.rejects(driver.start(START_INPUT), (err: unknown) => {
				assert.ok(err instanceof Error);
				assert.match(err.message, /No API key configured/);
				assert.ok(!err.message.includes("Warning:"));
				return true;
			});
			await waitUntil(() => driver.stderr.includes("Warning: benign install fallback warning"));
		},
	);
});

test("PiRpcDriver prompt command timeout widens only when extensions are enabled", async () => {
	assert.equal(PI_EXTENSION_PROMPT_TIMEOUT_MS, 120_000);
	const cases: Array<{ extra: Partial<SessionStartInput>; expectedMs: number }> = [
		{ extra: {}, expectedMs: COMMAND_TIMEOUT_MS },
		{ extra: { noExtensions: false }, expectedMs: PI_EXTENSION_PROMPT_TIMEOUT_MS },
		{ extra: { extensions: ["/tmp/x.ts"] }, expectedMs: PI_EXTENSION_PROMPT_TIMEOUT_MS },
	];

	for (const { extra, expectedMs } of cases) {
		const driver = new PiRpcDriver();
		const calls: Array<[string, number | undefined]> = [];
		Object.defineProperty(driver, "alive", { get: () => true, configurable: true });
		(driver as any).spawnProcess = () => {};
		(driver as any).kill = () => {};
		(driver as any).command = async (cmd: Record<string, any>, timeoutMs?: number) => {
			calls.push([String(cmd.type), timeoutMs]);
			if (cmd.type === "get_state") {
				return { success: true, data: { model: { provider: "p", id: "m" }, thinkingLevel: "off" } };
			}
			return { success: true, data: {} };
		};

		await driver.start({ ...START_INPUT, ...extra });
		const promptCalls = calls.filter(([type]) => type === "prompt");
		assert.equal(promptCalls.length, 1);
		assert.equal(promptCalls[0]![1], expectedMs);
	}
});
