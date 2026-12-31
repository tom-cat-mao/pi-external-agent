# pi-external-agent

[English](README.md) | 中文

[pi](https://github.com/earendil-works/pi) 扩展：把编码任务派发给本机安装的其他 agent CLI，任务结束后可在同一会话续问，运行中也可引导（仅部分 agent）。TUI 实时舰队视图：编辑器上方 auto 挂件显示 `dispatched` / `active` / `inactive`（空闲可续问会话）/ `ended` 及各任务简报与模型，另有单行 footer 状态和 `/external_agent_fleet` 交互浮层（方向键选择、`x` 关闭空闲会话、`w` 切换挂件模式、`Esc` 关闭）；模型侧由 `external_agent_status` 返回同样的汇总。

## 安装

```bash
# 预编译锁定版（推荐，pi update 不动 tag）；滚动版 @pi-package 用 pi update --extensions 更新
pi install git:github.com/tom-cat-mao/pi-external-agent@pi-v0.13.0
pi install git:github.com/tom-cat-mao/pi-external-agent@pi-package
# 源码 tag（走源码：pi 加载 TS 源码，非预编译 JS）
pi install git:github.com/tom-cat-mao/pi-external-agent@v0.13.0
```

要求 pi ≥ 0.85，以及按需安装的各 agent CLI（不需要全部装齐）。切换渠道（如从 `@v0.11.0` 或 `@main` 换到 `@pi-v0.13.0`）：先运行 `pi remove <旧来源>`，再 `pi install <新来源>`，并用 `pi list` 核对。Qoder 需要 `qodercli` 在 `PATH` 上并已登录；steer 还要求 CLI 声明的稳定版本 ≥ 1.2.6（见 [docs/qoder.md](docs/qoder.md)）。dsh 直接使用你自己的 dsh 环境（`~/.dsh`）；每次派发通过一份作用域内的 permission overlay 锁定档位，readonly/write 在无法证明权限边界时会拒绝启动。Models 页里的 provider 配置不适用于这些运行；web profile 里装的插件需用 `dsh plugin --profile acp add <pkg>` 才能进入扩展所用的 profile。旧布局遗留的 `~/.dsh-external-agent` 目录无人引用，可安全删除。

发布：推送 `vX.Y.Z` tag 会发布预编译 `pi-package` 分支、`pi-vX.Y.Z` 安装 tag 与 GitHub Release，详见 [docs/release.md](docs/release.md)。

## 工具

| 工具 | 作用 |
|---|---|
| `external_agent_start` | 后台派发任务，立即返回 taskId |
| `external_agent_status` | 查看进度与事件、按 offset 分页召回长答案，或省略 taskId 查看舰队汇总 |
| `external_agent_wait` | 在轮内阻塞等待任务完成 |
| `external_agent_compare` | 一次阻塞调用把同一任务发给多个 agent，并排收集答案 |
| `external_agent_stop` | 终止任务（协议取消，再 SIGTERM/SIGKILL） |
| `external_agent_steer` | 向运行中的任务注入引导（下一个 step 边界生效） |
| `external_agent_follow_up` | 任务结束后在同一会话续问，保留完整上下文 |

## 多 agent 对比

`external_agent_compare` 一次调用把同一个任务交给多个 agent，并排返回答案；它从不对比、打分或排序——agent 之间的分歧正是这个工具要暴露的信号。每个 spec 走与 `external_agent_start` 相同的派发路径和校验（被拒绝的 spec 带着原因记入回执，其余照常运行），超时回执返回已结束的部分以及仍在运行的 taskId。

| 参数 | 说明 |
|---|---|
| `task` | 发给每个 agent 的指令（必填；与 `external_agent_start` 一样需自包含） |
| `agents` | 2–8 个 spec：`{ agent, task?, cwd?, mode?, model?, effort? }`；spec 的 `task` 可覆盖共用任务。`mode` 默认取该 agent 自身默认值，`cwd` 默认会话目录 |
| `timeout` | 整批的等待秒数（可选；默认 600，上限 3600） |

## 可选能力（opt-in）

默认全部关闭，传参即生效——`template`（输出契约）、`verify`（settle 后跑验收命令）、`isolate`（新建 git worktree）、`board`（JSONL 证据行，仅 compare）、`fromTaskId`（把已结束答案注入另一会话，仅 follow_up）、`offset`（分页召回归档答案，仅 status）、`noExtensions:false`（子 pi 配置内扩展）/ `extensions`（`--no-extensions` 下显式 `-e` 子集，仅 pi write/yolo；[pi-extensions.md](docs/pi-extensions.md)）、`/external_agent_stats`（CLI 自报用量计数）。长答案在 settle 时归档，内联只留句柄 + 摘要（或首尾摘录）。详见 [docs/capabilities.md](docs/capabilities.md)。

## Agent

| Agent | 厂商 | 默认模式 | steer / follow-up |
|---|---|---|---|
| `codex` | OpenAI | yolo | ✅ `app-server` |
| `pi` | pi 子进程 | yolo | ✅ `--mode rpc` |
| `codebuddy` | 腾讯 | yolo | ✅ ACP `session/steer` 插话 |
| `qoder` | 阿里 | yolo | follow-up ✅；steer ✅，需 CLI 声明的版本满足 1.2.6 基线 |
| `kimi` | Moonshot | yolo（ACP 会话内三档为 readonly–yolo；print 仅 yolo；readonly 不约束委派子代理写入） | follow-up ✅；steer 在 `_meta.steering.supported` 时 ✅ |
| `claude` | Anthropic | yolo（readonly–yolo 三档；effort low–max，无 off） | ✅ stream-json |
| `dsh` | DeepSeek harness | yolo（readonly–yolo 三档；dsh 自带沙箱强制执行该档位） | follow-up ✅；steer ❌（同一 session 仅一个 in-flight prompt） |

## 文档

- [AGENTS.md](AGENTS.md) — 目录结构、命令、不变式、文档规则 · [docs/architecture.md](docs/architecture.md) — 派发流程、回执、传输层 · [docs/adapters.md](docs/adapters.md) — 各 CLI 能力矩阵 · [docs/capabilities.md](docs/capabilities.md) — 归档、验收、模板、relay、隔离、证据板、计量 · [docs/prompt-surface.md](docs/prompt-surface.md) — 三层工具文本与激活 · [docs/qoder.md](docs/qoder.md) — Qoder stream-json 契约 · [docs/dsh.md](docs/dsh.md) — dsh 共享 home、permission overlay 与 ACP model/effort · [docs/kimi.md](docs/kimi.md) — kimi 的 ACP 会话、档位与 effort · [docs/fleet.md](docs/fleet.md) — 舰队观测、模型与上下文来源 · [docs/release.md](docs/release.md) — 预编译安装渠道与发版 · [.agents/notes/](.agents/notes/) — 决策记录

## 社区

[LINUX DO](https://linux.do/)

## 许可证

MIT
