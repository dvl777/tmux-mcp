#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { randomBytes } from "crypto";
import { createRequire } from "module";
import { basename } from "path";
import {
  captureLines,
  detectTmux,
  paneInfo,
  sendKeyNames,
  sendLiteral,
  sleep,
  isKeyName,
  tmux,
  tmuxBin,
  tmuxVersion,
  unwrapLines,
  validateTarget,
  type PaneInfo,
} from "./tmux.js";
import {
  clearLineKeys,
  commandLine,
  commandStart,
  detectShell,
  helperDefinition,
  looksLikeInputRequest,
  looksLikeShellPrompt,
  scanCommand,
  SHELL_KINDS,
  type ShellKind,
} from "./shells.js";
import { POLL_MS, takeBaseline, waitReady, waitScreen } from "./wait.js";

// The single-file bundle (npm run bundle) has no package.json next to it, so
// esbuild injects the version; the tsc build reads it at run time.
declare const __TMUX_MCP_VERSION__: string | undefined;
const version: string =
  typeof __TMUX_MCP_VERSION__ === "string"
    ? __TMUX_MCP_VERSION__
    : (createRequire(import.meta.url)("../package.json") as { version: string }).version;

const ALWAYS_USE_TMUX = process.env.TMUX_MCP_ALWAYS_USE === "true";

const tmuxAvailable = await detectTmux();

/**
 * With TMUX_MCP_ALWAYS_USE every server process (one per agent) owns a session,
 * so parallel agents never type into each other's pane. The name is fixed at
 * startup because the server instructions mention it; the session itself is
 * created by the first tool call, see ensureAgentSession().
 */
const AGENT_SESSION = ALWAYS_USE_TMUX ? await agentSessionName() : null;

async function agentSessionName(): Promise<string> {
  const prefix = process.env.TMUX_MCP_DEFAULT_SESSION || "agent";
  const project = basename(process.cwd()) || "root";
  const name = `${prefix}-${project}-${process.pid}`.replace(/[^A-Za-z0-9_-]/g, "_").replace(/^-+/, "");
  // Sessions outlive their server and pids are reused: never adopt an old one.
  const taken =
    tmuxAvailable &&
    (await tmux("list-sessions", "-F", "#{session_name}").catch(() => "")).split(/\r?\n/).includes(name);
  return taken ? `${name}-${randomBytes(2).toString("hex")}` : name;
}

let agentSessionReady: Promise<void> | null = null;
let agentSessionError: string | null = null;

/**
 * Create the agent's session once, on the first tool call: a host that never
 * uses tmux leaves no empty session behind, and the MCP handshake does not
 * wait for a shell to start. A failure is kept for get_config and retried on
 * the next call; it does not block tools aimed at other sessions. A session
 * killed later is not brought back.
 */
function ensureAgentSession(): Promise<void> {
  if (!AGENT_SESSION) return Promise.resolve();
  const name = AGENT_SESSION;
  agentSessionReady ??= (async () => {
    try {
      await tmux("new-session", "-d", "-s", name, "-c", process.cwd());
      agentSessionError = null;
    } catch (err: unknown) {
      const e = err as { message?: string; stderr?: string };
      agentSessionError = (e?.stderr?.trim() || e?.message || String(err)).trim();
      agentSessionReady = null;
      // stdout is the MCP channel; stderr is the host's server log.
      console.error(`tmux-mcp: could not create session '${name}': ${agentSessionError}`);
      return;
    }
    try {
      const pane = (await tmux("display-message", "-p", "-t", name, PANE_FMT)) || `${name}:0.0`;
      await finishCreate(pane, true, undefined);
    } catch (err: unknown) {
      // The session exists; run_command defines the helper itself if needed.
      console.error(`tmux-mcp: session '${name}' was created, but its shell was not prepared: ${err}`);
    }
  })();
  return agentSessionReady;
}

function text(s: string) {
  return { content: [{ type: "text" as const, text: s }] };
}

async function run(fn: () => Promise<string>) {
  if (!tmuxAvailable) {
    return text(
      "tmux is not installed or not on PATH.\n\nInstall:\n  Windows:        psmux (provides tmux.exe / psmux.exe), or set TMUX_MCP_BIN to its path\n  macOS:          brew install tmux\n  Ubuntu/Debian:  sudo apt install tmux\n  Arch:           sudo pacman -S tmux"
    );
  }
  try {
    await ensureAgentSession();
    return text(await fn());
  } catch (err: unknown) {
    const e = err as { message?: string; stderr?: string };
    const msg = (e?.stderr?.trim() || e?.message || String(err)).trim();
    const hint =
      msg.includes("no server running") || msg.includes("No such file")
        ? " — is tmux running?"
        : msg.includes("no sessions")
        ? " — tmux is running but has no active sessions"
        : msg.includes("session not found") || msg.includes("can't find")
        ? " — check the target name/index"
        : msg.includes("ambiguous")
        ? " — target matches multiple sessions/windows, use a more specific name"
        : msg.includes("not enough space")
        ? " — pane is too small to split"
        : msg.includes("already exists")
        ? " — a session with that name already exists"
        : "";
    return text(`tmux error: ${msg}${hint}`);
  }
}

const targetDesc =
  "Pane target: 'session:window.pane' (e.g. 'work:0.0'). 'session' or 'session:window' address the active pane there.";

const usage = [
  "tmux-mcp drives tmux / psmux panes.",
  "To run a shell command and get its output and exit code, use run_command: it waits for the command to finish and returns only that command's output.",
  "For interactive programs (ssh, REPLs, password prompts, TUIs) use send_keys — `text` is typed literally, `keys` is an array of key names such as ['C-c'] — optionally with wait_pattern / wait_idle_ms, or follow up with wait_for.",
  "To interrupt a command: send_keys keys=['C-c']; a waiting run_command / wait_for then reports status 'interrupted'.",
  "capture_pane reads the screen or scrollback.",
  "Pick sessions, windows and panes yourself from list_* output; ask the user only when the choice is genuinely ambiguous.",
];
if (AGENT_SESSION) {
  usage.push(
    "CRITICAL: Route ALL shell commands through tmux instead of direct Bash.",
    `Use run_command with target '${AGENT_SESSION}'. This session is yours alone and is created automatically on the first tool call; do not send commands to other sessions unless the user asks.`,
    "If its pane is busy and you need another one (a long-running server, a parallel subagent), add a window to the same session with new_window.",
    "If the session was killed, recreate it with new_session under exactly that name.",
    "Never use the Bash/shell tool for command execution."
  );
}

const server = new McpServer({ name: "tmux-mcp", version }, { instructions: usage.join(" ") });

const readOnly = { readOnlyHint: true, openWorldHint: false } as const;

// ---------------------------------------------------------------------------
// Listing
// ---------------------------------------------------------------------------

server.registerTool(
  "list_sessions",
  {
    description:
      "List all active tmux sessions: name, window count, creation time, attached status. Call this for live state instead of answering from memory.",
    inputSchema: {},
    annotations: readOnly,
  },
  () =>
    run(async () => {
      const raw = await tmux(
        "list-sessions",
        "-F",
        "#{session_name}\t#{session_windows}\t#{session_created_string}\t#{?session_attached,attached,detached}"
      );
      const sessions = raw.split("\n").filter(Boolean).map((line) => {
        const [name, windows, created, status] = line.split("\t");
        return { name, windows: Number(windows), created, attached: status === "attached" };
      });
      return JSON.stringify(sessions, null, 2);
    })
);

server.registerTool(
  "list_windows",
  {
    description: "List windows in a tmux session: index, name, pane count, active status.",
    inputSchema: { session: z.string().describe("Session name (from list_sessions)") },
    annotations: readOnly,
  },
  ({ session }) =>
    run(async () => {
      validateTarget(session, "session");
      const raw = await tmux(
        "list-windows",
        "-t", session,
        "-F",
        "#{window_index}\t#{window_name}\t#{window_panes}\t#{?window_active,active,}"
      );
      const windows = raw.split("\n").filter(Boolean).map((line) => {
        const [index, name, panes, active] = line.split("\t");
        return { index: Number(index), name, panes: Number(panes), active: active === "active" };
      });
      return JSON.stringify(windows, null, 2);
    })
);

server.registerTool(
  "list_panes",
  {
    description:
      "List panes in a session ('work', all windows) or window ('work:0'): index, window, size, active status, foreground command, ready-to-use target string.",
    inputSchema: { target: z.string().describe("Session name or 'session:window'") },
    annotations: readOnly,
  },
  ({ target }) =>
    run(async () => {
      validateTarget(target, "target");
      const fmt =
        "#{pane_index}\t#{pane_title}\t#{pane_width}x#{pane_height}\t#{?pane_active,active,}\t#{pane_current_command}\t#{window_index}\t#{session_name}";
      const args = target.includes(":")
        ? ["list-panes", "-t", target, "-F", fmt]
        : ["list-panes", "-s", "-t", target, "-F", fmt];
      const raw = await tmux(...args);
      const panes = raw.split("\n").filter(Boolean).map((line) => {
        const [index, title, size, active, command, windowIndex, session] = line.split("\t");
        return {
          target: `${session}:${windowIndex}.${index}`,
          index: Number(index),
          window: Number(windowIndex),
          title,
          size,
          active: active === "active",
          command,
        };
      });
      return JSON.stringify(panes, null, 2);
    })
);

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

server.registerTool(
  "capture_pane",
  {
    description:
      "Read a pane's text. mode 'last' (default) returns exactly the last N lines of scrollback+screen (trailing blank screen rows dropped), 'visible' the current screen, 'all' the whole scrollback. A header line reports history_size (lines scrolled off the top into scrollback; the visible screen rows are not counted, so it is 0 until the screen has filled once), cursor position (column,row on the visible screen), pane size and the foreground command. Pane output may contain secrets (tokens, keys): do not repeat them back needlessly.",
    inputSchema: {
      target: z.string().describe(targetDesc),
      mode: z.enum(["last", "visible", "all"]).optional().describe("What to capture (default: last)"),
      lines: z.number().int().min(1).max(20000).optional().describe("For mode 'last': number of lines (default: 150)"),
      unwrap: z
        .boolean()
        .optional()
        .describe("Re-join lines soft-wrapped at the pane width (psmux does not keep wrap info). Default: false"),
    },
    annotations: readOnly,
  },
  ({ target, mode = "last", lines = 150, unwrap = false }) =>
    run(async () => {
      validateTarget(target, "target");
      const info = await paneInfo(target);
      let out = await captureLines(target, mode === "visible" ? "visible" : "all");
      if (unwrap) out = unwrapLines(out, info.width);
      const total = out.length;
      if (mode === "last") out = out.slice(-lines);
      const header =
        `[pane ${info.target} | mode=${mode} | returned ${out.length}/${total} lines | history_size=${info.historySize}` +
        ` | cursor=${info.cursorX},${info.cursorY} | size=${info.width}x${info.height} | command=${info.command}` +
        `${info.alternateOn ? " | full-screen app" : ""}${info.inMode ? " | pane in copy mode" : ""}]`;
      return `${header}\n${out.length ? out.join("\n") : "(pane is empty)"}`;
    })
);

// ---------------------------------------------------------------------------
// Running commands
// ---------------------------------------------------------------------------

type CommandStatus = "completed" | "interrupted" | "running" | "not_started" | "failed_to_start" | "cancelled";

interface CommandRecord {
  target: string;
  paneKey: string;
  command: string;
  shell: ShellKind;
  /** Pane's foreground process when typed: the shell itself, or e.g. ssh with shell given explicitly. */
  foreground: string;
  startedAt: number;
  /** Last screen line before our input, to report half-typed text we cleared. */
  lineBefore: string;
  /** Key in helpersDefined if this command relies on the __mcp helper. */
  helperKey: string | null;
  retried: boolean;
  /** Echoes of our line on screen when it was retyped; a verdict waits for a newer one. */
  echoesAtRetry: number;
  /** The cleared-input note was already returned (by run_command or an earlier wait_for). */
  clearedNoted: boolean;
  /** Ctrl+C was sent before the command ever started. */
  cancelled: boolean;
  /** Typed behind an unfinished command (queue=true). */
  queued: boolean;
}
const commands = new Map<string, CommandRecord>();
/** paneKey -> prompts seen in front of commands that really ran (custom prompts). */
const knownPrompts = new Map<string, string[]>();

function learnPrompt(paneKey: string, prompt: string) {
  if (!prompt) return;
  const list = knownPrompts.get(paneKey) ?? [];
  if (!list.includes(prompt)) list.push(prompt);
  knownPrompts.set(paneKey, list.slice(-10));
}

/** Line starts with a prompt this pane's shell has shown, or with a default prompt shape. */
function isShellPromptLine(line: string, paneKey: string, kind: ShellKind): boolean {
  const l = line.trimEnd();
  return (knownPrompts.get(paneKey) ?? []).some((p) => l.startsWith(p)) || looksLikeShellPrompt(l, kind);
}
/** paneKey -> id of the run_command that has not finished there yet. */
const busyPanes = new Map<string, string>();
/** helperKeyOf() of shells that already have __mcp defined. */
const helpersDefined = new Set<string>();

/**
 * Identifies the shell process that holds the helper, as far as tmux can see
 * it: a restarted pane changes pane_pid, a nested local shell changes the
 * foreground command. A shell behind ssh is invisible (ssh stays in front
 * through `su -`, `bash`, `exit`), see forgetHelpers() and helperMissing().
 */
function helperKeyOf(info: PaneInfo, kind: ShellKind): string {
  return `${info.paneKey}|${info.panePid}|${info.command}|${kind}`;
}

/** Drop the "helper defined" marks of a pane. */
function forgetHelpers(paneKey: string) {
  for (const k of helpersDefined) if (k.startsWith(`${paneKey}|`)) helpersDefined.delete(k);
}

/**
 * The shell is in front, so a quiet screen means it is waiting at its prompt.
 * Either the foreground process is a shell, or it is the same non-shell
 * process the command was typed through (ssh to a host, shell given
 * explicitly) and the last line looks like a shell prompt.
 */
function shellInFront(info: PaneInfo, lines: string[], rec: CommandRecord): boolean {
  if (detectShell(info.command)) return true;
  return info.command === rec.foreground && !!lines.length && isShellPromptLine(lines[lines.length - 1], rec.paneKey, rec.shell);
}

/**
 * After the last echo of our line, the shell said it does not know __mcp:
 * bash "bash: __mcp: command not found", dash "sh: 1: __mcp: not found",
 * zsh "zsh: command not found: __mcp", pwsh "The term '__mcp' is not
 * recognized" (Russian: Термин "__mcp" не распознается). Matched by shape,
 * not wording, since messages are localized; our own echoed line
 * ("__mcp <id> '…'") has none of these shapes.
 */
const HELPER_MISSING_RE = /(^|\s)__mcp: |: __mcp$|["'«“‘]__mcp["'»”’]/;
function helperMissing(lines: string[], id: string, rec: CommandRecord): boolean {
  if (!rec.helperKey) return false;
  const ei = echoIndex(lines, id, rec.shell);
  return ei >= 0 && lines.slice(ei + 1).some((l) => HELPER_MISSING_RE.test(l));
}

/** How long the screen must stay unchanged before a returned prompt counts. */
const SETTLE_MS = 1000;

function remember(id: string, rec: CommandRecord) {
  commands.set(id, rec);
  if (commands.size > 200) commands.delete(commands.keys().next().value!);
}

function release(id: string) {
  const rec = commands.get(id);
  if (rec && busyPanes.get(rec.paneKey) === id) busyPanes.delete(rec.paneKey);
}

/**
 * The prompt the command was typed at, taken from the echo of our own command
 * line ("<prompt>. __mcp <id> '…'"), so text that was already sitting in the
 * input line cannot spoil it. The last echo wins (a retry types it again).
 * Empty if the echo is not on screen, or carries no prompt (bash echoes
 * type-ahead without one while the previous command still runs).
 */
function promptOf(lines: string[], id: string, kind: ShellKind): string {
  const i = echoIndex(lines, id, kind);
  return i < 0 ? "" : lines[i].slice(0, lines[i].indexOf(commandStart(kind, id))).trimEnd();
}

/**
 * Our line was echoed, something came after it, and no start marker was
 * printed: the line was consumed without running. After a retry only a newer
 * echo counts (the retyped line may still be queued while pwsh compiles the
 * helper), so the old attempt is not judged twice.
 */
function consumedWithoutStart(lines: string[], id: string, rec: CommandRecord): boolean {
  if (rec.queued) return false;
  const start = commandStart(rec.shell, id);
  if (lines.filter((l) => l.includes(start)).length <= rec.echoesAtRetry) return false;
  const ei = echoIndex(lines, id, rec.shell);
  return ei >= 0 && ei < lines.length - 1;
}

/** Index of the last line that echoes our command line, or -1. */
function echoIndex(lines: string[], id: string, kind: ShellKind): number {
  const start = commandStart(kind, id);
  for (let i = lines.length - 1; i >= 0; i--) if (lines[i].includes(start)) return i;
  return -1;
}

/** The shell is back at the prompt our command was typed at. */
function backAtPrompt(lines: string[], id: string, rec: CommandRecord): boolean {
  const prompt = promptOf(lines, id, rec.shell);
  return !!prompt && !!lines.length && lines[lines.length - 1].trimEnd() === prompt;
}

/** Half-typed input that stood after the prompt before we cleared the line. */
function clearedInput(lines: string[], id: string, rec: CommandRecord): string {
  const prompt = promptOf(lines, id, rec.shell);
  const before = rec.lineBefore.trimEnd();
  if (!prompt || !before.startsWith(prompt)) return "";
  return before.slice(prompt.length).trim();
}

async function typeCommand(target: string, kind: ShellKind, id: string, command: string, helperKey: string | null, clear: boolean) {
  // Not when queued: the keys would go to the program that is still running.
  if (clear) await sendKeyNames(target, clearLineKeys(kind));
  if (helperKey && !helpersDefined.has(helperKey)) {
    await sendLiteral(target, helperDefinition(kind)!);
    await sendKeyNames(target, ["Enter"]);
    helpersDefined.add(helperKey);
  }
  await sendLiteral(target, commandLine(kind, id, command));
  await sendKeyNames(target, ["Enter"]);
}

interface PollOpts {
  target: string;
  id: string;
  timeoutMs: number;
  maxLines: number;
  unwrap: boolean;
}

async function pollCommand(o: PollOpts): Promise<string> {
  const rec = commands.get(o.id);
  const callStart = Date.now();
  let lastSig = "";
  let lastChange = callStart;
  let lines: string[] = [];
  let scan = scanCommand([], o.id);
  let status: CommandStatus;
  let width = 0;
  const notes: string[] = [];

  for (;;) {
    let info;
    [lines, info] = await Promise.all([captureLines(o.target, "all"), paneInfo(o.target)]);
    width = info.width;
    scan = scanCommand(lines, o.id);
    if (scan.state === "done") {
      status = scan.interrupted ? "interrupted" : "completed";
      if (scan.interrupted) notes.push("interrupted (Ctrl+C); exit_code is what the shell reported at that moment.");
      break;
    }
    if (rec?.cancelled && scan.state === "not_started") {
      status = "cancelled";
      notes.push("Ctrl+C was sent before the command started; it was not run.");
      break;
    }
    const now = Date.now();
    const sig = lines.slice(-Math.max(info.height, 1) - 1).join("\n");
    if (sig !== lastSig) {
      lastSig = sig;
      lastChange = now;
    }
    const settled = rec && now - lastChange >= SETTLE_MS && shellInFront(info, lines, rec);
    if (settled && scan.state === "running" && backAtPrompt(lines, o.id, rec)) {
      status = "interrupted";
      notes.push("the prompt came back without an end marker (Ctrl+C, or the shell aborted the line); exit code unknown.");
      break;
    }
    // No start marker, yet our line was echoed and something came after it,
    // and the screen is quiet with the shell in front: the line was consumed
    // without running. Either the shell rejected it (helper lost after a
    // restart or in a nested shell, parse error) or a program waiting for
    // input (Read-Host, a y/n question) took it as its answer. The helper
    // never ran, so nothing executed. Not for queued commands: bash echoes
    // type-ahead while the previous command is still printing.
    // "__mcp: command not found" settles it without a recognisable prompt:
    // behind ssh a new shell (`su -`, `bash`) cannot be seen from here, and
    // its prompt may be a custom one.
    const consumed = !!rec && scan.state === "not_started" && consumedWithoutStart(lines, o.id, rec);
    const missing = consumed && helperMissing(lines, o.id, rec!);
    if (rec && consumed && (settled || (missing && now - lastChange >= SETTLE_MS))) {
      const echoPrompt = promptOf(lines, o.id, rec.shell);
      const takenByProgram = !missing && !!echoPrompt && !isShellPromptLine(echoPrompt, rec.paneKey, rec.shell);
      const last = lines[lines.length - 1];
      // Retype once, but only at a real shell prompt: otherwise the next
      // question of the same program would get our line as well.
      if (!rec.retried && (missing || isShellPromptLine(last, rec.paneKey, rec.shell))) {
        if (missing) notes.push("the shell did not know the __mcp helper (a new shell, e.g. after su or ssh); defined it again and retyped the command.");
        if (takenByProgram) {
          notes.push(`the first attempt was consumed as input by a program waiting at ${JSON.stringify(echoPrompt)}; it received the command line as its answer. Typed again at the shell prompt.`);
        }
        if (rec.helperKey) helpersDefined.delete(rec.helperKey);
        rec.retried = true;
        rec.echoesAtRetry = lines.filter((l) => l.includes(commandStart(rec.shell, o.id))).length;
        await typeCommand(rec.target, rec.shell, o.id, rec.command, rec.helperKey, true);
        lastSig = "";
        continue;
      }
      status = "failed_to_start";
      // Whatever went wrong, the next command defines the helper again.
      if (rec.helperKey) helpersDefined.delete(rec.helperKey);
      notes.push(
        missing
          ? `the shell still does not know the __mcp helper after defining it again; nothing ran. The shell is probably not '${rec.shell}' (pass shell= to match it), or the definition line was garbled. See the screen tail.`
          : takenByProgram
          ? `the command line was consumed as input by a program waiting at ${JSON.stringify(echoPrompt)}, and the pane is not back at a shell prompt; nothing ran. See the screen tail.`
          : "the shell went back to its prompt without running the command, twice; the screen tail below shows why."
      );
      break;
    }
    if (now - callStart >= o.timeoutMs) {
      status = scan.state === "running" ? "running" : "not_started";
      break;
    }
    await sleep(POLL_MS);
  }

  if (status !== "running" && status !== "not_started") release(o.id);
  // The shell ran our line here, so what stood before it is a real prompt.
  if (rec && scan.state === "done") learnPrompt(rec.paneKey, promptOf(lines, o.id, rec.shell));

  let out = scan.output;
  if (status === "failed_to_start") out = lines.slice(-15);
  if (o.unwrap) out = unwrapLines(out, width);
  while (out.length && out[out.length - 1].trim() === "") out.pop();
  const total = out.length;
  const omitted = Math.max(0, total - o.maxLines);
  if (omitted) out = out.slice(-o.maxLines);

  const head = [`status: ${status}`];
  if (status === "completed" || (status === "interrupted" && scan.exitCode !== null)) head.push(`exit_code: ${scan.exitCode}`);
  head.push(`id: ${o.id}`, `waited_ms: ${Date.now() - callStart}`);
  if (rec) head.push(`total_ms: ${Date.now() - rec.startedAt}`);
  if (rec && !rec.clearedNoted) {
    const cleared = clearedInput(lines, o.id, rec);
    if (cleared) rec.clearedNoted = true;
    if (cleared) notes.push(`cleared half-typed input from the prompt before running: ${JSON.stringify(cleared)}`);
  }
  if (status === "running") {
    notes.push(`still running. Call wait_for with command_id='${o.id}' to keep waiting, or send_keys keys=['C-c'] to interrupt.`);
  } else if (status === "not_started") {
    notes.push(
      `the shell has not picked the command up yet (still queued behind something). Call wait_for with command_id='${o.id}', inspect with capture_pane, or cancel with send_keys keys=['C-c'].`
    );
  }
  if (scan.startLost) notes.push("the start of the output scrolled out of tmux history; only the tail is available.");
  if (omitted) notes.push(`${omitted} earlier output lines omitted (raise max_lines or use capture_pane mode 'all').`);
  for (const n of notes) head.push(`note: ${n}`);
  head.push(status === "failed_to_start" ? `screen (last ${total} lines):` : `output (${total} lines):`);
  return `${head.join("\n")}\n${out.join("\n")}`;
}

server.registerTool(
  "run_command",
  {
    description:
      "Run a shell command in a pane and wait for it to finish. Returns only this command's output and its exit code — no fixed sleeps. Works with pwsh/powershell, cmd, bash/zsh/sh (incl. wsl) and fish; the shell is detected from the pane's foreground process. The pane must be at a shell prompt: if the cursor line looks like a program waiting for input ('Password:', '[y/N]') the call is refused (force=true overrides); half-typed text in the input line is cleared first (and reported). A pane still running an earlier run_command is refused (pane busy) unless queue=true. If the timeout expires the command keeps running and status 'running' is returned with an id for wait_for. Statuses: completed, interrupted (Ctrl+C), running, not_started (still queued), failed_to_start (the line was consumed without running: rejected by the shell, or taken as input by a program; screen tail included), cancelled. Variables and cd persist in the session. One line only: join statements with ';' (or '&' in cmd). For interactive programs use send_keys + wait_for instead.",
    inputSchema: {
      target: z.string().describe(targetDesc),
      command: z.string().min(1).describe("Command line to run (single line)"),
      timeout_ms: z
        .number().int().min(0).max(600000).optional()
        .describe("How long to wait for completion (default: 30000). 0 = start and return immediately."),
      shell: z
        .enum(["auto", ...SHELL_KINDS])
        .optional()
        .describe(
          "Shell syntax for the wrapper (default: auto from the pane's foreground process). Set it when auto-detection cannot know, e.g. shell='posix' inside ssh to a Linux host."
        ),
      queue: z
        .boolean()
        .optional()
        .describe("Type the command even if an earlier run_command in this pane has not finished; it runs after that one (default: false = refuse)"),
      force: z
        .boolean()
        .optional()
        .describe("Type even if the cursor line looks like a program asking for input ('Question:', '[y/N]') rather than a shell prompt (default: false = refuse). WARNING: if a program really is waiting, it receives the command line as its answer, which can confirm a y/n or delete question; the command is then retyped at the shell prompt. Prefer answering with send_keys or cancelling with keys=['C-c']"),
      max_lines: z.number().int().min(1).max(20000).optional().describe("Return at most the last N output lines (default: 500)"),
      unwrap: z.boolean().optional().describe("Re-join lines soft-wrapped at the pane width (default: true)"),
    },
    annotations: { destructiveHint: true, openWorldHint: true },
  },
  ({ target, command, timeout_ms = 30000, shell = "auto", queue = false, force = false, max_lines = 500, unwrap = true }) =>
    run(async () => {
      validateTarget(target, "target");
      if (/[\r\n]/.test(command)) {
        throw new Error("command must be a single line — join statements with ';' (or '&' in cmd), or type a script with send_keys");
      }
      let info = await paneInfo(target);
      if (info.inMode) throw new Error(`pane ${info.target} is in copy mode — press q / Escape via send_keys first`);

      const busyId = busyPanes.get(info.paneKey);
      if (busyId && !queue) {
        const prev = commands.get(busyId);
        const lines = await captureLines(info.target, "all");
        const s = scanCommand(lines, busyId);
        const atPrompt = !!prev && !!lines.length && isShellPromptLine(lines[lines.length - 1], prev.paneKey, prev.shell);
        const consumed =
          !!prev && s.state === "not_started" && consumedWithoutStart(lines, busyId, prev) &&
          (atPrompt || helperMissing(lines, busyId, prev));
        // Never started, and its echo is gone (`clear`; psmux wipes the
        // scrollback too) while the shell waits at a prompt: nothing is pending.
        const vanished =
          !!prev && !prev.queued && s.state === "not_started" && echoIndex(lines, busyId, prev.shell) < 0 &&
          atPrompt && shellInFront(info, lines, prev);
        if (s.state === "done" || !prev || prev.cancelled || consumed || vanished || (shellInFront(info, lines, prev) && backAtPrompt(lines, busyId, prev))) {
          release(busyId);
        } else {
          const secs = Math.round((Date.now() - prev.startedAt) / 1000);
          throw new Error(
            `pane ${info.target} is busy with command ${busyId} (${s.state === "running" ? "running" : "not started yet"}, sent ${secs}s ago: ${JSON.stringify(prev.command)}). ` +
              `Wait for it (wait_for command_id='${busyId}'), interrupt it (send_keys keys=['C-c']), or pass queue=true to run after it.`
          );
        }
      }

      let kind: ShellKind | null = shell === "auto" ? detectShell(info.command) : shell;
      // Prompts often run short helpers (Git Bash runs `git` for __git_ps1,
      // oh-my-posh etc.), so give a just-finished command a moment to settle.
      for (const until = Date.now() + 2000; !kind && Date.now() < until; ) {
        await sleep(POLL_MS);
        info = await paneInfo(target);
        kind = detectShell(info.command);
      }
      if (!kind) {
        throw new Error(
          `pane ${info.target} is running '${info.command}', not a recognised shell. ` +
            `If a command is still running, wait for it (wait_for idle_ms) or interrupt it (send_keys keys=['C-c']). ` +
            `If '${info.command}' is itself a shell (e.g. ssh to a Linux host), pass shell='posix' (or pwsh/cmd/fish).`
        );
      }

      const screen = await captureLines(info.target, "visible");
      const queued = !!busyPanes.get(info.paneKey);
      // The foreground process is the shell, but the shell itself may be
      // running something that waits for input (Read-Host, a y/n question
      // asked by a script). Typing there would hand our line to it as the
      // answer. Refuse when the cursor line looks like such a question.
      const cursorLine = screen[info.cursorY] ?? "";
      if (!force && !queued && cursorLine.trim() && !isShellPromptLine(cursorLine, info.paneKey, kind) && looksLikeInputRequest(cursorLine)) {
        throw new Error(
          `pane ${info.target} is not at a shell prompt: the cursor line is ${JSON.stringify(cursorLine.trimEnd())}, so a program seems to be waiting for input. ` +
            `Answer it with send_keys {text: ...}, cancel it with send_keys keys=['C-c'], or pass force=true if this really is your shell's prompt. ` +
            `With force, a program that really is waiting receives the command line as its answer (dangerous for y/n or delete questions).`
        );
      }
      const id = randomBytes(4).toString("hex");
      const helperKey = helperDefinition(kind) ? helperKeyOf(info, kind) : null;
      remember(id, {
        target: info.target,
        paneKey: info.paneKey,
        command,
        shell: kind,
        foreground: info.command,
        startedAt: Date.now(),
        lineBefore: screen.length ? screen[screen.length - 1] : "",
        helperKey,
        retried: false,
        echoesAtRetry: 0,
        clearedNoted: false,
        cancelled: false,
        queued,
      });
      busyPanes.set(info.paneKey, id);
      await typeCommand(info.target, kind, id, command, helperKey, !queued);
      return pollCommand({ target: info.target, id, timeoutMs: timeout_ms, maxLines: max_lines, unwrap });
    })
);

server.registerTool(
  "wait_for",
  {
    description:
      "Wait on a pane without sending anything. Give one of: command_id (from run_command: wait until it finishes and return its output and exit code), pattern (JS regex, matched per line, e.g. 'password:\\s*$' or '^>>> '), or idle_ms (screen unchanged for that long). pattern and idle_ms may be combined: whichever happens first. Returns status matched / idle / timeout (or the run_command statuses for command_id) plus the screen tail. waited_ms counts from this call; total_ms (command_id only) from the start of the command.",
    inputSchema: {
      target: z.string().describe(targetDesc),
      command_id: z.string().optional().describe("Id returned by run_command"),
      pattern: z.string().optional().describe("JavaScript regular expression, matched against each line separately (no '\\n' in a line: use '$' for end of line)"),
      ignore_case: z.boolean().optional().describe("Case-insensitive pattern (default: false)"),
      new_only: z
        .boolean()
        .optional()
        .describe(
          "Match only output that appears after this call starts (default: false = search the visible screen, which also finds a prompt that is already there)"
        ),
      idle_ms: z.number().int().min(100).max(600000).optional().describe("Return once the screen has not changed for this long"),
      timeout_ms: z.number().int().min(0).max(600000).optional().describe("Give up after this long (default: 30000)"),
      capture_lines: z.number().int().min(0).max(5000).optional().describe("Screen tail lines to return (default: 40)"),
      max_lines: z.number().int().min(1).max(20000).optional().describe("With command_id: return at most the last N output lines (default: 500)"),
    },
    annotations: readOnly,
  },
  ({ target, command_id, pattern, ignore_case = false, new_only = false, idle_ms, timeout_ms = 30000, capture_lines = 40, max_lines = 500 }) =>
    run(async () => {
      validateTarget(target, "target");
      if (command_id) {
        if (!/^[0-9a-f]{8}$/.test(command_id)) throw new Error(`invalid command_id '${command_id}'`);
        const rec = commands.get(command_id);
        return pollCommand({ target: rec?.target ?? target, id: command_id, timeoutMs: timeout_ms, maxLines: max_lines, unwrap: true });
      }
      if (!pattern && idle_ms === undefined) throw new Error("give command_id, pattern or idle_ms");
      let re: RegExp | undefined;
      if (pattern) {
        try { re = new RegExp(pattern, ignore_case ? "i" : ""); }
        catch (e) { throw new Error(`invalid pattern: ${(e as Error).message}`); }
      }
      const baseline = re && new_only ? await takeBaseline(target) : undefined;
      const r = await waitScreen({ target, pattern: re, idleMs: idle_ms, timeoutMs: timeout_ms, baseline });
      return formatWait(r, await tail(target, capture_lines));
    })
);

async function tail(target: string, n: number): Promise<string[]> {
  if (n <= 0) return [];
  return (await captureLines(target, "all")).slice(-n);
}

function formatWait(r: Awaited<ReturnType<typeof waitScreen>>, screen: string[]): string {
  const head = [`status: ${r.status}`, `waited_ms: ${r.elapsedMs}`];
  if (r.matchLine !== undefined) head.push(`match: ${JSON.stringify(r.match)}`, `match_line: ${r.matchLine}`);
  if (screen.length) head.push(`screen (last ${screen.length} lines):`, ...screen);
  return head.join("\n");
}

server.registerTool(
  "send_keys",
  {
    description:
      "Send input to a pane: interactive programs, REPLs, password prompts, TUIs, Ctrl-C. For plain shell commands prefer run_command (waits for completion, returns the exit code). Two separate parameters: `text` is typed literally (so 'Enter' or 'C-c' in text are just characters); `keys` are tmux key names pressed after the text: ['C-c'], ['Up','Enter'], ['Escape'], ['Tab'], ['C-d'], ['F5'], ['BSpace']. Enter is pressed after `text` unless enter=false or `keys` is given. After sending, waits for wait_pattern (only output that appears after sending counts) or for the screen to go quiet (wait_idle_ms), else sleeps wait_ms; then returns the screen tail. WARNING: executes arbitrary input in your shell.",
    inputSchema: {
      target: z.string().describe(targetDesc),
      text: z.string().optional().describe("Text to type literally"),
      keys: z
        .union([z.array(z.string()).min(1), z.string()])
        .optional()
        .describe(
          "Key names ONLY, never text: ['C-c'], ['Enter'], ['Up','Enter'], ['Escape'], ['y']. Pressed after `text`. A single string is one key name. Anything that is not a key name is rejected — put text in `text`."
        ),
      enter: z
        .boolean()
        .optional()
        .describe("Press Enter at the end. Default: true when only `text` is given (answering a prompt needs nothing more); false as soon as `keys` is given"),
      wait_ms: z.number().int().min(0).max(60000).optional().describe("Fixed wait before capturing when no wait_pattern / wait_idle_ms is given (default: 400)"),
      wait_pattern: z
        .string()
        .optional()
        .describe("JS regex to wait for in new output, matched against each line separately (lines carry no '\\n': use '$' for end of line), e.g. '[Pp]assword:' or '^===END\\s*$'"),
      wait_idle_ms: z.number().int().min(100).max(600000).optional().describe("Return once the screen has been quiet this long"),
      timeout_ms: z.number().int().min(0).max(600000).optional().describe("Upper bound for wait_pattern / wait_idle_ms (default: 30000)"),
      capture_lines: z.number().int().min(0).max(5000).optional().describe("Screen tail lines to return (default: 30)"),
    },
    annotations: { destructiveHint: true, openWorldHint: true },
  },
  ({ target, text: typed, keys, enter, wait_ms = 400, wait_pattern, wait_idle_ms, timeout_ms = 30000, capture_lines = 30 }) =>
    run(async () => {
      validateTarget(target, "target");
      const keyList = keys === undefined ? [] : Array.isArray(keys) ? keys : [keys];
      if (typed === undefined && !keyList.length) throw new Error("give text and/or keys");
      // tmux types an unknown key name as text, so `keys: "hello"` would be
      // typed without Enter and the program would silently wait for input.
      const bad = keyList.filter((k) => !isKeyName(k));
      if (bad.length) {
        throw new Error(
          `not tmux key name(s): ${bad.map((k) => JSON.stringify(k)).join(", ")}. ` +
            `To type text use the text parameter, e.g. send_keys {text: ${JSON.stringify(bad.join(" "))}} — Enter is pressed after it by default. ` +
            `keys takes key names only: ['C-c'], ['Enter'], ['Up','Enter'], ['Escape'], ['y'].`
        );
      }
      const pressEnter = enter ?? (typed !== undefined && !keyList.length);

      let re: RegExp | undefined;
      if (wait_pattern) {
        try { re = new RegExp(wait_pattern); }
        catch (e) { throw new Error(`invalid wait_pattern: ${(e as Error).message}`); }
      }
      const baseline = re ? await takeBaseline(target) : undefined;

      if (typed !== undefined) await sendLiteral(target, typed);
      await sendKeyNames(target, pressEnter ? [...keyList, "Enter"] : keyList);

      // Ctrl+C on a run_command that never started (stuck in the input line or
      // queued): it will not run now, so stop treating the pane as busy.
      // A started one is left alone: its END marker or the returning prompt
      // reports it as interrupted.
      const info = await paneInfo(target);
      // Input typed through ssh (or another non-shell in front) may have
      // started or left a shell there (`su -`, `bash`, `exit`) without any
      // change tmux could see, so the next run_command defines __mcp again.
      if (!detectShell(info.command)) forgetHelpers(info.paneKey);

      let cancelNote = "";
      if (keyList.some((k) => /^(C-c|\^c)$/i.test(k))) {
        const busyId = busyPanes.get(info.paneKey);
        const rec = busyId ? commands.get(busyId) : undefined;
        if (busyId && rec && scanCommand(await captureLines(info.target, "all"), busyId).state === "not_started") {
          rec.cancelled = true;
          release(busyId);
          cancelNote = `Pending run_command ${busyId} cancelled; the pane is free.\n`;
        }
      }

      let waitInfo = cancelNote;
      if (re || wait_idle_ms !== undefined) {
        const r = await waitScreen({ target, pattern: re, idleMs: wait_idle_ms, timeoutMs: timeout_ms, baseline });
        waitInfo = formatWait(r, []) + "\n";
      } else if (wait_ms > 0) {
        await sleep(wait_ms);
      }
      const screen = await tail(target, capture_lines);
      const sent = [
        typed !== undefined ? `text ${JSON.stringify(typed)}` : "",
        keyList.length ? `keys [${keyList.join(", ")}]` : "",
        pressEnter ? "Enter" : "no Enter",
      ].filter(Boolean).join(" + ");
      return `Sent to ${target}: ${sent}.\n${waitInfo}\nPane output (last ${screen.length} lines):\n${screen.join("\n")}`;
    })
);

// ---------------------------------------------------------------------------
// Creating
// ---------------------------------------------------------------------------

const PANE_FMT = "#{session_name}:#{window_index}.#{pane_index}";
const waitReadyDesc =
  "Wait until the new pane has drawn its prompt and gone quiet, so run_command can be used right away (default: true when no command is given)";

async function finishCreate(paneTarget: string, waitReadyFlag: boolean | undefined, command: string | undefined) {
  const shouldWait = waitReadyFlag ?? !command;
  if (!shouldWait) return "";
  if (!(await waitReady(paneTarget))) return " (shell did not settle within 15 s — check with capture_pane)";
  // Define the pwsh helper right away: it also re-enables Ctrl+C, so
  // send_keys ['C-c'] works in this pane even before the first run_command.
  const info = await paneInfo(paneTarget);
  const kind = detectShell(info.command);
  if (kind === "pwsh") {
    const key = helperKeyOf(info, kind);
    if (!helpersDefined.has(key)) {
      await sendLiteral(info.target, helperDefinition(kind)!);
      await sendKeyNames(info.target, ["Enter"]);
      helpersDefined.add(key);
      await waitScreen({ target: info.target, idleMs: 500, timeoutMs: 10000 });
      // If the line reached a shell that was still starting up, parts can get
      // lost and leave pwsh in a continuation prompt (>>). Revert it; the
      // helper is then defined again with the first run_command.
      const after = await captureLines(info.target, "visible");
      if ((after[after.length - 1] ?? "").trimStart().startsWith(">>")) {
        await sendKeyNames(info.target, ["Escape"]);
        helpersDefined.delete(key);
      }
    }
  }
  return " Shell is ready.";
}

server.registerTool(
  "new_session",
  {
    description: "Create a new detached tmux session. Returns its pane target. Fails if a session with that name already exists.",
    inputSchema: {
      name: z.string().optional().describe("Session name. Omit to let tmux auto-assign one."),
      cwd: z.string().optional().describe("Working directory for the session."),
      command: z.string().optional().describe("Program to run instead of the default shell. WARNING: executes in your shell."),
      wait_ready: z.boolean().optional().describe(waitReadyDesc),
    },
    annotations: { destructiveHint: false, openWorldHint: false },
  },
  ({ name, cwd, command, wait_ready }) =>
    run(async () => {
      if (name) validateTarget(name, "name");
      const args = ["new-session", "-d", "-P", "-F", "#{session_name}"];
      if (name) args.push("-s", name);
      if (cwd) args.push("-c", cwd);
      if (command) args.push(command);
      const sessionName = (await tmux(...args)) || name || "";
      const pane = (await tmux("display-message", "-p", "-t", sessionName, PANE_FMT)) || `${sessionName}:0.0`;
      return `Session '${sessionName}' created. Pane target: ${pane}.${await finishCreate(pane, wait_ready, command)}`;
    })
);

server.registerTool(
  "new_window",
  {
    description: "Create a new window in an existing tmux session. Returns its pane target.",
    inputSchema: {
      session: z.string().describe("Session name to create the window in."),
      name: z.string().optional().describe("Window name."),
      cwd: z.string().optional().describe("Working directory for the new window."),
      command: z.string().optional().describe("Program to run instead of the default shell. WARNING: executes in your shell."),
      wait_ready: z.boolean().optional().describe(waitReadyDesc),
    },
    annotations: { destructiveHint: false, openWorldHint: false },
  },
  ({ session, name, cwd, command, wait_ready }) =>
    run(async () => {
      validateTarget(session, "session");
      const args = ["new-window", "-t", session, "-d", "-P", "-F", "#{window_index}"];
      if (name) args.push("-n", name);
      if (cwd) args.push("-c", cwd);
      if (command) args.push(command);
      const idx = await tmux(...args);
      const pane = `${session}:${idx}.0`;
      return `Window '${name ?? idx}' created in session '${session}'. Pane target: ${pane}.${await finishCreate(pane, wait_ready, command)}`;
    })
);

server.registerTool(
  "split_pane",
  {
    description:
      "Split a tmux pane. 'horizontal' = side by side (left/right), 'vertical' = stacked (top/bottom). Returns the new pane's target.",
    inputSchema: {
      target: z.string().describe("Pane or window to split: 'session:window.pane'"),
      direction: z.enum(["horizontal", "vertical"]).optional().describe("Default: horizontal"),
      cwd: z.string().optional().describe("Working directory for the new pane."),
      command: z.string().optional().describe("Program to run instead of the default shell. WARNING: executes in your shell."),
      size: z.number().int().min(1).max(99).optional().describe("Size of the new pane as a percentage (e.g. 50)."),
      wait_ready: z.boolean().optional().describe(waitReadyDesc),
    },
    annotations: { destructiveHint: false, openWorldHint: false },
  },
  ({ target, direction = "horizontal", cwd, command, size, wait_ready }) =>
    run(async () => {
      validateTarget(target, "target");
      const args = ["split-window", "-t", target, "-d", "-P", "-F", PANE_FMT];
      args.push(direction === "vertical" ? "-v" : "-h");
      if (cwd) args.push("-c", cwd);
      if (size) args.push("-p", String(size));
      if (command) args.push(command);
      const pane = await tmux(...args);
      const where = pane ? ` New pane target: ${pane}.` : "";
      const ready = pane ? await finishCreate(pane, wait_ready, command) : "";
      return `Pane split ${direction}ly in '${target}'.${where}${ready}`;
    })
);

// ---------------------------------------------------------------------------
// Destroying / renaming
// ---------------------------------------------------------------------------

const destructive = { destructiveHint: true, openWorldHint: false } as const;
const confirmNote =
  "Destructive: confirm with the user first unless they asked for it or you created this yourself in the current task.";

server.registerTool(
  "kill_session",
  {
    description: `Kill a tmux session with all its windows and panes. ${confirmNote}`,
    inputSchema: { session: z.string().describe("Session name to kill.") },
    annotations: destructive,
  },
  ({ session }) =>
    run(async () => {
      validateTarget(session, "session");
      await tmux("kill-session", "-t", session);
      return `Session '${session}' killed.`;
    })
);

server.registerTool(
  "kill_window",
  {
    description: `Kill a tmux window and all its panes. Target: 'session:window'. ${confirmNote}`,
    inputSchema: { target: z.string().describe("Window target: 'session:window'") },
    annotations: destructive,
  },
  ({ target }) =>
    run(async () => {
      validateTarget(target, "target");
      await tmux("kill-window", "-t", target);
      return `Window '${target}' killed.`;
    })
);

server.registerTool(
  "kill_pane",
  {
    description: `Kill a tmux pane and its running process. Target: 'session:window.pane'. ${confirmNote}`,
    inputSchema: { target: z.string().describe("Pane target: 'session:window.pane'") },
    annotations: destructive,
  },
  ({ target }) =>
    run(async () => {
      validateTarget(target, "target");
      await tmux("kill-pane", "-t", target);
      return `Pane '${target}' killed.`;
    })
);

server.registerTool(
  "rename_session",
  {
    description: "Rename an existing tmux session.",
    inputSchema: {
      session: z.string().describe("Current session name."),
      new_name: z.string().describe("New session name."),
    },
    annotations: { destructiveHint: false, openWorldHint: false },
  },
  ({ session, new_name }) =>
    run(async () => {
      validateTarget(session, "session");
      validateTarget(new_name, "new_name");
      await tmux("rename-session", "-t", session, new_name);
      return `Session '${session}' renamed to '${new_name}'.`;
    })
);

server.registerTool(
  "rename_window",
  {
    description: "Rename a window. Target: 'session:window'.",
    inputSchema: {
      target: z.string().describe("Window target: 'session:window'"),
      new_name: z.string().describe("New window name."),
    },
    annotations: { destructiveHint: false, openWorldHint: false },
  },
  ({ target, new_name }) =>
    run(async () => {
      validateTarget(target, "target");
      validateTarget(new_name, "new_name");
      await tmux("rename-window", "-t", target, new_name);
      return `Window '${target}' renamed to '${new_name}'.`;
    })
);

server.registerTool(
  "get_config",
  {
    description:
      "Return the tmux-mcp configuration: tmux binary and version, this agent's own session, and whether all shell commands must be routed through tmux (alwaysUseTmux). If alwaysUseTmux is true, run shell commands with run_command in that session instead of direct Bash.",
    inputSchema: {},
    annotations: readOnly,
  },
  () => {
    const config = {
      tmuxAvailable,
      tmuxBin,
      tmuxVersion,
      defaultSession: AGENT_SESSION,
      ...(agentSessionError ? { sessionError: agentSessionError } : {}),
      alwaysUseTmux: ALWAYS_USE_TMUX,
      instructions:
        AGENT_SESSION
          ? `Run shell commands with run_command in session '${AGENT_SESSION}' (yours alone, created on the first tool call) instead of direct Bash. If it was killed, recreate it with new_session under exactly that name.`
          : "Standard mode — use tmux tools when the task needs a terminal session.",
    };
    return text(JSON.stringify(config, null, 2));
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);
