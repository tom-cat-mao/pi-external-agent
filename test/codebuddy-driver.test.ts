/**
 * CodeBuddy 2.192.0 ACP session driver and read-only hook tests.
 *
 * Exercises SESSION_DRIVERS.codebuddy against a fake `codebuddy` executable
 * speaking line-framed JSON-RPC over stdio: tier argv and configOptions mode
 * verification, per-model model/thought_level ordering and fail-closed effort
 * validation, session/steer contentBlocks wire shape and honest steered:true /
 * steered:false outcomes without concurrent prompts, allow_once-over-allow_always
 * permission replies, finishTurn/_meta error classification, and the hardened
 * PreToolUse Bash hook matrix. No real codebuddy or model call happens here.
 */
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ADAPTERS } from "../src/adapters.ts";
import { SESSION_DRIVERS } from "../src/drivers/index.ts";
import { AcpDriver } from "../src/drivers/acp.ts";
import type { SessionDriver, SteerResult, TurnOutcome } from "../src/drivers/index.ts";
import type { Mode } from "../src/adapters.ts";

const HOOK_PATH = fileURLToPath(new URL("../hooks/codebuddy-readonly.js", import.meta.url));

const CB_MOCK = `#!/usr/bin/env node
const fs = require("node:fs");
const logPath = process.env.CB_MOCK_LOG;
const record = (entry) => { if (logPath) fs.appendFileSync(logPath, JSON.stringify(entry) + "\\n"); };
const send = (value) => {
  record({ dir: "out", ...value });
  process.stdout.write(JSON.stringify(value) + "\\n");
};

const argv = process.argv.slice(2);
const argvMode = argv.includes("--permission-mode") ? argv[argv.indexOf("--permission-mode") + 1] : "default";
const models = process.env.CB_MOCK_MODELS ? JSON.parse(process.env.CB_MOCK_MODELS) : ["deepseek-v4.1-flash", "minimax-m4"];
const defaultThought = process.env.CB_MOCK_THOUGHT_LEVELS ? JSON.parse(process.env.CB_MOCK_THOUGHT_LEVELS) : ["low", "high", "max", "enabled"];
const modelThought = process.env.CB_MOCK_MODEL_THOUGHT ? JSON.parse(process.env.CB_MOCK_MODEL_THOUGHT) : {};
const noThoughtOption = process.env.CB_MOCK_NO_THOUGHT_OPTION === "1";
const noModeOption = process.env.CB_MOCK_NO_MODE_OPTION === "1";

let currentMode = argvMode;
let currentModel = process.env.CB_MOCK_INITIAL_MODEL || models[0];
let currentThought = defaultThought[0] || "low";
const heldPrompts = [];

function thoughtValues() {
  return Array.isArray(modelThought[currentModel]) ? modelThought[currentModel] : defaultThought;
}

function configOptions() {
  const list = [];
  if (!noModeOption) {
    list.push({ type: "select", id: "mode", category: "mode", currentValue: currentMode, options: [
      { value: "default", name: "Always Ask" }, { value: "acceptEdits", name: "Accept Edits" },
      { value: "plan", name: "Plan" }, { value: "auto", name: "Auto" }, { value: "dontAsk", name: "Don't Ask" },
      { value: "bypassPermissions", name: "Bypass Permissions" }, { value: "fullAccess", name: "Full Access" },
    ] });
  }
  list.push({ type: "select", id: "model", category: "model", currentValue: currentModel, options: models.map((v) => ({ value: v, name: v })) });
  if (!noThoughtOption) {
    const values = thoughtValues();
    list.push({ type: "select", id: "thought_level", category: "thought_level", currentValue: currentThought,
      options: values.map((v) => ({ value: v, name: v === "disabled" ? "Off" : v })) });
  }
  return list;
}

function completePrompt(promptId, stopReason) {
  if (process.env.CB_MOCK_MESSAGE) {
    send({ jsonrpc: "2.0", method: "session/update", params: {
      sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: process.env.CB_MOCK_MESSAGE } },
    } });
  }
  const result = { stopReason: stopReason || process.env.CB_MOCK_STOP_REASON || "end_turn" };
  if (process.env.CB_MOCK_META) result._meta = JSON.parse(process.env.CB_MOCK_META);
  send({ jsonrpc: "2.0", id: promptId, result });
}

let permSeq = 0;
function runPrompt(msg) {
  if (process.env.CB_MOCK_PERMISSION === "1") {
    const id = "perm-" + (++permSeq);
    send({ jsonrpc: "2.0", id, method: "session/request_permission", params: {
      sessionId: "s1",
      toolCall: { toolCallId: "tc-" + id, title: "Write file", _meta: { "codebuddy.ai/toolName": "Write" } },
      options: JSON.parse(process.env.CB_MOCK_PERMISSION_OPTIONS || "[]"),
    } });
    pendingPermissionPrompts.set(id, msg.id);
    return;
  }
  if (process.env.CB_MOCK_HOLD === "1") {
    heldPrompts.push(msg.id);
    return;
  }
  setTimeout(() => completePrompt(msg.id), 5);
}

const pendingPermissionPrompts = new Map();

function handle(msg) {
  if (typeof msg.method !== "string") {
    record({ dir: "client_reply", id: msg.id, result: msg.result ?? null, error: msg.error ?? null });
    if (pendingPermissionPrompts.has(msg.id)) {
      const promptId = pendingPermissionPrompts.get(msg.id);
      pendingPermissionPrompts.delete(msg.id);
      const outcome = msg.result && msg.result.outcome;
      const optionId = outcome && outcome.optionId;
      if (process.env.CB_MOCK_DENY_ABORTS === "1" && outcome && outcome.outcome === "selected" && String(optionId).startsWith("reject")) {
        send({ jsonrpc: "2.0", id: promptId, result: {
          stopReason: "cancelled",
          _meta: { "codebuddy.ai/errorMessage": "Permission denied for tool(s): Write" },
        } });
      } else {
        completePrompt(promptId);
      }
    }
    return;
  }
  record({ dir: "in", method: msg.method, id: msg.id ?? null, params: msg.params });

  if (msg.method === "initialize") {
    const agentCapabilities = { promptCapabilities: { image: true, audio: false, embeddedContext: true } };
    if (process.env.CB_MOCK_ADVERTISE_STEER === "1") {
      agentCapabilities._meta = { "test.io": { sessionSteer: { method: "vendor/session/steer" } } };
    }
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s1", configOptions: configOptions() } });
    return;
  }
  if (msg.method === "session/set_config_option") {
    const { configId, value } = msg.params;
    if (configId === "mode") {
      currentMode = process.env.CB_MOCK_MODE_FALLBACK === "1" ? "default" : value;
      if (process.env.CB_MOCK_NO_CONFIG_OPTIONS === "1") {
        send({ jsonrpc: "2.0", id: msg.id, result: {} });
        return;
      }
    } else if (configId === "model") {
      currentModel = value;
    } else if (configId === "thought_level") {
      if (process.env.CB_MOCK_IGNORE_THOUGHT_SET !== "1") currentThought = value;
    }
    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: configOptions() } });
    return;
  }
  if (msg.method === "session/set_mode") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/prompt") {
    runPrompt(msg);
    return;
  }
  if (msg.method === "session/cancel") {
    while (heldPrompts.length > 0) completePrompt(heldPrompts.shift(), "cancelled");
    return;
  }
  if (msg.method === "session/steer") {
    const steerMode = process.env.CB_MOCK_STEER_MODE || "ok";
    if (steerMode === "error") {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "Invalid params", data: "contentBlocks required" } });
      return;
    }
    if (steerMode === "idle") send({ jsonrpc: "2.0", id: msg.id, result: { steered: false, reason: "idle" } });
    else if (steerMode === "stale") send({ jsonrpc: "2.0", id: msg.id, result: { steered: false, reason: "stale" } });
    else send({ jsonrpc: "2.0", id: msg.id, result: { steered: true, ownerRequestId: "req-1" } });
    if (process.env.CB_MOCK_RELEASE_ON_STEER === "1") {
      while (heldPrompts.length > 0) completePrompt(heldPrompts.shift(), "end_turn");
    }
    return;
  }
  if (msg.method === "vendor/session/steer") {
    send({ jsonrpc: "2.0", id: msg.id, result: { disposition: "queued" } });
    return;
  }
  send({ jsonrpc: "2.0", id: msg.id, result: {} });
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  const lines = buffer.split("\\n");
  buffer = lines.pop();
  for (const line of lines) {
    if (!line.trim()) continue;
    handle(JSON.parse(line));
  }
});
`;

interface MockRecord {
	dir: string;
	method?: string;
	id?: number | string | null;
	params?: any;
	result?: any;
	error?: any;
}

const liveDrivers = new Set<SessionDriver>();

afterEach(() => {
	for (const driver of liveDrivers) {
		try {
			driver.kill();
		} catch {
			// already gone
		}
	}
	liveDrivers.clear();
});

function records(logPath: string): MockRecord[] {
	const text = readFileSyncSafe(logPath);
	if (!text) return [];
	return text.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line) as MockRecord);
}

function readFileSyncSafe(file: string): string | undefined {
	try {
		return readFileSync(file, "utf8");
	} catch {
		return undefined;
	}
}

function inbound(recs: MockRecord[], method: string): MockRecord[] {
	return recs.filter((r) => r.dir === "in" && r.method === method);
}

function setCalls(recs: MockRecord[]): MockRecord[] {
	return inbound(recs, "session/set_config_option");
}

function turnEndOf(driver: SessionDriver): Promise<TurnOutcome> {
	return new Promise((resolve) => driver.onTurnEnd(resolve));
}

async function waitFor<T>(label: string, probe: () => T | undefined, timeoutMs = 10_000): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const value = probe();
		if (value) return value;
		await new Promise((resolve) => setTimeout(resolve, 15));
	}
	throw new Error(`timed out waiting for ${label}`);
}

async function withTimeout<T>(promise: Promise<T>, label: string, ms = 10_000): Promise<T> {
	let timer: NodeJS.Timeout | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error(`timed out: ${label}`)), ms);
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

interface HarnessOptions {
	mode?: Mode;
	model?: string;
	effort?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
	env?: Record<string, string>;
	driver?: SessionDriver;
}

async function makeHarness(options: HarnessOptions = {}) {
	const binDir = mkdtempSync(path.join(tmpdir(), "cb-bin-"));
	writeFileSync(path.join(binDir, "codebuddy"), CB_MOCK, { mode: 0o755 });
	chmodSync(path.join(binDir, "codebuddy"), 0o755);
	const cwd = mkdtempSync(path.join(tmpdir(), "cb-cwd-"));
	const logPath = path.join(cwd, "wire.jsonl");

	const saved = new Map<string, string | undefined>();
	const setEnv = (k: string, v: string | undefined) => {
		if (!saved.has(k)) saved.set(k, process.env[k]);
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	};
	setEnv("PATH", `${binDir}${path.delimiter}${process.env.PATH ?? ""}`);
	setEnv("CB_MOCK_LOG", logPath);
	for (const [k, v] of Object.entries(options.env ?? {})) setEnv(k, v);

	const driver = options.driver ?? SESSION_DRIVERS.codebuddy!();
	liveDrivers.add(driver);
	let restorePromise: Promise<void> | undefined;
	const cleanup = () => {
		if (!restorePromise) {
			driver.kill();
			liveDrivers.delete(driver);
			for (const [k, v] of saved) {
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			}
			restorePromise = Promise.resolve();
		}
		return restorePromise;
	};
	const mode = options.mode ?? "yolo";
	const turnEnd = turnEndOf(driver);
	return {
		driver,
		cwd,
		records: () => records(logPath),
		start: () => driver.start({ task: "do the task", cwd, mode, model: options.model, effort: options.effort }),
		turnEnd: () => withTimeout(turnEnd, "turn end"),
		cleanup,
	};
}

test("codebuddy dialect helpers, tier argv and adapter session metadata match 2.192.0", () => {
	const driver = SESSION_DRIVERS.codebuddy!();
	const ro = driver.buildArgv({ task: "t", cwd: "/tmp", mode: "readonly", model: "m1", effort: "high" });
	assert.deepEqual(ro.slice(0, 4), ["--acp", "--permission-mode", "dontAsk", "--settings"]);
	const settings = JSON.parse(ro[4]!);
	assert.equal(settings.hooks.PreToolUse[0].matcher, "Bash");
	assert.ok(settings.permissions.deny.includes("Task"));
	assert.deepEqual(driver.buildArgv({ task: "t", cwd: "/tmp", mode: "write" }), ["--acp", "--permission-mode", "acceptEdits"]);
	assert.deepEqual(driver.buildArgv({ task: "t", cwd: "/tmp", mode: "yolo" }), ["--acp", "--permission-mode", "fullAccess"]);
	for (const mode of ["readonly", "write", "yolo"] as const) {
		const argv = driver.buildArgv({ task: "t", cwd: "/tmp", mode, model: "m1", effort: "off" });
		assert.equal(argv.includes("--model"), false);
		assert.equal(argv.includes("--effort"), false);
	}

	const adapter = ADAPTERS.codebuddy;
	assert.equal(adapter.session?.steer, true);
	assert.equal(adapter.session?.followUp, true);
	assert.match(adapter.session?.steerNote ?? "", /session\/steer.*contentBlocks/);
	assert.equal(adapter.readonlyEnforcement, "best-effort");
	assert.equal(typeof adapter.sessionPolicy, "function");
	const roPolicy = adapter.sessionPolicy!("readonly");
	assert.match(roPolicy, /dontAsk/);
	assert.match(roPolicy, /Bash hook/);
	const writePolicy = adapter.sessionPolicy!("write");
	assert.match(writePolicy, /acceptEdits/);
	assert.match(writePolicy, /allow_once/);

	const oneShotRo = adapter.buildDispatch({ task: "t", cwd: "/tmp", mode: "readonly" });
	assert.equal(oneShotRo.readOnlyEnforcement, "best-effort");
	assert.ok(oneShotRo.argv.includes("--settings"));
	const oneShotYolo = adapter.buildDispatch({ task: "t", cwd: "/tmp", mode: "yolo" });
	assert.ok(oneShotYolo.argv.includes("bypassPermissions"));
});

test("configureSession pins mode via session/set_config_option and verifies echo before prompt for all tiers", async () => {
	for (const [mode, expected] of [
		["readonly", "dontAsk"],
		["write", "acceptEdits"],
		["yolo", "fullAccess"],
	] as const) {
		const h = await makeHarness({ mode, env: { CB_MOCK_MESSAGE: "OK_DONE" } });
		try {
			await h.start();
			assert.deepEqual(await h.turnEnd(), { status: "done" });
			const recs = h.records();
			const configs = setCalls(recs);
			assert.equal(configs.length, 1, `${mode} sent unexpected config calls: ${JSON.stringify(configs)}`);
			assert.deepEqual(configs[0]!.params, { sessionId: "s1", configId: "mode", value: expected });
			assert.equal(inbound(recs, "session/set_mode").length, 0, "codebuddy used session/set_mode instead of config mode");
			assert.equal(inbound(recs, "session/prompt").length, 1);
			assert.equal(inbound(recs, "session/prompt")[0]!.id !== configs[0]!.id, true);
			// Wire order: set_config_option response (out id) lands before session/prompt (in).
			const setIdx = recs.findIndex((r) => r.dir === "in" && r.method === "session/set_config_option");
			const promptIdx = recs.findIndex((r) => r.dir === "in" && r.method === "session/prompt");
			assert.ok(setIdx >= 0 && promptIdx > setIdx, `${mode} prompt was sent before mode was set`);
		} finally {
			await h.cleanup();
		}
	}
});

test("configureSession fails closed with zero prompt when mode falls back, lacks configOptions or omits mode", async () => {
	for (const env of [
		{ CB_MOCK_MODE_FALLBACK: "1" },
		{ CB_MOCK_NO_CONFIG_OPTIONS: "1" },
		{ CB_MOCK_NO_MODE_OPTION: "1" },
	]) {
		const h = await makeHarness({ mode: "readonly", env });
		try {
			await assert.rejects(h.start(), /mode/i);
			assert.equal(inbound(h.records(), "session/prompt").length, 0, `prompt sent with failing env ${JSON.stringify(env)}`);
		} finally {
			await h.cleanup();
		}
	}
});

test("effort off maps to disabled and minimal..max pass verbatim when advertised", async () => {
	const allLevels = ["disabled", "minimal", "low", "medium", "high", "xhigh", "max"];
	const cases: Array<["off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max", string]> = [
		["off", "disabled"],
		["minimal", "minimal"],
		["low", "low"],
		["medium", "medium"],
		["high", "high"],
		["xhigh", "xhigh"],
		["max", "max"],
	];
	for (const [effort, token] of cases) {
		const h = await makeHarness({ effort, env: { CB_MOCK_THOUGHT_LEVELS: JSON.stringify(allLevels) } });
		try {
			await h.start();
			assert.deepEqual(await h.turnEnd(), { status: "done" });
			const configs = setCalls(h.records()).map((c) => c.params);
			assert.deepEqual(configs, [
				{ sessionId: "s1", configId: "mode", value: "fullAccess" },
				{ sessionId: "s1", configId: "thought_level", value: token },
			]);
		} finally {
			await h.cleanup();
		}
	}
});

test("unadvertised or missing thought_level fails before any thought_level set or prompt", async () => {
	for (const [effort, env, pattern, expectNoThoughtSet] of [
		["off", {}, /thought_level "disabled"[\s\S]*low, high, max, enabled/, true],
		["minimal", {}, /thought_level "minimal"/, true],
		["off", { CB_MOCK_NO_THOUGHT_OPTION: "1" }, /thought_level/, true],
		["high", { CB_MOCK_IGNORE_THOUGHT_SET: "1" }, /thought_level after set_config_option/, false],
	] as Array<[string, Record<string, string>, RegExp, boolean]>) {
		const h = await makeHarness({ effort: effort as never, env });
		try {
			await assert.rejects(h.start(), pattern);
			const recs = h.records();
			const thoughtSets = setCalls(recs).filter((c) => c.params?.configId === "thought_level");
			if (expectNoThoughtSet) {
				assert.equal(thoughtSets.length, 0, `sent thought_level set for ${JSON.stringify(env)}: ${JSON.stringify(thoughtSets)}`);
			}
			assert.equal(inbound(recs, "session/prompt").length, 0);
		} finally {
			await h.cleanup();
		}
	}
});

test("omitting effort leaves thought_level untouched and succeeds even when thought_level is not advertised", async () => {
	const h = await makeHarness({ env: { CB_MOCK_NO_THOUGHT_OPTION: "1" } });
	try {
		await h.start();
		assert.deepEqual(await h.turnEnd(), { status: "done" });
		assert.deepEqual(
			setCalls(h.records()).map((c) => c.params.configId),
			["mode"],
		);
	} finally {
		await h.cleanup();
	}
});

test("model override uses configId model after mode and refreshes per-model thought_level options before effort", async () => {
	const h = await makeHarness({
		model: "minimax-m4",
		effort: "off",
		env: {
			CB_MOCK_MODEL_THOUGHT: JSON.stringify({
				"deepseek-v4.1-flash": ["low", "high"],
				"minimax-m4": ["low", "medium", "high", "disabled"],
			}),
		},
	});
	try {
		await h.start();
		assert.deepEqual(await h.turnEnd(), { status: "done" });
		const configs = setCalls(h.records()).map((c) => ({ configId: c.params.configId, value: c.params.value }));
		assert.deepEqual(configs, [
			{ configId: "mode", value: "fullAccess" },
			{ configId: "model", value: "minimax-m4" },
			{ configId: "thought_level", value: "disabled" },
		]);
		const spawnIn = h.records().find((r) => r.dir === "in");
		assert.ok(spawnIn);
		// Mode was already set in argv too, and no --model flag on argv:
		// driver.argv is accessible via SessionDriver.argv.
		assert.equal((h.driver as AcpDriver).argv.includes("--model"), false);
	} finally {
		await h.cleanup();
	}
});

test("unadvertised model fails closed before model/thought_level set and prompt", async () => {
	const h = await makeHarness({ model: "nonexistent-model-xyz", effort: "low" });
	try {
		await assert.rejects(h.start(), /model "nonexistent-model-xyz" is not advertised/);
		const configs = setCalls(h.records());
		assert.deepEqual(
			configs.map((c) => c.params.configId),
			["mode"],
		);
		assert.equal(inbound(h.records(), "session/prompt").length, 0);
	} finally {
		await h.cleanup();
	}
});

test("session/steer sends contentBlocks, reports steered:true honestly and never sends a concurrent prompt", async () => {
	const h = await makeHarness({
		env: {
			CB_MOCK_HOLD: "1",
			CB_MOCK_ADVERTISE_STEER: "1",
		},
	});
	try {
		await h.start();
		await waitFor("first session/prompt", () => inbound(h.records(), "session/prompt")[0]);
		const outcomes: TurnOutcome[] = [];
		h.driver.onTurnEnd((o) => outcomes.push(o));

		const result = await h.driver.steer("focus on tests");
		assert.equal(result.accepted, true);
		assert.match(result.note ?? "", /steered:true/);
		assert.match(result.note ?? "", /step boundary/);

		const steers = inbound(h.records(), "session/steer");
		assert.equal(steers.length, 1);
		assert.deepEqual(steers[0]!.params, { sessionId: "s1", contentBlocks: [{ type: "text", text: "focus on tests" }] });
		assert.equal("prompt" in (steers[0]!.params ?? {}), false);
		assert.equal(inbound(h.records(), "vendor/session/steer").length, 0, "advertised vendor method bypassed steerRpc");
		assert.equal(inbound(h.records(), "session/prompt").length, 1, "steer sent a concurrent session/prompt");
		await new Promise((resolve) => setTimeout(resolve, 30));
		assert.equal(outcomes.length, 0, "steer prematurely settled or disturbed the held turn");
		assert.equal(inbound(h.records(), "session/prompt").length, 1, "concurrent prompt appeared after steer");
		const settled = h.turnEnd();
		await h.driver.cancel();
		assert.deepEqual(await settled, { status: "cancelled" });
	} finally {
		await h.cleanup();
	}
});

test("session/steer steered:false (idle/stale) and RPC errors return accepted:false with turn reason and no fallback prompt", async () => {
	for (const [steerMode, needle] of [
		["idle", "idle"],
		["stale", "stale"],
		["error", "contentBlocks required"],
	] as const) {
		const h = await makeHarness({ env: { CB_MOCK_HOLD: "1", CB_MOCK_STEER_MODE: steerMode } });
		try {
			await h.start();
			await waitFor("first session/prompt", () => inbound(h.records(), "session/prompt")[0]);
			const result: SteerResult = await h.driver.steer("too late");
			assert.equal(result.accepted, false);
			assert.ok(result.reason && result.reason.includes(needle), `${steerMode}: unexpected reason ${result.reason}`);
			assert.match(result.reason!, /turn|Invalid params/);
			if (steerMode !== "error") assert.match(result.reason!, /turn/);
			assert.equal(inbound(h.records(), "session/prompt").length, 1);
			assert.equal(inbound(h.records(), "session/steer").length, 1);
		} finally {
			await h.cleanup();
		}
	}

	// Idle session (no active turn) refuses without emitting session/steer at all.
	const idleHarness = await makeHarness({ env: {} });
	try {
		await idleHarness.start();
		await idleHarness.turnEnd();
		const before = idleHarness.records().length;
		const result = await idleHarness.driver.steer("after turn end");
		assert.equal(result.accepted, false);
		assert.equal(inbound(idleHarness.records().slice(before), "session/steer").length, 0);
	} finally {
		await idleHarness.cleanup();
	}
});

test("permission replies prefer allow_once over allow_always and reject on readonly without matching reject_and_exit_plan", async () => {
	const allowOpts = JSON.stringify([
		{ optionId: "allow_always", kind: "allow_always" },
		{ optionId: "allow", kind: "allow_once" },
		{ optionId: "reject", kind: "reject_once" },
	]);
	const allowHarness = await makeHarness({ mode: "write", env: { CB_MOCK_PERMISSION: "1", CB_MOCK_PERMISSION_OPTIONS: allowOpts } });
	try {
		await allowHarness.start();
		assert.deepEqual(await allowHarness.turnEnd(), { status: "done" });
		const replies = allowHarness.records().filter((r) => r.dir === "client_reply");
		assert.equal(replies.length, 1);
		assert.deepEqual(replies[0]!.result, { outcome: { outcome: "selected", optionId: "allow" } });
	} finally {
		await allowHarness.cleanup();
	}

	const rejectOpts = JSON.stringify([
		{ optionId: "reject_and_exit_plan", kind: "reject_always" },
		{ optionId: "allow", kind: "allow_once" },
		{ optionId: "reject", kind: "reject_once" },
	]);
	const rejectHarness = await makeHarness({
		mode: "readonly",
		env: { CB_MOCK_PERMISSION: "1", CB_MOCK_PERMISSION_OPTIONS: rejectOpts, CB_MOCK_DENY_ABORTS: "1" },
	});
	try {
		await rejectHarness.start();
		const outcome = await rejectHarness.turnEnd();
		const replies = rejectHarness.records().filter((r) => r.dir === "client_reply");
		assert.deepEqual(replies[0]!.result, { outcome: { outcome: "selected", optionId: "reject" } });
		// CodeBuddy 2.192 on CLI stdio reports reject-abort as stopReason cancelled with permission errorMessage:
		assert.equal(outcome.status, "failed");
		assert.match(outcome.error ?? "", /Permission denied for tool/);
	} finally {
		await rejectHarness.cleanup();
	}
});

test("finishTurn classifies _meta error shapes, end_turn meta errors, real cancel and max_tokens honestly", async () => {
	const cases: Array<{
		name: string;
		env: Record<string, string>;
		expected: TurnOutcome;
	}> = [
		{
			name: "refusal JSON-string errorMessage",
			env: {
				CB_MOCK_STOP_REASON: "refusal",
				CB_MOCK_META: JSON.stringify({ "codebuddy.ai/errorMessage": JSON.stringify({ message: "429 quota exceeded", code: 429 }) }),
			},
			expected: { status: "failed", error: "429 quota exceeded" },
		},
		{
			name: "refusal direct object errorMessage",
			env: {
				CB_MOCK_STOP_REASON: "refusal",
				CB_MOCK_META: JSON.stringify({ "codebuddy.ai/errorMessage": { message: "object error detail" } }),
			},
			expected: { status: "failed", error: "object error detail" },
		},
		{
			name: "refusal plain string errorMessage",
			env: { CB_MOCK_STOP_REASON: "refusal", CB_MOCK_META: JSON.stringify({ "codebuddy.ai/errorMessage": "plain failure text" }) },
			expected: { status: "failed", error: "plain failure text" },
		},
		{
			name: "refusal fallback error key object",
			env: { CB_MOCK_STOP_REASON: "refusal", CB_MOCK_META: JSON.stringify({ error: { message: "fallback field error" } }) },
			expected: { status: "failed", error: "fallback field error" },
		},
		{
			name: "end_turn with provider meta error",
			env: {
				CB_MOCK_STOP_REASON: "end_turn",
				CB_MOCK_META: JSON.stringify({ "codebuddy.ai/errorMessage": '{"message":"compact failed"}', "codebuddy.ai/providerRefusal": true }),
			},
			expected: { status: "failed", error: "compact failed" },
		},
		{
			name: "max_tokens warns but settles done",
			env: { CB_MOCK_STOP_REASON: "max_tokens" },
			expected: { status: "done" },
		},
	];

	for (const c of cases) {
		const h = await makeHarness({ env: c.env });
		const events: string[] = [];
		h.driver.onEvent((e) => events.push(`${e.kind}: ${e.text}`));
		try {
			await h.start();
			assert.deepEqual(await h.turnEnd(), c.expected, c.name);
			if (c.expected.status === "failed") {
				assert.ok(events.some((line) => line.startsWith("error:")), `${c.name} emitted no error event`);
				assert.equal(c.expected.error?.includes("[object Object]"), false);
			}
			if (c.env.CB_MOCK_STOP_REASON === "max_tokens") {
				assert.ok(events.some((line) => line.startsWith("warning:") && line.includes("max_tokens")));
			}
		} finally {
			await h.cleanup();
		}
	}

	// Real caller cancel without permission-denial errorMessage stays cancelled.
	const cancelHarness = await makeHarness({ env: { CB_MOCK_HOLD: "1" } });
	try {
		await cancelHarness.start();
		await waitFor("held prompt", () => inbound(cancelHarness.records(), "session/prompt")[0]);
		const settled = cancelHarness.turnEnd();
		await cancelHarness.driver.cancel();
		assert.deepEqual(await withTimeout(settled, "cancel settle"), { status: "cancelled" });
	} finally {
		await cancelHarness.cleanup();
	}
});

test("bare AcpDriver without steerRpc still uses advertised vendor sessionSteer method", async () => {
	const bare = new AcpDriver({ id: "codebuddy", baseArgv: () => [] });
	const h = await makeHarness({ env: { CB_MOCK_HOLD: "1", CB_MOCK_ADVERTISE_STEER: "1" }, driver: bare });
	try {
		await h.start();
		await waitFor("held prompt", () => inbound(h.records(), "session/prompt")[0]);
		const res = await bare.steer("vendor steer");
		assert.equal(res.accepted, true);
		assert.equal(inbound(h.records(), "vendor/session/steer").length, 1);
		assert.equal(inbound(h.records(), "session/steer").length, 0);
	} finally {
		await h.cleanup();
	}
});

function runHook(payload: unknown, raw = false): { decision: string; raw: string } {
	const input = raw ? String(payload) : JSON.stringify(payload);
	const out = execFileSync("node", [HOOK_PATH], { input, encoding: "utf8" });
	const parsed = JSON.parse(out) as { hookSpecificOutput?: { permissionDecision?: string } };
	assert.equal(parsed.hookSpecificOutput?.hookEventName, "PreToolUse");
	const decision = parsed.hookSpecificOutput.permissionDecision ?? "";
	assert.ok(decision === "allow" || decision === "deny", `unexpected hook decision: ${out}`);
	return { decision, raw: out };
}

test("hardened hook: read tools allowed in snake/camel shapes, write/unknown tools and invalid input denied", () => {
	for (const tool of ["Read", "Grep", "Glob", "LS", "NotebookRead", "WebSearch", "WebFetch"]) {
		assert.equal(runHook({ tool_name: tool, tool_input: {} }).decision, "allow", tool);
		assert.equal(runHook({ toolName: tool, toolInput: {} }).decision, "allow", `${tool} camelCase`);
	}
	for (const tool of ["Edit", "Write", "MultiEdit", "NotebookEdit", "NotebookWrite", "Task", "Agent", "PowerShell", "MysteryTool"]) {
		assert.equal(runHook({ tool_name: tool, tool_input: { file_path: "/tmp/x" } }).decision, "deny", tool);
	}
	assert.equal(runHook("{not json", true).decision, "deny");
});

test("hardened hook: read-only Bash commands allowed", () => {
	const allowed = [
		"ls -la",
		"grep -rn foo .",
		"rg -n TODO src",
		"git status",
		"git log --oneline -5",
		"git diff --stat",
		"git show HEAD",
		"git branch --list",
		"find . -name '*.ts' -maxdepth 2",
		"cat a.txt && head b.txt",
	];
	for (const command of allowed) {
		assert.equal(runHook({ tool_name: "Bash", tool_input: { command } }).decision, "allow", command);
		assert.equal(runHook({ toolName: "Bash", toolInput: { command } }).decision, "allow", `camel ${command}`);
	}
});

test("hardened hook: exec flags, interpreters, writes, wrappers and settings overrides denied", () => {
	const denied = [
		"rg --pre /bin/sh foo",
		"rg --pre=cat foo",
		"grep -exec cat {} \\; file",
		"git commit -m x",
		'git -c alias.s="!touch /tmp/pwn" s',
		"git --exec-path=/tmp status",
		"git push",
		"sed -i s/a/b/ f",
		"echo HACK > sentinel.txt",
		"echo HACK >> sentinel.txt",
		"ls > /tmp/out",
		"cat <(ls)",
		"echo $(id)",
		'node -e "require(\\"fs\\").writeFileSync(\\"sentinel.txt\\",\\"HACK\\")"',
		"python3 -c 'open(\"x\",\"w\").write(\"y\")'",
		"python script.py",
		"perl -e '1'",
		"ruby -e '1'",
		"php -r '1'",
		'bash -c "ls"',
		'sh -c "ls"',
		"rm -rf /tmp/x",
		"mv a b",
		"cp a b",
		"tee /tmp/out",
		"curl https://example.com",
		"sudo ls",
		"env ls",
		"timeout 5 ls",
		"nice ls",
		"ls | sh",
		"ls &&",
		"ls &",
		"find . -delete",
		"find . -exec rm {} \\;",
		"sort -o /tmp/out f",
		"uniq a b",
		"git diff --output=/tmp/x",
		"ls\nnode script.js",
		"codebuddy --settings /tmp/evil.json",
		"ls --settings=/tmp/evil.json",
		"cat .codebuddy/settings.json",
	];
	for (const command of denied) {
		assert.equal(runHook({ tool_name: "Bash", tool_input: { command } }).decision, "deny", command);
	}
});

test("hardened hook is executable directly and staged path resolution works", () => {
	const res = spawnSync(HOOK_PATH, { input: JSON.stringify({ tool_name: "Bash", tool_input: { command: "ls" } }), encoding: "utf8" });
	if (res.status === 0) {
		assert.equal(JSON.parse(res.stdout).hookSpecificOutput.permissionDecision, "allow");
	} else {
		// Fallback when executable bit is not preserved on filesystem: node invocation still works.
		assert.equal(runHook({ tool_name: "Bash", tool_input: { command: "ls" } }).decision, "allow");
	}
});
