# Changelog

## 0.7.0

- **breaking:** with `TMUX_MCP_ALWAYS_USE`, each server process (agent) owns its own session `<prefix>-<project dir>-<pid>`, so parallel agents no longer share a pane. `TMUX_MCP_DEFAULT_SESSION` is now the name prefix (default `agent`), not the name of a shared session. Ported from upstream 0.5.0, with these differences:
  - the session is created by the first tool call, not at server start: no empty sessions from agents that never use tmux, no startup delay
  - its shell is prepared like in `new_session` (waits for the prompt, defines the pwsh helper, so Ctrl+C works)
  - a leftover session with the same name (reused pid) is not adopted; the new one gets a random suffix
- `get_config`: `defaultSession` is the agent's session; `sessionError` is present if it could not be created

## 0.6.5

- fix: per-pane state (busy command, helper defined, learned prompts) was keyed by `pane_id`, which psmux numbers per session, so the first pane of every session (`%1`) shared it: a command in `1:0.0` made `0:0.0` "busy", and `__mcp` defined in one counted for the other. Keyed by `session_id` + `pane_id` now
- fix: behind ssh (foreground `ssh`, `shell` given explicitly) a line the shell rejected was never noticed: the check required a shell in front, so the command hung as `not_started` until the timeout and the pane stayed busy. Now a quiet screen with a shell prompt on the last line counts, and the retry / `failed_to_start` logic works there too
- fix: `__mcp: command not found` (also dash / zsh / pwsh wording, any language) after our line: the helper is defined again and the command retyped right away, without needing a recognised prompt; a second miss is `failed_to_start` with a hint about `shell=`. Covers a new shell behind ssh (`su -`, `bash`) that tmux cannot see
- fix: `send_keys` into a pane whose foreground is not a shell (ssh) forgets the helper there, since the input may have started or left a shell; the next `run_command` defines it again
- fix: a pending command whose echo is gone (`clear`; psmux wipes the scrollback too) no longer keeps the pane busy once the shell is at a prompt
- fix: output without a final newline (`printf hi`, `echo -n`) glued the END marker to it (`hi__MCP_END_…`), so the command was reported `running` forever. The marker is found at the end of a line now, and the text before it is the last output line
- docs: `wait_pattern` / `pattern` are matched against each line separately, without `\n`

## 0.6.4

- docs: the `force` description, and the refusal message that suggests `force`, warn that a program which really is waiting receives the command line as its answer (risky with y/n or delete questions)
- fix: the "cleared half-typed input" note is reported once; `wait_for` on the same command no longer repeats it
- docs: Git Bash under ConPTY may not abort a loop or `a; b` on Ctrl+C (only the program in front stops); the smoke test interrupts a single `sleep` instead of a loop, which was flaky for that reason

## 0.6.3

- fix: `run_command` typed into a program waiting for input (e.g. `Read-Host` started via `send_keys`): the program got the command line as its answer, the command never ran, and the pane stayed `not_started`. Now:
  - before typing: if the cursor line looks like a question (`Question:`, `Password:`, `[y/N]`) rather than a shell prompt, the call is refused; `force: true` overrides. Shell prompts are recognised by default shapes and by prompts learned per pane from commands that ran
  - after typing: a line that was echoed and followed by more output without a start marker counts as consumed. It is retyped once if the pane is back at a shell prompt (the result notes if a program received it); otherwise the result is `failed_to_start` with the screen tail, and the pane is released
  - the busy check releases a pane whose pending command was consumed this way
- fix: after a retry, the verdict waits for the new echo; before, a retry in a fresh nested pwsh (still compiling the helper) could be misreported as `failed_to_start`
- fix: a helper definition that landed in pwsh's continuation prompt (`>>`) in a freshly created pane is reverted and redefined later

## 0.6.2

- fix: half-typed input left in the prompt (e.g. `send_keys` with `enter: false`) was glued in front of the command, the line failed to parse, and the pane stayed `not_started` and busy for good, even after Ctrl+C. Now:
  - the input line is cleared before typing (`Escape` in pwsh/cmd, `C-e C-u` in POSIX shells/fish), and the result reports what was cleared
  - the prompt is taken from the echo of our own command line, not from a screen snapshot that could include leftover input
  - a line the shell rejects is retyped once (nothing ran, so it is safe), then reported as `failed_to_start` with the screen tail, and the pane is released
  - Ctrl+C via `send_keys` cancels a pending (not yet started) `run_command`: status `cancelled`, pane released
- docs: `history_size` and `cursor` in the `capture_pane` header explained

## 0.6.1

- fix: `send_keys` rejects `keys` entries that are not tmux key names (tmux typed them as text without Enter, so a prompt waited silently, e.g. an agent with the pre-0.6 schema passing an answer in `keys`). The error points to `text`
- feat: the `send_keys` result states what was sent: `text "…" + keys [...] + Enter / no Enter`
- docs: `keys` and `enter` defaults spelled out in the tool schema

## 0.6.0

- fix: Ctrl+C under psmux. Panes start in a new process group with Ctrl+C disabled, so nothing could interrupt a command. The pwsh helper re-enables it (`SetConsoleCtrlHandler(NULL, FALSE)`), new pwsh panes get the helper at creation, and `C-c` is sent as a raw `0x03`
- fix: an interrupted pwsh command no longer hangs as `running`. The END marker goes straight to the console with an `_i` flag → `status: interrupted`. Other shells: prompt back without a marker → `interrupted`
- fix: `run_command` refuses a pane busy with an unfinished command (`pane busy with <id>`); `queue: true` to type it anyway
- feat: short command lines. A `__mcp` helper is defined once per pwsh / POSIX shell, and each command is then `. __mcp <id> '<cmd>'`. Trivial commands take ~0.2 s instead of 0.7–2.8 s
- feat: the helper is defined again automatically when the shell lost it (restart, nested shell)
- breaking: `send_keys` uses `text` (typed literally) and `keys` (key names) instead of a string/array `keys` plus `literal`; default `capture_lines` is 30
- feat: `waited_ms` (this call) and `total_ms` (since the command started) replace `elapsed_ms`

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
