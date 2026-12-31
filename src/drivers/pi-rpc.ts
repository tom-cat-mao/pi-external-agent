/**
 * pi --mode rpc.
 *
 * pi's rpc mode is not JSON-RPC: commands and events share one JSONL stream and
 * a command is acknowledged by {"type":"response","command":…,"success":…}
 * carrying the caller's optional `id`.
 * The argv prompt is NOT executed in rpc mode, so the task goes in over stdin
 * after startup; `agent_settled` is the settle signal (present since pi 0.80.4).
 */

import { ADAPTERS, piExtensionFlags, piStderrErrorLine, type AgentEvent } from "../adapters.ts";
import { COMMAND_TIMEOUT_MS, StdioProcess, type SessionDriver, type SessionStartInput, type SteerResult, type TurnOutcome } from "./base.ts";

/** Prompt response budget once extensions are enabled: package/extension startup can queue prompt on stdin. */
export const PI_EXTENSION_PROMPT_TIMEOUT_MS = 120_000;

// ---------------------------------------------------------------------------
// pi --mode rpc
// ---------------------------------------------------------------------------

interface PiCommandResponse {
	success: boolean;
	error?: string;
	data?: any;
}

interface PiCommandWaiter {
	resolve: (value: PiCommandResponse) => void;
	timer: ReturnType<typeof setTimeout>;
}

/** Sum of reported context-occupancy fields, matching pi's calculateContextTokens. */
function contextTokensOf(usage: any): number | undefined {
	if (!usage || typeof usage !== "object") return undefined;
	if (typeof usage.totalTokens === "number" && usage.totalTokens > 0) return usage.totalTokens;
	const sum = (usage.input ?? 0) + (usage.output ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
	return sum > 0 ? sum : undefined;
}

export class PiRpcDriver extends StdioProcess implements SessionDriver {
	readonly cwdForwardedToCli = false;

	private readonly eventCbs: Array<(event: AgentEvent) => void> = [];
	private readonly turnEndCbs: Array<(outcome: TurnOutcome) => void> = [];
	private readonly waiters = new Map<string, PiCommandWaiter>();
	private commandSeq = 0;
	private active = false;
	private cancelRequested = false;
	private runSeq = 0;
	private modelSeen: string | undefined;
	private contextWindowSeen: number | undefined;
	private contextTokensSeen: number | undefined;
	private compacting = false;
	private lastStopReason: string | undefined;
	private lastErrorMessage: string | undefined;

	get currentModel(): string | undefined {
		return this.modelSeen;
	}
	get contextWindow(): number | undefined {
		return this.contextWindowSeen;
	}
	get contextTokens(): number | undefined {
		return this.contextTokensSeen;
	}
	get isCompacting(): boolean {
		return this.compacting;
	}

	onEvent(cb: (event: AgentEvent) => void): void {
		this.eventCbs.push(cb);
	}

	onTurnEnd(cb: (outcome: TurnOutcome) => void): void {
		this.turnEndCbs.push(cb);
	}

	buildArgv(input: SessionStartInput): string[] {
		const argv = ["--mode", "rpc", "--no-session", ...piExtensionFlags(input)];
		// pi has no sandbox, so the tiers map onto the tool allowlist exactly as
		// the one-shot path does.
		if (input.mode === "readonly") argv.push("--tools", "read,grep,find,ls");
		if (input.model) argv.push("--model", input.model);
		if (input.effort) argv.push("--thinking", input.effort);
		return argv;
	}

	async start(input: SessionStartInput): Promise<void> {
		this.spawnProcess(ADAPTERS.pi.bin, this.buildArgv(input), input.cwd);
		// Pre-prompt 5s-capped best-effort get_state learns the resolved model (even
		// when --model was omitted) and its contextWindow; post-settle refreshes are
		// fire-and-forget. Neither blocks a running turn.
		const state = await this.command({ type: "get_state" }, 5_000).catch(() => undefined);
		if (state?.success) this.applyState(state.data);
		if (input.effort && state?.success && typeof state.data?.thinkingLevel === "string" && state.data.thinkingLevel !== input.effort) {
			this.emitEvent({
				kind: "warning",
				text: `pi clamped thinking effort "${input.effort}" to "${state.data.thinkingLevel}" for the resolved model`,
			});
		}
		if (!this.alive || this.cancelRequested) {
			throw new Error(
				this.cancelRequested
					? this.spawnError ?? "pi rpc session cancelled before the prompt could be sent"
					: this.processExitError("pi rpc session closed before the prompt could be sent"),
			);
		}

		// Arm turn state BEFORE sending prompt: stdout lines in one chunk are
		// processed synchronously before promise continuations, and pi emits
		// preflight response then agent_start/turn_start immediately after.
		this.cancelRequested = false;
		this.lastStopReason = undefined;
		this.lastErrorMessage = undefined;
		this.markActive();
		const runSeqBefore = this.runSeq;
		const extensionsEnabled = input.noExtensions === false || (input.extensions?.length ?? 0) > 0;
		const res = await this.command(
			{ type: "prompt", message: input.task },
			extensionsEnabled ? PI_EXTENSION_PROMPT_TIMEOUT_MS : COMMAND_TIMEOUT_MS,
		);
		if (!res.success || res.data?.disposition === "handled") {
			// Preflight failed (or prompt was handled without a run): no run started,
			// so deactivate locally and let the caller report the failure once.
			if (this.runSeq === runSeqBefore) this.active = false;
			if (!res.success) {
				throw new Error(`pi rpc rejected the prompt: ${res.error ?? this.processExitError("unknown error")}`);
			}
			throw new Error("pi rpc handled the prompt as a command/input-hook without running a model turn");
		}
	}

	async followUp(message: string): Promise<void> {
		const wasActive = this.active;
		const runSeqBefore = this.runSeq;
		this.cancelRequested = false;
		this.lastStopReason = undefined;
		this.lastErrorMessage = undefined;
		this.markActive();

		// `prompt` with streamingBehavior "followUp" starts a run on an idle session
		// and queues into a live run (supported since pi 0.85). Preflight failures
		// (compaction in progress, no model/auth) return success:false WITHOUT a run
		// — never fall back to bare `follow_up`, which only enqueues on an idle session
		// and can sit there forever with no run to drain it.
		const res = await this.command({ type: "prompt", message, streamingBehavior: "followUp" });
		if (!res.success || res.data?.disposition === "handled") {
			// Restore prior local active flag only if no new run started meanwhile,
			// and never touch cancelRequested after send (a concurrent cancel owns it).
			if (this.runSeq === runSeqBefore) this.active = wasActive;
			if (res.data?.disposition === "handled") {
				throw new Error("pi rpc handled the follow-up as a command/input-hook without running a model turn");
			}
			throw new Error(`pi rpc rejected the follow-up: ${res.error ?? this.spawnError ?? "unknown error"}`);
		}
	}

	async steer(message: string): Promise<SteerResult> {
		if (!this.active) return { accepted: false, reason: "no turn is currently running" };
		const res = await this.command({ type: "steer", message });
		if (!res.success) return { accepted: false, reason: res.error ?? "pi rpc rejected the steer" };
		if (res.data?.disposition === "handled") {
			return { accepted: false, reason: "pi input handler consumed the steer without queueing it" };
		}
		return { accepted: true, note: "queued for the next step boundary" };
	}

	async cancel(): Promise<void> {
		if (!this.alive) return;
		// abort does not clear queued steering/follow-up messages in pi; clear
		// them first so an old queued steer cannot surface in a later turn.
		this.cancelRequested = true;
		await this.command({ type: "clear_queue" }, 5_000).catch(() => undefined);
		// pi's `abort` command awaits idle before replying, so its response arrives
		// after agent_settled; the local flag is what lets pre-1.1 pi classify the stop.
		await this.command({ type: "abort" }, 5_000).catch(() => undefined);
	}

	private markActive(): void {
		this.active = true;
	}

	private settle(outcome: TurnOutcome): void {
		if (!this.active) return;
		this.active = false;
		this.cancelRequested = false;
		for (const cb of this.turnEndCbs) cb(outcome);
	}

	private command(cmd: Record<string, unknown>, timeoutMs = COMMAND_TIMEOUT_MS): Promise<PiCommandResponse> {
		const id = `c${++this.commandSeq}`;
		return new Promise((resolve) => {
			if (!this.alive) {
				resolve({ success: false, error: this.spawnError ?? "session process is not running" });
				return;
			}
			const timer = setTimeout(() => {
				this.waiters.delete(id);
				resolve({ success: false, error: `timed out after ${Math.round(timeoutMs / 1000)}s` });
			}, timeoutMs);
			timer.unref?.();
			this.waiters.set(id, { resolve, timer });
			this.writeLine({ ...cmd, id });
		});
	}

	private applyState(data: any): void {
		if (!data || typeof data !== "object") return;
		const model = data.model;
		if (model && typeof model === "object") {
			if (typeof model.provider === "string" && model.provider && typeof model.id === "string" && model.id) {
				this.modelSeen = `${model.provider}/${model.id}`;
			} else if (typeof model.id === "string" && model.id) {
				this.modelSeen = model.id;
			}
			if (typeof model.contextWindow === "number" && model.contextWindow > 0) {
				this.contextWindowSeen = model.contextWindow;
			}
		}
	}

	private observeAssistant(message: any): void {
		if (!message || typeof message !== "object") return;
		if (typeof message.provider === "string" && message.provider && typeof message.model === "string" && message.model) {
			this.modelSeen = `${message.provider}/${message.model}`;
		} else if (typeof message.model === "string" && message.model) {
			this.modelSeen = message.model;
		}
		if (typeof message.stopReason === "string") this.lastStopReason = message.stopReason;
		if (typeof message.errorMessage === "string") this.lastErrorMessage = message.errorMessage;
		if (message.stopReason !== "error" && message.stopReason !== "aborted") {
			const tokens = contextTokensOf(message.usage);
			if (tokens !== undefined) this.contextTokensSeen = tokens;
		}
	}

	/** Prefer spawnError, then the most informative stderr line (skipping warnings/hints), over generic exit strings. */
	private processExitError(fallback: string): string {
		if (this.spawnError) return this.spawnError;
		return piStderrErrorLine(this.stderr) || fallback;
	}

	protected override onProcessExit(): void {
		for (const [id, waiter] of this.waiters) {
			clearTimeout(waiter.timer);
			waiter.resolve({ success: false, error: this.processExitError("session process exited") });
			this.waiters.delete(id);
		}
		this.compacting = false;
		// An exit mid-turn is a failure, not an answer.
		this.settle({ status: "failed", error: this.processExitError("pi rpc process exited before the turn ended") });
	}

	protected handleLine(line: string): void {
		let obj: any;
		try {
			obj = JSON.parse(line);
		} catch {
			return;
		}
		if (!obj || typeof obj !== "object") return;

		// Once RPC reads stdin, answer dialog methods cancelled immediately. Dialogs
		// raised during session_start run before pi attaches stdin (earendil-works/pi#12147),
		// so cancellation cannot reach those.
		if (obj.type === "extension_ui_request") {
			if (
				typeof obj.id === "string" &&
				(obj.method === "select" || obj.method === "confirm" || obj.method === "input" || obj.method === "editor")
			) {
				this.writeLine({ type: "extension_ui_response", id: obj.id, cancelled: true });
			}
			return;
		}

		if (obj.type === "extension_error") {
			// Extension hook/event errors are non-fatal to the turn in pi; surface them
			// as warnings rather than letting the driver drop them silently.
			const extensionPath = typeof obj.extensionPath === "string" && obj.extensionPath ? obj.extensionPath : "(unknown extension)";
			const eventName = typeof obj.event === "string" && obj.event ? ` ${obj.event}` : "";
			const detail =
				typeof obj.error === "string"
					? obj.error
					: obj.error === undefined
						? "unknown error"
						: (() => {
								try {
									return JSON.stringify(obj.error);
								} catch {
									return String(obj.error);
								}
							})();
			this.emitEvent({ kind: "warning", text: `pi extension_error (${extensionPath}${eventName}): ${detail}` });
			return;
		}

		if (obj.type === "response") {
			const id = typeof obj.id === "string" ? obj.id : undefined;
			const waiter = id ? this.waiters.get(id) : undefined;
			if (!waiter) return;
			this.waiters.delete(id!);
			clearTimeout(waiter.timer);
			waiter.resolve({ success: obj.success === true, error: typeof obj.error === "string" ? obj.error : undefined, data: obj.data });
			return;
		}

		// Lifecycle: settle ONLY on agent_settled. agent_end can precede overflow
		// compaction and auto-continuation even when willRetry is false; settling
		// on a grace timer after agent_end cut live runs short.
		if (obj.type === "agent_start") this.runSeq += 1;
		if (obj.type === "agent_start" || obj.type === "turn_start") {
			this.lastStopReason = undefined;
			this.lastErrorMessage = undefined;
			this.markActive();
		}
		if (obj.type === "compaction_start") this.compacting = true;
		if (obj.type === "compaction_end") this.compacting = false;
		if ((obj.type === "message_end" || obj.type === "turn_end") && obj.message?.role === "assistant") {
			this.observeAssistant(obj.message);
		}
		if (obj.type === "agent_settled") {
			this.compacting = false;
			const aborted = this.cancelRequested || obj.aborted === true || this.lastStopReason === "aborted";
			const failed = !aborted && this.lastStopReason === "error";
			if (failed) {
				this.emitEvent({
					kind: "error",
					text: (this.lastErrorMessage || "pi assistant response stopped with error").slice(0, 500),
				});
			}
			this.settle(
				aborted
					? { status: "cancelled" }
					: failed
						? { status: "failed", error: this.lastErrorMessage || "pi assistant response stopped with error" }
						: { status: "done" },
			);
			// Refresh model/context window after settle without delaying the settle itself.
			if (this.alive) {
				void this.command({ type: "get_state" }, 5_000)
					.then((res) => {
						if (this.alive && res.success) this.applyState(res.data);
					})
					.catch(() => undefined);
			}
			return;
		}

		// Intermediate failed attempts may still be auto-retried and recover; only
		// agent_settled reports a terminal error, once. Suppress retry-end failure
		// duplicates for the same reason.
		if (obj.type === "message_end" && obj.message?.role === "assistant" && obj.message?.stopReason === "error") return;
		if (obj.type === "auto_retry_end" && obj.success === false) return;

		// Reuse the one-shot pi parser: message_end / turn_end /
		// tool_execution_start have identical shapes in rpc mode.
		const event = ADAPTERS.pi.parseEvent(line);
		if (event) this.emitEvent(event);
	}

	private emitEvent(event: AgentEvent): void {
		for (const cb of this.eventCbs) cb(event);
	}
}
