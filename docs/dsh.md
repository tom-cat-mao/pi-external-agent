# dsh

The current contract for the `dsh` harness, aligned with and verified on
`dsh-v0.4.0-rc.1` (npm `latest` tag) over ACP composition and live turns.

## Production transport

dsh is normally driven over ACP (`dsh --profile acp --patch <overlay>`). The
headless one-shot adapter remains only to satisfy the shared `Adapter` interface
and its focused tests; the tools do not select it while dsh has a session driver.
Consequently headless-only surfaces such as `--json` and `--session-id` are not
part of this extension's dsh contract.

## Permissions

Every spawn carries `~/.dsh/cordis.patch.pi-external-agent.yml`. The overlay is
last in dsh's composition order, so it replaces the `permission` row's whole
config with the three extension presets and:

```yaml
defaultPreset: !!js process.env.DSH_PERMISSION_MODE ?? 'workspace-write'
```

Fresh sessions pin that preset through dsh's permission service. The
`sandbox-policy` and `approval` rows read the same environment variable at boot.
The overlay is rewritten when stale and replaced rather than followed when a
symlink occupies its reserved name.

An offline `dsh --profile <profile> --patch <overlay> --dump-config` probe checks
the composed permission row, its three presets, the `defaultPreset` env
expression, and the two env-hooked rows. Successful probe results are memoized per profile, overlay path and binary (custom probe runners and unavailable probes re-probe next dispatch); the last `--patch` layer in a row's `patched by` list is the winning patch. For
`readonly` and `write`, any finding refuses the dispatch: the extension will not
claim a sandbox boundary it cannot prove. `yolo` warns and continues because it
deliberately promises no confinement.

The ACP driver rejects `session/request_permission` in `readonly` and `write`,
so a sandbox escalation cannot widen either tier. `yolo` allows the request. The
tier vocabulary is `DSH_PERMISSION_MODE=read-only|workspace-write|danger-full-access`.

## Model and effort

`session/new` advertises a `model` selector and, when the exact model supports
reasoning, a `reasoning_effort` selector. The model argument may be the exact
opaque advertised value, a unique model name or `provider/model` name, or a
unique case-insensitive, tail-segment, or multi-token fuzzy match against the
advertised catalog; the extension sends only the advertised selector value.
Ambiguous or unavailable models fail the session start with candidates.

The model is set first from the advertised catalog selector (`choice.value`), and
the returned `configOptions` are authoritative for effort. Effort resolves by
exact-first candidates (`dshEffortCandidates`), picking the first token in that
model's advertised `reasoning_effort` options:

- `off` → `off`, `none`, `disabled` (never `""`, which is Provider default and can think);
- `minimal` → `minimal`, `low`; `low` → `low`;
- `medium` → `medium`, `high`; `high` → `high`;
- `xhigh` → `xhigh`, `max`; `max` → `max`.

DeepSeek native models advertise `off`, `low`, `high`, `max` (so `minimal`→`low`,
`medium`→`high`, `xhigh`→`max` still apply there), while pi-ai routes may
advertise `minimal`/`medium`/`xhigh` directly and match exactly. After setting
`reasoning_effort`, driver verifies both `{ configOptions }` presence and the
option's `currentValue` equaling the sent token. If no candidate is advertised
(e.g. thinking-disabled models advertising only `off`, or `max` absent when only
`xhigh` exists), start fails before any prompt. Live turns verified `effort:"off"`
and model/context reporting on `deepseek-v4-flash`.

## Session and steering

ACP permits one in-flight prompt per session and dsh advertises no steer method.
`external_agent_steer` therefore refuses dsh immediately and sends no concurrent
prompt. Follow-up after the turn settles is supported and keeps the same session
context. Idle sessions are reclaimed by the hub's normal idle policy.

The shared `~/.dsh` remains the user's own home: profiles, plugins, ACP
credentials and sessions are theirs. An inherited `DSH_HOME` is stripped so the
overlay, probe and child all resolve the same home. Telemetry is the
composition's to decide; the extension sets no telemetry variable.
