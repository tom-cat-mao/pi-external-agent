/**
 * Persistent session drivers for external agents, and the registry that names
 * them.
 *
 * The one-shot transport in hub/registry.ts spawns a headless process and
 * treats its exit as completion. That shape cannot steer a run or ask a
 * follow-up: by the time the answer exists, the process — and its conversation
 * — is gone. These drivers keep a long-lived stdio session alive instead, so
 * the completion signal moves from "process exited" to "turn ended" while the
 * process stays up for follow-ups.
 *
 * Five wire protocols, one interface:
 *
 *   PiRpcDriver           pi --mode rpc        — line JSON commands + events
 *   CodexAppServerDriver  codex app-server     — JSON-RPC 2.0, experimental
 *   AcpDriver             codebuddy/dsh/kimi — JSON-RPC 2.0 ACP over stdio
 *   ClaudeStreamJsonDriver claude              — LF stream-json (anthropic contract)
 *   QoderStreamJsonDriver  qoder               — LF stream-json with version gate
 *
 * Facts verified by hand against the installed binaries
 * (pi 1.12.0, codex 0.153.4, codebuddy 2.192.0), including
 * the deviations that only showed up when actually running them:
 *
 *   pi       -> the argv prompt is NOT executed in rpc mode; the task has to go
 *               in as {"type":"prompt"} on stdin after startup. `follow_up` only
 *               drains while the agent is running, so a follow-up on an idle
 *               session must be sent as `prompt` (falling back to `follow_up`
 *               if the agent turns out to be busy). `agent_settled` is the
 *               settle signal.
 *   codex    -> initialize -> `initialized` notification -> thread/start ->
 *               turn/start. Steering requires expectedTurnId to match the active
 *               turn; turn/completed (status completed|interrupted|failed) is the
 *               settle signal and the process stays up.
 *   codebuddy-> ACP (--acp, verified 2.192.0): tiers via --permission-mode
 *               (dontAsk/acceptEdits/fullAccess) verified by session/set_config_option
 *               mode; model and thought_level set per session against advertised
 *               configOptions; steering is session/steer with contentBlocks and
 *               {steered:true|false}, never a concurrent session/prompt.
 *   dsh      -> `--profile acp` (verified 0.4.0-rc.1): standard ACP v1, with
 *               sessionCapabilities close/list/resume and no advertised steer
 *               method. One prompt may be in flight, so steering is explicitly
 *               unsupported while follow-up works. session/new returns model
 *               and reasoning_effort configOptions; both travel through
 *               session/set_config_option. DSH_PERMISSION_MODE carries the tier,
 *               and the last `--patch` overlay replaces the permission row so a
 *               profile default cannot outrank it.
 *   kimi     -> `kimi acp` (a SUBCOMMAND, not `--acp`; source-verified against
 *               MoonshotAI/kimi-code @2.11.1): ACP v1, sessions persist, four
 *               modes (default/plan/auto/yolo) under session/set_mode (plan
 *               conflict names plan in data.details), fail-closed
 *               request_permission, a `thinking` config option validated against
 *               session/new's advertisement, a raw model id on `model`, steering
 *               over `_session/steering` when top-level `_meta.steering.supported`
 *               is true, and notices via `session.notices` capability.
 *
 * Steering is never an immediate interrupt. Every dialect delivers at a step
 * boundary (between tool calls), so a steer cannot cancel a bash command that is
 * already running — only change what the agent does next.
 */

import { ADAPTERS, buildReadonlySettings, dshEffortCandidates, dshPermissionMode, type AgentId, type Effort, type Mode } from "../adapters.ts";
import { dshOverlayPath, prepareDshLaunch, type DshProfile } from "../dsh-launch.ts";
import { formatCandidateList, resolveModel, type ModelChoice } from "../model-resolve.ts";
import type { SessionDriver, SteerResult } from "./base.ts";
import { PiRpcDriver } from "./pi-rpc.ts";
import { CodexAppServerDriver } from "./codex-app-server.ts";
import { ACP_METHODS, AcpDriver, type AcpConfigOption } from "./acp.ts";
import { ClaudeStreamJsonDriver, QoderStreamJsonDriver } from "./stream-json.ts";

/**
 * The dsh profile a persistent session boots. One constant, because the spawn's
 * argv and the anchor probe have to name the same composition.
 */
const DSH_ACP_PROFILE: DshProfile = "acp";

// ---------------------------------------------------------------------------
// kimi session vocabulary
// ---------------------------------------------------------------------------

/**
 * kimi's ACP tier names (packages/acp-server/src/modes.ts, kimi-code 2.11.1).
 * Only the three tiers below are requested, so `default` is never set explicitly.
 * plan is what confines direct readonly edits: its guard vetoes Write/Edit before
 * approval, where `git-cwd-write-approve` approves in-workspace edits unasked.
 */
const KIMI_MODE_IDS: Record<Mode, string> = { readonly: "plan", write: "auto", yolo: "yolo" };

function kimiModeId(mode: Mode): string {
	return KIMI_MODE_IDS[mode];
}

/**
 * The one session/set_mode rejection kimi's configure phase tolerates: the
 * session is ALREADY in the mode that was requested, so there is nothing left
 * to set (set_mode is not idempotent, and a session can boot in a mode of its
 * own). kimi does not put that text in the JSON-RPC error message — a plan→plan
 * conflict arrives as message "Internal error" with "Already in plan mode" in
 * data.details, which the plumbing surfaces alongside the message.
 *
 * The requested mode id has to be named by the rejection. "already in" some
 * OTHER mode means the session is somewhere else than what was asked for, which
 * is precisely the case the fail-closed policy must not swallow.
 */
function kimiBenignModeRejection(message: string, modeId: string): boolean {
	const requested = modeId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return new RegExp(`\\balready\\b[\\s\\S]*\\bin\\b[\\s\\S]*\\b${requested}\\b`, "i").test(message);
}

/** Find one config option by its ACP id. */
function configOptionOf(configOptions: AcpConfigOption[], configId: string): AcpConfigOption | undefined {
	return configOptions.find((entry) => entry && typeof entry === "object" && (entry.id === configId || entry.configId === configId));
}

/** Flatten simple option lists and ACP's grouped option lists into values. */
function optionValues(raw: unknown): string[] {
	if (!Array.isArray(raw)) return [];
	const values: string[] = [];
	for (const entry of raw) {
		if (typeof entry === "string") {
			if (entry) values.push(entry);
			continue;
		}
		if (!entry || typeof entry !== "object") continue;
		const record = entry as Record<string, unknown>;
		if (Array.isArray(record.options)) {
			values.push(...optionValues(record.options));
			continue;
		}
		const value = record.value ?? record.id ?? record.name;
		if (typeof value === "string" && value) values.push(value);
	}
	return values;
}

/**
 * The values one config option advertises, read from whichever shape the
 * session describes them in (simple `values`, ACP's `options`, or grouped
 * model option lists). An unadvertised option yields [].
 */
function advertisedConfigValues(configOptions: AcpConfigOption[], configId: string): string[] {
	const option = configOptionOf(configOptions, configId);
	return optionValues(option?.values ?? option?.options);
}

interface AcpModelChoice {
	value: string;
	name: string;
	provider?: string;
}

/** Flatten the model selector, retaining each choice's provider group. */
function modelChoices(configOptions: AcpConfigOption[]): AcpModelChoice[] {
	const option = configOptionOf(configOptions, "model");
	const raw = option?.options ?? option?.values;
	if (!Array.isArray(raw)) return [];
	const choices: AcpModelChoice[] = [];
	const visit = (entries: unknown[], provider?: string): void => {
		for (const entry of entries) {
			if (!entry || typeof entry !== "object") continue;
			const record = entry as Record<string, unknown>;
			const group = typeof record.group === "string" ? record.group : provider;
			if (Array.isArray(record.options)) {
				visit(record.options, group);
				continue;
			}
			if (typeof record.value !== "string" || typeof record.name !== "string") continue;
			choices.push({ value: record.value, name: record.name, ...(group === undefined ? {} : { provider: group }) });
		}
	};
	visit(raw);
	return choices;
}

function modelChoiceLabel(choice: AcpModelChoice): string {
	return choice.provider ? `${choice.provider}/${choice.name}` : choice.name;
}

/**
 * Resolve the public model string against what session/new advertised. Tiered
 * fuzzy matching accepts the exact opaque selector, unique name/provider/name,
 * normalized/tail-segment matches, or unique multi-token matches, and fails
 * closed on ambiguity. Raw ids are never forwarded.
 */
function resolveModelChoice(configOptions: AcpConfigOption[], requested: string): AcpModelChoice {
	const choices = modelChoices(configOptions);
	if (choices.length === 0) {
		throw new Error(`dsh session/new advertised no model choices; cannot forward model "${requested}"`);
	}
	const candidates: ModelChoice[] = choices.map((choice) => ({
		value: choice.value,
		label: modelChoiceLabel(choice),
		name: choice.name,
		provider: choice.provider,
	}));
	const resolved = resolveModel(requested, candidates);
	if (resolved.ok) {
		return {
			value: resolved.choice.value,
			name: resolved.choice.name ?? resolved.choice.label,
			...(resolved.choice.provider ? { provider: resolved.choice.provider } : {}),
		};
	}
	if (resolved.kind === "ambiguous") {
		throw new Error(
			`dsh model "${requested}" is ambiguous across providers (${formatCandidateList(resolved.matches)}); ` +
				"pass provider/model or the exact advertised selector value",
		);
	}
	const label = choices.length <= 10 ? "available" : "closest";
	throw new Error(
		`dsh does not advertise model "${requested}" for this session; ${label}: ${formatCandidateList(resolved.suggestions)}`,
	);
}

function kimiEffortRefusal(token: string, offered: string[]): string {
	return (
		`kimi does not offer thinking effort "${token}" on this session: ` +
		(offered.length > 0 ? `session/new advertised ${offered.join(", ")}.` : "session/new advertised no thinking vocabulary.") +
		" The request is refused rather than sent, and the session was not started."
	);
}

/**
 * The `thinking` value for a requested level. Deliberately the level's own name:
 * kimi 2.11.1 advertises per-model thinking values (`off` plus model efforts, or
 * `off`/`on`), so re-spelling the level would diverge from the advertisement — the
 * driver sends what was asked and refuses when the session does not advertise it.
 */
export function kimiThinkingToken(effort: Effort): string {
	return effort;
}

const KIMI_STEER_UNSUPPORTED_REASON =
	"kimi session did not advertise steering (initialize _meta.steering.supported !== true); " +
	"use external_agent_follow_up after the current turn settles.";

function kimiSteerParseResponse(res: unknown): SteerResult {
	const record = (res ?? {}) as { outcome?: unknown; reason?: unknown };
	if (record.outcome === "injected") {
		return {
			accepted: true,
			note: "accepted by kimi _session/steering; guidance enters the steer loop at the next step boundary (not confirmed model-applied yet)",
		};
	}
	if (record.outcome === "promptRequired" && record.reason === "noRunningTurn") {
		return {
			accepted: false,
			reason: "active turn already ended before kimi could accept the steer (noRunningTurn); no prompt was auto-submitted",
		};
	}
	return {
		accepted: false,
		reason: `unexpected kimi _session/steering response (${JSON.stringify(res)?.slice(0, 120) ?? String(res)}); no guidance confirmed delivered`,
	};
}

/**
 * A logged-out kimi answers session/new with -32000, whose message is an auth
 * complaint; the JSON-RPC plumbing carries the message but not the code, so the
 * hint is matched on the text. Anything else keeps its original failure — a
 * wrong "run kimi login" on an unrelated error would send the caller in circles.
 */
function kimiLoginHint(err: Error): string | undefined {
	if (!/\blog ?in\b|\bsign ?in\b|logged out|unauthori?zed|authenticat|credential|api[- ]?key/i.test(err.message)) return undefined;
	return `${err.message} — kimi is not signed in. Run \`kimi login\` and retry.`;
}

// ---------------------------------------------------------------------------
// codebuddy session vocabulary (verified on 2.192.0)
// ---------------------------------------------------------------------------

export function codebuddyModeId(mode: Mode): string {
	if (mode === "readonly") return "dontAsk";
	if (mode === "write") return "acceptEdits";
	return "fullAccess";
}

export function codebuddyEffortToken(effort: Effort): string {
	// CodeBuddy thought_level spells Off "disabled"; other levels use their own names.
	return effort === "off" ? "disabled" : effort;
}

function findCodebuddyConfigOption(configOptions: AcpConfigOption[], id: string, category?: string): AcpConfigOption | undefined {
	return configOptions.find(
		(entry) =>
			entry &&
			typeof entry === "object" &&
			(entry.id === id || entry.configId === id || (category !== undefined && entry.category === category)),
	);
}

function codebuddyFlatValues(option: AcpConfigOption | undefined): string[] {
	if (!option) return [];
	const values: string[] = [];
	if (Array.isArray(option.values)) {
		for (const value of option.values) if (typeof value === "string" && value) values.push(value);
	}
	const visit = (raw: unknown): void => {
		if (!Array.isArray(raw)) return;
		for (const entry of raw) {
			if (typeof entry === "string") {
				if (entry) values.push(entry);
				continue;
			}
			if (!entry || typeof entry !== "object") continue;
			const record = entry as { value?: unknown; options?: unknown };
			if (Array.isArray(record.options)) visit(record.options);
			else if (typeof record.value === "string" && record.value) values.push(record.value);
		}
	};
	visit(option.options);
	return values;
}

/**
 * Agents that run over a persistent session. Everything else keeps the
 * one-shot spawn path in hub/registry.ts.
 */
export const SESSION_DRIVERS: Partial<Record<AgentId, () => SessionDriver>> = {
	pi: () => new PiRpcDriver(),
	codex: () => new CodexAppServerDriver(),
	codebuddy: () =>
		new AcpDriver({
			id: "codebuddy",
			baseArgv: (input) => {
				// Mode is pinned at spawn and verified via session/set_config_option in
				// configureSession. Model and effort travel per session so thought_level
				// options are validated for the selected model (CLI --effort off is
				// silently ignored by CodeBuddy 2.192).
				if (input.mode === "readonly") {
					return ["--permission-mode", "dontAsk", "--settings", buildReadonlySettings()];
				}
				return ["--permission-mode", codebuddyModeId(input.mode)];
			},
			steerViaConcurrentPrompt: false,
			steerRpc: {
				method: ACP_METHODS.sessionSteer,
				buildParams: (message) => ({ contentBlocks: [{ type: "text", text: message }] }),
				parseResponse: (res) => {
					const record = res && typeof res === "object" ? (res as Record<string, unknown>) : undefined;
					if (record?.steered === true) {
						return {
							accepted: true,
							note: "accepted by codebuddy session/steer (steered:true); queued for the active turn at the next model step boundary (not confirmed model-applied yet)",
						};
					}
					const reason = typeof record?.reason === "string" ? record.reason : undefined;
					return {
						accepted: false,
						reason: `codebuddy session/steer not applied (${reason ?? "not steerable"}): active turn already ended or is not steerable`,
					};
				},
			},
			configureSession: async ({ sessionId, mode, effort, model, configOptions, call }) => {
				let advertised = configOptions;
				const modeId = codebuddyModeId(mode);
				const modeRes = await call(ACP_METHODS.sessionSetConfigOption, { sessionId, configId: "mode", value: modeId });
				if (!Array.isArray(modeRes?.configOptions)) {
					throw new Error(`codebuddy session/set_config_option mode did not return configOptions; cannot verify mode "${modeId}" before prompt`);
				}
				advertised = modeRes.configOptions as AcpConfigOption[];
				const actualMode = findCodebuddyConfigOption(advertised, "mode", "mode")?.currentValue;
				if (actualMode !== modeId) {
					throw new Error(`codebuddy session mode after set_config_option is "${String(actualMode)}", expected "${modeId}"`);
				}

				if (model) {
					const offeredModels = codebuddyFlatValues(findCodebuddyConfigOption(advertised, "model", "model"));
					// CodeBuddy accepts unknown model strings without error, so validate against advertised options.
					if (!offeredModels.includes(model)) {
						throw new Error(
							`codebuddy model "${model}" is not advertised by this session (available: ${offeredModels.join(", ") || "none"}). Refusing start.`,
						);
					}
					const modelRes = await call(ACP_METHODS.sessionSetConfigOption, { sessionId, configId: "model", value: model });
					if (Array.isArray(modelRes?.configOptions)) advertised = modelRes.configOptions as AcpConfigOption[];
					const actualModel = findCodebuddyConfigOption(advertised, "model", "model")?.currentValue;
					if (actualModel !== model) {
						throw new Error(`codebuddy model after set_config_option is "${String(actualModel)}", expected "${model}"`);
					}
				}

				if (effort) {
					const token = codebuddyEffortToken(effort);
					// Read thought_level AFTER model set: its options are model-specific and the server accepts unadvertised levels.
					const thoughtOption = findCodebuddyConfigOption(advertised, "thought_level");
					const offered = codebuddyFlatValues(thoughtOption);
					if (!thoughtOption || !offered.includes(token)) {
						const currentModel = String(findCodebuddyConfigOption(advertised, "model", "model")?.currentValue ?? model ?? "session-default");
						throw new Error(
							`codebuddy does not offer thought_level "${token}" on model "${currentModel}" (effort "${effort}", model-dependent options); ` +
								`advertised thought_level values: ${offered.join(", ") || "none"}. Refusing start rather than dropping effort.`,
						);
					}
					const effortRes = await call(ACP_METHODS.sessionSetConfigOption, { sessionId, configId: "thought_level", value: token });
					if (!Array.isArray(effortRes?.configOptions)) {
						throw new Error(`codebuddy session/set_config_option thought_level "${token}" did not return configOptions to verify`);
					}
					advertised = effortRes.configOptions as AcpConfigOption[];
					const actualEffort = findCodebuddyConfigOption(advertised, "thought_level")?.currentValue;
					if (actualEffort !== token) {
						throw new Error(`codebuddy thought_level after set_config_option is "${String(actualEffort)}", expected "${token}"`);
					}
				}
			},
		}),
	claude: () => new ClaudeStreamJsonDriver(),
	qoder: () => new QoderStreamJsonDriver(),
	dsh: () =>
		new AcpDriver({
			id: "dsh",
			// dsh spells the ACP entry as a profile rather than a flag, and --patch is
			// a LAUNCHER flag, so both belong in the entry argv. The overlay pins the
			// permission row before any session can be created.
			acpArgv: ["--profile", DSH_ACP_PROFILE, "--patch", dshOverlayPath()],
			// ACP config options carry the model and effort per session; there is no
			// startup model or effort flag on this CLI.
			baseArgv: () => [],
			// Provisioning runs before the spawn and is lazy/idempotent. readonly and
			// write refuse if the composition anchor cannot prove the permission row
			// and env hooks; yolo warns because it promises no confinement.
			prepare: (input) => {
				const launch = prepareDshLaunch(DSH_ACP_PROFILE, input.mode);
				if (!launch.ok) throw new Error(launch.reason);
				return {
					// DSH_HOME is deleted, not set: an ambient value would point the
					// child at a home that was neither provisioned nor anchored.
					env: { DSH_PERMISSION_MODE: dshPermissionMode(input.mode), DSH_HOME: undefined },
					...(launch.warning ? { warning: launch.warning } : {}),
				};
			},
			// readonly and write deny every permission escalation. write's guarantee
			// is workspace-write, not "workspace-write unless the model asks for
			// full access"; yolo is the only mode that may allow the escalation.
			failClosedPermissionModes: ["readonly", "write"],
			// One in-flight prompt is all ACP allows and dsh advertises no steer
			// method. Never pretend a second prompt is mid-run guidance.
			steerViaConcurrentPrompt: false,
			configureSession: async ({ sessionId, model, effort, configOptions, call }) => {
				let advertised = configOptions;
				if (model) {
					const choice = resolveModelChoice(configOptions, model);
					const updated = await call(ACP_METHODS.sessionSetConfigOption, {
						sessionId,
						configId: "model",
						value: choice.value,
					});
					if (!Array.isArray(updated?.configOptions)) {
						throw new Error("dsh session/set_config_option model returned no configOptions");
					}
					advertised = updated.configOptions as AcpConfigOption[];
				}
				if (effort) {
					// Resolve against the POST-MODEL-SET vocabulary: dsh replaces
					// reasoning_effort options when the model changes. Never send ""
					// (Provider default can think) and never guess an unadvertised token.
					const offered = advertisedConfigValues(advertised, "reasoning_effort");
					const candidates = dshEffortCandidates(effort);
					const token = candidates.find((candidate) => offered.includes(candidate));
					if (!token) {
						throw new Error(
							`dsh does not offer reasoning effort "${effort}" for this session (candidates tried: ${candidates.join(", ")}): ` +
								(offered.length > 0 ? `the selected model advertised ${offered.join(", ")}.` : "the selected model advertised no reasoning_effort values.") +
								" The request is refused rather than downgraded, and the session was not started.",
						);
					}
					const updatedEffort = await call(ACP_METHODS.sessionSetConfigOption, {
						sessionId,
						configId: "reasoning_effort",
						value: token,
					});
					if (!Array.isArray(updatedEffort?.configOptions)) {
						throw new Error("dsh session/set_config_option reasoning_effort returned no configOptions");
					}
					const effortOption = (updatedEffort.configOptions as AcpConfigOption[]).find(
						(entry) => entry && typeof entry === "object" && (entry.id === "reasoning_effort" || entry.configId === "reasoning_effort"),
					);
					if (!effortOption || effortOption.currentValue !== token) {
						throw new Error(
							`dsh session/set_config_option reasoning_effort did not apply "${token}" ` +
								`(currentValue ${String(effortOption?.currentValue)}); the session start is refused before any prompt.`,
						);
					}
				}
			},
		}),
	kimi: () =>
		new AcpDriver({
			id: "kimi",
			// `kimi acp` is a SUBCOMMAND (source-verified against kimi-code 2.11.1); the
			// `--acp` flag every other dialect but dsh uses does not exist here.
			acpArgv: ["acp"],
			// No startup flags at all: the model and the effort level travel per
			// session in the configure phase below.
			baseArgv: () => [],
			prepare: (input) => ({
				env: {
					// A self-update inside a spawned session would swap the binary
					// under a live process; the run must never trigger one.
					KIMI_CODE_NO_AUTO_UPDATE: "1",
					// Effort travels per session, so an ambient value must not be
					// the one in force. Only stripped when this start sets effort
					// itself: a request that named no level asked for no override,
					// and keeps the environment it was given.
					...(input.effort ? { KIMI_MODEL_THINKING_EFFORT: undefined } : {}),
				},
			}),
			// readonly is plan mode plus this driver refusing every permission
			// request; write/yolo let the harness's own asks through, because
			// those tiers permit them.
			failClosedPermissionModes: ["readonly"],
			// kimi's set_mode is not idempotent (plan while in plan throws) and a
			// session can boot in a mode of its own. Only a rejection that names
			// the requested mode as already in force is benign; any other mode,
			// effort or model rejection fails the start.
			benignModeRejection: kimiBenignModeRejection,
			sessionNewHint: kimiLoginHint,
			// Concurrent session/prompt during an active turn is rejected (-32600);
			// steering goes through _session/steering only when advertised.
			steerViaConcurrentPrompt: false,
			sessionNotices: true,
			steerExtension: {
				method: "_session/steering",
				isSupported: (init) =>
					(init as { _meta?: { steering?: { supported?: unknown } } } | undefined)?._meta?.steering?.supported === true,
				unsupportedReason: KIMI_STEER_UNSUPPORTED_REASON,
				parseResponse: kimiSteerParseResponse,
			},
			configureSession: async ({ sessionId, mode, effort, model, configOptions, setMode, call }) => {
				// The tier first: a session can boot in a configured/managed mode,
				// so set the requested mode before model, effort and prompt.
				await setMode(kimiModeId(mode));
				// The model next, because the thinking vocabulary is advertised
				// per session for its model: an updated list from this response is
				// the one the effort token below is checked against. kimi takes a
				// RAW model id here, not dsh's [provider, model] pair.
				let advertised = configOptions;
				if (model) {
					const updated = await call(ACP_METHODS.sessionSetConfigOption, { sessionId, configId: "model", value: model });
					if (Array.isArray(updated?.configOptions)) advertised = updated.configOptions as AcpConfigOption[];
				}
				if (effort) {
					const token = kimiThinkingToken(effort);
					const offered = advertisedConfigValues(advertised, "thinking");
					if (!offered.includes(token)) throw new Error(kimiEffortRefusal(token, offered));
					await call(ACP_METHODS.sessionSetConfigOption, { sessionId, configId: "thinking", value: token });
				}
			},
		}),
};

export const SESSION_AGENT_IDS = Object.keys(SESSION_DRIVERS) as AgentId[];

export const STEER_AGENT_IDS = SESSION_AGENT_IDS.filter((id) => ADAPTERS[id].session?.steer);
export const FOLLOWUP_AGENT_IDS = SESSION_AGENT_IDS.filter((id) => ADAPTERS[id].session?.followUp);

export function hasSessionDriver(agent: AgentId): boolean {
	return SESSION_DRIVERS[agent] !== undefined;
}

export type { SessionDriver, SessionStartInput, SteerResult, TurnOutcome } from "./base.ts";
