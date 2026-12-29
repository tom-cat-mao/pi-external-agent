/**
 * Offline tests for external_agent_compare: one synchronous call hands the same
 * task to several agent CLIs and returns their answers side by side.
 *
 * No real external agent is invoked. The host pi modules are stubbed via
 * registerHooks and every agent is a mock executable on PATH, so the tests
 * exercise the real dispatch path (validation, task registry, receipts, the
 * aggregated compare report) without a network or a vendor CLI.
 *
 * Run with `node --test test/compare.test.ts` on Node 22.18+ / 26.
 */
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { SESSION_DRIVERS } from "../src/drivers/index.ts";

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
moduleHooks.deregister();
const tools = new Map<string, any>();
const lifecycle = new Map<string, (event: { reason: string }) => void>();
hub.default({
	registerTool: (tool: any) => tools.set(tool.name, tool),
	registerMessageRenderer: () => {},
	on: (event: string, handler: (event: { reason: string }) => void) => lifecycle.set(event, handler),
	sendMessage: () => {},
});
afterEach(() => lifecycle.get("session_shutdown")!({ reason: "quit" }));

/**
 * Three mock agents, each shaped like the transport its adapter is driven on:
 *   kimi   -> one binary, two spellings: its ACP session (`kimi acp`, the path a
 *             dispatch takes) and the one-shot print spelling, which is reachable
 *             only when kimi has no session driver
 *   claude -> persistent stream-json session: initialize handshake, then one
 *             result record per user message (Claude-Code-shaped)
 *   codex  -> persistent `app-server` JSON-RPC: thread/start then turn/start
 * COMPARE_MOCK_HOLD makes the named turn accept and never settle, which is what
 * the timeout path needs; COMPARE_MOCK_ANSWER overrides the answer text so the
 * truncation bound can be exercised.
 */
const COMPARE_MOCKS: Record<string, string> = {
	kimi: `#!/usr/bin/env node
const fs = require("node:fs");
const argvFile = process.env.COMPARE_MOCK_ARGV_FILE;
const argv = process.argv.slice(2);
if (argvFile) fs.appendFileSync(argvFile, JSON.stringify({ bin: "kimi", argv }) + "\\n");
const answer = process.env.COMPARE_MOCK_ANSWER || "KIMI-ANSWER";
const hold = process.env.COMPARE_MOCK_HOLD === "1";

if (argv[0] !== "acp") {
	// The one-shot print spelling: one chat record, then exit.
	if (hold) {
		setInterval(function () {}, 1000);
	} else {
		process.stdout.write(JSON.stringify({ role: "assistant", content: answer }) + "\\n", function () { process.exit(0); });
	}
} else {
	const send = function (value) { process.stdout.write(JSON.stringify(value) + "\\n"); };
	let buffer = "";
	process.stdin.setEncoding("utf8");
	process.stdin.on("data", function (chunk) {
		buffer += chunk;
		const lines = buffer.split("\\n");
		buffer = lines.pop();
		for (const line of lines) {
			if (!line.trim()) continue;
			let msg;
			try { msg = JSON.parse(line); } catch { continue; }
			if (msg.method === "initialize") {
				send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
			} else if (msg.method === "session/new") {
				send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s1", configOptions: [
					{ id: "model", currentValue: "kimi-k2" },
					{ id: "thinking", currentValue: "low", values: ["off", "low", "medium", "high", "max"] },
				] } });
			} else if (msg.method === "session/set_mode") {
				send({ jsonrpc: "2.0", id: msg.id, result: {} });
			} else if (msg.method === "session/set_config_option") {
				send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [
					{ id: "thinking", currentValue: msg.params.value, values: ["off", "low", "medium", "high", "max"] },
				] } });
			} else if (msg.method === "session/prompt") {
				if (hold) continue;
				send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: {
					sessionUpdate: "agent_message_chunk", content: { type: "text", text: answer },
				} } });
				send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
			}
		}
	});
}
`,
	claude: `#!/usr/bin/env node
const fs = require("node:fs");
const argvFile = process.env.COMPARE_MOCK_ARGV_FILE;
if (argvFile) fs.appendFileSync(argvFile, JSON.stringify({ bin: "claude", argv: process.argv.slice(2) }) + "\\n");
const answer = process.env.COMPARE_MOCK_ANSWER || "CLAUDE-ANSWER";
const send = function (value) { process.stdout.write(JSON.stringify(value) + "\\n"); };
send({ type: "system", subtype: "init", session_id: "sess-1", model: "mock", permissionMode: "bypassPermissions", tools: [] });
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", function (chunk) {
	buffer += chunk;
	const lines = buffer.split("\\n");
	buffer = lines.pop();
	for (const line of lines) {
		if (!line.trim()) continue;
		let msg;
		try { msg = JSON.parse(line); } catch { continue; }
		if (msg.type === "control_request") {
			send({ type: "control_response", response: { subtype: "success", request_id: msg.request_id, response: {} } });
			continue;
		}
		if (msg.type === "user" && msg.shouldQuery !== false) {
			send({ type: "result", subtype: "success", is_error: false, result: answer, usage: { input_tokens: 7, output_tokens: 3 } });
		}
	}
});
`,
	// codex is driven over `codex app-server` (JSON-RPC), i.e. the persistent
	// session arm of the compare dispatch rather than the one-shot arm.
	// COMPARE_MOCK_COALESCE writes the turn/start response and both completion
	// notifications as ONE chunk, the arrival order a fast turn produces when
	// the reader is busy; the default is three writes, which usually arrive as
	// three separate reads. Both orders must settle.
	codex: `#!/usr/bin/env node
const fs = require("node:fs");
const turnFile = process.env.COMPARE_MOCK_TURN_FILE;
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", function (chunk) {
	buffer += chunk;
	const lines = buffer.split("\\n");
	buffer = lines.pop();
	for (const line of lines) {
		if (!line.trim()) continue;
		let msg; try { msg = JSON.parse(line); } catch { continue; }
		if (msg.method === "initialize") {
			process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
		} else if (msg.method === "thread/start") {
			process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thread-1" } } }) + "\\n");
		} else if (msg.method === "turn/start") {
			if (turnFile) fs.appendFileSync(turnFile, JSON.stringify(msg.params) + "\\n");
			const reply = JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn-1" } } }) + "\\n";
			const item = JSON.stringify({ jsonrpc: "2.0", method: "item/completed", params: { item: { type: "agentMessage", text: "CODEX-ANSWER" } } }) + "\\n";
			const done = JSON.stringify({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { status: "completed" } } }) + "\\n";
			if (process.env.COMPARE_MOCK_COALESCE === "1") {
				process.stdout.write(reply + item + done);
			} else {
				process.stdout.write(reply);
				process.stdout.write(item);
				process.stdout.write(done);
			}
		}
	}
});
`,
};

function makeFixtureDir(files: Record<string, string>): string {
	const dir = mkdtempSync(path.join(tmpdir(), "compare-fixture-"));
	for (const [name, source] of Object.entries(files)) {
		const file = path.join(dir, name);
		writeFileSync(file, source);
		chmodSync(file, 0o755);
	}
	return dir;
}

function withEnv(values: Record<string, string>): () => void {
	const previous = new Map<string, string | undefined>();
	for (const key of Object.keys(values)) {
		previous.set(key, process.env[key]);
		process.env[key] = values[key];
	}
	return () => {
		for (const [key, value] of previous) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	};
}

function usePath(dir: string): () => void {
	return withEnv({ PATH: `${dir}${path.delimiter}${process.env.PATH ?? ""}` });
}

async function call(name: string, params: Record<string, unknown>, cwd = process.cwd()): Promise<any> {
	const tool = tools.get(name);
	assert.ok(tool, `missing tool ${name}`);
	return await tool.execute("call-id", params, undefined, undefined, { cwd });
}

function compare(params: Record<string, unknown>, cwd = process.cwd()): Promise<any> {
	return call("external_agent_compare", params, cwd);
}

function mockLog(file: string): any[] {
	if (!existsSync(file)) return [];
	const text = readFileSync(file, "utf8").trim();
	return text ? text.split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
}

/**
 * Every adapter now has a session driver, so the hub's one-shot transport is
 * reachable only when an agent has none — the registry picks the persistent
 * transport for exactly the agents in SESSION_DRIVERS. Removing kimi's entry is
 * how the mixed-transport batch below reaches that path; the returned function
 * puts it back, so no other test sees a different transport table.
 */
function withoutKimiDriver(): () => void {
	const saved = SESSION_DRIVERS.kimi;
	delete SESSION_DRIVERS.kimi;
	return () => {
		SESSION_DRIVERS.kimi = saved;
	};
}

test("compare: dispatches several agents and returns one aggregated side-by-side receipt", async () => {
	const dir = makeFixtureDir(COMPARE_MOCKS);
	const restorePath = usePath(dir);
	try {
		const compared = await compare(
			{
				task: "say which module owns the task registry",
				agents: [
					{ agent: "claude", mode: "readonly" },
					{ agent: "kimi", mode: "yolo" },
				],
			},
			dir,
		);

		const { details } = compared;
		assert.equal(details.kind, "external-agent-compare");
		assert.equal(details.timedOut, false);
		assert.equal(details.aborted, false);
		assert.equal(details.results.length, 2);

		const [claude, kimi] = details.results;
		assert.equal(claude.index, 0);
		assert.equal(claude.agent, "claude");
		assert.equal(claude.refused, false);
		assert.equal(claude.state, "done");
		assert.equal(claude.answer, "CLAUDE-ANSWER");
		assert.equal(claude.answerTruncated, false);
		assert.equal(claude.mode, "readonly");
		assert.equal(claude.cwd, dir);
		assert.equal(typeof claude.taskId, "string");
		// A compare entry carries the same honest dispatch receipt a start returns.
		assert.equal(claude.dispatch.version, 1);
		assert.equal(claude.dispatch.notify, "off");
		// claude is a session agent now: the receipt describes the session channel.
		assert.equal(claude.dispatch.transport, "persistent");
		assert.equal(claude.dispatch.stdin, "stream-json");
		assert.equal(claude.dispatch.promptArgIndex, -1, "the prompt travels over the protocol, not argv");
		// Effort stays opt-in: nothing was invented for a spec that omitted it.
		assert.equal(claude.dispatch.effort.requested, undefined);
		assert.equal(claude.dispatch.effort.forwarded, false);
		assert.equal(claude.dispatch.argv.includes("--effort"), false);

		assert.equal(kimi.index, 1);
		assert.equal(kimi.agent, "kimi");
		assert.equal(kimi.refused, false);
		assert.equal(kimi.state, "done");
		assert.equal(kimi.answer, "KIMI-ANSWER");
		assert.equal(kimi.mode, "yolo");
		// kimi rides its ACP session too, so the receipt describes that channel
		// and the task is nowhere in the startup argv.
		assert.equal(kimi.dispatch.transport, "persistent");
		assert.equal(kimi.dispatch.stdin, "jsonrpc");
		assert.deepEqual(kimi.dispatch.argv, ["acp"]);
		assert.equal(kimi.dispatch.promptArgIndex, -1);
		assert.equal(kimi.dispatch.argv.includes("say which module owns the task registry"), false);
		assert.equal(kimi.dispatch.effort.requested, undefined);
		assert.equal(kimi.dispatch.argv.includes("--effort"), false);

		const text = compared.content[0].text;
		assert.match(text, /sync blocking call/);
		assert.match(text, /never diffs, scores or ranks/);
		assert.match(text, /summary: 2 specs · 2 dispatched · 2 done/);
		// Answers come back verbatim, in request order, with no verdict attached.
		assert.ok(text.indexOf("CLAUDE-ANSWER") !== -1 && text.indexOf("CLAUDE-ANSWER") < text.indexOf("KIMI-ANSWER"));
		assert.doesNotMatch(text, /\bidentical\b|\bdiverged?\b|\bwinner\b/);

		// Compare tasks are ordinary hub tasks: status sees them and they can be stopped.
		const status = await call("external_agent_status", { taskId: kimi.taskId });
		assert.equal(status.details.task.state, "done");
		assert.equal(status.details.task.notify, "off");
	} finally {
		await call("external_agent_stop", { all: true });
		restorePath();
	}
});

test("compare: a refused spec is recorded while the other specs still run", async () => {
	const dir = makeFixtureDir(COMPARE_MOCKS);
	const restorePath = usePath(dir);
	try {
		const compared = await compare(
			{
				task: "summarize the entry points",
				agents: [
					// Two specs the hub refuses before anything spawns — codebuddy does
					// not offer "off", qoder does not offer "minimal" — so the one
					// spec that can run still does. (compare drops non-EFFORT_LEVELS
					// strings before validation, so "bogus" would never be refused.)
					{ agent: "codebuddy", mode: "readonly", effort: "off" },
					{ agent: "qoder", mode: "readonly", effort: "minimal" },
					{ agent: "claude", mode: "readonly" },
				],
			},
			dir,
		);

		const results = compared.details.results;
		assert.equal(results.length, 3);
		assert.equal(results[0].refused, true);
		assert.match(results[0].reason, /codebuddy supports effort levels minimal, low, medium, high, xhigh, max \(requested "off"\)/);
		assert.equal(results[0].taskId, undefined);
		assert.equal(results[0].state, undefined);
		assert.equal(results[1].refused, true);
		assert.match(results[1].reason, /supports effort levels/);
		assert.equal(results[2].refused, false);
		assert.equal(results[2].state, "done");
		assert.equal(results[2].answer, "CLAUDE-ANSWER");

		const text = compared.content[0].text;
		assert.match(text, /\[1\] codebuddy · refused/);
		assert.match(text, /Refused: codebuddy supports effort levels/);
		assert.match(text, /summary: 3 specs · 2 refused · 1 dispatched · 1 done/);
	} finally {
		await call("external_agent_stop", { all: true });
		restorePath();
	}
});

test("compare: a non-readonly spec conflicts with a task already running in that directory", async () => {
	const dir = makeFixtureDir(COMPARE_MOCKS);
	const restorePath = usePath(dir);
	const restoreEnv = withEnv({ COMPARE_MOCK_HOLD: "1" });
	try {
		// A yolo task is already mutating this directory; dispatching another one
		// here is the same refusal external_agent_start would give.
		const running = await call("external_agent_start", { agent: "kimi", task: "hold the directory", mode: "yolo", cwd: dir, notify: "off" });
		assert.equal(running.details.task.state, "running");

		const compared = await compare(
			{
				task: "review the change",
				agents: [
					{ agent: "kimi", mode: "yolo" },
					{ agent: "claude", mode: "readonly" },
				],
			},
			dir,
		);

		const [conflicted, reader] = compared.details.results;
		assert.equal(conflicted.refused, true);
		assert.match(conflicted.reason, new RegExp(`${running.details.task.taskId} is already running a yolo task in `));
		assert.equal(reader.refused, false);
		assert.equal(reader.state, "done");
		assert.equal(reader.answer, "CLAUDE-ANSWER");
	} finally {
		await call("external_agent_stop", { all: true });
		restoreEnv();
		restorePath();
	}
});

test("compare: timeout returns the settled answers plus the taskIds still running", async () => {
	const dir = makeFixtureDir(COMPARE_MOCKS);
	const restorePath = usePath(dir);
	const restoreEnv = withEnv({ COMPARE_MOCK_HOLD: "1" });
	try {
		const compared = await compare(
			{
				task: "answer slowly",
				agents: [
					{ agent: "claude", mode: "readonly" },
					{ agent: "kimi", mode: "yolo" },
				],
				timeout: 5,
			},
			dir,
		);

		assert.equal(compared.details.kind, "external-agent-compare");
		assert.equal(compared.details.timedOut, true);
		assert.equal(compared.details.aborted, false);

		const [settled, pending] = compared.details.results;
		assert.equal(settled.state, "done");
		assert.equal(settled.answer, "CLAUDE-ANSWER");
		assert.equal(pending.state, "running");
		assert.equal(pending.answer, undefined);
		assert.equal(typeof pending.taskId, "string");

		const text = compared.content[0].text;
		assert.match(text, /deadline passed before every agent settled/i);
		assert.ok(text.includes(`Still running: ${pending.taskId}.`));
		assert.ok(text.includes(`external_agent_wait taskIds=["${pending.taskId}"]`));
		assert.match(text, /summary: 2 specs · 2 dispatched · 1 done · 1 still running/);

		// Nobody is left holding that answer, so its callback was handed back.
		const status = await call("external_agent_status", { taskId: pending.taskId });
		assert.equal(status.details.task.state, "running");
		assert.equal(status.details.task.notify, "steer");
	} finally {
		await call("external_agent_stop", { all: true });
		restoreEnv();
		restorePath();
	}
});

test("compare: the schema requires 2..8 agents and execute refuses counts outside that", async () => {
	const tool = tools.get("external_agent_compare");
	assert.ok(tool, "external_agent_compare is not registered");
	const agents = tool.parameters.properties.agents;
	assert.equal(agents.type, "array");
	assert.equal(agents.minItems, 2);
	assert.equal(agents.maxItems, 8);
	assert.equal(agents.items.properties.agent.type, "string");
	assert.deepEqual(agents.items.properties.agent.enum, ["codex", "pi", "kimi", "codebuddy", "claude", "qoder", "dsh"]);

	const single = await compare({ task: "t", agents: [{ agent: "claude", mode: "readonly" }] });
	assert.match(single.content[0].text, /at least 2 agent specs \(got 1\)/);
	assert.deepEqual(single.details.results, []);

	const empty = await compare({ task: "t", agents: [] });
	assert.match(empty.content[0].text, /at least 2 agent specs \(got 0\)/);

	const tooMany = await compare({ task: "t", agents: Array.from({ length: 9 }, () => ({ agent: "claude", mode: "readonly" })) });
	assert.match(tooMany.content[0].text, /at most 8 agent specs \(got 9\)/);
	assert.deepEqual(tooMany.details.results, []);
});

test("compare: omitted effort adds no flag to any spawn argv while explicit effort is forwarded", async () => {
	const dir = makeFixtureDir(COMPARE_MOCKS);
	const logFile = path.join(dir, "argv.jsonl");
	const restorePath = usePath(dir);
	const restoreEnv = withEnv({ COMPARE_MOCK_ARGV_FILE: logFile });
	try {
		await compare(
			{
				task: "t",
				agents: [
					{ agent: "claude", mode: "readonly" },
					{ agent: "kimi", mode: "yolo" },
				],
			},
			dir,
		);
		const omitted = mockLog(logFile);
		assert.equal(omitted.length, 2);
		for (const entry of omitted) {
			assert.equal(entry.argv.includes("--effort"), false, `${entry.bin} forwarded an effort flag when none was requested`);
		}

		writeFileSync(logFile, "");
		const explicit = await compare(
			{
				task: "t",
				agents: [
					{ agent: "claude", mode: "readonly", effort: "high" },
					// kimi's effort travels over its session rather than in argv, so
					// the flag check below can never cover it: the receipt says where
					// the level went.
					{ agent: "kimi", mode: "yolo", effort: "high" },
				],
			},
			dir,
		);
		const forwarded = mockLog(logFile);
		const claude = forwarded.filter((entry) => entry.bin === "claude");
		assert.equal(claude.length, 1);
		const flagIndex = claude[0].argv.indexOf("--effort");
		assert.notEqual(flagIndex, -1);
		assert.equal(claude[0].argv[flagIndex + 1], "high");
		assert.equal(forwarded.filter((entry) => entry.bin === "kimi").every((entry) => !entry.argv.includes("--effort")), true);
		assert.equal(explicit.details.results[0].dispatch.effort.requested, "high");
		assert.equal(explicit.details.results[0].dispatch.effort.forwarded, true);
		const kimiEffort = explicit.details.results[1].dispatch.effort;
		assert.equal(kimiEffort.requested, "high");
		assert.equal(kimiEffort.forwarded, true);
		assert.match(kimiEffort.note, /session\/set_config_option thinking=high/);
	} finally {
		await call("external_agent_stop", { all: true });
		restoreEnv();
		restorePath();
	}
});

test("compare: a persistent-session agent rides its session driver in the same batch as a one-shot one", async () => {
	const dir = makeFixtureDir(COMPARE_MOCKS);
	const turnFile = path.join(dir, "turn-start.jsonl");
	const restorePath = usePath(dir);
	const restoreEnv = withEnv({ COMPARE_MOCK_TURN_FILE: turnFile });
	// kimi is a session agent too, so the one-shot arm below is reached the only
	// way the hub can still reach it: by removing kimi's driver for this batch.
	const restoreDriver = withoutKimiDriver();
	try {
		const compared = await compare(
			{
				task: "name the transport this agent uses",
				agents: [
					{ agent: "codex", mode: "readonly", effort: "high" },
					{ agent: "kimi", mode: "yolo" },
				],
			},
			dir,
		);

		const [session, oneshot] = compared.details.results;
		assert.equal(session.agent, "codex");
		assert.equal(session.refused, false);
		assert.equal(session.state, "done");
		assert.equal(session.answer, "CODEX-ANSWER");
		// codex has a session driver, so compare used it instead of the one-shot argv.
		assert.equal(session.dispatch.transport, "persistent");
		assert.equal(session.dispatch.stdin, "jsonrpc");
		assert.equal(session.dispatch.effort.requested, "high");
		assert.equal(session.dispatch.effort.forwarded, true);
		// The explicit effort reached the protocol, and omission is still the default.
		const turnStart = mockLog(turnFile);
		assert.equal(turnStart.length, 1);
		assert.equal(turnStart[0].effort, "high");

		// With no driver registered, kimi falls to the one-shot spelling: the
		// task is an argv word and the process answers and exits instead of
		// holding a session open.
		assert.equal(oneshot.agent, "kimi");
		assert.equal(oneshot.state, "done");
		assert.equal(oneshot.dispatch.transport, "oneshot");
		assert.equal(oneshot.dispatch.argv[oneshot.dispatch.promptArgIndex], "name the transport this agent uses");
		assert.equal(oneshot.dispatch.effort.requested, undefined);

		const text = compared.content[0].text;
		assert.match(text, /summary: 2 specs · 2 dispatched · 2 done/);
	} finally {
		restoreDriver();
		await call("external_agent_stop", { all: true });
		restoreEnv();
		restorePath();
	}
});

/**
 * Regression for a driver race, not a test artifact: `codex app-server` may
 * write the turn/start response and the turn's completion notifications in one
 * chunk, so the completion is read in the same synchronous batch as the
 * response — before the awaited response continuation would have marked the
 * turn active. The driver used to drop that completion, leaving the task
 * running until the batch deadline. COMPARE_MOCK_COALESCE makes that ordering
 * deterministic; the default three-write fixture only hits it ~50% of the time
 * and never when the test runs alone.
 */
test("compare: a codex turn whose completion shares the turn/start response chunk still settles", async () => {
	const dir = makeFixtureDir(COMPARE_MOCKS);
	const turnFile = path.join(dir, "turn-start.jsonl");
	const restorePath = usePath(dir);
	const restoreEnv = withEnv({ COMPARE_MOCK_TURN_FILE: turnFile, COMPARE_MOCK_COALESCE: "1" });
	try {
		const compared = await compare(
			{
				task: "name the transport this agent uses",
				agents: [
					{ agent: "codex", mode: "readonly" },
					{ agent: "kimi", mode: "yolo" },
				],
			},
			dir,
		);

		const [session, kimi] = compared.details.results;
		assert.equal(session.refused, false);
		assert.equal(session.state, "done");
		assert.equal(session.answer, "CODEX-ANSWER");
		assert.equal(session.dispatch.transport, "persistent");
		// The other slot is on its own session channel and must settle too: a
		// batch cannot be held up by whichever agent shares a chunk.
		assert.equal(kimi.state, "done");
		assert.equal(kimi.dispatch.transport, "persistent");
		assert.equal(mockLog(turnFile).length, 1);
		assert.equal(compared.details.timedOut, false);
		assert.match(compared.content[0].text, /summary: 2 specs · 2 dispatched · 2 done/);
	} finally {
		await call("external_agent_stop", { all: true });
		restoreEnv();
		restorePath();
	}
});

test("compare: long answers are trimmed to the preview bound and flagged as truncated", async () => {
	const dir = makeFixtureDir(COMPARE_MOCKS);
	const restorePath = usePath(dir);
	const long = "x".repeat(9_000);
	const restoreEnv = withEnv({ COMPARE_MOCK_ANSWER: long });
	try {
		const compared = await compare(
			{
				task: "t",
				agents: [
					{ agent: "claude", mode: "readonly" },
					{ agent: "kimi", mode: "yolo" },
				],
			},
			dir,
		);

		const claude = compared.details.results[0];
		assert.equal(claude.state, "done");
		assert.equal(claude.answerTruncated, true);
		assert.ok(claude.answer.length < long.length);
		assert.match(claude.answer, /truncated 1000 chars/);

		const text = compared.content[0].text;
		assert.match(text, /answer truncated at 8000 chars/);
		assert.ok(text.includes(`external_agent_status taskId="${claude.taskId}" has the full text`));
	} finally {
		await call("external_agent_stop", { all: true });
		restoreEnv();
		restorePath();
	}
});
