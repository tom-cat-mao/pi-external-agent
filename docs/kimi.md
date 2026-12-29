# kimi

Contract for `kimi` ACP from MoonshotAI/kimi-code source at `@moonshot-ai/kimi-code@2.11.1` (`bb7aaadbc5bc666ec0753274acc8097ed8203462`, `packages/acp-server/src/` and `agent-core-v2` permission/plan sources).

## Session and tiers

A dispatch boots `kimi acp` with `KIMI_CODE_NO_AUTO_UPDATE=1`. Setting `effort` removes `KIMI_MODEL_THINKING_EFFORT` from child env. ACP sessions are interactive, so permission asks reach `session/request_permission`.

Configure phase between `session/new` and first `session/prompt`: `session/set_mode`, then `session/set_config_option` `configId:"model"` if `model` set, then `configId:"thinking"` if `effort` set; rejection fails start before any prompt. Sessions may boot in configured/managed mode (`default_permission_mode`, `default_plan_mode`); `plan`→`plan` conflict (`data.details` `Already in plan mode`) is tolerated only when naming requested `plan`. One-shot `-p` pins no tier and refuses effort; production never selects it.

| Requested | `modeId` | Toggle | Bound by |
|---|---|---|---|
| `readonly` | `plan` | plan on, `manual` | Plan guard vetoes Write/Edit (plan file excepted), `TaskStop`, `CronCreate`/`CronDelete` before asks; driver rejects `session/request_permission` |
| `write` | `auto` | plan off, `auto` | `auto-mode-approve` approves calls and skips user `ask` rules; AskUserQuestion denied by policy; `deny` rules bind; managed `ask` prompts allowed by driver |
| `yolo` | `yolo` | plan off, `yolo` | Dangerous Bash, sensitive files, `.git` paths and `ask` rules ask and driver approves once; AskUserQuestion answered with first option |

In `plan`, authorization hooks run before policy chain: plan guard and ExitPlanMode review beat allow rules. `bash-read-only` and `DEFAULT_APPROVE_TOOLS` (`Agent`/`AgentSwarm` included) run unasked; non-read-only Bash, sensitive/git paths and `ask` rules ask (`reject` option offered). Driver `reject` picks optionId `reject`, then `reject_once`/`reject_always` or `reject*` kind excluding optionId `reject_and_exit_plan`, else `cancelled`. Driver `allow` prefers kind `allow_once`, then optionId `allow`, then other `allow*` kinds (including `allow_always`).

## Steering (`_session/steering`)

Advertised in **top-level** `_meta:{steering:{supported:true}}` at `initialize` (outside `agentCapabilities`). Driver calls `_session/steering` with `{sessionId,prompt:[{type:"text",text}]}`.

- Not advertised: `driver.steerUnavailableReason` set; hub, relay and direct `driver.steer` refuse without RPC; follow-up works.
- `{outcome:injected}`: returns `accepted:true` without touching `activePromptId`, `active` or settle.
- `{outcome:promptRequired,reason:noRunningTurn}`: turn ended before admission; returns `accepted:false` naming ended active turn so hub suggests `external_agent_follow_up`.

Original `session/prompt` stays open across initial and steered continuation turns, resolving once with one combined answer. Concurrent `session/prompt` is never used for steering (`-32600` `another turn is already in progress`). `session/cancel` cancels active and steered turns.

## Model, effort, notices, usage, errors, auth

- Model option `id:"model"` `value` is raw model alias sent verbatim; `name` is display label. Unknown ids reject `-32602`. `modelSeen` maps `currentValue` to option `name` fallback value.
- Thinking option `id:"thinking"` offers `options[].value` `["off",...supportEfforts]` or `["off","on"]` (`off` omitted when `alwaysThinking`; option omitted when `thinkingSupported` false). Effort sent verbatim only if advertised, else fails start. Responses return `{configOptions}`.
- `clientCapabilities.session.notices={}` (`sessionNotices`) routes retry/auto-review notices to `sessionUpdate:"notice"`; driver emits `warning` events instead of polluting `messageBuffer`. Partial buffers flush before failed prompt settles `failed`.
- Prompt `stopReason` is only `end_turn`, `cancelled` or `refusal`, mapped to `done`/`cancelled`/`failed`. Non-auth failure rejects `-32603` with engine message; post-cancel failure maps to `cancelled`.
- `usage_update {used,size}` arrives after outer settle: context tokens/window only, never meter.

## Auth hint

Logged-out `session/new` and auth failures reject `-32000` (`authRequired`) with message `Authentication required` (or with `: <detail>`). `kimiLoginHint` matches login/sign-in/logged-out/auth/credential/API-key text and appends `kimi login` guidance.

## Live verification

Live ACP turns on `kimi` 2.11.1 verified: readonly direct-write file guard holds (`done`, no file), `model` display label and context usage report (`contextWindow` and `contextTokens` populated), `_session/steering` returns `injected` and guidance is applied mid-turn, `effort:"low"` applies, and unadvertised `off` fails before prompt naming advertised levels.

## Known limitations

- **Delegated subagent writes under readonly**: `Agent`/`AgentSwarm` are auto-approved with no ask. Subagents inherit `manual` permission but NOT plan state, and `git-cwd-write-approve` approves workspace Write/Edit without mode check or `session/request_permission` (user `allow` rules also apply). Delegated writes inside a git workspace can run under readonly unseen by driver; subagent Bash asks still reach driver and are rejected. Receipt `sessionPolicy` and matrix state this; readonly is not an OS sandbox.
