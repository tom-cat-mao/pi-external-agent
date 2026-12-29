# Prompt surface

What tool text a session pays for, when it pays, and where the budget test pins it.

## Three layers

1. **Fixed tool surface** — the always-active `external_agent_start`, `external_agent_status` and `external_agent_stop`. Their names, descriptions, snippets, guidelines and parameter descriptions are injected into every provider request, dispatch or not, so they are hard-budgeted by `test/prompt-surface-budget.test.ts`.
2. **On-demand skill body** — `skills/external-agent/SKILL.md`, advertised through pi's `resources_discover` hook: only the skill's name and description enter the prompt. The model reads the file for the capability matrix, effort ranges, mode tiers, templates, the relay protocol and the verify/isolate/notify/watchdog knobs. Tool descriptions carry pointers (`read skill \`external-agent\``) instead of repeating that detail.
3. **Runtime refusals** — validation messages and dispatch receipts name what the target CLI will not do: an unsupported mode or effort, a version gate, a write conflict. This text is paid only when a dispatch asks, and it is the layer that stays exact as adapters change.

All seven tools are always registered. The four session-only tools — `external_agent_wait`, `external_agent_compare`, `external_agent_steer`, `external_agent_follow_up` — are parked outside the host active list until activated below.

## Activation flow

- **Parked at `session_start`**: the extension removes the four from the host's active list (`setActiveTools` minus the four), the only removal it performs, while the host is establishing its own list. Parking is unconditional — a host or a user that had them enabled loses them for this session too — and they return on the first dispatch. Only a genuinely new session is parked; a reload leaves an activated list alone (below).
- **Activated additively by the first dispatch that runs**: `recordDispatch` calls `activateLazyTools`, which flips `activated` and adds missing lazy names to `setActiveTools`. Hub validation or a one-shot `AdapterDispatch.refusal` returns before `recordDispatch`, neither activating nor announcing. A persistent `driver.start()` failure happens after `recordDispatch` and still activates and announces. Steer, follow-up and all-refused compare batches never reach `recordDispatch`.
- **Announced by the dispatching result**: the result of the dispatch that activated carries one line naming the four (`LAZY_ACTIVATION_NOTICE` in `src/hub/reporting.ts`). The line follows the dispatch, not the tool name, so an activating `external_agent_compare` batch announces on its own result too. Two dispatches racing in one tool batch activate once, and exactly one of their results carries the line.

A host without `getActiveTools`/`setActiveTools` makes no active-list writes: the four stay active from the start, while `activated` still flips and the line is still emitted. The `activated` flag lives on the shared task registry, so `/reload` cannot re-arm a session that already activated: pi reinstates every extension tool there, and the extension adds the four back to that list with the flag untouched; a session that never activated is parked again.

## Budgets

`test/prompt-surface-budget.test.ts` counts both layers with one collector: name + description + `promptSnippet` + `promptGuidelines` + every parameter description. The fixed layer is asserted ≤ 3,500 chars. The lazy layer is measured against the same ceiling as a soft check that reports a crossing as a diagnostic without failing the gate — only dispatched sessions pay it, so the number is recorded for the human reading the run, not enforced. Both totals print as diagnostics with the per-tool split.

Growth is a decision: a budget rises only with a note explaining what the extra chars buy, never by drift. The two layers are budgeted apart because they are paid apart — fixed text by every request, lazy text by sessions that dispatch.

Fleet observability adds zero prompt chars: `/external_agent_fleet` and the TUI widget/footer are human UI, and the LLM summary rides existing `external_agent_status` calls with unchanged tool text ([fleet.md](fleet.md)).

## See also

- [architecture.md](architecture.md) — dispatch flow, receipts, transports.
- [capabilities.md](capabilities.md) — archive, verify, templates, isolate.
