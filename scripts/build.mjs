// Builds the CLI (one file, no runtime dependencies) and the VS Code extension bundle.
import * as esbuild from "esbuild";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
const watch = process.argv.includes("--watch");
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));

const common = {
  bundle: true,
  platform: "node",
  target: "node18",
  format: "cjs",
  sourcemap: false,
  minify: false,
  legalComments: "none",
  define: { __CTRLWHY_VERSION__: JSON.stringify(pkg.version) },
  loader: { ".html": "text", ".css": "text", ".md": "text", ".b64": "text" },
  logLevel: "info",
};

const builds = [
  { ...common, entryPoints: [path.join(root, "src/cli.ts")], outfile: path.join(root, "dist/cli.js"), banner: { js: "#!/usr/bin/env node" } },
  { ...common, entryPoints: [path.join(root, "src/lib.ts")], outfile: path.join(root, "dist/lib.js") },
  // Loaded into the app that is being recorded or replayed. It has to be a file of its own.
  { ...common, entryPoints: [path.join(root, "src/replay/hook.ts")], outfile: path.join(root, "dist/hook.js") },
];
if (fs.existsSync(path.join(root, "src/vscode/extension.ts"))) {
  builds.push({ ...common, entryPoints: [path.join(root, "src/vscode/extension.ts")], outfile: path.join(root, "vscode/dist/extension.js"), external: ["vscode"] });
}

for (const b of builds) {
  if (watch) (await esbuild.context(b)).watch();
  else await esbuild.build(b);
}
// Type declarations for people who import the package.
if (!watch) {
  fs.rmSync(path.join(root, "dist/types"), { recursive: true, force: true });
  execFileSync(process.execPath, [path.join(root, "node_modules/typescript/bin/tsc"), "-p", path.join(root, "tsconfig.types.json")], { stdio: "inherit" });
}
// The extension ships its own copy of the CLI, which it runs as the MCP server and as Claude Code hooks.
if (fs.existsSync(path.join(root, "vscode"))) {
  fs.mkdirSync(path.join(root, "vscode/dist"), { recursive: true });
  fs.copyFileSync(path.join(root, "dist/cli.js"), path.join(root, "vscode/dist/cli.js"));
  fs.copyFileSync(path.join(root, "dist/hook.js"), path.join(root, "vscode/dist/hook.js"));
}
