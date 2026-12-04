/**
 * Shell-specific wrappers that bracket a command with start/end markers so the
 * server can find exactly its output and exit code on screen.
 *
 * Every marker is assembled at run time ('__MCP_'+'END_…' in pwsh, printf '%s'
 * in POSIX shells, a caret escape in cmd), so the echoed command line itself
 * never matches the marker pattern. Only the output the shell prints does.
 */

export type ShellKind = "pwsh" | "cmd" | "posix" | "fish";

export const SHELL_KINDS = ["pwsh", "cmd", "posix", "fish"] as const;

const DETECT: Record<string, ShellKind> = {
  pwsh: "pwsh",
  powershell: "pwsh",
  cmd: "cmd",
  bash: "posix",
  sh: "posix",
  zsh: "posix",
  dash: "posix",
  ksh: "posix",
  ash: "posix",
  busybox: "posix",
  wsl: "posix",
  fish: "fish",
};

/** Map pane_current_command (e.g. 'pwsh', 'PWSH.EXE', '-bash') to a shell kind. */
export function detectShell(currentCommand: string): ShellKind | null {
  const name = currentCommand
    .trim()
    .replace(/^-/, "") // login shells: '-bash'
    .replace(/^.*[\\/]/, "")
    .replace(/\.exe$/i, "")
    .toLowerCase();
  return DETECT[name] ?? null;
}

/** Wrap `command` so it prints BEG/END markers; the END marker carries the exit code. */
export function wrapCommand(kind: ShellKind, id: string, command: string): string {
  switch (kind) {
    case "pwsh": {
      // Dot-sourcing a scriptblock keeps variables/cd in the session, and a
      // syntax error in the command becomes a catchable error instead of
      // preventing the whole line (and the END marker) from running.
      // PowerShell treats ‘ ’ ‚ ‛ as single quotes too, so double them as well.
      const q = command.replace(/['‘’‚‛]/g, "$&$&");
      return (
        `'__MCP_'+'BEG_${id}'; $global:LASTEXITCODE=0; $__mcpE=$Error[0]; $__mcpOk=$false; ` +
        `try { . ([scriptblock]::Create('${q}')); $__mcpOk=$? } ` +
        `finally { '__MCP_'+'END_${id}_'+$(if ($LASTEXITCODE) {$LASTEXITCODE} ` +
        `elseif ($__mcpOk -and -not ($Error.Count -and -not [object]::ReferenceEquals($Error[0], $__mcpE))) {0} else {1}) }`
      );
    }
    case "cmd":
      // %^errorlevel% survives the first parse literally; `call` expands it
      // after the command has run. ^_ makes the echoed line differ from output.
      return `echo __MCP^_BEG_${id} & ${command} & call echo __MCP^_END_${id}_%^errorlevel%`;
    case "posix": {
      const q = command.replace(/'/g, `'\\''`);
      return `printf '__MCP_%s_${id}\\n' BEG; eval '${q}'; printf '__MCP_%s_${id}_%s\\n' END "$?"`;
    }
    case "fish": {
      const q = command.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
      return `printf '__MCP_%s_${id}\\n' BEG; eval '${q}'; printf '__MCP_%s_${id}_%s\\n' END $status`;
    }
  }
}

export interface CommandScan {
  /** not_started: no marker on screen yet; running: BEG seen; done: END seen. */
  state: "not_started" | "running" | "done";
  exitCode: number | null;
  output: string[];
  /** BEG marker scrolled out of history; output start is missing. */
  startLost: boolean;
}

/** Find a command's output between its markers in captured lines. */
export function scanCommand(lines: string[], id: string): CommandScan {
  const beg = `__MCP_BEG_${id}`;
  const endRe = new RegExp(`^__MCP_END_${id}_(-?\\d+)$`);
  let begIdx = -1;
  let endIdx = -1;
  let exitCode: number | null = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i].trim();
    if (endIdx < 0) {
      const m = endRe.exec(l);
      if (m) {
        endIdx = i;
        exitCode = Number(m[1]);
        continue;
      }
    }
    if (l === beg) {
      begIdx = i;
      break;
    }
  }
  if (endIdx >= 0) {
    return {
      state: "done",
      exitCode,
      output: lines.slice(begIdx + 1, endIdx),
      startLost: begIdx < 0,
    };
  }
  if (begIdx >= 0) {
    return { state: "running", exitCode: null, output: lines.slice(begIdx + 1), startLost: false };
  }
  return { state: "not_started", exitCode: null, output: [], startLost: false };
}
