#!/usr/bin/env node
/**
 * End-to-end smoke test for the staged prebuilt Pi package produced by
 * `scripts/build-pi-package-release.mjs`.
 *
 * Verifies, without network or LLM calls:
 *  1. Staged layout / package.json contract (no deps, scripts, or TS sources).
 *  2. Single-file bundle loads against stubbed host peers and resolves
 *     skills/ and templates/ relative to dist/index.js (`import.meta.url`).
 *  3. Pi's git-install semantics: branch/tag checkout + offline `npm install`
 *     with an empty cache, and tag pinning vs rolling branch advance.
 *  4. Real pi 1.12 CLI `install` + `list` + RPC `get_commands` and slash command
 *     execution inside an isolated PI_CODING_AGENT_DIR.
 */

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HOST_PEERS = ["@earendil-works/pi-coding-agent", "@earendil-works/pi-ai", "@earendil-works/pi-tui", "typebox"];
const TEMPLATE_NAMES = ["board-entry", "evidence-research", "relay-envelope", "review-report", "verify-report"];
const EXPECTED_TOOLS = [
	"external_agent_start",
	"external_agent_status",
	"external_agent_wait",
	"external_agent_steer",
	"external_agent_follow_up",
	"external_agent_stop",
	"external_agent_compare",
];

const STUBS = {
	"@earendil-works/pi-coding-agent": `export function keyHint(k, d) { return k + " " + d; }`,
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

const MOCK_PI_SCRIPT = `#!/usr/bin/env node
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
	buffer += chunk;
	const lines = buffer.split("\\n");
	buffer = lines.pop() || "";
	for (const line of lines) {
		if (!line.trim()) continue;
		let frame;
		try { frame = JSON.parse(line); } catch { continue; }
		if (frame.type === "get_state") {
			send({ type: "response", command: "get_state", success: true, id: frame.id, data: { model: { provider: "mock", id: "m", contextWindow: 262144 }, isStreaming: false } });
		} else if (frame.type === "prompt") {
			send({ type: "response", command: "prompt", id: frame.id, success: true });
			send({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "OK" }] } });
			send({ type: "agent_settled" });
		} else if (frame.type === "abort") {
			send({ type: "response", command: "abort", success: true, id: frame.id });
		} else if (frame.id) {
			send({ type: "response", command: frame.type, success: true, id: frame.id, data: {} });
		}
	}
});
`;

function walkFiles(dir, base = dir) {
	const out = [];
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) out.push(...walkFiles(full, base));
		else if (entry.isFile()) out.push(path.relative(base, full));
	}
	return out.sort();
}

function realpathExisting(p) {
	return fs.realpathSync(p);
}

function isInside(child, parent) {
	const rel = path.relative(realpathExisting(parent), realpathExisting(child));
	return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function runCmd(command, args, options = {}) {
	const result = spawnSync(command, args, {
		encoding: "utf8",
		timeout: 60_000,
		...options,
		env: options.env ?? process.env,
	});
	if (result.error || result.status !== 0) {
		throw new Error(
			`Command failed (${command} ${args.join(" ")}): status=${result.status} signal=${result.signal}\n` +
				`error: ${result.error?.message ?? "none"}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
		);
	}
	return result;
}

function runGit(args, options = {}) {
	return runCmd("git", args, options).stdout.trim();
}

function checkStructure(stagedDir) {
	assert.ok(fs.existsSync(stagedDir), `Staged directory does not exist: ${stagedDir}`);
	assert.ok(fs.statSync(stagedDir).isDirectory(), `Staged path is not a directory: ${stagedDir}`);

	const pkgJsonPath = path.join(stagedDir, "package.json");
	assert.ok(fs.existsSync(pkgJsonPath), `Missing package.json in ${stagedDir}`);
	const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8"));
	assert.match(pkg.version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/, `Invalid semver version: ${pkg.version}`);
	assert.equal(pkg.type, "module", "package.json type must be module");
	assert.equal(pkg.main, "./dist/index.js", "package.json main must be ./dist/index.js");
	assert.deepEqual(pkg.pi?.extensions, ["./dist/index.js"], "pi.extensions must be ['./dist/index.js']");
	for (const key of ["dependencies", "devDependencies", "scripts"]) {
		assert.ok(!(key in pkg), `Staged package.json must NOT have "${key}"`);
	}
	for (const peer of HOST_PEERS) {
		assert.equal(pkg.peerDependencies?.[peer], "*", `peerDependencies["${peer}"] must be "*"`);
	}

	const files = walkFiles(stagedDir);
	const tsFiles = files.filter((f) => /\.(?:ts|tsx|mts|cts)$/.test(f));
	assert.deepEqual(tsFiles, [], `Staged package must contain zero TypeScript files, found: ${tsFiles.join(", ")}`);

	const required = [
		"dist/index.js",
		"skills/external-agent/SKILL.md",
		"hooks/codebuddy-readonly.js",
		...TEMPLATE_NAMES.map((n) => `templates/${n}.md`),
	];
	for (const rel of required) {
		const full = path.join(stagedDir, rel);
		assert.ok(fs.existsSync(full) && fs.statSync(full).isFile(), `Missing required staged file: ${rel}`);
		assert.ok(fs.statSync(full).size > 0, `Required staged file is empty: ${rel}`);
	}
	return { version: pkg.version, files };
}

async function checkBundleLoad(stagedDir, tmpRoot) {
	const entryPath = path.join(stagedDir, "dist/index.js");
	let hooks;
	let deregistered = false;
	const deregister = () => {
		if (!deregistered && hooks) {
			deregistered = true;
			hooks.deregister();
		}
	};

	const savedPath = process.env.PATH;
	let sessionStarted = false;
	let handlers;
	try {
		hooks = registerHooks({
			resolve(specifier, context, nextResolve) {
				if (Object.prototype.hasOwnProperty.call(STUBS, specifier)) {
					return { url: `stub:${specifier}`, shortCircuit: true };
				}
				return nextResolve(specifier, context);
			},
			load(url, context, nextLoad) {
				if (url.startsWith("stub:")) {
					return { format: "module", source: STUBS[url.slice(5)], shortCircuit: true };
				}
				return nextLoad(url, context);
			},
		});
		let mod;
		try {
			mod = await import(`${pathToFileURL(entryPath).href}?smoke=${Date.now()}`);
		} finally {
			deregister();
		}
		assert.equal(typeof mod.default, "function", "Bundle must have a default extension export function");

		const tools = new Map();
		const commands = new Map();
		const handlersMap = new Map();
		handlers = handlersMap;
		const activeTools = [...tools.keys()];
		const mockPi = {
			registerTool: (tool) => tools.set(tool.name, tool),
			registerCommand: (name, def) => commands.set(name, def),
			registerMessageRenderer: () => {},
			on: (event, handler) => handlersMap.set(event, handler),
			sendMessage: () => {},
			getActiveTools: () => activeTools.slice(),
			setActiveTools: (next) => {
				activeTools.length = 0;
				activeTools.push(...next);
			},
			exec: async () => ({ stdout: "", stderr: "", code: 0 }),
		};
		mod.default(mockPi);

		assert.equal(tools.size, 7, `Expected 7 tools, got ${tools.size}: ${[...tools.keys()].join(", ")}`);
		for (const name of tools.keys()) {
			assert.ok(name.startsWith("external_agent_"), `Unexpected tool name: ${name}`);
		}
		for (const name of EXPECTED_TOOLS) {
			assert.ok(tools.has(name), `Missing expected tool: ${name}`);
		}
		assert.ok(commands.has("external_agent_stats"), "Missing external_agent_stats command");
		assert.ok(commands.has("external_agent_fleet"), "Missing external_agent_fleet command");

		const discover = handlersMap.get("resources_discover");
		assert.equal(typeof discover, "function", "resources_discover handler not registered");
		const discovered = await discover({ type: "resources_discover" });
		const skillPaths = discovered?.skillPaths ?? [];
		const stagedSkill = path.join(stagedDir, "skills/external-agent/SKILL.md");
		assert.ok(
			skillPaths.some((p) => fs.existsSync(p) && realpathExisting(p) === realpathExisting(stagedSkill)),
			`resources_discover did not return staged skill path (${stagedSkill}); got ${JSON.stringify(skillPaths)}`,
		);

		const binDir = path.join(tmpRoot, "mock-bin");
		const tmpWork = path.join(tmpRoot, "bundle-work");
		fs.mkdirSync(binDir, { recursive: true });
		fs.mkdirSync(tmpWork, { recursive: true });
		const mockPiBin = path.join(binDir, "pi");
		fs.writeFileSync(mockPiBin, MOCK_PI_SCRIPT, { mode: 0o755 });
		fs.chmodSync(mockPiBin, 0o755);
		process.env.PATH = `${binDir}${path.delimiter}${savedPath ?? ""}`;

		const sessionStart = handlersMap.get("session_start");
		const sessionShutdown = handlersMap.get("session_shutdown");
		const ctx = {
			mode: "print",
			hasUI: false,
			cwd: tmpWork,
			sessionManager: { getSessionDir: () => undefined },
			ui: { notify: () => {} },
		};
		if (typeof sessionStart === "function") {
			await sessionStart({ reason: "startup" }, ctx);
			sessionStarted = true;
		}
		const startTool = tools.get("external_agent_start");
		const result = await startTool.execute(
			"smoke-t",
			{ agent: "pi", task: "template smoke", template: "evidence-research", mode: "readonly", notify: "off" },
			undefined,
			undefined,
			ctx,
		);
		assert.notEqual(result.details?.refused, true, `Dispatch refused: ${JSON.stringify(result.details)}`);
		const dispatch = result.details?.task?.dispatch;
		assert.ok(dispatch, `Missing dispatch receipt in result: ${JSON.stringify(result).slice(0, 500)}`);
		assert.equal(typeof dispatch.template, "string", `dispatch.template missing: ${JSON.stringify(dispatch)}`);
		assert.ok(dispatch.template.startsWith("evidence-research@"), `Unexpected dispatch.template: ${dispatch.template}`);

		const templateText = fs.readFileSync(path.join(stagedDir, "templates/evidence-research.md"), "utf8");
		const bodySnippet = templateText.includes("You are a research worker")
			? "You are a research worker"
			: templateText.slice(0, 40);
		assert.ok(dispatch.prompt.includes(bodySnippet), `dispatch.prompt missing template body snippet "${bodySnippet}"`);
		assert.notEqual(dispatch.prompt, "template smoke", "dispatch.prompt was not wrapped by template");
		if (typeof sessionShutdown === "function") {
			await sessionShutdown({ reason: "quit" }, ctx);
			sessionStarted = false;
		}
		return true;
	} finally {
		process.env.PATH = savedPath;
		deregister();
		if (sessionStarted && typeof handlers?.get("session_shutdown") === "function") {
			try {
				await handlers.get("session_shutdown")({ reason: "quit" }, { hasUI: false });
			} catch {
				// best-effort cleanup
			}
		}
	}
}

function resolvePiCliPath() {
	const entry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
	let dir = path.dirname(entry);
	for (;;) {
		const pkgPath = path.join(dir, "package.json");
		if (fs.existsSync(pkgPath)) {
			const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
			if (pkg.name === "@earendil-works/pi-coding-agent") {
				const binRel = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.pi ?? Object.values(pkg.bin ?? {})[0];
				if (!binRel) throw new Error("@earendil-works/pi-coding-agent package.json is missing bin.pi");
				const cli = path.resolve(dir, binRel);
				if (!fs.existsSync(cli)) throw new Error(`pi CLI entry not found at ${cli}`);
				return cli;
			}
		}
		const parent = path.dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	throw new Error(`Could not locate @earendil-works/pi-coding-agent package.json starting from ${entry}`);
}

function runPi(piCli, args, { cwd, agentDir, env = {}, timeout = 60_000 }) {
	assert.ok(typeof agentDir === "string" && path.isAbsolute(agentDir), `runPi requires absolute PI_CODING_AGENT_DIR, got ${agentDir}`);
	const tmpBase = realpathExisting(os.tmpdir());
	assert.ok(realpathExisting(path.dirname(agentDir)).startsWith(tmpBase) || agentDir.startsWith(tmpBase), `PI_CODING_AGENT_DIR must be a temp dir: ${agentDir}`);
	return runCmd(process.execPath, [piCli, ...args], {
		cwd,
		timeout,
		env: {
			...process.env,
			...env,
			PI_CODING_AGENT_DIR: agentDir,
		},
	});
}

async function stopRpcChild(child, exitPromise) {
	if (!child) return;
	try {
		child.stdin?.end();
	} catch {
		// ignore
	}
	if (child.exitCode === null && child.signalCode === null) {
		try {
			child.kill("SIGTERM");
		} catch {
			// ignore
		}
		let timer;
		await Promise.race([
			exitPromise,
			new Promise((resolve) => {
				timer = setTimeout(resolve, 3000);
			}),
		]).finally(() => clearTimeout(timer));
		if (child.exitCode === null && child.signalCode === null) {
			try {
				child.kill("SIGKILL");
			} catch {
				// ignore
			}
			await Promise.race([exitPromise, new Promise((resolve) => setTimeout(resolve, 2000))]);
		}
	}
}

async function checkRealPi(piCli, cloneDir, tmpRoot, npmCacheDir) {
	const agentDir = path.join(tmpRoot, "agent");
	const piCwd = path.join(tmpRoot, "pi-work");
	fs.mkdirSync(agentDir, { recursive: true });
	fs.mkdirSync(piCwd, { recursive: true });

	const piEnv = {
		npm_config_cache: npmCacheDir,
		npm_config_offline: "true",
		npm_config_update_notifier: "false",
		npm_config_audit: "false",
	};

	const installOut = runPi(piCli, ["install", cloneDir, "--no-approve"], { cwd: piCwd, agentDir, env: piEnv }).stdout;
	const settingsPath = path.join(agentDir, "settings.json");
	assert.ok(fs.existsSync(settingsPath), `pi install did not create settings.json. stdout: ${installOut}`);
	const settings = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
	const packages = Array.isArray(settings.packages) ? settings.packages : [];
	const cloneReal = realpathExisting(cloneDir);
	const sourceMatches = packages.some((entry) => {
		const source = typeof entry === "string" ? entry : entry?.source;
		if (typeof source !== "string") return false;
		const candidates = [source, path.resolve(agentDir, source), path.resolve(piCwd, source)];
		for (const c of candidates) {
			try {
				if (realpathExisting(c) === cloneReal) return true;
			} catch {
				// path may be relative in an unexpected base
			}
		}
		return source === cloneDir || source.endsWith(`${path.sep}${path.basename(cloneDir)}`);
	});
	assert.ok(
		sourceMatches,
		`settings.json packages did not reference ${cloneDir}: ${JSON.stringify(packages)}`,
	);

	const listResult = runPi(piCli, ["list", "-na"], { cwd: piCwd, agentDir, env: piEnv });
	const listOut = `${listResult.stdout}\n${listResult.stderr}`;
	// Local-path installs are listed by their source path (../work/git-clone), git/npm ones by name.
	assert.ok(
		listOut.includes("pi-external-agent") ||
			listOut.includes("external-agent") ||
			listOut.includes(path.basename(cloneDir)) ||
			listOut.includes(cloneReal),
		`pi list output did not mention package or clone path:\n${listOut}`,
	);

	// Real RPC session: extension auto-load from settings + slash commands without LLM turns.
	const child = spawn(process.execPath, [piCli, "--mode", "rpc", "--no-session", "-na"], {
		cwd: piCwd,
		env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
		stdio: ["pipe", "pipe", "pipe"],
	});
	const exitPromise = new Promise((resolve) => {
		child.once("exit", (code, signal) => resolve({ code, signal }));
	});

	let lineBuf = "";
	let rawTail = "";
	let errTail = "";
	let exited = null;
	const records = [];
	const waiters = new Set();
	const recordListeners = new Set();

	child.stdout.setEncoding("utf8");
	child.stdout.on("data", (chunk) => {
		rawTail = (rawTail + chunk).slice(-12_000);
		lineBuf += chunk;
		const lines = lineBuf.split("\n");
		lineBuf = lines.pop() ?? "";
		for (const rawLine of lines) {
			const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
			if (!line.trim()) continue;
			let record;
			try {
				record = JSON.parse(line);
			} catch {
				continue;
			}
			records.push(record);
			for (const listener of [...recordListeners]) listener(record);
		}
	});
	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (chunk) => {
		errTail = (errTail + chunk).slice(-8_000);
	});
	child.once("exit", (code, signal) => {
		exited = { code, signal };
		const err = new Error(`pi RPC exited early (code=${code}, signal=${signal}).\nstdout tail:\n${rawTail}\nstderr tail:\n${errTail}`);
		for (const w of [...waiters]) {
			clearTimeout(w.timer);
			waiters.delete(w);
			w.reject(err);
		}
	});

	function sendRpc(obj) {
		if (exited || child.exitCode !== null) {
			throw new Error(`pi RPC already exited. stdout tail:\n${rawTail}\nstderr tail:\n${errTail}`);
		}
		child.stdin.write(`${JSON.stringify(obj)}\n`);
	}

	function waitFor(pred, timeoutMs = 15_000, fromIndex = 0) {
		const existing = records.slice(fromIndex).find(pred);
		if (existing) return Promise.resolve(existing);
		return new Promise((resolve, reject) => {
			const w = {
				pred,
				fromIndex,
				resolve,
				reject,
				timer: setTimeout(() => {
					waiters.delete(w);
					recordListeners.delete(onRecord);
					try {
						child.kill("SIGKILL");
					} catch {
						// ignore
					}
					reject(new Error(`Timed out waiting for RPC record after ${timeoutMs}ms.\nstdout tail:\n${rawTail}\nstderr tail:\n${errTail}`));
				}, timeoutMs),
			};
			function onRecord(record) {
				if (records.indexOf(record) < w.fromIndex) return;
				if (!w.pred(record)) return;
				clearTimeout(w.timer);
				waiters.delete(w);
				recordListeners.delete(onRecord);
				w.resolve(record);
			}
			waiters.add(w);
			recordListeners.add(onRecord);
		});
	}

	try {
		sendRpc({ type: "get_commands", id: "gc1" });
		const gcResp = await waitFor((r) => r.type === "response" && r.id === "gc1");
		assert.equal(gcResp.success, true, `get_commands failed: ${JSON.stringify(gcResp)}`);
		const commands = gcResp.data?.commands ?? [];
		const cloneRealForSource = realpathExisting(cloneDir);
		for (const name of ["external_agent_stats", "external_agent_fleet"]) {
			const cmd = commands.find((c) => c.name === name && c.source === "extension");
			assert.ok(cmd, `Missing extension command "${name}" in get_commands: ${JSON.stringify(commands.map((c) => ({ name: c.name, source: c.source })))}`);
			const src = cmd.sourceInfo ?? {};
			const pathOk = typeof src.path === "string" && isInside(src.path, cloneRealForSource);
			assert.ok(
				pathOk || src.origin === "package",
				`Command ${name} sourceInfo did not point inside installed clone or package origin: ${JSON.stringify(src)} (clone ${cloneRealForSource})`,
			);
		}

		const skillCmd = commands.find((c) => c.source === "skill" && typeof c.name === "string" && c.name.includes("external-agent"));
		assert.ok(skillCmd, `Missing skill:external-agent command: ${JSON.stringify(commands.filter((c) => c.source === "skill"))}`);
		const skillInfo = skillCmd.sourceInfo ?? {};
		let skillMd = null;
		for (const candidate of [skillInfo.path, skillInfo.baseDir ? path.join(skillInfo.baseDir, "SKILL.md") : undefined]) {
			if (candidate && path.basename(candidate) === "SKILL.md" && fs.existsSync(candidate)) {
				skillMd = candidate;
				break;
			}
		}
		assert.ok(skillMd, `Skill SKILL.md not found on disk from sourceInfo: ${JSON.stringify(skillInfo)}`);
		assert.ok(isInside(skillMd, cloneRealForSource), `Skill ${skillMd} is not inside installed clone ${cloneRealForSource}`);

		const idx1 = records.length;
		sendRpc({ type: "prompt", message: "/external_agent_stats", id: "p1" });
		const p1 = await waitFor((r) => r.type === "response" && r.id === "p1");
		assert.equal(p1.success, true, `/external_agent_stats failed: ${JSON.stringify(p1)}`);
		const notify1 = await waitFor(
			(r) => r.type === "extension_ui_request" && r.method === "notify" && String(r.message).includes("external-agent stats"),
			10_000,
			idx1,
		);
		assert.ok(notify1, "Expected external-agent stats notify");
		assert.equal(records.slice(idx1).some((r) => r.type === "agent_start"), false, "/external_agent_stats triggered an LLM agent_start");

		const idx2 = records.length;
		sendRpc({ type: "prompt", message: "/external_agent_fleet", id: "p2" });
		const p2 = await waitFor((r) => r.type === "response" && r.id === "p2");
		assert.equal(p2.success, true, `/external_agent_fleet failed: ${JSON.stringify(p2)}`);
		await waitFor(
			(r) => r.type === "extension_ui_request" && r.method === "notify" && String(r.message).includes("External agents"),
			10_000,
			idx2,
		);
		assert.equal(records.slice(idx2).some((r) => r.type === "agent_start"), false, "/external_agent_fleet triggered an LLM agent_start");

		// pi warns (and duplicates modules) when typebox/pi-* peers are in `dependencies` instead of peerDependencies "*".
		const hostWarnings = [...records.map((r) => JSON.stringify(r)), errTail].filter((text) =>
			text.includes("Host-provided extension packages"),
		);
		assert.deepEqual(hostWarnings, [], `pi emitted host-provided package warning:\n${hostWarnings.join("\n")}`);
	} finally {
		await stopRpcChild(child, exitPromise);
	}
	return true;
}

export async function runSmoke({ dir, keep = false } = {}) {
	const stagedDir = path.resolve(process.cwd(), dir ?? "dist-pi-package");
	const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-ea-smoke-")));
	try {
		const { version, files } = checkStructure(stagedDir);
		const installedChecks = ["staged-structure"];

		await checkBundleLoad(stagedDir, tmpRoot);
		installedChecks.push("bundle-load-skill-and-template");

		// Step 3: git branch/tag checkout + pi's exact offline npm install command.
		const workDir = path.join(tmpRoot, "work");
		const seedDir = path.join(workDir, "seed");
		const remoteDir = path.join(workDir, "remote.git");
		const cloneDir = path.join(workDir, "git-clone");
		const npmCacheDir = path.join(tmpRoot, "npm-cache");
		fs.mkdirSync(seedDir, { recursive: true });
		fs.cpSync(stagedDir, seedDir, { recursive: true });

		try {
			runGit(["init", "-b", "pi-package"], { cwd: seedDir });
		} catch {
			runGit(["init"], { cwd: seedDir });
			runGit(["checkout", "-b", "pi-package"], { cwd: seedDir });
		}
		runGit(["config", "user.name", "Prebuilt Smoke"], { cwd: seedDir });
		runGit(["config", "user.email", "prebuilt-smoke@example.invalid"], { cwd: seedDir });
		runGit(["config", "commit.gpgsign", "false"], { cwd: seedDir });
		runGit(["config", "tag.gpgsign", "false"], { cwd: seedDir });
		runGit(["add", "-A"], { cwd: seedDir });
		runGit(["commit", "-m", "stage"], { cwd: seedDir });
		const tag = `pi-v${version}`;
		runGit(["tag", "-a", tag, "-m", `v${version}`], { cwd: seedDir });

		runGit(["clone", "--bare", seedDir, remoteDir], { cwd: workDir });
		runGit(["--git-dir=" + remoteDir, "show-ref", "--verify", "refs/heads/pi-package"], { cwd: workDir });
		runGit(["--git-dir=" + remoteDir, "show-ref", "--verify", `refs/tags/${tag}`], { cwd: workDir });

		runGit(["clone", "--branch", tag, "--depth", "1", "--single-branch", remoteDir, cloneDir], { cwd: workDir });
		const clonePkg = JSON.parse(fs.readFileSync(path.join(cloneDir, "package.json"), "utf8"));
		assert.deepEqual(clonePkg.pi?.extensions, ["./dist/index.js"], "Cloned tag package.json pi.extensions mismatch");
		assert.equal(fs.existsSync(path.join(cloneDir, "src")), false, "Cloned tag unexpectedly contains src/ directory");

		const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";
		runCmd(npmBin, ["install", "--omit=dev", "--legacy-peer-deps", "--no-audit", "--no-fund"], {
			cwd: cloneDir,
			env: {
				...process.env,
				npm_config_cache: npmCacheDir,
				npm_config_offline: "true",
				npm_config_update_notifier: "false",
				npm_config_audit: "false",
			},
			timeout: 60_000,
		});
		const hostScopeDir = path.join(cloneDir, "node_modules", "@earendil-works");
		if (fs.existsSync(hostScopeDir)) {
			assert.deepEqual(fs.readdirSync(hostScopeDir), [], "npm install created host peer shadow packages in clone node_modules/@earendil-works");
		}

		const tagCommit = runGit(["--git-dir=" + remoteDir, "rev-parse", `refs/tags/${tag}^{}`], { cwd: workDir });
		const cloneHead = runGit(["rev-parse", "HEAD"], { cwd: cloneDir });
		assert.equal(cloneHead, tagCommit, "Clone HEAD must match tag target commit");

		// Rolling branch advances without moving the pinned version tag.
		fs.writeFileSync(path.join(seedDir, "rolling-branch-marker.txt"), "branch advanced after tag\n");
		runGit(["add", "rolling-branch-marker.txt"], { cwd: seedDir });
		runGit(["commit", "-m", "advance pi-package branch"], { cwd: seedDir });
		runGit(["push", remoteDir, "pi-package"], { cwd: seedDir });
		const tagCommitAfter = runGit(["--git-dir=" + remoteDir, "rev-parse", `refs/tags/${tag}^{}`], { cwd: workDir });
		const branchHeadAfter = runGit(["--git-dir=" + remoteDir, "rev-parse", "refs/heads/pi-package"], { cwd: workDir });
		assert.equal(tagCommitAfter, tagCommit, "Pinned release tag moved after branch push");
		assert.notEqual(branchHeadAfter, tagCommit, "Rolling pi-package branch did not advance");
		installedChecks.push("git-offline-npm-install-and-tag-pinning");

		// Step 4: real pi CLI install + RPC command verification.
		const piCli = resolvePiCliPath();
		await checkRealPi(piCli, cloneDir, tmpRoot, npmCacheDir);
		installedChecks.push("real-pi-install-list-rpc");

		return { version, stagedFiles: files, stagedDir, installedChecks };
	} finally {
		if (!keep) {
			try {
				fs.rmSync(tmpRoot, { recursive: true, force: true });
			} catch (err) {
				console.error(`Warning: failed to clean smoke temp dir ${tmpRoot}: ${err?.message ?? err}`);
			}
		} else {
			console.error(`Kept smoke temp dir: ${tmpRoot}`);
		}
	}
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const args = process.argv.slice(2);
	let dir = path.resolve("dist-pi-package");
	let keep = false;
	for (let i = 0; i < args.length; i++) {
		if (args[i] === "--dir") {
			const next = args[++i];
			if (!next) {
				console.error("--dir requires a directory path");
				process.exit(1);
			}
			dir = path.resolve(process.cwd(), next);
		} else if (args[i] === "--keep") {
			keep = true;
		} else {
			console.error(`Unknown argument: ${args[i]}`);
			process.exit(1);
		}
	}
	runSmoke({ dir, keep })
		.then((summary) => {
			console.log(`Smoke OK: prebuilt pi-external-agent v${summary.version} at ${summary.stagedDir}`);
			console.log(`  staged files: ${summary.stagedFiles.length}`);
			console.log(`  checks passed: ${summary.installedChecks.join(", ")}`);
		})
		.catch((err) => {
			console.error(err instanceof Error ? err.stack || err.message : String(err));
			process.exitCode = 1;
		});
}
