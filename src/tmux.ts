import { execFile } from "child_process";
import { promisify } from "util";

const execFileAsync = promisify(execFile);

const EXEC_OPTS = {
  encoding: "utf8" as const,
  // Without this every tmux call flashes a console window on Windows when the
  // MCP host has no console of its own.
  windowsHide: true,
  maxBuffer: 64 * 1024 * 1024,
};

/** Binary to run. TMUX_MCP_BIN overrides; otherwise `tmux`, falling back to `psmux`. */
export let tmuxBin = process.env.TMUX_MCP_BIN ?? "tmux";
export let tmuxVersion: string | null = null;

export async function detectTmux(): Promise<boolean> {
  const candidates = process.env.TMUX_MCP_BIN ? [process.env.TMUX_MCP_BIN] : ["tmux", "psmux"];
  for (const bin of candidates) {
    try {
      const { stdout } = await execFileAsync(bin, ["-V"], EXEC_OPTS);
      tmuxBin = bin;
      tmuxVersion = stdout.trim();
      return true;
    } catch {
      /* try next */
    }
  }
  return false;
}

/** Run tmux and return raw stdout. */
export async function tmuxRaw(...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(tmuxBin, args, EXEC_OPTS);
  return stdout;
}

/** Run tmux and return trimmed stdout. */
export async function tmux(...args: string[]): Promise<string> {
  return (await tmuxRaw(...args)).trim();
}

export function validateTarget(value: string, label = "target"): void {
  if (value.startsWith("-")) {
    throw new Error(`Invalid ${label} '${value}': must not start with '-'`);
  }
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Pane state
// ---------------------------------------------------------------------------

export interface PaneInfo {
  target: string; // resolved 'session:window.pane'
  historySize: number;
  historyLimit: number;
  cursorX: number;
  cursorY: number;
  width: number;
  height: number;
  command: string; // foreground process, e.g. pwsh, cmd, bash, node, PING
  inMode: boolean; // copy mode etc.
  alternateOn: boolean; // full-screen app (vim, less, htop)
  paneId: string; // '%3'; unique per server in tmux, but only per session in psmux
  panePid: string; // pid of the pane's first process (changes if respawned)
  /**
   * Key for per-pane state: session_id + pane_id ('$17%1'). psmux numbers
   * panes per session, so the first pane of every session is the same '%1';
   * session_id is unique and, unlike the name, survives a rename.
   */
  paneKey: string;
}

const INFO_FORMAT = [
  "#{session_name}:#{window_index}.#{pane_index}",
  "#{history_size}",
  "#{history_limit}",
  "#{cursor_x}",
  "#{cursor_y}",
  "#{pane_width}",
  "#{pane_height}",
  "#{pane_current_command}",
  "#{pane_in_mode}",
  "#{alternate_on}",
  "#{pane_id}",
  "#{pane_pid}",
  "#{session_id}",
].join("\t");

export async function paneInfo(target: string): Promise<PaneInfo> {
  const raw = await tmux("display-message", "-p", "-t", target, INFO_FORMAT);
  const f = raw.split("\t");
  const num = (s: string | undefined) => {
    const n = Number(s);
    return Number.isFinite(n) ? n : 0;
  };
  return {
    target: f[0] ?? target,
    historySize: num(f[1]),
    historyLimit: num(f[2]),
    cursorX: num(f[3]),
    cursorY: num(f[4]),
    width: num(f[5]),
    height: num(f[6]),
    command: f[7] ?? "",
    inMode: f[8] === "1",
    alternateOn: f[9] === "1",
    paneId: f[10] ?? "",
    panePid: f[11] ?? "",
    paneKey: `${f[12] ?? ""}${f[10] ?? ""}`,
  };
}

// ---------------------------------------------------------------------------
// Capture
// ---------------------------------------------------------------------------

/**
 * Capture pane text as lines, right-trimmed, with trailing empty lines removed.
 * `all` = whole scrollback + screen, `visible` = screen only.
 *
 * Note: `-S -N` in tmux means "N history lines PLUS the whole screen", which is
 * why the upstream server returned an unpredictable number of lines. We always
 * capture everything and slice in JS instead.
 */
export async function captureLines(target: string, scope: "all" | "visible"): Promise<string[]> {
  const args = ["capture-pane", "-p", "-J", "-t", target];
  if (scope === "all") args.push("-S", "-");
  const raw = await tmuxRaw(...args);
  const lines = raw.split(/\r?\n/).map((l) => l.trimEnd());
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** Display width of a string in terminal cells (CJK / emoji count as 2). */
export function cellWidth(s: string): number {
  let w = 0;
  for (const ch of s) {
    const cp = ch.codePointAt(0)!;
    if (cp < 0x20) continue;
    if (
      (cp >= 0x1100 && cp <= 0x115f) ||
      (cp >= 0x2e80 && cp <= 0xa4cf) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe30 && cp <= 0xfe4f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x1f300 && cp <= 0x1faff) ||
      (cp >= 0x20000 && cp <= 0x3fffd)
    ) w += 2;
    else w += 1;
  }
  return w;
}

/**
 * Re-join lines that the terminal soft-wrapped at the pane width.
 * Real tmux does this itself with `capture-pane -J`, but psmux (ConPTY) loses
 * the wrap flag, so a line that fills the pane exactly is assumed to continue
 * on the next one. A genuine line of exactly pane width is joined by mistake —
 * rare, and harmless for reading output.
 */
export function unwrapLines(lines: string[], width: number): string[] {
  if (width <= 0) return lines;
  const out: string[] = [];
  let cur: string | null = null;
  for (const line of lines) {
    cur = cur === null ? line : cur + line;
    if (cellWidth(line) < width) {
      out.push(cur);
      cur = null;
    }
  }
  if (cur !== null) out.push(cur);
  return out;
}

// ---------------------------------------------------------------------------
// Sending input
// ---------------------------------------------------------------------------

/** Type text literally (`send-keys -l`), so 'Enter' or 'C-c' are typed, not pressed. */
export async function sendLiteral(target: string, textToType: string): Promise<void> {
  if (textToType === "") return;
  await tmuxRaw("send-keys", "-t", target, "-l", "--", textToType);
}

const KEY_NAMES = new Set(
  [
    "Enter", "Escape", "Tab", "BTab", "Space", "BSpace",
    "Up", "Down", "Left", "Right", "Home", "End",
    "PageUp", "PgUp", "PPage", "PageDown", "PgDn", "NPage",
    "Insert", "IC", "Delete", "DC",
    "KPEnter", "KP/", "KP*", "KP-", "KP+", "KP.",
    ...Array.from({ length: 20 }, (_, i) => `F${i + 1}`),
    ...Array.from({ length: 10 }, (_, i) => `KP${i}`),
  ].map((k) => k.toLowerCase())
);

/**
 * Whether `k` is a tmux key name: a named key or a single character,
 * optionally with C- / M- / S- modifiers ('C-c', 'M-Left', 'S-F5'), or ^X.
 * Anything else would be typed by tmux as literal text.
 */
export function isKeyName(k: string): boolean {
  if (/^\^.$/u.test(k)) return true;
  const base = k.replace(/^(?:[CMS]-)+(?=.)/i, "");
  if ([...base].length === 1) return true;
  return KEY_NAMES.has(base.toLowerCase());
}

/**
 * Press keys given in tmux key notation ('Enter', 'C-c', 'Up', 'Escape', 'F5', ...).
 *
 * C-c is sent as a raw ETX byte instead of the key name. In psmux the C-c key
 * stops native programs at best, never PowerShell cmdlets (Start-Sleep,
 * loops); a raw 0x03 through ConPTY interrupts both, provided Ctrl+C handling
 * is enabled in the pane (see the pwsh helper in shells.ts). Real tmux sends
 * 0x03 for C-c anyway, so this is equivalent there.
 */
export async function sendKeyNames(target: string, keys: string[]): Promise<void> {
  let batch: string[] = [];
  const flush = async () => {
    if (batch.length) await tmuxRaw("send-keys", "-t", target, ...batch);
    batch = [];
  };
  for (const k of keys) {
    if (/^(C-c|\^c)$/i.test(k)) {
      await flush();
      await tmuxRaw("send-keys", "-t", target, "-l", "\x03");
    } else batch.push(k);
  }
  await flush();
}
