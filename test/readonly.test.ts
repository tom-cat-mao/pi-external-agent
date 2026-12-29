/**
 * Regression tests for the codebuddy readonly mapping (ACP dontAsk mode /
 * one-shot default mode + runtime-built --settings rules + PreToolUse Bash hook), the
 * claude stream-json readonly mapping, and the enforcement label every
 * readonly receipt carries — the enforcer differs per CLI, so the label has to
 * name the real one.
 *
 * Run with `node --test test/readonly.test.ts` on Node 22.18+ / 26 (native
 * TypeScript type stripping) or any TS loader.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import { ADAPTERS, AGENT_IDS, buildReadonlySettings, type Mode } from "../src/adapters.ts";
import { SESSION_DRIVERS } from "../src/drivers/index.ts";
import { enforcementDisplay, sessionReadOnlyEnforcement } from "../src/hub/shared.ts";
import { receiptFromStartArgs } from "../src/hub/reporting.ts";
import { validateDispatch } from "../src/hub/registry.ts";

const HOOK_PATH = fileURLToPath(new URL("../hooks/codebuddy-readonly.js", import.meta.url));
const ADAPTERS_PATH = fileURLToPath(new URL("../src/adapters.ts", import.meta.url));
const DSH_LAUNCH_PATH = fileURLToPath(new URL("../src/dsh-launch.ts", import.meta.url));

function runHook(input: string): any {
	const out = execFileSync("node", [HOOK_PATH], { input, encoding: "utf8" });
	return JSON.parse(out).hookSpecificOutput.permissionDecision;
}

function runBashHook(command: string): any {
	return runHook(JSON.stringify({ tool_name: "Bash", tool_input: { command } }));
}

test("buildReadonlySettings: allow/deny rules + Bash hook path", () => {
	const settings = JSON.parse(buildReadonlySettings());
	assert.deepEqual(settings.permissions.allow, ["Read", "Grep", "Glob", "NotebookRead", "WebSearch", "WebFetch"]);
	assert.deepEqual(settings.permissions.deny, [
		"Edit",
		"Write",
		"MultiEdit",
		"NotebookEdit",
		"NotebookWrite",
		"PowerShell",
		"Agent",
		"Task",
		"DelegateTool",
	]);
	const hook = settings.hooks.PreToolUse[0];
	assert.equal(hook.matcher, "Bash");
	assert.match(hook.hooks[0].command, /^node '/);
	const hookPath = hook.hooks[0].command.slice(`node '`.length, -1).replace(/'\\''/g, "'");
	assert.equal(existsSync(hookPath), true);
	assert.equal(path.basename(hookPath), "codebuddy-readonly.js");
});

test("one-shot codebuddy: readonly -> default + --settings; write/yolo unchanged", () => {
	const ro = ADAPTERS.codebuddy.buildDispatch({ task: "t", cwd: "/tmp", mode: "readonly" });
	const i = ro.argv.indexOf("--permission-mode");
	assert.notEqual(i, -1);
	assert.equal(ro.argv[i + 1], "default");
	const s = ro.argv.indexOf("--settings");
	assert.notEqual(s, -1);
	assert.equal(JSON.parse(ro.argv[s + 1]).permissions.deny.length > 0, true);
	assert.match(ro.effectivePolicy ?? "", /--settings/);
	assert.equal(ro.readOnlyEnforcement, "best-effort");

	const write = ADAPTERS.codebuddy.buildDispatch({ task: "t", cwd: "/tmp", mode: "write" });
	assert.equal(write.argv[write.argv.indexOf("--permission-mode") + 1], "acceptEdits");
	assert.equal(write.argv.includes("--settings"), false);

	const yolo = ADAPTERS.codebuddy.buildDispatch({ task: "t", cwd: "/tmp", mode: "yolo" });
	assert.equal(yolo.argv[yolo.argv.indexOf("--permission-mode") + 1], "bypassPermissions");
	assert.equal(yolo.argv.includes("--settings"), false);
});


test("claude persistent session: readonly -> dontAsk with stream-json", () => {
	// claude upgraded to yolo default with stream-json persistence like codebuddy
	const ro = ADAPTERS.claude.buildDispatch({ task: "t", cwd: "/tmp", mode: "readonly" });
	assert.equal(ro.argv[ro.argv.indexOf("--permission-mode") + 1], "dontAsk");
});

test("readonly enforcement labels name the real enforcer", () => {
	assert.equal(sessionReadOnlyEnforcement("claude", "readonly"), "cli-mode");
	assert.equal(sessionReadOnlyEnforcement("kimi", "readonly"), "plan-mode-guard");
	assert.equal(sessionReadOnlyEnforcement("codebuddy", "readonly"), "best-effort");
	for (const agent of ["codex", "pi", "qoder", "dsh"] as const) {
		assert.equal(sessionReadOnlyEnforcement(agent, "readonly"), "harness-enforced", agent);
	}
	for (const agent of AGENT_IDS) {
		for (const mode of ["write", "yolo"] as const) {
			assert.equal(sessionReadOnlyEnforcement(agent, mode), "not-applicable", `${agent}/${mode}`);
		}
	}
});

test("enforcement labels reach the receipt and expand to what the caller reads", () => {
	const claude = receiptFromStartArgs({ agent: "claude", task: "audit", mode: "readonly", cwd: "/tmp" }, "/tmp");
	assert.equal(claude?.readOnlyEnforcement, "cli-mode");
	assert.match(enforcementDisplay(claude!), /cli-mode \(dontAsk denies everything not pre-approved\)/);

	const kimi = receiptFromStartArgs({ agent: "kimi", task: "audit", mode: "readonly", cwd: "/tmp" }, "/tmp");
	assert.equal(kimi?.readOnlyEnforcement, "plan-mode-guard");
	assert.match(enforcementDisplay(kimi!), /plan-mode guard \(Write\/Edit vetoed\) \+ driver-rejected prompts/);

	const cb = receiptFromStartArgs({ agent: "codebuddy", task: "audit", mode: "readonly", cwd: "/tmp" }, "/tmp");
	assert.equal(cb?.readOnlyEnforcement, "best-effort");
	assert.match(enforcementDisplay(cb!), /best-effort .*not an OS sandbox/);
	assert.match(cb?.effectivePolicy ?? "", /dontAsk/);
	assert.doesNotMatch(cb?.effectivePolicy ?? "", /session\/steer RPC with contentBlocks/);
	for (const [mode, needle] of [["write", "allow_once"], ["yolo", "fullAccess"]] as const) {
		const r = receiptFromStartArgs({ agent: "codebuddy", task: "audit", mode, cwd: "/tmp" }, "/tmp");
		assert.equal(r?.readOnlyEnforcement, "not-applicable");
		assert.match(r?.effectivePolicy ?? "", new RegExp(needle));
	}

	const legacy = { ...claude!, readOnlyEnforcement: "driver-rejected-prompts" as const };
	assert.match(enforcementDisplay(legacy), /^driver-rejected prompts \(no tier pinned by target harness\)$/);
});

test("kimi: the one-shot spelling is yolo-only, and the ACP session carries the real tiers", () => {
	// kimi-code 2.0.2: -p rejects --yolo/--auto/--plan (options.ts:79-87) and the
	// print path forces Never Ask (run-v2-print.ts:481), so config.toml's
	// default_permission_mode never governs a one-shot run, and the requested yolo
	// is not the mode that runs (Never Ask is more permissive than Ask When Needed).
	const dispatch = ADAPTERS.kimi.buildDispatch({ task: "t", cwd: "/tmp", mode: "yolo" });
	assert.match(dispatch.effectivePolicy ?? "", /-p forces Never Ask \(auto\)/);
	assert.match(dispatch.effectivePolicy ?? "", /default_permission_mode is not consulted/);
	assert.match(dispatch.effectivePolicy ?? "", /static deny rules still apply/);
	assert.equal(dispatch.refusal, undefined, "yolo is the one tier this spelling can be labelled with");
	assert.doesNotMatch(ADAPTERS.kimi.useFor, /0\.41\.0|config permission mode/);

	// Below yolo the print spelling can select no tier at all, so it refuses the
	// request rather than putting a label on it — while the ACP session, the path
	// every dispatch takes, serves readonly and write too.
	assert.equal(ADAPTERS.kimi.minMode, undefined);
	for (const mode of ["readonly", "write"] as Mode[]) {
		const refusal = ADAPTERS.kimi.buildDispatch({ task: "t", cwd: "/tmp", mode }).refusal ?? "";
		assert.match(refusal, /one-shot print spelling is yolo-only/);
		const check = validateDispatch("kimi", mode, `/tmp/kimi-${mode}`, undefined);
		if (!check.ok) throw new Error(`kimi ${mode} must be dispatchable: ${check.reason}`);
	}
	const effort = validateDispatch("kimi", "yolo", "/tmp/kimi-effort", "high");
	if (!effort.ok) throw new Error(`kimi must accept an effort request: ${effort.reason}`);
	// Effort is the session's, so the print spelling refuses it rather than drop it.
	assert.match(
		ADAPTERS.kimi.buildDispatch({ task: "t", cwd: "/tmp", mode: "yolo", effort: "high" }).refusal ?? "",
		/only inside its ACP session/,
	);

	// Failures arrive on stderr, which never reaches parseEvent (hub/registry.ts
	// reads it separately), so a bare stdout line is noise, not an error event.
	assert.equal(ADAPTERS.kimi.parseEvent("error: something went wrong"), null);
	assert.equal(ADAPTERS.kimi.parseEvent("plain tool echo"), null);
});

test("ACP codebuddy driver: readonly -> dontAsk + --settings; write -> acceptEdits; yolo -> fullAccess", () => {
	const driver = SESSION_DRIVERS.codebuddy!();
	const base = (mode: any) => driver.buildArgv({ task: "t", cwd: "/tmp", mode });
	const ro = base("readonly");
	assert.equal(ro[0], "--acp");
	assert.equal(ro[1], "--permission-mode");
	assert.equal(ro[2], "dontAsk");
	assert.equal(ro[3], "--settings");
	assert.equal(JSON.parse(ro[4]).hooks.PreToolUse.length, 1);

	const write = base("write");
	assert.deepEqual(write.slice(1, 3), ["--permission-mode", "acceptEdits"]);
	assert.equal(write.includes("--settings"), false);

	const yolo = base("yolo");
	assert.deepEqual(yolo.slice(1, 3), ["--permission-mode", "fullAccess"]);
	for (const argv of [ro, write, yolo]) {
		assert.equal(argv.includes("--effort"), false);
		assert.equal(argv.includes("--model"), false);
	}
});

test("hook: read tools allowed, write tools denied", () => {
	assert.equal(runHook(JSON.stringify({ tool_name: "Read", tool_input: { file_path: "/x" } })), "allow");
	assert.equal(runHook(JSON.stringify({ tool_name: "Grep", tool_input: {} })), "allow");
	assert.equal(runHook(JSON.stringify({ tool_name: "Edit", tool_input: {} })), "deny");
	assert.equal(runHook(JSON.stringify({ tool_name: "Write", tool_input: {} })), "deny");
	assert.equal(runHook(JSON.stringify({ tool_name: "MultiEdit", tool_input: {} })), "deny");
	assert.equal(runHook(JSON.stringify({ tool_name: "NotebookEdit", tool_input: {} })), "deny");
});

test("hook: bash allow-list", () => {
	assert.equal(runBashHook("ls -la"), "allow");
	assert.equal(runBashHook("grep -rn foo ."), "allow");
	assert.equal(runBashHook("git status"), "allow");
	assert.equal(runBashHook("git log --oneline -5"), "allow");
	assert.equal(runBashHook("cat a.txt && head b.txt"), "allow");
	assert.equal(runBashHook("rg -n TODO src"), "allow");
	assert.equal(runBashHook("git diff --stat"), "allow");
	assert.equal(runBashHook("git branch --list"), "allow");
	assert.equal(runBashHook("find . -name '*.ts' -maxdepth 2"), "allow");
});

test("hook: bash denies interpreters, exec flags, wrappers, overrides and write flags", () => {
	const denied = [
		"node script.js --flag",
		'node -p "require(\'fs\').writeFileSync(\'x\',\'\')"',
		"python3 script.py",
		"npm test",
		"npx tsc",
		"tsc",
		"gh pr create",
		"sed -i.bak s/a/b/ f",
		"awk '{system (\"touch x\")}' f",
		"env node -p 1",
		"git branch newbranch",
		'git -c alias.s="!touch /tmp/pwn" s',
		"git diff --output=/tmp/x",
		"sort -o /tmp/out /tmp/in",
		"find . -fprint /tmp/out",
		"uniq a b",
		"ls\nnode script.js",
		"ls &&",
		"ls &",
		"rg --pre /bin/sh foo",
		"rg --pre=cat foo",
		"grep -exec cat {} \\; file",
		"grep --exec=cat foo",
		"sudo ls",
		"timeout 5 ls",
		"nice ls",
		"codebuddy --settings /tmp/x",
		"ls --settings=/tmp/x",
		"cat .codebuddy/settings.json",
	];
	for (const command of denied) {
		assert.equal(runBashHook(command), "deny", command);
	}
});

test("hook: bash denies writes, redirects, substitution, inline code", () => {
	assert.equal(runBashHook("rm -rf /tmp/x"), "deny");
	assert.equal(runBashHook("git push origin main"), "deny");
	assert.equal(runBashHook("git commit -m x"), "deny");
	assert.equal(runBashHook("git add ."), "deny");
	assert.equal(runBashHook("echo hi > /tmp/x"), "deny");
	assert.equal(runBashHook("echo hi >> /tmp/x"), "deny");
	assert.equal(runBashHook("echo $(rm -rf x)"), "deny");
	assert.equal(runBashHook("echo `rm -rf x`"), "deny");
	assert.equal(runBashHook("node -e \"require('fs').writeFileSync('x','')\""), "deny");
	assert.equal(runBashHook("python3 -c 'open(\"x\",\"w\")'"), "deny");
	assert.equal(runBashHook("sed -i s/a/b/ file"), "deny");
	assert.equal(runBashHook("find . -name x -delete"), "deny");
	assert.equal(runBashHook("curl http://example.com"), "deny");
});

test("hook: invalid JSON fails closed", () => {
	assert.equal(runHook("not json at all"), "deny");
	assert.equal(runHook(""), "deny");
});

test("settings hook command works from an install path with spaces and quotes", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "ext 'a$gent sync-"));
	// Mirrors the installed layout: adapters.ts sits in src/ next to the modules
	// it imports (dsh-launch.ts), and the hook in the sibling hooks/ directory it
	// resolves against.
	const root = path.join(dir, "install dir");
	const src = path.join(root, "src");
	mkdirSync(root);
	mkdirSync(src);
	mkdirSync(path.join(root, "hooks"));
	copyFileSync(ADAPTERS_PATH, path.join(src, "adapters.ts"));
	copyFileSync(DSH_LAUNCH_PATH, path.join(src, "dsh-launch.ts"));
	copyFileSync(HOOK_PATH, path.join(root, "hooks", "codebuddy-readonly.js"));
	try {
		const mod = await import(pathToFileURL(path.join(src, "adapters.ts")).href);
		const command = JSON.parse(mod.buildReadonlySettings()).hooks.PreToolUse[0].hooks[0].command;
		const out = execFileSync("sh", ["-c", command], {
			input: JSON.stringify({ tool_name: "Read", tool_input: {} }),
			encoding: "utf8",
		});
		assert.equal(JSON.parse(out).hookSpecificOutput.permissionDecision, "allow");
	} finally {
		unlinkSync(path.join(src, "adapters.ts"));
		unlinkSync(path.join(src, "dsh-launch.ts"));
		unlinkSync(path.join(root, "hooks", "codebuddy-readonly.js"));
		rmdirSync(path.join(root, "hooks"));
		rmdirSync(src);
		rmdirSync(root);
		rmdirSync(dir);
	}
});
