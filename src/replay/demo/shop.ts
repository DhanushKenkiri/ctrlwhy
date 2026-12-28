// The shop of `ctrlwhy demo`: small enough to read, with a history like any other. Nothing to install, so it brings its
// own few lines to talk to Postgres.

export const db = `// Just enough of the Postgres protocol for this shop, so there is nothing to install.
const net = require("node:net");
const int = (n) => { const b = Buffer.alloc(4); b.writeInt32BE(n); return b; };
const short = (n) => { const b = Buffer.alloc(2); b.writeInt16BE(n); return b; };
const text = (s) => Buffer.from(s + "\\0");
const message = (type, ...parts) => { const b = Buffer.concat(parts); return Buffer.concat([Buffer.from(type), int(b.length + 4), b]); };

exports.query = (sql, values = []) => new Promise((resolve, reject) => {
  const socket = net.connect(Number(process.env.PGPORT || 5432), process.env.PGHOST || "127.0.0.1");
  const rows = [];
  let names = [], left = Buffer.alloc(0), asked = false, failed;
  socket.on("connect", () => {
    const hello = Buffer.concat([int(196608), text("user"), text("shop"), text("database"), text("shop"), Buffer.from([0])]);
    socket.write(Buffer.concat([int(hello.length + 4), hello]));
  });
  socket.on("data", (d) => {
    left = Buffer.concat([left, d]);
    while (left.length > 4 && left.length > left.readInt32BE(1)) {
      const type = String.fromCharCode(left[0]), end = 1 + left.readInt32BE(1), b = left.subarray(5, end);
      left = left.subarray(end);
      if (type === "T") for (let i = 0, at = 2; i < b.readInt16BE(0); i++) { const z = b.indexOf(0, at); names.push(b.toString("utf8", at, z)); at = z + 19; }
      if (type === "D") { const row = {}; let at = 2; for (const n of names) { const size = b.readInt32BE(at); at += 4; row[n] = size < 0 ? null : b.toString("utf8", at, at + size); at += Math.max(size, 0); } rows.push(row); }
      if (type === "E") failed = new Error(b.toString("utf8").split("\\0").find((x) => x[0] === "M").slice(1));
      if (type !== "Z") continue;
      if (asked) { socket.end(); if (failed) reject(failed); else resolve(rows); return; }
      asked = true;
      const given = values.map((v) => Buffer.from(String(v)));
      socket.write(Buffer.concat([
        message("P", text(""), text(sql), short(0)),
        message("B", text(""), text(""), short(0), short(given.length), ...given.flatMap((v) => [int(v.length), v]), short(0)),
        message("D", Buffer.from("P"), text("")), message("E", text(""), int(0)), message("S"),
      ]));
    }
  });
  socket.on("error", reject);
});
`;

const server = `const http = require("node:http");
const { randomUUID } = require("node:crypto");
const { query } = require("./db");
const { round } = require("./money");

const TAX = 1.0825;

const routes = {
  "GET /products": async (req, url) => {
    const rows = await query("SELECT id, name, price FROM products ORDER BY id LIMIT $1", [url.searchParams.get("limit") || 10]);
    return [200, rows.map((p) => ({ id: Number(p.id), name: p.name, price: Number(p.price) }))];
  },

  "POST /orders": async (req) => {
    const { items } = JSON.parse(await body(req));
    const rows = await query("SELECT id, price FROM products WHERE id = ANY($1)", ["{" + items.map((i) => i.id) + "}"]);
    const price = new Map(rows.map((r) => [Number(r.id), Number(r.price)]));
    const sum = items.reduce((s, i) => s + price.get(i.id) * i.qty, 0);
    const order = { id: randomUUID(), total: round(sum * TAX), createdAt: new Date().toISOString() };
    await query("INSERT INTO orders (id, total, created_at) VALUES ($1, $2, $3)", [order.id, order.total, order.createdAt]);
    return [201, order];
  },

  "GET /orders": async (req, url) => {
    const [order] = await query("SELECT id, total, created_at FROM orders WHERE id = $1", [url.searchParams.get("id")]);
    return order ? [200, order] : [404, { error: "No such order" }];
  },
};

async function body(req) {
  let text = "";
  for await (const chunk of req) text += chunk;
  return text;
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const route = routes[req.method + " " + url.pathname];
  const [status, answer] = route ? await route(req, url).catch((e) => [500, { error: e.message }]) : [404, { error: "Not found" }];
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(answer));
}).listen(process.env.PORT || 3000, () => console.log("shop on " + (process.env.PORT || 3000)));
`;

const swap = (s: string, a: string, b: string): string => { if (!s.includes(a)) throw new Error(`demo: ${a}`); return s.replace(a, b); };
const s0 = swap(server, `total: round(sum * TAX), `, `total: round(sum * TAX), currency: "EUR", `);
const s1 = swap(s0, `currency: "EUR", `, `currency: "EUR", items: items.reduce((s, i) => s + i.qty, 0), `);
const s2 = swap(s1, `"shop on "`, `"The shop is listening on "`);
const s3 = swap(s2, `async function body(req) {
  let text = "";
  for await (const chunk of req) text += chunk;`, `async function body(req) {
  let text = "";
  for await (const chunk of req) {
    text += chunk;
    if (text.length > 200_000) throw new Error("That is a very large order");
  }`);
const s4 = swap(s3, `  const url = new URL(req.url, "http://localhost");`, `  const url = new URL(req.url, "http://localhost");
  if (url.pathname === "/health") { res.end("ok"); return; }`);
const s5 = swap(s4, `url.searchParams.get("limit") || 10`, `Math.min(Number(url.searchParams.get("limit") || 20), 100)`);

const money1 = `exports.round = (n) => Math.trunc(n * 100) / 100;
`;
const money2 = `// Money is kept in euros with two decimals.
exports.round = (n) => {
  const cents = Math.round(n * 100);
  return cents / 100;
};

exports.format = (n) => {
  const s = n.toFixed(2);
  return "€" + s;
};
`;
const money3 = `// Money is kept in euros with two decimals.
exports.round = (n) => Math.floor(n * 100) / 100;
exports.format = (n) => "€" + n.toFixed(2);
exports.isFree = (n) => n === 0;
`;

/** RECORDED is where the recording goes in: Ann made it right after that commit. */
export interface Step { who: "Ann" | "Sam" | "Mia"; days: number; message: string; files: Record<string, string>; recorded?: boolean }

export const HISTORY: Step[] = [
  { who: "Ann", days: 260, message: "A small shop: products and orders", files: { "server.js": server, "db.js": db, "money.js": money1, "package.json": `{ "name": "shop", "private": true, "scripts": { "start": "node server.js" } }\n` } },
  { who: "Ann", days: 240, message: "Round order totals to the nearest cent\n\nTruncating was one cent short on some orders, and the payment provider rejects an order when its total and ours differ.", files: { "money.js": money2 } },
  { who: "Mia", days: 215, message: "Say which currency a total is in\n\nThe phone app had to guess, and showed dollars to everybody.", files: { "server.js": s0 } },
  { who: "Sam", days: 200, message: "Add a readme", files: { "README.md": "# Shop\n" } },
  { who: "Sam", days: 95, message: "Count the items of an order", files: { "server.js": s1 } },
  { who: "Ann", days: 30, message: "Record the main requests", files: {}, recorded: true },
  { who: "Sam", days: 28, message: "Say what the port is for", files: { "server.js": s2 } },
  { who: "Sam", days: 27, message: "Explain how to start it", files: { "README.md": "# Shop\n\nStart it with npm start.\n" } },
  { who: "Ann", days: 25, message: "Add an email check for the sign-up page", files: { "validate.js": "exports.isEmail = (s) => /^[^@\\s]+@[^@\\s]+$/.test(s);\n" } },
  { who: "Mia", days: 22, message: "Limit how large an order may be", files: { "server.js": s3 } },
  { who: "Sam", days: 16, message: "Simplify the money helpers", files: { "money.js": money3 } },
  { who: "Mia", days: 12, message: "Add a health check", files: { "server.js": s4 } },
  { who: "Ann", days: 9, message: "Slugs for product pages", files: { "slug.js": "exports.slug = (s) => s.toLowerCase().replace(/\\W+/g, \"-\");\n" } },
  { who: "Mia", days: 3, message: "Show 20 products on a page", files: { "server.js": s5 } },
  { who: "Ann", days: 1, message: "Refuse very long email addresses", files: { "validate.js": "exports.isEmail = (s) => s.length < 255 && /^[^@\\s]+@[^@\\s]+$/.test(s);\n" } },
];
