import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { assertSafeOutputDir, buildPiPackage } from "../scripts/build-pi-package-release.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const rootPkg = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8"));
const HOST_PEERS = ["@earendil-works/pi-coding-agent", "@earendil-works/pi-ai", "@earendil-works/pi-tui", "typebox"];
const TEMPLATE_NAMES = ["board-entry", "evidence-research", "relay-envelope", "review-report", "verify-report"];

const STUBS: Record<string, string> = {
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

const MOCK_PI = `#!/usr/bin/env node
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

const tempDirs = new Set<string>();

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.add(dir);
	return dir;
}

function rmDir(dir: string): void {
	try {
		rmSync(dir, { recursive: true, force: true });
	} catch {
		// best-effort cleanup
	}
}

afterEach(() => {
	for (const dir of [...tempDirs]) {
		rmDir(dir);
		tempDirs.delete(dir);
	}
});

function walkFiles(dir: string, base = dir): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) out.push(...walkFiles(full, base));
		else if (entry.isFile()) out.push(path.relative(base, full));
	}
	return out.sort();
}

function assertStagedPackageJson(pkg: Record<string, any>): void {
	assert.equal(typeof pkg.version, "string");
	assert.equal(pkg.version, rootPkg.version);
	assert.equal(pkg.version, "0.13.0");
	assert.equal(pkg.type, "module");
	assert.equal(pkg.main, "./dist/index.js");
	assert.deepEqual(pkg.pi?.extensions, ["./dist/index.js"]);
	for (const absent of ["dependencies", "devDependencies", "scripts"]) {
		assert.ok(!(absent in pkg), `package.json must not have ${absent}`);
	}
	assert.deepEqual(pkg.peerDependencies, Object.fromEntries(HOST_PEERS.map((p) => [p, "*"])));
	for (const peer of HOST_PEERS) {
		assert.equal(pkg.peerDependencies[peer], "*");
	}
}

function assertRequiredStagedFiles(outDir: string): void {
	const files = walkFiles(outDir);
	assert.deepEqual(
		files.filter((f) => /\.(?:ts|tsx|mts|cts)$/.test(f)),
		[],
		"staged package must contain no TypeScript sources",
	);
	const required = [
		"dist/index.js",
		"skills/external-agent/SKILL.md",
		"hooks/codebuddy-readonly.js",
		...TEMPLATE_NAMES.map((n) => `templates/${n}.md`),
	];
	for (const rel of required) {
		const full = path.join(outDir, rel);
		assert.ok(existsSync(full) && statSync(full).isFile(), `missing required staged file: ${rel}`);
		assert.ok(statSync(full).size > 0, `staged file is empty: ${rel}`);
	}
}

test("buildPiPackage produces a clean staged layout with host peers external", async () => {
	const tmpRoot = makeTempDir("prebuilt-layout-");
	const outDir = path.join(tmpRoot, "staged");
	const info = await buildPiPackage({ outDir, repoRoot });
	assert.equal(info.version, rootPkg.version);
	assert.equal(info.entryPath, path.join(outDir, "dist/index.js"));
	assert.equal(existsSync(outDir), true);

	const stagedPkg = JSON.parse(readFileSync(path.join(outDir, "package.json"), "utf8"));
	assertStagedPackageJson(stagedPkg);
	assertRequiredStagedFiles(outDir);

	const bundle = readFileSync(info.entryPath, "utf8");
	assert.ok(bundle.trim().length > 0, "dist/index.js must be non-empty");
	const specs: string[] = [];
	for (const re of [/^\s*import\s+[^'"]*from\s*["']([^"']+)["']/gm, /^\s*import\s*["']([^"']+)["']/gm]) {
		for (const match of bundle.matchAll(re)) specs.push(match[1]);
	}
	for (const spec of specs) {
		if (spec.startsWith("./") || spec.startsWith("../") || spec.startsWith("node:")) continue;
		assert.ok(HOST_PEERS.includes(spec), `Unexpected bare static import in bundle: ${spec}`);
	}
});

test("assertSafeOutputDir rejects unsafe targets and leaves repo intact", () => {
	const tmpRoot = makeTempDir("prebuilt-safe-dir-");
	const forbidden = [
		"",
		"   ",
		repoRoot,
		path.dirname(repoRoot),
		path.join(repoRoot, "src"),
		path.join(repoRoot, "scripts"),
		os.homedir(),
	];
	for (const target of forbidden) {
		assert.throws(() => assertSafeOutputDir(target, repoRoot), `expected assertSafeOutputDir to reject ${JSON.stringify(target)}`);
	}
	assert.ok(existsSync(path.join(repoRoot, "src/index.ts")), "src/index.ts must still exist after rejected safety checks");
	assert.ok(existsSync(path.join(repoRoot, "package.json")));

	const fresh = path.join(tmpRoot, "fresh-outside-repo");
	const accepted = assertSafeOutputDir(fresh, repoRoot);
	assert.equal(accepted, fresh);
});

test("bundle loads with stubbed host peers and resolves staged skill + template", async () => {
	const tmpRoot = makeTempDir("prebuilt-bundle-");
	const outDir = path.join(tmpRoot, "staged");
	const { entryPath } = await buildPiPackage({ outDir, repoRoot });

	let hooks: ReturnType<typeof registerHooks> | undefined;
	let deregistered = false;
	const deregister = () => {
		if (!deregistered && hooks) {
			deregistered = true;
			try {
				hooks.deregister();
			} catch {
				// already removed
			}
		}
	};

	const savedPath = process.env.PATH;
	let sessionStarted = false;
	let sessionShutdownHandler: ((event: { reason: string }, ctx?: unknown) => unknown) | undefined;

	try {
		hooks = registerHooks({
			resolve(specifier, context, nextResolve) {
				if (Object.prototype.hasOwnProperty.call(STUBS, specifier)) return { url: `stub:${specifier}`, shortCircuit: true };
				return nextResolve(specifier, context);
			},
			load(url, context, nextLoad) {
				if (url.startsWith("stub:")) return { format: "module", source: STUBS[url.slice(5)], shortCircuit: true };
				return nextLoad(url, context);
			},
		});
		let mod: { default: (pi: unknown) => void };
		try {
			mod = (await import(`${pathToFileURL(entryPath).href}?t=${Date.now()}-${Math.random()}`)) as typeof mod;
		} finally {
			deregister();
		}

		const tools = new Map<string, any>();
		const commands = new Map<string, any>();
		const handlers = new Map<string, (...args: any[]) => any>();
		let activeTools: string[] = [];
		const mockPi = {
			registerTool: (tool: any) => tools.set(tool.name, tool),
			registerCommand: (name: string, def: any) => commands.set(name, def),
			registerMessageRenderer: () => {},
			on: (event: string, handler: (...args: any[]) => any) => handlers.set(event, handler),
			sendMessage: () => {},
			getActiveTools: () => activeTools.slice(),
			setActiveTools: (next: string[]) => {
				activeTools = next;
			},
			exec: async () => ({ stdout: "", stderr: "", code: 0 }),
		};
		mod.default(mockPi);

		assert.equal(tools.size, 7, `expected 7 tools, got: ${[...tools.keys()].join(", ")}`);
		for (const name of tools.keys()) assert.ok(name.startsWith("external_agent_"), `unexpected tool: ${name}`);
		assert.ok(commands.has("external_agent_stats"));
		assert.ok(commands.has("external_agent_fleet"));

		const discover = handlers.get("resources_discover")!;
		const discovered = await discover({ type: "resources_discover" });
		const stagedSkill = path.join(outDir, "skills/external-agent/SKILL.md");
		const realSkill = realpathSync(stagedSkill);
		assert.ok(
			discovered.skillPaths.some((p: string) => existsSync(p) && realpathSync(p) === realSkill),
			`resources_discover returned ${JSON.stringify(discovered.skillPaths)} instead of staged ${stagedSkill}`,
		);

		const binDir = path.join(tmpRoot, "bin");
		const tmpWork = path.join(tmpRoot, "work");
		mkdirSync(binDir, { recursive: true });
		mkdirSync(tmpWork, { recursive: true });
		const mockBin = path.join(binDir, "pi");
		writeFileSync(mockBin, MOCK_PI);
		chmodSync(mockBin, 0o755);
		process.env.PATH = `${binDir}${path.delimiter}${savedPath ?? ""}`;

		const ctx = {
			mode: "print",
			hasUI: false,
			cwd: tmpWork,
			sessionManager: { getSessionDir: () => undefined },
			ui: { notify: () => {} },
		};
		const sessionStart = handlers.get("session_start");
		if (sessionStart) {
			await sessionStart({ reason: "startup" }, ctx);
			sessionStarted = true;
		}
		sessionShutdownHandler = handlers.get("session_shutdown");

		const result = await tools.get("external_agent_start").execute(
			"test-template",
			{ agent: "pi", task: "template smoke", template: "evidence-research", mode: "readonly", notify: "off" },
			undefined,
			undefined,
			ctx,
		);
		assert.notEqual(result.details?.refused, true, `dispatch was refused: ${JSON.stringify(result.details)}`);
		const dispatch = result.details?.task?.dispatch;
		assert.ok(dispatch, `expected dispatch receipt, got ${JSON.stringify(result.details)}`);
		assert.equal(typeof dispatch.template, "string");
		assert.ok(dispatch.template.startsWith("evidence-research@"), `unexpected template label ${dispatch.template}`);

		const templateText = readFileSync(path.join(outDir, "templates/evidence-research.md"), "utf8");
		const bodyMarker = templateText.includes("You are a research worker") ? "You are a research worker" : "anchor";
		assert.ok(dispatch.prompt.includes(bodyMarker), `dispatch.prompt missing template body marker "${bodyMarker}"`);
		assert.notEqual(dispatch.prompt, "template smoke");
		assert.ok(dispatch.prompt.includes("template smoke"));
	} finally {
		process.env.PATH = savedPath;
		if (sessionStarted && sessionShutdownHandler) {
			try {
				await sessionShutdownHandler({ reason: "quit" }, { hasUI: false });
			} catch {
				// best-effort session cleanup
			}
		}
		deregister();
	}
});

test("smoke script runs end-to-end against a staged temp package", async () => {
	const tmpRoot = makeTempDir("prebuilt-smoke-e2e-");
	const tmpOut = path.join(tmpRoot, "dist-pi-package");
	const scriptPath = path.join(repoRoot, "scripts/smoke-pi-package-release.mjs");

	await buildPiPackage({ outDir: tmpOut, repoRoot });
	let stdout = "";
	let stderr = "";
	try {
		stdout = execFileSync(process.execPath, [scriptPath, "--dir", tmpOut], {
			env: process.env,
			timeout: 120_000,
			stdio: "pipe",
			encoding: "utf8",
		});
	} catch (error: any) {
		stdout = String(error?.stdout ?? "");
		stderr = String(error?.stderr ?? "");
		assert.fail(
			`smoke script failed (status=${error?.status}, signal=${error?.signal}):\n` +
				`${error?.message ?? error}\n--- stdout ---\n${stdout}\n--- stderr ---\n${stderr}`,
		);
	}
	assert.ok(typeof stdout === "string" && stdout.trim().length > 0, `expected non-empty smoke summary, got stdout=${stdout} stderr=${stderr}`);
	assert.match(stdout, /Smoke OK: prebuilt pi-external-agent v0\.13\.0/);
	assert.match(stdout, /real-pi-install-list-rpc/);
});

test("root package.json also keeps host-provided packages (incl. typebox) out of dependencies", () => {
	const rootPkg = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8"));
	const hostPeers = [
		"@earendil-works/pi-coding-agent",
		"@earendil-works/pi-ai",
		"@earendil-works/pi-tui",
		"@earendil-works/pi-agent-core",
		"typebox",
	];
	for (const p of hostPeers) {
		assert.equal(rootPkg.dependencies?.[p], undefined, `dependencies must not contain host peer ${p}`);
	}
	assert.equal(rootPkg.peerDependencies.typebox, "*");
});
