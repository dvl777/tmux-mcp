import { captureLines, paneInfo, sleep } from "./tmux.js";

export const POLL_MS = 250;

/**
 * A snapshot of the pane taken before something happens, used to tell output
 * that appeared afterwards from what was already on screen.
 */
export interface Baseline {
  lines: string[];
}

export async function takeBaseline(target: string): Promise<Baseline> {
  return { lines: await captureLines(target, "all") };
}

/**
 * Lines that appeared after the baseline. The last few baseline lines serve as
 * an anchor: once tmux history is full, old lines drop off the top and indexes
 * shift, so the anchor is searched for backwards from its old position. The
 * last anchor line is matched as a prefix, because it is usually the prompt the
 * command was just typed into. If the anchor is gone (screen cleared, full
 * screen app), the whole current capture counts as new.
 */
export function newSince(base: Baseline, now: string[]): string[] {
  const b = base.lines;
  if (!b.length) return now;
  const k = Math.min(3, b.length);
  const anchor = b.slice(b.length - k);
  const last = anchor[k - 1];
  for (let i = Math.min(b.length - 1, now.length - 1); i >= k - 1; i--) {
    if (!now[i].startsWith(last)) continue;
    let ok = true;
    for (let j = 0; j < k - 1; j++) {
      if (now[i - (k - 1) + j] !== anchor[j]) { ok = false; break; }
    }
    if (ok) return now.slice(i + 1);
  }
  return now;
}

export interface WaitOptions {
  target: string;
  pattern?: RegExp;
  idleMs?: number;
  timeoutMs: number;
  /** Match the pattern only against output that appeared after this snapshot. */
  baseline?: Baseline;
}

export interface WaitResult {
  status: "matched" | "idle" | "timeout";
  elapsedMs: number;
  match?: string;
  matchLine?: string;
}

/** Poll the pane until the pattern shows up, the screen goes quiet, or the timeout hits. */
export async function waitScreen(o: WaitOptions): Promise<WaitResult> {
  const start = Date.now();
  let lastSig = "";
  let lastChange = start;
  for (;;) {
    const now = Date.now();
    if (o.pattern) {
      const region = o.baseline
        ? newSince(o.baseline, await captureLines(o.target, "all"))
        : await captureLines(o.target, "visible");
      const m = matchLines(o.pattern, region);
      if (m) return { status: "matched", elapsedMs: Date.now() - start, ...m };
    }
    if (o.idleMs !== undefined) {
      const [screen, info] = await Promise.all([captureLines(o.target, "visible"), paneInfo(o.target)]);
      const sig = `${info.historySize}|${info.cursorX}|${info.cursorY}|${screen.join("\n")}`;
      if (sig !== lastSig) {
        lastSig = sig;
        lastChange = now;
      } else if (now - lastChange >= o.idleMs) {
        return { status: "idle", elapsedMs: Date.now() - start };
      }
    }
    if (Date.now() - start >= o.timeoutMs) return { status: "timeout", elapsedMs: Date.now() - start };
    await sleep(POLL_MS);
  }
}

function matchLines(re: RegExp, lines: string[]): { match: string; matchLine: string } | null {
  // Search bottom-up so the most recent occurrence wins.
  for (let i = lines.length - 1; i >= 0; i--) {
    re.lastIndex = 0;
    const m = re.exec(lines[i]);
    if (m) return { match: m[0], matchLine: lines[i] };
  }
  return null;
}

/** Wait until a freshly created pane shows something and goes quiet (shell prompt drawn). */
export async function waitReady(target: string, timeoutMs = 15000): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const lines = await captureLines(target, "visible");
    if (lines.some((l) => l.trim() !== "")) {
      const r = await waitScreen({ target, idleMs: 400, timeoutMs: Math.max(500, timeoutMs - (Date.now() - start)) });
      return r.status === "idle";
    }
    await sleep(POLL_MS);
  }
  return false;
}
