# Qoder

Contract for `qodercli` 1.2.7 (`@qoder-ai/qodercli` npm `latest`) over `-p --input-format stream-json`.

## Invocation and framing

One-shot uses `qodercli -p <task> --output-format stream-json`; persistent sessions use `qodercli -p --output-format stream-json --input-format stream-json` without a prompt argv. Each turn is one LF JSON line: `{"type":"user","message":{"role":"user","content":[{"type":"text","text":"..."}]},"parent_tool_use_id":null,"uuid":"<randomUUID>"}`.

## Lazy handshake

On 1.2.6/1.2.7 headless stream-json the CLI rejects the `initialize` control request (`control_response` `subtype:"error"`, `error_code:"unsupported_request"`). Session init is lazy: it starts only after the first non-empty user message and then emits `system`/`init`. Driver sends the first user message immediately, holds `booting` until `system/init` (or 120s timeout/exit), then resolves `start()` with turn 1 active. It never sends `initialize`.

`system/init` carries `qodercli_version`, `model`, `tools`, camelCase `permissionMode` (`dontAsk`/`acceptEdits`/`bypassPermissions`) and capabilities `["interrupt_receipt_v1","interrupt_cancel_queued_v1"]`.

- `permissionMode` must match requested tier (`readonly`→`dontAsk`, `write`→`acceptEdits`, `yolo`→`bypassPermissions`). Mismatch while booting kills child and rejects `start()`; mismatch after boot fails turn and kills child.
- Pre-init auth/startup failure writes a synthetic `system/init`, `<synthetic>` assistant error and `is_error:true` result (string `result`, plus possible `error_during_execution`). During boot driver suppresses synthetic error events, never emits fake `done`/`message`, and rejects `start()` with the auth message.

## Turn and result records

`result` settles one turn. Accepted terminals: `subtype:"success"` with string `result` or `is_error:true`; error subtypes `error_during_execution`, `error_max_turns`, `error_max_budget_usd`, `error_max_structured_output_retries`; or any `is_error:true` with subtype. Missing, empty or non-string `subtype` is ignored. `failed` requires `is_error:true`, an error subtype or parser `error` event (plain `subtype:"success"` is not failed just from fallback text).

Failure payloads carry `errors: string[]` without `result`; `parseQoderStreamLine` joins `errors` first, then `result`, `error_message`, `terminal_reason` or subtype. Shared Claude helpers are untouched.

- All-zero `usage` (Qoder zeroes token counts unless internal flags expose them) emits no `usage`/`costUsd`/`contextTokens`; real nonzero counts map to `in`/`out`/`cached` usage.
- `total_cost_usd` is hardcoded `0` on Qoder (no cost events; credits are `total_credits`, not USD). `modelUsage[*].contextWindow` is `0`, so `contextWindow` stays undefined (never faked).
- Main-assistant `aborted:true` not superseded by a complete main assistant message -> `cancelled`; synthetic main-assistant API errors fail turn. Child-assistant errors (`parent_tool_use_id` non-null) do not settle main turn.

## Steering and unstarted-steer cleanup

`steer` sends one user message with `priority:"next"` and `shouldQuery:false` (never `"now"`, never interrupts). Verified 1.2.7 headless input pump reads `priority` (`next` default) and **drops `shouldQuery`**: step-boundary drains (`priority<=next`) inject prompt commands into the active AgentLoop and mark them consumed, so pump does not re-run them.

Receipt says queued/sent for next step boundary, never confirmed applied. Because `shouldQuery` is dropped, a steer arriving after the last drain would otherwise run as a new turn. Driver tracks steer `uuid`s, marks them started on `command_lifecycle` `state:"started"` (injected) and drops them on `completed`/`cancelled`/`discarded`, sends `cancel_async_message` (`message_uuid`) best-effort for still-unstarted steers at turn settle and before next `followUp`, and never claims applied delivery.

## Version gate

`external_agent_steer` requires stable `qodercli_version` from `system/init` ≥ `1.2.6` (verified concurrent input/control pump on `-p --input-format stream-json`). Releases 1.2.0–1.2.5 read stdin sequentially and `await` each turn before reading next line, so steer and interrupt sit unread until turn ends. The legacy 1.1.49 SDK-worker channel does not exist in 1.2.7. Missing, malformed, prerelease or older versions refuse steer with reported version; start, status, follow-up and stop keep working.

## Cancel, permissions and trust

- Cancel sends `interrupt` control request with `cancel_queued:true`; non-empty `still_queued` in response emits a warning. `cancel()` during boot kills child so lazy-init turn never runs.
- Inbound `can_use_tool` replies echo `request_id`: `deny` for `readonly` and `write`, `allow` for `yolo`. Missing `request_id` fails turn (or boot) and stops process.
- Tiers: `readonly` = `--permission-mode dont_ask` (denies asks without prompting; internal `dontAsk`) + `--tools Read,Grep,Glob,WebSearch,WebFetch` (unlisted built-ins denied and removed from active tools) + `--disallowed-tools mcp__*,Agent` + `--strict-mcp-config --mcp-config {"mcpServers":{}}` + `--settings {"disableAllHooks":true}` (also stops statusLine); `write` = `accept_edits`; `yolo` = `bypass_permissions`. Headless non-TTY `-p` auto-trusts cwd; driver still verifies `init.permissionMode`.
