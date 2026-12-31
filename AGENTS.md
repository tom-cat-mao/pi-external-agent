# AGENTS.md

Working rules for agents editing this repository.

## Layout

- `src/index.ts` — extension entry: binds tool surface, `pi.exec`, stats command, session lifecycle.
- `src/hub/tools.ts` — the seven tool registrations and their descriptions.
- `src/hub/registry.ts` — task registry/state machine: validation, one-shot/persistent transports, settle finalize, notifications, stall watchdog, worktrees, session lifecycle.
- `src/hub/reporting.ts` — caller-facing text: status, receipts, compare and relay reports.
- `src/hub/shared.ts` — task/receipt types, hub constants, pure formatting helpers and input predicates.
- `src/adapters.ts` — per-CLI one-shot adapters: argv spelling and stdout parsing (incl. usage/cost), plus the `ADAPTERS` registry.
- `src/dsh-launch.ts` — dsh launch on shared `~/.dsh`: lazy idempotent permission-preset `--patch` overlay and per-profile `--dump-config` anchor; readonly/write refuse unproven.
- `src/drivers/` — persistent steer/follow-up drivers: `base.ts` (stdio+JSON-RPC), per-protocol files (`pi-rpc`, `codex-app-server`, `acp`, `stream-json`), `index.ts` (`SESSION_DRIVERS`).
- `src/fleet.ts` + `src/fleet-ui.ts` — pure fleet snapshot/formatting model (buckets, model provenance, briefs) and TUI widget/footer/`/external_agent_fleet` overlay.
- `src/artifacts.ts` — answer archive: settle-time content-addressed store, inline placeholder, paged recall.
- `src/templates.ts` + `templates/` — task-template loading (project > user > builtin) and the five builtins.
- `skills/external-agent/SKILL.md` — capability index pi loads on demand via `resources_discover`.
- `src/meter.ts` — CLI-reported usage/cost counters behind `/external_agent_stats`.
- `hooks/` — `codebuddy-readonly.js` PreToolUse Bash hook for codebuddy readonly `--settings`.
- `scripts/build-pi-package-release.mjs` + `scripts/smoke-pi-package-release.mjs` — prebuilt JS staging (`dist-pi-package/`) and offline real-pi install smoke.
- `test/` — `node:test` suites; pi packages are stubbed via `registerHooks`.

## Commands

- `node --test "test/**/*.test.ts"` — full suite.
- `npx tsc --noEmit` — typecheck.
- `npm run build:pi-package` and `npm run smoke:pi-package -- --dir dist-pi-package` — local prebuilt staging and smoke.

Release flow: merge `release: vX.Y.Z` version PR to `main`, push `vX.Y.Z` = `package.json` version → [.github/workflows/release.yml](.github/workflows/release.yml) runs gates, builds and smoke-tests prebuilt JS, fast-forwards `pi-package` branch, creates immutable `pi-vX.Y.Z` install tag on its release commit, and ensures GitHub Release `vX.Y.Z` with tarball + sha256 assets (re-runs idempotent). Manual `workflow_dispatch` input `tag` backfills. Details: [docs/release.md](docs/release.md).

Run only the test file relevant to your change; run the full suite before committing.

## Invariants

- **No wall-clock kill.** Tasks run to completion; stall watchdog notifies after quiet (default 15m), model decides whether to stop. See [.agents/notes/implemented/2026-08-17-no-wall-clock-timeout.md](.agents/notes/implemented/2026-08-17-no-wall-clock-timeout.md).
- **Permission tiers enforced mechanically** — by target CLI harness or driver protocol replies (dsh ACP escalation deny), never prompt requests. See [docs/adapters.md](docs/adapters.md).
- **One tool surface.** `agent` is an enum rather than one tool per CLI, because tool descriptions cost context in every request. See [.agents/notes/implemented/2026-08-17-single-tool-surface.md](.agents/notes/implemented/2026-08-17-single-tool-surface.md).
- **Non-trivial changes ship with a note** in `.agents/notes/` in the same commit.

## Documentation rules

- [docs/](docs/) holds present-tense facts about the current system — no change-of-state or revision history, in English or Chinese. History belongs to git and notes.
- [.agents/notes/](.agents/notes/) holds decision records. Template: Problem / Decision / Alternatives considered / Consequences. Alternatives state their strongest reason and why rejected. No `INDEX.md` — the folder is the status.
- Budgets are enforced by test: `AGENTS.md` ≤ 550 words, each `docs/*.md` ≤ 650 words, each `docs/postmortem/*.md` ≤ 800 words, each note ≤ 120 lines, each README ≤ 70 lines.
- Index: [docs/architecture.md](docs/architecture.md) (dispatch/receipts) · [docs/adapters.md](docs/adapters.md) (matrix) · [docs/capabilities.md](docs/capabilities.md) (archive/verify) · [docs/prompt-surface.md](docs/prompt-surface.md) (tool text) · [docs/qoder.md](docs/qoder.md) (Qoder stream-json contract) · [docs/dsh.md](docs/dsh.md) (shared home, permission overlay, ACP model/effort) · [docs/kimi.md](docs/kimi.md) (ACP session, tiers, effort) · [docs/fleet.md](docs/fleet.md) (fleet UI) · [docs/release.md](docs/release.md) (releases) · [docs/pi-extensions.md](docs/pi-extensions.md) (pi extensions) · [docs/postmortem/](docs/postmortem/) (postmortems).
