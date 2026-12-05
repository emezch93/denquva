import fs from "node:fs";
let JSDOM;
try { ({ JSDOM } = await import("jsdom")); } catch { console.error("jsdom is missing. Run: npm install"); process.exit(2); }
const root = new URL("../", import.meta.url).pathname.replace(/\/$/, "");
const P = `"><i data-xss=1>'`;
const T = new Set(["name","product_name","customer_name","creditor_name","supplier","category","note","notes","description","sku","reason","label","business_name","address","phone","email","title","vendor","document_type","detail","actor","action","method","status","shop_name","sname","product","terminal_serial","provider","customer_phone","delivery_address","courier_name","driver_name","tracking_code","summary","text","question","answer","insight","message","filename","unit","currency_code","terminal_id","ref","day","code","role","staff_name","customer","item_name","created_at","sold_at","purchase_date","paid_at","debt_date","due_date","reversed_at","date","at","spent_at","trial_ends_at","lapsed_at","subscription_status","security_question"]);
const row = { id: 1, product_id: 1, shop_id: 1, quantity: 3, qty: 3, unit_price: 100, unit_cost: 60, price: 100, selling_price: 100, cost_price: 60, cost: 60, total_amount: 300, total_price: 300, total: 300, amount: 300, amount_owed: 300, paid_amount: 0, outstanding_amount: 300, discount: 0, estimated_profit: 90, profit: 90, revenue: 300, low_stock_threshold: 5, reserved_quantity: 0, balance: 300, count: 2, restocked: 1, is_archived: 0, active: 1 };
for (const k of T) row[k] = P;
row.created_at = row.sold_at = row.purchase_date = row.paid_at = row.reversed_at = row.debt_date = row.at = "2026-11-20T10:00:00.000Z";
row.due_date = null; row.status = "pending"; row.method = "cash"; row.role = "owner"; row.subscription_status = "active"; row.currency_code = "NGN";
const base = { ...row };
row.items = [{ ...base, name: P, product_name: P }];
row.payments = [{ ...base }];
row.staff = [{ ...base, shops: [1] }]; row.shops = [{ ...base, shop_name: P, is_owner: 0 }]; row.events = [{ ...base }]; row.expenses = [{ ...base }]; row.customers = [{ ...base }]; row.reversals = [{ ...base }]; row.orders = [{ ...base }]; row.pending = [{ ...base }]; row.rates = [{ ...base, carrier: P, service: P, rate: 5 }]; row.codes = [P]; row.rows = [{ ...base }]; row.log = [{ ...base }]; row.history = [{ ...base }];
row.products = [{ ...base }]; row.sales = [{ ...base }]; row.top_products = [{ ...base, total_sold: 5 }]; row.low_stock = [{ ...base }]; row.recent_sales = [{ ...base }];
const arr = [row, { ...row, id: 2 }];
const J = (b, s = 200) => ({ ok: s < 400, status: s, json: async () => b, text: async () => JSON.stringify(b), headers: new Headers({ "content-type": "application/json" }), clone() { return this; } });
function mock(url, opts = {}) {
  const u = new URL(url); const p = u.pathname; const m = (opts.method || "GET").toUpperCase();
  if (m !== "GET") return J({ ok: true });
  if (p === "/auth/me") return J({ ...row, id: 1, shop_name: P, email: "a@b.c", subscription_status: "active", trial_ends_at: null });
  if (p === "/api/settings") return J({ ...row, business_name: P, currency_code: "NGN" });
  if (p === "/api/shops") return J(arr.map(r => ({ ...r, name: P, is_current: r.id === 1 })));
  if (p === "/api/dashboard") return J({ ...row, total_products: 2, total_units: 10, today_sales: 3, today_revenue: 300, low_stock: arr, recent_sales: arr });
  if (p === "/api/insights") return J({ ...row, insights: arr, cards: arr, top_products: arr });
  if (p === "/api/sales/reversals") return J({ reversals: arr, count: 2, total_removed: 300, ...row });
  if (p === "/api/x/summary" || p === "/api/x/config" || p === "/api/x/eod") return J({ ...row, today: row, week: row, month: row, config: row });
  return J(arr);
}
const html = fs.readFileSync(root + "/index.html", "utf8").replace(/<script[^>]*src="js\/[^"]*"[^>]*><\/script>/g, "");
const dom = new JSDOM(html, { url: "https://denquva.pages.dev/", runScripts: "dangerously", pretendToBeVisual: true });
const w = dom.window;
w.fetch = async (u, o) => mock(String(u), o);
w.localStorage.setItem("denquva_token", "h.eyJzaG9wSWQiOjEsInJvbGUiOiJvd25lciJ9.s");
w.localStorage.setItem("denquva_returning", "1");
for (const k of ["matchMedia"]) w[k] = w[k] || (() => ({ matches: false, addListener() {}, addEventListener() {} }));
w.scrollTo = () => {}; w.HTMLElement.prototype.scrollIntoView = () => {};
w.confirm = () => false; w.prompt = () => null; w.alert = () => {};
Object.defineProperty(w.navigator,"serviceWorker",{value:{register:async()=>({addEventListener(){},update(){}}),addEventListener(){},getRegistrations:async()=>[],ready:new Promise(()=>{})}});
w.IntersectionObserver = class { observe() {} disconnect() {} };
w.ResizeObserver = class { observe() {} disconnect() {} };
w.eval(`window.addEventListener('error',e=>{window.__errs=(window.__errs||[]);window.__errs.push(e.message)});`);
const files = ["app", "pos", "hardware-pos", "reverse", "extras", "delivery"];
const src = files.map(f => fs.readFileSync(`${root}/js/${f}.js`, "utf8")).join("\n;\n");
const sc = w.document.createElement("script"); sc.textContent = src; w.document.body.appendChild(sc);
const sleep = ms => new Promise(r => setTimeout(r, ms));
await sleep(300);
const views = ["dashboard", "products", "sales", "credit", "debts", "ai", "settings", "pos", "more", "insights", "expenses", "customers", "staff", "delivery", "reports"];
const found = new Map();
const baseKeep = [...w.document.body.children];
const baseBody = () => [...w.document.body.children].filter(e => e.id !== "app" && e.tagName !== "SCRIPT");
async function scan(label) {
  await sleep(120);
  const n = w.document.querySelectorAll("[data-xss]");
  if (n.length) found.set(label, [...n].slice(0, 3).map(e => e.parentElement?.outerHTML.slice(0, 160)));
  const keep = new Set(baseKeep);
  for (const e of [...w.document.body.children]) if (e.id !== "app" && e.tagName !== "SCRIPT" && !keep.has(e)) e.remove();
  for (const e of [...w.document.querySelectorAll("[data-xss]")]) {
    let a = e; while (a.parentElement && a.parentElement !== w.document.body) a = a.parentElement;
    if (a.id === "app") e.remove(); else a.innerHTML = "";
  }
}
const ids = w.eval("typeof NAV_ITEMS!=='undefined'?NAV_ITEMS.map(i=>i.id):[]");
console.log("views:", ids.join(","), "errors:", (w.__errs || []).slice(0, 3));
for (const v of [...new Set([...ids, ...views])]) { try { w.eval(`setView(${JSON.stringify(v)})`); } catch {} await scan("view:" + v); }
// open modals/sheets by calling common openers if present
const openers = w.eval(`Object.getOwnPropertyNames(globalThis).filter(k=>/^(open|show)[A-Z]/.test(k)&&typeof globalThis[k]==='function')`);
console.log("openers:", openers.length);

for (const o of openers) {
  for (const arg of ["1", "1, 1", ""]) {
    try { w.eval(`Promise.resolve(${o}(${arg})).catch(()=>{})`); } catch {}
  }
  await scan("opener:" + o);
}

const allSrc = ["extras", "pos", "hardware-pos", "reverse", "delivery", "app"].map(f => fs.readFileSync(`${root}/js/${f}.js`, "utf8")).join("\n");
const SKIP = new Set(["hardwareOpenDrawer", "posOpenCamera"]);
const fnNames = [...allSrc.matchAll(/^(?:async )?function ([A-Za-z0-9_]+)\(/gm)].map(m => m[1]).filter(n => /^(x|pos|hardware|reverse|delivery)/i.test(n) && /(Open|Show|View|Sheet|Modal|Detail|Render|Html|Card|Tab)/.test(n) && !SKIP.has(n));
const host = w.document.createElement("div"); host.id = "scratch"; w.document.body.appendChild(host); baseKeep.push(host);
w.__row = JSON.parse(JSON.stringify(row)); w.__arr = JSON.parse(JSON.stringify(arr));
for (const n of fnNames) {
  for (const arg of ["", "1", "w.__row", "w.__arr", "w.__row, w.__arr", "1, w.__row"]) {
    try {
      const r = await w.eval(`(async()=>{ try { const v = await ${n}(${arg.replace(/w\./g, "window.")}); return typeof v === "string" ? v : null; } catch (e) { return null; } })()`);
      if (r) { host.innerHTML = r; }
    } catch {}
    await sleep(15);
    if (w.document.querySelector("[data-xss]")) break;
  }
  await scan("fn:" + n);
  host.innerHTML = "";
}
console.log("XSS SINKS FOUND:", found.size);
for (const [k, v] of found) console.log(" -", k, "=>", v[0]);
process.exit(found.size ? 1 : 0);
