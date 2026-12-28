/**
 * pi --mode rpc.
 *
 * pi's rpc mode is not JSON-RPC: commands and events share one JSONL stream and
 * a command is acknowledged by {"type":"response","command":…,"success":…}
 * carrying the caller's optional `id`.
 * The argv prompt is NOT executed in rpc mode, so the task goes in over stdin
 * after startup; `agent_settled` is the settle signal (present since pi 0.80.4).
 */

import { ADAPTERS, type AgentEvent } from "../adapters.ts";
import { COMMAND_TIMEOUT_MS, StdioProcess, type SessionDriver, type SessionStartInput, type SteerResult, type TurnOutcome } from "./base.ts";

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
		const argv = ["--mode", "rpc", "--no-session", "--no-extensions"];
		// pi has no sandbox, so the tiers map onto the tool allowlist exactly as
		// the one-shot path does.
		if (input.mode === "readonly") argv.push("--tools", "read,grep,find,ls");
		if (input.model) argv.push("--model", input.model);
		if (input.effort) argv.push("--thinking", input.effort);
		return argv;
	}

	async start(input: SessionStartInput): Promise<void> {
		this.spawnProcess(ADAPTERS.pi.bin, this.buildArgv(input), input.cwd);
		// get_state is answered immediately by pi's RPC loop and returns the actual
		// selected model (including child defaults) plus its contextWindow.
		// Best-effort: an older/failed get_state never blocks the first prompt.
		const state = await this.command({ type: "get_state" }, 5_000).catch(() => undefined);
		if (state?.success) this.applyState(state.data);

		// The argv prompt is ignored in rpc mode; the task goes in over stdin.
		const res = await this.command({ type: "prompt", message: input.task });
		if (!res.success) {
			throw new Error(`pi rpc rejected the prompt: ${res.error ?? this.spawnError ?? "unknown error"}`);
		}
		if (res.data?.disposition === "handled") {
			throw new Error("pi rpc handled the prompt as a command/input-hook without running a model turn");
		}
		this.cancelRequested = false;
		this.lastStopReason = undefined;
		this.lastErrorMessage = undefined;
		this.markActive();
	}

	async followUp(message: string): Promise<void> {
		// `follow_up` on pi queues for after the current run — on an idle session
		// it would sit in the queue until a prompt starts — so `prompt` goes first
		// and `follow_up` is only the busy-session fallback.
		const res = await this.command({ type: "prompt", message });
		if (res.success) {
			if (res.data?.disposition === "handled") {
				throw new Error("pi rpc handled the follow-up as a command/input-hook without running a model turn");
			}
		} else {
			const queued = await this.command({ type: "follow_up", message });
			if (!queued.success) throw new Error(`pi rpc rejected the follow-up: ${queued.error ?? "unknown error"}`);
			if (queued.data?.disposition === "handled") {
				throw new Error("pi rpc handled the follow-up as a command/input-hook without running a model turn");
			}
		}
		this.cancelRequested = false;
		this.lastStopReason = undefined;
		this.lastErrorMessage = undefined;
		this.markActive();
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
		// pi's `abort` command awaits idle before replying, so its response arrives
		// after agent_settled; the local flag is what lets pre-1.1 pi classify the stop.
		this.cancelRequested = true;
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
			if (!this.alive && this.spawnError) {
				resolve({ success: false, error: this.spawnError });
				return;
			}
			const timer = setTimeout(() => {
				this.waiters.delete(id);
				resolve({ success: false, error: `timed out after ${Math.round(timeoutMs / 1000)}s` });
			}, timeoutMs);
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

	protected override onProcessExit(): void {
		for (const [id, waiter] of this.waiters) {
			clearTimeout(waiter.timer);
			waiter.resolve({ success: false, error: this.spawnError ?? "session process exited" });
			this.waiters.delete(id);
		}
		this.compacting = false;
		// An exit mid-turn is a failure, not an answer.
		this.settle({ status: "failed", error: this.spawnError ?? "pi rpc process exited before the turn ended" });
	}

	protected handleLine(line: string): void {
		let obj: any;
		try {
			obj = JSON.parse(line);
		} catch {
			return;
		}
		if (!obj || typeof obj !== "object") return;

		// --no-extensions already suppresses extension UI requests; if a host build
		// still emits a dialog, answer cancelled immediately so it cannot block forever.
		if (obj.type === "extension_ui_request") {
			if (
				typeof obj.id === "string" &&
				(obj.method === "select" || obj.method === "confirm" || obj.method === "input" || obj.method === "editor")
			) {
				this.writeLine({ type: "extension_ui_response", id: obj.id, cancelled: true });
			}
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

		// Reuse the one-shot pi parser: message_end / turn_end /
		// tool_execution_start have identical shapes in rpc mode.
		const event = ADAPTERS.pi.parseEvent(line);
		if (event) for (const cb of this.eventCbs) cb(event);
	}
}
