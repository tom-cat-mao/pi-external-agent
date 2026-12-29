import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ADAPTERS, CODEX_SUPPORTED_EFFORTS, codexEffortToken, codexSandboxMode } from "../src/adapters.ts";
import { CodexAppServerDriver } from "../src/drivers/codex-app-server.ts";

test("codex 0.180 effort tokens and sandbox modes are validated and mapped", () => {
	assert.deepEqual([...CODEX_SUPPORTED_EFFORTS], ["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
	assert.deepEqual(ADAPTERS.codex.supportedEfforts, [...CODEX_SUPPORTED_EFFORTS]);
	for (const level of CODEX_SUPPORTED_EFFORTS) {
		assert.equal(codexEffortToken(level), level === "off" ? "none" : level);
	}
	assert.throws(() => codexEffortToken("bogus" as never), /unsupported reasoning effort/);

	assert.equal(codexSandboxMode("readonly"), "read-only");
	assert.equal(codexSandboxMode("write"), "workspace-write");
	assert.equal(codexSandboxMode("yolo"), "danger-full-access");
	assert.throws(() => codexSandboxMode("bogus" as never), /unsupported mode/);

	for (const level of CODEX_SUPPORTED_EFFORTS) {
		const d = ADAPTERS.codex.buildDispatch({ task: "t", cwd: "/tmp", mode: "readonly", effort: level });
		assert.deepEqual(d.argv.slice(d.argv.indexOf("--effort"), d.argv.indexOf("--effort") + 2), ["--effort", level === "off" ? "none" : level]);
		assert.equal(d.argv.includes("-c"), false);
		assert.ok(d.argv.includes("read-only"));
	}
});

test("parseCodexLine maps 0.180 exec JSONL items once and classifies errors by severity", () => {
	const parse = (obj: unknown) => ADAPTERS.codex.parseEvent(JSON.stringify(obj));

	assert.deepEqual(parse({ type: "item.started", item: { type: "agent_message", text: "hi" } }), null);
	assert.deepEqual(parse({ type: "item.completed", item: { type: "agent_message", text: "hi" } }), { kind: "message", text: "hi" });
	assert.deepEqual(parse({ type: "item.completed", item: { type: "reasoning", text: "think" } }), { kind: "reasoning", text: "think" });
	assert.deepEqual(parse({ type: "item.started", item: { type: "command_execution", command: "ls" } }), { kind: "tool", text: "$ ls" });
	assert.equal(parse({ type: "item.completed", item: { type: "command_execution", command: "ls" } }), null);
	assert.deepEqual(
		parse({ type: "item.started", item: { type: "file_change", changes: [{ path: "a.ts" }, { path: "b.ts" }] } }),
		{ kind: "tool", text: "edit a.ts, b.ts" },
	);
	assert.equal(parse({ type: "item.completed", item: { type: "file_change", changes: [{ path: "a.ts" }] } }), null);
	assert.equal(parse({ type: "item.completed", item: { type: "patch_apply", path: "a.ts" } }), null);

	assert.deepEqual(parse({ type: "turn.failed", error: { message: "boom" } }), { kind: "error", text: "boom" });
	assert.deepEqual(parse({ type: "error", message: "stream broke" }), { kind: "error", text: "stream broke" });
	assert.deepEqual(
		parse({ type: "item.completed", item: { type: "error", message: "warned", severity: "warning" } }),
		{ kind: "warning", text: "warned" },
	);
	assert.deepEqual(
		parse({ type: "item.completed", item: { type: "error", message: "fatal item" } }),
		{ kind: "error", text: "fatal item" },
	);
});

test("CodexAppServerDriver item/error/warning mapping and thread filtering match 0.180 schema", () => {
	const driver = new CodexAppServerDriver();
	const events: any[] = [];
	driver.onEvent((ev) => events.push(ev));
	(driver as any).threadId = "t1";

	(driver as any).handleNotification("item/completed", { item: { type: "reasoning", summary: ["s1", "s2"], content: ["c1"] } });
	assert.equal(events[0].kind, "reasoning");
	assert.equal(events[0].text, "s1\ns2\nc1");
	(driver as any).handleNotification("item/completed", { item: { type: "reasoning", summary: [], content: [] } });
	(driver as any).handleNotification("item/completed", { item: { type: "fileChange", changes: [{ path: "x.ts" }, { path: "y.ts" }] } });
	assert.deepEqual(events[1], { kind: "tool", text: "edit x.ts, y.ts" });
	(driver as any).handleNotification("item/completed", { item: { type: "patchApply", path: "x.ts" } });
	(driver as any).handleNotification("item/completed", { item: { type: "error", message: "nope" } });

	(driver as any).handleNotification("error", { threadId: "other-thread", error: { message: "other" }, willRetry: false });
	assert.equal(events.length, 2);
	(driver as any).handleNotification("error", { threadId: "t1", error: { message: "retrying stream" }, willRetry: true });
	assert.deepEqual(events[2], { kind: "warning", text: "retrying stream" });
	(driver as any).handleNotification("error", { threadId: "t1", error: { message: "permanent" }, willRetry: false });
	assert.deepEqual(events[3], { kind: "error", text: "permanent" });
	(driver as any).handleNotification("warning", { message: "heads up" });
	assert.deepEqual(events[4], { kind: "warning", text: "heads up" });
	(driver as any).handleNotification("configWarning", { summary: "bad key", details: "ignored" });
	assert.deepEqual(events[5], { kind: "warning", text: "bad key — ignored" });
});

test("CodexAppServerDriver server->client requests decline without aborting the turn", () => {
	const driver = new CodexAppServerDriver();
	const replies: any[] = [];
	(driver as any).respond = (id: number, result: unknown) => replies.push({ id, result });
	(driver as any).respondError = (id: number, message: string, code?: number) => replies.push({ id, error: { message, code } });
	const handle = (method: string, id = 1) => (driver as any).handleServerRequest({ jsonrpc: "2.0", id, method, params: {} });

	handle("item/commandExecution/requestApproval", 1);
	handle("item/fileChange/requestApproval", 2);
	handle("execCommandApproval", 3);
	handle("applyPatchApproval", 4);
	handle("item/permissions/requestApproval", 5);
	handle("item/tool/requestUserInput", 6);
	handle("mcpServer/elicitation/request", 7);
	handle("item/tool/call", 8);

	assert.deepEqual(replies, [
		{ id: 1, result: { decision: "decline" } },
		{ id: 2, result: { decision: "decline" } },
		{ id: 3, result: { decision: { denied: { rejection: "approvals are disabled for this session" } } } },
		{ id: 4, result: { decision: { denied: { rejection: "approvals are disabled for this session" } } } },
		{ id: 5, result: { permissions: {}, scope: "turn" } },
		{ id: 6, result: { answers: {} } },
		{ id: 7, result: { action: "decline" } },
		{ id: 8, error: { message: "unsupported client request: item/tool/call", code: -32601 } },
	]);
});

test("CodexAppServerDriver turn lifecycle ignores stale/duplicate completions and maps statuses", () => {
	const driver = new CodexAppServerDriver();
	const outcomes: any[] = [];
	driver.onTurnEnd((o) => outcomes.push(o));
	(driver as any).threadId = "t1";
	(driver as any).currentTurnId = "turn-1";
	(driver as any).markActive();

	// inProgress is ignored; wrong turnId ignored; wrong threadId ignored.
	(driver as any).handleNotification("turn/completed", { threadId: "t1", turn: { id: "turn-1", status: "inProgress" } });
	(driver as any).handleNotification("turn/completed", { threadId: "t1", turn: { id: "other-turn", status: "completed" } });
	(driver as any).handleNotification("turn/completed", { threadId: "other", turn: { id: "turn-1", status: "completed" } });
	assert.equal(outcomes.length, 0);

	(driver as any).handleNotification("turn/completed", {
		threadId: "t1",
		turn: { id: "turn-1", status: "failed", error: { message: "bad", additionalDetails: "extra context" } },
	});
	assert.deepEqual(outcomes, [{ status: "failed", error: "bad — extra context" }]);

	// Follow-up turn starts: late duplicate of turn-1 and late turn/started of turn-1 are ignored.
	(driver as any).currentTurnId = undefined;
	(driver as any).markActive();
	(driver as any).handleNotification("turn/started", { threadId: "t1", turn: { id: "turn-1" } });
	(driver as any).handleNotification("turn/completed", { threadId: "t1", turn: { id: "turn-1", status: "completed" } });
	assert.equal(outcomes.length, 1);
	(driver as any).handleNotification("turn/started", { threadId: "t1", turn: { id: "turn-2" } });
	assert.equal((driver as any).currentTurnId, "turn-2");
	(driver as any).handleNotification("turn/completed", { threadId: "t1", turn: { id: "turn-2", status: "completed" } });
	assert.deepEqual(outcomes[1], { status: "done" });

	// Unknown status fails loudly.
	(driver as any).currentTurnId = "turn-3";
	(driver as any).markActive();
	(driver as any).handleNotification("turn/completed", { threadId: "t1", turn: { id: "turn-3", status: "mystery" } });
	assert.equal(outcomes[2].status, "failed");
	assert.match(outcomes[2].error, /mystery/);
});

test("CodexAppServerDriver model/list pagination gates effort before turn/start and steer keeps turn id", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "pi-ext-codex-180-"));
	const script = `#!/usr/bin/env node
const fs = require("node:fs");
const log = process.env.MOCK_LOG;
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  const lines = buffer.split("\\n");
  buffer = lines.pop();
  for (const line of lines) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method) fs.appendFileSync(log, JSON.stringify(msg) + "\\n");
    const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");
    if (msg.method === "initialize") reply({ userAgent: "mock" });
    else if (msg.method === "thread/start") reply({ thread: { id: "thread-1", model: "gpt-page-model" } });
    else if (msg.method === "model/list") {
      if (!msg.params.cursor) reply({ data: [{ id: "other", model: "other", supportedReasoningEfforts: [{ reasoningEffort: "low" }] }], nextCursor: "page-2" });
      else reply({ data: [{ id: "gpt-page-model", model: "gpt-page-model", supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }] }], nextCursor: null });
    } else if (msg.method === "turn/start") {
      reply({ turn: { id: "turn-1", status: "inProgress" } });
    } else if (msg.method === "turn/steer") {
      reply({ turnId: "turn-something-else" });
    }
  }
});
`;
	try {
		const logFile = path.join(dir, "rpc.jsonl");
		const mock = path.join(dir, "codex");
		writeFileSync(mock, script);
		chmodSync(mock, 0o755);
		const origPath = process.env.PATH;
		process.env.PATH = `${dir}${path.delimiter}${origPath ?? ""}`;
		process.env.MOCK_LOG = logFile;
		try {
			// Unsupported effort (max) is refused after model/list pagination, before turn/start.
			const refused = new CodexAppServerDriver();
			await assert.rejects(
				refused.start({ task: "t", cwd: dir, mode: "yolo", effort: "max" }),
				/does not support reasoning effort "max"/,
			);
			refused.kill();
			let log = readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
			assert.ok(log.some((m) => m.method === "model/list" && m.params.cursor === "page-2"));
			assert.equal(log.some((m) => m.method === "turn/start"), false);

			writeFileSync(logFile, "");
			const ok = new CodexAppServerDriver();
			await ok.start({ task: "t", cwd: dir, mode: "yolo", effort: "high" });
			const steer = await ok.steer("keep going");
			assert.equal(steer.accepted, true);
			assert.equal((ok as any).currentTurnId, "turn-1");
			ok.kill();
			log = readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
			const turnStart = log.find((m) => m.method === "turn/start");
			assert.equal(turnStart.params.effort, "high");
		} finally {
			process.env.PATH = origPath;
			delete process.env.MOCK_LOG;
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
