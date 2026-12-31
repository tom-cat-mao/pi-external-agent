# Pi extension loading

`extensions` and `noExtensions` apply only to `agent: "pi"`, on `external_agent_start` and per slot in `external_agent_compare`. Non-pi agents refuse non-empty `extensions` or non-array values and any `noExtensions` value; `extensions: []` is a no-op everywhere.

## Flag mapping

- Default (`noExtensions` omitted/`true`, `extensions` omitted/`[]`): `--no-extensions`, no `-e`.
- `noExtensions: false`: omits `--no-extensions`; pi loads discovered, configured/package and built-in extensions, plus any `extensions` `-e` entries.
- Default `noExtensions` with non-empty `extensions`: `--no-extensions` plus `-e <entry>` pairs. This is documented pi behavior (`pi --help`: "explicit -e paths still work"), not a hub override: `--no-extensions` disables discovery, configured and built-in extensions only; explicit `-e` still loads. Pi deduplicates merged paths by canonical path, so overlap never double-loads.

Use `noExtensions: false` for normal extensions (web search); use `--no-extensions` with `extensions` for an isolated subset without configured packages like `pi-external-agent`.

Entries are trimmed and exact-deduplicated in order; blanks and NUL/CR/LF are rejected. Empty result (`[]`) means omitted.

## Paths and sources

Pi resolves `-e` against child process cwd (the `isolate` worktree path when isolated, otherwise task `cwd`):

- `builtin:<name>` selects a built-in extension (`builtin:mcp`, `builtin:codemode`, `builtin:tool-search`, `builtin:llama.cpp` in pi 1.12). No hub allowlist; pi validates names.
- `npm:`, `git:`, `github:`, `http:`, `https:`, `ssh:` sources use pi's package manager and skip disk checks (emit a warning event; may fetch at startup). Bare `git@host:...` lacks those prefixes and is treated as local — use `git:` or `https:` for git URLs.
- Other strings are local paths (matching pi's `isLocalPath`, including `file://` URLs). `~`/`~/` expand to home; relative paths resolve against child cwd, and the hub checks file/directory existence before spawning. With `isolate`, checking runs before creation against source repo root `worktree.base` (`sourceBaseCwd`) while pi later resolves against `worktree.path`. Untracked subdirectory files are absent from worktrees — prefer tracked or absolute paths.

## Permission tiers and recursion

`readonly` refuses `noExtensions: false` and non-empty `extensions` (`noExtensions: true` and `[]` are no-ops). `--tools read,grep,find,ls` filters non-allowlisted names from pi's registry, but extension JS runs unsandboxed at load and in hooks, and an extension `read` replaces built-in `read`. Pi flags duplicate tools/flags only between extensions, not built-ins, so `read` shadowing loads cleanly. `--tools` `+name` modifiers drop the allowlist and are unused.

`write` and `yolo` both give pi `read`, `bash`, `edit`, `write` without an OS sandbox; non-mutation instructions are requests, not enforcement. For harness-enforced read-only web research use `qoder` `readonly`, which pins `--permission-mode dont_ask --tools Read,Grep,Glob,WebSearch,WebFetch --disallowed-tools mcp__*,Agent --strict-mcp-config` with empty MCP config and disabled hooks.

`noExtensions: false` also loads configured `pi-external-agent` when installed via `packages`, giving the child `external_agent_*` tools on a fresh registry outside parent cwd conflict checks. Tell such children not to delegate, or use isolated `-e` entries.

## What `--no-extensions` leaves on

`--no-extensions` scopes only extensions. Skills, prompt templates, themes, `AGENTS.md` and global `APPEND_SYSTEM.md` still load, so child prompts can mention disabled tools.

## Failures, warnings and UI limits

- **Startup:** `get_state` probes 5s best-effort; `prompt` queues on stdin until pi's RPC reader attaches and times out at 120s with extensions opted in, else 20s. Pi exits 1 on bad `-e`/`builtin:` sources, load throws, or cross-extension conflicts. Exits use `spawnError` then `piStderrErrorLine(stderr)` (skips `Warning`/`Hint`); prompt errors prefer `res.error`. The registry copies `driver.argv` and non-empty `driver.stderr` (≤8,000 chars) right after `start()` is called, on its settle, and on `onExit`. `onExit` sets non-empty `spawnError` on `running` tasks; later rejections never overwrite settled tasks.
- **Runtime extension errors:** `extension_error` frames become `warning` events, never `error` events, so pi-recovered hook errors do not fail a turn. Warnings appear in task events and settle pushes.
- **Dialog UI:** once RPC reads stdin, `select`/`confirm`/`input`/`editor` requests get `{ type: "extension_ui_response", id, cancelled: true }`; non-dialog methods (`notify`, `setStatus`, `setWidget`) are ignored. Pi attaches stdin only after `session_start` handlers finish ([earendil-works/pi#12147](https://github.com/earendil-works/pi/issues/12147)), so a dialog awaited inside `session_start` never receives cancellation and can hang or exit startup.
