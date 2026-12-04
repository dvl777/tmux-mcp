# Changelog

## 0.5.0 (psmux fork)

- feat: `run_command` — marker-wrapped execution (pwsh / cmd / posix / fish), polls until done, returns output + exit code; `status: running` + id on timeout
- feat: `wait_for` — wait for regex, screen idle, or a `run_command` id
- feat: `send_keys` — strings typed with `send-keys -l`, arrays as key names, `wait_pattern` (new output only) / `wait_idle_ms`
- fix: `capture_pane` returns exactly N lines (`-S -N` included the whole screen); modes `last` / `visible` / `all`; header with history_size, cursor, size, command
- fix: re-join soft-wrapped lines (`unwrap`), since psmux ignores `capture-pane -J`
- fix: removed "ask the user" loops from tool descriptions; usage instructions always sent to the client
- feat: `new_session` / `new_window` / `split_pane` return pane targets and wait for the prompt
- feat: `TMUX_MCP_BIN`, auto-fallback to `psmux`, `windowsHide` on all calls
- refactor: split into `tmux.ts`, `shells.ts`, `wait.ts`; tools use `registerTool` with annotations
- test: `npm test` end-to-end smoke test against a real tmux/psmux
- build: optional single-file bundle `npm run bundle` / `bundle:min` → `dist/tmux-mcp.mjs` (esbuild, no node_modules needed)

## 0.3.3

- docs: highlight always-use-tmux agent observability feature in README
- docs: add server.json and mcpName for official MCP registry
- fix: remove self-dependency from package.json
- docs: recommend global install over npx

## 0.3.0

- Added `new_window`, `split_pane`, `kill_session`, `kill_window`, `kill_pane`, `rename_session`, `rename_window`, `get_config` tools
- Added `cwd` and `command` parameters to `new_session`
- Added `TMUX_MCP_ALWAYS_USE` and `TMUX_MCP_DEFAULT_SESSION` env var support
- Added startup tmux availability check — all tools return a readable error if tmux is not installed
- Fixed `new_session` returning wrong session name when other sessions exist (now uses `-P -F`)
- Fixed `new_window` returning wrong window index (now uses `-P -F`)
- Fixed `get_config` being unreachable when tmux is absent (now bypasses `run()`)
- Fixed `list_panes` with session-only target now uses `-s` to list all panes across all windows
- Fixed dead code path in `list_sessions` — empty session list error now handled by `run()` hint
- Added target validation to reject flag-injection attempts (targets starting with `-`)
- Added error hints for `ambiguous`, `not enough space`, `already exists`, `no sessions`
- Added workflow instructions to tool descriptions for interactive AI behavior
- Added security warnings to `capture_pane`, `send_keys`, and `command` param descriptions
- Added `ALWAYS confirm` instruction to all kill tool descriptions

## 0.2.0

- Added `new_window` (with `name`, `cwd`, `command`)
- Added `split_pane` (with `direction`, `cwd`, `command`, `size`)
- Added `kill_session`, `kill_window`, `kill_pane`
- Added `rename_session`, `rename_window`
- Added `cwd` and `command` to `new_session`
- Added `LICENSE` file
- Added `repository`, `author`, `homepage` to `package.json`

## 0.1.0

- Initial release
- Tools: `list_sessions`, `list_windows`, `list_panes`, `capture_pane`, `send_keys`, `new_session`
