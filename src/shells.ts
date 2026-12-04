/**
 * Shell-specific wrappers that bracket a command with start/end markers so the
 * server can find exactly its output and exit code on screen.
 *
 * pwsh and POSIX shells get a helper function `__mcp`, defined once per shell
 * process; each command is then sent as a short readable call:
 *   pwsh:  . __mcp 1a2b3c4d 'Get-ChildItem'
 *   bash:  __mcp 1a2b3c4d 'ls -la'
 * cmd and fish have no suitable functions, so the wrapper is sent inline.
 *
 * Markers are assembled at run time ('__MCP_'+'BEG_…', printf '%s', a caret
 * escape in cmd), so an echoed command line never matches the marker pattern.
 * Only the output the shell prints does.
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

/**
 * pwsh helper. Dot-sourced (`. __mcp …`) so the command runs in the caller's
 * scope: variables and cd persist. All locals are $__mcp-prefixed because
 * dot-sourcing puts them in the user's scope too.
 *
 * Exit code: $LASTEXITCODE of a native program, else 1 if the command raised
 * an error (new entry in $Error, or a terminating error caught here, which
 * also covers a syntax error in the command), else 0.
 *
 * The END marker normally goes down the pipeline, so it stays behind
 * implicitly formatted tables (which pwsh holds back for up to ~300 ms). On
 * Ctrl+C the pipeline is stopped and its output dropped, so the finally block
 * writes the marker straight to the console, with an `_i` (interrupted) suffix.
 */
const PWSH_DEF =
  // psmux starts a pane's first process in a new process group, which
  // disables Ctrl+C for it and everything it launches: no 0x03, C-c key or
  // console control event interrupts anything. Re-enable it once per shell.
  "if(-not('__Mcp.K' -as [type])){Add-Type -Namespace __Mcp -Name K -MemberDefinition " +
  "'[DllImport(\"kernel32.dll\")] public static extern bool SetConsoleCtrlHandler(System.IntPtr h, bool add);'};" +
  "[void][__Mcp.K]::SetConsoleCtrlHandler([IntPtr]::Zero,$false);" +
  "function global:__mcp([string]$__mcpId,[string]$__mcpCmd){'__MCP_'+'BEG_'+$__mcpId;" +
  "$global:LASTEXITCODE=0;$__mcpE=$Error[0];$__mcpOk=$false;$__mcpD=0;" +
  "try{. ([scriptblock]::Create($__mcpCmd));$__mcpOk=$?;$__mcpD=1}catch{$__mcpD=2;$_}" +
  "finally{$__mcpX=if($LASTEXITCODE){$LASTEXITCODE}" +
  "elseif($__mcpOk -and -not($Error.Count -and -not [object]::ReferenceEquals($Error[0],$__mcpE))){0}else{1};" +
  "if($__mcpD){'__MCP_END_'+$__mcpId+'_'+$__mcpX}" +
  "else{[Console]::Out.WriteLine('__MCP_END_'+$__mcpId+'_'+$__mcpX+'_i')}}}";

/**
 * POSIX helper (bash, zsh, sh/dash, ash). A function runs in the current
 * shell, so cd and variables persist. No INT trap: under ConPTY (Git Bash)
 * traps fire unreliably and can be left behind; an interrupted command is
 * detected by the prompt coming back without an END marker instead.
 */
const POSIX_DEF =
  `__mcp() { printf '__MCP_%s_%s\\n' BEG "$1"; eval "$2"; __mcp_rc=$?; ` +
  `printf '__MCP_%s_%s_%s\\n' END "$1" "$__mcp_rc"; return $__mcp_rc; }`;

/** One-time helper definition for this shell kind, or null if commands are sent inline. */
export function helperDefinition(kind: ShellKind): string | null {
  return kind === "pwsh" ? PWSH_DEF : kind === "posix" ? POSIX_DEF : null;
}

/** pwsh single-quoted string. PowerShell treats ‘ ’ ‚ ‛ as single quotes too. */
const pwshQuote = (s: string) => `'${s.replace(/['‘’‚‛]/g, "$&$&")}'`;
const posixQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** The line to type for running `command` with marker id `id`. */
export function commandLine(kind: ShellKind, id: string, command: string): string {
  switch (kind) {
    case "pwsh":
      return `. __mcp ${id} ${pwshQuote(command)}`;
    case "posix":
      return `__mcp ${id} ${posixQuote(command)}`;
    case "cmd":
      // %^errorlevel% survives the first parse literally; `call` expands it
      // after the command has run. ^_ makes the echoed line differ from output.
      return `echo __MCP^_BEG_${id} & ${command} & call echo __MCP^_END_${id}_%^errorlevel%`;
    case "fish": {
      const q = command.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
      return `printf '__MCP_%s_${id}\\n' BEG; eval '${q}'; printf '__MCP_%s_${id}_%s\\n' END $status`;
    }
  }
}

/**
 * Text our command line starts with. Its echo on screen is "<prompt><this>…",
 * so whatever stands before it on that line is the shell's prompt.
 */
export function commandStart(kind: ShellKind, id: string): string {
  switch (kind) {
    case "pwsh":
      return `. __mcp ${id} `;
    case "posix":
      return `__mcp ${id} `;
    case "cmd":
      return `echo __MCP^_BEG_${id} `;
    case "fish":
      return `printf '__MCP_%s_${id}\\n' BEG;`;
  }
}

/**
 * Keys that empty the shell's input line, so half-typed text left by an
 * earlier send_keys is not glued in front of our command. Harmless on an
 * empty line. Escape is RevertLine in PSReadLine (Windows mode) and clears
 * the line in cmd; readline / zle / fish: end of line, then kill to start.
 */
export function clearLineKeys(kind: ShellKind): string[] {
  return kind === "pwsh" || kind === "cmd" ? ["Escape"] : ["C-e", "C-u"];
}

/**
 * Default prompt shapes, matched at the start of the line (half-typed input
 * may follow). Custom prompts (oh-my-posh, starship) are learned per pane
 * from the echo of commands that ran, see index.ts.
 */
const PROMPT_SHAPES: Record<ShellKind, RegExp> = {
  pwsh: /^PS .*?> ?/, // PS C:\dir>
  cmd: /^[A-Za-z]:\\[^>]*>/, // C:\dir>
  posix: /^(\S*[$#%]|.*[$#%]) /, // $ , user@host:~$ , root@x:/# , zsh %
  fish: /^\S.*?> /, // user@host ~>
};

export function looksLikeShellPrompt(line: string, kind: ShellKind): boolean {
  const l = line.trimEnd();
  return PROMPT_SHAPES[kind].test(l + " ");
}

/**
 * Whether a line looks like a program asking for input rather than a shell
 * prompt: 'Question:', 'Password:', 'Continue? ', '[y/N]', '(yes/no)'.
 */
export function looksLikeInputRequest(line: string): boolean {
  const l = line.trimEnd();
  return /[:?]$/.test(l) || /[[(]\s*[yn](es)?\s*\/\s*[yn](o)?\s*[\])]\s*:?$/i.test(l);
}

export interface CommandScan {
  /** not_started: no marker yet; running: BEG seen; done: END seen. */
  state: "not_started" | "running" | "done";
  exitCode: number | null;
  /** END marker carried the interrupted flag (pwsh, Ctrl+C). */
  interrupted: boolean;
  output: string[];
  /** BEG marker scrolled out of history; output start is missing. */
  startLost: boolean;
}

/**
 * Find a command's output between its markers in captured lines.
 *
 * The END marker is matched at the end of a line, not only as a line of its
 * own: output without a final newline (`printf hi`, `echo -n`, a file without
 * one) leaves the marker glued to it ("hi__MCP_END_…_0"); that text is the
 * last output line. The literal marker never occurs in an echoed command line
 * (see the header), so this cannot match our own input.
 */
export function scanCommand(lines: string[], id: string): CommandScan {
  const beg = `__MCP_BEG_${id}`;
  const endRe = new RegExp(`__MCP_END_${id}_(-?\\d+)(_i)?$`);
  let begIdx = -1;
  let endIdx = -1;
  let endTail = "";
  let exitCode: number | null = null;
  let interrupted = false;
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i].trim();
    if (endIdx < 0) {
      const raw = lines[i].trimEnd();
      const m = endRe.exec(raw);
      if (m) {
        endIdx = i;
        endTail = raw.slice(0, m.index);
        exitCode = Number(m[1]);
        interrupted = !!m[2];
        continue;
      }
    }
    if (l === beg) {
      begIdx = i;
      break;
    }
  }
  if (endIdx >= 0) {
    const output = lines.slice(begIdx + 1, endIdx);
    if (endTail.trim()) output.push(endTail);
    return { state: "done", exitCode, interrupted, output, startLost: begIdx < 0 };
  }
  if (begIdx >= 0) {
    return { state: "running", exitCode: null, interrupted: false, output: lines.slice(begIdx + 1), startLost: false };
  }
  return { state: "not_started", exitCode: null, interrupted: false, output: [], startLost: false };
}
