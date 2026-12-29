# JSON-RPC: string-id server requests and string error.data

## Problem

Two assumptions in `JsonRpcConnection` (`src/drivers/base.ts`) left sessions or
errors stuck:

1. [2026-09-20-jsonrpc-method-first-routing.md](2026-09-20-jsonrpc-method-first-routing.md)
   fixed replies colliding with inbound requests by routing any message with
   `method` before the pending table, but routed only numeric `id` values to
   `requestCbs`. It assumed ACP dialects always use integer ids ("no observed
   dialect sends one") and listed reasonix among the ACP dialects. JSON-RPC 2.0
   also permits string ids (codex `RequestId` is either); a string-id server
   request fell through to `notificationCbs` and was never answered, leaving
   the server's call hanging. Reasonix has since been retired:
   `SESSION_DRIVERS` (`src/drivers/index.ts:319`) now registers `pi`, `codex`,
   `codebuddy`, `claude`, `qoder`, `dsh`, and `kimi` only.
2. `errorDataDetails` (`src/drivers/base.ts:250-262`) extracted only
   `data.details` from error `data`. CodeBuddy ACP can reject `session/steer`
   (params built at `src/drivers/index.ts:337-338`) with code `-32602`,
   `message: "Invalid params"`, and the actionable reason in string
   `data` (`"Missing or empty contentBlocks array"`). Only `Invalid params`
   reached the rejection message.

## Decision

This note supersedes the numeric-only string-id clause of
[2026-09-20-jsonrpc-method-first-routing.md](2026-09-20-jsonrpc-method-first-routing.md)
while retaining its method-before-pending-table shape routing. Keep the Sep 20
note as history — notes are never deleted.

- **String-id requests (commit `c47c90d`).** In `handleLine`
  (`src/drivers/base.ts:345-355`), a message with string `method` and a numeric
  or string `id` goes to `requestCbs` and returns — never consumed as a reply
  by the pending table; only a method message with neither id type becomes a
  notification. `respond(id, result)` and `respondError(id, message, code = -32601)`
  take `number | string` and echo the id verbatim
  (`src/drivers/base.ts:313-319`). `JsonRpcConnection` is now exported (line 264)
  so `test/jsonrpc-string-id.test.ts` subclasses it directly.
- **String `error.data` (commit `cb23008`).** `errorDataDetails` returns
  `data.slice(0, 500)` when `data` is a string (`src/drivers/base.ts:251`).
  `handleLine` still rejects with `${method}: ${message} — ${hidden}` when a
  detail is present (`src/drivers/base.ts:362-367`).

Classes sharing this behavior: the only direct subclass of `JsonRpcConnection`
is `BaseSessionDriver` (`src/drivers/base.ts:379`), extended by `AcpDriver`
(`src/drivers/acp.ts:236` — ACP dialects `codebuddy`, `dsh`, `kimi`, instantiated
at `src/drivers/index.ts:324,411,489`) and `CodexAppServerDriver`
(`src/drivers/codex-app-server.ts:44`). `PiRpcDriver`
(`src/drivers/pi-rpc.ts:37`) and both stream-json drivers
(`src/drivers/stream-json.ts:68,603`) extend `StdioProcess` directly and are
unaffected.

## Alternatives considered

1. **Keep numeric-only ids and drop string-id requests or close the session on one.**
   Strongest reason: preserves the smaller `respond(id: number)` contract and fails loudly on a peer shape the dialect never promised, instead of stalling until timeout.
   Why rejected: dropping a string-id request silently strands the harness's pending call; closing the session turns a legal JSON-RPC 2.0 id type into a session outage. Widening the check and reply signatures is two lines of code and needs no teardown.
2. **Map string server ids to internal numeric handles at ingress and translate them back on reply.**
   Strongest reason: handlers and `respond` keep seeing numbers exclusively, so no caller of `respond` has to handle string ids.
   Why rejected: introduces a stateful id-translation table with lifetime/cleanup rules and collision edge cases to solve a problem `writeLine` does not have — JSON.stringify writes either id type verbatim, and `msg` is already passed whole to `requestCbs` (`src/drivers/base.ts:351`).
3. **Replace `error.message` with string `error.data`, or serialize unbounded `error.data` without truncation.**
   Strongest reason: replacement avoids a two-part concatenated string, and omitting the cap guarantees long server diagnostics are never cut off mid-sentence.
   Why rejected: replacing loses the generic message that names the failure category (`Invalid params`) and breaks callers matching message prefixes; unbounded arbitrary `data` bloats rejection text fed into receipts and steer refusals. Appending capped `hidden` after `detail` (`src/drivers/base.ts:367`) matches the existing `data.details` convention.
4. **Patch CodeBuddy `session/steer` params locally and leave `base.ts` untouched.**
   Strongest reason: avoids changing shared rejection text that regex-based predicates such as `kimiBenignModeRejection` (`src/drivers/index.ts:104`) inspect.
   Why rejected: `session/steer` already sends a `contentBlocks` array (`src/drivers/index.ts:338`); the defect was shared plumbing dropping string `data`, which any JSON-RPC method can return. Keeping `detail` first and appending the detail preserves existing message substrings.

## Consequences

- String-id permission escalations and other server requests reach
  `AcpDriver.handleRequest` (`src/drivers/acp.ts:574`) and codex handlers, and
  their replies carry the exact string id back to the server.
- CodeBuddy string-`data` errors now reject with text like
  `session/steer: Invalid params — Missing or empty contentBlocks array`.
  `test/jsonrpc-string-id.test.ts` covers string request/reply echo,
  `respondError` string ids, notifications, string `data` rejection text, and
  numeric id-collision routing.
- Outbound client requests still use numeric ids only: `nextId` starts at 1
  (`src/drivers/base.ts:265,286`), `pending` is `Map<number, ...>` (line 266),
  and reply matching requires `typeof msg.id === "number"` (line 358). A peer
  that stringified a client's numeric id in its reply would leave that request
  to time out (default 20s, `COMMAND_TIMEOUT_MS` line 15).
- `errorDataDetails` limits: the string branch slices 500 chars without trimming
  (line 251, unlike `details.trim()` at line 254); non-string primitive `data`
  returns `""` (line 252); object `data` still surfaces only `.details`.
- Rejections remain plain `Error` objects with no structured `code`/`data`
  fields, so callers such as `kimiLoginHint` and `kimiBenignModeRejection`
  regex-match concatenated message text that now includes appended `data`.
- Method-first routing retains the Sep 20 assumption that a reply never
  carries a `method` field; a dialect violating it would misroute replies.
