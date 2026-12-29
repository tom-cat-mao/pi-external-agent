# SoL-Pi-inspired overhaul: archive, verify, templates, relay, isolation

Status: implemented (frozen 2026-09-19; contracts and shipped deltas verified against code)

## Problem

External-agent answers were inlined into the coordinator transcript and replayed on every later provider request
(compare worst case ≈16k tokens once, then every turn). Answers had no persistence layer (MAX_EVENTS ring, registry
cleared on shutdown). Verification cost coordinator turns. Worker-to-worker exchange routed through the coordinator's
channel. Parallel write tasks were refused by validateDispatch without an isolation escape hatch.

## Decision

All ten contracts shipped; summaries below state shipped behavior in code:

1. **Answer archive (hub-side).** On a `done` settle with a session dir (`finalizeHooks.sessionDir`), answers
   `>4000` chars (`ARCHIVE_INLINE_CHARS`) or with both `## Summary` and `## Details` (`extractSummary` requires both)
   write to `<session-dir>/external-agent/answers/<taskId>-turn<N>.md` via `ensureStored` (`src/artifacts.ts`,
   `src/hub/registry.ts:199-211,327-333`): sha256 recorded, `O_EXCL|O_NOFOLLOW`, mode 0600, pre-existing file accepted
   only if byte-identical. Inline is handle (`ans_<sha256-12-hex>`) plus Summary or 500-char-per-side whole-line head/tail
   excerpt (`EXCERPT_CHARS = 500`). Recall pages `external_agent_status(taskId, offset)` on the latest archive at
   ≤15,872 bytes / ≤398 lines per page (`16*1024-512`, `400-2` reserves) with `next_offset`/`eof` header; mid-UTF-8
   offsets snap forward to a lead byte. Earlier turns stay on disk; unarchived detail status truncates at `MAX_ANSWER_CHARS`.
   Write failure fails open to inline and records `archiveError` (`archive unavailable`).
2. **verify param.** `start`/`compare` accept `verify:{command, timeoutSeconds?}`. Caller `verify.command` wins; else
   `parseSuggestedVerifyCommand` reads `## Suggested verify command`. Runs on `done` only via `pi.exec("bash", ["-lc", cmd])`
   in `task.cwd` with timeout `(verifyTimeoutSeconds ?? 120) * 1000` ms (120s default, uncapped in hub schema). Result carries
   `command`, `exitCode`, `durationMs` and `outputTail` (first ≤1,500 chars of combined stdout+stderr from `truncate`, plus
   cut marker when cut); skips carry `exitCode: null` and `skipped` reason.
3. **Templates.** Data files resolved project `<cwd>/.pi/external-agent/templates/` → user `~/.pi/agent/external-agent/templates/`
   → builtin `templates/` (`src/templates.ts`). Frontmatter (`name`, `version`, `description`) and `{{TASK}}`; text after
   `{{TASK}}` is footer. Applied once at start; unknown names refuse with searched paths. Five builtin files: `evidence-research`,
   `verify-report`, `review-report`, `relay-envelope`, `board-entry`. Receipts show `template: <name>@<version>`.
4. **Evidence rule.** Terminal: trust summary. Propagation (relay, board, acceptance): `path:line` anchors; hub extracts ≤12
   anchor refs (`anchorRefs`) into board rows and relay envelopes and never verifies them. Mechanical facts: post-settle
   worktree `git diff --stat HEAD` last 3 lines plus `git status --porcelain` count (`collectWorktreeDiff`), exit codes,
   event-carried meter samples.
5. **Relay.** `external_agent_follow_up` with `fromTaskId` (`relayAnswerToTask`, `src/hub/reporting.ts:564-680`): source
   `done`/`failed` with non-empty window (`running`/`stopped`/self refused); `offset` default 0, `length` default 4,000 clamped
   1–16,000; `purpose` `reproduce`/`combine`/`challenge` default `combine`; `message` ignored. Envelope via
   `loadTemplate("relay-envelope", { projectDir: target.cwd })`. Running target via `steer` (refused if unsupported/unavailable/
   unaccepted); other target states via `followUp` in an alive session (reclaimed refuses). Never spawns a task. Hop refusal at
   `source.relayDepth >= 2`. Receipt prints bytes, 8-hex `sha256`, `via`, `hop` and first 500 chars of excerpt; detail report shows `relays received: N` when nonzero.
6. **compare per-slot task.** `specs[].task?` optional; absent uses shared `task`.
7. **Worktree isolation.** `isolate:true` creates `<git-root>/.external-agent/worktrees/<taskId>` on branch `ea-<taskId>`; non-git
   cwd refuses; failed `git worktree add` cleans up partial branch/dir. Hub never merges or deletes retained worktrees. Inventory
   lists `ea-<name>(<age>)` (age `m`/`h`/`d`, oldest first; >5 entries shows first 3 plus `+N more`).
8. **Thin prompt.** Still seven tools, four lazy-parked until first dispatch. `test/prompt-surface-budget.test.ts` enforces fixed
   layer ≤3,500 chars (hard) and lazy four layer ≤3,500 chars (soft diagnostic), measured per layer.
9. **Meter.** In-memory per-task and lifetime counters (`in`/`out`/`cached`/`costUsd`) fed only by events carrying `event.usage`
   or numeric `event.costUsd` (`meterUsageEvent`). Unpriced label `as reported by the target CLIs; not billing`; `/external_agent_stats`
   emits `ctx.ui.notify(formatMeterSnapshot(...), "info")`.
10. **Build waves.** W0 spec (`5d95f77`); W1 leaf modules (`artifacts.ts`, `templates.ts` + `templates/`, meter) without `index.ts`
    edits; W2 hub wiring + tests; W3 relay; W4 board + isolate; per-wave `node --test` + `tsc --noEmit` + budget gates.

### Shipped deltas from the frozen spec

- Archive trigger requires both `## Summary` and `## Details` for ≤4,000-char answers (not Summary alone), runs only on `done`
  settles with a session dir, and uses 0-based archived-turn index (`archives.length`, first file `turn0`); byte-identical
  existing file is reused idempotently while differing bytes throw conflict.
- Spec's "Full text also goes to `details` (TUI-only)" did not ship: `taskSnapshot` (`src/hub/shared.ts`) carries no answer text,
  and `detailReport` renders `presentAnswer` (placeholder when archived). Full text is recalled via `readChunk` pages only.
- Recall page ceilings are 15,872 bytes / 398 lines (512-byte and 2-line headroom under 16KB/400) with UTF-8 lead-byte snapping.
- Verify default timeout is 120s uncapped; readonly worker-declared commands and missing `pi.exec` record `skipped`; `outputTail`
  holds the head slice from `truncate` (field name notwithstanding), not the end of output.
- Hub never substring-checks anchors and never took a git pre-snapshot: it extracts anchor refs and collects post-settle diff only.
- Relay has no new-task fallback for one-shot targets; target must be a persistent session. `message` is ignored on relay calls.
- `board-entry` ships in `templates/` but `src/` never loads it: compare board rows are built inline in `appendBoardEntry`.
- Worktree branch prefix `ea-<taskId>` and failed-`worktree add` cleanup shipped; inventory labels are branch names with ages.
- Prompt budget became two per-layer 3,500-char budgets instead of `current + 800` total; meter cost also comes from pi `cost.total`.

## Alternatives considered

1. **`pi.on("context")` projection to rewrite history (SoL-Pi does this).**
   Strongest reason: avoids extra tool round-trips to recall full answers in later turns.
   Why rejected: rewriting history destroys prefix cache from the edit point onward; we own our tool outputs, so pack-at-write at the source is strictly better.
2. **Worker-written report files as primary persistence.**
   Strongest reason: workers write files cheaply and reports are inspectable on disk without hub archive I/O.
   Why rejected: not a universal layer — readonly workers cannot write; hub archive persists answers across all modes without worker cooperation.
3. **New "report-writable" permission tier.**
   Strongest reason: gives readonly workers one explicit channel to persist long reports.
   Why rejected: unenforceable uniformly across seven different CLI permission harnesses; hub-side archive gives the same persistence without touching adapters.
4. **Threshold-based worktree reminder.**
   Strongest reason: quieter notifications surfacing only worktrees past some age or size threshold.
   Why rejected: rejected by owner — always-on neutral inventory is preferred, with imperative wording avoided so it does not pressure premature cleanup.
5. **Worktree-per-slice parallel builds editing index.ts concurrently.**
   Strongest reason: fewer waves and less cross-module sequencing during the build.
   Why rejected: merge conflicts concentrate in the hub entry file; module-first slicing keeps parallel lanes disjoint and each wave gated by tests.
6. **Hub-side semantic scoring of compare answers.**
   Strongest reason: saves the coordinator reading every full answer to pick a winner.
   Why rejected: standing invariant — the extension reports mechanical facts (exit codes, hashes, anchors), and judgment stays with the coordinator.

## Consequences

- Long answers stop replaying; recall costs extra status tool calls on bounded UTF-8-safe pages. Short template answers carrying
  both headings also archive, showing their Summary (or excerpt) plus handle inline.
- Reissued taskIds after `/reload` can collide with pre-reload archive files: `nextId` uses module-global `sequence`
  (`${agent}-${sequence}`) reset on reload while `sessionDir` persists on disk. A new `<agent>-<N>-turn0.md` with different
  bytes hits the conflict branch, stays inline and reports `[archive unavailable: ...]` in detail status (fail-open by design,
  observed live after a reload; session-unique archive naming is follow-up).
- Relay reduces coordinator visibility into worker exchange; mitigated by excerpt, sha256 prefix and 2-hop cap, not eliminated.
  Relay requires persistent target sessions and alive follow-up state.
- Worktrees accumulate by design; the neutral inventory line makes leftovers visible and leaves cleanup to the owner.
- Prompt surface stays inside two 3,500-char per-layer budgets. Meter samples only count what CLIs emit in `usage`/`costUsd` fields:
  on persistent sessions today `pi` and `claude` (plus `qoder` only if non-zero tokens are exposed) feed it, whereas `codex` and ACP
  emit context/text-only signals and add no samples. Numbers remain CLI-reported, never billing.
