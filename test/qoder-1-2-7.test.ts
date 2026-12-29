import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ADAPTERS, qoderEffortArg, type AgentEvent, type Effort, type Mode } from "../src/adapters.ts";
import { QoderStreamJsonDriver } from "../src/drivers/stream-json.ts";
import { effortSessionNote } from "../src/hub/registry.ts";
import type { TurnOutcome } from "../src/drivers/index.ts";

const MOCK_127 = `#!/usr/bin/env node
const fs = require("node:fs");
const scenario = process.env.Q127_SCENARIO ? JSON.parse(process.env.Q127_SCENARIO) : {};
const logFile = process.env.Q127_LOG;
const argvFile = process.env.Q127_ARGV;
function record(entry) { if (logFile) fs.appendFileSync(logFile, JSON.stringify(entry) + "\\n"); }
if (argvFile) fs.appendFileSync(argvFile, JSON.stringify(process.argv.slice(2)) + "\\n");
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }
const pmIdx = process.argv.indexOf("--permission-mode");
const pmArg = pmIdx >= 0 ? process.argv[pmIdx + 1] : "default";
const wirePerm = pmArg === "dont_ask" ? "dontAsk" : pmArg === "accept_edits" ? "acceptEdits"
               : pmArg === "bypass_permissions" ? "bypassPermissions" : "default";
function makeInit(pm) {
  return { type: "system", subtype: "init", protocol_version: "1.4.0", capabilities: [],
    commands: [], tools: ["Read", "Grep"], session_id: "sess-127", model: "qwen3-max",
    permissionMode: pm === undefined ? (scenario.permissionMode !== undefined ? scenario.permissionMode : wirePerm) : pm,
    qodercli_version: scenario.initVersion === undefined ? "1.2.7" : scenario.initVersion };
}
let buffer = "";
let initSent = false;
let turnIndex = 0;
let firstSteerMarked = false;
let activeTurnTimer = null;
const heldTurns = new Map();

function finish(index, answer, extra) {
  const base = { type: "result", subtype: "success", is_error: false, result: answer,
    duration_ms: 1, duration_api_ms: 1, num_turns: 1, stop_reason: "end_turn",
    total_cost_usd: 0, usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0 },
    modelUsage: { "qwen3-max": { contextWindow: 0, inputTokens: 0 } },
    permission_denials: [], uuid: "r-" + index, session_id: "sess-127" };
  send(Object.assign(base, extra || {}));
  record({ kind: "result-sent", index: index });
}

function runTurn() {
  const index = turnIndex++;
  const plan = (scenario.turns || [])[index] || { answer: "OK-" + index };
  record({ kind: "turn-started", index: index });
  if (plan.frames) {
    for (const frame of plan.frames) send(JSON.parse(JSON.stringify(frame)));
    return;
  }
  if (plan.hold) { heldTurns.set(index, plan); return; }
  const delay = plan.resultAfterMs || 0;
  if (delay > 0) {
    activeTurnTimer = setTimeout(function () {
      activeTurnTimer = null;
      finish(index, plan.answer || "TURN-" + index);
    }, delay);
    return;
  }
  finish(index, plan.answer || "OK-" + index);
}

process.stdin.setEncoding("utf8");
process.stdin.on("data", function (chunk) {
  buffer += chunk;
  const lines = buffer.split("\\n");
  buffer = lines.pop();
  for (const line of lines) {
    if (!line.trim()) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.type === "user") {
      const parts = msg.message && Array.isArray(msg.message.content) ? msg.message.content : [];
      const text = parts.map(function (b) { return b.text || ""; }).join("");
      const isSteer = msg.shouldQuery === false;
      record({ kind: isSteer ? "steer" : "turn-input", text: text, uuid: msg.uuid,
        priority: msg.priority, shouldQuery: msg.shouldQuery });
      if (isSteer) {
        if (scenario.markFirstSteerStarted && !firstSteerMarked) {
          firstSteerMarked = true;
          send({ type: "command_lifecycle", command_uuid: msg.uuid, state: "started",
            uuid: "cl-" + msg.uuid, session_id: "sess-127" });
        }
        continue;
      }
      if (!initSent) {
        initSent = true;
        if (scenario.preInitBurst) {
          const payload = scenario.preInitBurst.map(function (f) { return JSON.stringify(f); }).join("\\n") + "\\n";
          record({ kind: "burst-sent" });
          process.stdout.write(payload);
          if (scenario.exitAfterBurstMs) setTimeout(function () { process.exit(1); }, scenario.exitAfterBurstMs);
          return;
        }
        send(makeInit());
        record({ kind: "init-sent" });
        setTimeout(runTurn, 15);
      } else {
        runTurn();
      }
      continue;
    }
    if (msg.type === "control_request") {
      const subtype = msg.request && (msg.request.subtype || msg.request.type);
      record({ kind: "control-request", subtype: subtype, requestId: msg.request_id, request: msg.request });
      if (subtype === "initialize") {
        send({ type: "control_response", response: { subtype: "error", request_id: msg.request_id,
          error: "Unsupported control request: initialize", error_code: "unsupported_request" } });
      } else if (subtype === "cancel_async_message") {
        record({ kind: "cancel-async", messageUuid: msg.request.message_uuid });
        send({ type: "control_response", response: { subtype: "success", request_id: msg.request_id,
          response: { cancelled: true } } });
      } else if (subtype === "interrupt") {
        record({ kind: "interrupt-request", cancelQueued: msg.request.cancel_queued });
        send({ type: "control_response", response: { subtype: "success", request_id: msg.request_id,
          response: { still_queued: scenario.stillQueued || [], cancelled: scenario.cancelled || [] } } });
        const held = Array.from(heldTurns.entries());
        heldTurns.clear();
        for (const entry of held) {
          const idx = entry[0], plan = entry[1];
          if (activeTurnTimer) { clearTimeout(activeTurnTimer); activeTurnTimer = null; }
          finish(idx, plan.answer || "interrupted");
        }
      }
      continue;
    }
    if (msg.type === "control_response") {
      record({ kind: "driver-control-response", response: msg.response });
    }
  }
});
`;

function readJsonl(file: string): any[] {
	if (!existsSync(file)) return [];
	const text = readFileSync(file, "utf8").trim();
	return text ? text.split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 8_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	throw new Error(`timed out waiting for ${label}`);
}

interface Running127 {
	driver: QoderStreamJsonDriver;
	events: AgentEvent[];
	turns: TurnOutcome[];
	dir: string;
	logs: () => any[];
	argv: () => string[][];
	kill: () => void;
}

async function startMock127(input: {
	mode: Mode;
	effort?: Effort;
	scenario?: Record<string, unknown>;
}): Promise<Running127> {
	const dir = mkdtempSync(path.join(tmpdir(), "q127-mock-"));
	const executable = path.join(dir, "qodercli");
	writeFileSync(executable, MOCK_127);
	chmodSync(executable, 0o755);
	const argvFile = path.join(dir, "argv.jsonl");
	const logFile = path.join(dir, "log.jsonl");
	const prevPath = process.env.PATH;
	const prevScenario = process.env.Q127_SCENARIO;
	const prevLog = process.env.Q127_LOG;
	const prevArgv = process.env.Q127_ARGV;
	process.env.PATH = `${dir}${path.delimiter}${prevPath ?? ""}`;
	process.env.Q127_SCENARIO = JSON.stringify(input.scenario ?? {});
	process.env.Q127_LOG = logFile;
	process.env.Q127_ARGV = argvFile;
	const driver = new QoderStreamJsonDriver();
	const events: AgentEvent[] = [];
	const turns: TurnOutcome[] = [];
	driver.onEvent((event) => events.push(event));
	driver.onTurnEnd((turn) => turns.push(turn));
	try {
		await driver.start({ task: "first user task", cwd: dir, mode: input.mode, effort: input.effort });
	} finally {
		if (prevPath === undefined) delete process.env.PATH;
		else process.env.PATH = prevPath;
		if (prevScenario === undefined) delete process.env.Q127_SCENARIO;
		else process.env.Q127_SCENARIO = prevScenario;
		if (prevLog === undefined) delete process.env.Q127_LOG;
		else process.env.Q127_LOG = prevLog;
		if (prevArgv === undefined) delete process.env.Q127_ARGV;
		else process.env.Q127_ARGV = prevArgv;
	}
	return {
		driver,
		events,
		turns,
		dir,
		logs: () => readJsonl(logFile),
		argv: () => readJsonl(argvFile),
		kill: () => driver.kill(),
	};
}

// ---------------------------------------------------------------------------
// Effort token normalization and adapter parsing (no subprocess)
// ---------------------------------------------------------------------------

test("qoder 1.2.7 effort: off normalizes to none on argv and receipt, minimal refused before spawn", async () => {
	assert.equal(qoderEffortArg("off"), "none");
	assert.equal(qoderEffortArg("high"), "high");
	const dispatch = ADAPTERS.qoder.buildDispatch({ task: "t", cwd: "/tmp", mode: "write", effort: "off" });
	assert.equal(dispatch.argv[dispatch.argv.indexOf("--reasoning-effort") + 1], "none");
	assert.match(dispatch.effort.note, /"off" is normalized to Qoder's canonical token "none"/);
	assert.match(effortSessionNote("qoder", "off"), /--reasoning-effort none/);
	assert.match(effortSessionNote("qoder", "off"), /minimal is refused/);

	const driver = new QoderStreamJsonDriver();
	assert.throws(
		() => driver.buildArgv({ task: "t", cwd: "/tmp", mode: "yolo", effort: "minimal" }),
		/qoder does not support reasoning effort "minimal"/,
	);

	const dir = mkdtempSync(path.join(tmpdir(), "q127-no-spawn-"));
	const argvFile = path.join(dir, "argv.jsonl");
	const prevPath = process.env.PATH;
	const prevArgv = process.env.Q127_ARGV;
	process.env.PATH = `${dir}${path.delimiter}${prevPath ?? ""}`;
	process.env.Q127_ARGV = argvFile;
	try {
		await assert.rejects(
			driver.start({ task: "t", cwd: dir, mode: "yolo", effort: "minimal" }),
			/qoder does not support reasoning effort "minimal"/,
		);
	} finally {
		if (prevPath === undefined) delete process.env.PATH;
		else process.env.PATH = prevPath;
		if (prevArgv === undefined) delete process.env.Q127_ARGV;
		else process.env.Q127_ARGV = prevArgv;
	}
	assert.equal(driver.alive, false, "no child process spawned for unsupported effort");
	assert.equal(existsSync(argvFile), false, "mock binary never executed");

	const offRun = await startMock127({ mode: "yolo", effort: "off", scenario: { turns: [{ answer: "ok" }] } });
	try {
		assert.equal(offRun.argv()[0][offRun.argv()[0].indexOf("--reasoning-effort") + 1], "none");
	} finally {
		offRun.kill();
	}
});

test("qoder 1.2.7 policy strings and steerNote describe verified wire behavior", () => {
	const ro = ADAPTERS.qoder.sessionPolicy!("readonly");
	const wr = ADAPTERS.qoder.sessionPolicy!("write");
	assert.match(ro, /asks are denied, never auto-approved/);
	assert.match(wr, /auto-trusted/);
	assert.match(wr, /permissionMode is verified/);
	assert.doesNotMatch(wr, /require a trusted startup directory/);
	assert.match(ADAPTERS.qoder.session?.steerNote ?? "", /1\.2\.6/);
	assert.match(ADAPTERS.qoder.session?.steerNote ?? "", /cancel_async_message/);
});

test("qoder 1.2.7 parseQoderStreamLine handles error subtypes, missing result, zero usage and leaves Claude untouched", () => {
	const parse = ADAPTERS.qoder.parseEvent;
	assert.deepEqual(parse('{"type":"result","subtype":"success","is_error":false,"result":"PONG","total_cost_usd":0,"usage":{"input_tokens":0,"output_tokens":0,"cache_read_input_tokens":0}}'), {
		kind: "message",
		text: "PONG",
	});
	const structured = parse('{"type":"result","subtype":"error_max_structured_output_retries","errors":["schema mismatch"],"usage":{"input_tokens":12,"output_tokens":4}}');
	assert.equal(structured?.kind, "error");
	assert.equal(structured?.text, "schema mismatch");
	assert.deepEqual(structured?.usage, { in: 12, out: 4 });

	const ltt = parse('{"type":"result","subtype":"success","is_error":true,"result":"Authentication failed for account"}');
	assert.equal(ltt?.kind, "error");
	assert.match(ltt?.text ?? "", /Authentication failed/);

	const noResult = parse('{"type":"result","subtype":"error_during_execution","error_message":"socket closed","terminal_reason":"error"}');
	assert.equal(noResult?.kind, "error");
	assert.equal(noResult?.text, "socket closed");

	const subtypeOnly = parse('{"type":"result","subtype":"error_max_budget_usd"}');
	assert.equal(subtypeOnly?.kind, "error");
	assert.equal(subtypeOnly?.text, "error_max_budget_usd");

	assert.equal(parse('{"type":"result"}'), null);

	// Claude's shared parser and semantics are untouched (claudeResultEvent keys off is_error / errors / API Error).
	const claude = ADAPTERS.claude.parseEvent('{"type":"result","subtype":"success","is_error":true,"result":"boom"}');
	assert.deepEqual(claude, { kind: "error", text: "boom" });
});

test("qoder 1.2.7 isTerminalResult recognizes all four error subtypes and emits one error per result", () => {
	const driver = new QoderStreamJsonDriver() as any;
	const events: AgentEvent[] = [];
	const turns: TurnOutcome[] = [];
	driver.onEvent((event: AgentEvent) => events.push(event));
	driver.onTurnEnd((turn: TurnOutcome) => turns.push(turn));

	for (const subtype of [
		"error_during_execution",
		"error_max_turns",
		"error_max_budget_usd",
		"error_max_structured_output_retries",
	]) {
		events.length = 0;
		turns.length = 0;
		driver.active = true;
		driver.turnStarted = true;
		assert.equal(driver.isTerminalResult({ type: "result", subtype, errors: ["bad"] }), true, subtype);
		driver.handleLine(JSON.stringify({ type: "result", subtype, errors: ["bad"] }));
		assert.deepEqual(turns, [{ status: "failed", error: "bad" }], subtype);
		assert.deepEqual(events, [{ kind: "error", text: "bad" }], `${subtype} emits exactly one error event`);
	}
	assert.equal(driver.isTerminalResult({ type: "result" }), false);
	assert.equal(driver.isTerminalResult({ type: "result", subtype: "success" }), false);
	assert.equal(driver.isTerminalResult({ type: "result", subtype: "success", result: "ok" }), true);
});

// ---------------------------------------------------------------------------
// Lazy-init, permissionMode verification and pre-init auth failure on real stdio
// ---------------------------------------------------------------------------

test("qoder 1.2.7 session init permissionMode mismatch during boot rejects start() and kills child before model turn", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "q127-pm-boot-"));
	const executable = path.join(dir, "qodercli");
	writeFileSync(executable, MOCK_127);
	chmodSync(executable, 0o755);
	const logFile = path.join(dir, "log.jsonl");
	const prevPath = process.env.PATH;
	const prevScenario = process.env.Q127_SCENARIO;
	const prevLog = process.env.Q127_LOG;
	process.env.PATH = `${dir}${path.delimiter}${prevPath ?? ""}`;
	process.env.Q127_SCENARIO = JSON.stringify({ permissionMode: "default", turns: [{ answer: "MUST-NOT-RUN" }] });
	process.env.Q127_LOG = logFile;
	const driver = new QoderStreamJsonDriver();
	const turns: TurnOutcome[] = [];
	driver.onTurnEnd((turn) => turns.push(turn));
	const exited = new Promise<void>((resolve) => driver.onExit(() => resolve()));
	try {
		await assert.rejects(
			driver.start({ task: "hello", cwd: dir, mode: "readonly" }),
			/permissionMode.*"default"|fallback permission mode/,
		);
		await exited;
		assert.equal(driver.alive, false);
		await waitFor(() => readJsonl(logFile).length > 0, "mock log flush");
		const logs = readJsonl(logFile);
		assert.equal(logs.filter((entry) => entry.kind === "turn-started").length, 0, "model turn never started under mismatched mode");
		assert.deepEqual(turns, [], "no synthetic failed turn outcome from startup refusal");
	} finally {
		driver.kill();
		if (prevPath === undefined) delete process.env.PATH;
		else process.env.PATH = prevPath;
		if (prevScenario === undefined) delete process.env.Q127_SCENARIO;
		else process.env.Q127_SCENARIO = prevScenario;
		if (prevLog === undefined) delete process.env.Q127_LOG;
		else process.env.Q127_LOG = prevLog;
	}
});

test("qoder 1.2.7 permissionMode mismatch after boot fails active turn, emits one error and kills session without allowing tools", () => {
	const driver = new QoderStreamJsonDriver() as any;
	const events: AgentEvent[] = [];
	const turns: TurnOutcome[] = [];
	const written: any[] = [];
	let killed = 0;
	driver.writeLine = (frame: unknown) => written.push(frame);
	driver.kill = () => {
		killed += 1;
	};
	driver.onEvent((event: AgentEvent) => events.push(event));
	driver.onTurnEnd((turn: TurnOutcome) => turns.push(turn));
	driver.mode = "readonly";
	driver.expectedPermissionMode = "dontAsk";
	driver.booting = false;
	driver.turnStarted = true;
	driver.active = true;
	driver.initVersion = "1.2.7";

	driver.handleLine(JSON.stringify({ type: "system", subtype: "init", permissionMode: "bypassPermissions", qodercli_version: "1.2.7" }));
	driver.handleLine(JSON.stringify({ type: "control_request", request_id: "t1", request: { subtype: "can_use_tool", tool_name: "Bash", input: {} } }));

	assert.equal(turns.length, 1);
	assert.equal(turns[0].status, "failed");
	assert.match(turns[0].error ?? "", /permissionMode/);
	assert.equal(events.filter((event) => event.kind === "error").length, 1);
	assert.equal(killed, 1, "session process killed on post-boot permissionMode mismatch");
	assert.equal(written.some((frame) => frame.type === "control_response" && frame.response?.response?.behavior === "allow"), false);
});

test("qoder 1.2.7 pre-init auth failure burst (lTt is_error result + synthetic assistant) rejects start() with no fake message or done", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "q127-auth-"));
	const executable = path.join(dir, "qodercli");
	writeFileSync(executable, MOCK_127);
	chmodSync(executable, 0o755);
	const prevPath = process.env.PATH;
	const prevScenario = process.env.Q127_SCENARIO;
	process.env.PATH = `${dir}${path.delimiter}${prevPath ?? ""}`;
	process.env.Q127_SCENARIO = JSON.stringify({
		preInitBurst: [
			{ type: "system", subtype: "init", session_id: "sess-127", model: "<synthetic>", permissionMode: "bypassPermissions", qodercli_version: "1.2.7" },
			{ type: "assistant", isApiErrorMessage: true, parent_tool_use_id: null,
				message: { model: "<synthetic>", content: [{ type: "text", text: "[API Error: Authentication failed: FORBIDDEN]" }] } },
			{ type: "result", subtype: "success", is_error: true, result: "Authentication failed: FORBIDDEN",
				duration_ms: 1, duration_api_ms: 1, num_turns: 1, total_cost_usd: 0, usage: {}, modelUsage: {} },
		],
		exitAfterBurstMs: 30,
	});
	const driver = new QoderStreamJsonDriver();
	const events: AgentEvent[] = [];
	const turns: TurnOutcome[] = [];
	driver.onEvent((event) => events.push(event));
	driver.onTurnEnd((turn) => turns.push(turn));
	const exited = new Promise<void>((resolve) => driver.onExit(() => resolve()));
	try {
		await assert.rejects(
			driver.start({ task: "trigger pre-init auth", cwd: dir, mode: "yolo" }),
			/Authentication failed|FORBIDDEN/,
		);
		await exited;
		assert.equal(events.filter((event) => event.kind === "message").length, 0, "no synthetic error text leaks as a normal answer");
		assert.deepEqual(turns, [], "no done or duplicate turn outcome emitted");
		assert.equal(driver.alive, false);
	} finally {
		driver.kill();
		if (prevPath === undefined) delete process.env.PATH;
		else process.env.PATH = prevPath;
		if (prevScenario === undefined) delete process.env.Q127_SCENARIO;
		else process.env.Q127_SCENARIO = prevScenario;
	}
});

test("qoder 1.2.7 Eii synthetic assistant error without isApiErrorMessage flag during boot also rejects start()", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "q127-eii-"));
	const executable = path.join(dir, "qodercli");
	writeFileSync(executable, MOCK_127);
	chmodSync(executable, 0o755);
	const prevPath = process.env.PATH;
	const prevScenario = process.env.Q127_SCENARIO;
	process.env.PATH = `${dir}${path.delimiter}${prevPath ?? ""}`;
	process.env.Q127_SCENARIO = JSON.stringify({
		preInitBurst: [
			{ type: "system", subtype: "init", session_id: "sess-127", model: "<synthetic>", permissionMode: "bypassPermissions", qodercli_version: "1.2.7" },
			{ type: "assistant", parent_tool_use_id: null,
				message: { model: "<synthetic>", content: [{ type: "text", text: "API Error: invalid api key" }] } },
		],
		exitAfterBurstMs: 30,
	});
	const driver = new QoderStreamJsonDriver();
	const events: AgentEvent[] = [];
	driver.onEvent((event) => events.push(event));
	try {
		await assert.rejects(
			driver.start({ task: "trigger Eii auth", cwd: dir, mode: "yolo" }),
			/invalid api key/,
		);
		assert.equal(events.some((event) => event.kind === "message"), false);
	} finally {
		driver.kill();
		if (prevPath === undefined) delete process.env.PATH;
		else process.env.PATH = prevPath;
		if (prevScenario === undefined) delete process.env.Q127_SCENARIO;
		else process.env.Q127_SCENARIO = prevScenario;
	}
});

// ---------------------------------------------------------------------------
// Steering bookkeeping and cancel_async_message cleanup
// ---------------------------------------------------------------------------

test("qoder 1.2.7 unstarted steers are cancelled via cancel_async_message at turn end before turnEnd callbacks, started steers left alone", async () => {
	const harness = await startMock127({
		mode: "yolo",
		scenario: { markFirstSteerStarted: true, turns: [{ answer: "TURN1_DONE", resultAfterMs: 160 }, { answer: "TURN2_DONE" }] },
	});
	try {
		await waitFor(() => harness.logs().some((entry) => entry.kind === "turn-started"), "turn 1 started");
		const first = await harness.driver.steer("steer one: started by runtime");
		const second = await harness.driver.steer("steer two: still queued at turn end");
		assert.equal(first.accepted, true);
		assert.equal(second.accepted, true);

		await waitFor(() => harness.turns.length === 1, "turn 1 settled");
		assert.deepEqual(harness.turns, [{ status: "done" }]);
		// Driver writes cancel_async_message before onTurnEnd; child logs it when it reads stdin.
		await waitFor(
			() => harness.logs().filter((entry) => entry.kind === "cancel-async").length === 1,
			"cancel_async_message received by mock child",
		);

		const steerLogs = harness.logs().filter((entry) => entry.kind === "steer");
		assert.equal(steerLogs.length, 2);
		const [steer1Uuid, steer2Uuid] = steerLogs.map((entry) => entry.uuid);
		const cancels = harness.logs().filter((entry) => entry.kind === "cancel-async");
		assert.deepEqual(cancels.map((entry) => entry.messageUuid), [steer2Uuid], "only the unstarted steer is cancelled");

		// Follow-up never runs the cancelled steer as an extra model turn.
		await harness.driver.followUp("second user question");
		await waitFor(() => harness.turns.length === 2, "turn 2 settled");
		assert.equal(harness.turns[1].status, "done");
		const inputs = harness.logs().filter((entry) => entry.kind === "turn-input");
		assert.deepEqual(inputs.map((entry) => entry.text), ["first user task", "second user question"]);
		assert.equal(harness.logs().filter((entry) => entry.kind === "result-sent").length, 2);
	} finally {
		harness.kill();
	}
});

test("qoder 1.2.7 handleResult sends cancel_async_message before invoking onTurnEnd callbacks", async () => {
	const driver = new QoderStreamJsonDriver() as any;
	driver.initVersion = "1.2.7";
	driver.proc = { stdin: {} };
	driver.active = true;
	driver.turnStarted = true;
	const order: string[] = [];
	driver.writeLine = (frame: any) => {
		if (frame.type === "control_request" && frame.request?.subtype === "cancel_async_message") {
			order.push(`cancel:${frame.request.message_uuid}`);
		}
	};
	driver.onTurnEnd(() => order.push("turnEnd"));
	const sent: any[] = [];
	const origWrite = driver.writeLine;
	driver.writeLine = (frame: any) => {
		sent.push(frame);
		origWrite(frame);
	};
	await driver.steer("late guidance");
	const steerUuid = sent[0].uuid;
	order.length = 0;
	driver.handleLine(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "done" }));
	assert.deepEqual(order, [`cancel:${steerUuid}`, "turnEnd"]);
});

test("qoder 1.2.7 steer command_lifecycle states: started/completed clear cleanly, external discarded warns once", async () => {
	const driver = new QoderStreamJsonDriver() as any;
	driver.initVersion = "1.2.7";
	driver.active = true;
	driver.turnStarted = true;
	driver.proc = { stdin: {} };
	const sent: any[] = [];
	const events: AgentEvent[] = [];
	driver.writeLine = (frame: unknown) => sent.push(frame);
	driver.onEvent((event: AgentEvent) => events.push(event));

	await driver.steer("alpha");
	await driver.steer("beta");
	const [u1, u2] = sent.map((frame) => frame.uuid);
	driver.handleLine(JSON.stringify({ type: "command_lifecycle", command_uuid: u1, state: "started" }));
	assert.equal(driver.steers.get(u1).started, true);

	driver.handleLine(JSON.stringify({ type: "command_lifecycle", command_uuid: u2, state: "discarded" }));
	assert.equal(driver.steers.has(u2), false);
	assert.equal(events.filter((event) => event.kind === "warning").length, 1);

	driver.handleLine(JSON.stringify({ type: "command_lifecycle", command_uuid: u1, state: "completed" }));
	assert.equal(driver.steers.size, 0);
	// Late lifecycle for an already-completed command does not warn.
	driver.handleLine(JSON.stringify({ type: "command_lifecycle", command_uuid: u1, state: "discarded" }));
	assert.equal(events.filter((event) => event.kind === "warning").length, 1);
});

test("qoder 1.2.7 interrupt carries cancel_queued true; empty still_queued with cancelled ids does not warn, non-empty warns", async () => {
	const quiet = await startMock127({
		mode: "yolo",
		scenario: { turns: [{ hold: true, answer: "stopped" }], stillQueued: [], cancelled: ["cmd-1"] },
	});
	try {
		await waitFor(() => quiet.logs().some((entry) => entry.kind === "turn-started"), "turn to start");
		await quiet.driver.cancel();
		await waitFor(() => quiet.turns.length === 1, "cancelled turn");
		assert.deepEqual(quiet.turns, [{ status: "cancelled" }]);
		const iq = quiet.logs().find((entry) => entry.kind === "interrupt-request");
		assert.equal(iq?.cancelQueued, true);
		const rawInterrupt = quiet.logs().find((entry) => entry.kind === "control-request" && entry.subtype === "interrupt");
		assert.equal(rawInterrupt.request.type, "interrupt");
		assert.equal(rawInterrupt.request.subtype, "interrupt");
		assert.equal(quiet.events.some((event) => event.kind === "warning" && /still-queued/.test(event.text)), false);
	} finally {
		quiet.kill();
	}

	const noisy = await startMock127({
		mode: "yolo",
		scenario: { turns: [{ hold: true, answer: "stopped" }], stillQueued: ["cmd-9"] },
	});
	try {
		await waitFor(() => noisy.logs().some((entry) => entry.kind === "turn-started"), "turn to start");
		await noisy.driver.cancel();
		await waitFor(() => noisy.turns.length === 1, "cancelled turn");
		assert.equal(noisy.events.some((event) => event.kind === "warning" && /still-queued/.test(event.text)), true);
	} finally {
		noisy.kill();
	}
});
