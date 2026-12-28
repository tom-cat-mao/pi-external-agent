/**
 * Unit and integration tests for fuzzy model resolution (`src/model-resolve.ts`)
 * and `pi` hub wiring (`external_agent_start` and `external_agent_compare`).
 *
 * Run with `node --test test/model-resolve.test.ts`.
 */
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { formatModelResolveError, resolveModel, type ModelChoice } from "../src/model-resolve.ts";

const STUBS: Record<string, string> = {
	"@earendil-works/pi-coding-agent": `export function keyHint(key, description) { return key + " " + description; }`,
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

const moduleHooks = registerHooks({
	resolve(specifier, context, nextResolve) {
		if (Object.prototype.hasOwnProperty.call(STUBS, specifier)) return { url: `stub:${specifier}`, shortCircuit: true };
		return nextResolve(specifier, context);
	},
	load(url, context, nextLoad) {
		if (url.startsWith("stub:")) return { format: "module", source: STUBS[url.slice(5)], shortCircuit: true };
		return nextLoad(url, context);
	},
});

const hub = (await import("../src/index.ts")) as { default: (pi: unknown) => void };
const { taskRegistry } = (await import("../src/hub/registry.ts")) as {
	taskRegistry: { toolActivation?: { activated: boolean } };
};
moduleHooks.deregister();

const FIXED_TOOLS = ["external_agent_start", "external_agent_status", "external_agent_stop"];
const LAZY_TOOLS = ["external_agent_wait", "external_agent_compare", "external_agent_steer", "external_agent_follow_up"];

const tools = new Map<string, any>();
const lifecycle = new Map<string, (event: unknown) => void>();
const activeTools = new Set<string>();

function resetHost(): void {
	activeTools.clear();
	for (const name of [...FIXED_TOOLS, ...LAZY_TOOLS]) activeTools.add(name);
}

const host: Record<string, any> = {
	registerTool: (tool: any) => tools.set(tool.name, tool),
	registerMessageRenderer: () => {},
	on: (event: string, handler: (event: unknown) => void) => lifecycle.set(event, handler),
	sendMessage: () => {},
	getActiveTools: () => [...activeTools],
	setActiveTools: (names: string[]) => {
		activeTools.clear();
		for (const name of names) activeTools.add(name);
	},
};
hub.default(host);

const startSession = (event: Record<string, unknown> = {}) => lifecycle.get("session_start")!(event);

const MOCK_PI = `#!/usr/bin/env node
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let frame;
  try { frame = JSON.parse(line); } catch { return; }
  if (frame.type === "get_state") {
    process.stdout.write(JSON.stringify({ type: "response", command: "get_state", success: true, id: frame.id, data: { model: { provider: "mock", id: "mock-model", contextWindow: 262144 }, isStreaming: false } }) + "\\n");
    return;
  }
  if (frame.type === "prompt") {
    process.stdout.write(JSON.stringify({ type: "response", command: "prompt", success: true, id: frame.id }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "ok" }] } }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
  }
});
`;

let savedPath: string | undefined;
let spawnCount = 0;

function withMockPi(): string {
	const dir = mkdtempSync(path.join(tmpdir(), "model-resolve-"));
	const bin = path.join(dir, "pi");
	writeFileSync(
		bin,
		MOCK_PI.replace(
			"const readline =",
			`require("node:fs").appendFileSync(${JSON.stringify(path.join(dir, "spawns.log"))}, process.argv.slice(2).join(" ") + "\\n");\nconst readline =`,
		),
	);
	chmodSync(bin, 0o755);
	savedPath = process.env.PATH;
	process.env.PATH = `${dir}${path.delimiter}${savedPath ?? ""}`;
	spawnCount = 0;
	return dir;
}

afterEach(() => {
	lifecycle.get("session_shutdown")!({ reason: "quit" });
	if (savedPath !== undefined) {
		process.env.PATH = savedPath;
		savedPath = undefined;
	}
	void spawnCount;
});

// ---------------------------------------------------------------------------
// Pure resolver unit tests
// ---------------------------------------------------------------------------

const CATALOG: ModelChoice[] = [
	{
		value: "tomcat-openai/dog/gemini-4-hydrogen",
		label: "tomcat-openai/dog/gemini-4-hydrogen",
		id: "dog/gemini-4-hydrogen",
		name: "Gemini 4 Hydrogen",
		provider: "tomcat-openai",
	},
	{
		value: "tomcat-openai/dog/gemini-4-flash",
		label: "tomcat-openai/dog/gemini-4-flash",
		id: "dog/gemini-4-flash",
		name: "Gemini 4 Flash",
		provider: "tomcat-openai",
	},
	{
		value: "tomcat-anthropic/dog/claude-sonnet-5-5",
		label: "tomcat-anthropic/dog/claude-sonnet-5-5",
		id: "dog/claude-sonnet-5-5",
		name: "Claude Sonnet 5.5",
		provider: "tomcat-anthropic",
	},
	{
		value: "tomcat-anthropic/dog/claude-sonnet-4-5",
		label: "tomcat-anthropic/dog/claude-sonnet-4-5",
		id: "dog/claude-sonnet-4-5",
		name: "Claude Sonnet 4.5",
		provider: "tomcat-anthropic",
	},
	{
		value: "provider-a/shared-model",
		label: "provider-a/shared-model",
		id: "shared-model",
		name: "shared-model",
		provider: "provider-a",
	},
	{
		value: "provider-b/shared-model",
		label: "provider-b/shared-model",
		id: "shared-model",
		name: "shared-model",
		provider: "provider-b",
	},
	{
		value: "openrouter/llama-3:free",
		label: "openrouter/llama-3:free",
		id: "llama-3:free",
		name: "Llama 3 Free",
		provider: "openrouter",
	},
];

test("resolveModel Tier 0: exact value, label, id, and ambiguous id across providers", () => {
	const byValue = resolveModel("tomcat-openai/dog/gemini-4-hydrogen", CATALOG);
	assert.equal(byValue.ok, true);
	if (byValue.ok) {
		assert.equal(byValue.exact, true);
		assert.equal(byValue.choice.value, "tomcat-openai/dog/gemini-4-hydrogen");
	}

	const byId = resolveModel("dog/gemini-4-flash", CATALOG);
	assert.equal(byId.ok, true);
	if (byId.ok) {
		assert.equal(byId.exact, true);
		assert.equal(byId.choice.value, "tomcat-openai/dog/gemini-4-flash");
	}

	// Ambiguous exact id across providers must NOT fall through
	const amb = resolveModel("shared-model", CATALOG);
	assert.equal(amb.ok, false);
	if (!amb.ok) {
		assert.equal(amb.kind, "ambiguous");
		if (amb.kind === "ambiguous") {
			assert.equal(amb.matches.length, 2);
		}
	}
});

test("resolveModel Tier 1: case-insensitive, separator normalization, and tail segment", () => {
	for (const query of ["gemini-4-hydrogen", "GEMINI_4_HYDROGEN", "gemini 4 hydrogen"]) {
		const res = resolveModel(query, CATALOG);
		assert.equal(res.ok, true, `expected "${query}" to resolve`);
		if (res.ok) {
			assert.equal(res.exact, false);
			assert.equal(res.choice.value, "tomcat-openai/dog/gemini-4-hydrogen");
		}
	}
});

test("resolveModel Tier 2: multi-token and dot-separated version matching", () => {
	const hydrogen = resolveModel("Hydrogen", CATALOG);
	assert.equal(hydrogen.ok, true);
	if (hydrogen.ok) assert.equal(hydrogen.choice.value, "tomcat-openai/dog/gemini-4-hydrogen");

	const sonnet55 = resolveModel("sonnet 5.5", CATALOG);
	assert.equal(sonnet55.ok, true);
	if (sonnet55.ok) assert.equal(sonnet55.choice.value, "tomcat-anthropic/dog/claude-sonnet-5-5");

	const openaiFlash = resolveModel("openai flash", CATALOG);
	assert.equal(openaiFlash.ok, true);
	if (openaiFlash.ok) assert.equal(openaiFlash.choice.value, "tomcat-openai/dog/gemini-4-flash");

	const amb = resolveModel("sonnet", CATALOG);
	assert.equal(amb.ok, false);
	if (!amb.ok) {
		assert.equal(amb.kind, "ambiguous");
		if (amb.kind === "ambiguous") assert.equal(amb.matches.length, 2);
	}
});

test("formatModelResolveError: truncation (+N more) and small vs large catalog suggestions", () => {
	const many: ModelChoice[] = Array.from({ length: 12 }, (_, i) => ({
		value: `p${i}/gemini-${i}`,
		label: `p${i}/gemini-${i}`,
		id: `gemini-${i}`,
		name: `Gemini ${i}`,
		provider: `p${i}`,
	}));

	const amb = resolveModel("gemini", many);
	assert.equal(amb.ok, false);
	if (!amb.ok) {
		const msg = formatModelResolveError(amb, { agent: "pi", totalChoices: many.length });
		assert.match(msg, /ambiguous \(12 matches:/);
		assert.match(msg, /\+4 more/);
	}

	const notFoundLarge = resolveModel("nonexistent-gemini-99", many);
	assert.equal(notFoundLarge.ok, false);
	if (!notFoundLarge.ok) {
		const msg = formatModelResolveError(notFoundLarge, { agent: "pi", totalChoices: many.length });
		assert.match(msg, /closest:/);
		assert.equal(notFoundLarge.suggestions.length, 8);
	}

	const notFoundSmall = resolveModel("nonexistent", CATALOG);
	assert.equal(notFoundSmall.ok, false);
	if (!notFoundSmall.ok) {
		const msg = formatModelResolveError(notFoundSmall, { agent: "pi", totalChoices: CATALOG.length });
		assert.match(msg, /available:/);
		assert.equal(notFoundSmall.suggestions.length, CATALOG.length);
	}
});

// ---------------------------------------------------------------------------
// pi hub integration tests (external_agent_start & external_agent_compare)
// ---------------------------------------------------------------------------

const PI_REGISTRY_MODELS = CATALOG.map((c) => ({
	id: c.id!,
	name: c.name!,
	provider: c.provider!,
}));

function makeCtx(cwd: string, models?: typeof PI_REGISTRY_MODELS) {
	return {
		cwd,
		sessionManager: { getSessionDir: () => undefined },
		...(models ? { modelRegistry: { getAvailable: () => models } } : {}),
	};
}

test("pi external_agent_start: fuzzy match + :thinking suffix + honest receipt", async () => {
	const dir = withMockPi();
	resetHost();
	startSession();

	const res = await tools.get("external_agent_start").execute(
		"call-1",
		{ agent: "pi", task: "say ok", model: "hydrogen:high" },
		undefined,
		undefined,
		makeCtx(dir, PI_REGISTRY_MODELS),
	);

	assert.equal(res.details.kind, "external-agent-start");
	const dispatch = res.details.task.dispatch;
	assert.equal(dispatch.model.requested, "hydrogen:high");
	assert.match(dispatch.model.note, /Resolved "hydrogen:high" -> "tomcat-openai\/dog\/gemini-4-hydrogen:high"/);

	// Wait briefly for driver.start() to populate argv
	const waitTool = tools.get("external_agent_wait");
	await waitTool.execute("w1", { taskIds: [res.details.task.taskId], timeout: 5 }, undefined, undefined, makeCtx(dir));
	const status = await tools.get("external_agent_status").execute(
		"s1",
		{ taskId: res.details.task.taskId },
		undefined,
		undefined,
		makeCtx(dir),
	);
	const argv: string[] = status.details.task.dispatch.argv;
	const modelFlagIdx = argv.indexOf("--model");
	assert.ok(modelFlagIdx !== -1);
	assert.equal(argv[modelFlagIdx + 1], "tomcat-openai/dog/gemini-4-hydrogen:high");
});

test("pi external_agent_start: preserves non-thinking :free suffix", async () => {
	const dir = withMockPi();
	resetHost();
	startSession();

	const res = await tools.get("external_agent_start").execute(
		"call-free",
		{ agent: "pi", task: "say ok", model: "llama-3:free" },
		undefined,
		undefined,
		makeCtx(dir, PI_REGISTRY_MODELS),
	);

	assert.equal(res.details.kind, "external-agent-start");
	assert.match(res.details.task.dispatch.model.note, /Resolved "llama-3:free" -> "openrouter\/llama-3:free"/);
});

test("pi external_agent_start: refuses ambiguous and unknown models before spawn and lazy activation", async () => {
	const dir = withMockPi();
	resetHost();
	startSession();
	assert.equal(taskRegistry.toolActivation?.activated, false);

	const amb = await tools.get("external_agent_start").execute(
		"call-amb",
		{ agent: "pi", task: "say ok", model: "sonnet" },
		undefined,
		undefined,
		makeCtx(dir, PI_REGISTRY_MODELS),
	);
	assert.equal(amb.details.refused, true);
	assert.match(amb.content[0].text, /ambiguous/);
	assert.match(amb.content[0].text, /claude-sonnet-5-5/);
	assert.equal(taskRegistry.toolActivation?.activated, false);

	const notFound = await tools.get("external_agent_start").execute(
		"call-nf",
		{ agent: "pi", task: "say ok", model: "does-not-exist" },
		undefined,
		undefined,
		makeCtx(dir, PI_REGISTRY_MODELS),
	);
	assert.equal(notFound.details.refused, true);
	assert.match(notFound.content[0].text, /not found/);
	assert.equal(taskRegistry.toolActivation?.activated, false);
});

test("pi external_agent_start: falls back to pass-through when modelRegistry is absent", async () => {
	const dir = withMockPi();
	resetHost();
	startSession();

	const res = await tools.get("external_agent_start").execute(
		"call-fallback",
		{ agent: "pi", task: "say ok", model: "custom-provider/custom-model" },
		undefined,
		undefined,
		makeCtx(dir, undefined),
	);
	assert.equal(res.details.kind, "external-agent-start");
	assert.equal(res.details.task.dispatch.model.requested, "custom-provider/custom-model");
	assert.equal(res.details.task.dispatch.model.note, "Passed to the persistent session at startup.");
});

test("pi external_agent_compare: resolves fuzzy model and records refused ambiguous slot", async () => {
	const dir = withMockPi();
	resetHost();
	startSession();

	const res = await tools.get("external_agent_compare").execute(
		"cmp-1",
		{
			task: "say ok",
			agents: [
				{ agent: "pi", mode: "readonly", model: "sonnet 5.5" },
				{ agent: "pi", mode: "readonly", model: "shared-model" },
			],
			timeout: 10,
		},
		undefined,
		undefined,
		makeCtx(dir, PI_REGISTRY_MODELS),
	);

	assert.equal(res.details.kind, "external-agent-compare");
	const results = res.details.results;
	assert.equal(results.length, 2);

	const okSlot = results[0];
	assert.equal(okSlot.refused, false);
	assert.equal(okSlot.state, "done");
	assert.equal(okSlot.dispatch.model.requested, "sonnet 5.5");
	assert.match(okSlot.dispatch.model.note, /Resolved "sonnet 5\.5" -> "tomcat-anthropic\/dog\/claude-sonnet-5-5"/);

	const refusedSlot = results[1];
	assert.equal(refusedSlot.refused, true);
	assert.match(refusedSlot.reason, /ambiguous/);
});
