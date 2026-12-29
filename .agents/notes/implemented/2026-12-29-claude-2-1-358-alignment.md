# Claude 2.1.358 stream-json alignment

## Problem

`ClaudeStreamJsonDriver` had never been run against a live endpoint and static audit against Claude Code 2.1.358 / Agent SDK 0.3.358 found multiple contract bugs: `-p --output-format stream-json` without `--verbose` trips the CLI's `--print` stream-json verbose requirement; `initialize` resolved on `system/init` before the `initialize` control_response arrived and sent an extra inner `type` field; cumulative `total_cost_usd` was reported raw on every result so the meter double-counted cost across turns; plain `interrupt` left queued steer commands alive after interrupt; `isTerminalResult` omitted `error_max_structured_output_retries` and hung on non-string success `result`; unknown-mode `can_use_tool` defaulted to allow; `elicitation` got an error reply instead of official SDK decline; `steers` uuids never cleared on result/lifecycle confirmation and `control_cancel_request` was ignored.

## Decision

Add `--verbose` and `--permission-prompts host` to Claude stream-json `buildArgv` (one-shot `claude` buildDispatch also gets `--verbose` only for stream-json; codebuddy argv unchanged), fail closed on unknown mode or unsupported effort (`low`–`max`) before spawn, and keep session persistence default. Send inner `{subtype:"initialize"}` and resolve `ready` only on its `subtype:"success"` `control_response` (ignoring `system/init` for resolve, reading `claude_code_version` and `capabilities` from `system/init` and late acks only after boot succeeds). Keep steer payload `priority:"next", shouldQuery:false` with honest queued/not-applied receipt; track uuids in `steers` cleared by `command_lifecycle` (`completed` silent, `cancelled`/`discarded` warn once), interrupt `cancelled` receipt or result `user_message_uuids`. Send `interrupt` `{cancel_queued:true}` and surface `still_queued` leftovers as warnings. Convert cumulative `total_cost_usd` to monotonic positive deltas (`lastCostTotal` never lowered by zeroed frames) before emitting `costUsd` to the meter, while also exposing `contextTokens` getter from deduped main-thread `message.usage` token sums (never attached to `AgentEvent`). Allow `can_use_tool` only in `write`/`yolo`, decline `elicitation` with `{action:"decline"}`, leave undeclared `request_user_dialog` unanswered with a warning, ignore `control_cancel_request`, include `error_max_structured_output_retries` and fail malformed non-string `success` results. Attach `claudeSessionPolicy` on Claude adapter only. Keep `degraded` non-empty (`not live-tested; fixture-tested only (protocol statically aligned with Claude Code 2.1.358 / SDK 0.3.358)`).

## Alternatives considered

1. Interrupt active turn first and re-send guidance as fresh follow-up prompt to implement steer.
   Strongest reason: guaranteed delivery into a new model call rather than relying on fold timing.
   Why rejected: user invariant for steering is non-interrupting guidance; aborting the running turn destroys tool flow and violates steer semantics. `shouldQuery:false` + `priority:"next"` matches official SDK queued-context behavior.

2. Strip `degraded` after static alignment.
   Strongest reason: protocol fields now match 2.1.358 types and SDK 0.3.358.
   Why rejected: user explicitly forbade live Claude testing; claiming verified status without an endpoint run would overstate verification. Keep `degraded` non-empty and state static-only verification.

## Consequences

Claude runs never auto-allow permission prompts in unknown modes, never hang on non-string success results, settle queued steers cleanly on cancel, and meter accurate per-turn cost deltas across follow-ups (`meter.ts` sum logic unchanged; one-shot path unaffected). Handshake waits for actual initialize response success so control protocol is ready before first prompt. Claude remains flagged fixture-tested-only until a maintainer runs live tests.
