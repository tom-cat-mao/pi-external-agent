---
name: external-agent
description: "Capability reference for the external_agent_* delegation tools: agent comparison matrix, effort levels, permission tiers, templates, steer/follow-up support, relay protocol. Read before choosing an agent, effort, mode, or template for external_agent_start, or before steering."
---

# External-agent capability index

Reference for the `external_agent_*` delegation tools: which agent to pick and how
each knob behaves. Live state — task ids, answers, receipts — is not here; read it
with `external_agent_status`. Humans can watch live fleet status, models and briefs via the auto widget above the editor, the footer line and `/external_agent_fleet` (human UI, not a model tool); the model's fleet summary is in `external_agent_status`.

## Agent matrix

All seven agents accept `mode: readonly | write | yolo`, default to `yolo`, and sit
behind one dispatch path: a persistent session driver where the agent has one, a
one-shot process otherwise.

| Agent | Provider (`bin`) | Best use | Read-only bound by | Effort | Steer | Follow-up | Degraded |
|---|---|---|---|---|---|---|---|
| `codex` | OpenAI (`codex`) | Primary workhorse for code writing and task execution | harness: `--sandbox read-only` | off, minimal–max (session checks `model/list`) | yes | yes | — |
| `pi` | pi itself (`pi`) | Workhorse with a fully configurable model (`model` → child `--model`, fuzzy-resolved against host `modelRegistry` with optional `:thinking` suffix; ambiguous/unknown fails closed) | harness: `--tools read,grep,find,ls`; no sandbox, so write ≈ yolo | off–max | yes | yes | — |
| `kimi` | Moonshot (`kimi`) | Execution workhorse like codex and pi; tiers over its ACP session | plan-mode guard vetoes Write/Edit + driver rejects prompts (delegated subagent writes not confined) | off–max (session only) | yes, capability-gated | yes | — |
| `codebuddy` | Tencent (`codebuddy`) | Fast repository explorer; a full execution agent too | best effort: `dontAsk` + `--settings` rules + PreToolUse Bash hook (soft tool denies; not an OS sandbox) | off–max (ACP `thought_level` advertised; one-shot `off` refused) | yes (`session/steer`) | yes | — |
| `claude` | Anthropic (`claude`) | Full coding agent; shares pi's gateway, so no model diversity | CLI mode `dontAsk` denies what is not pre-approved; write/yolo host prompts auto-allowed | low–max | yes | yes | statically aligned with 2.1.358 / SDK 0.3.358; fixture-tested only, not live-tested |
| `qoder` | Alibaba Qoder (`qodercli`) | Third independent executor or reviewer | harness: `dont_ask` + built-in tool allowlist; MCP and Agent launches denied | off, low–max (no `minimal`) | yes (qodercli ≥1.2.6) | yes | — |
| `dsh` | DeepSeek harness (`dsh`) | Workhorse on a DeepSeek-native harness (`model` fuzzy-resolved against ACP advertised options; ambiguous/unknown fails closed) | harness: `DSH_PERMISSION_MODE` through dsh's own sandbox; readonly/write escalations driver-denied | off–max (ACP advertised) | no | yes | — |

Read-only is enforced mechanically for every agent except codebuddy (harness
sandbox, tool allowlist, CLI `dontAsk` or plan guard plus driver fail-closed
replies), never by a prompt request alone. `codebuddy` readonly is best-effort:
CLI `dontAsk` + settings deny rules + a heuristic Bash hook, not an OS sandbox.
`write`/`yolo` are permission-rule tiers, not an OS boundary, wherever the agent has
no sandbox. Concurrent write/yolo tasks in one directory are refused; qoder's
non-default modes also need a trusted startup directory.

## Effort

- Opt-in: set `effort` only when the user explicitly requests a level, never inferred
  from task complexity. Omit it to inherit the target CLI/config default; `"off"` is
  an override, not an omission.
- Levels per agent are the Effort column above; a request outside the range is
  refused with the supported list.
- `kimi` and dsh's ACP path forward effort per session, validated against the
  advertised vocabulary; dsh's headless one-shot spelling is not production.
  `codex` uses `--effort` (exec) / `turn/start.effort` (`off`→`none`), checked
  against `model/list` supported levels on sessions; `qoder` uses
  `--reasoning-effort`.

## pi extensions

`extensions` and `noExtensions` are `pi`-only (`external_agent_start` and per-slot in `external_agent_compare`). `noExtensions: false` and non-empty `extensions` run in `write`/`yolo` and are refused in `readonly` (`noExtensions: true` and `extensions: []` are no-ops). By default `pi` spawns with `--no-extensions`, which turns off discovery and configured/built-in extensions, so a child cannot dispatch grandchildren through `external_agent_*`.

Pick by intent (pi has no OS sandbox: `write` and `yolo` both give full `bash`/`edit`/`write`):

- **Give pi its normal configured extensions (web search, etc.): pass `noExtensions: false` and omit `extensions`.** This omits `--no-extensions` and loads pi's discovered extensions (`~/.pi/agent/extensions`), `settings.json` `extensions`/package extensions, and built-ins. Trade-off: if `pi-external-agent` is among configured packages, the child also loads it and gets its own `external_agent_*` tools on a fresh registry outside the parent's cwd conflict checks — tell the child in `task` not to delegate.
- **Load only specific extensions without pi's configured set: pass `extensions: [...]` and leave `noExtensions` at its default (`true`).** Child argv then has `--no-extensions` next to `-e <entry>`. That pairing is intentional, documented pi behavior: `--no-extensions` disables discovery, configured and built-in extensions, while explicit `-e` paths still load (pi dedupes canonical paths, so combining with `noExtensions: false` never double-loads a file). Prefer `builtin:<name>` (e.g. `builtin:mcp`) or absolute paths.

Rules and limits:

- **`readonly` refuses `noExtensions: false` and non-empty `extensions`.** `--tools read,grep,find,ls` hides non-allowlisted tools, but extension code runs unsandboxed at load and in hooks and can shadow an allowlisted name like `read`. Do not pass off `pi` `write` with "please don't edit" instructions as read-only. For harness-enforced read-only web research use `agent: "qoder"`, `mode: "readonly"` (pins `Read,Grep,Glob,WebSearch,WebFetch`).
- **Paths and sources:** entries are trimmed and exact-deduped; `[]` means omitted. Local paths (anything without `npm:`, `git:`, `github:`, `http:`, `https:`, `ssh:`, `builtin:` prefixes — use `git:` or `https:` prefixes for git URLs, not bare `git@...` scp syntax) are existence-checked files or directories (`~` and `~/` expand, `file://` works). Relative paths resolve against the task's child cwd (`isolate` worktree root, not caller cwd); preflight runs before worktree creation against source repo root `worktree.base`, and untracked files in a subdirectory aren't copied into a fresh worktree — prefer tracked repo-root-relative paths or absolute paths with `isolate`. `builtin:` names and `npm:`/`git:` sources are resolved by pi itself; package sources can fetch over the network at startup and add a warning event.
- **Startup timing:** the driver probes `get_state` (5s, best-effort) then queues `prompt` on stdin until pi's RPC reader attaches. Prompt response timeout is 120s when extensions are opted in (`noExtensions: false` or non-empty `extensions`), 20s otherwise.
- **`--no-extensions` does not disable skills or prompt context:** skills, prompt templates, `AGENTS.md` and `APPEND_SYSTEM.md` still load, so child prompts may mention tools that are disabled.
- **Startup failures and runtime errors:** missing local paths fail pre-spawn with `Refused:`. Broken extension code, unknown `builtin:` names, or two extensions registering the same tool/flag name fail pi startup (`exit 1`), with pi's stderr surfaced in `spawn error`/`stderr` and attempted `argv` in the receipt. Runtime `extension_error` frames surface as non-fatal warnings.
- **Dialog UI:** once RPC reads stdin, dialog methods (`select`/`confirm`/`input`/`editor`) are answered `cancelled` and other UI messages ignored. Dialogs fired during `session_start` run before pi attaches stdin (upstream `earendil-works/pi#12147`): an extension awaiting a dialog there can hang or exit startup.

## Permission tiers

`readonly` forbids mutations, `write` allows workspace edits, `yolo` removes the
sandbox — a yolo agent can modify or delete anything on this machine. An omitted
`mode` uses the agent's own default (yolo everywhere today). The tiers are enforced
by the harness or the session driver, so a tier the agent cannot really run is
refused at dispatch instead of being labelled.

## Templates

`template: "<name>"` wraps the task text with a reusable output contract. First hit
wins: `<project>/.pi/external-agent/templates/<name>.md` → `~/.pi/agent/external-agent/templates/<name>.md`
→ builtin. An unknown name is refused with the searched paths.

Builtins:

- `evidence-research` — read-only research; Summary plus Details with `path:line` anchors.
- `verify-report` — write tasks; change list plus one suggested verify command.
- `review-report` — reviews; verdict plus a per-item checklist with evidence locations.
- `relay-envelope` — worker-to-worker message format; every relay travels through it.
- `board-entry` — evidence-board row format; compare builds its rows inline from these
  fields rather than loading the template.

## Steer and follow-up

Both need the agent's persistent session; all seven agents have one.

- `external_agent_steer` works on codex, pi, kimi (when advertised), codebuddy, claude
  and qoder. It is not an interrupt: the message lands at a step boundary. If
  the turn already ended, use `external_agent_follow_up`.
- `kimi` steering uses `_session/steering` and works only when `initialize`
  advertises top-level `_meta.steering.supported === true`. Otherwise steer is
  refused with a reason and follow-up still works; concurrent `session/prompt`
  is never used for steering.
- `codebuddy` steering calls `session/steer` with `contentBlocks` (never a
  concurrent `session/prompt`). `steered:true` means buffered into the active
  turn for its next model step boundary, not confirmed applied; `steered:false`
  (`idle`/`stale`) means the turn already ended or is not steerable — use
  `external_agent_follow_up` then. Session effort maps `off` to `thought_level`
  `disabled` and refuses unadvertised levels for the chosen model before any
  prompt. CodeBuddy ACP `yolo` is `fullAccess` and `readonly` is `dontAsk`
  (one-shot yolo stays `bypassPermissions`).
- `dsh` is follow-up only: a concurrent prompt is rejected and no steer method is
  advertised. A steer call is refused, never queued or claimed as delivered.
- `claude` steer sends `priority: next`, `shouldQuery: false` user frames (folds at next step boundary of active turn or stays queued as context if it misses; never starts a turn and is not confirmed applied). `cancelled`/`discarded` `command_lifecycle` notices and non-empty `still_queued` interrupt receipts surface as warnings. Interrupt requests `cancel_queued: true`; `elicitation` is auto-declined.
- `qoder` steering requires stable `qodercli_version` >= 1.2.6 from `system/init`
  (concurrent `-p` stream-json pump); older/missing versions refuse steer only.
  It sends `priority: "next"` at step boundaries. Because headless Qoder drops
  `shouldQuery`, unstarted steers are cancelled via `cancel_async_message` at
  settle and before the next follow-up so they never run as new turns. Receipts
  say queued/sent, never confirmed applied.
- `external_agent_follow_up` continues the same session, so it keeps everything the
  worker did and learned. A session idled past 30 minutes is reclaimed and the
  follow-up is refused — dispatch a new task instead.

## Relay

`external_agent_follow_up` with `fromTaskId` wraps a window of another task's
answer in `relay-envelope` (resolved against the target's cwd) and delivers it to
an existing session — it never spawns a new task, and `message` is ignored (the
receipt notes this). `purpose` is `reproduce` | `combine` | `challenge` (default
`combine`); `offset` defaults to byte 0 and `length` to 4000 bytes (clamped
1–16000).

- Source: `running` or `stopped` refuses; `done` or `failed` works if the excerpt
  at `offset` is non-empty (archived sources also obey the recall line cap).
  Self-relay refuses.
- Target: must be a persistent session supporting the delivery channel. A
  `running` target gets `steer` (refused if steering is unsupported, unavailable
  or rejected); any non-running target gets `followUp` as a new turn in its same
  session, refused if the session was reclaimed.
- Hops: refused when `source.relayDepth >= 2` (fresh tasks start at 0); target hop
  becomes `max(target.relayDepth, source.relayDepth + 1)`, so chains from fresh
  tasks cap at 2 hops.

## verify, isolate, notify, watchdog

- `verify: {command, timeoutSeconds?}` runs the command via `pi.exec` after settle
  to done (`timeoutSeconds` default 120s, uncapped by the hub) and reports its exit
  code plus `outputTail` (first ≤1,500 chars of output, not the end) — a mechanical check, no verdict. A
  `verify-report` worker's suggested command is the fallback, skipped on readonly.
- `isolate: true` runs the worker in a fresh git worktree
  `<git-root>/.external-agent/worktrees/<taskId>` on branch `ea-<taskId>`; a non-git cwd
  is refused, and the hub never merges or deletes retained worktrees (only cleans
  up a failed `git worktree add`).
- `notify` — `steer` (default) interrupts at the end of the current tool batch,
  `followUp` when you are idle, `nextTurn` on the user's next message, `off` never
  (poll `external_agent_status`).
- `watchdog` — minutes of quiet before a stall notice (default 15; `0` disables
  both quiet and struggling detection). Quiet adapts to 8× the median meaningful
  gap (3m floor, `watchdog` ceiling) once 5 gaps are measured; *struggling* is 5m
  without message/reasoning/tool while noise events arrive. Notices cap at 3 per
  streak. `notify: "off"` suppresses push delivery only; `external_agent_wait`
  still returns early once every running watched task is stalled.

Runtime details — supported levels, refusal reasons, live receipts — also surface via
dispatch refusal messages and `external_agent_status`.
