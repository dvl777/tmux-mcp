// Optional single-file build: `npm run bundle` -> dist/tmux-mcp.mjs
// Self-contained (SDK and zod included); run with `node tmux-mcp.mjs`, no node_modules needed.
import { build } from "esbuild";
import { readFileSync } from "fs";

const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

await build({
  entryPoints: ["src/index.ts"],
  outfile: "dist/tmux-mcp.mjs",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node18",
  minify: process.argv.includes("--minify"),
  legalComments: "eof",
  define: { __TMUX_MCP_VERSION__: JSON.stringify(version) },
  // CommonJS dependencies call require() for Node built-ins; ESM output has
  // no require, so provide one.
  banner: {
    js: 'import { createRequire as __tmuxMcpCreateRequire } from "module"; const require = __tmuxMcpCreateRequire(import.meta.url);',
  },
  logLevel: "info",
});
