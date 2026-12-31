# Fleet observability

All 7 agents (`pi`/`codex`/`claude`/`qoder`/`kimi`/`codebuddy`/`dsh`) degrade honestly when unreported (verified on pi 1.12.0; floor pi>=0.85).

## Scope and buckets

Per-process `tasks` Map (main pi session only) survives `/reload`, resets on `new`/`resume`/`fork`/`quit`. `dispatched` (`task.dispatched !== false`, post-acceptance spawn failure included) excludes adapter refusals (`refused` only when nonzero). `active+inactive+ended === dispatched`:

- `active`: `task.state === "running"`.
- `inactive` (legend `inactive (idle sessions)`): alive idle persistent session reusable for `external_agent_follow_up`, with 30m countdown (`IDLE_REAP_MS`, idle reap).
- `ended`: closed session/process (`!sessionAlive`, stopped teardown, 30m reclaim, startup failure). `done`/`failed`/`stopped` last-turn tallies over non-running dispatched tasks.

Brief (`task.brief`/`task.task` fallback): mechanical control-escaped one-line pre-`template` prompt, CJK-fitted with `…`; no extra LLM call.

## Model and context provenance

Priority: `driver.currentModel`/`task.observedModel`→`dispatch.model.requested` (`(requested)`, `modelSource:"requested"`)→`"default"`.

- `pi` rpc (`--mode rpc`): pre-prompt 5s-capped best-effort/post-settle non-blocking `get_state` give `provider/id` and `model.contextWindow`; `message_end`/`turn_end` set `currentModel`/`contextTokens` (`totalTokens` else `input+output+cacheRead+cacheWrite` sum, skipped on error/aborted).
- `pi` one-shot (`--mode json`): `turn_end` sets `observedModel`, `contextTokens`, meter usage.
- `codex`: `thread/start`/`thread/started` `thread.model`→`currentModel`; `thread/tokenUsage/updated` `last.totalTokens`→`contextTokens`, `modelContextWindow`→`contextWindow` only (never meter-summed).
- `claude`: `system/init`/`message.model`→`currentModel`; `modelUsage`→`contextWindow`; deduped main `input_tokens+cache_read_input_tokens+cache_creation_input_tokens` sum→`contextTokens`; meter gets result usage and positive `total_cost_usd` deltas.
- `qoder`: `system/init`/`message.model` (skip `<synthetic>`)→`currentModel`; `contextWindow` omitted when Qoder reports 0.
- ACP (`kimi`/`dsh`/`codebuddy`): `model` `configOptions` `currentValue`→display `name` (no invented `provider/` prefix), refreshed on set responses/`config_option_update`; `usage_update` (`used`/`size`)→tokens/window (`ctx=used/size` text).

External-agent never sets/caps/overrides contextWindow (pi lacks `--context-window` flag and `set_context_window` RPC); catalog or user `~/.pi/agent/models.json` (`providers.<id>.modelOverrides.<modelId>.contextWindow`/custom `models`, never mutated) sets it. Example pi 1.12.0: `kimi-coding/k3.2-flash`=`1048576` (1M), `k3-256k`=262144. Occupancy `ctx 12k/1.0M (1%)` via `formatTokensCompact` (`<1000` int, `<10k` 1-decimal `k`, `<1M` rounded `k`, `>=1M` 1-decimal `M`).

## TUI surfaces

`ctx.mode==="tui"` only. `taskRegistry.fleetWidgetMode` (default `auto`, survives `/reload`): `auto` mounts while `active+inactive>0`, unmounts when all `ended`; `always` while `dispatched>0`; `off` hidden.

- Widget (`ctx.ui.setWidget` key `external-agent-fleet`, `placement:"aboveEditor"`): header `External agents · <D> dispatched · <A> active · <I> inactive · <E> ended`, ≤5 rows sorted active→inactive→ended (stable; `active`/`inactive`/`done`/`failed`/`stopped`/`refused` label, taskId, model dropped narrow, brief), width-fitted pre-coloring (never wraps), `+N more · /external_agent_fleet`.
- Footer (`ctx.ui.setStatus("external-agent", ...)`): `agents <A> run/<I> idle/<E> end` (`agents <E>/<D> ended` all ended), cleared when empty.
- `/external_agent_fleet` (human-only, zero prompt chars; tool schemas/descriptions unchanged): borderless centered overlay (`overlay:true`, width `"88%"`, maxHeight `"82%"`, margin 1) with counts/outcomes/legend, height-windowed list, detail (brief, model provenance, state/countdown, context/usage, cwd, error/activity). Keys: `↑/↓`/`j/k` (`tui.select.up`/`down`+raw fallbacks), `Enter`/`Tab` details, `x` (`closeIdleSession`) closes selected `inactive` only (keeps row/history, `inactive→ended`; running tasks/`external_agent_stop` untouched), `w` cycles `auto→always→off`, `Esc`/`q`/`Ctrl+C` close (`done()` once; `dispose()` idempotent/non-reentrant, closes no tasks, no `setWidget`/`setStatus`). One unref'd 2s timer (while visible/active) + coalesced `notifyFleet`; shutdown drops timers/refs silently. Non-TUI `ctx.hasUI` notifies `formatFleetReport(snapshot)` (`info`).

## LLM status and meter

`external_agent_status` (no `taskId`) prepends `Fleet: <D> dispatched · <A> active · <I> inactive (idle sessions) · <E> ended` (` · <R> refused` if >0) plus (when outcomes exist) `Turn outcomes so far: <done> done · <failed> failed · <stopped> stopped`; rows add `model <label>` (`(requested)` unconfirmed), `[bucket]`, brief, worktree lines. Empty session: `"No external agent tasks in this session."` `detailReport` keeps persistent `session:`, adds `session state:`, `model:` (`requested:` when different), `context:` (when known).

`/external_agent_stats` meters events carrying usage/cost (pi `turn_end`, claude result usage/cost deltas; ACP `usage_update` is context-only; `source`=agent id; pi `costUsd` only CLI-reported >0, never estimated). `taskRegistry.meter` survives `/reload`, resets on non-reload end (no cross-reset taskId mixing), ignores detached late events (registry identity guard).

## Session and pi 1.12 contracts

`runFollowUpTurn` (tool+relay) runs `beginFollowUpTurn` pre-`await driver.followUp()` (`state`/`eventSeq`-guarded rollback, remaining-time-reap re-arm); `inactive` requires `driver.alive !== false`, non-`stopped`. `PiRpcDriver` settles only on `agent_settled` (≥0.80.4); `cancelled`←`aborted:true` (≥1.1.0)/last `stopReason:"aborted"`/pre-`abort` `cancelRequested` (0.85–1.0); `stopReason:"error"`→`failed`+`errorMessage` (reset per turn). Follow-up uses `prompt` with `streamingBehavior:"followUp"` (no bare `follow_up` fallback); `prompt` `handled`→reject (preflight fail→reject too); `steer` `handled`→`{accepted:false}`. Default `--no-extensions` (`-e` still loads); `noExtensions:false` or `-e` in `write`/`yolo` enables extensions; RPC-loop dialogs answered `cancelled:true` ([limits](pi-extensions.md)), non-dialogs ignored.

`piAdapter.parseEvent` maps `message_end` (error before text), `turn_end` usage/cost/model/`contextTokens`, and compaction events. `PiRpcDriver` emits terminal `error` only at `agent_settled` (retries can recover), `clear_queue` before `abort`, and warns on `--thinking` clamp via `get_state` `thinkingLevel`.

`devDependencies` pin `@earendil-works/pi-coding-agent@1.12.0` `@earendil-works/pi-ai@1.12.0` `@earendil-works/pi-tui@1.12.0` `typebox@1.3.27`; `peerDependencies` `"*"`.
