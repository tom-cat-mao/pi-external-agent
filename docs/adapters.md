# Adapters

Matrix of `ADAPTERS` in `src/adapters.ts`; keep both in sync.

All seven share one dispatch path; omitted mode uses the default, out-of-range is refused.

| Agent | Provider (`bin`) | Default | Modes | Read-only | Effort | Steer | Follow-up | Degraded |
|---|---|---|---|---|---|---|---|---|
| `codex` | OpenAI (`codex`) | yolo | readonly–yolo | yes: `--sandbox read-only` | off, minimal–max (model-advertised) | yes | yes | — |
| `pi` | pi itself (`pi`) | yolo | readonly–yolo | yes: `--tools read,grep,find,ls` | off–max | yes | yes | — |
| `kimi` | Moonshot (`kimi`) | yolo | readonly–yolo | plan-mode guard vetoes Write/Edit + driver-rejected prompts (delegated subagent writes not confined) | off–max, session-only (one-shot refused) | yes, capability-gated | yes | — |
| `codebuddy` | Tencent (`codebuddy`) | yolo | readonly–yolo | best-effort: `dontAsk` + `--settings` + Bash hook | off–max (ACP advertised); minimal–max one-shot | yes | yes | — |
| `claude` | Anthropic (`claude`) | yolo | readonly–yolo | yes: `dontAsk` mode denies what was not pre-approved | low–max | yes | yes | statically aligned with Claude Code 2.1.358 / SDK 0.3.358; fixture-tested only, not live-tested |
| `qoder` | Alibaba (`qodercli`) | yolo | readonly–yolo | yes: `dont_ask` + built-in tool allowlist | off, low–max (no minimal) | yes, version-gated | yes | — |
| `dsh` | DeepSeek harness (`dsh`) | yolo | readonly–yolo | yes: dsh sandbox via `DSH_PERMISSION_MODE` over a permission-preset overlay; readonly/write escalations driver-denied | off–max, ACP advertised | no | yes | — |

Read-only names the enforcement layer; `degraded` marks a known-degraded upstream. Without a sandbox, write/yolo are permission-rule tiers, not an OS boundary.

## kimi: tiers over ACP, print mode still yolo-only

A dispatch boots `kimi acp`, sets the tier with `session/set_mode` before the first prompt (`readonly` → `plan`, `write` → `auto`, `yolo` → `yolo`) and configures effort and model per session. Steer uses `_session/steering` only when top-level `_meta.steering.supported` is true; otherwise `external_agent_steer` refuses without sending RPC and follow-up still works. The one-shot `-p` spelling pins no tier and refuses effort. Details: [kimi.md](kimi.md).

## codebuddy ACP

Readonly `dontAsk`, settings and hook denies soft-deny silently; Bash hook allows are heuristic, and driver `reject` aborts the turn. Write `acceptEdits` is no workspace boundary. Mode, model and `thought_level` (`off`→`disabled`) go via `session/set_config_option`, failing before prompt if unadvertised. Steer uses `session/steer` `contentBlocks` (`steered:true` buffered, `steered:false` refused; never concurrent prompt).

## qoder: steering version gate

Qoder lazy `system/init` follows the first user message and its `permissionMode` must match requested tier or start fails. Steering needs stable `qodercli_version` ≥ 1.2.6; late unstarted steers are cancelled via `cancel_async_message` at settle. Details: [qoder.md](qoder.md).

## dsh: shared home, permission overlay

Every ACP spawn passes the final `--patch` overlay, replacing dsh's `permission` row with three presets and a `defaultPreset` reading `DSH_PERMISSION_MODE`; sandbox-policy and approval read it too. A `--dump-config` anchor checks them. readonly/write refuse when unproven; yolo warns. ACP escalations are rejected for readonly/write, keeping write workspace-only. Model and effort are validated ACP config options. dsh is follow-up only: one prompt may be in flight and steer is absent. Headless is not production; inherited `DSH_HOME` is stripped.

## Permission mappings

- codex: `--sandbox read-only`/`workspace-write`/`danger-full-access`.
- pi: readonly pins `--tools` (extensions refused); write/yolo default `--no-extensions` (`-e` loads), `noExtensions:false` loads configured extensions ([pi-extensions.md](pi-extensions.md)).
- codebuddy ACP: `dontAsk`+`--settings`+hook/`acceptEdits`/`fullAccess` (one-shot `default`+hook/`acceptEdits`/`bypassPermissions`).
- claude: persistent stream-json argv carries `--verbose --permission-prompts host` with `dontAsk`/`acceptEdits`/`bypassPermissions`. Under readonly `dontAsk`, CLI denies unapproved tools and skips `can_use_tool` (allow rules, read-only Bash heuristics and hooks apply), preempting the driver's fail-closed `can_use_tool` backstop. Under write (`acceptEdits`) and yolo (`bypassPermissions`), residual host `can_use_tool` prompts are auto-allowed by driver (broader than `acceptEdits` alone); deny rules and hooks still bind.
- kimi (session; the `-p` spelling pins no tier): `plan`/`auto`/`yolo` over ACP, readonly fail-closed.
- qoder: `dont_ask` + built-in allowlist/`accept_edits`/`bypass_permissions`.
- dsh: `DSH_PERMISSION_MODE=read-only`/`workspace-write`/`danger-full-access` (codex vocabulary); readonly and write fail closed over ACP, yolo allows escalation.
