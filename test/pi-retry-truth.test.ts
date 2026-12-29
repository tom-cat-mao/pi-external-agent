import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ADAPTERS, createPiEventParser, type AgentEvent } from "../src/adapters.ts";
import { PiRpcDriver } from "../src/drivers/pi-rpc.ts";

const assistant = (text: string, extra: Record<string, unknown> = {}) => ({
	role: "assistant",
	provider: "p",
	model: "m",
	content: text ? [{ type: "text", text }] : [],
	usage: { input: 10, output: 5, totalTokens: 15 },
	...extra,
});

test("stateless pi parseEvent stays stateless for message_end errors", () => {
	const ev = ADAPTERS.pi.parseEvent(JSON.stringify({ type: "message_end", message: assistant("", { stopReason: "error", errorMessage: "boom" }) }));
	assert.deepEqual(ev, { kind: "error", text: "boom" });
});

test("createPiEventParser emits no error when a failed attempt recovers on retry", () => {
	const parse = createPiEventParser();
	const events: AgentEvent[] = [];
	const feed = (obj: unknown) => {
		const ev = parse(JSON.stringify(obj));
		if (ev) events.push(ev);
	};
	feed({ type: "agent_start" });
	feed({ type: "turn_start" });
	feed({ type: "message_end", message: assistant("", { stopReason: "error", errorMessage: "overloaded" }) });
	feed({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, errorMessage: "overloaded" });
	feed({ type: "auto_retry_end", success: true, attempt: 2 });
	feed({ type: "turn_start" });
	feed({ type: "message_end", message: assistant("recovered answer", { stopReason: "stop" }) });
	feed({ type: "turn_end", message: assistant("recovered answer", { stopReason: "stop" }) });
	feed({ type: "agent_settled", aborted: false });

	assert.equal(events.filter((e) => e.kind === "error").length, 0);
	assert.ok(events.some((e) => e.kind === "warning" && e.text.includes("overloaded")));
	assert.ok(events.some((e) => e.kind === "message" && e.text === "recovered answer"));
});

test("createPiEventParser emits terminal error once when retries exhaust", () => {
	const parse = createPiEventParser();
	const events: AgentEvent[] = [];
	for (const obj of [
		{ type: "message_end", message: assistant("", { stopReason: "error", errorMessage: "quota exhausted" }) },
		{ type: "auto_retry_end", success: false, attempt: 3, finalError: "quota exhausted" },
		{ type: "agent_settled", aborted: false },
	]) {
		const ev = parse(JSON.stringify(obj));
		if (ev) events.push(ev);
	}
	assert.deepEqual(events.filter((e) => e.kind === "error"), [{ kind: "error", text: "quota exhausted" }]);
});

const MOCK_PI = `#!/usr/bin/env node
const fs = require("node:fs");
const logPath = process.env.MOCK_PI_LOG;
function log(rec) { if (logPath) fs.appendFileSync(logPath, JSON.stringify(rec) + "\\n"); }
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }
const thinkingIdx = process.argv.indexOf("--thinking");
const requestedThinking = thinkingIdx !== -1 ? process.argv[thinkingIdx + 1] : "high";
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  const lines = buffer.split("\\n");
  buffer = lines.pop();
  for (const line of lines) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    log({ type: msg.type, id: msg.id });
    if (msg.type === "get_state") {
      const level = process.env.MOCK_PI_CLAMP === "1" ? "low" : requestedThinking;
      send({ type: "response", command: "get_state", id: msg.id, success: true, data: { model: { provider: "p", id: "m", contextWindow: 200000 }, thinkingLevel: level } });
    } else if (msg.type === "prompt") {
      send({ type: "response", command: "prompt", id: msg.id, success: true, data: { disposition: "started" } });
      const scenario = process.env.MOCK_PI_SCENARIO || "normal";
      if (scenario === "hold") {
        send({ type: "agent_start" });
        continue;
      }
      send({ type: "agent_start" });
      send({ type: "turn_start" });
      if (scenario === "recovered") {
        send({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "overloaded", content: [] } });
        send({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, errorMessage: "overloaded" });
        send({ type: "auto_retry_end", success: true, attempt: 2 });
        send({ type: "turn_start" });
        send({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "ok after retry" }], usage: { input: 5, output: 2, totalTokens: 7 } } });
        send({ type: "turn_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "ok after retry" }], usage: { input: 5, output: 2, totalTokens: 7 } } });
      } else if (scenario === "failed") {
        send({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "quota exhausted", content: [] } });
        send({ type: "auto_retry_end", success: false, attempt: 3, finalError: "quota exhausted" });
      } else {
        send({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "fine" }], usage: { input: 5, output: 2, totalTokens: 7 } } });
      }
      send({ type: "agent_settled", aborted: false });
    } else if (msg.type === "clear_queue") {
      send({ type: "response", command: "clear_queue", id: msg.id, success: true, data: { steering: [], followUp: [] } });
    } else if (msg.type === "abort") {
      send({ type: "agent_settled", aborted: true });
      send({ type: "response", command: "abort", id: msg.id, success: true });
    }
  }
});
`;

async function withMockDriver<T>(env: Record<string, string>, fn: (dir: string) => Promise<T>): Promise<T> {
	const dir = mkdtempSync(path.join(tmpdir(), "pi-retry-mock-"));
	const bin = path.join(dir, "pi");
	writeFileSync(bin, MOCK_PI);
	chmodSync(bin, 0o755);
	const logPath = path.join(dir, "rpc.jsonl");
	writeFileSync(logPath, "");
	const saved: Record<string, string | undefined> = {};
	for (const [k, v] of Object.entries({ ...env, PATH: `${dir}${path.delimiter}${process.env.PATH ?? ""}`, MOCK_PI_LOG: logPath })) {
		saved[k] = process.env[k];
		process.env[k] = v;
	}
	try {
		return await fn(dir);
	} finally {
		for (const [k, v] of Object.entries(saved)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	}
}

function runDriver(driver: PiRpcDriver): { done: Promise<any>; events: AgentEvent[] } {
	const events: AgentEvent[] = [];
	driver.onEvent((ev) => events.push(ev));
	const done = new Promise((resolve) => driver.onTurnEnd((outcome) => resolve(outcome)));
	return { done, events };
}

test("PiRpcDriver recovered auto-retry settles done with zero error events", async () => {
	await withMockDriver({ MOCK_PI_SCENARIO: "recovered" }, async () => {
		const driver = new PiRpcDriver();
		const { done, events } = runDriver(driver);
		try {
			await driver.start({ task: "go", cwd: process.cwd(), mode: "yolo" });
			const outcome = await done;
			assert.deepEqual(outcome, { status: "done" });
			assert.equal(events.filter((e) => e.kind === "error").length, 0);
			assert.ok(events.some((e) => e.kind === "message" && e.text.includes("ok after retry")));
		} finally {
			driver.kill();
		}
	});
});

test("PiRpcDriver failed retry chain settles failed and emits error once", async () => {
	await withMockDriver({ MOCK_PI_SCENARIO: "failed" }, async () => {
		const driver = new PiRpcDriver();
		const { done, events } = runDriver(driver);
		try {
			await driver.start({ task: "go", cwd: process.cwd(), mode: "yolo" });
			const outcome = await done;
			assert.deepEqual(outcome, { status: "failed", error: "quota exhausted" });
			assert.deepEqual(events.filter((e) => e.kind === "error"), [{ kind: "error", text: "quota exhausted" }]);
		} finally {
			driver.kill();
		}
	});
});

test("PiRpcDriver warns when pi clamps requested thinking effort to model level", async () => {
	await withMockDriver({ MOCK_PI_SCENARIO: "normal", MOCK_PI_CLAMP: "1" }, async () => {
		const driver = new PiRpcDriver();
		const { done, events } = runDriver(driver);
		try {
			await driver.start({ task: "go", cwd: process.cwd(), mode: "yolo", effort: "xhigh" });
			assert.deepEqual(await done, { status: "done" });
			assert.ok(events.some((e) => e.kind === "warning" && e.text.includes('clamped thinking effort "xhigh" to "low"')));
		} finally {
			driver.kill();
		}
	});
});

test("PiRpcDriver cancel sends clear_queue before abort", async () => {
	await withMockDriver({ MOCK_PI_SCENARIO: "hold" }, async (dir) => {
		const driver = new PiRpcDriver();
		const { done } = runDriver(driver);
		try {
			await driver.start({ task: "go", cwd: process.cwd(), mode: "yolo" });
			await driver.cancel();
			const outcome = await done;
			assert.deepEqual(outcome, { status: "cancelled" });
			const types = readFileSync(path.join(dir, "rpc.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l).type);
			const cq = types.indexOf("clear_queue");
			const ab = types.indexOf("abort");
			assert.ok(cq !== -1 && ab !== -1 && cq < ab, `expected clear_queue before abort, got ${types.join(",")}`);
		} finally {
			driver.kill();
		}
	});
});
