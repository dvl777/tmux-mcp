// End-to-end smoke test against a real tmux/psmux: `npm run build && npm test`.
// Creates a throwaway session 'mcp-smoke', exercises the tools over stdio MCP,
// then kills the session. Test another server file (e.g. the bundle):
//   node test/smoke.mjs dist/tmux-mcp.mjs
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fileURLToPath } from "url";
import { dirname, join, resolve } from "path";

const here = dirname(fileURLToPath(import.meta.url));
const serverFile = process.argv[2] ? resolve(process.argv[2]) : join(here, "..", "dist", "index.js");
const S = "mcp-smoke";
const S2 = "mcp-smoke2";
const isWin = process.platform === "win32";

const client = new Client({ name: "smoke", version: "0" });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [serverFile] }));
console.log(`server: ${serverFile} (${client.getServerVersion()?.name} ${client.getServerVersion()?.version})`);

let failed = 0;
async function call(name, args = {}) {
  const r = await client.callTool({ name, arguments: args });
  return r.content.map((c) => c.text).join("\n");
}
function check(label, cond, out) {
  if (cond) console.log(`ok   ${label}`);
  else {
    failed++;
    console.log(`FAIL ${label}\n---\n${out}\n---`);
  }
}
const field = (out, k) => (out.match(new RegExp(`^${k}: (.*)$`, "m")) ?? [])[1];
const outputOf = (out) => out.slice(out.indexOf("\n", out.indexOf("output (")) + 1);

try {
  await call("kill_session", { session: S }).catch(() => {});
  // psmux picks the shell from $SHELL when set (e.g. Git Bash), so be explicit.
  let out = await call("new_session", isWin ? { name: S, command: "pwsh", wait_ready: true } : { name: S });
  check("new_session waits for shell", /ready/.test(out), out);
  const P = `${S}:0.0`;

  // psmux numbers panes per session: the first pane of every session is %1.
  // A command busy in one session must not block the same pane of another.
  await call("kill_session", { session: S2 }).catch(() => {});
  await call("new_session", isWin ? { name: S2, command: "pwsh", wait_ready: true } : { name: S2 });
  out = await call("run_command", { target: `${S2}:0.0`, command: isWin ? "Start-Sleep 20" : "sleep 20", timeout_ms: 4000 });
  check("other session: long command running", field(out, "status") === "running", out);
  out = await call("run_command", { target: P, command: "echo other" });
  check("busy state is per pane across sessions", field(out, "status") === "completed" && outputOf(out).trim() === "other", out);
  await call("kill_session", { session: S2 });

  if (isWin) {
    out = await call("run_command", { target: P, command: '1..300 | % { "line $_" }' });
    const lines = outputOf(out).split("\n");
    check("run_command full output, exit 0", field(out, "exit_code") === "0" && lines.length === 300 && lines[299] === "line 300", out);

    out = await call("run_command", { target: P, command: 'cmd /c "exit 3"' });
    check("native exit code", field(out, "exit_code") === "3", out);

    out = await call("run_command", { target: P, command: "Get-Item nope-not-here-zz" });
    check("cmdlet error -> exit 1", field(out, "exit_code") === "1", out);

    out = await call("run_command", { target: P, command: "this is ( a syntax error" });
    check("syntax error -> exit 1, markers still found", field(out, "exit_code") === "1", out);

    out = await call("run_command", { target: P, command: "$v = 'it''s'" });
    out = await call("run_command", { target: P, command: "$v" });
    check("quotes + variables persist", outputOf(out).trim() === "it's", out);

    out = await call("run_command", { target: P, command: '"x" * 400' });
    check("soft-wrapped line re-joined", outputOf(out).trim().length === 400, out);

    out = await call("run_command", { target: P, command: "Start-Sleep 3; 'slept'", timeout_ms: 800 });
    const id = field(out, "id");
    check("timeout -> status running", field(out, "status") === "running", out);
    out = await call("wait_for", { target: P, command_id: id, timeout_ms: 10000 });
    check("wait_for command_id -> completed", field(out, "status") === "completed" && outputOf(out).trim() === "slept", out);

    out = await call("capture_pane", { target: P, mode: "last", lines: 10 });
    check("capture_pane returns exactly N lines", out.split("\n").length === 11, out);

    out = await call("send_keys", { target: P, text: "Enter", enter: false });
    out = await call("capture_pane", { target: P, mode: "last", lines: 1 });
    // (PSReadLine may draw a grey history prediction after the typed text)
    check("text is typed literally", /> Enter/.test(out), out);
    await call("send_keys", { target: P, keys: ["C-c"] });

    out = await call("send_keys", {
      target: P,
      text: "$n = Read-Host 'Your name'; \"Hello $n\"",
      wait_pattern: "Your name",
      timeout_ms: 10000,
    });
    check("send_keys wait_pattern", /status: matched/.test(out), out);
    out = await call("send_keys", { target: P, text: "Bob", wait_pattern: "^Hello Bob$", timeout_ms: 10000 });
    check("answer prompt, wait for reply", /status: matched/.test(out) && /\+ Enter\./.test(out), out);

    // old-schema mistake: text passed as keys -> loud error instead of a silent hang
    out = await call("send_keys", { target: P, keys: "Андрей" });
    check("text in keys is rejected with a hint", /not tmux key name/.test(out) && /text parameter/.test(out), out);
    out = await call("send_keys", { target: P, text: "$n = Read-Host 'Имя'; \"Привет $n\"", wait_pattern: "Имя", timeout_ms: 10000 });
    out = await call("send_keys", { target: P, text: "Андрей", wait_pattern: "^Привет Андрей$", timeout_ms: 10000 });
    check("cyrillic answer + default Enter", /status: matched/.test(out), out);

    out = await call("wait_for", { target: P, idle_ms: 500, timeout_ms: 5000 });
    check("wait_for idle", /status: idle/.test(out), out);

    await call("send_keys", { target: P, text: "ping -n 10 127.0.0.1", wait_ms: 700 });
    out = await call("run_command", { target: P, command: "echo hi" });
    check("refuses when pane is busy", /not a recognised shell/.test(out), out);
    await call("send_keys", { target: P, keys: ["C-c"] });
    await call("wait_for", { target: P, idle_ms: 800, timeout_ms: 5000 });

    // --- feedback round 2 ---
    out = await call("run_command", { target: P, command: "Get-Process -Id $PID | Select-Object Id, ProcessName" });
    check("implicit table output stays before END marker", /ProcessName/.test(outputOf(out)) && /pwsh/.test(outputOf(out)), out);

    out = await call("run_command", { target: P, command: "'short'" });
    const ms = Number(field(out, "total_ms"));
    console.log(`     (trivial command: total_ms=${ms})`);
    check("trivial command is fast (< 1500 ms)", ms < 1500, out);
    out = await call("capture_pane", { target: P, mode: "last", lines: 6 });
    const echo = out.split("\n").find((l) => l.includes("__mcp") && l.includes("'short'"));
    check("echoed command line is short", !!echo && echo.length < 80, out);

    out = await call("run_command", { target: P, command: "Start-Sleep 20; 'not reached'", timeout_ms: 1000 });
    const sid = field(out, "id");
    check("long command -> running", field(out, "status") === "running", out);
    out = await call("run_command", { target: P, command: "'second'" });
    check("busy pane refused with id", out.includes(`busy with command ${sid}`), out);
    out = await call("send_keys", { target: P, keys: ["C-c"] });
    out = await call("wait_for", { target: P, command_id: sid, timeout_ms: 8000 });
    check("pwsh Ctrl+C -> interrupted (with marker)", field(out, "status") === "interrupted" && field(out, "exit_code") !== undefined && Number(field(out, "waited_ms")) < Number(field(out, "total_ms")), out);
    out = await call("run_command", { target: P, command: "'after interrupt'" });
    check("pane usable after interrupt", outputOf(out).trim() === "after interrupt", out);

    // --- feedback round 3: half-typed input left in the prompt ---
    await call("send_keys", { target: P, text: '"part1"', enter: false });
    out = await call("run_command", { target: P, command: '"clean"' });
    check("half-typed input cleared, command runs", field(out, "status") === "completed" && outputOf(out).trim() === "clean" && /cleared half-typed input.*part1/.test(out), out);

    // --- feedback round 4: a program waiting for input (Read-Host started via send_keys) ---
    await call("send_keys", { target: P, text: '$q = Read-Host "Question"', wait_pattern: "Question", timeout_ms: 10000 });
    out = await call("run_command", { target: P, command: "'should not be typed'" });
    check("refused while a program waits for input, with force warning", /not at a shell prompt/.test(out) && /Question/.test(out) && /receives the command line as its answer/.test(out), out);
    await call("send_keys", { target: P, text: "answer", wait_idle_ms: 600 });
    out = await call("run_command", { target: P, command: "$q" });
    check("the program got the real answer", outputOf(out).trim() === "answer", out);

    // force=true: the line is eaten by Read-Host, then typed again at the shell prompt
    await call("send_keys", { target: P, text: '$q2 = Read-Host "Question2"', wait_pattern: "Question2", timeout_ms: 10000 });
    out = await call("run_command", { target: P, command: "'forced'", force: true, timeout_ms: 15000 });
    check("force: consumed line detected, retyped at prompt", field(out, "status") === "completed" && outputOf(out).trim() === "forced" && /consumed as input by a program/.test(out), out);

    // force=true while the program asks again right away: failed_to_start, pane released
    await call("send_keys", { target: P, text: '$a = Read-Host "Q1"; $b = Read-Host "Q2"', wait_pattern: "Q1", timeout_ms: 10000 });
    out = await call("run_command", { target: P, command: "'x'", force: true, timeout_ms: 15000 });
    check("force: next question -> failed_to_start", field(out, "status") === "failed_to_start" && /Q2/.test(out), out);
    await call("send_keys", { target: P, text: "b", wait_idle_ms: 600 });
    out = await call("run_command", { target: P, command: "'released'" });
    check("pane released after failed_to_start", outputOf(out).trim() === "released", out);

    // the cleared-input note is reported once, not again by wait_for
    await call("send_keys", { target: P, text: '"leftover"', enter: false });
    out = await call("run_command", { target: P, command: "Start-Sleep 2; 'slow'", timeout_ms: 500 });
    const cid = field(out, "id");
    const notedFirst = /cleared half-typed input/.test(out);
    out = await call("wait_for", { target: P, command_id: cid, timeout_ms: 10000 });
    check("cleared-input note only once", notedFirst && field(out, "status") === "completed" && !/cleared half-typed input/.test(out), out);

    // Ctrl+C cancels a queued command that has not started, and frees the pane
    out = await call("run_command", { target: P, command: "Start-Sleep 15; 'A done'", timeout_ms: 800 });
    const qa = field(out, "id");
    out = await call("run_command", { target: P, command: "'B ran'", queue: true, timeout_ms: 0 });
    const qb = field(out, "id");
    out = await call("send_keys", { target: P, keys: ["C-c"], wait_ms: 1500 });
    check("Ctrl+C cancels pending command", out.includes(`Pending run_command ${qb} cancelled`), out);
    out = await call("wait_for", { target: P, command_id: qb, timeout_ms: 3000 });
    check("cancelled command reports cancelled", field(out, "status") === "cancelled", out);
    out = await call("wait_for", { target: P, command_id: qa, timeout_ms: 5000 });
    check("running command reports interrupted", field(out, "status") === "interrupted", out);
    out = await call("run_command", { target: P, command: "'free again'" });
    check("pane free after cancel", outputOf(out).trim() === "free again", out);

    out = await call("run_command", { target: P, command: "Start-Sleep 2; 'first'", timeout_ms: 0 });
    out = await call("run_command", { target: P, command: "'queued'", queue: true, timeout_ms: 10000 });
    check("queue=true runs after the busy command", field(out, "status") === "completed" && outputOf(out).trim() === "queued", out);

    // nested pwsh: same pane, helper not defined in the inner shell -> auto re-define
    await call("send_keys", { target: P, text: "pwsh -NoLogo -NoProfile", wait_idle_ms: 1500, timeout_ms: 15000 });
    out = await call("run_command", { target: P, command: "'inner'" });
    check("helper re-defined in nested shell", field(out, "status") === "completed" && outputOf(out).trim() === "inner", out);
    await call("send_keys", { target: P, text: "exit", wait_idle_ms: 800 });

    out = await call("new_window", { session: S, name: "c", command: "cmd.exe", wait_ready: true });
    out = await call("run_command", { target: `${S}:c`, command: "dir nonexist_zz" });
    check("cmd: exit code", field(out, "exit_code") === "1", out);
    out = await call("run_command", { target: `${S}:c`, command: 'echo hi "a&b"' });
    check("cmd: output", outputOf(out).trim() === 'hi "a&b"', out);
  }

  out = await call("new_window", { session: S, name: "b", command: "bash", wait_ready: true });
  out = await call("run_command", { target: `${S}:b`, command: `echo "it's"; cd /; false` });
  check("bash: quoting + exit code", field(out, "exit_code") === "1" && outputOf(out).trim() === "it's", out);
  out = await call("run_command", { target: `${S}:b`, command: "pwd" });
  check("bash: cd persists", /^(\/|[A-Z]:\/)$/.test(outputOf(out).trim()), out);
  // A single program: Git Bash under ConPTY does not always abort a compound
  // command (loop, `a; b`) on Ctrl+C, only the program in front, so the
  // test uses one long sleep. Depending on how MSYS delivers it, bash either
  // drops the line (no END marker -> prompt fallback: interrupted) or lets
  // the wrapper finish with sleep's non-zero status (completed, exit != 0).
  out = await call("run_command", { target: `${S}:b`, command: "sleep 20", timeout_ms: 1000 });
  const bid = field(out, "id");
  await call("send_keys", { target: `${S}:b`, keys: ["C-c"] });
  out = await call("wait_for", { target: `${S}:b`, command_id: bid, timeout_ms: 8000 });
  const bst = field(out, "status");
  check(
    "bash: Ctrl+C stops the command and is reported",
    (bst === "interrupted" || (bst === "completed" && field(out, "exit_code") !== "0")) && Number(field(out, "total_ms")) < 10000,
    out
  );
  out = await call("run_command", { target: `${S}:b`, command: "echo after" });
  check("bash: usable after interrupt", outputOf(out).trim() === "after", out);

  // output without a final newline: the END marker is glued to it
  out = await call("run_command", { target: `${S}:b`, command: "printf 'a\\nhi'", timeout_ms: 5000 });
  check("bash: output without final newline", field(out, "status") === "completed" && outputOf(out) === "a\nhi", out);

  // half-typed input in bash
  await call("send_keys", { target: `${S}:b`, text: "echo part1", enter: false });
  out = await call("run_command", { target: `${S}:b`, command: "echo clean" });
  check("bash: half-typed input cleared", outputOf(out).trim() === "clean" && /cleared half-typed input/.test(out), out);

  // nested bash (as after `su -` behind ssh): __mcp is unknown there ->
  // "command not found" is recognised, the helper defined again, the command retyped
  await call("send_keys", { target: `${S}:b`, text: "bash --norc", wait_idle_ms: 1000, timeout_ms: 10000 });
  out = await call("run_command", { target: `${S}:b`, command: "echo inner", timeout_ms: 10000 });
  check("bash: helper re-defined after command not found", field(out, "status") === "completed" && outputOf(out).trim() === "inner" && /did not know the __mcp helper/.test(out), out);
  await call("send_keys", { target: `${S}:b`, text: "exit", wait_idle_ms: 800 });

  // an alias shadowing the helper makes the shell reject every attempt -> failed_to_start, pane released
  out = await call("run_command", { target: `${S}:b`, command: "alias __mcp='echo broken #'" });
  out = await call("run_command", { target: `${S}:b`, command: "echo hi", timeout_ms: 10000 });
  check("bash: failed_to_start with screen tail", field(out, "status") === "failed_to_start" && /broken/.test(out), out);
  await call("send_keys", { target: `${S}:b`, text: "unalias __mcp", wait_idle_ms: 800 });
  out = await call("run_command", { target: `${S}:b`, command: "echo recovered" });
  check("bash: pane not left busy after failed_to_start", outputOf(out).trim() === "recovered", out);

  out = await call("list_panes", { target: S });
  check("list_panes has targets", out.includes(`"target": "${S}:0.0"`), out);

  // TMUX_MCP_ALWAYS_USE: every server process owns a session, created by its first tool call
  const agents = [];
  try {
    for (const name of ["a", "b"]) {
      const c = new Client({ name, version: "0" });
      await c.connect(new StdioClientTransport({
        command: process.execPath,
        args: [serverFile],
        env: { ...process.env, TMUX_MCP_ALWAYS_USE: "true", TMUX_MCP_DEFAULT_SESSION: "mcp smoke" },
      }));
      const ask = async (tool, args = {}) =>
        (await c.callTool({ name: tool, arguments: args })).content.map((x) => x.text).join("\n");
      agents.push({ c, ask, session: JSON.parse(await ask("get_config")).defaultSession });
    }
    const [a, b] = agents;
    check("agent sessions: prefixed and distinct", agents.every((x) => /^mcp_smoke-[\w-]+-\d+/.test(x.session)) && a.session !== b.session, `${a.session} ${b.session}`);
    check("agent session name is in the instructions", a.c.getInstructions()?.includes(`'${a.session}'`), a.c.getInstructions());
    out = await call("list_sessions");
    check("agent session is not created before it is needed", !out.includes(a.session) && !out.includes(b.session), out);
    // two calls at once on each agent: the session must be created only once, before both
    const outs = await Promise.all(agents.flatMap((x, i) => [
      x.ask("run_command", { target: x.session, command: `echo agent${i}`, timeout_ms: 20000 }),
      x.ask("list_panes", { target: x.session }),
    ]));
    check("agents run in parallel in their own sessions", [0, 1].every((i) => field(outs[i * 2], "status") === "completed" && outputOf(outs[i * 2]).trim() === `agent${i}`), outs.join("\n"));
    check("concurrent first calls see the session", [0, 1].every((i) => outs[i * 2 + 1].includes(`"${agents[i].session}:`)), outs.join("\n"));
  } finally {
    for (const { c, session } of agents) {
      await call("kill_session", { session });
      await c.close();
    }
  }
} finally {
  await call("kill_session", { session: S2 }).catch(() => {});
  console.log(await call("kill_session", { session: S }));
  await client.close();
}
console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
process.exit(failed ? 1 : 0);
