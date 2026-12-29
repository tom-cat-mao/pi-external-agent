import { test } from "node:test";
import assert from "node:assert/strict";
import { ADAPTERS } from "../src/adapters.ts";
import { createMeter } from "../src/meter.ts";
import { ClaudeStreamJsonDriver } from "../src/drivers/stream-json.ts";
import { HANDSHAKE_TIMEOUT_MS } from "../src/drivers/base.ts";

function makeHarness() {
	const driver = new ClaudeStreamJsonDriver() as any;
	const written: any[] = [];
	const events: any[] = [];
	const turns: any[] = [];
	driver.writeLine = (obj: unknown) => {
		written.push(obj);
	};
	driver.onEvent((event: unknown) => {
		events.push(event);
	});
	driver.onTurnEnd((turn: unknown) => {
		turns.push(turn);
	});
	return { driver, written, events, turns };
}

function activate(driver: any): void {
	driver.proc = { stdin: {} };
	driver.mode = "write";
	driver.turnStarted = true;
	driver.active = true;
}

function sendControlResult(driver: any, requestId: string, response: Record<string, unknown>): void {
	driver.handleLine(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: requestId, response } }));
}

test("claude buildArgv: --verbose, --permission-prompts host, mode mapping, model/effort", () => {
	const { driver } = makeHarness();
	const modes = [
		["readonly", "dontAsk"],
		["write", "acceptEdits"],
		["yolo", "bypassPermissions"],
	] as const;
	for (const [mode, permissionMode] of modes) {
		const argv = driver.buildArgv({ task: "ignored", cwd: "/tmp", mode });
		assert.deepEqual(argv, [
			"-p",
			"--output-format",
			"stream-json",
			"--verbose",
			"--input-format",
			"stream-json",
			"--permission-mode",
			permissionMode,
			"--permission-prompts",
			"host",
		]);
		assert.equal(argv.includes("--no-session-persistence"), false);
		assert.equal(argv.includes("none"), false);

		const withModel = driver.buildArgv({ task: "t", cwd: "/tmp", mode, model: "claude-sonnet-5-5", effort: "xhigh" });
		assert.equal(withModel[withModel.indexOf("--model") + 1], "claude-sonnet-5-5");
		assert.equal(withModel[withModel.indexOf("--effort") + 1], "xhigh");
	}
});

test("claude buildArgv and start fail closed on unsupported effort or invalid mode before spawn", async () => {
	const { driver } = makeHarness();
	const spawned: unknown[] = [];
	driver.spawnProcess = (...args: unknown[]) => {
		spawned.push(args);
	};
	for (const effort of ["off", "minimal", "ultracode"]) {
		assert.throws(() => driver.buildArgv({ task: "t", cwd: "/tmp", mode: "write", effort }), /unsupported effort/);
		await assert.rejects(
			driver.start({ task: "t", cwd: "/tmp", mode: "write", effort }),
			/unsupported effort/,
		);
	}
	for (const mode of ["plan", "bogus", "__proto__"]) {
		assert.throws(() => driver.buildArgv({ task: "t", cwd: "/tmp", mode }), /unsupported permission mode/);
		await assert.rejects(driver.start({ task: "t", cwd: "/tmp", mode }), /unsupported permission mode/);
	}
	assert.equal(spawned.length, 0, "never spawns on invalid argv");
});

test("claude adapter argv/sessionPolicy/degraded alignment and codebuddy isolation", () => {
	const claudeDispatch = ADAPTERS.claude.buildDispatch({ task: "x", cwd: "/tmp", mode: "readonly" });
	assert.equal(claudeDispatch.argv.includes("--verbose"), true);
	assert.equal(claudeDispatch.promptArgIndex, 1);

	for (const mode of ["readonly", "write", "yolo"] as const) {
		const cb = ADAPTERS.codebuddy.buildDispatch({ task: "x", cwd: "/tmp", mode });
		assert.equal(cb.argv.includes("--verbose"), false, `codebuddy ${mode} has no --verbose`);
	}
	assert.ok(ADAPTERS.codebuddy.sessionPolicy);
	assert.notEqual(ADAPTERS.codebuddy.sessionPolicy, ADAPTERS.claude.sessionPolicy);
	assert.match(ADAPTERS.codebuddy.sessionPolicy!("readonly"), /Bash hook/);
	const policy = ADAPTERS.claude.sessionPolicy;
	assert.ok(policy);
	assert.match(policy("readonly"), /dontAsk/);
	assert.match(policy("readonly"), /read-only Bash/);
	assert.match(policy("readonly"), /skips can_use_tool/);
	assert.match(policy("write"), /acceptEdits/);
	assert.match(policy("write"), /broader than acceptEdits alone/);
	assert.match(policy("yolo"), /bypassPermissions/);
	assert.match(policy("yolo"), /auto-allowed/);
	assert.match(ADAPTERS.claude.degraded ?? "", /fixture-tested only/);
	assert.match(ADAPTERS.claude.degraded ?? "", /not live-tested/);
});

test("claude handshake: inner request shape, system/init does not resolve, success control_response does", async () => {
	const { driver, written, turns } = makeHarness();
	const spawned: Array<{ bin: string; argv: string[] }> = [];
	driver.spawnProcess = (bin: string, argv: string[]) => {
		spawned.push({ bin, argv });
		driver.proc = { stdin: {} };
	};

	let settled = false;
	const startPromise = driver.start({ task: "first task", cwd: "/tmp", mode: "readonly" });
	void startPromise.then(
		() => {
			settled = true;
		},
		() => {
			settled = true;
		},
	);

	assert.equal(spawned.length, 1);
	assert.equal(spawned[0].bin, "claude");
	assert.equal(written.length, 1);
	const initFrame = written[0];
	assert.equal(initFrame.type, "control_request");
	assert.equal(typeof initFrame.request_id, "string");
	assert.deepEqual(initFrame.request, { subtype: "initialize" });
	assert.equal("type" in initFrame.request, false);

	driver.handleLine(JSON.stringify({
		type: "system",
		subtype: "init",
		model: "claude-sonnet-5-5",
		claude_code_version: "2.1.358",
		capabilities: ["interrupt_cancel_queued", 42, "command_lifecycle"],
	}));
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(settled, false, "system/init must not resolve the handshake");
	assert.equal(written.length, 1, "task not sent before initialize ack");
	assert.equal(driver.currentModel, "claude-sonnet-5-5");

	driver.handleLine(JSON.stringify({
		type: "control_response",
		response: {
			subtype: "success",
			request_id: initFrame.request_id,
			response: { claude_code_version: "2.1.358", protocolVersion: 1 },
		},
	}));
	await startPromise;
	assert.equal(settled, true);
	assert.equal(driver.initVersion, "2.1.358");
	assert.equal(driver.cliCapabilities.has("interrupt_cancel_queued"), true);
	assert.equal(driver.cliCapabilities.has("command_lifecycle"), true);
	assert.equal(driver.cliCapabilities.size, 2);
	assert.equal(written.length, 2);
	assert.equal(written[1].type, "user");
	assert.equal(written[1].message.content[0].text, "first task");
	assert.deepEqual(turns, []);
});

test("claude handshake: initialize error envelope rejects and late success ack cannot resolve", async () => {
	const { driver, written } = makeHarness();
	driver.spawnProcess = () => {
		driver.proc = { stdin: {} };
	};
	const startPromise = driver.start({ task: "t", cwd: "/tmp", mode: "write" });
	const outcome = startPromise.then(
		() => "resolved",
		(err: Error) => err.message,
	);
	const initId = written[0].request_id;
	driver.handleLine(JSON.stringify({
		type: "control_response",
		response: { subtype: "error", request_id: initId, error: "unsupported subtype" },
	}));
	assert.match(await outcome, /claude rejected the initialize request: unsupported subtype/);
	assert.equal(driver.initResolve, undefined);

	// Late acks after failure must be ignored.
	sendControlResult(driver, initId, { claude_code_version: "2.1.358" });
	driver.handleLine(JSON.stringify({ type: "system", subtype: "init" }));
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(written.length, 1, "no task message sent after failed boot");
});

test("claude handshake: timeout uses initialize timeout text and ignores late ack", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	try {
		const { driver, written } = makeHarness();
		driver.spawnProcess = () => {
			driver.proc = { stdin: {} };
		};
		const startPromise = driver.start({ task: "t", cwd: "/tmp", mode: "write" });
		const assertion = assert.rejects(startPromise, /claude: initialize handshake timed out after \d+ms/);
		t.mock.timers.tick(HANDSHAKE_TIMEOUT_MS + 1);
		await assertion;
		assert.equal(driver.initResolve, undefined);
		sendControlResult(driver, written[0].request_id, {});
		assert.equal(written.length, 1);
	} finally {
		t.mock.timers.reset();
	}
});

test("claude steer: priority next/shouldQuery false and command_lifecycle uuid tracking", async () => {
	const { driver, written, events, turns } = makeHarness();
	activate(driver);
	driver.markActive();

	const first = await driver.steer("one");
	assert.equal(first.accepted, true);
	assert.match(first.note ?? "", /not confirmed applied/);
	assert.match(first.note ?? "", /never starts a turn/);
	assert.equal(driver.steerUnavailableReason, undefined);
	const uuid1 = written[0].uuid;
	assert.equal(written[0].priority, "next");
	assert.equal(written[0].shouldQuery, false);

	// completed removes silently; later lifecycle frames for it are ignored.
	driver.handleLine(JSON.stringify({ type: "command_lifecycle", command_uuid: uuid1, state: "completed" }));
	driver.handleLine(JSON.stringify({ type: "command_lifecycle", command_uuid: uuid1, state: "cancelled" }));
	assert.deepEqual(events, []);

	// cancelled emits exactly one warning, even if the frame repeats.
	await driver.steer("two");
	const uuid2 = written[1].uuid;
	driver.handleLine(JSON.stringify({ type: "command_lifecycle", command_uuid: uuid2, state: "cancelled" }));
	driver.handleLine(JSON.stringify({ type: "command_lifecycle", command_uuid: uuid2, state: "cancelled" }));
	assert.equal(events.length, 1);
	assert.equal(events[0].kind, "warning");
	assert.match(events[0].text, /cancelled/);
	assert.match(events[0].text, new RegExp(uuid2));

	// discarded emits one warning; unrelated uuids are ignored.
	await driver.steer("three");
	const uuid3 = written[2].uuid;
	driver.handleLine(JSON.stringify({ type: "command_lifecycle", command_uuid: "someone-else", state: "cancelled" }));
	driver.handleLine(JSON.stringify({ type: "command_lifecycle", command_uuid: uuid3, state: "discarded" }));
	assert.equal(events.length, 2);
	assert.match(events[1].text, /discarded/);

	// Lifecycle frames never settle a turn.
	assert.deepEqual(turns, []);
});

test("claude result confirms user_message_uuids and user_message_uuid before late lifecycle frames", async () => {
	const { driver, written, events, turns } = makeHarness();
	activate(driver);
	driver.markActive();

	await driver.steer("steer a");
	const uuidA = written[0].uuid;
	driver.handleLine(JSON.stringify({
		type: "result",
		subtype: "success",
		is_error: false,
		result: "ok",
		user_message_uuids: [uuidA],
	}));
	assert.deepEqual(turns, [{ status: "done" }]);
	driver.handleLine(JSON.stringify({ type: "command_lifecycle", command_uuid: uuidA, state: "cancelled" }));
	assert.deepEqual(events.filter((e) => e.kind === "warning"), []);

	// Singular fallback field.
	driver.markActive();
	await driver.steer("steer b");
	const uuidB = written[1].uuid;
	driver.handleLine(JSON.stringify({
		type: "result",
		subtype: "success",
		is_error: false,
		result: "ok2",
		user_message_uuid: uuidB,
	}));
	driver.handleLine(JSON.stringify({ type: "command_lifecycle", command_uuid: uuidB, state: "discarded" }));
	assert.deepEqual(events.filter((e) => e.kind === "warning"), []);
});

test("claude cancel: cancel_queued true, still_queued warning, cancelled uuids removed, empty/error/timeout safe", async (t) => {
	// Live wire round-trip for success payload with cancelled + still_queued.
	{
		const { driver, written, events } = makeHarness();
		activate(driver);
		await driver.steer("cancel me");
		const steeredUuid = written[0].uuid;
		const cancelPromise = driver.cancel();
		const interruptFrame = written[1];
		assert.equal(interruptFrame.type, "control_request");
		assert.deepEqual(interruptFrame.request, { subtype: "interrupt", cancel_queued: true });
		sendControlResult(driver, interruptFrame.request_id, {
			cancelled: [steeredUuid],
			still_queued: ["queued-other"],
		});
		await cancelPromise;
		assert.equal(driver.steers.has(steeredUuid), false);
		assert.equal(events.length, 1);
		assert.equal(events[0].kind, "warning");
		assert.match(events[0].text, /still-queued/);
		assert.match(events[0].text, /1/);
	}

	// Empty {} payload: no warnings, resolves.
	{
		const { driver, written, events } = makeHarness();
		activate(driver);
		const cancelPromise = driver.cancel();
		sendControlResult(driver, written[0].request_id, {});
		await cancelPromise;
		assert.deepEqual(events, []);
	}

	// Error envelope: warning, never throws.
	{
		const { driver, written, events } = makeHarness();
		activate(driver);
		const cancelPromise = driver.cancel();
		driver.handleLine(JSON.stringify({
			type: "control_response",
			response: { subtype: "error", request_id: written[0].request_id, error: "not supported" },
		}));
		await cancelPromise;
		assert.equal(events.length, 1);
		assert.match(events[0].text, /claude interrupt request failed: not supported/);
	}

	// Timeout: resolves with a warning and never throws.
	{
		t.mock.timers.enable({ apis: ["setTimeout"] });
		try {
			const { driver, events } = makeHarness();
			activate(driver);
			const cancelPromise = driver.cancel();
			t.mock.timers.tick(5_001);
			await cancelPromise;
			assert.equal(events.length, 1);
			assert.match(events[0].text, /interrupt/);
			assert.match(events[0].text, /timed out/);
		} finally {
			t.mock.timers.reset();
		}
	}
});

test("claude control frames: can_use_tool gating, elicitation decline, request_user_dialog silence, control_cancel_request", () => {
	// Unknown modes fail closed on can_use_tool.
	for (const mode of ["readonly", "bogus", "__proto__"]) {
		const { driver, written } = makeHarness();
		driver.mode = mode;
		driver.handleLine(JSON.stringify({
			type: "control_request",
			request_id: "perm-1",
			request: { subtype: "can_use_tool", tool_name: "Bash", tool_use_id: "toolu_1", input: { command: "ls" } },
		}));
		assert.equal(written.length, 1);
		assert.equal(written[0].response.response.behavior, "deny");
		assert.equal(written[0].response.response.toolUseID, "toolu_1");
	}

	// elicitation declines with a success control_response.
	{
		const { driver, written } = makeHarness();
		driver.handleLine(JSON.stringify({
			type: "control_request",
			request_id: "el-1",
			request: { subtype: "elicitation", mcp_server_name: "srv", message: "hi" },
		}));
		assert.deepEqual(written, [{
			type: "control_response",
			response: { subtype: "success", request_id: "el-1", response: { action: "decline" } },
		}]);
	}

	// request_user_dialog warns and writes NO control_response.
	{
		const { driver, written, events } = makeHarness();
		driver.handleLine(JSON.stringify({
			type: "control_request",
			request_id: "dlg-1",
			request: { subtype: "request_user_dialog", dialog_kind: "permission_prompt" },
		}));
		assert.equal(written.length, 0);
		assert.equal(events.length, 1);
		assert.equal(events[0].kind, "warning");
		assert.match(events[0].text, /request_user_dialog/);
	}

	// control_cancel_request is ignored with no reply.
	{
		const { driver, written, events, turns } = makeHarness();
		activate(driver);
		driver.handleLine(JSON.stringify({ type: "control_cancel_request", request_id: "dlg-1" }));
		assert.equal(written.length, 0);
		assert.deepEqual(events, []);
		assert.deepEqual(turns, []);
	}

	// Unhandled subtypes keep the error fallback.
	{
		const { driver, written } = makeHarness();
		driver.handleLine(JSON.stringify({
			type: "control_request",
			request_id: "hook-1",
			request: { subtype: "hook_callback" },
		}));
		assert.equal(written.length, 1);
		assert.equal(written[0].response.subtype, "error");
		assert.equal(written[0].response.request_id, "hook-1");
	}
});

test("claude terminal results: error_max_structured_output_retries and malformed success settle failed", () => {
	{
		const { driver, events, turns } = makeHarness();
		activate(driver);
		driver.handleLine(JSON.stringify({
			type: "result",
			subtype: "error_max_structured_output_retries",
			is_error: true,
			errors: ["structured output retries exhausted"],
			total_cost_usd: 0.02,
		}));
		assert.equal(turns.length, 1);
		assert.equal(turns[0].status, "failed");
		assert.match(turns[0].error, /structured output retries exhausted/);
		assert.ok(events.some((e) => e.kind === "error"));
	}
	for (const badResult of [{}, { result: 123 }, { result: null }]) {
		const { driver, events, turns } = makeHarness();
		activate(driver);
		driver.handleLine(JSON.stringify({ type: "result", subtype: "success", is_error: false, ...badResult }));
		assert.deepEqual(turns, [{ status: "failed", error: "claude reported a success result without string result text" }]);
		assert.equal(events.some((e) => e.kind === "message"), false, "malformed success emits no message event");
	}
});

test("claude persistent cost deltas avoid cumulative double-counting in createMeter", () => {
	const { driver } = makeHarness();
	activate(driver);
	const meter = createMeter();
	driver.onEvent((event: any) => {
		if (typeof event.costUsd === "number") meter.record("task-1", { source: "claude", costUsd: event.costUsd });
	});

	driver.handleLine(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "t1", total_cost_usd: 0.05 }));
	driver.markActive();
	driver.handleLine(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "t2", total_cost_usd: 0.08 }));

	const totals = meter.totalsFor("task-1");
	assert.ok(totals);
	assert.ok(Math.abs((totals.costUsd ?? 0) - 0.08) < 1e-9, `expected ~0.08 cumulative cost, got ${totals.costUsd}`);

	// A zeroed crash frame must not emit cost or reset the baseline.
	driver.markActive();
	driver.handleLine(JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["crash"], total_cost_usd: 0 }));
	driver.markActive();
	driver.handleLine(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "t3", total_cost_usd: 0.1 }));
	const after = meter.totalsFor("task-1");
	assert.ok(Math.abs((after?.costUsd ?? 0) - 0.1) < 1e-9, `expected ~0.10 after zeroed frame, got ${after?.costUsd}`);
});

test("claude contextTokens: main-thread usage sum, message.id dedup, child excluded, never on AgentEvent", () => {
	const { driver, events } = makeHarness();
	activate(driver);

	driver.handleLine(JSON.stringify({
		type: "assistant",
		parent_tool_use_id: "child-tool",
		message: { id: "child-1", content: [], usage: { input_tokens: 99999, cache_read_input_tokens: 99999 } },
	}));
	assert.equal(driver.contextTokens, undefined);

	driver.handleLine(JSON.stringify({
		type: "assistant",
		parent_tool_use_id: null,
		message: {
			id: "msg-1",
			model: "claude-sonnet-5-5",
			content: [{ type: "text", text: "part" }],
			usage: { input_tokens: 100, cache_read_input_tokens: 50, cache_creation_input_tokens: 25, output_tokens: 10 },
		},
	}));
	assert.equal(driver.contextTokens, 175);

	// Same message.id streamed again with updated usage is not double-counted.
	driver.handleLine(JSON.stringify({
		type: "assistant",
		parent_tool_use_id: null,
		message: {
			id: "msg-1",
			content: [{ type: "text", text: "part2" }],
			usage: { input_tokens: 100, cache_read_input_tokens: 50, cache_creation_input_tokens: 25, output_tokens: 20 },
		},
	}));
	assert.equal(driver.contextTokens, 175);

	driver.handleLine(JSON.stringify({
		type: "assistant",
		parent_tool_use_id: null,
		message: {
			id: "msg-2",
			content: [],
			usage: { input_tokens: 200, cache_read_input_tokens: 100 },
		},
	}));
	assert.equal(driver.contextTokens, 300);
	for (const event of events) assert.equal("contextTokens" in event, false);
});
