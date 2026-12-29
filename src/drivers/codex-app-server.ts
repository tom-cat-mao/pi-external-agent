/**
 * codex app-server — JSON-RPC 2.0, explicitly experimental.
 *
 * initialize (experimentalApi) -> `initialized` notification -> thread/start -> turn/start.
 * Steering requires expectedTurnId to match the active turn; turn/completed
 * (status completed|interrupted|failed) is the settle signal and the process
 * stays up.
 */

import { ADAPTERS, codexEffortToken, codexSandboxMode, type AgentEvent, type Effort } from "../adapters.ts";
import {
	BaseSessionDriver,
	COMMAND_TIMEOUT_MS,
	HANDSHAKE_TIMEOUT_MS,
	MAX_THOUGHT_CHARS,
	type SessionDriver,
	type SessionStartInput,
	type SteerResult,
} from "./base.ts";

// ---------------------------------------------------------------------------
// codex app-server
// ---------------------------------------------------------------------------

/**
 * Method names are centralized because `codex app-server` is explicitly
 * experimental and has renamed methods across releases. Verified against
 * codex-cli 0.180.0 (rust-v0.180.0 schemas and server source).
 */
const CODEX_SUBCOMMAND = "app-server";

const CODEX_METHODS = {
	initialize: "initialize",
	initialized: "initialized",
	threadStart: "thread/start",
	modelList: "model/list",
	turnStart: "turn/start",
	turnSteer: "turn/steer",
	turnInterrupt: "turn/interrupt",
} as const;

const MAX_SETTLED_TURN_IDS = 256;

export class CodexAppServerDriver extends BaseSessionDriver implements SessionDriver {
	readonly cwdForwardedToCli = true;

	private threadId: string | undefined;
	private currentTurnId: string | undefined;
	private readonly settledTurnIds = new Set<string>();
	private effort: Effort | undefined;
	private readonly agentId = "codex";
	private modelSeen: string | undefined;
	private contextWindowSeen: number | undefined;
	private contextTokensSeen: number | undefined;

	get currentModel(): string | undefined {
		return this.modelSeen;
	}
	get contextWindow(): number | undefined {
		return this.contextWindowSeen;
	}
	get contextTokens(): number | undefined {
		return this.contextTokensSeen;
	}

	buildArgv(): string[] {
		return [CODEX_SUBCOMMAND];
	}

	async start(input: SessionStartInput): Promise<void> {
		this.effort = input.effort;
		const sandbox = codexSandboxMode(input.mode);

		this.spawnProcess(ADAPTERS[this.agentId].bin, this.buildArgv(), input.cwd);
		this.onNotification((method, params) => this.handleNotification(method, params));
		this.onRequest((msg) => this.handleServerRequest(msg));

		await this.request(
			CODEX_METHODS.initialize,
			{
				clientInfo: { name: "pi-external-agent", version: "1.0" },
				capabilities: { experimentalApi: true },
			},
			HANDSHAKE_TIMEOUT_MS,
		);
		// codex expects the initialized notification before any other call.
		this.notify(CODEX_METHODS.initialized);

		const thread = await this.request(
			CODEX_METHODS.threadStart,
			{
				cwd: input.cwd,
				approvalPolicy: "never",
				sandbox,
				...(input.model ? { model: input.model } : {}),
			},
			HANDSHAKE_TIMEOUT_MS,
		);
		this.threadId = thread?.thread?.id;
		if (!this.threadId) throw new Error(`${this.agentId} app-server returned no thread id`);
		if (typeof thread?.thread?.model === "string" && thread.thread.model) this.modelSeen = thread.thread.model;

		if (input.effort !== undefined) {
			const token = codexEffortToken(input.effort);
			const targetModel = input.model ?? (this.modelSeen || undefined);
			if (targetModel) await this.assertEffortSupported(targetModel, token);
		}

		await this.startTurn(input.task);
	}

	private async assertEffortSupported(model: string, token: string): Promise<void> {
		let cursor: string | undefined;
		const seenCursors = new Set<string>();
		do {
			const res = await this.request(
				CODEX_METHODS.modelList,
				{ limit: 100, ...(cursor ? { cursor } : {}) },
				HANDSHAKE_TIMEOUT_MS,
			);
			const models = Array.isArray(res?.data) ? res.data : [];
			const found = models.find((m: any) => m?.model === model || m?.id === model);
			if (found) {
				const options = Array.isArray(found.supportedReasoningEfforts) ? found.supportedReasoningEfforts : [];
				const supported = options.map((o: any) => (typeof o === "string" ? o : o?.reasoningEffort)).filter(Boolean);
				if (!supported.includes(token)) {
					throw new Error(
						`codex model "${found.model ?? model}" does not support reasoning effort "${token}" ` +
							`(advertised: ${supported.join(", ") || "none"}). Pass a supported effort or omit effort.`,
					);
				}
				return;
			}
			const next = res?.nextCursor ?? res?.next_cursor;
			if (typeof next !== "string" || !next || seenCursors.has(next)) break;
			seenCursors.add(next);
			cursor = next;
		} while (cursor);
		throw new Error(
			`codex model/list did not advertise model "${model}"; cannot verify reasoning effort "${token}" before turn/start. ` +
				"Pass a model advertised by model/list or omit effort.",
		);
	}

	private handleServerRequest(msg: any): void {
		// approvalPolicy "never" means codex should not ask; if it still does,
		// decline only the individual operation rather than "cancel" (which aborts the whole turn).
		switch (msg.method) {
			case "item/commandExecution/requestApproval":
			case "item/fileChange/requestApproval":
				this.respond(msg.id, { decision: "decline" });
				return;
			case "execCommandApproval":
			case "applyPatchApproval":
				this.respond(msg.id, { decision: { denied: { rejection: "approvals are disabled for this session" } } });
				return;
			case "item/permissions/requestApproval":
				this.respond(msg.id, { permissions: {}, scope: "turn" });
				return;
			case "item/tool/requestUserInput":
				this.respond(msg.id, { answers: {} });
				return;
			case "mcpServer/elicitation/request":
				this.respond(msg.id, { action: "decline" });
				return;
			default:
				this.respondError(msg.id, `unsupported client request: ${msg.method}`, -32601);
				return;
		}
	}

	async followUp(message: string): Promise<void> {
		if (!this.threadId) throw new Error(`no ${this.agentId} thread to continue`);
		await this.startTurn(message);
	}

	async cancel(): Promise<void> {
		if (!this.threadId || !this.currentTurnId || !this.alive) return;
		await this
			.request(CODEX_METHODS.turnInterrupt, { threadId: this.threadId, turnId: this.currentTurnId }, 5_000)
			.catch(() => undefined);
	}

	protected async sendSteer(message: string): Promise<SteerResult> {
		if (!this.threadId || !this.currentTurnId) return { accepted: false, reason: `no active ${this.agentId} turn to steer` };
		const turnId = this.currentTurnId;
		try {
			// turn/steer returns the steered turn's id — the same turn, not a new one.
			// Do not overwrite currentTurnId from res.turnId so steer responses racing
			// turn/started or turn/completed cannot resurrect a stale id.
			const res = await this.request(
				CODEX_METHODS.turnSteer,
				{
					threadId: this.threadId,
					expectedTurnId: turnId,
					input: [{ type: "text", text: message }],
				},
				COMMAND_TIMEOUT_MS,
			);
			return { accepted: true, note: `accepted for turn ${this.currentTurnId ?? turnId}` };
		} catch (err) {
			// A stale expectedTurnId means the turn already ended: say so instead
			// of pretending the guidance landed.
			return { accepted: false, reason: err instanceof Error ? err.message : String(err) };
		}
	}

	private async startTurn(text: string): Promise<void> {
		// The turn is marked active BEFORE turn/start goes out, as the ACP and
		// Qoder drivers do. `codex app-server` can write the response and the
		// turn's notifications in one stdout chunk; a turn/completed read from
		// that chunk would reach settle() before the awaited response had run
		// its continuation and be dropped as if it were stale, leaving the task
		// running forever. Activating up front makes either arrival order work;
		// the response only contributes the turn id.
		this.currentTurnId = undefined;
		this.markActive();
		const res = await this.request(
			CODEX_METHODS.turnStart,
			{
				threadId: this.threadId,
				input: [{ type: "text", text }],
				...(this.effort !== undefined ? { effort: codexEffortToken(this.effort) } : {}),
			},
			COMMAND_TIMEOUT_MS,
		);
		// The turn may already have settled out of the same chunk; never adopt
		// the id of a turn that is no longer running or already settled.
		const id = res?.turn?.id;
		if (this.active && (typeof id !== "string" || !this.settledTurnIds.has(id))) this.currentTurnId = id;
	}

	private rememberSettledTurn(id: string | undefined): void {
		if (!id) return;
		this.settledTurnIds.add(id);
		if (this.settledTurnIds.size > MAX_SETTLED_TURN_IDS) {
			const oldest = this.settledTurnIds.values().next().value;
			if (oldest !== undefined) this.settledTurnIds.delete(oldest);
		}
	}

	private handleNotification(method: string, params: any): void {
		// Ignore notifications scoped to a different thread.
		if (params?.threadId && this.threadId && params.threadId !== this.threadId) return;

		switch (method) {
			case "turn/started": {
				const id = params?.turn?.id;
				if (id && this.settledTurnIds.has(id)) return;
				if (this.active) {
					if (id) this.currentTurnId = id;
				} else if (!id || !this.currentTurnId) {
					this.currentTurnId = id ?? this.currentTurnId;
					this.markActive();
				}
				return;
			}
			case "thread/started": {
				const model = params?.thread?.model;
				if (typeof model === "string" && model) this.modelSeen = model;
				return;
			}
			case "thread/tokenUsage/updated": {
				// Context occupancy only: this notification repeats per model call with
				// running figures, so feeding it to the summing meter would double-count.
				// last.totalTokens matches TUI tokens_in_context_window() (do not use total).
				const usage = params?.tokenUsage;
				const lastTokens = usage?.last?.totalTokens;
				if (typeof lastTokens === "number" && lastTokens > 0) this.contextTokensSeen = lastTokens;
				const modelWindow = usage?.modelContextWindow;
				if (typeof modelWindow === "number" && modelWindow > 0) this.contextWindowSeen = modelWindow;
				return;
			}
			case "turn/completed": {
				const turn = params?.turn;
				const id = turn?.id;
				const status = turn?.status;
				if (id && this.settledTurnIds.has(id)) return;
				if (status === "inProgress") return;
				// An explicit id matching neither the running turn nor a pending start
				// (currentTurnId unset while active) belongs to another/stale turn.
				if (id && this.currentTurnId && id !== this.currentTurnId) return;

				this.rememberSettledTurn(id);
				this.currentTurnId = undefined;
				if (status === "completed") {
					this.settle({ status: "done" });
				} else if (status === "interrupted") {
					this.settle({ status: "cancelled", error: turn?.error?.message });
				} else if (status === "failed") {
					const message = turn?.error?.message ?? `${this.agentId} turn failed`;
					const details = typeof turn?.error?.additionalDetails === "string" ? turn.error.additionalDetails.trim() : "";
					this.settle({ status: "failed", error: details ? `${message} — ${details}` : message });
				} else {
					this.settle({ status: "failed", error: `codex turn ended with unrecognized status ${JSON.stringify(status)}` });
				}
				return;
			}
			case "item/completed":
				this.emit(codexItemEvent(params?.item));
				return;
			case "error": {
				const message = params?.error?.message ?? params?.message;
				this.emit(message ? { kind: params?.willRetry === true ? "warning" : "error", text: String(message).slice(0, 500) } : null);
				return;
			}
			case "warning":
			case "configWarning": {
				const text = params?.message ?? params?.summary ?? params?.warning?.message ?? params?.text;
				if (!text) return;
				const details = typeof params?.details === "string" && params.details ? ` — ${params.details}` : "";
				this.emit({ kind: "warning", text: `${String(text)}${details}`.slice(0, 500) });
				return;
			}
			default:
				return;
		}
	}
}

function codexItemEvent(item: any): AgentEvent | null {
	if (!item) return null;
	switch (item.type) {
		case "agentMessage":
			return typeof item.text === "string" && item.text ? { kind: "message", text: item.text } : null;
		case "reasoning": {
			const parts: string[] = [];
			if (Array.isArray(item.summary)) parts.push(...item.summary.filter((s: any) => typeof s === "string" && s));
			if (Array.isArray(item.content)) parts.push(...item.content.filter((s: any) => typeof s === "string" && s));
			const text = parts.join("\n");
			return text ? { kind: "reasoning", text: text.slice(0, MAX_THOUGHT_CHARS) } : null;
		}
		case "commandExecution":
			return { kind: "tool", text: `$ ${String(item.command ?? "")}`.trim().slice(0, 200) };
		case "fileChange": {
			const paths = Array.isArray(item.changes) ? item.changes.map((c: any) => c?.path).filter(Boolean).join(", ") : "";
			return { kind: "tool", text: `edit ${paths}`.trim().slice(0, 200) };
		}
		case "mcpToolCall":
			return { kind: "tool", text: `mcp ${[item.server, item.tool].filter(Boolean).join("/")}`.slice(0, 200) };
		case "webSearch":
			return { kind: "tool", text: `webSearch ${String(item.query ?? "")}`.trim().slice(0, 200) };
		case "collabAgentToolCall":
			return { kind: "tool", text: `collab ${String(item.tool ?? item.prompt ?? "")}`.trim().slice(0, 200) };
		default:
			return null;
	}
}
