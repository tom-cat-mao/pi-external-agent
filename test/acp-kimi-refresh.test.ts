/**
 * AcpDriver dialect hooks for kimi 2.11.1: steerExtension gating and parsing,
 * session.notices capability + notice -> warning mapping, partial output flush
 * on prompt failure, and unchanged behavior for dialects without steerExtension.
 *
 * Runs against a scripted fake `kimi` executable on a temporary PATH; no live
 * kimi process or network is involved.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentEvent } from "../src/adapters.ts";
import { AcpDriver, type AcpDialect } from "../src/drivers/acp.ts";
import type { SteerResult, TurnOutcome } from "../src/drivers/base.ts";

const KIMI_MOCK = `#!/usr/bin/env node
const fs = require("node:fs");
const logFile = process.env.REFRESH_MOCK_LOG;
function record(entry) { fs.appendFileSync(logFile, JSON.stringify(entry) + "\\n"); }
function send(value) { process.stdout.write(JSON.stringify(value) + "\\n"); }
function notifyChunk(text, kind = "agent_message_chunk") {
	send({ jsonrpc: "2.0", method: "session/update", params: {
		sessionId: "s1",
		update: { sessionUpdate: kind, content: { type: "text", text } },
	} });
}

let buffer = "";
let activePromptId = null;

function finishActive(stopReason) {
	if (activePromptId === null) return;
	const id = activePromptId;
	activePromptId = null;
	send({ jsonrpc: "2.0", id, result: { stopReason } });
}

function handle(msg) {
	if (msg.method === "initialize") {
		const result = { protocolVersion: 1, agentCapabilities: {} };
		if (process.env.MOCK_VENDOR_STEER === "1") {
			result.agentCapabilities._meta = { "test.io": { sessionSteer: { method: "_test/steer" } } };
		}
		if (process.env.MOCK_KIMI_STEER === "1") {
			result._meta = { steering: { supported: true } };
		}
		send({ jsonrpc: "2.0", id: msg.id, result });
		return;
	}
	if (msg.method === "session/new") {
		send({ jsonrpc: "2.0", id: msg.id, result: {
			sessionId: "s1",
			configOptions: [{ id: "model", currentValue: "kimi-for-coding", options: [] }],
		} });
		return;
	}
	if (msg.method === "session/cancel") {
		finishActive("cancelled");
		return;
	}
	if (msg.method === "_session/steering") {
		if (process.env.MOCK_STEER_OUTCOME === "promptRequired") {
			send({ jsonrpc: "2.0", id: msg.id, result: { outcome: "promptRequired", reason: "noRunningTurn" } });
			return;
		}
		send({ jsonrpc: "2.0", id: msg.id, result: { outcome: "injected" } });
		setTimeout(() => {
			notifyChunk("steered");
			finishActive("end_turn");
		}, 40);
		return;
	}
	if (msg.method === "_test/steer") {
		send({ jsonrpc: "2.0", id: msg.id, result: { disposition: "queued_followup" } });
		return;
	}
	if (msg.method === "session/prompt") {
		activePromptId = msg.id;
		if (process.env.MOCK_PROMPT_FAIL === "1") {
			notifyChunk("partial answer so far");
			notifyChunk("partial thought", "agent_thought_chunk");
			setTimeout(() => {
				activePromptId = null;
				send({ jsonrpc: "2.0", id: msg.id, error: {
					code: -32603,
					message: "Internal error",
					data: { details: "provider boom" },
				} });
			}, 20);
			return;
		}
		if (process.env.MOCK_NOTICE === "1") {
			send({ jsonrpc: "2.0", method: "session/update", params: {
				sessionId: "s1",
				update: { sessionUpdate: "notice", title: "Retrying", description: "HTTP 429 backoff" },
			} });
			setTimeout(() => {
				notifyChunk("real answer");
				finishActive("end_turn");
			}, 30);
			return;
		}
		notifyChunk("initial ");
	}
}

process.stdin.on("data", (chunk) => {
	buffer += chunk.toString("utf8");
	let idx;
	while ((idx = buffer.indexOf("\\n")) !== -1) {
		const line = buffer.slice(0, idx);
		buffer = buffer.slice(idx + 1);
		if (!line.trim()) continue;
		const msg = JSON.parse(line);
		if (typeof msg.method === "string") {
			record({ kind: "request", method: msg.method, params: msg.params });
			handle(msg);
		}
	}
});
`;

const KIMI_STEER_UNSUPPORTED = "kimi build does not advertise steering";

function kimiSteerParseResponse(res: unknown): SteerResult {
	if (res && typeof res === "object" && (res as { outcome?: string }).outcome === "injected") {
		return { accepted: true, note: "injected via _session/steering at the next step boundary" };
	}
	if (
		res &&
		typeof res === "object" &&
		(res as { outcome?: string }).outcome === "promptRequired" &&
		(res as { reason?: string }).reason === "noRunningTurn"
	) {
		return { accepted: false, reason: "active turn ended before steer could be injected (noRunningTurn)" };
	}
	return { accepted: false, reason: `unexpected steering response: ${JSON.stringify(res)}` };
}

function baseDialect(overrides: Partial<AcpDialect> = {}): AcpDialect {
	return {
		id: "kimi",
		label: "Kimi",
		command: "kimi",
		acpArgv: ["acp"],
		baseArgv: () => [],
		steerViaConcurrentPrompt: false,
		...overrides,
	};
}

function steerExtensionDialect(overrides: Partial<AcpDialect> = {}): AcpDialect {
	return baseDialect({
		sessionNotices: true,
		steerExtension: {
			method: "_session/steering",
			isSupported: (init) => (init as { _meta?: { steering?: { supported?: unknown } } })?._meta?.steering?.supported === true,
			unsupportedReason: KIMI_STEER_UNSUPPORTED,
			parseResponse: kimiSteerParseResponse,
		},
		...overrides,
	});
}

interface MockSession {
	driver: AcpDriver;
	events: AgentEvent[];
	outcomes: TurnOutcome[];
	turnDone: Promise<TurnOutcome>;
	logFile: string;
	readLog(): Array<{ method: string; params: any }>;
	waitForLog(predicate: (log: Array<{ method: string; params: any }>) => boolean, label: string): Promise<void>;
	cleanup(): void;
}

const MOCK_ENV_KEYS = [
	"REFRESH_MOCK_LOG",
	"MOCK_KIMI_STEER",
	"MOCK_STEER_OUTCOME",
	"MOCK_PROMPT_FAIL",
	"MOCK_NOTICE",
	"MOCK_VENDOR_STEER",
];

async function startMockSession(dialect: AcpDialect, env: Record<string, string> = {}): Promise<MockSession> {
	const dir = mkdtempSync(path.join(tmpdir(), "acp-kimi-refresh-"));
	const bin = path.join(dir, "kimi");
	const logFile = path.join(dir, "frames.jsonl");
	writeFileSync(bin, KIMI_MOCK);
	chmodSync(bin, 0o755);
	writeFileSync(logFile, "");

	const savedPath = process.env.PATH;
	const savedEnv = new Map<string, string | undefined>(MOCK_ENV_KEYS.map((k) => [k, process.env[k]]));
	process.env.PATH = `${dir}${path.delimiter}${savedPath ?? ""}`;
	for (const k of MOCK_ENV_KEYS) delete process.env[k];
	process.env.REFRESH_MOCK_LOG = logFile;
	Object.assign(process.env, env);

	const driver = new AcpDriver(dialect);
	const events: AgentEvent[] = [];
	const outcomes: TurnOutcome[] = [];
	driver.onEvent((e) => events.push(e));
	let resolveTurn!: (outcome: TurnOutcome) => void;
	const turnDone = new Promise<TurnOutcome>((resolve) => {
		resolveTurn = resolve;
	});
	driver.onTurnEnd((outcome) => {
		outcomes.push(outcome);
		resolveTurn(outcome);
	});

	await driver.start({ task: "do the work", cwd: dir, mode: "yolo" });

	return {
		driver,
		events,
		outcomes,
		turnDone,
		logFile,
		readLog() {
			return readFileSync(logFile, "utf8")
				.trim()
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line))
				.filter((entry) => entry.kind === "request");
		},
		async waitForLog(predicate, label) {
			const deadline = Date.now() + 3_000;
			for (;;) {
				let log: Array<{ method: string; params: any }> = [];
				try {
					log = (this as MockSession).readLog();
				} catch {
					log = [];
				}
				if (predicate(log)) return;
				if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
				await new Promise((resolve) => setTimeout(resolve, 15));
			}
		},
		cleanup() {
			driver.kill();
			process.env.PATH = savedPath;
			for (const [k, v] of savedEnv) {
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			}
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

test("steerExtension advertised: steerUnavailableReason undefined, steer injects without a second prompt, turn settles done", async () => {
	const session = await startMockSession(steerExtensionDialect(), { MOCK_KIMI_STEER: "1" });
	try {
		assert.equal(session.driver.steerUnavailableReason, undefined);
		assert.equal(session.driver.currentModel, "kimi-for-coding");

		const result = await session.driver.steer("use typescript");
		assert.equal(result.accepted, true);
		assert.match((result as { note?: string }).note ?? "", /injected/);
		// Original prompt is still pending right after steer resolves.
		assert.equal(session.outcomes.length, 0);
		assert.equal(session.driver.steerUnavailableReason, undefined);
		assert.equal(session.driver.currentModel, "kimi-for-coding");

		const outcome = await session.turnDone;
		assert.equal(outcome.status, "done");

		const log = session.readLog();
		const steers = log.filter((entry) => entry.method === "_session/steering");
		assert.equal(steers.length, 1);
		assert.deepEqual(steers[0].params, {
			sessionId: "s1",
			prompt: [{ type: "text", text: "use typescript" }],
		});
		assert.equal(log.filter((entry) => entry.method === "session/prompt").length, 1);

		const messages = session.events.filter((e) => e.kind === "message").map((e) => e.text);
		assert.deepEqual(messages, ["initial steered"]);
	} finally {
		session.cleanup();
	}
});

test("steerExtension promptRequired: returns accepted:false with a reason mentioning turn", async () => {
	const session = await startMockSession(steerExtensionDialect(), {
		MOCK_KIMI_STEER: "1",
		MOCK_STEER_OUTCOME: "promptRequired",
	});
	try {
		const result = await session.driver.steer("too late");
		assert.equal(result.accepted, false);
		assert.match((result as { reason: string }).reason, /turn/);

		const log = session.readLog();
		assert.equal(log.filter((entry) => entry.method === "_session/steering").length, 1);
		assert.equal(log.filter((entry) => entry.method === "session/prompt").length, 1);
	} finally {
		session.cleanup();
	}
});

test("steerExtension not advertised: steerUnavailableReason set, steer refuses with zero RPC and zero extra prompt", async () => {
	const session = await startMockSession(
		steerExtensionDialect({ steerViaConcurrentPrompt: true }),
		{ MOCK_KIMI_STEER: "0" },
	);
	try {
		assert.ok(session.driver.steerUnavailableReason);
		const result = await session.driver.steer("x");
		assert.equal(result.accepted, false);
		assert.equal((result as { reason: string }).reason, KIMI_STEER_UNSUPPORTED);

		await session.waitForLog(
			(log) => log.some((entry) => entry.method === "session/prompt"),
			"initial session/prompt logged by mock child",
		);
		await new Promise((resolve) => setTimeout(resolve, 60));
		const log = session.readLog();
		assert.equal(log.filter((entry) => entry.method === "_session/steering").length, 0);
		assert.equal(log.filter((entry) => entry.method === "session/prompt").length, 1);
	} finally {
		session.cleanup();
	}
});

test("sessionNotices advertises clientCapabilities.session and maps notice updates to warning events only", async () => {
	const session = await startMockSession(steerExtensionDialect(), { MOCK_NOTICE: "1" });
	try {
		const outcome = await session.turnDone;
		assert.equal(outcome.status, "done");

		const log = session.readLog();
		const init = log.find((entry) => entry.method === "initialize");
		assert.ok(init);
		assert.deepEqual(init.params.clientCapabilities.session, { notices: {} });
		assert.deepEqual(init.params.clientCapabilities.fs, { readTextFile: false, writeTextFile: false });
		assert.equal(init.params.clientCapabilities.terminal, false);

		const warnings = session.events.filter((e) => e.kind === "warning").map((e) => e.text);
		assert.equal(warnings.length, 1);
		assert.match(warnings[0], /Retrying/);
		assert.match(warnings[0], /HTTP 429 backoff/);

		const messages = session.events.filter((e) => e.kind === "message").map((e) => e.text);
		assert.deepEqual(messages, ["real answer"]);
	} finally {
		session.cleanup();
	}

	const plain = await startMockSession(baseDialect(), { MOCK_NOTICE: "1" });
	try {
		await plain.turnDone;
		const init = plain.readLog().find((entry) => entry.method === "initialize");
		assert.ok(init);
		assert.equal(init.params.clientCapabilities.session, undefined);
		// Without sessionNotices capability notice still never pollutes the answer.
		const messages = plain.events.filter((e) => e.kind === "message").map((e) => e.text);
		assert.deepEqual(messages, ["real answer"]);
	} finally {
		plain.cleanup();
	}
});

test("prompt failure flushes partial assistant message and thought before settling failed", async () => {
	const session = await startMockSession(steerExtensionDialect(), { MOCK_PROMPT_FAIL: "1" });
	try {
		const outcome = await session.turnDone;
		assert.equal(outcome.status, "failed");
		assert.equal(session.outcomes.length, 1);

		const messageIdx = session.events.findIndex((e) => e.kind === "message" && e.text === "partial answer so far");
		assert.ok(messageIdx >= 0, `missing partial message in ${JSON.stringify(session.events)}`);
		assert.ok(session.events.some((e) => e.kind === "reasoning" && e.text === "partial thought"));
		// Only one turn end and no empty message emitted.
		assert.equal(session.events.filter((e) => e.kind === "message").length, 1);
	} finally {
		session.cleanup();
	}
});

test("dialect without steerExtension keeps steerUnavailableReason undefined and vendor steer path", async () => {
	const plain = await startMockSession(baseDialect({ steerViaConcurrentPrompt: true }));
	try {
		assert.equal(plain.driver.steerUnavailableReason, undefined);
	} finally {
		plain.cleanup();
	}

	const vendor = await startMockSession(
		baseDialect({ steerViaConcurrentPrompt: true }),
		{ MOCK_VENDOR_STEER: "1" },
	);
	try {
		assert.equal(vendor.driver.steerUnavailableReason, undefined);
		const result = await vendor.driver.steer("vendor hi");
		assert.equal(result.accepted, true);

		const log = vendor.readLog();
		assert.equal(log.filter((entry) => entry.method === "_test/steer").length, 1);
		assert.equal(log.filter((entry) => entry.method === "_session/steering").length, 0);
		assert.equal(log.filter((entry) => entry.method === "session/prompt").length, 1);
	} finally {
		vendor.cleanup();
	}
});
