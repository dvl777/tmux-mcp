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

    out = await call("send_keys", { target: P, keys: "Enter", enter: false });
    out = await call("capture_pane", { target: P, mode: "last", lines: 1 });
    // (PSReadLine may draw a grey history prediction after the typed text)
    check("string keys typed literally", /> Enter/.test(out), out);
    await call("send_keys", { target: P, keys: ["C-c"] });

    out = await call("send_keys", {
      target: P,
      keys: "$n = Read-Host 'Your name'; \"Hello $n\"",
      wait_pattern: "Your name",
      timeout_ms: 10000,
    });
    check("send_keys wait_pattern", /status: matched/.test(out), out);
    out = await call("send_keys", { target: P, keys: "Bob", wait_pattern: "^Hello Bob$", timeout_ms: 10000 });
    check("answer prompt, wait for reply", /status: matched/.test(out), out);

    out = await call("wait_for", { target: P, idle_ms: 500, timeout_ms: 5000 });
    check("wait_for idle", /status: idle/.test(out), out);

    await call("send_keys", { target: P, keys: "ping -n 10 127.0.0.1", wait_ms: 700 });
    out = await call("run_command", { target: P, command: "echo hi" });
    check("refuses when pane is busy", /not a recognised shell/.test(out), out);
    await call("send_keys", { target: P, keys: ["C-c"] });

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

  out = await call("list_panes", { target: S });
  check("list_panes has targets", out.includes(`"target": "${S}:0.0"`), out);
} finally {
  console.log(await call("kill_session", { session: S }));
  await client.close();
}
console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
process.exit(failed ? 1 : 0);
