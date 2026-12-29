# Retire the reasonix adapter

## Problem

Reasonix upstream archived the repository and stopped maintaining the harness, and from v1.38.8 its ACP session boots in workspace-write without pinning a permission tier. Over ACP the extension could only reject `session/request_permission` prompts, so `readonly` silently stopped confining in-workspace writes while receipts still carried a readonly label.

## Decision

Remove `reasonix` from `AgentId`, `ADAPTERS`, `SESSION_DRIVERS`, one-shot effort mapping helpers, tool enum values, tests, READMEs, the `external-agent` skill and present-tense docs. Keep `driver-rejected-prompts` in `READ_ONLY_ENFORCEMENTS` for deserialization compatibility with receipts recorded earlier in a session, with generic display text. Leave historical decision notes under `.agents/notes/` unchanged as point-in-time records. Do not bump `package.json` version in this feature change; releases use their own version PR.

Supersedes the keep-supported decision of [2026-09-21-reasonix-readonly-version-boundary.md](2026-09-21-reasonix-readonly-version-boundary.md) (its refusal to ship a fix now and its plan to capability-negotiate `tool_approval` on upgrade past 1.38.7) and the reasonix-specific `driver-rejected-prompts (confines only ≤1.38.7; fail-open from 1.38.8)` receipt text of [2026-09-21-receipt-label-truth-pass.md](2026-09-21-receipt-label-truth-pass.md), while retaining that enum value itself for legacy receipt deserialization and display compatibility. Both older notes' root-cause finding — `reasonix acp` pins no tier and fails open from 1.38.8 — is what forced this retirement rather than being contradicted by it.

## Alternatives considered

1. Keep `reasonix` and capability-negotiate `tool_approval` from ACP `configOptions`.
   Strongest reason: upstream ACP later added `--permission-mode` and `tool_approval` config options, which could pin tiers on new versions.
   Why rejected: upstream archived the project, so there is no maintained target to track; keeping an archived harness with version-dependent permission semantics imposes permanent maintenance and safety burden for no ongoing benefit.

2. Keep `reasonix` as yolo-only (`minMode: "yolo"`) and drop readonly support.
   Strongest reason: users with a working old binary could still run bounded tasks.
   Why rejected: an archived dependency adds a seventh-stale adapter surface to test, document and keep honest in prompt/skill budgets; callers still have six other maintained execution agents.

## Consequences

Seven agents remain: `codex`, `pi`, `kimi`, `codebuddy`, `claude`, `qoder`, `dsh`. `compare` still allows up to 8 slots per batch (slot count is independent of agent catalog size). Prompt surface and matrix docs shrink by one row. The legacy `driver-rejected-prompts` label is retained for receipt type and render compatibility; snapshots whose `agent` is the retired reasonix id are skipped by `isTaskSnapshot` and rendered as plain transcript text.
