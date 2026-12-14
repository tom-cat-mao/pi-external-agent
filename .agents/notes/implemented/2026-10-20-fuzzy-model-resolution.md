# Fuzzy model resolution for pi and dsh

## Problem

Multi-provider harnesses (`pi` and `dsh`) expose large model catalogs with deep
provider/path prefixes (such as `tomcat-openai/dog/gemini-4-hydrogen`). Callers
frequently pass partial or casual model names (such as `"Hydrogen"` or
`"sonnet 5.5"`). Failing on non-exact strings forces extra lookup round-trips,
while silently guessing among multiple matches violates honest receipts.

## Decision

Add a shared pure tiered resolver (`src/model-resolve.ts`) with fail-closed
semantics:

- Tier 0 (exact): `value`, `label`, `provider/name`, `provider/id`, `id`, or
  `name`. Multiple matches stop here and fail closed as ambiguous.
- Tier 1 (normalized / tail segment): case-insensitive with whitespace, `_`, and
  `-` treated as equivalent separators across `label`, `id`, `name`, or the last
  `/`-separated segment.
- Tier 2 (multi-token): whitespace/`/`/`-`/`_`-split tokens must all appear in
  normalized searchable text (`provider`, `id`, `name`, `label`).

Wire the resolver in two places:

- `pi` (`src/hub/tools.ts`, `src/hub/registry.ts`): resolve against the host's
  `ctx.modelRegistry?.getAvailable?.()` with zero extra subprocesses, preserving
  an optional `:thinking` suffix (`off`..`max`). Fall back to pass-through when
  the host provides no model list. Refuse ambiguous/unknown models before spawn
  and before lazy tool activation, and record `requested` plus the resolution
  note on `dispatch.model`.
- `dsh` (`src/drivers/index.ts`): upgrade `resolveModelChoice` to use
  `resolveModel` against `session/new`'s advertised `model` config options,
  sending the matched opaque `choice.value`.

Other agents remain unchanged pass-through.

## Alternatives considered

1. Spawn `pi --list-models` or probe CLIs on dispatch.
   Strongest reason: works even without host `modelRegistry`.
   Why rejected: adds subprocess latency to every `pi` dispatch when the host
   already holds `ctx.modelRegistry.getAvailable()` in memory.

2. Pick the highest-scoring candidate when multiple models match.
   Strongest reason: fewer refusals on casual queries.
   Why rejected: silent model substitution violates honest receipts and can
   dispatch to an unintended provider or cost tier.

## Consequences

- `pi` and `dsh` accept partial, case-insensitive, and multi-token model names
  when unambiguous, with zero extra subprocesses.
- Ambiguous or unknown names fail closed with up to 8 candidate labels or
  closest suggestions (all options when the catalog has at most 10 entries).
- Stubbed test hosts without `ctx.modelRegistry` keep pass-through behavior.
