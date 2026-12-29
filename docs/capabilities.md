# Capabilities: archive, verify, templates, meter

Opt-in mechanics around a dispatch; the coordinator's reference.

## Answer archive

Answers >4000 chars or carrying both `## Summary` and `## Details` are written
to `<session-dir>/external-agent/answers/` on `done` settle (per-turn files, sha256
recorded); others stay inline. Inline text: handle plus Summary (else head/tail excerpt):

```
[answer archived: ans_<id> | N bytes | M lines | sha256:xxxxxxxx |
 recall: external_agent_status({taskId, offset})]
```

Recall pages `external_agent_status({taskId, offset})` — byte offset, ≤15,872
bytes/398 lines per page, `next_offset`/`eof` in header. Fail-open: write errors
keep answers inline and note `archive unavailable` in status. Persistent
sessions archive each turn; recall pages the latest.

## verify

`verify: {command, timeoutSeconds?}` (start/compare) runs via `pi.exec` in task
cwd on `done` settle, reporting exit code and `outputTail` (≤1,500 leading chars
plus cut notice; `timeoutSeconds` default 120, uncapped).
Mechanical; no rollback. Without a caller command, `verify-report`'s
`## Suggested verify command` is used — skipped with reason for readonly tasks
or when `pi.exec` is unavailable.

## Templates

`template: "<name>"` wraps task text. First hit wins:
`.pi/external-agent/templates/<name>.md` (project) →
`~/.pi/agent/external-agent/templates/<name>.md` (user) → builtin. Markdown with
frontmatter (`name`, `version`, `description`) and one `{{TASK}}`; text after it
is the final contract. Unknown names refuse with searched paths.

Builtins: `evidence-research` (Summary + anchored Details), `verify-report`
(changes + verify command), `review-report` (verdict + checklist),
`relay-envelope` (relay wrapper, loaded against target cwd), `board-entry` (row
format; never auto-loaded).

## Isolate

`isolate: true` (start/compare) runs in `<git-root>/.external-agent/worktrees/<taskId>`
on branch `ea-<taskId>`; non-git cwd refuses. Never merged or deleted except
cleaning a failed `git worktree add` (`--force`). Status and settle notice carry
path and branch; status adds diff-stat. `retained worktrees:` lists remainders
(>5: 3 plus `+N more`).

## Board

compare appends one JSONL row per settled `done` slot with an answer (`claim`,
`anchors`, `answerRef`, `answerSha256`, `status: "unverified"`, etc.) to `board`
(resolved against call cwd), default `<session-dir>/external-agent/board.jsonl`
(only with a session dir); `""` disables. Report adds a `board:` digest line; write
errors are non-fatal and reported.

## Relay

`external_agent_follow_up` with `fromTaskId` wraps an answer window in
`relay-envelope`; `message` is ignored (receipt notes it). Never spawns a task.

- Source: `running` or `stopped` refused; `done` or `failed` allowed; self refused.
  `offset` default 0; `length` default 4000, clamped 1–16000 bytes. Latest archive
  (recall line cap applies) or inline text sliced on character boundaries; empty
  excerpt refuses. `purpose`: `reproduce`|`combine`|`challenge` (default `combine`).
- Target: persistent session supporting the channel. `running` target → `steer`
  (refused if unsupported, unavailable or unaccepted); non-running → `followUp`
  as a new turn in an alive session (reclaimed refuses).
- Hops: refused when `source.relayDepth >= 2`; target hop =
  `max(target.relayDepth,source.relayDepth+1)` — fresh chains cap at 2.
- Receipt: excerpt bytes, 8-hex `sha256` prefix, `via`, hop, first 500 chars of
  excerpt. `relays received: N` appears in `external_agent_status({taskId})`
  detail reports for persistent targets.

## Meter

Meter sums event-carried `usage`/`costUsd` samples per task and lifetime, unpriced.
On persistent sessions: `pi` reports usage tokens and `costUsd` (`cost.total`>0);
`claude` usage tokens plus non-zero `total_cost_usd` as positive per-turn deltas;
`qoder` usage tokens only when non-zero counts are exposed, never cost on 1.2.7
(`total_cost_usd`=0). `codex` and ACP (`kimi`,`codebuddy`,`dsh`) emit context/text
signals without meter fields, adding no samples. `/external_agent_stats` notifies
headed `external-agent stats (as reported by the target CLIs; not billing):`.

## Evidence rule

Terminal consumption: trust summary. Propagation (relay, board, acceptance):
Details need anchors; hub extracts ≤12 `path:line` anchors into envelopes/board
rows, never verifies them — verification is caller/verifier's job. Git diff-stat,
exit codes and CLI usage are captured mechanically.

## Wait and watchdog

`external_agent_wait` (`timeout` default 600s, clamped 5–3600s; `mode` `"all"`
default, `"any"`) exits on settle, timeout, or once every *running* watched task
(even for `"any"`) is stalled and notice-due; reports `events during wait:` counts
plus last event. Stall (shared by wait and 30s scan): *quiet* (`watchdog` default
15m, or ≥5 gaps: 8× median meaningful gap clamped 3m…`watchdog`) or *struggling*
(5m without message/reasoning/tool while noise events arrive). Notices cap at 3
per streak; `notify: "off"` blocks pushes only; `watchdog: 0` disables both.
