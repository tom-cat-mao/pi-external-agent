/**
 * Cross-CLI model/context adaptation in persistent session drivers:
 * codex app-server, claude/qoder stream-json, and ACP (direct + mock child).
 *
 * No pi package imports and no live CLI runs. Run with:
 * `node --test test/fleet-drivers.test.ts`.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ADAPTERS, type AgentEvent } from "../src/adapters.ts";
import { CodexAppServerDriver } from "../src/drivers/codex-app-server.ts";
import { ClaudeStreamJsonDriver, QoderStreamJsonDriver } from "../src/drivers/stream-json.ts";
import { ACP_METHODS, AcpDriver, type AcpDialect, type AcpSessionConfig } from "../src/drivers/acp.ts";
import type { SessionStartInput, TurnOutcome } from "../src/drivers/base.ts";

async function waitUntil(cond: () => boolean, timeoutMs = 4_000, intervalMs = 15): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!cond()) {
		if (Date.now() > deadline) throw new Error("timed out waiting for condition");
		await new Promise((resolve) => setTimeout(resolve, intervalMs));
	}
}

// ---------------------------------------------------------------------------
// CodexAppServerDriver
// ---------------------------------------------------------------------------

test("CodexAppServerDriver tracks model and context usage without feeding meter events", () => {
	const driver = new CodexAppServerDriver();
	const events: AgentEvent[] = [];
	const outcomes: TurnOutcome[] = [];
	driver.onEvent((ev) => events.push(ev));
	driver.onTurnEnd((outcome) => outcomes.push(outcome));

	assert.equal(driver.currentModel, undefined);
	assert.equal(driver.contextWindow, undefined);
	assert.equal(driver.contextTokens, undefined);

	(driver as any).handleNotification("thread/started", { thread: { id: "t1", model: "dog/test-model" } });
	assert.equal(driver.currentModel, "dog/test-model");

	(driver as any).handleNotification("thread/tokenUsage/updated", {
		threadId: "t1",
		tokenUsage: {
			last: { totalTokens: 30051, inputTokens: 30029, outputTokens: 22 },
			modelContextWindow: 360000,
		},
	});
	assert.equal(driver.contextTokens, 30051);
	assert.equal(driver.contextWindow, 360000);
	assert.equal(events.some((ev) => ev.kind === "usage"), false);
	assert.deepEqual(events, []);

	(driver as any).markActive();
	(driver as any).handleNotification("turn/completed", { threadId: "t1", turn: { id: "turn-1", status: "completed" } });
	assert.deepEqual(outcomes, [{ status: "done" }]);

	// Settled turn ignores a second completion; interrupted and failed map cleanly.
	(driver as any).handleNotification("turn/completed", { threadId: "t1", turn: { id: "turn-1", status: "completed" } });
	assert.equal(outcomes.length, 1);

	(driver as any).markActive();
	(driver as any).handleNotification("turn/completed", { threadId: "t1", turn: { id: "turn-2", status: "interrupted" } });
	assert.equal(outcomes[1]?.status, "cancelled");

	(driver as any).markActive();
	(driver as any).handleNotification("turn/completed", {
		threadId: "t1",
		turn: { id: "turn-3", status: "failed", error: { message: "engine blew up" } },
	});
	assert.deepEqual(outcomes[2], { status: "failed", error: "engine blew up" });
});

// ---------------------------------------------------------------------------
// ClaudeStreamJsonDriver & QoderStreamJsonDriver
// ---------------------------------------------------------------------------

for (const spec of [
	{ id: "claude" as const, initModel: "claude-sonnet-x", nextModel: "claude-opus-y", Driver: ClaudeStreamJsonDriver },
	{ id: "qoder" as const, initModel: "qoder-init-m", nextModel: "qoder-next-m", Driver: QoderStreamJsonDriver },
]) {
	test(`${spec.id} stream-json driver updates model from init/assistant and contextWindow from result`, () => {
		const driver = new spec.Driver();
		const events: AgentEvent[] = [];
		const outcomes: TurnOutcome[] = [];
		driver.onEvent((ev) => events.push(ev));
		driver.onTurnEnd((outcome) => outcomes.push(outcome));

		assert.equal(driver.currentModel, undefined);
		assert.equal(driver.contextWindow, undefined);

		(driver as any).handleLine(
			JSON.stringify({
				type: "system",
				subtype: "init",
				model: spec.initModel,
				session_id: "s1",
				...(spec.id === "qoder" ? { permissionMode: "bypassPermissions" } : {}),
				qodercli_version: "1.2.7",
			}),
		);
		assert.equal(driver.currentModel, spec.initModel);

		(driver as any).handleLine(
			JSON.stringify({
				type: "assistant",
				parent_tool_use_id: null,
				message: { model: spec.nextModel, content: [{ type: "text", text: "working" }] },
			}),
		);
		assert.equal(driver.currentModel, spec.nextModel);

		// Synthetic placeholder model never overwrites a confirmed model.
		(driver as any).handleLine(
			JSON.stringify({
				type: "assistant",
				parent_tool_use_id: null,
				message: { model: "<synthetic>", content: [{ type: "text", text: "API Error: 529 overloaded" }] },
			}),
		);
		assert.equal(driver.currentModel, spec.nextModel);

		if (spec.id === "qoder") {
			(driver as any).handleLine(
				JSON.stringify({
					type: "assistant",
					parent_tool_use_id: null,
					isApiErrorMessage: true,
					message: { model: "<synthetic>", content: [{ type: "text", text: "[API Error: 500]" }] },
				}),
			);
			assert.equal(driver.currentModel, spec.nextModel);
			assert.deepEqual(outcomes, []);
		}

		const resultLine = JSON.stringify({
			type: "result",
			subtype: "success",
			result: "ok",
			modelUsage: {
				"<synthetic>": { contextWindow: 0 },
				"model-key": { contextWindow: 200000, inputTokens: 10 },
			},
			usage: { input_tokens: 5, output_tokens: 2 },
		});
		(driver as any).active = true;
		(driver as any).turnStarted = true;
		(driver as any).handleLine(resultLine);

		assert.equal(driver.contextWindow, 200000);
		assert.deepEqual(outcomes, [{ status: "done" }]);
		const parsed = ADAPTERS[spec.id].parseEvent(resultLine);
		assert.deepEqual(events, [parsed]);
		assert.deepEqual(events[0], { kind: "message", text: "ok", usage: { in: 5, out: 2 } });
	});
}

test("ClaudeStreamJsonDriver prefers exact model match in modelUsage for contextWindow", () => {
	const driver = new ClaudeStreamJsonDriver();
	(driver as any).handleLine(JSON.stringify({ type: "system", subtype: "init", model: "claude-model-a" }));
	(driver as any).handleLine(
		JSON.stringify({
			type: "result",
			subtype: "success",
			result: "ok",
			modelUsage: {
				"other-model": { contextWindow: 111111 },
				"claude-model-a": { contextWindow: 222222 },
			},
		}),
	);
	// Inactive turn: contextWindow is still captured before the active check.
	assert.equal(driver.contextWindow, 222222);
});

// ---------------------------------------------------------------------------
// AcpDriver
// ---------------------------------------------------------------------------

function minimalDialect(overrides: Partial<AcpDialect> = {}): AcpDialect {
	return {
		id: "kimi",
		baseArgv: () => [],
		steerViaConcurrentPrompt: false,
		...overrides,
	};
}

test("AcpDriver applyConfigOptions resolves advertised labels and falls back to raw currentValue", () => {
	const driver = new AcpDriver(minimalDialect());
	assert.equal(driver.currentModel, undefined);

	(driver as any).applyConfigOptions([
		{ id: "model", category: "model", currentValue: "raw-v", options: [{ value: "raw-v", name: "Pretty Model" }] },
	]);
	assert.equal(driver.currentModel, "Pretty Model");

	(driver as any).applyConfigOptions([
		{ id: "model", category: "model", currentValue: "other-raw", options: [{ value: "raw-v", name: "Pretty Model" }] },
	]);
	assert.equal(driver.currentModel, "other-raw");

	// Found via category even when id is not literally "model".
	(driver as any).applyConfigOptions([
		{ id: "model-selector", category: "model", currentValue: "cat-raw", options: [{ value: "cat-raw", name: "Category Model" }] },
	]);
	assert.equal(driver.currentModel, "Category Model");

	// Found via configId too.
	(driver as any).applyConfigOptions([
		{ configId: "model", currentValue: "cfg-raw", options: [{ value: "cfg-raw", name: "ConfigId Model" }] },
	]);
	assert.equal(driver.currentModel, "ConfigId Model");

	// Non-array input and missing currentValue are no-ops.
	(driver as any).applyConfigOptions(null);
	(driver as any).applyConfigOptions([{ id: "model", options: [] }]);
	assert.equal(driver.currentModel, "ConfigId Model");
});

test("AcpDriver config_option_update notification updates currentModel", () => {
	const driver = new AcpDriver(minimalDialect());
	(driver as any).handleNotification("session/update", {
		sessionId: "s1",
		update: {
			sessionUpdate: "config_option_update",
			configOptions: [
				{ id: "model", currentValue: "m1", options: [{ value: "m1", name: "Model One" }] },
			],
		},
	});
	assert.equal(driver.currentModel, "Model One");

	(driver as any).handleNotification("session/update", {
		sessionId: "s1",
		update: {
			sessionUpdate: "config_option_update",
			configOptions: [{ id: "model", currentValue: "raw-m2" }],
		},
	});
	assert.equal(driver.currentModel, "raw-m2");
});

test("AcpDriver usage_update sets contextTokens/contextWindow and emits exact legacy usage text", () => {
	const driver = new AcpDriver(minimalDialect());
	const events: AgentEvent[] = [];
	driver.onEvent((ev) => events.push(ev));

	(driver as any).handleNotification("session/update", {
		sessionId: "s1",
		update: { sessionUpdate: "usage_update", used: 1234, size: 8192 },
	});
	assert.equal(driver.contextTokens, 1234);
	assert.equal(driver.contextWindow, 8192);
	assert.deepEqual(events, [{ kind: "usage", text: "ctx=1234/8192" }]);

	// Committed behavior: numeric used=0 updates contextTokens and emits ctx=0/size.
	(driver as any).handleNotification("session/update", {
		sessionId: "s1",
		update: { sessionUpdate: "usage_update", used: 0, size: 8192 },
	});
	assert.equal(driver.contextTokens, 0);
	assert.deepEqual(events[1], { kind: "usage", text: "ctx=0/8192" });

	// Non-numeric used is ignored.
	(driver as any).handleNotification("session/update", {
		sessionId: "s1",
		update: { sessionUpdate: "usage_update", used: "unknown", size: 9999 },
	});
	assert.equal(driver.contextTokens, 0);
	assert.equal(events.length, 2);
});

test("AcpDriver configureSession call wrapper refreshes model label from set_config_option response", async () => {
	const driver = new AcpDriver(minimalDialect());
	(driver as any).sessionId = "s1";

	const requests: Array<{ method: string; params: unknown }> = [];
	(driver as any).request = async (method: string, params: unknown) => {
		requests.push({ method, params });
		if (method === ACP_METHODS.sessionSetConfigOption) {
			return {
				configOptions: [
					{ id: "model", currentValue: "cfg-raw", options: [{ value: "cfg-raw", name: "Configured Model" }] },
				],
			};
		}
		return {};
	};

	const configure = async (ctx: AcpSessionConfig): Promise<void> => {
		await ctx.call(ACP_METHODS.sessionSetConfigOption, { sessionId: ctx.sessionId, configId: "model", value: "cfg-raw" });
	};
	const input: SessionStartInput = { task: "t", cwd: tmpdir(), mode: "readonly" };
	await (driver as any).configureSession(configure, input, { configOptions: [] });

	assert.equal(driver.currentModel, "Configured Model");
	assert.deepEqual(requests, [
		{
			method: ACP_METHODS.sessionSetConfigOption,
			params: { sessionId: "s1", configId: "model", value: "cfg-raw" },
		},
	]);
});

const MOCK_KIMI_ACP = `#!/usr/bin/env node
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const modelOpts = (currentValue) => [{
  id: "model",
  category: "model",
  currentValue,
  options: [{ value: "raw-a", name: "Pretty A" }, { value: "raw-b", name: "Pretty B" }],
}];
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s1", configOptions: modelOpts("raw-a") } });
  } else if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: modelOpts(msg.params.value) } });
  } else if (msg.method === "session/prompt") {
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`;

test("AcpDriver full start with mock ACP child refreshes model label in configureSession before prompt", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "fleet-acp-mock-"));
	const bin = path.join(dir, "kimi");
	writeFileSync(bin, MOCK_KIMI_ACP);
	chmodSync(bin, 0o755);

	const savedPath = process.env.PATH;
	process.env.PATH = `${dir}${path.delimiter}${savedPath ?? ""}`;

	let initialLabels: unknown;
	const dialect = minimalDialect({
		acpArgv: ["acp"],
		configureSession: async (ctx) => {
			initialLabels = ctx.configOptions[0]?.currentValue;
			await ctx.call(ACP_METHODS.sessionSetConfigOption, {
				sessionId: ctx.sessionId,
				configId: "model",
				value: "raw-b",
			});
		},
	});
	const driver = new AcpDriver(dialect);
	const outcomes: TurnOutcome[] = [];
	driver.onTurnEnd((o) => outcomes.push(o));

	try {
		await driver.start({ task: "hello acp", cwd: tmpdir(), mode: "readonly" });
		await waitUntil(() => outcomes.length === 1);
		assert.equal(initialLabels, "raw-a");
		assert.equal(driver.currentModel, "Pretty B");
		assert.deepEqual(outcomes, [{ status: "done" }]);
	} finally {
		driver.kill();
		if (savedPath === undefined) delete process.env.PATH;
		else process.env.PATH = savedPath;
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			/* best-effort cleanup */
		}
	}
});
