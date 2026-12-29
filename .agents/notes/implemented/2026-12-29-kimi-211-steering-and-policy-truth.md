# Kimi 2.11.1 ACP steering, notices and policy truth

## Problem

Kimi was pinned to source-read facts from 2.0.2 with `session.steer: false`. In 2.11.1 `kimi acp` exposes real mid-turn steering via vendor method `_session/steering`, advertised at top-level `initialize._meta.steering.supported` (not `agentCapabilities._meta.*.sessionSteer.method`), returning `{outcome:"injected"}` or `{outcome:"promptRequired",reason:"noRunningTurn"}`. Meanwhile logged-out `session/new` answers `-32000` with message `"Authentication required"`, which the old `kimiLoginHint` regex did not match, retry/auto-review notices emitted as message chunks polluted assistant text unless `session.notices` capability advertised, and partial output was dropped on failed prompt settle.

## Decision

Supersedes the "kimi has no steer" / `session: {steer: false}` / `steerViaConcurrentPrompt: false` clauses of [2026-09-21-kimi-acp-driver.md](2026-09-21-kimi-acp-driver.md), and confirms its previously unexercised auth-failure wording with live 2.11.1 evidence (`-32000` `"Authentication required"`), while retaining that note's `configureSession` phase, `plan`/`auto`/`yolo` mode map, `plan-mode-guard` readonly label, advertised model/`thinking` validation, and the delegated-subagent readonly limitation (now surfaced explicitly in policy text rather than only documented). For [2026-09-07-kimi-yolo-only.md](2026-09-07-kimi-yolo-only.md): its blanket adapter-wide yolo-only rule and `default_permission_mode` premise were already superseded by [2026-09-21-receipt-label-truth-pass.md](2026-09-21-receipt-label-truth-pass.md) (print mode forces Never Ask) and the Sep 21 ACP note; this note retains only what still holds — the one-shot `-p` print spelling refuses below-yolo tiers and effort (`KIMI_ONESHOT_TIER_REFUSAL` / `KIMI_ONESHOT_EFFORT_REFUSAL`).

Add optional `AcpDialect.steerExtension` (`method`, `isSupported(init)`, `unsupportedReason`, `parseResponse`) and `sessionNotices` to `AcpDriver`. `AcpDriver` exposes `steerUnavailableReason`, overrides `steer` to refuse when unavailable without sending RPC, and sends steering only via the extension method when configured — never via concurrent `session/prompt` and never touching `activePromptId` or settle state on a steer response. Kimi dialect passes `steerExtension` for `_session/steering` with `parseResponse` mapping `injected` to `accepted:true` and `promptRequired`/`noRunningTurn` to `accepted:false` with a reason naming the ended active turn so hub suggests follow-up, plus `sessionNotices: true`. `notice` session updates emit `warning` events. Failed prompts flush non-empty assistant message/thought buffers before settling `failed`. `kimiLoginHint` adds `authenticat`. `kimiModeId` (`readonly->plan`, `write->auto`, `yolo->yolo`) and `kimiThinkingToken` (verbatim pass + advertised-value validation) remain unchanged. Adapter `kimi.session.steer` becomes `true` (runtime-gated per session). Update `sessionPolicy`, `dispatchSummary`, `docs/kimi.md`, `docs/adapters.md`, skill matrix and READMEs to 2.11.1 policy semantics and the verified delegated-subagent readonly gap.

## Alternatives considered

1. Map Kimi onto existing `sessionSteer.method` discovery with a synthetic `disposition` string.
   Strongest reason: reuses the generic `steerMethod` branch with almost no new types.
   Why rejected: Kimi advertises at top-level `_meta.steering.supported` and returns `{outcome}` with `promptRequired` needing a local refusal, not an accepted disposition; forcing it into `steerMethod` also risks falling through to concurrent `session/prompt` (`-32600` busy), which would report undelivered guidance as accepted.

2. Keep `kimi.session.steer: false` and let steering stay follow-up only.
   Strongest reason: zero new protocol surface.
   Why rejected: 2.11.1 ships documented ACP steering over its own method with clean capability gating; leaving it disabled wastes upstream capability callers asked to have adapted.

## Consequences

`STEER_AGENT_IDS` includes `kimi`, but steer is accepted only on sessions whose handshake advertises steering (driver `steerUnavailableReason` gates hub, relay and direct driver calls). Relay `via: "steer"` on an unadvertised session refuses cleanly via `requireCapableTask`. Existing Kimi tiers and model/effort wire shapes are unchanged. The delegated-subagent readonly limitation (subagents inherit `manual` permission without plan state and `git-cwd-write-approve` lacks a mode check) remains upstream behavior and is stated explicitly in receipts and docs rather than hidden.
