import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { ADAPTERS, piExtensionPolicySuffix, piStderrErrorLine } from "../src/adapters.ts";
import { PiRpcDriver } from "../src/drivers/pi-rpc.ts";
import { SESSION_DRIVERS } from "../src/drivers/index.ts";
import { receiptFromStartArgs } from "../src/hub/reporting.ts";
import { closeIdleSession, startTask, tasks, validateDispatch } from "../src/hub/registry.ts";
import { registerHubTools } from "../src/hub/tools.ts";

const tmpRoot = mkdtempSync(join(tmpdir(), "pi-ext-test-"));
const slotA = join(tmpRoot, "slot-a");
const slotB = join(tmpRoot, "slot-b");
const repoRoot = join(tmpRoot, "repo-root");
const repoSub = join(repoRoot, "sub");
const plannedWorktree = join(repoRoot, ".external-agent", "worktrees", "pi-planned");
const tmpExt = join(tmpRoot, "ext.ts");

mkdirSync(slotA, { recursive: true });
mkdirSync(slotB, { recursive: true });
mkdirSync(repoSub, { recursive: true });
writeFileSync(tmpExt, "export default function () {}\n");
writeFileSync(join(slotA, "ext.ts"), "export default function () {}\n");
writeFileSync(join(slotB, "slot-b-only.ts"), "export default function () {}\n");
writeFileSync(join(repoRoot, "tracked-ext.ts"), "export default function () {}\n");

const savedPiSessionDriver = SESSION_DRIVERS.pi;
type StartedTask = ReturnType<typeof startTask>;
type StartInput = Parameters<PiRpcDriver["buildArgv"]>[0];

function countFlag(argv: readonly string[], flag: string): number {
	return argv.filter((entry) => entry === flag).length;
}

async function waitUntil(cond: () => boolean, timeoutMs = 2_000, intervalMs = 5): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!cond()) {
		if (Date.now() > deadline) throw new Error("timed out waiting for condition");
		await new Promise((resolve) => setTimeout(resolve, intervalMs));
	}
}

function makeTools(): Map<string, any> {
	const tools = new Map<string, any>();
	registerHubTools({
		registerTool: (tool: any) => tools.set(tool.name, tool),
		registerMessageRenderer: () => {},
		on: () => {},
		sendMessage: () => {},
	} as any);
	return tools;
}

const toolCtx = {
	cwd: tmpRoot,
	sessionManager: { getSessionDir: () => null },
};

interface MockSessionHandle {
	driver: any;
	emitExit: (code: number | null) => void;
	emitEvent: (event: Record<string, unknown>) => void;
	emitTurnEnd: (outcome: { status: "done" | "failed" | "cancelled"; error?: string }) => void;
	schedule: (fn: () => void, ms: number) => void;
}

function createMockSessionDriver(): MockSessionHandle {
	const proto = new PiRpcDriver();
	let eventCb: ((event: any) => void) | undefined;
	let turnEndCb: ((outcome: any) => void) | undefined;
	const exitCbs: Array<(code: number | null) => void> = [];
	const timers = new Set<ReturnType<typeof setTimeout>>();
	const driver: any = {
		argv: [] as string[],
		cwdForwardedToCli: false,
		stdinFormat: "jsonrpc",
		stderr: "",
		alive: true,
		killCalls: 0,
		buildArgv: (input: StartInput) => proto.buildArgv(input),
		start: async (input: StartInput) => {
			driver.argv = driver.buildArgv(input);
		},
		steer: async () => ({ accepted: true }),
		followUp: async () => {},
		cancel: async () => {},
		kill: () => {
			driver.killCalls += 1;
			driver.alive = false;
			for (const timer of timers) clearTimeout(timer);
			timers.clear();
		},
		onEvent: (cb: (event: any) => void) => {
			eventCb = cb;
		},
		onTurnEnd: (cb: (outcome: any) => void) => {
			turnEndCb = cb;
		},
		onExit: (cb: (code: number | null) => void) => {
			exitCbs.push(cb);
		},
	};
	return {
		driver,
		emitExit: (code) => {
			driver.alive = false;
			for (const cb of [...exitCbs]) cb(code);
		},
		emitEvent: (event) => eventCb?.(event),
		emitTurnEnd: (outcome) => turnEndCb?.(outcome),
		schedule: (fn, ms) => {
			const timer = setTimeout(() => {
				timers.delete(timer);
				fn();
			}, ms);
			timers.add(timer);
		},
	};
}

function cleanupTask(t: StartedTask | undefined): void {
	if (!t) return;
	try {
		closeIdleSession(t);
	} catch {
		// best-effort cleanup
	}
	if (t.idleReapTimer) {
		clearTimeout(t.idleReapTimer);
		t.idleReapTimer = undefined;
	}
	try {
		t.driver?.kill();
	} catch {
		// best-effort cleanup
	}
	t.sessionAlive = false;
	if (tasks.get(t.id) === t) tasks.delete(t.id);
}

function cleanupNewTasks(beforeIds: Set<string>): void {
	for (const [id, t] of [...tasks.entries()]) {
		if (!beforeIds.has(id)) {
			cleanupTask(t);
			tasks.delete(id);
		}
	}
}

after(() => {
	SESSION_DRIVERS.pi = savedPiSessionDriver;
	for (const t of [...tasks.values()]) cleanupTask(t);
	try {
		rmSync(tmpRoot, { recursive: true, force: true });
	} catch {
		// best-effort cleanup
	}
});

test("pi defaults keep --no-extensions on session and one-shot argv", () => {
	const sessionArgv = new PiRpcDriver().buildArgv({ task: "t", cwd: "/tmp", mode: "write" });
	assert.deepEqual(sessionArgv.slice(0, 4), ["--mode", "rpc", "--no-session", "--no-extensions"]);
	const oneShot = ADAPTERS.pi.buildDispatch({ task: "t", cwd: "/tmp", mode: "write" });
	assert.deepEqual(oneShot.argv.slice(0, 4), ["--mode", "json", "--no-session", "--no-extensions"]);
});

test("pi noExtensions:false omits --no-extensions and adds no -e flags", () => {
	const sessionArgv = new PiRpcDriver().buildArgv({ task: "t", cwd: "/tmp", mode: "write", noExtensions: false });
	assert.equal(countFlag(sessionArgv, "--no-extensions"), 0);
	assert.equal(countFlag(sessionArgv, "-e"), 0);
	const oneShot = ADAPTERS.pi.buildDispatch({ task: "t", cwd: "/tmp", mode: "write", noExtensions: false });
	assert.equal(countFlag(oneShot.argv, "--no-extensions"), 0);
	assert.equal(countFlag(oneShot.argv, "-e"), 0);
	assert.match(oneShot.effectivePolicy ?? "", /default pi extensions enabled/);
});

test("pi explicit extensions emit ordered trimmed deduped -e flags, with and without --no-extensions", () => {
	const extensions = ["/tmp/my ext.ts", "builtin:mcp"];
	const isolated = new PiRpcDriver().buildArgv({ task: "t", cwd: "/tmp", mode: "write", extensions });
	assert.equal(countFlag(isolated, "--no-extensions"), 1);
	const eIndices = isolated.map((entry, index) => (entry === "-e" ? index : -1)).filter((index) => index !== -1);
	assert.equal(eIndices.length, 2);
	assert.deepEqual(isolated.slice(eIndices[0]!, eIndices[0]! + 4), ["-e", extensions[0], "-e", extensions[1]]);

	const deduped = new PiRpcDriver().buildArgv({
		task: "t",
		cwd: "/tmp",
		mode: "write",
		extensions: ["  /tmp/my ext.ts ", "/tmp/my ext.ts", "builtin:mcp"],
	});
	assert.deepEqual(deduped, isolated);

	const full = ADAPTERS.pi.buildDispatch({ task: "t", cwd: "/tmp", mode: "yolo", extensions, noExtensions: false });
	assert.equal(countFlag(full.argv, "--no-extensions"), 0);
	assert.equal(countFlag(full.argv, "-e"), 2);

	const empty = new PiRpcDriver().buildArgv({ task: "t", cwd: "/tmp", mode: "write", extensions: [] });
	assert.deepEqual(empty.slice(0, 4), ["--mode", "rpc", "--no-session", "--no-extensions"]);
	assert.equal(countFlag(empty, "-e"), 0);
});

test("extension policy and sessionPolicy explain --no-extensions with explicit -e and piStderrErrorLine prefers errors", () => {
	assert.equal(
		piExtensionPolicySuffix({}),
		"; --no-extensions (discovery, configured and built-in extensions off)",
	);
	const isolated = piExtensionPolicySuffix({ extensions: ["/tmp/a.ts"] });
	assert.equal(isolated, "; --no-extensions (discovery and built-in extensions off) with explicit -e: /tmp/a.ts");
	assert.match(isolated, /--no-extensions/);
	assert.match(isolated, /explicit -e: \/tmp\/a\.ts$/);
	assert.doesNotMatch(isolated, /default pi extensions enabled/);

	const enabled = piExtensionPolicySuffix({ noExtensions: false, extensions: ["/tmp/a.ts"] });
	assert.equal(enabled, "; default pi extensions enabled (no --no-extensions) plus explicit -e: /tmp/a.ts");
	assert.match(enabled, /default pi extensions enabled/);
	assert.match(enabled, /explicit -e: \/tmp\/a\.ts$/);
	assert.match(piExtensionPolicySuffix({ noExtensions: false }), /default pi extensions enabled/);

	assert.equal(
		piStderrErrorLine("Warning: warn line\nError: Failed to load extension X\nHint: run pi -ne"),
		"Error: Failed to load extension X",
	);
	assert.equal(piStderrErrorLine("npm warn deprecated foo\nplain detail\n"), "plain detail");
	assert.equal(piStderrErrorLine(""), "");
	assert.equal(piStderrErrorLine(`Error: ${"x".repeat(600)}`).length, 500);

	assert.equal(typeof ADAPTERS.pi.sessionPolicy, "function");
	const sessionDefault = receiptFromStartArgs({ agent: "pi", task: "t", mode: "write" }, "/tmp");
	assert.ok(sessionDefault);
	assert.match(sessionDefault.effectivePolicy, /--no-extensions/);
	const sessionRo = receiptFromStartArgs({ agent: "pi", task: "t", mode: "readonly" }, "/tmp");
	assert.ok(sessionRo);
	assert.match(sessionRo.effectivePolicy, /read,grep,find,ls/);
	assert.match(sessionRo.effectivePolicy, /--no-extensions/);
});

test("validateDispatch gates pi extension options by agent, readonly, characters and local existence", () => {
	// Non-pi: refuses non-empty arrays, non-array values, blank entries and noExtensions, accepts [].
	for (const badForOtherAgent of [[tmpExt], ["  "], "not-an-array"] as unknown[]) {
		const check = validateDispatch("codex", "write", tmpRoot, undefined, tmpRoot, { extensions: badForOtherAgent });
		assert.equal(check.ok, false, String(badForOtherAgent));
		if (!check.ok) assert.match(check.reason, /pi-only/);
	}
	const codexNoExt = validateDispatch("codex", "write", tmpRoot, undefined, tmpRoot, { noExtensions: false });
	assert.equal(codexNoExt.ok, false);
	if (!codexNoExt.ok) assert.match(codexNoExt.reason, /pi-only/);
	assert.equal(validateDispatch("codex", "write", tmpRoot, undefined, tmpRoot, { extensions: [] }).ok, true);
	assert.equal(
		validateDispatch("qoder", "write", tmpRoot, undefined, tmpRoot, { extensions: [tmpExt] }).ok,
		false,
	);

	// pi write/yolo allow enabling extensions when entries are valid and local paths exist.
	assert.equal(validateDispatch("pi", "write", tmpRoot, undefined, tmpRoot, { noExtensions: false }).ok, true);
	assert.equal(validateDispatch("pi", "yolo", tmpRoot, undefined, tmpRoot, { extensions: [tmpExt] }).ok, true);
	assert.equal(validateDispatch("pi", "write", tmpRoot, undefined, tmpRoot, { extensions: ["./ext.ts"] }).ok, true);
	assert.equal(validateDispatch("pi", "write", tmpRoot, undefined, tmpRoot, { extensions: [] }).ok, true);

	// Invalid entry shapes and characters are refused.
	for (const bad of ["", "  ", "a\0b", "line1\n-e", "line1\rline2"]) {
		assert.equal(validateDispatch("pi", "write", tmpRoot, undefined, tmpRoot, { extensions: [bad] }).ok, false, bad);
	}
	assert.equal(
		validateDispatch("pi", "write", tmpRoot, undefined, tmpRoot, { extensions: [42 as unknown as string] }).ok,
		false,
	);
	assert.equal(validateDispatch("pi", "write", tmpRoot, undefined, tmpRoot, { extensions: "not-an-array" }).ok, false);

	// readonly refuses extension loading and explains the unsandboxed/shadow risk with qoder alternative.
	assert.equal(validateDispatch("pi", "readonly", tmpRoot, undefined, tmpRoot, { extensions: [] }).ok, true);
	for (const roExtra of [{ noExtensions: false }, { extensions: [tmpExt] }]) {
		const roCheck = validateDispatch("pi", "readonly", tmpRoot, undefined, tmpRoot, roExtra);
		assert.equal(roCheck.ok, false);
		if (!roCheck.ok) {
			assert.match(roCheck.reason, /unsandboxed|shadow/i);
			assert.match(roCheck.reason, /qoder/);
		}
	}

	// Relative entries resolve against conflictCwd when it exists, else cwd.
	assert.equal(
		validateDispatch("pi", "write", tmpRoot, undefined, slotB, { extensions: ["slot-b-only.ts"] }).ok,
		true,
	);
	assert.equal(
		validateDispatch("pi", "write", slotB, undefined, join(tmpRoot, "missing-conflict-dir"), { extensions: ["slot-b-only.ts"] }).ok,
		true,
	);
	assert.equal(
		validateDispatch("pi", "write", tmpRoot, undefined, slotA, { extensions: ["ext.ts"] }).ok,
		true,
	);

	// Isolated worktree planning: sourceBaseCwd (7th arg) anchors relative entries in the source repo.
	assert.equal(
		validateDispatch("pi", "write", repoSub, undefined, plannedWorktree, { extensions: ["tracked-ext.ts"] }, repoRoot).ok,
		true,
	);
	const missingInRepo = validateDispatch(
		"pi",
		"write",
		repoSub,
		undefined,
		plannedWorktree,
		{ extensions: ["missing-ext.ts"] },
		repoRoot,
	);
	assert.equal(missingInRepo.ok, false);
	if (!missingInRepo.ok) {
		assert.match(missingInRepo.reason, /does not exist/);
		assert.ok(missingInRepo.reason.includes(join(repoRoot, "missing-ext.ts")));
	}

	// Missing local path reasons include the resolved absolute path; ~, file:// and non-local prefixes.
	const missing = validateDispatch("pi", "write", tmpRoot, undefined, tmpRoot, { extensions: ["missing-ext.ts"] });
	assert.equal(missing.ok, false);
	if (!missing.ok) {
		assert.match(missing.reason, /does not exist/);
		assert.ok(missing.reason.includes(join(tmpRoot, "missing-ext.ts")));
	}
	assert.equal(validateDispatch("pi", "write", tmpRoot, undefined, tmpRoot, { extensions: ["./ext"] }).ok, false);
	assert.equal(validateDispatch("pi", "write", tmpRoot, undefined, tmpRoot, { extensions: [pathToFileURL(tmpExt).href] }).ok, true);
	assert.equal(validateDispatch("pi", "write", tmpRoot, undefined, tmpRoot, { extensions: ["~"] }).ok, true);

	const homeMissing = validateDispatch("pi", "write", tmpRoot, undefined, tmpRoot, {
		extensions: ["~/definitely-missing-pi-ext-xyz.ts"],
	});
	assert.equal(homeMissing.ok, false);
	if (!homeMissing.ok) {
		assert.match(homeMissing.reason, /does not exist/);
		assert.ok(homeMissing.reason.includes(join(homedir(), "definitely-missing-pi-ext-xyz.ts")));
	}

	for (const nonLocal of [
		"builtin:unknown-to-hub",
		"npm:some-pi-ext",
		"git:github.com/a/b",
		"github:owner/repo",
		"https://example.com/ext.ts",
		"http://example.com/ext.ts",
		"ssh:git@example.com/owner/repo",
	]) {
		assert.equal(validateDispatch("pi", "write", tmpRoot, undefined, tmpRoot, { extensions: [nonLocal] }).ok, true, nonLocal);
	}
});

test("receipt preview reflects opted-in pi extensions with normalized -e entries", () => {
	const receipt = receiptFromStartArgs(
		{ agent: "pi", task: "t", cwd: "/tmp", mode: "write", noExtensions: false, extensions: ["/tmp/e.ts"] },
		"/tmp",
	);
	assert.ok(receipt);
	assert.equal(countFlag(receipt.argv, "--no-extensions"), 0);
	assert.equal(countFlag(receipt.argv, "-e"), 1);
	assert.deepEqual(receipt.argv.slice(receipt.argv.indexOf("-e"), receipt.argv.indexOf("-e") + 2), ["-e", "/tmp/e.ts"]);
	assert.match(receipt.effectivePolicy ?? "", /default pi extensions enabled/);

	const deduped = receiptFromStartArgs(
		{ agent: "pi", task: "t", cwd: "/tmp", mode: "write", noExtensions: false, extensions: [" /tmp/e.ts ", "/tmp/e.ts"] },
		"/tmp",
	);
	assert.ok(deduped);
	assert.equal(countFlag(deduped.argv, "-e"), 1);

	const isolated = receiptFromStartArgs({ agent: "pi", task: "t", cwd: "/tmp", mode: "write", extensions: ["/tmp/e.ts"] }, "/tmp");
	assert.ok(isolated);
	assert.equal(countFlag(isolated.argv, "--no-extensions"), 1);
	assert.equal(countFlag(isolated.argv, "-e"), 1);
	assert.match(isolated.effectivePolicy ?? "", /explicit -e: \/tmp\/e\.ts$/);

	const readonlyReceipt = receiptFromStartArgs({ agent: "pi", task: "t", cwd: "/tmp", mode: "readonly" }, "/tmp");
	assert.ok(readonlyReceipt);
	assert.equal(countFlag(readonlyReceipt.argv, "--no-extensions"), 1);
	assert.ok(readonlyReceipt.argv.includes("read,grep,find,ls"));
});

test("external_agent_start refuses invalid extension requests before spawning", async () => {
	const tools = makeTools();
	const start = tools.get("external_agent_start");
	assert.ok(start);
	const cases: Array<Record<string, unknown>> = [
		{ agent: "pi", mode: "readonly", noExtensions: false },
		{ agent: "pi", mode: "readonly", extensions: [tmpExt] },
		{ agent: "codex", mode: "write", extensions: [tmpExt] },
		{ agent: "qoder", mode: "write", extensions: [tmpExt] },
		{ agent: "codex", mode: "write", noExtensions: false },
		{ agent: "codex", mode: "write", extensions: ["  "] },
		{ agent: "codex", mode: "write", extensions: "not-an-array" },
		{ agent: "pi", mode: "write", extensions: [""] },
		{ agent: "pi", mode: "write", extensions: ["  "] },
		{ agent: "pi", mode: "write", extensions: ["a\0b"] },
		{ agent: "pi", mode: "write", extensions: ["bad\nentry.ts"] },
		{ agent: "pi", mode: "write", extensions: [42] },
		{ agent: "pi", mode: "write", extensions: "not-an-array" },
		{ agent: "pi", mode: "write", extensions: ["definitely-missing.ts"] },
	];
	const tasksBefore = tasks.size;
	for (const extra of cases) {
		const result = await start.execute("test", { task: "noop", cwd: tmpRoot, ...extra }, undefined, undefined, toolCtx);
		assert.equal(result.details?.refused, true, JSON.stringify(extra));
	}
	assert.equal(tasks.size, tasksBefore);
});

test("startTask persistent startup exit keeps argv and first finalize with single-line stderr reason", async () => {
	const beforeIds = new Set(tasks.keys());
	const saved = SESSION_DRIVERS.pi;
	const handle = createMockSessionDriver();
	const stderrText =
		'Error: Failed to load extension "/tmp/missing-ext.ts": Extension path does not exist: /tmp/missing-ext.ts\n' +
		'Hint: Start without extensions using "pi -ne".\n';
	handle.driver.start = (input: StartInput) => {
		handle.driver.argv = handle.driver.buildArgv(input);
		handle.driver.stderr = stderrText;
		handle.emitExit(1);
		return Promise.reject(new Error("pi rpc session closed before the prompt could be sent"));
	};
	SESSION_DRIVERS.pi = (() => handle.driver) as typeof SESSION_DRIVERS.pi;

	try {
		const t = startTask("pi", "load extension", tmpRoot, "write", "off", 0, undefined, undefined, {
			extensions: ["/tmp/missing-ext.ts"],
		});
		assert.ok(t.dispatch.argv.length > 0);
		assert.ok(t.dispatch.argv.includes("--no-extensions"));
		assert.ok(t.dispatch.argv.includes("/tmp/missing-ext.ts"));
		const firstFinalize = t.finalizePromise;
		assert.ok(firstFinalize);

		await firstFinalize;
		await waitUntil(() => handle.driver.killCalls > 0);
		await Promise.resolve();
		await Promise.resolve();

		assert.equal(t.state, "failed");
		assert.equal(t.exitCode, 1);
		assert.ok(t.spawnError);
		assert.match(t.spawnError!, /Extension path does not exist/);
		assert.ok(!t.spawnError!.includes("\n") && !t.spawnError!.includes("\r"));
		assert.ok(!t.spawnError!.includes("Hint:"));
		assert.ok(t.stderr.includes("Extension path does not exist"));
		assert.ok(t.stderr.includes("Hint:"));
		assert.equal(t.finalizePromise, firstFinalize);
	} finally {
		SESSION_DRIVERS.pi = saved;
		cleanupNewTasks(beforeIds);
	}
});

test("startTask persistent startup exit with empty stderr falls back to exit code text", async () => {
	const beforeIds = new Set(tasks.keys());
	const saved = SESSION_DRIVERS.pi;
	const handle = createMockSessionDriver();
	handle.driver.start = (input: StartInput) => {
		handle.driver.argv = handle.driver.buildArgv(input);
		handle.driver.stderr = "";
		handle.emitExit(1);
		return Promise.resolve();
	};
	SESSION_DRIVERS.pi = (() => handle.driver) as typeof SESSION_DRIVERS.pi;

	try {
		const t = startTask("pi", "silent exit", tmpRoot, "write", "off", 0);
		assert.ok(t.finalizePromise);
		await t.finalizePromise;
		assert.equal(t.state, "failed");
		assert.ok(t.spawnError);
		assert.match(t.spawnError!, /exited/i);
		assert.match(t.spawnError!, /1/);
	} finally {
		SESSION_DRIVERS.pi = saved;
		cleanupNewTasks(beforeIds);
	}
});

test("startTask persistent mid-turn failure outcome.error is not clobbered by later exit stderr", async () => {
	const beforeIds = new Set(tasks.keys());
	const saved = SESSION_DRIVERS.pi;
	const handle = createMockSessionDriver();
	let signalStarted!: () => void;
	const started = new Promise<void>((resolve) => {
		signalStarted = resolve;
	});
	handle.driver.start = (input: StartInput) => {
		handle.driver.argv = handle.driver.buildArgv(input);
		signalStarted();
		return Promise.resolve();
	};
	SESSION_DRIVERS.pi = (() => handle.driver) as typeof SESSION_DRIVERS.pi;

	try {
		const t = startTask("pi", "mid-turn failure", tmpRoot, "write", "off", 0);
		await started;
		await waitUntil(() => t.dispatch.argv.length > 0);
		assert.equal(t.state, "running");

		handle.emitTurnEnd({ status: "failed", error: "model exploded" });
		const turnFinalize = t.finalizePromise;
		assert.ok(turnFinalize);
		handle.driver.stderr = "Error: unrelated stderr line\n";
		handle.emitExit(1);
		await turnFinalize;
		await Promise.resolve();
		await Promise.resolve();

		assert.equal(t.state, "failed");
		assert.equal(t.spawnError, "model exploded");
		assert.equal(t.finalizePromise, turnFinalize);
	} finally {
		SESSION_DRIVERS.pi = saved;
		cleanupNewTasks(beforeIds);
	}
});

test("startTask persistent warns on package/URL extension sources but not builtin:", async () => {
	const beforeIds = new Set(tasks.keys());
	const saved = SESSION_DRIVERS.pi;
	const handles: MockSessionHandle[] = [];
	SESSION_DRIVERS.pi = (() => {
		const handle = createMockSessionDriver();
		handles.push(handle);
		return handle.driver;
	}) as typeof SESSION_DRIVERS.pi;

	try {
		const pkgTask = startTask("pi", "pkg source", tmpRoot, "write", "off", 0, undefined, undefined, {
			extensions: ["npm:some-pkg"],
		});
		const builtinTask = startTask("pi", "builtin source", tmpRoot, "write", "off", 0, undefined, undefined, {
			extensions: ["builtin:mcp"],
		});
		assert.ok(
			pkgTask.events.some(
				(e) => e.kind === "warning" && /package\/URL sources/.test(e.text) && e.text.includes("npm:some-pkg"),
			),
		);
		assert.ok(
			!builtinTask.events.some((e) => e.kind === "warning" && /package\/URL sources/.test(e.text)),
			JSON.stringify(builtinTask.events),
		);
	} finally {
		SESSION_DRIVERS.pi = saved;
		for (const handle of handles) handle.driver.kill();
		cleanupNewTasks(beforeIds);
	}
});

test("external_agent_compare forwards per-slot pi extensions and noExtensions to each session", async () => {
	const tools = makeTools();
	const compare = tools.get("external_agent_compare");
	assert.ok(compare);
	const beforeIds = new Set(tasks.keys());
	const saved = SESSION_DRIVERS.pi;
	const startInputs: StartInput[] = [];
	const handles: MockSessionHandle[] = [];
	SESSION_DRIVERS.pi = (() => {
		const handle = createMockSessionDriver();
		handles.push(handle);
		handle.driver.start = (input: StartInput) => {
			startInputs.push(input);
			handle.driver.argv = handle.driver.buildArgv(input);
			handle.schedule(() => {
				handle.emitEvent({ kind: "message", text: `answer from ${input.cwd}` });
				handle.emitTurnEnd({ status: "done" });
			}, 10);
			return Promise.resolve();
		};
		return handle.driver;
	}) as typeof SESSION_DRIVERS.pi;

	let result: any;
	try {
		result = await compare.execute(
			"compare-pi",
			{
				task: "compare extensions",
				board: "",
				timeout: 5,
				agents: [
					{ agent: "pi", mode: "write", cwd: slotA, extensions: [" ext.ts ", "ext.ts"] },
					{ agent: "pi", mode: "write", cwd: slotB, noExtensions: false },
				],
			},
			undefined,
			undefined,
			toolCtx,
		);

		const results = result.details?.results ?? [];
		assert.equal(results.length, 2);
		const [r1, r2] = results;
		assert.equal(r1.refused, false, JSON.stringify(r1));
		assert.equal(r2.refused, false, JSON.stringify(r2));
		assert.equal(r1.state, "done");
		assert.equal(r2.state, "done");
		assert.equal(typeof r1.taskId, "string");
		assert.equal(typeof r2.taskId, "string");

		assert.equal(startInputs.length, 2);
		const inputA = startInputs.find((input) => input.cwd === slotA);
		const inputB = startInputs.find((input) => input.cwd === slotB);
		assert.ok(inputA && inputB);
		assert.deepEqual(inputA!.extensions, ["ext.ts"]);
		assert.equal(inputA!.noExtensions, undefined);
		assert.equal(inputB!.noExtensions, false);

		assert.ok(r1.dispatch?.argv.length > 0);
		assert.equal(countFlag(r1.dispatch.argv, "--no-extensions"), 1);
		assert.equal(countFlag(r1.dispatch.argv, "-e"), 1);
		assert.equal(countFlag(r2.dispatch?.argv ?? [], "--no-extensions"), 0);
		assert.equal(countFlag(r2.dispatch?.argv ?? [], "-e"), 0);
	} finally {
		for (const r of result?.details?.results ?? []) {
			if (r.taskId) {
				cleanupTask(tasks.get(r.taskId));
				tasks.delete(r.taskId);
			}
		}
		SESSION_DRIVERS.pi = saved;
		for (const handle of handles) handle.driver.kill();
		cleanupNewTasks(beforeIds);
	}
});

test("external_agent_compare records per-slot extension validation refusals without dispatching", async () => {
	const tools = makeTools();
	const compare = tools.get("external_agent_compare");
	assert.ok(compare);
	const beforeIds = new Set(tasks.keys());

	const result = await compare.execute(
		"compare-refusals",
		{
			task: "refuse invalid extensions",
			board: "",
			timeout: 5,
			agents: [
				{ agent: "pi", mode: "write", cwd: tmpRoot, extensions: ["missing-one.ts"] },
				{ agent: "codex", mode: "write", cwd: tmpRoot, extensions: [tmpExt] },
				{ agent: "pi", mode: "readonly", cwd: tmpRoot, noExtensions: false },
			],
		},
		undefined,
		undefined,
		toolCtx,
	);

	try {
		const results = result.details?.results ?? [];
		assert.equal(results.length, 3);
		assert.equal(results[0].refused, true, JSON.stringify(results[0]));
		assert.match(results[0].reason ?? "", /does not exist/);
		assert.equal(results[1].refused, true, JSON.stringify(results[1]));
		assert.match(results[1].reason ?? "", /pi-only/);
		assert.equal(results[2].refused, true, JSON.stringify(results[2]));
		assert.match(results[2].reason ?? "", /readonly/);
		assert.equal(tasks.size, beforeIds.size);
	} finally {
		cleanupNewTasks(beforeIds);
	}
});
