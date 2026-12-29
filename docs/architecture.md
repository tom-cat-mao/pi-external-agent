# Architecture

Where each piece lives and how a dispatch flows.

## Dispatch flow

1. **Registration** — `src/hub/tools.ts` registers the seven tools, `src/index.ts` wires them in; three are always active, the rest arrive on the first dispatch that runs (see Prompt surface).
2. **Validation** — `validateDispatch(agent, mode, cwd, effort, conflictCwd, piExtensions?)` refuses before spawning: modes outside adapter limits, effort outside its range, pi extension flags on non-pi or readonly, concurrent writes to one directory (isolate uses a fresh worktree).
3. **Transport choice** — agents in `SESSION_DRIVERS` (all seven today) run `startPersistentTask` on their session driver; `buildDispatch` argv belongs to the one-shot path without a driver.
4. **Spawn and task registry** — the hub spawns the CLI and records it under a taskId: state, cwd, mode, transport, event log, session handle, watchdog counters.
5. **Monitoring** — drivers emit `AgentEvent`s from protocol frames (one-shot fallback parses stdout via `parseEvent`), feeding status, notifications and the answer.
6. **Watchdog** — a shared scanner flags stalls to the model, at most three per streak: quiet (no event for the task's effective threshold, its cadence clamped to `watchdogMs`) or struggling (warnings/errors arrive while no progress event has for 5m). `external_agent_wait` skips tasks it watches, so the waiter claims the stall first.
7. **Settle** — on process exit (one-shot) or turn end (persistent) the task settles, notifies, and lands in status or receipt; an aborted wait releases it for `session_start` re-delivery. On a `done` settle finalize runs four fail-open steps: archive long answers, run `verify` via `pi.exec`, collect worktree diff-stat, append board rows. Usage/cost lands in the meter (`/external_agent_stats`); [capabilities.md](capabilities.md) holds wait, stall and store/verify detail.

## Prompt surface

Tool text has three layers: the always-active fixed surface (hard-budgeted at 3,500 chars), the `external-agent` skill read on demand, and runtime refusals naming unsupported CLI behavior. The session-only four are parked at `session_start`, activated by the first dispatch that runs. Details: [prompt-surface.md](prompt-surface.md).

## Receipts

Every dispatch returns a receipt: the exact argv, the effective policy, the transport, the watchdog setting, and the model/effort forwarding notes. A persistent receipt's `argv` starts empty and fills with `driver.argv` once `driver.start` resolves. Unsupported overrides are reported, not forwarded; a refusal names its reason. The receipt is the honest-reporting contract: what the CLI was asked to do.

## Transports

- **One-shot** (`src/adapters.ts`) — a headless process per task; process exit is completion, defined by `buildDispatch` plus `parseEvent`.
- **Persistent** (`src/drivers/`) — a long-lived stdio session settling at turn end, keeping context for follow-ups. Drivers: pi rpc (`PiRpcDriver`), codex app-server (`CodexAppServerDriver`), ACP (`AcpDriver`: codebuddy, dsh, kimi), stream-json (`ClaudeStreamJsonDriver`, `QoderStreamJsonDriver`). `SESSION_DRIVERS` selects one; adapter `session` flags plus runtime `driver.steerUnavailableReason` gate steer/follow-up (unsupported calls refuse). JSON-RPC requests with a method route by shape for numeric or string `id`, and string `error.data` appears in rejections.

## Tool map

| Tool | Role |
|---|---|
| `external_agent_start` | Validate, spawn, register; returns a taskId. `notify` = settle channel, `watchdog` = stall minutes |
| `external_agent_status` | Progress, events, answer, steering availability; `tail` bounds events (default 8) |
| `external_agent_wait` | Block in-turn until named tasks settle; `mode: "any"` returns on the first |
| `external_agent_compare` | Fan one task out to 2–8 agents; answers side by side |
| `external_agent_stop` | Protocol cancel where supported, then SIGTERM/SIGKILL; `all: true` stops every task |
| `external_agent_steer` | Guide a running persistent task at its next step boundary |
| `external_agent_follow_up` | Continue a settled persistent session; `purpose` labels a relay |

Handlers live in `src/hub/tools.ts`, act on `src/hub/registry.ts`, and read differences from `ADAPTERS`.

## Fleet observability

`src/fleet.ts` builds one pure snapshot (session buckets, model provenance, briefs, context occupancy) shared by the TUI widget, footer, `/external_agent_fleet` overlay (`src/fleet-ui.ts`) and `external_agent_status`. Details: [fleet.md](fleet.md).

## See also

- [adapters.md](adapters.md) — per-CLI capability matrix and permission mappings.
- [prompt-surface.md](prompt-surface.md) — the three layers of tool text and the activation flow.
- [qoder.md](qoder.md) — the Qoder stream-json contract, including the steering version gate.
