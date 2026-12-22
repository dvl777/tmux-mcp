# tmux-mcp (psmux fork)

<p align="center">
  <img src="assets/logo.png" alt="tmux-mcp logo" width="320" />
</p>

MCP server that lets AI agents work in tmux panes: browse sessions, read output, **run commands and get their real output and exit code**, and drive interactive programs.

Fork of [fr1sk/tmux-mcp](https://github.com/fr1sk/tmux-mcp), tuned for **psmux** (tmux for Windows) on Windows (pwsh / cmd / Git Bash / WSL) and still working with regular tmux on Linux/macOS.

## What changed vs upstream

| Problem in upstream | Fix |
|---|---|
| `capture_pane lines=10` returned 56 lines: `-S -N` means N history lines **plus** the whole screen | Captures everything and slices exactly N lines in JS. Modes `last` / `visible` / `all`, header with `history_size`, cursor, size, foreground command |
| `send_keys` slept a fixed `wait_ms` (max 10 s), returned half-finished output, no exit code | New **`run_command`**: start/end markers, polls every 250 ms until the end marker, returns only the command's output + exit code; on timeout returns `status: running` + id |
| `tmux wait-for` is a no-op in psmux (returns rc=0 instantly) | Not used anywhere. All waiting is screen polling |
| Text sent without `-l`: typing `Enter` or `Up` pressed the key | Separate parameters: `text` is typed with `send-keys -l`, `keys` is an array of key names |
| Ctrl+C via `send-keys` does nothing in a pwsh pane under psmux (see below) | Ctrl+C handling is re-enabled in the shell; `C-c` is sent as a raw `0x03` |
| Long lines arrived split at the pane width (psmux ignores `-J`) | `unwrap` re-joins lines that fill the pane width exactly (default on in `run_command`) |
| Tool descriptions told the agent to ask the user "Refresh / Send / Switch / Done" in a loop and to ask about every session/window/pane | Removed; server instructions tell the agent to choose targets itself |
| — | New **`wait_for`**: regex on screen, screen idle, or completion of a `run_command` id |
| — | `send_keys` can wait for a pattern in *new* output (`wait_pattern`) or for quiet (`wait_idle_ms`) |
| — | `new_session` / `new_window` / `split_pane` return the pane target and wait until the shell prompt is drawn |
| — | `windowsHide` on every tmux call (no console flashes), auto-detects `tmux` or `psmux` binary |

## How `run_command` works

The shell is detected from `pane_current_command`. For pwsh and POSIX shells a helper function `__mcp` is defined once per shell process (one long line, typed the first time). After that every command is a short, readable line:

| Shell | What appears in the pane |
|---|---|
| pwsh / powershell | `. __mcp 3fa91c02 'Get-ChildItem'` |
| bash / zsh / sh / wsl | `__mcp 3fa91c02 'ls -la'` |
| cmd | `echo __MCP^_BEG_id & <cmd> & call echo __MCP^_END_id_%^errorlevel%` (inline, no functions in cmd) |
| fish | inline `printf … ; eval '<cmd>'; printf … $status` |

The helper prints `__MCP_BEG_<id>` before the command and `__MCP_END_<id>_<exit code>` after it. Markers are assembled at run time, so the echoed command line never matches; only the shell's output does. Details:

- **pwsh**: the helper is dot-sourced, so variables and `cd` persist. A syntax error or `throw` still yields an END marker (exit 1). Exit code = `$LASTEXITCODE` of a native program, else 1 if the command raised an error, else 0.
- **Ctrl+C (pwsh)**: the pipeline is stopped and its output dropped, so the helper writes the END marker straight to the console with an `_i` suffix, and the result is `status: interrupted` with the exit code.
- **Ctrl+C (other shells)**: when the shell's prompt comes back without an END marker and the screen is quiet, the result is `status: interrupted` with no exit code.
- **Busy pane**: while an earlier `run_command` in the pane has not finished, a new one is refused with `pane … is busy with command <id>`. `queue: true` types it anyway, and it runs after the first one.
- **Half-typed input**: text left in the input line (for example by `send_keys` with `enter: false`) is cleared before the command is typed. pwsh and cmd get `Escape`, bash, zsh and fish get `C-e C-u`. The result reports what was cleared. A queued command does not clear anything, because the keys would reach the program that is still running.
- **A program waiting for input**: the foreground process can be the shell itself while a script in it waits at `Read-Host`, a `[y/N]` question, etc. If the cursor line looks like such a question (`Question:`, `Password:`, `Continue?`, `[y/N]`) and not like a shell prompt, the call is refused with `pane … is not at a shell prompt`. Shell prompts are recognised by their default shapes (`PS C:\>`, `C:\>`, `$ `, `user@host:~$ `) and by prompts the pane has already shown in front of commands that ran, which covers custom prompts. `force: true` skips the check.
- **Consumed line**: if our line was echoed, more output followed, no start marker appeared and the screen went quiet, then the line was consumed without running. Either the shell rejected it (the helper was lost after a restart, a nested shell does not know it, or the line failed to parse), or a program took it as its answer. The helper never ran, so nothing executed. If the pane is back at a shell prompt, the helper is defined again and the command retyped, once; the result notes it if a program received the line. Otherwise, or if the retry fails too, the result is `failed_to_start` with the screen tail, and the pane is released.
- **Ctrl+C on a pending command**: `send_keys keys=["C-c"]` cancels a `run_command` that has not started yet (queued). The shell discards the type-ahead, the command reports `cancelled`, and the pane is released.
- The pane must be at a shell prompt. If something else is in the foreground (`node`, `ping`, `ssh`, …) the call is refused with a hint. Inside `ssh` to a Linux host pass `shell: "posix"`.
- One line only: join statements with `;` (`&` in cmd).
- Output longer than `max_lines` (default 500) keeps the tail. If the start scrolled out of tmux history (`history-limit`, 2000 by default), the result says so.

### Ctrl+C under psmux

psmux starts a pane's first process (pwsh, cmd) in a new process group, which turns Ctrl+C off for it and for everything it launches. `send-keys C-c`, a raw `0x03` and even `GenerateConsoleCtrlEvent` are then ignored, for native programs and cmdlets alike. Panes whose shell runs under Git Bash (when `SHELL` points to bash) are not affected.

The pwsh helper therefore calls `SetConsoleCtrlHandler(NULL, FALSE)` once, which turns Ctrl+C back on in that pwsh and in everything it starts afterwards. `new_session`, `new_window` and `split_pane` define the helper right away for pwsh panes, so `send_keys keys=["C-c"]` works there before the first `run_command`. In a pwsh pane you created yourself, Ctrl+C starts working after the first `run_command`.

Limitation: in **Git Bash** under ConPTY, Ctrl+C stops the program in front (`sleep`, `ping`), but bash does not always abort the rest of a compound command: a loop or `a; b` may carry on with the next step. The server reports what really happened, `interrupted` or `completed` with the exit code. For something you may need to stop, run a single program rather than a loop.

Limitation: a **cmd.exe** pane started directly by psmux cannot be interrupted. To make it interruptible, run cmd from a pwsh pane (`cmd` typed in pwsh), so it inherits the restored handling.

## Tools

### Reading

**`list_sessions`**, **`list_windows(session)`**, **`list_panes(target)`** — live state. `list_panes` includes a ready-to-use `target` string for each pane.

**`capture_pane`**

| Parameter | Default | Description |
|---|---|---|
| `target` | — | `session:window.pane` |
| `mode` | `last` | `last` = exactly the last `lines` lines of scrollback+screen, `visible` = screen, `all` = whole scrollback |
| `lines` | `150` | for `last` |
| `unwrap` | `false` | re-join soft-wrapped lines |

First line of the result is a header: `[pane w:0.0 | mode=last | returned 10/312 lines | history_size=258 | cursor=35,45 | size=156x46 | command=pwsh]`. `history_size` counts only lines that scrolled off the top into scrollback, not the visible rows, so it stays 0 until the screen has filled once. `cursor` is column,row on the visible screen.

### Running

**`run_command`**

| Parameter | Default | Description |
|---|---|---|
| `target` | — | pane at a shell prompt |
| `command` | — | single command line |
| `timeout_ms` | `30000` | max 600000; `0` = start and return |
| `shell` | `auto` | `pwsh` / `cmd` / `posix` / `fish` |
| `queue` | `false` | type even if an earlier `run_command` in this pane is still running |
| `force` | `false` | type even if the cursor line looks like a program asking for input. If a program really is waiting, it receives the command line as its answer (risky with y/n or delete questions); prefer answering with `send_keys` or cancelling with Ctrl+C |
| `max_lines` | `500` | tail of output to return |
| `unwrap` | `true` | re-join soft-wrapped lines |

Result:

```
status: completed
exit_code: 0
id: 3fa91c02
waited_ms: 190
total_ms: 192
output (3 lines):
...
```

| status | meaning |
|---|---|
| `completed` | finished, `exit_code` is set |
| `interrupted` | stopped by Ctrl+C; `exit_code` is set in pwsh, unknown in other shells |
| `running` | timeout hit and the command continues; call `wait_for` with `command_id` |
| `not_started` | the shell has not picked the command up yet (still queued behind something) |
| `failed_to_start` | the line was consumed without running (rejected by the shell, or taken as input by a program) and could not be retyped; the screen tail is returned instead of output |
| `cancelled` | Ctrl+C was sent before the command started; it was not run |

`waited_ms` counts from the start of this call, `total_ms` from the moment the command was sent.

**`wait_for`** — waits without sending anything. One of:

| Parameter | Description |
|---|---|
| `command_id` | wait for a `run_command` to finish; returns its output + exit code |
| `pattern` | JS regex matched per line (`ignore_case`, `new_only` = only output appearing after the call) |
| `idle_ms` | screen unchanged for that long (can be combined with `pattern`) |

Plus `timeout_ms` (default 30000) and `capture_lines` (screen tail, default 40). Returns `status: matched | idle | timeout`, or the `run_command` statuses for `command_id`. `waited_ms` counts from the start of this call; with `command_id` there is also `total_ms`, counted from the start of the command.

**`send_keys`**: for interactive programs (ssh, REPLs, prompts, TUIs) and Ctrl+C.

| Parameter | Default | Description |
|---|---|---|
| `text` | — | typed literally: `"Enter"` or `"C-c"` here are just characters |
| `keys` | — | tmux key names **only**, pressed after the text: `["C-c"]`, `["Up","Enter"]`, `["Escape"]`, `["C-d"]`, `["y"]` (a single string is one key name). Anything else, such as `"hello"`, is rejected with a hint to use `text`, because tmux would type it without Enter and the program would wait silently |
| `enter` | `true` if only `text`, `false` if `keys` | press Enter at the end |
| `wait_pattern` | — | regex to wait for in output that appears **after** sending (snapshot taken before sending, so no race). Matched against each line separately, without `\n`: use `$` for end of line |
| `wait_idle_ms` | — | wait for the screen to go quiet |
| `wait_ms` | `400` | fixed sleep when neither of the above is given (max 60000) |
| `timeout_ms` | `30000` | bound for the waits |
| `capture_lines` | `30` | screen tail to return |

Example: answering a password prompt, then interrupting:

```
send_keys   {target:"w:0.0", text:"ssh me@host", wait_pattern:"[Pp]assword:"}
send_keys   {target:"w:0.0", text:"<password>", wait_pattern:"\\$ $"}
run_command {target:"w:0.0", command:"uname -a", shell:"posix"}
send_keys   {target:"w:0.0", keys:["C-c"]}
```

### Creating / destroying

| Tool | Notes |
|---|---|
| `new_session(name?, cwd?, command?, wait_ready?)` | returns pane target; `wait_ready` (default on when no `command`) waits for the prompt |
| `new_window(session, name?, cwd?, command?, wait_ready?)` | same |
| `split_pane(target, direction?, cwd?, command?, size?, wait_ready?)` | returns the new pane's target |
| `kill_session` / `kill_window` / `kill_pane` | destructive; the agent confirms unless you asked for it or it created the object itself |
| `rename_session` / `rename_window` | |
| `get_config` | binary, version, routing config |

Note for psmux: a new session runs `$SHELL` if it is set (Git Bash sets it), otherwise pwsh. Pass `command: "pwsh"` (or `cmd.exe`, `bash`) to be explicit.

## Target format

```
work           →  active pane of session "work"
work:0         →  active pane of window 0
work:0.0       →  pane 0 of window 0
work:editor.1  →  pane 1 of window "editor"
```

## Install (Windows, local build)

```powershell
cd D:\OpenServer\domains\tmux-mcp
npm install          # also builds via "prepare"
npm test             # end-to-end smoke test against your psmux
```

### Optional: single-file build

```powershell
npm run bundle       # dist\tmux-mcp.mjs  (~740 KB, readable)
npm run bundle:min   # dist\tmux-mcp.mjs  (~350 KB, minified)
node test/smoke.mjs dist/tmux-mcp.mjs   # test the bundle
```

The bundle includes the MCP SDK and zod. Copy it anywhere and run it with `node tmux-mcp.mjs`, without `node_modules` (Node.js 18+).

### Claude Code

```powershell
claude mcp add tmux -- node D:\OpenServer\domains\tmux-mcp\dist\index.js
```

or in `.mcp.json` / `~/.claude.json`:

```json
{
  "mcpServers": {
    "tmux": {
      "command": "node",
      "args": ["D:\\OpenServer\\domains\\tmux-mcp\\dist\\index.js"]
    }
  }
}
```

### Claude Desktop / Cursor / others

Same `command` + `args` in the client's MCP config.

## Environment variables

| Variable | Default | Description |
|---|---|---|
| `TMUX_MCP_BIN` | `tmux`, then `psmux` | tmux binary name or full path |
| `TMUX_MCP_DEFAULT_SESSION` | `agent` | name prefix of the per-agent session when `TMUX_MCP_ALWAYS_USE` is on (see below) |
| `TMUX_MCP_ALWAYS_USE` | `false` | `"true"` = route all shell commands through `run_command` instead of direct Bash |

### One session per agent

With `TMUX_MCP_ALWAYS_USE=true` every server process, i.e. every agent instance, gets its own session `<prefix>-<project dir>-<pid>` (e.g. `agent-myapp-48213`), started in the directory the host launched the server in. Parallel agents never type into each other's pane. Characters other than ASCII letters, digits, `_` and `-` become `_`.

The session is created by the first tool call that talks to tmux, so an agent that never uses tmux leaves nothing behind. The agent learns the name from the server instructions and `get_config`. Subagents that share one server process also share its session and should open their own window with `new_window`.

Sessions are kept when the agent exits, so you can review them:

```bash
tmux ls                                 # find agent-<project>-<pid>
tmux attach -t agent-myapp-48213
tmux kill-session -t agent-myapp-48213  # when done
```

## Security

This server provides **unrestricted local shell access** through tmux:

- `capture_pane`, `run_command`, `wait_for` return terminal output, which may contain tokens, keys and passwords if they were printed.
- `run_command` / `send_keys` execute arbitrary input in your shell with your permissions.
- The `command` parameter of `new_session` / `new_window` / `split_pane` is passed to tmux unvalidated.

Only use it in trusted local environments.

## Requirements

- Node.js 18+
- tmux or psmux on `PATH` (or `TMUX_MCP_BIN`)
