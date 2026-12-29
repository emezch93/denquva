import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { webcrypto } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

const root = new URL("../", import.meta.url);
const read = (p) => fs.readFile(new URL(p, root), "utf8");
const workerSrc = await read("server/worker.js");
const worker = (await import(new URL("server/worker.js", root))).default;

// ---- D1 like wrapper over node:sqlite ----
const sqlite = new DatabaseSync(":memory:");
sqlite.exec("PRAGMA foreign_keys = OFF");
const norm = (a) => a.map((v) => (v === undefined ? null : typeof v === "boolean" ? (v ? 1 : 0) : v));
class Stmt {
  constructor(sql, args = []) { this.sql = sql; this.args = args; }
  bind(...a) { return new Stmt(this.sql, norm(a)); }
  async first() { return sqlite.prepare(this.sql).get(...this.args) ?? null; }
  async all() { return { results: sqlite.prepare(this.sql).all(...this.args), success: true }; }
  async raw() { return sqlite.prepare(this.sql).all(...this.args).map((r) => Object.values(r)); }
  async run() { const r = sqlite.prepare(this.sql).run(...this.args); return { success: true, meta: { last_row_id: Number(r.lastInsertRowid), changes: r.changes } }; }
}
const DB = {
  prepare: (sql) => new Stmt(sql),
  async batch(list) {
    sqlite.exec("BEGIN");
    try { const out = []; for (const s of list) out.push(await s.run()); sqlite.exec("COMMIT"); return out; }
    catch (e) { sqlite.exec("ROLLBACK"); throw e; }
  },
  exec: async (sql) => sqlite.exec(sql),
};
const env = { DB, POS_DB: DB, JWT_SECRET: "isolation-test-secret", DELIVERY_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64") };
const posBinding = /const POS_DB_BINDING = "([^"]+)"/.exec(workerSrc)?.[1];
if (posBinding) env[posBinding] = DB;
const ctx = { waitUntil() {}, passThroughOnException() {} };

// ---- schema ----
sqlite.exec(await read("migrations/base-schema.sql"));
sqlite.exec((await read("migrations/20261017_delivery.sql")).replace(/^ALTER TABLE .*;$/gm, "")); // those columns are already in base-schema.sql
for (const f of ["hardware-pos-shifts.sql"]) {
  for (const stmt of (await read("migrations/" + f)).split(/;\s*\n/)) {
    const t = stmt.replace(/--.*$/gm, "").trim();
    if (!t || /ALTER TABLE/i.test(t)) continue; // columns already in base-schema.sql
    sqlite.exec(t);
  }
}

// ---- tokens (same format as the Worker) ----
const b64u = (bytes) => Buffer.from(bytes).toString("base64").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
async function sign(payload) {
  const body = b64u(new TextEncoder().encode(JSON.stringify(payload)));
  const key = await webcrypto.subtle.importKey("raw", new TextEncoder().encode(env.JWT_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return body + "." + b64u(new Uint8Array(await webcrypto.subtle.sign("HMAC", key, new TextEncoder().encode(body))));
}
async function tokenVersion(hash) {
  const key = await webcrypto.subtle.importKey("raw", new TextEncoder().encode(env.JWT_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await webcrypto.subtle.sign("HMAC", key, new TextEncoder().encode("pv|" + hash)));
  return Array.from(sig.slice(0, 8)).map((b) => b.toString(16).padStart(2, "0")).join("");
}
const exp = Date.now() + 86400000;

// ---- two shops with data ----
const MARK = "A_PRIVATE_MARK";
const UNIQ = "A_NEVER_SENT_SECRET"; // appears only in shop A data, never in any request
const now = () => new Date().toISOString().slice(0, 19).replace("T", " ");
function mkShop(name, email) {
  const r = sqlite.prepare("INSERT INTO shops (shop_name,email,password_hash,password_salt,subscription_status,trial_ends_at,security_question,last_active_at) VALUES (?,?,?,?,?,?,?,?)").run(name, email, "hash-" + name, "00".repeat(16), "active", null, "q?", now());
  const id = Number(r.lastInsertRowid);
  sqlite.prepare("INSERT INTO business_settings (shop_id,business_name) VALUES (?,?)").run(id, name);
  return id;
}
const A = mkShop(MARK + " Shop", "a@example.com");
const A2 = Number(sqlite.prepare("INSERT INTO shops (shop_name,email,password_hash,password_salt,subscription_status,owner_shop_id) VALUES (?,?,?,?,?,?)").run(MARK + " Branch", "a2@example.com", "x", "00", "active", A).lastInsertRowid);
const B = mkShop("B Shop", "b@example.com");
const one = (sql, ...a) => Number(sqlite.prepare(sql).run(...a).lastInsertRowid);
const pA = one("INSERT INTO products (shop_id,name,sku,selling_price,cost_price,quantity,category,description) VALUES (?,?,?,?,?,?,?,?)", A, MARK + " Rice", "SKU-A-1", 100, 60, 50, MARK, UNIQ);
const pB = one("INSERT INTO products (shop_id,name,sku,selling_price,cost_price,quantity) VALUES (?,?,?,?,?,?)", B, "B Rice", "SKU-B-1", 100, 60, 50);
const saleA = one("INSERT INTO sales (shop_id,product_id,product_name,quantity,unit_price,unit_cost,total_amount,estimated_profit,sold_at) VALUES (?,?,?,?,?,?,?,?,?)", A, pA, MARK + " Rice", 2, 100, 60, 200, 80, now());
const revA = one("INSERT INTO sale_reversals (shop_id,sale_id,product_id,product_name,quantity,unit_price,unit_cost,total_amount,estimated_profit,sold_at,restocked,reason) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)", A, 999, pA, MARK + " Rice", 1, 100, 60, 100, 40, now(), 1, MARK);
const creditA = one("INSERT INTO credit_sales (shop_id,customer_name,total_price,outstanding_amount,status) VALUES (?,?,?,?,?)", A, MARK + " Customer", 300, 300, "pending");
one("INSERT INTO credit_sale_items (credit_sale_id,product_id,product_name,quantity,unit_price,line_total) VALUES (?,?,?,?,?,?)", creditA, pA, MARK + " Rice", 3, 100, 300);
const debtA = one("INSERT INTO debts (shop_id,creditor_name,note,total_amount,amount_paid,status,debt_date) VALUES (?,?,?,?,?,?,?)", A, MARK + " Supplier", UNIQ, 1000, 0, "owing", "2026-11-01");
const docA = one("INSERT INTO business_documents (shop_id,document_type,vendor,amount,summary,label) VALUES (?,?,?,?,?,?)", A, "receipt", MARK, 10, UNIQ, MARK);
sqlite.prepare("INSERT INTO pending_sales (id,shop_id,method,total_kobo,items,status,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?)").run("pendA1", A, "transfer", 10000, JSON.stringify([{ product_id: pA, quantity: 1, name: MARK }]), "waiting", Date.now(), Date.now() + 600000);
sqlite.prepare("INSERT INTO delivery_orders (id,shop_id,public_tracking_hash,idempotency_key,customer_name,customer_phone,country_code,address_line1,currency_code,subtotal,total_amount,status) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)").run("0a1b2c3d-0000-4000-8000-00000000a001", A, "hashA1", "idemA1", MARK, "080", "NG", UNIQ, "NGN", 100, 100, "requested");
sqlite.prepare("INSERT INTO delivery_order_items (order_id,shop_id,product_id,product_name,quantity,unit_price,line_total) VALUES (?,?,?,?,?,?,?)").run("0a1b2c3d-0000-4000-8000-00000000a001", A, pA, MARK + " Rice", 1, 100, 100);

// A seeds the add-on tables through the Worker itself so the lazy schema is created
const tokA = await sign({ shopId: A, email: "a@example.com", exp });
const tokB = await sign({ shopId: B, email: "b@example.com", exp });
async function call(token, method, path, body, headers = {}) {
  const h = { "Content-Type": "application/json", Origin: "https://denquva.pages.dev", ...headers };
  if (token) h.Authorization = "Bearer " + token;
  const res = await worker.fetch(new Request("https://api.test" + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }), env, ctx);
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  return { status: res.status, text, json };
}
const asA = (m, p, b, h) => call(tokA, m, p, b, h);
await asA("GET", "/api/x/health");
const staffRes = await asA("POST", "/api/x/staff", { name: MARK + " Cashier", pin: "1234", shops: [A] });
const expRes = await asA("POST", "/api/x/expenses", { category: MARK, amount: 50, method: "cash", note: UNIQ, spent_at: "2026-11-02" });
await asA("PUT", "/api/x/customers", { name: MARK + " Customer", phone: "0800", credit_limit: 500 });
const staffA = sqlite.prepare("SELECT id FROM x_staff WHERE shop_id=?").get(A)?.id;
const expA = sqlite.prepare("SELECT id FROM x_expenses WHERE shop_id=?").get(A)?.id;
assert.ok(staffA, "shop A staff was created through the Worker: " + staffRes.text);
assert.ok(expA, "shop A expense was created through the Worker: " + expRes.text);
const shiftA = "shiftA1";
sqlite.prepare("INSERT INTO pos_shifts (id,shop_id,terminal_id,actor,role,opening_cash,status,opened_at) VALUES (?,?,?,?,?,?,?,?)").run(shiftA, A, "dq_0123456789abcdef", "Owner", "owner", 0, "open", now());
sqlite.prepare("INSERT INTO x_adjust (shop_id,product_id,product_name,before_qty,after_qty,delta,reason,note,actor,at) VALUES (?,?,?,?,?,?,?,?,?,?)").run(A, pA, MARK, 5, 4, -1, MARK, MARK, "Owner", now());

// ---- snapshot of everything that belongs to shop A ----
const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map((r) => r.name);
function snapshotA() {
  const out = {};
  for (const t of tables) {
    const cols = sqlite.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
    let where = null;
    if (cols.includes("shop_id")) where = `shop_id IN (${A}, ${A2})`;
    else if (t === "shops") where = `id IN (${A}, ${A2})`;
    else if (t === "credit_sale_items") where = `credit_sale_id = ${creditA}`;
    else if (t === "debt_payments") where = `debt_id = ${debtA}`;
    else if (t === "x_staff_shops") where = `shop_id IN (${A}, ${A2})`;
    if (!where) continue;
    out[t] = sqlite.prepare(`SELECT * FROM ${t} WHERE ${where} ORDER BY rowid`).all();
  }
  return JSON.stringify(out);
}

// ---- the matrix: every route that takes an id or returns shop data ----
const R = [
  ["GET", "/api/products?search=" + MARK], ["GET", "/api/products"],
  ["PUT", `/api/products/${pA}`, { name: "HACKED", selling_price: 1 }], ["DELETE", `/api/products/${pA}`],
  ["POST", "/api/products", { name: "dup", sku: "SKU-A-1", selling_price: 5, cost_price: 1, quantity: 1 }],
  ["POST", "/api/sales", { product_id: pA, quantity: 1 }],
  ["POST", "/api/sales/batch", { items: [{ product_id: pA, quantity: 1 }] }],
  ["GET", "/api/sales"], ["GET", "/api/sales?range=all"],
  ["POST", "/api/sales/reverse", { sale_id: saleA, restock: true, reason: "x" }],
  ["POST", "/api/sales/reverse", { sale_ids: [saleA], restock: true, reason: "x" }],
  ["GET", "/api/sales/reversals"], ["GET", "/api/sales/reversals?range=all"],
  ["POST", "/api/stock-movements", { product_id: pA, quantity: 5, change_type: "restock" }],
  ["GET", "/api/credit-sales"], ["GET", "/api/credit-sales?status=pending"],
  ["POST", "/api/credit-sales", { customer_name: "x", items: [{ product_id: pA, quantity: 1 }] }],
  ["PATCH", "/api/credit-sales/mark-paid", { ids: [creditA] }],
  ["GET", "/api/debts"], ["POST", `/api/debts/${debtA}/payments`, { amount: 10 }],
  ["PATCH", `/api/debts/${debtA}`, { creditor_name: "HACKED" }], ["DELETE", `/api/debts/${debtA}`],
  ["POST", "/api/import/products", { rows: [{ name: "imp", sku: "SKU-A-1", selling_price: 1, cost_price: 1, quantity: 1 }] }],
  ["POST", "/api/import/stock", { rows: [{ sku: "SKU-A-1", quantity: 9 }, { name: MARK + " Rice", quantity: 9 }] }],
  ["POST", "/api/import/sales", { rows: [{ product_name: MARK + " Rice", quantity: 1 }] }],
  ["GET", "/api/dashboard"], ["GET", "/api/insights"], ["GET", "/api/settings"],
  ["PUT", "/api/settings", { business_name: "HACKED" }],
  ["GET", "/api/documents"], ["DELETE", `/api/documents/${docA}`], ["PATCH", `/api/documents/${docA}`, { label: "HACKED" }],
  ["GET", "/api/shops"], ["POST", `/api/shops/${A}/duplicate`, {}], ["DELETE", `/api/shops/${A2}`], ["DELETE", `/api/shops/${A}`],
  ["GET", "/api/pos/pending"], ["GET", "/api/pos/pending/pendA1"], ["POST", "/api/pos/pending/pendA1/confirm", {}],
  ["POST", "/api/pos/pending/pendA1/cancel", {}], ["GET", "/api/pos/integration"], ["GET", "/api/pos/events"],
  ["GET", "/api/x/staff"], ["PATCH", `/api/x/staff/${staffA}`, { active: 0 }], ["DELETE", `/api/x/staff/${staffA}`], ["POST", `/api/x/staff/${staffA}`, { pin: "9999" }],
  ["PUT", `/api/x/staff/${staffA}`, { pin: "9999" }],
  ["GET", "/api/x/config"], ["GET", "/api/x/audit"], ["GET", "/api/x/customers"], ["PUT", "/api/x/customers", { name: MARK + " Customer", credit_limit: 1 }],
  ["POST", "/api/x/credit-payment", { credit_id: creditA, amount: 100, method: "cash" }],
  ["POST", "/api/x/credit-cancel", { credit_id: creditA }],
  ["POST", "/api/x/stock-adjust", { product_id: pA, new_quantity: 1, reason: "x" }],
  ["GET", "/api/x/adjustments"], ["POST", `/api/x/restore/${pA}`, {}], ["POST", `/api/x/restore/${revA}`, {}],
  ["GET", "/api/x/expenses"], ["DELETE", `/api/x/expenses/${expA}`], ["GET", "/api/x/summary"], ["GET", "/api/x/eod"],
  ["POST", "/api/x/eod", { day: "2026-11-02", counted_cash: 1 }], ["GET", "/api/x/backup"], ["GET", "/api/x/health"],
  ["GET", "/api/x/pos-shifts"], ["PATCH", `/api/x/pos-shifts/${shiftA}`, { closing_cash: 1 }],
  ["GET", "/api/x/recovery-codes"],
  ["GET", "/api/delivery/settings"], ["GET", "/api/delivery/orders"],
  ["POST", "/api/delivery/orders/accept", { order_id: "0a1b2c3d-0000-4000-8000-00000000a001", method: "owner_driver", driver_staff_id: staffA }],
  ["POST", "/api/delivery/orders/status", { order_id: "0a1b2c3d-0000-4000-8000-00000000a001", status: "rejected" }],
  ["POST", "/api/delivery/orders/payment", { order_id: "0a1b2c3d-0000-4000-8000-00000000a001", payment_status: "paid", payment_method: "cash" }],
  ["POST", "/api/delivery/orders/0a1b2c3d-0000-4000-8000-00000000a001/location", { latitude: 6.5, longitude: 3.3, accuracy: 5 }],
  ["POST", "/api/delivery/orders/0a1b2c3d-0000-4000-8000-00000000a001/easypost/rates", {}],
  ["POST", "/api/delivery/orders/0a1b2c3d-0000-4000-8000-00000000a001/easypost/buy", { rate_id: "r1" }],
  ["GET", "/auth/me"],
];

let checks = 0;
async function runMatrix(label, token, extraHeaders = {}) {
  for (const [method, path, body] of R) {
    const before = snapshotA();
    const r = await call(token, method, path, body, extraHeaders);
    const after = snapshotA();
    // Text only shop A has must never appear. The shared marker may be echoed back to B
    // when B itself sent it, so for that one the snapshot check below is what matters.
    assert.ok(!r.text.includes(UNIQ), `${label}: ${method} ${path} leaked shop A data -> ${r.text.slice(0, 160)}`);
    assert.equal(after, before, `${label}: ${method} ${path} changed shop A data (status ${r.status}) ${r.text.slice(0, 160)}`);
    assert.ok(r.status < 500, `${label}: ${method} ${path} crashed with ${r.status}: ${r.text.slice(0, 200)}`);
    checks++;
  }
}

// ---- positive controls: the same calls work for A, so the matrix is not vacuous ----
const ctl = async (m, p, b) => { const r = await asA(m, p, b); assert.ok(r.status < 300, `control ${m} ${p} should work for A: ${r.status} ${r.text.slice(0, 160)}`); return r; };
for (const p of ["/api/products", "/api/sales?range=all", "/api/credit-sales", "/api/debts", "/api/documents", "/api/x/staff", "/api/x/expenses", "/api/x/audit", "/api/pos/pending", "/api/delivery/orders", "/api/x/customers", "/api/sales/reversals?range=all"]) {
  const r = await ctl("GET", p);
  assert.ok(r.text.includes(MARK) || r.text.includes(UNIQ) || p.includes("pos/pending") || p.includes("audit"), `control GET ${p} shows A's own data`);
}

// 1. B owner, plain
await runMatrix("B owner", tokB);
// 2. B owner trying to act as A with the shop switch header
const sw = await call(tokB, "GET", "/api/products", undefined, { "X-Shop-Id": String(A) });
assert.equal(sw.status, 403, "owner cannot switch to a shop they do not own");
assert.ok(!sw.text.includes(UNIQ));
await runMatrix("B owner + X-Shop-Id A", tokB, { "X-Shop-Id": String(A) });
// 3. B staff
const staffB = one("INSERT INTO x_staff (shop_id,name,name_lc,pin_salt,pin_hash,active,created_at) VALUES (?,?,?,?,?,?,?)", B, "BStaff", "bstaff", "s", "h", 1, now());
sqlite.prepare("INSERT INTO x_staff_shops (staff_id,shop_id) VALUES (?,?)").run(staffB, B);
const tokStaffB = await sign({ shopId: B, email: "b@example.com", exp, role: "staff", sh: B, sid: staffB, sname: "BStaff" });
await runMatrix("B staff", tokStaffB);
await runMatrix("B staff + X-Shop-Id A", tokStaffB, { "X-Shop-Id": String(A) });
// 4. no token at all
for (const [method, path, body] of R) {
  const r = await call(null, method, path, body);
  assert.ok(r.status === 401 || r.status === 403 || r.status === 404, `no token: ${method} ${path} must be refused, got ${r.status}`);
  assert.ok(!r.text.includes(UNIQ) && !r.text.includes(MARK));
  checks++;
}
// 5. a forged token with another shop id but a bad signature
const forged = tokA.split(".")[0] + ".AAAA";
assert.equal((await call(forged, "GET", "/api/products")).status, 401, "forged signature rejected");
// 6. staff removed from the shop loses access at once
sqlite.prepare("UPDATE x_staff SET active=0 WHERE id=?").run(staffB);
assert.equal((await call(tokStaffB, "GET", "/api/products")).status, 401, "removed staff is cut off");

// ---- session revocation after a password change ----
const hashA = sqlite.prepare("SELECT password_hash h FROM shops WHERE id=?").get(A).h;
const tokPv = await sign({ shopId: A, email: "a@example.com", exp, pv: await tokenVersion(hashA) });
assert.equal((await call(tokPv, "GET", "/api/products")).status, 200, "token with matching version works");
assert.equal((await call(tokPv, "GET", "/api/x/summary")).status, 200, "versioned token works on /api/x too");
sqlite.prepare("UPDATE shops SET password_hash=? WHERE id=?").run("new-hash", A);
assert.equal((await call(tokPv, "GET", "/api/products")).status, 401, "old token stops working after a password change");
assert.equal((await call(tokPv, "GET", "/api/x/summary")).status, 401, "old token stops working on /api/x too");
assert.equal((await call(tokPv, "GET", "/api/x/summary")).json?.code, "session_revoked");
sqlite.prepare("UPDATE shops SET password_hash=? WHERE id=?").run(hashA, A);

// ---- platform owner routes ----
{
const ids = {};
for (const [n, e] of [["boss","boss@x.com"],["shop","a@x.com"]]) {
  const r = sqlite.prepare("INSERT INTO shops (shop_name,email,password_hash,password_salt,subscription_status,trial_ends_at) VALUES (?,?,?,?,'trial',?)").run(n,e,"h"+n,"s",new Date(Date.now()+86400000).toISOString());
  ids[n]=Number(r.lastInsertRowid);
}
env.PLATFORM_OWNER_EMAIL="boss@x.com";
const tok = async (n, extra={}) => sign({ shopId: ids[n], exp, pv: await tokenVersion("h"+n), ...extra });
const hit = async (t, p, body) => { const r = await worker.fetch(new Request("https://w"+p,{method:body?"POST":"GET",headers:{Authorization:"Bearer "+t},body:body&&JSON.stringify(body)}),env,ctx); return r.status; };
const boss = await tok("boss"), u="/api/platform/shops";
assert.equal(await hit(boss,u),200);
assert.equal(await hit(await tok("shop"),u),404);
assert.notEqual(await hit(await tok("boss",{role:"staff",staffId:1,sname:"z"}),u),200);
assert.equal(await hit(boss,u+"/"+ids.boss,{action:"end"}),400);
for (const [a,s] of [["end","canceled"],["trial","trial"],["free","active"]]) { assert.equal(await hit(boss,u+"/"+ids.shop,{action:a}),200); assert.equal(sqlite.prepare("select subscription_status s from shops where id=?").get(ids.shop).s,s); }
console.log("ADMIN OK");
delete env.PLATFORM_OWNER_EMAIL;
assert.equal(await hit(boss,u),404,"off until the variable is set");
}

// ---- every route in the Worker is covered by this test ----
const ID = /[0-9a-f]{8}-0000-4000-8000-[0-9a-f]{12}|pendA1|shiftA1|\d+/g;
const covered = new Set(R.map(([, p]) => p.split("?")[0].replace(ID, "#")));
const workerRoutes = new Set();
for (const m of workerSrc.matchAll(/path === "(\/api\/[^"]+)"/g)) workerRoutes.add(m[1]);
for (const m of workerSrc.matchAll(/path\.match\(\/\^(\\\/api[^$]*)\$\//g)) {
  workerRoutes.add(m[1].replace(/\\\//g, "/").replace(/\((?:\\d\+|\[[^\]]*\]\+?|\[\^\/\]\+)\)/g, "#").replace(/\\d\+/g, "#"));
}
const allow = new Set(["/api/platform/shops", "/api/x/owner-pin", "/api/x/approve", "/api/x/recovery-codes", "/api/pos/test", "/api/ai", "/api/ai/product-description", "/api/ai/transcribe", "/api/import/smart-map", "/api/delivery/easypost/connect", "/api/pos/pending"]);
const missing = [...workerRoutes].filter((r) => !covered.has(r) && !allow.has(r));
assert.deepEqual(missing, [], "Worker routes without an isolation check: " + missing.join(", "));

console.log(`PASS: ${checks} cross shop checks across ${R.length} routes (owner, owner with shop switch, staff, anonymous); session revocation; route coverage`);
