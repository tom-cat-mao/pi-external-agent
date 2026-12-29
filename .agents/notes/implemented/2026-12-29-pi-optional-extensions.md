# Optional pi extensions for child dispatches

## Problem

Child `pi` runs always received `--no-extensions`, preventing them from using extension-provided tools such as web search. Callers doing research needed default extension discovery or explicit `-e` extensions, while `readonly` pins `--tools read,grep,find,ls` and filters extension tools out.

## Decision

Supersedes the parenthetical assumption "`--no-extensions` already disables extensions" (and with it the idea that `extension_ui_request` frames are unreachable in practice) in [2026-12-28-fleet-observability-and-pi-1-12.md](2026-12-28-fleet-observability-and-pi-1-12.md): `--no-extensions` is now the default rather than unconditional once `noExtensions: false` or explicit `-e` entries load extensions. Retains and makes load-bearing that note's driver behavior — dialog `extension_ui_request` methods still receive an immediate `{ type: "extension_ui_response", id, cancelled: true }` reply so a child extension dialog can never block the session.

Keep `--no-extensions` as the default on both `PiRpcDriver` and one-shot `piAdapter.buildDispatch`. Add pi-only `external_agent_start` options `noExtensions?: boolean` and `extensions?: string[]`. `noExtensions: false` omits `--no-extensions`; each `extensions` entry adds `-e <entry>` (pi loads explicit `-e` entries even alongside `--no-extensions`). Both pass through `DispatchExtras` into `SessionStartInput`/`BuildArgsInput` and receipts. `validateDispatch` refuses them on non-pi agents, on empty/NUL `extensions` entries, and in `readonly` where the tool allowlist would hide extension tools.

## Alternatives considered

1. Enable default extensions for every pi child by default.
   Strongest reason: web search would work without new parameters.
   Why rejected: silently reintroduces recursive `pi-external-agent` grandchildren and breaks callers relying on clean child startup; default stays opt-in compatible.

2. Allow extension flags in `readonly` and widen `--tools`.
   Strongest reason: read-only web research needs `web_search`/`web_fetch`.
   Why rejected: unknown extension tools can write or run commands, so widening `--tools` would break mechanical readonly enforcement. Callers use `write` with a non-mutating task or explicit `-e` for pure search extensions.

## Consequences

Existing dispatches see identical argv. Fixed tool prompt surface grows by about 180 description characters, staying under the 3,500-char budget. Receipts name the active extension policy. Extension dialog UI requests continue to receive immediate `cancelled` responses.
