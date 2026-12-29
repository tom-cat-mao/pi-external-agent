import { test } from "node:test";
import assert from "node:assert/strict";
import { ADAPTERS } from "../src/adapters.ts";
import { PiRpcDriver } from "../src/drivers/pi-rpc.ts";
import { receiptFromStartArgs } from "../src/hub/reporting.ts";
import { validateDispatch } from "../src/hub/registry.ts";
import { registerHubTools } from "../src/hub/tools.ts";

function countFlag(argv: string[], flag: string): number {
	return argv.filter((entry) => entry === flag).length;
}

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
	assert.match(oneShot.effectivePolicy ?? "", /default pi extensions enabled/);
});

test("pi explicit extensions emit ordered -e flags, both with and without --no-extensions", () => {
	const extensions = ["/tmp/my ext.ts", "builtin:mcp"];
	const isolated = new PiRpcDriver().buildArgv({ task: "t", cwd: "/tmp", mode: "write", extensions });
	assert.equal(countFlag(isolated, "--no-extensions"), 1);
	const eIndices = isolated.map((entry, index) => (entry === "-e" ? index : -1)).filter((index) => index !== -1);
	assert.equal(eIndices.length, 2);
	assert.deepEqual(isolated.slice(eIndices[0], eIndices[0] + 4), ["-e", extensions[0], "-e", extensions[1]]);

	const full = ADAPTERS.pi.buildDispatch({ task: "t", cwd: "/tmp", mode: "yolo", extensions, noExtensions: false });
	assert.equal(countFlag(full.argv, "--no-extensions"), 0);
	assert.equal(countFlag(full.argv, "-e"), 2);
});

test("validateDispatch gates pi extension options by agent, readonly tier and entry validity", () => {
	assert.equal(validateDispatch("pi", "write", "/tmp", undefined, "/tmp", { noExtensions: false }).ok, true);
	assert.equal(validateDispatch("pi", "yolo", "/tmp", undefined, "/tmp", { extensions: ["/tmp/e.ts"] }).ok, true);
	assert.equal(validateDispatch("pi", "write", "/tmp", undefined, "/tmp", { extensions: [""] }).ok, false);
	assert.equal(validateDispatch("pi", "write", "/tmp", undefined, "/tmp", { extensions: ["   "] }).ok, false);
	assert.equal(validateDispatch("pi", "write", "/tmp", undefined, "/tmp", { extensions: ["a\0b"] }).ok, false);
	assert.equal(validateDispatch("codex", "write", "/tmp", undefined, "/tmp", { noExtensions: false }).ok, false);
	assert.equal(validateDispatch("qoder", "write", "/tmp", undefined, "/tmp", { extensions: ["/tmp/e.ts"] }).ok, false);
	assert.equal(validateDispatch("pi", "readonly", "/tmp", undefined, "/tmp", { noExtensions: false }).ok, false);
	assert.equal(validateDispatch("pi", "readonly", "/tmp", undefined, "/tmp", { extensions: ["/tmp/e.ts"] }).ok, false);
});

test("receipt preview reflects opted-in pi extensions", () => {
	const receipt = receiptFromStartArgs(
		{ agent: "pi", task: "t", cwd: "/tmp", mode: "write", noExtensions: false, extensions: ["/tmp/e.ts"] },
		"/tmp",
	);
	assert.ok(receipt);
	assert.equal(countFlag(receipt.argv, "--no-extensions"), 0);
	assert.deepEqual(receipt.argv.slice(receipt.argv.indexOf("-e"), receipt.argv.indexOf("-e") + 2), ["-e", "/tmp/e.ts"]);
	assert.match(receipt.effectivePolicy ?? "", /default pi extensions enabled/);
});

test("external_agent_start refuses invalid extension requests before spawning", async () => {
	const tools = new Map<string, any>();
	registerHubTools({
		registerTool: (tool: any) => tools.set(tool.name, tool),
		registerMessageRenderer: () => {},
		on: () => {},
		sendMessage: () => {},
	} as any);
	const start = tools.get("external_agent_start");
	const ctx = { cwd: "/tmp", sessionManager: { getSessionDir: () => null } };
	const cases = [
		{ agent: "pi", mode: "readonly", noExtensions: false },
		{ agent: "codex", mode: "write", extensions: ["/tmp/e.ts"] },
		{ agent: "pi", mode: "write", extensions: ["  "] },
	];
	for (const extra of cases) {
		const result = await start.execute("test", { task: "noop", ...extra }, undefined, undefined, ctx);
		assert.equal(result.details?.refused, true, JSON.stringify(extra));
	}
});
