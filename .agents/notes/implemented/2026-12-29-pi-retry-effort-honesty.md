# pi retry, cancel-queue and thinking-clamp honesty

## Problem

Pi auto-retries failed assistant attempts (`stopReason:"error"`) and can still succeed before `agent_settled`. The adapter emitted `kind:"error"` on every failed attempt's `message_end` and again on `auto_retry_end` failure, so one-shot runs that recovered and exited 0 were classified `failed` (`registry.ts` checks `!errorsOf(task)`), and persistent runs carried intermediate error events into status/finalize even when `done`. `cancel()` sent `abort` without clearing pi's queues, so queued steering/follow-up messages survived and ran in a later turn. Pi clamps unsupported `--thinking` levels to the model's `thinkingLevelMap` without failing, while effort receipts claimed exact forwarding.

## Decision

Refines two clauses of [2026-12-28-fleet-observability-and-pi-1-12.md](2026-12-28-fleet-observability-and-pi-1-12.md): its "last assistant `stopReason === \"error\"` maps to `failed`" persistent mapping (now suppressed for retryable attempts and `auto_retry_end` failures until `agent_settled`, with one error emitted only on terminal failure) and its unconditional `piAdapter.parseEvent` error emission on `stopReason === "error"` (superseded on the one-shot path by stateful `createPiEventParser()`). Retains from that note `agent_settled`-only settling (never `agent_end` + grace timer, which cuts off `willRetry` compaction recovery), `lastStopReason` reset on turn start, and the pure stateless `parseEvent` shape. Its effort-clamp warning is new here (Dec 28 made no `--thinking` forwarding claim beyond passing the flag).

Add optional `Adapter.createEventParser()` and a `createPiEventParser()` stateful factory used per child on the one-shot path. Keep stateless `parseEvent` pure for compatibility. `PiRpcDriver` suppresses per-attempt `message_end` errors and `auto_retry_end` failures, emitting one `kind:"error"` before settling `failed` at `agent_settled` (or none when recovered). `cancel()` sends `clear_queue` (5s cap, best effort) before `abort`. On start, driver compares `input.effort` with `get_state` `data.thinkingLevel` and emits a warning naming both levels when pi clamps. Update `effortSessionNote` and one-shot effort note to state clamping behavior.

## Alternatives considered

1. Keep emitting per-attempt errors and change hub `errorsOf` handling to ignore errors followed by messages.
   Strongest reason: no new parser factory needed.
   Why rejected: `errorsOf` also serves status reporting and other CLIs; changing its semantics leaks retry transients into user-visible error lists and warning streams.

2. Parse the warning text pi itself prints to stderr on clamp.
   Strongest reason: zero RPC calls added.
   Why rejected: `StdioProcess` does not parse stderr into structured events, stderr format is not a stable contract, and pre-prompt `get_state` already runs and exposes authoritative `thinkingLevel`.

## Consequences

Recovered retries produce clean `done` outcomes and warning-only retry logs; terminal failures emit exactly one error event and still settle `failed`. Cancel no longer leaks queued steering into subsequent turns. Effort overrides that pi clamps now surface an explicit warning with the applied level. Fleet md documents the updated behavior within budget.
