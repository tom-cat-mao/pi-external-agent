/**
 * LF stream-json drivers: claude and qoder. Both keep one long-lived process
 * whose stdin carries user messages and control requests, and read `result`
 * records as the turn's settle signal.
 *
 * The two are deliberately kept in one file: they share the control-request
 * waiter shape, the initialize handshake, and the assistant/result framing.
 *
 * claude: initialize handshake + system/init events; can_use_tool control
 * requests (uuid-based); user message frames with uuid for steering/follow-up;
 * result records with usage/cost fields. No version gate for steer, effort
 * levels low|medium|high|xhigh|max, permission tiers dontAsk/acceptEdits/
 * bypassPermissions.
 *
 * qoder: the same framing with a version gate on mid-run steering
 * (qodercli stable >= 1.2.6) and a permission-mode argv the driver builds.
 * Qoder 1.2.7 HeadlessSession has no `initialize` control request and emits
 * system/init lazily after the first user message.
 */

import { randomUUID } from "node:crypto";
import { ADAPTERS, qoderEffortArg, qoderPermissionArgs, type AgentEvent, type Mode } from "../adapters.ts";
import {
	COMMAND_TIMEOUT_MS,
	HANDSHAKE_TIMEOUT_MS,
	MAX_THOUGHT_CHARS,
	StdioProcess,
	type SessionDriver,
	type SessionStartInput,
	type SteerResult,
	type TurnOutcome,
} from "./base.ts";

// ---------------------------------------------------------------------------
// claude --input-format stream-json (persistent session)
// ---------------------------------------------------------------------------

/**
 * claude stream-json protocol driver, aligned with qoder's approach.
 * Verified against official Anthropic Code docs that describe:
 *   - initialize handshake + system/init events
 *   - can_use_tool control requests (uuid-based)
 *   - user message frames with uuid for steering/follow-up
 *   - result records with usage/cost fields
 *
 * Key differences from qoder:
 *   - No version gate for steer (claude always supports it over stream-json)
 *   - effort levels: low|medium|high|xhigh|max (no ultracode in pi domain)
 *   - permission tiers map directly: dontAsk/acceptEdits/bypassPermissions
 */
function contextWindowFromModelUsage(obj: any, model: string | undefined): number | undefined {
	const usage = obj?.modelUsage;
	if (!usage || typeof usage !== "object" || Array.isArray(usage)) return undefined;
	const entries = Object.entries(usage).filter(([key]) => key !== QODER_SYNTHETIC_MODEL);
	if (entries.length === 0) return undefined;
	const chosen = (model ? entries.find(([key]) => key === model) : undefined) ?? entries[0];
	const record = chosen[1] as Record<string, unknown> | undefined;
	const raw = record?.contextWindow ?? record?.context_window;
	return typeof raw === "number" && raw > 0 ? raw : undefined;
}

const CLAUDE_PERMISSION_MODES: Record<Mode, string> = {
	readonly: "dontAsk",
	write: "acceptEdits",
	yolo: "bypassPermissions",
};

export class ClaudeStreamJsonDriver extends StdioProcess implements SessionDriver {
	readonly cwdForwardedToCli = false;
	readonly stdinFormat = "stream-json";

	private readonly eventCbs: Array<(event: AgentEvent) => void> = [];
	private readonly turnEndCbs: Array<(outcome: TurnOutcome) => void> = [];
	private readonly controlWaiters = new Map<string, ClaudeControlWaiter>();
	private readonly steers = new Set<string>();
	private readonly cliCapabilities = new Set<string>();
	private active = false;
	private cancelRequested = false;
	private turnStarted = false;
	private bootFailure: string | undefined;
	private truncated = false;
	private initVersion: string | undefined;
	private initRequestId: string | undefined;
	private modelSeen: string | undefined;
	private contextWindowSeen: number | undefined;
	private lastContextTokens: number | undefined;
	private lastUsageMessageId: string | undefined;
	private lastCostTotal = 0;

	get currentModel(): string | undefined {
		return this.modelSeen;
	}
	get contextWindow(): number | undefined {
		return this.contextWindowSeen;
	}
	get contextTokens(): number | undefined {
		return this.lastContextTokens;
	}
	private mode: Mode = "yolo";
	private initResolve: (() => void) | undefined;
	private initReject: ((err: Error) => void) | undefined;
	private controlSeq = 0;

	get steerUnavailableReason(): string | undefined {
		// claude stream-json has no known steer blockers; return undefined.
		return undefined;
	}

	onEvent(cb: (event: AgentEvent) => void): void {
		this.eventCbs.push(cb);
	}

	onTurnEnd(cb: (outcome: TurnOutcome) => void): void {
		this.turnEndCbs.push(cb);
	}

	buildArgv(input: SessionStartInput): string[] {
		if (!Object.hasOwn(CLAUDE_PERMISSION_MODES, input.mode)) {
			throw new Error(`claude stream-json: unsupported permission mode ${String(input.mode)}`);
		}
		if (input.effort !== undefined && !(ADAPTERS.claude.supportedEfforts ?? []).includes(input.effort)) {
			throw new Error(`claude stream-json: unsupported effort ${String(input.effort)}`);
		}
		const argv = [
			"-p",
			"--output-format",
			"stream-json",
			"--verbose",
			"--input-format",
			"stream-json",
			"--permission-mode",
			CLAUDE_PERMISSION_MODES[input.mode],
			"--permission-prompts",
			"host",
		];
		if (input.model) argv.push("--model", input.model);
		if (input.effort !== undefined) argv.push("--effort", input.effort);
		return argv;
	}

	async start(input: SessionStartInput): Promise<void> {
		// Fail closed on mode/effort before any child process is spawned.
		const argv = this.buildArgv(input);
		this.mode = input.mode;
		this.bootFailure = undefined;
		this.lastCostTotal = 0;
		this.lastContextTokens = undefined;
		this.lastUsageMessageId = undefined;
		this.cliCapabilities.clear();
		this.steers.clear();
		const ready = this.awaitInit();
		this.spawnProcess(ADAPTERS.claude.bin, argv, input.cwd);
		const initId = `c${++this.controlSeq}`;
		this.initRequestId = initId;
		this.writeLine({ type: "control_request", request_id: initId, request: { subtype: "initialize" } });
		await ready;
		if (this.bootFailure) throw new Error(this.bootFailure);
		if (!this.alive) throw new Error(this.spawnError ?? "the claude session exited before the first turn");
		if (this.cancelRequested) return;
		this.turnStarted = true;
		this.markActive();
		this.sendUserMessage(input.task);
	}

	private awaitInit(): Promise<void> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const done = () => {
			if (timer) clearTimeout(timer);
			timer = undefined;
			this.initResolve = undefined;
			this.initReject = undefined;
		};
		return new Promise<void>((resolve, reject) => {
			this.initResolve = () => {
				done();
				resolve();
			};
			this.initReject = (err: Error) => {
				done();
				reject(err);
			};
			timer = setTimeout(() => {
				this.failBoot(`claude: initialize handshake timed out after ${HANDSHAKE_TIMEOUT_MS}ms`);
			}, HANDSHAKE_TIMEOUT_MS);
			timer.unref?.();
		});
	}

	async followUp(message: string): Promise<void> {
		if (!this.alive) throw new Error("the claude session process is gone");
		if (this.active) throw new Error("a turn is still running; use external_agent_steer instead");
		this.cancelRequested = false;
		this.markActive();
		this.sendUserMessage(message);
	}

	async steer(message: string): Promise<SteerResult> {
		if (!this.active) return { accepted: false, reason: "no turn is currently running" };
		if (!this.alive) return { accepted: false, reason: "the claude session process is gone" };
		// claude has no steer blockers
		this.steers.add(this.sendUserMessage(message, { priority: "next", shouldQuery: false }));
		return {
			accepted: true,
			note:
				"sent with priority next and shouldQuery false: queued for the next step boundary of the active turn, not confirmed applied. " +
				"It never interrupts and never starts a turn of its own, so guidance that misses this turn stays as context for the next user message.",
		};
	}

	async cancel(): Promise<void> {
		if (!this.alive) return;
		this.cancelRequested = true;
		try {
			const response = await this.controlRequest({ subtype: "interrupt", cancel_queued: true }, 5_000);
			if (response?.subtype === "error") {
				this.emit({ kind: "warning", text: `claude interrupt request failed: ${String(response.error ?? "unknown error")}` });
				return;
			}
			const payload = response?.response;
			if (payload && typeof payload === "object") {
				if (Array.isArray(payload.cancelled)) {
					for (const id of payload.cancelled) if (typeof id === "string") this.steers.delete(id);
				}
				if (Array.isArray(payload.still_queued) && payload.still_queued.length > 0) {
					this.emit({
						kind: "warning",
						text: `claude interrupt left ${payload.still_queued.length} message(s) still-queued`,
					});
				}
			}
		} catch (err) {
			this.emit({
				kind: "warning",
				text: `claude interrupt request failed or timed out: ${err instanceof Error ? err.message : String(err)}`,
			});
		}
	}

	protected override onProcessExit(): void {
		for (const [id, waiter] of this.controlWaiters) {
			clearTimeout(waiter.timer);
			waiter.resolve({ subtype: "error", error: this.spawnError ?? "session process exited" });
			this.controlWaiters.delete(id);
		}
		const stderrDetail = this.stderr
			.trim()
			.split("\n")
			.map((line) => line.trim())
			.find(Boolean);
		const message =
			this.spawnError ??
			`the claude session exited before the handshake or the turn ended${stderrDetail ? `: ${stderrDetail.slice(0, 300)}` : ""}`;
		if (this.initResolve !== undefined) this.failBoot(message);
		this.settle({ status: "failed", error: message });
	}

	protected handleLine(line: string): void {
		let obj: any;
		try {
			obj = JSON.parse(line);
		} catch {
			return;
		}
		if (!obj || typeof obj !== "object") return;

		if (obj.type === "system" && obj.subtype === "init") {
			if (typeof obj.model === "string" && obj.model && obj.model !== QODER_SYNTHETIC_MODEL) this.modelSeen = obj.model;
			if (typeof obj.claude_code_version === "string" && obj.claude_code_version) this.initVersion = obj.claude_code_version;
			if (Array.isArray(obj.capabilities)) {
				for (const cap of obj.capabilities) if (typeof cap === "string") this.cliCapabilities.add(cap);
			}
			return;
		}
		if (obj.type === "assistant" && obj.parent_tool_use_id == null) {
			if (typeof obj.message?.model === "string" && obj.message.model && obj.message.model !== QODER_SYNTHETIC_MODEL) {
				this.modelSeen = obj.message.model;
			}
			if (obj.aborted === true) this.truncated = true;
			else if (Array.isArray(obj.message?.content)) this.truncated = false;
			const usage = obj.message?.usage;
			if (usage && typeof usage === "object") {
				const messageId = typeof obj.message?.id === "string" ? obj.message.id : undefined;
				if (messageId === undefined || messageId !== this.lastUsageMessageId) {
					if (messageId !== undefined) this.lastUsageMessageId = messageId;
					const tokens =
						(typeof usage.input_tokens === "number" ? usage.input_tokens : 0) +
						(typeof usage.cache_read_input_tokens === "number" ? usage.cache_read_input_tokens : 0) +
						(typeof usage.cache_creation_input_tokens === "number" ? usage.cache_creation_input_tokens : 0);
					this.lastContextTokens = tokens;
				}
			}
		}
		if (obj.type === "control_request") {
			this.handleControlRequest(obj);
			return;
		}
		if (obj.type === "control_cancel_request") return;
		if (obj.type === "command_lifecycle") {
			this.handleCommandLifecycle(obj);
			return;
		}
		if (obj.type === "control_response") {
			if (this.initResolve !== undefined) {
				const response = obj.response;
				if (this.initRequestId !== undefined && response?.request_id !== this.initRequestId) {
					this.handleControlResponse(obj);
					return;
				}
				if (response?.subtype === "success") {
					if (typeof response.response?.claude_code_version === "string") this.initVersion = response.response.claude_code_version;
					this.initResolve();
				} else {
					const detail =
						typeof response?.error === "string" && response.error ? response.error : JSON.stringify(response ?? {});
					this.failBoot(`claude rejected the initialize request: ${detail}`);
				}
				return;
			}
			this.handleControlResponse(obj);
			return;
		}

		if (obj.type === "result") {
			this.handleResult(line, obj);
			return;
		}

		const event = ADAPTERS.claude.parseEvent(line);
		if (event) this.emit(event);
	}

	private handleCommandLifecycle(obj: any): void {
		const uuid = obj.command_uuid;
		if (typeof uuid !== "string" || !this.steers.has(uuid)) return;
		if (obj.state === "completed") {
			this.steers.delete(uuid);
		} else if (obj.state === "cancelled" || obj.state === "discarded") {
			this.steers.delete(uuid);
			this.emit({ kind: "warning", text: `claude ${obj.state} the steer ${uuid}` });
		}
	}

	private isTerminalResult(obj: any): boolean {
		if (obj.subtype === "success") return true;
		return (
			obj.subtype === "error_during_execution" ||
			obj.subtype === "error_max_turns" ||
			obj.subtype === "error_max_budget_usd" ||
			obj.subtype === "error_max_structured_output_retries"
		);
	}

	private handleResult(line: string, obj: any): void {
		if (!this.isTerminalResult(obj)) return;
		this.contextWindowSeen = contextWindowFromModelUsage(obj, this.modelSeen) ?? this.contextWindowSeen;
		const confirmed = Array.isArray(obj.user_message_uuids)
			? obj.user_message_uuids
			: typeof obj.user_message_uuid === "string"
				? [obj.user_message_uuid]
				: [];
		for (const id of confirmed) if (typeof id === "string") this.steers.delete(id);
		const malformedSuccess = obj.subtype === "success" && typeof obj.result !== "string";
		const event = malformedSuccess ? null : ADAPTERS.claude.parseEvent(line);
		const failed = malformedSuccess || event?.kind === "error";
		const failureMessage = malformedSuccess
			? "claude reported a success result without string result text"
			: (event?.text ?? "claude reported a failed result");
		if (event && typeof event.costUsd === "number") {
			const total = event.costUsd;
			const delta = total - this.lastCostTotal;
			if (delta > 0) {
				event.costUsd = delta;
				this.lastCostTotal = total;
			} else {
				delete event.costUsd;
			}
		}
		if (!this.active) {
			if (!this.turnStarted && failed) this.failBoot(failureMessage);
			return;
		}
		const cancelled = this.cancelRequested;
		if (event?.text && !(cancelled && failed)) this.emit(event);
		if (cancelled) {
			this.settle({ status: "cancelled" });
			return;
		}
		if (failed) {
			this.settle({ status: "failed", error: failureMessage });
			return;
		}
		if (this.truncated) {
			this.settle({ status: "cancelled" });
			return;
		}
		this.settle({ status: "done" });
	}

	private failBoot(detail: string): void {
		if (this.bootFailure) return;
		this.bootFailure = detail;
		this.initReject?.(new Error(detail));
		this.initResolve = undefined;
		this.initReject = undefined;
	}

	private emit(event: AgentEvent): void {
		for (const cb of this.eventCbs) cb(event);
	}

	private sendUserMessage(text: string, options?: { priority?: "next"; shouldQuery?: boolean }): string {
		const uuid = randomUUID();
		const message: Record<string, unknown> = {
			type: "user",
			message: { role: "user", content: [{ type: "text", text }] },
			parent_tool_use_id: null,
			uuid,
		};
		if (options?.priority) message.priority = options.priority;
		if (options?.shouldQuery !== undefined) message.shouldQuery = options.shouldQuery;
		this.writeLine(message);
		return uuid;
	}

	private controlRequest(request: Record<string, unknown>, timeoutMs: number): Promise<any> {
		const requestId = `c${++this.controlSeq}`;
		return new Promise((resolve, reject) => {
			if (!this.alive && this.spawnError) {
				reject(new Error(this.spawnError));
				return;
			}
			const timer = setTimeout(() => {
				this.controlWaiters.delete(requestId);
				reject(new Error(`control request "${String(request.subtype ?? request.type)}" timed out after ${Math.round(timeoutMs / 1000)}s`));
			}, timeoutMs);
			timer.unref?.();
			this.controlWaiters.set(requestId, { resolve, timer });
			this.writeLine({ type: "control_request", request_id: requestId, request });
		});
	}

	private handleControlResponse(obj: any): void {
		const response = obj.response;
		const rawId = response?.request_id;
		const key = typeof rawId === "string" || typeof rawId === "number" ? String(rawId) : undefined;
		const waiter = key === undefined ? undefined : this.controlWaiters.get(key);
		if (!waiter || key === undefined) return;
		this.controlWaiters.delete(key);
		clearTimeout(waiter.timer);
		waiter.resolve(response);
	}

	private handleControlRequest(obj: any): void {
		const rawId = obj.request_id;
		const requestId = typeof rawId === "string" || typeof rawId === "number" ? rawId : undefined;
		const request = obj.request && typeof obj.request === "object" ? obj.request : {};
		const subtype = typeof request.subtype === "string" ? request.subtype : typeof request.type === "string" ? request.type : "unknown";
		if (requestId === undefined) {
			const detail = `claude sent a ${subtype} control request without a usable request_id`;
			if (!this.turnStarted) {
				this.failBoot(detail);
				return;
			}
			if (!this.active) {
				this.kill();
				return;
			}
			this.emit({ kind: "error", text: detail });
			this.settle({ status: "failed", error: detail });
			this.kill();
			return;
		}
		// can_use_tool answers follow the tier the same way the ACP driver does:
		// readonly fails closed as a backstop, while write and yolo already run
		// under their own CLI-side permission mode. On a readonly turn this is
		// normally unreachable: the dontAsk CLI mode denies unapproved tools
		// itself and raises no such request — hence the receipt's "cli-mode"
		// label rather than a claim that this deny is the enforcement point.
		if (subtype === "can_use_tool") {
			const response =
				this.mode !== "write" && this.mode !== "yolo"
					? {
							behavior: "deny",
							message: `${this.mode} mode does not auto-allow this tool, and pi-external-agent exposes no permission prompt channel.`,
							...(typeof request.tool_use_id === "string" ? { toolUseID: request.tool_use_id } : {}),
						}
					: {
							behavior: "allow",
							updatedInput: request.input ?? {},
							...(typeof request.tool_use_id === "string" ? { toolUseID: request.tool_use_id } : {}),
						};
			this.writeLine({ type: "control_response", response: { subtype: "success", request_id: requestId, response } });
			return;
		}
		if (subtype === "elicitation") {
			this.writeLine({
				type: "control_response",
				response: { subtype: "success", request_id: requestId, response: { action: "decline" } },
			});
			return;
		}
		if (subtype === "request_user_dialog") {
			this.emit({
				kind: "warning",
				text: `claude sent undeclared request_user_dialog ${String(request.dialog_kind ?? "unknown")}; left unanswered`,
			});
			return;
		}
		this.writeLine({
			type: "control_response",
			response: { subtype: "error", request_id: requestId, error: `unsupported control request: ${subtype}` },
		});
	}

	private markActive(): void {
		this.active = true;
		this.truncated = false;
		this.steers.clear();
	}

	private settle(outcome: TurnOutcome): void {
		if (!this.active) return;
		this.active = false;
		this.cancelRequested = false;
		for (const cb of this.turnEndCbs) cb(outcome);
	}
}

interface ClaudeControlWaiter {
	resolve: (response: any) => void;
	timer: ReturnType<typeof setTimeout>;
}

// ---------------------------------------------------------------------------
// Qoder — LF stream-json with version gate
// ---------------------------------------------------------------------------

const QODER_INIT_TIMEOUT_MS = 120_000;
const QODER_CANCEL_TIMEOUT_MS = 5_000;
const QODER_SYNTHETIC_MODEL = "<synthetic>";
const QODER_STEER_BASELINE = "1.2.6";
const QODER_STEER_BASELINE_PARTS = [1, 2, 6];
const QODER_STEER_REFUSAL =
	"Mid-run steering over -p --input-format stream-json needs qodercli's concurrent stream-input pump (verified in 1.2.6 and 1.2.7); older 1.2.x builds ignore control/non-user stdin lines until the active turn ends. " +
	"The baseline is our verified channel minimum, not a vendor-stated minimum. " +
	"Follow-up, status and stop still work; install a newer qodercli and dispatch a new task to steer.";

function qoderStableVersion(value: unknown): number[] | undefined {
	if (typeof value !== "string") return undefined;
	const match = value.trim().match(/^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/);
	if (!match) return undefined;
	const parts = [Number(match[1]), Number(match[2]), Number(match[3])];
	return parts.every(Number.isSafeInteger) ? parts : undefined;
}

function qoderVersionAtLeast(parts: number[], baseline: number[]): boolean {
	for (let index = 0; index < baseline.length; index += 1) {
		const value = parts[index] ?? 0;
		if (value !== baseline[index]) return value > baseline[index];
	}
	return true;
}

interface QoderControlWaiter {
	resolve: (response: any) => void;
	timer: ReturnType<typeof setTimeout>;
	kind?: "interrupt";
}

function qoderApiErrorText(record: any): string | undefined {
	const content = record?.message?.content;
	const text = Array.isArray(content)
		? content
				.filter((block: any) => block?.type === "text" && typeof block.text === "string")
				.map((block: any) => block.text)
				.join("\n")
				.trim()
		: typeof content === "string"
			? content.trim()
			: "";
	if (!text) return undefined;
	const wrapped = text.match(/^\[API Error:\s*([\s\S]*)\]$/);
	return (wrapped?.[1] ?? text).trim() || undefined;
}

const QODER_WIRE_PERMISSION_MODE: Record<Mode, string> = {
	readonly: "dontAsk",
	write: "acceptEdits",
	yolo: "bypassPermissions",
};
const QODER_PUBLIC_EFFORTS = new Set(["off", "low", "medium", "high", "xhigh", "max"]);
const QODER_ERROR_SUBTYPES = new Set([
	"error_during_execution",
	"error_max_turns",
	"error_max_budget_usd",
	"error_max_structured_output_retries",
]);

interface QoderSteerState {
	started: boolean;
}

export class QoderStreamJsonDriver extends StdioProcess implements SessionDriver {
	readonly cwdForwardedToCli = false;
	readonly stdinFormat = "stream-json";

	private readonly eventCbs: Array<(event: AgentEvent) => void> = [];
	private readonly turnEndCbs: Array<(outcome: TurnOutcome) => void> = [];
	private readonly controlWaiters = new Map<string, QoderControlWaiter>();
	private readonly steers = new Map<string, QoderSteerState>();
	private active = false;
	private cancelRequested = false;
	private turnStarted = false;
	private booting = false;
	private bootFailure: string | undefined;
	private truncated = false;
	private initVersion: string | undefined;
	private modelSeen: string | undefined;
	private contextWindowSeen: number | undefined;
	private mode: Mode = "yolo";
	private expectedPermissionMode = QODER_WIRE_PERMISSION_MODE.yolo;
	private initResolve: (() => void) | undefined;
	private initReject: ((err: Error) => void) | undefined;
	private controlSeq = 0;

	get currentModel(): string | undefined {
		return this.modelSeen;
	}
	get contextWindow(): number | undefined {
		return this.contextWindowSeen;
	}
	get steerUnavailableReason(): string | undefined {
		return this.steerBlock();
	}

	onEvent(cb: (event: AgentEvent) => void): void {
		this.eventCbs.push(cb);
	}

	onTurnEnd(cb: (outcome: TurnOutcome) => void): void {
		this.turnEndCbs.push(cb);
	}

	buildArgv(input: SessionStartInput): string[] {
		const argv = ["-p", "--output-format", "stream-json", "--input-format", "stream-json", ...qoderPermissionArgs(input.mode)];
		if (input.model) argv.push("--model", input.model);
		if (input.effort) {
			if (!QODER_PUBLIC_EFFORTS.has(input.effort)) {
				throw new Error(`qoder does not support reasoning effort "${input.effort}" (supported: off, low, medium, high, xhigh, max)`);
			}
			argv.push("--reasoning-effort", qoderEffortArg(input.effort));
		}
		return argv;
	}

	async start(input: SessionStartInput): Promise<void> {
		this.mode = input.mode;
		this.expectedPermissionMode = QODER_WIRE_PERMISSION_MODE[input.mode];
		// Validate argv (including effort vocabulary) before spawning.
		const argv = this.buildArgv(input);
		const ready = this.awaitInit();
		// 1.2.7 HeadlessSession does NOT support the `initialize` control request (returns unsupported_request)
		// and emits system/init lazily only after the first user input triggers runStreamInitialization().
		this.booting = true;
		this.spawnProcess(ADAPTERS.qoder.bin, argv, input.cwd);
		this.turnStarted = true;
		this.markActive();
		this.sendUserMessage(input.task);
		try {
			await ready;
		} catch (error) {
			this.booting = false;
			if (this.cancelRequested) {
				this.active = false;
				this.kill();
				return;
			}
			this.kill();
			throw error instanceof Error ? error : new Error(String(error));
		}
		this.booting = false;
		if (this.bootFailure) {
			this.active = false;
			this.kill();
			throw new Error(`qoder failed before the first turn: ${this.bootFailure}`);
		}
		if (!this.alive) {
			this.active = false;
			throw new Error(this.spawnError ?? "the qoder session exited before the first turn completed session init");
		}
		if (this.cancelRequested) {
			this.active = false;
			this.kill();
		}
	}

	private awaitInit(): Promise<void> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const done = () => {
			if (timer) clearTimeout(timer);
			timer = undefined;
			this.initResolve = undefined;
			this.initReject = undefined;
		};
		return new Promise<void>((resolve, reject) => {
			this.initResolve = () => {
				done();
				resolve();
			};
			this.initReject = (err: Error) => {
				done();
				reject(err);
			};
			timer = setTimeout(() => {
				this.initReject?.(new Error(`qoder: no system/init record within ${Math.round(QODER_INIT_TIMEOUT_MS / 1000)}s of first user message`));
			}, QODER_INIT_TIMEOUT_MS);
			timer.unref?.();
		});
	}

	async followUp(message: string): Promise<void> {
		if (!this.alive) throw new Error("the qoder session process is gone");
		if (this.active) throw new Error("a turn is still running; use external_agent_steer instead");
		this.cancelUnstartedSteers();
		this.cancelRequested = false;
		this.markActive();
		this.sendUserMessage(message);
	}

	async steer(message: string): Promise<SteerResult> {
		if (!this.active) return { accepted: false, reason: "no turn is currently running" };
		if (!this.alive) return { accepted: false, reason: "the qoder session process is gone" };
		const blocked = this.steerBlock();
		if (blocked) return { accepted: false, reason: `${blocked}. ${QODER_STEER_REFUSAL}` };
		const uuid = this.sendUserMessage(message, { priority: "next", shouldQuery: false });
		this.steers.set(uuid, { started: false });
		return {
			accepted: true,
			note:
				"sent with priority next: eligible for injection at the next model step boundary of the active turn, not confirmed applied. " +
				"It never interrupts with priority now. Guidance arriving after the turn's last queue drain is cancelled via cancel_async_message at turn end where supported.",
		};
	}

	private steerBlock(): string | undefined {
		const announced = this.initVersion;
		if (announced === undefined) {
			return `qoder announced no qodercli_version in its system/init record, so the ${QODER_STEER_BASELINE} steering baseline cannot be confirmed`;
		}
		const parts = qoderStableVersion(announced);
		if (!parts) {
			return `qoder announced version "${announced}", which is not a stable release number, so the ${QODER_STEER_BASELINE} steering baseline cannot be confirmed`;
		}
		if (qoderVersionAtLeast(parts, QODER_STEER_BASELINE_PARTS)) return undefined;
		return `qoder announced version "${announced}", below the ${QODER_STEER_BASELINE} steering baseline`;
	}

	async cancel(): Promise<void> {
		if (!this.alive) return;
		this.cancelRequested = true;
		const beforeInit = this.booting;
		await this.controlRequest(
			{ type: "interrupt", subtype: "interrupt", cancel_queued: true },
			QODER_CANCEL_TIMEOUT_MS,
			"interrupt",
		).catch(() => undefined);
		if (beforeInit || this.booting) {
			// Lazy-init session may not have opened its session yet; terminate so no model turn runs.
			this.active = false;
			this.initReject?.(new Error("qoder start cancelled before session init"));
			this.kill();
		}
	}

	protected override onProcessExit(): void {
		for (const [id, waiter] of this.controlWaiters) {
			clearTimeout(waiter.timer);
			waiter.resolve({ subtype: "error", error: this.spawnError ?? "session process exited" });
			this.controlWaiters.delete(id);
		}
		const stderrDetail = this.stderr
			.trim()
			.split("\n")
			.map((line) => line.trim())
			.find(Boolean);
		const message =
			this.spawnError ??
			`the qoder session exited before the handshake or the turn ended${stderrDetail ? `: ${stderrDetail.slice(0, 300)}` : ""}`;
		this.initReject?.(new Error(message));
		this.settle({ status: "failed", error: message });
	}

	protected handleLine(line: string): void {
		let obj: any;
		try {
			obj = JSON.parse(line);
		} catch {
			return;
		}
		if (!obj || typeof obj !== "object") return;

		if (obj.type === "system" && obj.subtype === "init") {
			if (typeof obj.qodercli_version === "string") this.initVersion = obj.qodercli_version;
			if (typeof obj.model === "string" && obj.model && obj.model !== QODER_SYNTHETIC_MODEL) this.modelSeen = obj.model;
			// system/init.permissionMode is camelCase (kwe enum: default|acceptEdits|bypassPermissions|plan|dontAsk|auto).
			if (obj.permissionMode !== this.expectedPermissionMode) {
				const detail = `qoder session init reported permissionMode ${JSON.stringify(obj.permissionMode)}, expected ${JSON.stringify(this.expectedPermissionMode)} for ${this.mode} mode (refusing to run under a fallback permission mode)`;
				if (this.booting) {
					this.failBoot(detail);
					this.active = false;
					this.kill();
				} else {
					this.emit({ kind: "error", text: detail });
					this.settle({ status: "failed", error: detail });
					this.kill();
				}
				return;
			}
			this.initResolve?.();
			return;
		}
		if (obj.type === "assistant" && obj.parent_tool_use_id == null) {
			if (typeof obj.message?.model === "string" && obj.message.model && obj.message.model !== QODER_SYNTHETIC_MODEL) {
				this.modelSeen = obj.message.model;
			}
			if (obj.aborted === true) this.truncated = true;
			else if (Array.isArray(obj.message?.content)) this.truncated = false;
			if (obj.isApiErrorMessage === true || obj.message?.model === QODER_SYNTHETIC_MODEL) {
				const detail = qoderApiErrorText(obj) ?? "qoder reported a model request failure";
				if (this.booting || !this.turnStarted) {
					this.failBoot(detail);
					return;
				}
				if (!this.active) return;
				this.emit({ kind: "error", text: detail });
				this.settle({ status: "failed", error: detail });
				return;
			}
		}
		if (obj.type === "command_lifecycle") {
			this.handleCommandLifecycle(obj);
			return;
		}
		if (obj.type === "control_request") {
			this.handleControlRequest(obj);
			return;
		}
		if (obj.type === "control_response") {
			this.handleControlResponse(obj);
			return;
		}
		if (obj.type === "control_cancel_request") return;

		if (obj.type === "result") {
			this.handleResult(line, obj);
			return;
		}

		const event = ADAPTERS.qoder.parseEvent(line);
		if (event) this.emit(event);
	}

	private isTerminalResult(obj: any): boolean {
		if (!obj || typeof obj !== "object" || typeof obj.subtype !== "string" || obj.subtype.length === 0) return false;
		if (obj.subtype === "success") return typeof obj.result === "string" || obj.is_error === true;
		return QODER_ERROR_SUBTYPES.has(obj.subtype) || obj.is_error === true;
	}

	private handleResult(line: string, obj: any): void {
		if (!this.isTerminalResult(obj)) return;
		this.contextWindowSeen = contextWindowFromModelUsage(obj, this.modelSeen) ?? this.contextWindowSeen;
		const event = ADAPTERS.qoder.parseEvent(line);
		const failed = obj.is_error === true || QODER_ERROR_SUBTYPES.has(obj.subtype) || event?.kind === "error";
		const fallbackDetail =
			(Array.isArray(obj.errors) ? obj.errors.filter((e: unknown): e is string => typeof e === "string").join("; ") : "") ||
			(typeof obj.error_message === "string" ? obj.error_message : "") ||
			(typeof obj.result === "string" ? obj.result : "") ||
			"qoder reported a failed result";
		const errorText = failed
			? event?.kind === "error" && event.text
				? event.text
				: fallbackDetail
			: "";
		if (this.booting && failed) {
			this.failBoot(errorText || fallbackDetail);
			return;
		}
		if (!this.active) {
			if (!this.turnStarted && failed) this.failBoot(errorText || fallbackDetail);
			return;
		}
		const cancelled = this.cancelRequested;
		if (!cancelled) {
			if (failed) this.emit({ kind: "error", text: errorText || fallbackDetail });
			else if (event) this.emit(event);
		}
		this.cancelUnstartedSteers();
		if (cancelled) {
			this.settle({ status: "cancelled" });
			return;
		}
		if (failed) {
			this.settle({ status: "failed", error: errorText || fallbackDetail });
			return;
		}
		if (this.truncated) {
			this.settle({ status: "cancelled" });
			return;
		}
		this.settle({ status: "done" });
	}

	private handleCommandLifecycle(obj: any): void {
		const commandUuid = typeof obj.command_uuid === "string" ? obj.command_uuid : undefined;
		if (!commandUuid) return;
		const tracked = this.steers.get(commandUuid);
		if (!tracked) return;
		if (obj.state === "discarded" || obj.state === "cancelled") {
			this.steers.delete(commandUuid);
			if (!this.cancelRequested) {
				this.emit({ kind: "warning", text: `qoder ${obj.state} the steer ${commandUuid}` });
			}
			return;
		}
		if (obj.state === "started") {
			tracked.started = true;
			return;
		}
		if (obj.state === "completed") this.steers.delete(commandUuid);
	}

	private cancelUnstartedSteers(): void {
		if (!this.alive) return;
		for (const [uuid, meta] of [...this.steers.entries()]) {
			if (meta.started) continue;
			this.steers.delete(uuid);
			void this.controlRequest(
				{ type: "cancel_async_message", subtype: "cancel_async_message", message_uuid: uuid },
				QODER_CANCEL_TIMEOUT_MS,
			).catch(() => undefined);
		}
	}

	private failBoot(detail: string): void {
		if (this.bootFailure) return;
		this.bootFailure = detail;
		this.initReject?.(new Error(detail));
	}

	private emit(event: AgentEvent): void {
		for (const cb of this.eventCbs) cb(event);
	}

	private sendUserMessage(text: string, options?: { priority: "next"; shouldQuery: boolean }): string {
		const uuid = randomUUID();
		const message: Record<string, unknown> = {
			type: "user",
			message: { role: "user", content: [{ type: "text", text }] },
			parent_tool_use_id: null,
			uuid,
		};
		if (options) {
			message.priority = options.priority;
			message.shouldQuery = options.shouldQuery;
		}
		this.writeLine(message);
		return uuid;
	}

	private controlRequest(request: Record<string, unknown>, timeoutMs: number, kind?: "interrupt"): Promise<any> {
		const requestId = `q${++this.controlSeq}`;
		return new Promise((resolve, reject) => {
			if (!this.alive && this.spawnError) {
				reject(new Error(this.spawnError));
				return;
			}
			const timer = setTimeout(() => {
				this.controlWaiters.delete(requestId);
				reject(new Error(`control request "${String(request.subtype ?? request.type)}" timed out after ${Math.round(timeoutMs / 1000)}s`));
			}, timeoutMs);
			timer.unref?.();
			this.controlWaiters.set(requestId, { resolve, timer, kind });
			this.writeLine({ type: "control_request", request_id: requestId, request });
		});
	}

	private handleControlResponse(obj: any): void {
		const response = obj.response;
		const rawId = response?.request_id;
		const key = typeof rawId === "string" || typeof rawId === "number" ? String(rawId) : undefined;
		const waiter = key === undefined ? undefined : this.controlWaiters.get(key);
		if (!waiter || key === undefined) return;
		this.controlWaiters.delete(key);
		clearTimeout(waiter.timer);
		if (waiter.kind === "interrupt") this.warnStillQueued(response?.response);
		waiter.resolve(response);
	}

	private warnStillQueued(payload: any): void {
		const stillQueued = Array.isArray(payload?.still_queued)
			? payload.still_queued.filter((id: unknown): id is string => typeof id === "string")
			: [];
		if (stillQueued.length === 0) return;
		this.emit({
			kind: "warning",
			text: `the interrupt reported ${stillQueued.length} still-queued command(s); the session is being stopped`,
		});
	}

	private handleControlRequest(obj: any): void {
		const rawId = obj.request_id;
		const requestId = typeof rawId === "string" || typeof rawId === "number" ? rawId : undefined;
		const request = obj.request && typeof obj.request === "object" ? obj.request : {};
		const subtype = typeof request.subtype === "string" ? request.subtype : typeof request.type === "string" ? request.type : "unknown";
		if (requestId === undefined) {
			const detail = `qoder sent a ${subtype} control request without a usable request_id, so it cannot be answered`;
			if (!this.turnStarted || this.booting) {
				this.failBoot(detail);
				return;
			}
			if (!this.active) {
				this.kill();
				return;
			}
			this.emit({ kind: "error", text: detail });
			this.settle({ status: "failed", error: detail });
			this.kill();
			return;
		}
		if (subtype === "can_use_tool") {
			const response =
				this.mode === "yolo"
					? { behavior: "allow", updatedInput: request.input ?? {}, ...(typeof request.tool_use_id === "string" ? { toolUseID: request.tool_use_id } : {}) }
					: {
							behavior: "deny",
							message: `${this.mode} mode does not auto-allow this tool, and pi-external-agent exposes no permission prompt channel.`,
							...(typeof request.tool_use_id === "string" ? { toolUseID: request.tool_use_id } : {}),
						};
			this.writeLine({ type: "control_response", response: { subtype: "success", request_id: requestId, response } });
			return;
		}
		this.writeLine({
			type: "control_response",
			response: { subtype: "error", request_id: requestId, error: `unsupported control request: ${subtype}` },
		});
	}

	private markActive(): void {
		this.active = true;
		this.truncated = false;
		this.steers.clear();
	}

	private settle(outcome: TurnOutcome): void {
		if (!this.active) return;
		this.active = false;
		this.cancelRequested = false;
		for (const cb of this.turnEndCbs) cb(outcome);
	}
}
