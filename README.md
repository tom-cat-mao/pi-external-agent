# pi-external-agent

English | [中文](README.zh-CN.md)

A [pi](https://github.com/earendil-works/pi) extension that lets pi dispatch coding tasks to other agent CLIs installed on the same machine, then continue the same session or steer it while it runs. TUI fleet view: auto widget above the editor (`dispatched` / `active` / `inactive` idle reusable sessions / `ended` with per-task brief and model), compact footer line, and `/external_agent_fleet` overlay (arrow keys select, `x` closes an idle session, `w` cycles widget mode, `Esc` closes); `external_agent_status` gives the model the same summary.

## Install

```bash
# Pinned prebuilt (pi update leaves tags alone); rolling @pi-package updates via pi update --extensions
pi install git:github.com/tom-cat-mao/pi-external-agent@pi-v0.13.0
pi install git:github.com/tom-cat-mao/pi-external-agent@pi-package
# Source tag (loads TS source via pi's loader, not prebuilt JS)
pi install git:github.com/tom-cat-mao/pi-external-agent@v0.13.0
```

Requires pi ≥ 0.85 and whichever agent CLIs you want to drive (they don't all need to be installed). Switching channels (e.g. from `@v0.11.0` or `@main` to `@pi-v0.13.0`): run `pi remove <old-source>` first, then `pi install <new-source>`, and check `pi list`. Qoder needs `qodercli` on `PATH`, signed in; steering additionally needs an announced stable qodercli ≥ 1.2.6 — see [docs/qoder.md](docs/qoder.md). dsh uses your dsh setup (`~/.dsh`); a scoped permission overlay pins each dispatch's tier, and readonly/write refuse to start when the composition cannot prove it. Models-page provider profiles don't apply to these runs, a plugin added in the web profile needs `dsh plugin --profile acp add <pkg>` to reach them, and the unused `~/.dsh-external-agent` directory is safe to delete.

Releases push a `vX.Y.Z` tag to publish the prebuilt `pi-package` branch, `pi-vX.Y.Z` install tag and GitHub Release — details in [docs/release.md](docs/release.md).

## Tools

| Tool | Purpose |
|---|---|
| `external_agent_start` | Dispatch a task in the background, returns a taskId immediately |
| `external_agent_status` | Inspect progress/events, recall paged answers via offset, or fleet summary without taskId |
| `external_agent_wait` | Block in-turn until tasks settle, when the result is needed now |
| `external_agent_compare` | Send one task to several agents in one blocking call, collect the answers side by side |
| `external_agent_stop` | Cancel a task (protocol cancel, then SIGTERM/SIGKILL) |
| `external_agent_steer` | Inject guidance into a running task at its next step boundary |
| `external_agent_follow_up` | Continue a settled task in the same session, with full context |

## Comparing agents

`external_agent_compare` hands the same task to several agents in one call and returns their answers side by side, without diffing, scoring or ranking them — disagreement is the signal the tool exists to surface. Each spec runs through the same dispatch path and validation as `external_agent_start` (a refused spec is recorded in the receipt while the rest still run), and on timeout the receipt returns what settled plus the taskIds still running.

| Parameter | Meaning |
|---|---|
| `task` | The instruction sent to every agent (required; self-contained, like `external_agent_start`) |
| `agents` | 2–8 specs of `{ agent, task?, cwd?, mode?, model?, effort? }`; a spec's `task` overrides the shared one. `mode` defaults to that agent's own default, `cwd` to the session directory |
| `timeout` | Seconds to wait for the whole batch (optional; default 600, max 3600) |

## Capabilities (opt-in)

All off by default; enable per call — `template` (output contract), `verify` (acceptance command after settle), `isolate` (fresh git worktree), `board` (JSONL evidence rows, compare only), `fromTaskId` (relay a settled answer into another session, follow_up only), `offset` (paged answer recall, status only), `noExtensions:false` (child's configured pi extensions) / `extensions` (explicit `-e` subset under `--no-extensions`, pi write/yolo only; [pi-extensions.md](docs/pi-extensions.md)), `/external_agent_stats` (CLI-reported usage counters). Long answers are archived at settle and shown as a handle + summary instead of replaying. Details: [docs/capabilities.md](docs/capabilities.md).

## Agents

| Agent | Vendor | Default mode | Steer / follow-up |
|---|---|---|---|
| `codex` | OpenAI | yolo | ✅ via `app-server` |
| `pi` | pi itself (child process) | yolo | ✅ via `--mode rpc` |
| `codebuddy` | Tencent | yolo | ✅ ACP `session/steer` (step boundary) |
| `qoder` | Alibaba | yolo | follow-up ✅; steer ✅ when the announced CLI meets the 1.2.6 baseline |
| `kimi` | Moonshot | yolo (readonly–yolo over its ACP session; the print spelling is yolo-only; readonly does not confine delegated subagent writes) | follow-up ✅; steer ✅ when `_meta.steering.supported` |
| `claude` | Anthropic | yolo (readonly–yolo; effort low–max, no off) | ✅ via stream-json |
| `dsh` | DeepSeek harness | yolo (readonly–yolo; dsh's own sandbox enforces the tier) | follow-up ✅; steer ❌ (one prompt in flight) |

## Documentation

- [AGENTS.md](AGENTS.md) — repository layout, commands, invariants, documentation rules · [docs/architecture.md](docs/architecture.md) — dispatch flow, receipts, transports · [docs/adapters.md](docs/adapters.md) — per-CLI capability matrix · [docs/capabilities.md](docs/capabilities.md) — archive, verify, templates, relay, isolate, board, meter · [docs/prompt-surface.md](docs/prompt-surface.md) — tool-text layers and activation · [docs/qoder.md](docs/qoder.md) — Qoder stream-json contract · [docs/dsh.md](docs/dsh.md) — dsh shared home, permission overlay, ACP model/effort · [docs/kimi.md](docs/kimi.md) — kimi's ACP session, tiers, effort · [docs/fleet.md](docs/fleet.md) — fleet observability, model/context provenance · [docs/release.md](docs/release.md) — prebuilt channels and releases · [.agents/notes/](.agents/notes/) — decision records

## Community

[LINUX DO](https://linux.do/)

## License

MIT
