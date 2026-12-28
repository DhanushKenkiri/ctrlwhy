// Makes src/replay/demo/recording.json again: starts the shop of `ctrlwhy demo` next to a real Postgres and records it.
// Needs a Postgres on PGHOST:PGPORT where the user "shop" may connect to the database "shop" without a password.
// usage: node scripts/record-demo.mjs   (after npm run build)
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as esbuild from "esbuild";

const root = path.resolve(import.meta.dirname, "..");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shop-"));
const built = path.join(dir, "shop.cjs");
await esbuild.build({ entryPoints: [path.join(root, "src/replay/demo/shop.ts")], bundle: true, platform: "node", format: "cjs", outfile: built });
const { HISTORY } = (await import(`file://${built}`)).default;
for (const s of HISTORY.slice(0, HISTORY.findIndex((x) => x.recorded))) for (const [f, text] of Object.entries(s.files)) fs.writeFileSync(path.join(dir, f), text);
fs.rmSync(built);
fs.writeFileSync(path.join(dir, "traffic.mjs"), `
const at = "http://localhost:3000", json = { "content-type": "application/json" };
const order = (items) => fetch(at + "/orders", { method: "POST", headers: json, body: JSON.stringify({ items }) }).then((r) => r.json());
await fetch(at + "/products?limit=2");
const a = await order([{ id: 3, qty: 1 }]);
await fetch(at + "/orders?id=" + a.id);
await order([{ id: 1, qty: 2 }, { id: 3, qty: 1 }]);
await fetch(at + "/orders?id=00000000-0000-4000-8000-000000000000");
`);
execFileSync(process.execPath, [path.join(root, "dist/cli.js"), "record", "--with", "node traffic.mjs", "node", "server.js"], { cwd: dir, stdio: "inherit" });
const files = {};
const from = path.join(dir, ".ctrlwhy");
for (const f of fs.readdirSync(from, { recursive: true }).map(String).sort()) if (fs.statSync(path.join(from, f)).isFile()) files[f.replace(/\\/g, "/")] = fs.readFileSync(path.join(from, f), "utf8");
fs.writeFileSync(path.join(root, "src/replay/demo/recording.json"), JSON.stringify(files, null, 1) + "\n");
fs.rmSync(dir, { recursive: true, force: true });
