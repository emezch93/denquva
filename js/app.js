let salesTerminalFilter = "all";
const API_BASE = "https://denquva-api.emezch93.workers.dev";
const USE_SAMPLE_DATA = false;
// Cloudflare Turnstile PUBLIC site key (safe to expose). The secret key lives
// only in the Worker as TURNSTILE_SECRET_KEY. Leave empty to hide the widget.
const TURNSTILE_SITE_KEY = "0x4AAAAAAFS-OZp-MCP-4szJ";
// Bump when the Terms of Service or Privacy Policy text changes.
const TERMS_VERSION = "2026-10-13";
const CURRENCIES = {
  NGN: { symbol: "₦", locale: "en-NG", name: "Nigerian Naira" },
  USD: { symbol: "$", locale: "en-US", name: "US Dollar" },
  GBP: { symbol: "£", locale: "en-GB", name: "British Pound" },
  EUR: { symbol: "€", locale: "de-DE", name: "Euro" },
  GHS: { symbol: "GH₵", locale: "en-GH", name: "Ghanaian Cedi" },
  KES: { symbol: "KSh", locale: "en-KE", name: "Kenyan Shilling" },
  ZAR: { symbol: "R", locale: "en-ZA", name: "South African Rand" },
  INR: { symbol: "₹", locale: "en-IN", name: "Indian Rupee" },
  XOF: { symbol: "CFA", locale: "fr-SN", name: "West African CFA Franc" },
  EGP: { symbol: "E£", locale: "ar-EG", name: "Egyptian Pound" },
  UGX: { symbol: "USh", locale: "en-UG", name: "Ugandan Shilling" },
  TZS: { symbol: "TSh", locale: "en-TZ", name: "Tanzanian Shilling" },
  CAD: { symbol: "CA$", locale: "en-CA", name: "Canadian Dollar" },
  AUD: { symbol: "AU$", locale: "en-AU", name: "Australian Dollar" },
  JPY: { symbol: "¥", locale: "ja-JP", name: "Japanese Yen" },
  CNY: { symbol: "¥", locale: "zh-CN", name: "Chinese Yuan" },
  BRL: { symbol: "R$", locale: "pt-BR", name: "Brazilian Real" },
  MXN: { symbol: "MX$", locale: "es-MX", name: "Mexican Peso" },
  AED: { symbol: "AED", locale: "ar-AE", name: "UAE Dirham" },
  PHP: { symbol: "₱", locale: "en-PH", name: "Philippine Peso" },
};

// Loaded once per session from this shop's saved settings.
let shopSettings = null;

// ---------------- AUTH STATE ----------------
// Denquva is multi tenant: every shop owner logs in, and every API call
// below carries their token so the Worker knows whose data to touch.
let authToken = localStorage.getItem("denquva_token") || null;
let currentShop = null; // { shop_name, email, subscription_status }

// Which shop this session is currently operating on. Defaults to the
// login's own shop, but a login that runs several shops can switch.
let activeShopId = localStorage.getItem("denquva_active_shop_id") || null;

// Who is using this device: the owner, or a staff member who logged in with a PIN.
function xClaims() {
  try {
    const parts = authToken.split(".");
    const p = (parts.length === 2 ? parts[0] : parts[1]).replace(/-/g, "+").replace(/_/g, "/");
    return JSON.parse(atob(p + "=".repeat((4 - (p.length % 4)) % 4)));
  } catch { return {}; }
}
function isStaff() { return !!authToken && xClaims().role === "staff"; }
function staffName() { return xClaims().sname || "Staff"; }
// After a subscription ends, the shop stays readable for a grace period.
window.xReadOnly = false;
const GRACE_DAYS = 14;
function xLapsedAt(shop) {
  if (!shop) return null;
  const d = shop.lapsed_at || (shop.subscription_status === "trial" ? shop.trial_ends_at : null);
  const t = d ? new Date(d).getTime() : NaN;
  return Number.isFinite(t) ? t : null;
}
function xInGrace(shop) {
  const t = xLapsedAt(shop);
  return t !== null && Date.now() - t <= GRACE_DAYS * 86400000;
}

async function authFetch(url, options = {}) {
  const res = await authFetchRaw(url, options);
  // A staff action that needs the owner: ask for the owner PIN, then try once more.
  if (res.status === 403 && typeof xHandleApproval === "function") {
    let data = {};
    try { data = await res.clone().json(); } catch {}
    if (data.code === "approval_required") {
      const tok = await xHandleApproval(data.error);
      if (tok) return authFetchRaw(url, { ...options, headers: { ...(options.headers || {}), "X-Approval": tok } });
    }
  }
  return res;
}

async function authFetchRaw(url, options = {}) {
  if (window.xReadOnly && String(options.method || "GET").toUpperCase() !== "GET" && !/\/paystack\//.test(url)) {
    throw new Error("Your subscription has ended, so Denquva is read only. Subscribe to keep selling. Your data is safe.");
  }
  const headers = { ...(options.headers || {}) };
  if (authToken) headers["Authorization"] = `Bearer ${authToken}`;
  if (activeShopId) headers["X-Shop-Id"] = activeShopId;
  // Reads time out so a dead connection fails fast into the saved screen or
  // Retry state. Writes (sales, imports, AI) are never cut short.
  const isRead = !options.method || String(options.method).toUpperCase() === "GET";
  if (isRead && !options.signal && typeof AbortController !== "undefined") {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 20000);
    try {
      return await fetch(url, { ...options, headers, signal: ctrl.signal });
    } catch (err) {
      if (err.name === "AbortError") throw new Error("Connection is slow. Check your network and try again.");
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }
  return fetch(url, { ...options, headers });
}

// Normal logout (and account deletion) goes back to the landing page like a
// brand new visitor. A session that simply expired goes to login instead.
function logout(opts = {}) {
  authToken = null;
  window.xReadOnly = false;
  currentShop = null;
  shopSettings = null;
  activeShopId = null;
  localStorage.removeItem("denquva_token");
  localStorage.removeItem("denquva_active_shop_id");
  clearLocalCaches();
  if (opts.wipe) {
    try { Object.keys(localStorage).filter(k => k.startsWith("denquva")).forEach(k => localStorage.removeItem(k)); } catch {}
  }
  if (opts.expired) {
    authMode = "login";
  } else {
    localStorage.removeItem("denquva_returning");
    authMode = "landing";
  }
  turnstileToken = null;
  turnstileWidgetId = null;
  forgotStep = "email";
  backgroundRefreshStarted = false;
  lastPaintedView = null;
  render();
}

// ---------------- SPEED LAYER ----------------
// The app paints from the last known state first, then refreshes from the
// network in the background, so a slow connection never blocks the screen.
// snapPrefix is versioned: bumping it makes old saved screens (built with an
// older layout) disappear instead of flashing before the fresh data arrives.
const CACHE_KEYS = { shop: "denquva_cache_shop", settings: "denquva_cache_settings", snapPrefix: "denquva_snap2_" };
try {
  Object.keys(localStorage).filter(k => k.startsWith("denquva_snap_")).forEach(k => localStorage.removeItem(k));
} catch {}
const NO_SNAPSHOT_VIEWS = ["ai", "settings"];

function readCache(key) {
  try { return JSON.parse(localStorage.getItem(key) || "null"); } catch { return null; }
}
function writeCache(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch {}
}
function snapKey(view) { return `${CACHE_KEYS.snapPrefix}${activeShopId || "x"}${isStaff() ? "s" : ""}_${view}`; }
function readSnapshot(view) {
  if (NO_SNAPSHOT_VIEWS.includes(view)) return null;
  try { return localStorage.getItem(snapKey(view)); } catch { return null; }
}
function writeSnapshot(view, html) {
  if (NO_SNAPSHOT_VIEWS.includes(view) || html.length > 250000) return;
  try { localStorage.setItem(snapKey(view), html); } catch {}
}
function clearLocalCaches() {
  try {
    Object.keys(localStorage)
      .filter(k => k === CACHE_KEYS.shop || k === CACHE_KEYS.settings || k.startsWith(CACHE_KEYS.snapPrefix) || k.startsWith("denquva_prod_"))
      .forEach(k => localStorage.removeItem(k));
  } catch {}
}

const SKELETON_HTML = `
  <div class="skel-wrap" aria-busy="true" aria-label="Loading">
    <div class="skel skel-title"></div>
    <div class="skel-grid"><div class="skel skel-card"></div><div class="skel skel-card"></div></div>
    <div class="skel skel-row"></div><div class="skel skel-row"></div><div class="skel skel-row"></div>
  </div>`;

function revealFooter() {
  document.getElementById("site-footer")?.classList.remove("hidden");
}

// Heavy import libraries load only when needed (and quietly warm up when idle).
const LIB_URLS = {
  papa: "https://cdn.jsdelivr.net/npm/papaparse@5.4.1/papaparse.min.js",
  xlsx: "https://cdn.jsdelivr.net/npm/xlsx@0.18.5/dist/xlsx.full.min.js",
};
const libPromises = {};
function loadLib(name) {
  if (libPromises[name]) return libPromises[name];
  libPromises[name] = new Promise((resolve, reject) => {
    const el = document.createElement("script");
    el.src = LIB_URLS[name];
    el.onload = resolve;
    el.onerror = () => {
      delete libPromises[name];
      reject(new Error("Could not load the import tools. Check your connection and try again."));
    };
    document.head.appendChild(el);
  });
  return libPromises[name];
}
function warmLibsWhenIdle() {
  if (navigator.connection?.saveData) return;
  const go = () => { loadLib("papa").catch(() => {}); loadLib("xlsx").catch(() => {}); };
  if ("requestIdleCallback" in window) requestIdleCallback(go, { timeout: 8000 });
  else setTimeout(go, 4000);
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

// The database stores times as UTC text such as "2026-11-20 10:00:00" with no
// zone. Browsers read that as local time, which showed Lagos sales an hour
// early. This reads it as UTC, and leaves full ISO times and dates alone.
function dbDate(value) {
  if (value instanceof Date) return value;
  const v = String(value ?? "").trim();
  if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(v)) return new Date(v.replace(" ", "T") + "Z");
  return new Date(v);
}

// A value passed as an argument inside an inline handler, for example
// onclick="fn(${jsArg(name)})". JSON makes it a safe JS string and
// escapeHtml makes it safe inside the HTML attribute.
function jsArg(value) {
  return escapeHtml(JSON.stringify(String(value ?? "")));
}

// Image addresses go inside style="background-image:url('...')". Only allow
// web, data and blob images, and drop anything that could close the quote.
function safeCssUrl(value) {
  const v = String(value ?? "").trim();
  if (!/^(https?:\/\/|data:image\/|blob:)/i.test(v)) return "";
  return escapeHtml(v.replace(/['"()\\\s]/g, (c) => encodeURIComponent(c)));
}

function formatMoney(n) {
  const code = shopSettings?.currency_code || "NGN";
  const currency = CURRENCIES[code] || CURRENCIES.NGN;
  return currency.symbol + Number(n || 0).toLocaleString(currency.locale, { maximumFractionDigits: 0 });
}

// Resizes and compresses an uploaded image before it's stored as a
// base64 string. Keeps rows in D1 small instead of needing separate
// file storage, which this project's stack intentionally avoids.
function compressImageToDataUrl(file, maxW = 400, maxH = 400, quality = 0.7) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const reader = new FileReader();
    reader.onerror = reject;
    reader.onload = () => {
      img.onload = () => {
        let { width, height } = img;
        const ratio = Math.min(maxW / width, maxH / height, 1);
        width = Math.round(width * ratio);
        height = Math.round(height * ratio);
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        canvas.getContext("2d").drawImage(img, 0, 0, width, height);
        resolve(canvas.toDataURL("image/jpeg", quality));
      };
      img.onerror = reject;
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

// ---------------- SAMPLE DATA (clearly labeled, replaced by real data later) ----------------
let sampleProducts = [
  { id: 1, name: "Coca Cola", description: "50cl Coca Cola soft drink", category: "Drinks", sku: "COKE50", selling_price: 700, cost_price: 500, quantity: 31, low_stock_threshold: 10 },
  { id: 2, name: "Peak Milk", description: "Peak evaporated milk tin", category: "Groceries", sku: "PEAK170", selling_price: 950, cost_price: 800, quantity: 8, low_stock_threshold: 10 },
  { id: 3, name: "Dettol Soap", description: "Dettol antiseptic soap", category: "Toiletries", sku: "DETSOAP", selling_price: 600, cost_price: 420, quantity: 4, low_stock_threshold: 6 },
  { id: 4, name: "Indomie Pack", description: "Indomie noodles, pack of 40", category: "Groceries", sku: "INDO40", selling_price: 8500, cost_price: 7200, quantity: 15, low_stock_threshold: 5 },
];
let sampleSales = [
  { id: 1, product_id: 1, product_name: "Coca Cola", quantity: 3, unit_price: 700, unit_cost: 500, total_amount: 2100, estimated_profit: 600, sold_at: new Date().toISOString() },
];
let sampleCreditSales = [];
let nextProductId = 5;
let nextSaleId = 2;
let nextCreditSaleId = 1;
let sampleSettings = {
  business_name: "My Shop",
  business_description: "",
  currency_symbol: "₦",
  currency_code: "NGN",
  default_low_stock_threshold: 5,
  logo_url: "",
};

// Every real API call goes through this so a failed request always
// throws, instead of the UI quietly treating an error response as
// if it had succeeded.
async function apiJson(res) {
  let data;
  try { data = await res.json(); } catch { data = {}; }
  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.status = res.status;
    err.code = data.code;
    err.data = data;
    throw err;
  }
  return data;
}

// ---------------- API LAYER ----------------
// Every screen calls these functions. Swap USE_SAMPLE_DATA to
// false once your Worker is live, and nothing else needs to change.

const Api = {
  async getProducts(search = "", opts = {}) {
    if (USE_SAMPLE_DATA) {
      const term = search.toLowerCase();
      return sampleProducts.filter(p =>
        !term || p.name.toLowerCase().includes(term) || p.sku.toLowerCase().includes(term) || p.category.toLowerCase().includes(term)
      );
    }
    try {
      const res = await authFetch(`${API_BASE}/api/products?search=${encodeURIComponent(search)}${opts.archived ? "&archived=1" : ""}`);
      const data = await apiJson(res);
      if (!search && !opts.archived) xCacheProducts(data);
      return data;
    } catch (err) {
      // No network: sell from the last saved product list.
      const cached = !opts.archived && typeof xIsNetworkError === "function" && xIsNetworkError(err) ? xReadProductCache() : null;
      if (cached) {
        const t = search.toLowerCase();
        return t ? cached.filter(p => `${p.name} ${p.sku || ""} ${p.category || ""}`.toLowerCase().includes(t)) : cached;
      }
      throw err;
    }
  },

  async createProduct(data) {
    if (USE_SAMPLE_DATA) {
      const product = { id: nextProductId++, ...data };
      sampleProducts.push(product);
      return product;
    }
    const res = await authFetch(`${API_BASE}/api/products`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data),
    });
    return apiJson(res);
  },

  async updateProduct(id, data) {
    if (USE_SAMPLE_DATA) {
      const p = sampleProducts.find(p => p.id === id);
      Object.assign(p, data);
      return p;
    }
    const res = await authFetch(`${API_BASE}/api/products/${id}`, {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data),
    });
    return apiJson(res);
  },

  async deleteProduct(id) {
    if (USE_SAMPLE_DATA) {
      sampleProducts = sampleProducts.filter(p => p.id !== id);
      return { success: true };
    }
    const res = await authFetch(`${API_BASE}/api/products/${id}`, { method: "DELETE" });
    return apiJson(res);
  },

  async sell(productId, quantity) {
    if (USE_SAMPLE_DATA) {
      const p = sampleProducts.find(p => p.id === productId);
      if (!p) throw new Error("Product not found");
      if (p.quantity < quantity) throw new Error(`Only ${p.quantity} units are available.`);
      p.quantity -= quantity;
      const totalAmount = p.selling_price * quantity;
      const estimatedProfit = (p.selling_price - p.cost_price) * quantity;
      sampleSales.unshift({
        id: nextSaleId++, product_id: p.id, product_name: p.name, quantity,
        unit_price: p.selling_price, unit_cost: p.cost_price,
        total_amount: totalAmount, estimated_profit: estimatedProfit, sold_at: new Date().toISOString(),
      });
      return { success: true, new_quantity: p.quantity, total_amount: totalAmount, estimated_profit: estimatedProfit };
    }
    const res = await authFetch(`${API_BASE}/api/sales`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ product_id: productId, quantity }),
    });
    return apiJson(res);
  },

  // Records a whole cart of products as one checkout. One item failing
  // (out of stock, etc) never blocks the rest, mirrored here in sample
  // mode exactly as the backend batch endpoint behaves for real.
  async sellBatch(items, opts = {}) {
    if (USE_SAMPLE_DATA) {
      if (opts.method === "mixed") {
        const invalid = items.some(item => { const p = sampleProducts.find(x => x.id === item.product_id); return !p || p.quantity < item.quantity; });
        const dueCents = items.reduce((n, item) => { const p = sampleProducts.find(x => x.id === item.product_id); return n + (p ? Math.round(Math.round(p.selling_price * 100) * item.quantity * (100 - Number(opts.discountPercent || 0)) / 100) : 0); }, 0);
        const payments = Array.isArray(opts.payments) ? opts.payments : [];
        const methods = new Set(payments.map(p => p.method));
        const tenderCents = payments.reduce((n, p) => n + Math.round(Number(p.amount) * 100), 0);
        if (invalid || payments.length < 2 || payments.length > 3 || methods.size !== payments.length || payments.some(p => !["cash", "card", "transfer"].includes(p.method) || !(Number(p.amount) > 0)) || tenderCents !== dueCents) throw new Error("Mixed payment must use at least two valid methods, match the sale total, and have available stock.");
      }
      const succeeded = [];
      const failed = [];
      let totalAmount = 0;
      let totalProfit = 0;
      let discountTotal = 0;
      for (const item of items) {
        const p = sampleProducts.find(p => p.id === item.product_id);
        if (!p) { failed.push({ product_id: item.product_id, reason: "Product not found" }); continue; }
        if (p.quantity < item.quantity) { failed.push({ product_id: item.product_id, reason: `Only ${p.quantity} units of ${p.name} are available.` }); continue; }
        p.quantity -= item.quantity;
        const itemSubtotal = Math.round(p.selling_price * item.quantity * 100) / 100;
        const discountAmount = Math.round(itemSubtotal * Number(opts.discountPercent || 0)) / 100;
        const itemAmount = itemSubtotal - discountAmount;
        const itemProfit = itemAmount - p.cost_price * item.quantity;
        sampleSales.unshift({
          id: nextSaleId++, product_id: p.id, product_name: p.name, quantity: item.quantity,
          unit_price: p.selling_price, unit_cost: p.cost_price,
          total_amount: itemAmount, subtotal_amount: itemSubtotal, discount_amount: discountAmount, estimated_profit: itemProfit, payment_method: opts.method || "cash", sold_at: new Date().toISOString(),
        });
        succeeded.push({ product_id: p.id, product_name: p.name, quantity: item.quantity, new_quantity: p.quantity, total_amount: itemAmount, estimated_profit: itemProfit });
        totalAmount += itemAmount;
        totalProfit += itemProfit;
        discountTotal += discountAmount;
      }
      return { succeeded, failed, total_amount: totalAmount, total_profit: totalProfit, discount_total: discountTotal };
    }
    const headers = { "Content-Type": "application/json", "X-Payment-Method": opts.method || "cash" };
    if (opts.ref) headers["X-Client-Ref"] = opts.ref;
    if (opts.clientTime) headers["X-Client-Time"] = opts.clientTime;
    const terminalId = opts.terminalId || (typeof hardwareTerminalId === "function" ? hardwareTerminalId() : "");
    if (terminalId) headers["X-Denquva-Terminal-Id"] = terminalId;
    let signal;
    if (opts.timeoutMs && typeof AbortController !== "undefined") {
      const ctrl = new AbortController();
      setTimeout(() => ctrl.abort(), opts.timeoutMs);
      signal = ctrl.signal;
    }
    const res = await authFetch(`${API_BASE}/api/sales/batch`, {
      method: "POST", headers, signal,
      body: JSON.stringify({ items, discount_percent: Number(opts.discountPercent || 0), payments: opts.payments || undefined }),
    });
    return apiJson(res);
  },

  async addStock(productId, quantity, costPerUnit, supplier, note) {
    if (USE_SAMPLE_DATA) {
      const p = sampleProducts.find(p => p.id === productId);
      p.quantity += quantity;
      return { success: true, new_quantity: p.quantity };
    }
    const res = await authFetch(`${API_BASE}/api/stock-movements`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ product_id: productId, quantity, cost_per_unit: costPerUnit, supplier, note }),
    });
    return apiJson(res);
  },

  async getSales(range = "") {
    if (USE_SAMPLE_DATA) {
      if (!range || range === "all") return sampleSales;
      const now = new Date();
      return sampleSales.filter(s => {
        const d = dbDate(s.sold_at);
        if (range === "today") return d.toDateString() === now.toDateString();
        if (range === "week") return (now - d) / 86400000 <= 7;
        if (range === "month") return d.getMonth() === now.getMonth() && d.getFullYear() === now.getFullYear();
        return true;
      });
    }
    const res = await authFetch(`${API_BASE}/api/sales?range=${range}`);
    return apiJson(res);
  },

  // Undo a sale made by mistake. restock puts the items back in stock.
  async reverseSales(saleIds, { restock = true, reason = "" } = {}) {
    if (USE_SAMPLE_DATA) throw new Error("Reversing a sale is not available in the demo");
    const res = await authFetch(`${API_BASE}/api/sales/reverse`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sale_ids: saleIds, restock, reason }),
    });
    return apiJson(res);
  },

  async getReversals(range = "all") {
    if (USE_SAMPLE_DATA) return [];
    const res = await authFetch(`${API_BASE}/api/sales/reversals?range=${range}`);
    return apiJson(res);
  },

  // ---- Credit sales ----
  async getCreditSales({ search = "", status = "", sort = "date", dir = "desc" } = {}) {
    if (USE_SAMPLE_DATA) {
      let rows = sampleCreditSales;
      if (search) rows = rows.filter(c => c.customer_name.toLowerCase().includes(search.toLowerCase()));
      if (status) rows = rows.filter(c => c.status === status);
      const key = { customer: "customer_name", status: "status", date: "purchase_date", outstanding: "outstanding_amount" }[sort] || "purchase_date";
      rows = [...rows].sort((a, b) => {
        const cmp = a[key] > b[key] ? 1 : a[key] < b[key] ? -1 : 0;
        return dir === "asc" ? cmp : -cmp;
      });
      return rows;
    }
    const params = new URLSearchParams({ search, status, sort, dir });
    const res = await authFetch(`${API_BASE}/api/credit-sales?${params.toString()}`);
    return apiJson(res);
  },

  async createCreditSale(data, opts = {}) {
    if (USE_SAMPLE_DATA) {
      let subtotal = 0;
      const items = [];
      for (const it of data.items) {
        const p = sampleProducts.find(p => p.id === it.product_id);
        if (!p) throw new Error("Product not found");
        if (p.quantity < it.quantity) throw new Error(`Only ${p.quantity} units of ${p.name} are available.`);
        p.quantity -= it.quantity;
        const lineTotal = p.selling_price * it.quantity;
        subtotal += lineTotal;
        items.push({ product_id: p.id, product_name: p.name, quantity: it.quantity, unit_price: p.selling_price, line_total: lineTotal });
      }
      const totalPrice = Math.max(0, subtotal - (Number(data.discount) || 0));
      const record = {
        id: nextCreditSaleId++, customer_name: data.customer_name, discount: Number(data.discount) || 0,
        total_price: totalPrice, outstanding_amount: totalPrice, status: "pending",
        purchase_date: data.purchase_date || new Date().toISOString(), items,
      };
      sampleCreditSales.unshift(record);
      return record;
    }
    const res = await authFetch(`${API_BASE}/api/credit-sales`, {
      method: "POST", headers: { "Content-Type": "application/json", ...(opts.override ? { "X-Override-Limit": "1" } : {}) }, body: JSON.stringify(data),
    });
    return apiJson(res);
  },

  async markCreditSalesPaid(ids, method = "cash") {
    if (USE_SAMPLE_DATA) {
      const updated = [];
      for (const id of ids) {
        const sale = sampleCreditSales.find(c => c.id === id);
        if (!sale || sale.status === "paid") continue;
        sale.status = "paid";
        sale.outstanding_amount = 0;
        const subtotal = sale.items.reduce((s, i) => s + i.line_total, 0);
        const ratio = subtotal > 0 ? sale.total_price / subtotal : 1;
        for (const item of sale.items) {
          const p = sampleProducts.find(p => p.id === item.product_id);
          const unitCost = p ? p.cost_price : 0;
          const amount = item.line_total * ratio;
          sampleSales.unshift({
            id: nextSaleId++, product_id: item.product_id, product_name: item.product_name, quantity: item.quantity,
            unit_price: item.unit_price, unit_cost: unitCost, total_amount: amount,
            estimated_profit: amount - unitCost * item.quantity, sold_at: sale.purchase_date,
          });
        }
        updated.push(id);
      }
      return { updated, skipped: [] };
    }
    const res = await authFetch(`${API_BASE}/api/credit-sales/mark-paid`, {
      method: "PATCH", headers: { "Content-Type": "application/json", "X-Payment-Method": method }, body: JSON.stringify({ ids }),
    });
    return apiJson(res);
  },

  // ---- Debts (what the business owes) ----
  async getDebts() {
    const res = await authFetch(`${API_BASE}/api/debts`);
    return apiJson(res);
  },

  async createDebt(data) {
    const res = await authFetch(`${API_BASE}/api/debts`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data),
    });
    return apiJson(res);
  },

  async addDebtPayment(id, data) {
    const res = await authFetch(`${API_BASE}/api/debts/${id}/payments`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data),
    });
    return apiJson(res);
  },

  async updateDebt(id, data) {
    const res = await authFetch(`${API_BASE}/api/debts/${id}`, {
      method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data),
    });
    return apiJson(res);
  },

  async deleteDebt(id) {
    const res = await authFetch(`${API_BASE}/api/debts/${id}`, { method: "DELETE" });
    return apiJson(res);
  },

  async getDashboard() {
    if (USE_SAMPLE_DATA) {
      const today = new Date().toDateString();
      const todaySales = sampleSales.filter(s => dbDate(s.sold_at).toDateString() === today);
      const thirtyDaysAgo = Date.now() - 30 * 86400000;
      const tallies = new Map();
      for (const s of sampleSales) {
        if (dbDate(s.sold_at).getTime() < thirtyDaysAgo) continue;
        const entry = tallies.get(s.product_id) || { product_id: s.product_id, product_name: s.product_name, units_sold: 0 };
        entry.units_sold += s.quantity;
        tallies.set(s.product_id, entry);
      }
      const topProducts = [...tallies.values()].sort((a, b) => b.units_sold - a.units_sold).slice(0, 8);
      return {
        total_products: sampleProducts.length,
        total_stock: sampleProducts.reduce((a, p) => a + p.quantity, 0),
        today_sales_count: todaySales.reduce((a, s) => a + s.quantity, 0),
        today_revenue: todaySales.reduce((a, s) => a + s.total_amount, 0),
        low_stock_products: sampleProducts.filter(p => p.quantity <= p.low_stock_threshold),
        recent_sales: sampleSales.slice(0, 10),
        top_products: topProducts,
      };
    }
    const res = await authFetch(`${API_BASE}/api/dashboard`);
    return apiJson(res);
  },

  async getInsights() {
    if (USE_SAMPLE_DATA) return null;
    try {
      const res = await authFetch(`${API_BASE}/api/insights`);
      return await apiJson(res);
    } catch (err) {
      console.warn("Business insights unavailable:", err && err.message);
      return null;
    }
  },

  async askAI(question, attachment) {
    if (USE_SAMPLE_DATA) {
      return { answer: "The AI assistant will answer using your real sales data once the Worker and AI key are connected. For now this is sample mode." };
    }
    const res = await authFetch(`${API_BASE}/api/ai`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ question, attachment }),
    });
    return apiJson(res);
  },

  async generateDescription(name, category, extra) {
    if (USE_SAMPLE_DATA) {
      return { description: `${name} — a reliable ${category.toLowerCase() || "product"} your customers ask for regularly.` };
    }
    const res = await authFetch(`${API_BASE}/api/ai/product-description`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name, category, extra }),
    });
    return apiJson(res);
  },

  async getSettings() {
    if (USE_SAMPLE_DATA) {
      return sampleSettings;
    }
    const res = await authFetch(`${API_BASE}/api/settings`);
    return apiJson(res);
  },

  async updateSettings(data) {
    if (USE_SAMPLE_DATA) {
      Object.assign(sampleSettings, data);
      return sampleSettings;
    }
    const res = await authFetch(`${API_BASE}/api/settings`, {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data),
    });
    return apiJson(res);
  },

  async signup({ shop_name, email, password, security_question, security_answer, turnstile_token, terms_accepted, terms_version }) {
    const res = await fetch(`${API_BASE}/auth/signup`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ shop_name, email, password, security_question, security_answer, turnstile_token, terms_accepted, terms_version }),
    });
    return apiJson(res);
  },

  async login({ email, password }) {
    const res = await fetch(`${API_BASE}/auth/login`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password }),
    });
    return apiJson(res);
  },

  async me() {
    const res = await authFetch(`${API_BASE}/auth/me`);
    return apiJson(res);
  },

  async resumePayment() {
    const res = await authFetch(`${API_BASE}/paystack/resume`, { method: "POST" });
    return apiJson(res);
  },

  async cancelSubscription() {
    const res = await authFetch(`${API_BASE}/paystack/cancel`, { method: "POST" });
    return apiJson(res);
  },

  async deleteAccount(current_password) {
    const res = await authFetch(`${API_BASE}/auth/delete-account`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ current_password }),
    });
    return apiJson(res);
  },

  async changePassword(current_password, new_password) {
    const res = await authFetch(`${API_BASE}/auth/change-password`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ current_password, new_password }),
    });
    return apiJson(res);
  },

  async transcribeAudio(audio_base64, mime_type) {
    if (USE_SAMPLE_DATA) {
      return { text: "" };
    }
    const res = await authFetch(`${API_BASE}/api/ai/transcribe`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ audio_base64, mime_type }),
    });
    return apiJson(res);
  },

  async getSecurityQuestion(email) {
    const res = await fetch(`${API_BASE}/auth/security-question?email=${encodeURIComponent(email)}`);
    return apiJson(res);
  },

  async resetPasswordWithAnswer(email, answer, new_password) {
    const res = await fetch(`${API_BASE}/auth/reset-password-with-answer`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, answer, new_password }),
    });
    return apiJson(res);
  },

  async updateSecurityQuestion(current_password, security_question, security_answer) {
    const res = await authFetch(`${API_BASE}/auth/update-security-question`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ current_password, security_question, security_answer }),
    });
    return apiJson(res);
  },

  async listShops() {
    if (USE_SAMPLE_DATA) return [{ id: 1, shop_name: sampleSettings.business_name, is_owner: true }];
    const res = await authFetch(`${API_BASE}/api/shops`);
    return apiJson(res);
  },

  async createShop(shop_name) {
    const res = await authFetch(`${API_BASE}/api/shops`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ shop_name }),
    });
    return apiJson(res);
  },

  async duplicateShop(id) {
    const res = await authFetch(`${API_BASE}/api/shops/${id}/duplicate`, { method: "POST" });
    return apiJson(res);
  },

  async deleteShop(id) {
    const res = await authFetch(`${API_BASE}/api/shops/${id}`, { method: "DELETE" });
    return apiJson(res);
  },

  async uploadDocument(data, mime_type, label) {
    const res = await authFetch(`${API_BASE}/api/documents`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ data, mime_type, label }),
    });
    return apiJson(res);
  },

  async updateDocumentLabel(id, label) {
    const res = await authFetch(`${API_BASE}/api/documents/${id}`, {
      method: "PATCH", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ label }),
    });
    return apiJson(res);
  },

  async markDocumentApplied(id) {
    const res = await authFetch(`${API_BASE}/api/documents/${id}`, {
      method: "PATCH", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ applied: true }),
    });
    return apiJson(res);
  },

  async listDocuments() {
    if (USE_SAMPLE_DATA) return [];
    const res = await authFetch(`${API_BASE}/api/documents`);
    return apiJson(res);
  },

  async deleteDocument(id) {
    const res = await authFetch(`${API_BASE}/api/documents/${id}`, { method: "DELETE" });
    return apiJson(res);
  },

  async importProducts(rows) {
    const res = await authFetch(`${API_BASE}/api/import/products`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ rows }),
    });
    return apiJson(res);
  },

  async importSales(rows) {
    const res = await authFetch(`${API_BASE}/api/import/sales`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ rows }),
    });
    return apiJson(res);
  },

  async importStock(rows) {
    const res = await authFetch(`${API_BASE}/api/import/stock`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ rows }),
    });
    return apiJson(res);
  },

  async smartMapImport(import_type, headers, sample_rows) {
    const res = await authFetch(`${API_BASE}/api/import/smart-map`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ import_type, headers, sample_rows }),
    });
    return apiJson(res);
  },
};

// ---------------- APP STATE & ROUTING ----------------

const NAV_ICON_SVG = {
  dashboard: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="9" rx="1.5"/><rect x="14" y="3" width="7" height="5" rx="1.5"/><rect x="14" y="12" width="7" height="9" rx="1.5"/><rect x="3" y="16" width="7" height="5" rx="1.5"/></svg>`,
  products: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"/><path d="m3.3 7 8.7 5 8.7-5"/><path d="M12 22V12"/></svg>`,
  sales: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 2v20l2-1 2 1 2-1 2 1 2-1 2 1 2-1 2 1V2l-2 1-2-1-2 1-2-1-2 1-2-1-2 1Z"/><path d="M8 7h8"/><path d="M8 11h8"/><path d="M8 15h5"/></svg>`,
  credit: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>`,
  debts: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h13a1 1 0 0 1 1 1v3"/><path d="M3 7v11a2 2 0 0 0 2 2h14a1 1 0 0 0 1-1v-3"/><path d="M21 10h-5a2 2 0 0 0 0 4h5z"/></svg>`,
  ai: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z"/></svg>`,
  settings: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/></svg>`,
};

NAV_ICON_SVG.delivery = `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7h11v11H3z"/><path d="M14 11h4l3 3v4h-7z"/><circle cx="7.5" cy="19" r="1.5"/><circle cx="18" cy="19" r="1.5"/><path d="M6 10h5M6 13h3"/></svg>`;
NAV_ICON_SVG.hardwarePos = `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="14" rx="2"/><path d="M7 21h10M12 17v4M7 8h10M7 12h4"/><circle cx="17" cy="12" r="1"/></svg>`;

const NAV_ALL = [
  { id: "dashboard", label: "Dashboard", icon: NAV_ICON_SVG.dashboard, hint: "Today's sales, revenue, and low stock at a glance", short: "Home" },
  { id: "products", label: "Products", icon: NAV_ICON_SVG.products, hint: "Add, edit, sell, and restock your products" },
  { id: "hardware-pos", label: "Counter POS", icon: NAV_ICON_SVG.hardwarePos, hint: "Counter sales, barcode scanning, and receipt printing", short: "POS" },
  { id: "sales", label: "Sales", icon: NAV_ICON_SVG.sales, hint: "Your sales history and estimated profit" },
  { id: "delivery", label: "Deliveries", icon: NAV_ICON_SVG.delivery, hint: "Manage customer delivery requests and live tracking", short: "Delivery" },
  { id: "credit", label: "Credit Sales", icon: NAV_ICON_SVG.credit, hint: "Products given on credit, and who still owes you", short: "Credit" },
  { id: "debts", label: "Debts", icon: NAV_ICON_SVG.debts, hint: "People and suppliers you owe, with payments recorded" },
  { id: "ai", label: "AI Assistant", icon: NAV_ICON_SVG.ai, hint: "Ask questions about your business, by typing or speaking", short: "AI" },
  { id: "settings", label: "Settings", icon: NAV_ICON_SVG.settings, hint: "Shop name, logo, currency, password, and subscription" },
];

// Staff see fewer pages. The server enforces this too.
const STAFF_VIEWS = ["dashboard", "products", "hardware-pos", "sales", "delivery", "credit", "settings"];
let NAV_ITEMS = NAV_ALL;
function xApplyRole() {
  NAV_ITEMS = isStaff() ? NAV_ALL.filter(i => STAFF_VIEWS.includes(i.id)) : NAV_ALL;
  if (!NAV_ITEMS.some(i => i.id === currentView)) currentView = "dashboard";
}

let currentView = "dashboard";

function setView(view) {
  currentView = view;
  render();
}

// A password field with a Show/Hide toggle, so the person can check
// what they actually typed instead of guessing at hidden dots.
function passwordFieldHtml(id, placeholder, extraAttrs = "") {
  return `
    <div class="relative">
      <input id="${id}" type="password" placeholder="${placeholder}" class="w-full border border-black/10 rounded-xl px-3 py-2.5 pr-14" ${extraAttrs} />
      <button type="button" onclick="togglePasswordVisibility('${id}', this)" class="absolute right-3 top-1/2 -translate-y-1/2 text-ink/40 text-xs font-semibold">Show</button>
    </div>`;
}

function togglePasswordVisibility(id, btn) {
  const input = document.getElementById(id);
  if (!input) return;
  if (input.type === "password") {
    input.type = "text";
    btn.textContent = "Hide";
  } else {
    input.type = "password";
    btn.textContent = "Show";
  }
}

function toast(message) {
  const el = document.getElementById("toast");
  el.textContent = message;
  el.classList.remove("hidden");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.add("hidden"), 2600);
}

function renderNav() {
  const sidebar = document.getElementById("sidebar-nav");
  const bottom = document.getElementById("bottom-nav");
  sidebar.innerHTML = NAV_ITEMS.map(item => `
    <div class="nav-item ${currentView === item.id ? "active" : ""}" onclick="setView('${item.id}')" title="${item.hint}">
      <span>${item.icon}</span><span>${escapeHtml(item.label)}</span>
    </div>`).join("");
  bottom.innerHTML = NAV_ITEMS.map(item => `
    <div class="bottom-nav-item ${currentView === item.id ? "active" : ""}" onclick="setView('${item.id}')" title="${item.hint}">
      <span>${item.icon}</span><span>${item.short || item.label}</span>
    </div>`).join("");
  document.getElementById("mobile-title").textContent = NAV_ITEMS.find(i => i.id === currentView).label;
  const lo = document.getElementById("staff-logout");
  if (lo) lo.classList.toggle("hidden", !authToken);
  if (authToken) sidebar.innerHTML += `<div class="nav-item" onclick="logout()" title="Log out"><span>⎋</span><span>Log out</span></div>`;
}

function hideNav() {
  document.getElementById("sidebar-aside")?.classList.add("!hidden");
  document.getElementById("bottom-nav")?.classList.add("!hidden");
  document.getElementById("mobile-header")?.classList.add("!hidden");
}

function showNav() {
  document.getElementById("sidebar-aside")?.classList.remove("!hidden");
  document.getElementById("bottom-nav")?.classList.remove("!hidden");
  document.getElementById("mobile-header")?.classList.remove("!hidden");
}

function isSessionUsable(shop) {
  if (shop.subscription_status === "active") return true;
  if (shop.subscription_status === "trial" && shop.trial_ends_at) {
    return new Date(shop.trial_ends_at).getTime() > Date.now();
  }
  return false;
}

// While a shop is on the free trial, quietly check every so often
// whether they've actually subscribed, so the trial banner disappears
// on its own instead of sticking around until the next full login.
let lastTrialStatusCheck = 0;
async function maybeRefreshTrialStatus() {
  if (!currentShop || currentShop.subscription_status !== "trial") return;
  const now = Date.now();
  if (now - lastTrialStatusCheck < 60000) return;
  lastTrialStatusCheck = now;
  try {
    const updated = await Api.me();
    const wasTrial = currentShop.subscription_status === "trial";
    currentShop = updated;
    if (wasTrial && updated.subscription_status !== "trial") render();
  } catch {
    // Non critical, just try again next time.
  }
}

// Replaces a container's HTML but keeps the cursor in whichever input the
// person was typing in, so re-rendering on every keystroke feels normal.
function setHtmlKeepingFocus(el, html) {
  const ae = document.activeElement;
  const keep = ae && ae.id && el.contains(ae)
    ? { id: ae.id, start: typeof ae.selectionStart === "number" ? ae.selectionStart : null, end: ae.selectionEnd }
    : null;
  el.innerHTML = html;
  if (keep) {
    const node = document.getElementById(keep.id);
    if (node) {
      node.focus();
      if (keep.start !== null) { try { node.setSelectionRange(keep.start, keep.end); } catch {} }
    }
  }
}

let renderSeq = 0;
let lastPaintedView = null; // "<shopId>:<view>"
let backgroundRefreshStarted = false;

// Refresh shop, plan and settings quietly after the screen is already up.
async function refreshSessionInBackground() {
  if (backgroundRefreshStarted) return;
  backgroundRefreshStarted = true;
  let needsRender = false;
  try {
    const fresh = await Api.me();
    const wasUsable = currentShop ? isSessionUsable(currentShop) : true;
    currentShop = fresh;
    writeCache(CACHE_KEYS.shop, fresh);
    if (!activeShopId) {
      activeShopId = String(fresh.id);
      localStorage.setItem("denquva_active_shop_id", activeShopId);
    }
    if (wasUsable !== isSessionUsable(fresh)) needsRender = true;
  } catch (err) {
    if (err.status === 401) { logout({ expired: true }); return; }
  }
  if (!isStaff()) {
    try {
      const freshSettings = await Api.getSettings();
      if (JSON.stringify(freshSettings) !== JSON.stringify(shopSettings)) {
        shopSettings = freshSettings;
        needsRender = true;
      }
      writeCache(CACHE_KEYS.settings, freshSettings);
    } catch {}
  }
  if (needsRender) render();
}

async function render() {
  const seq = ++renderSeq;
  const app = document.getElementById("app");
  const stale = () => seq !== renderSeq;

  // Sample mode has no Worker to log into, so it skips straight to the app.
  if (!USE_SAMPLE_DATA) {
    if (!authToken) {
      hideNav();
      const html = await ViewAuth();
      if (stale()) return;
      app.classList.remove("is-stale");
      document.body.classList.add("auth-screen");
      app.classList.toggle("landing-wide", authMode === "landing");
      app.innerHTML = html;
      window.scrollTo(0, 0);
      lastPaintedView = null;
      revealFooter();
      if (authMode === "signup") mountTurnstile();
      return;
    }
    document.body.classList.remove("auth-screen");
    app.classList.remove("landing-wide");

    // Paint from the last known session immediately, verify in the background.
    let shopFromCache = false;
    if (!currentShop) {
      const cachedShop = readCache(CACHE_KEYS.shop);
      if (cachedShop && cachedShop.id !== undefined) {
        shopFromCache = true;
        currentShop = cachedShop;
        if (!activeShopId) activeShopId = String(cachedShop.id);
        shopSettings = isStaff() ? {} : (shopSettings || readCache(CACHE_KEYS.settings));
      } else {
        app.innerHTML = SKELETON_HTML;
        revealFooter();
        try {
          const me = await Api.me();
          if (stale()) return;
          currentShop = me;
          writeCache(CACHE_KEYS.shop, me);
          if (!activeShopId) {
            activeShopId = String(me.id);
            localStorage.setItem("denquva_active_shop_id", activeShopId);
          }
        } catch (err) {
          if (stale()) return;
          if (err.status === 401) {
            logout({ expired: true });
          } else {
            hideNav();
            app.innerHTML = `
              <div class="max-w-sm mx-auto mt-16 text-center">
                <div class="flex justify-center mb-3"><svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="text-ink/40"><path d="M2 2 22 22"/><path d="M8.5 16.5a5 5 0 0 1 7 0"/><path d="M5 12.9a10 10 0 0 1 5.17-2.69"/><path d="M19 12.9a10 10 0 0 0-2.26-1.94"/><path d="M10.71 5.05A16 16 0 0 1 22.58 9"/><path d="M1.42 9a15.91 15.91 0 0 1 4.7-2.88"/><path d="M8.53 16.11a6 6 0 0 1 6.95 0"/><line x1="12" y1="20" x2="12.01" y2="20"/></svg></div>
                <h1 class="font-display text-xl font-extrabold mb-2">Can't reach Denquva</h1>
                <p class="text-sm text-ink/50 mb-5">Check your connection and try again. You're still logged in.</p>
                <button onclick="render()" class="w-full bg-primary text-white font-semibold py-2.5 rounded-xl">Retry</button>
              </div>`;
          }
          return;
        }
      }
    }
    // Never lock someone out on saved data alone: confirm with the server first.
    if (!isSessionUsable(currentShop) && shopFromCache) {
      try {
        const fresh = await Api.me();
        if (stale()) return;
        currentShop = fresh;
        writeCache(CACHE_KEYS.shop, fresh);
      } catch (err) {
        if (stale()) return;
        if (err.status === 401) { logout({ expired: true }); return; }
      }
    }
    window.xReadOnly = !isSessionUsable(currentShop) && xInGrace(currentShop);
    if (!isSessionUsable(currentShop) && !window.xReadOnly) {
      hideNav();
      const html = await ViewPaymentPending();
      if (stale()) return;
      app.classList.remove("is-stale");
      app.innerHTML = html;
      lastPaintedView = null;
      revealFooter();
      return;
    }
    maybeRefreshTrialStatus();
  }

  xApplyRole();
  showNav();
  renderNav();
  const view = currentView;
  app.classList.toggle("wide-view", view === "products");
  const paintKey = `${activeShopId}:${view}`;
  const sameView = lastPaintedView === paintKey && app.children.length > 0 && !app.querySelector(".skel-wrap");
  let showingSnapshot = false;

  if (!sameView) {
    const snap = USE_SAMPLE_DATA ? null : readSnapshot(view);
    if (snap) {
      app.innerHTML = snap;
      app.classList.add("is-stale");
      showingSnapshot = true;
    } else {
      app.classList.remove("is-stale");
      app.innerHTML = SKELETON_HTML;
    }
  }
  revealFooter();

  if (!USE_SAMPLE_DATA && !backgroundRefreshStarted) refreshSessionInBackground();

  if (!shopSettings) {
    if (isStaff()) shopSettings = {};
    else {
      try { shopSettings = USE_SAMPLE_DATA ? sampleSettings : await Api.getSettings(); writeCache(CACHE_KEYS.settings, shopSettings); }
      catch { shopSettings = {}; }
    }
    if (stale()) return;
  }

  try {
    let html = "";
    if (view === "dashboard") html = await ViewDashboard();
    if (view === "products") html = await ViewProducts();
    if (view === "hardware-pos") html = await hardwarePosView();
    if (view === "sales") html = await ViewSales();
    if (view === "delivery") html = await ViewDelivery();
    if (view === "credit") html = await ViewCredit();
    if (view === "debts") html = await ViewDebts();
    if (view === "ai") html = await ViewAI();
    if (view === "settings") html = await ViewSettings();
    if (stale()) return;
    app.classList.remove("is-stale");
    // Keep the cursor in a search box that triggers its own re-render while typing.
    const ae = document.activeElement;
    const keep = ae && ae.id && app.contains(ae) && typeof ae.selectionStart === "number"
      ? { id: ae.id, start: ae.selectionStart, end: ae.selectionEnd } : null;
    app.innerHTML = html;
    if (keep) {
      const el = document.getElementById(keep.id);
      if (el) { el.focus(); try { el.setSelectionRange(keep.start, keep.end); } catch {} }
    }
    lastPaintedView = paintKey;
    if (!USE_SAMPLE_DATA) writeSnapshot(view, html);
    if (view === "ai" && pendingAIQuestion) {
      const input = document.getElementById("ai-input");
      if (input) input.value = pendingAIQuestion;
      pendingAIQuestion = null;
    }
  } catch (err) {
    if (stale()) return;
    if (showingSnapshot) {
      // Offline or slow: keep the last saved screen readable instead of erasing it.
      app.classList.remove("is-stale");
      toast("Showing last saved data. Will refresh when you're back online.");
      lastPaintedView = null; // retry fully on the next render or when back online
      return;
    }
    app.classList.remove("is-stale");
    app.innerHTML = `<div class="text-center py-16"><p class="text-danger mb-4">Something went wrong: ${escapeHtml(err.message)}</p><button onclick="render()" class="bg-primary text-white font-semibold px-5 py-2.5 rounded-xl">Retry</button></div>`;
  }
}

// ---------------- AUTH & BILLING VIEWS ----------------

// "landing" for first time visitors, then "login" / "signup" / "forgot".
// Anyone who has already used Denquva on this device goes straight to login.
let authMode = localStorage.getItem("denquva_returning") ? "login" : "landing";

function goAuth(mode) {
  authMode = mode;
  if (mode === "login" || mode === "signup") localStorage.setItem("denquva_returning", "1");
  render();
}

function openLegal(event, key) {
  event.preventDefault();
  showFooterInfo(key);
}

// ---- Cloudflare Turnstile (human check on registration) ----
let turnstileToken = null;
let turnstileWidgetId = null;
let turnstileScript = null;

function loadTurnstile() {
  if (window.turnstile) return Promise.resolve();
  if (turnstileScript) return turnstileScript;
  turnstileScript = new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    s.async = true;
    s.onload = resolve;
    s.onerror = () => { turnstileScript = null; reject(new Error("Turnstile failed to load")); };
    document.head.appendChild(s);
  });
  return turnstileScript;
}

async function mountTurnstile() {
  turnstileToken = null;
  turnstileWidgetId = null;
  const box = document.getElementById("turnstile-box");
  if (!box || !TURNSTILE_SITE_KEY) return;
  try {
    await loadTurnstile();
    if (!box.isConnected) return; // user left the sign up form while it loaded
    turnstileWidgetId = window.turnstile.render(box, {
      sitekey: TURNSTILE_SITE_KEY,
      callback: (t) => { turnstileToken = t; },
      "expired-callback": () => { turnstileToken = null; },
      "error-callback": () => { turnstileToken = null; },
    });
  } catch {
    box.innerHTML = `<p class="text-xs text-danger">Human verification could not load. Check your connection and <a href="#" class="underline" onclick="event.preventDefault(); mountTurnstile()">try again</a>.</p>`;
  }
}

function resetTurnstile() {
  turnstileToken = null;
  try { if (turnstileWidgetId !== null && window.turnstile) window.turnstile.reset(turnstileWidgetId); } catch {}
}

const LANDING_ICONS = {
  box: '<path d="M21 8 12 3 3 8v8l9 5 9-5V8Z"/><path d="m3 8 9 5 9-5M12 13v8"/>',
  cart: '<circle cx="9" cy="20" r="1.5"/><circle cx="18" cy="20" r="1.5"/><path d="M2 3h3l2.5 12h11L21 7H6"/>',
  card: '<rect x="2" y="5" width="20" height="14" rx="3"/><path d="M2 10h20M6 15h4"/>',
  spark: '<path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8L12 3Z"/>',
  upload: '<path d="M12 16V4m0 0L7 9m5-5 5 5M4 20h16"/>',
  shops: '<path d="M3 9l1.5-5h15L21 9M3 9v11h18V9M3 9h18M9 20v-6h6v6"/>',
};
function landingIcon(name) {
  return `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${LANDING_ICONS[name]}</svg>`;
}

function ViewLanding() {
  const features = [
    ["box", "Inventory", "Products, stock levels, prices and a full record of every stock change."],
    ["cart", "Fast sales", "Sell several items in one cart and see revenue and profit as you go."],
    ["card", "Credit and debts", "Track who owes you, and keep a record of who you owe and what you have paid."],
    ["spark", "AI assistant", "Ask questions about your business, or snap a receipt and let it read it."],
    ["upload", "Easy import", "Bring your products, sales and stock in from CSV or Excel files."],
    ["shops", "Multiple shops", "Run several shops or branches from one account."],
  ].map(([icon, title, text]) => `
    <div class="lp-card"><div class="lp-icon">${landingIcon(icon)}</div><h3>${title}</h3><p>${text}</p></div>`).join("");

  return `
    <div class="lp">
      <nav class="lp-nav">
        <span class="lp-brand"><img src="icons/icon-192.png" alt="" width="32" height="32" class="lp-logo-img" /><span class="lp-logo">Denquva</span></span>
        <button onclick="goAuth('login')" class="lp-link">Log in</button>
      </nav>

      <section class="lp-hero">
        <h1>Run your shop with confidence.</h1>
        <p>Denquva helps you manage products, stock, sales, profit and customer credit in one place, with an AI assistant that answers questions about your business.</p>
        <div class="lp-cta">
          <button onclick="goAuth('signup')" class="lp-btn lp-btn-primary">Create account</button>
          <button onclick="goAuth('login')" class="lp-btn lp-btn-ghost">Log in</button>
        </div>
        <small>Free for 7 days. No card needed to start.</small>
      </section>

      <section class="lp-section">
        <h2>How it works</h2>
        <div class="lp-steps">
          <div class="lp-step"><span>1</span><h3>Create your account</h3><p>Sign up with your email and add your shop. It takes about a minute.</p></div>
          <div class="lp-step"><span>2</span><h3>Add your stock</h3><p>Enter products one by one, or import them from a spreadsheet.</p></div>
          <div class="lp-step"><span>3</span><h3>Sell and track</h3><p>Record sales and credit, then watch revenue and profit update live.</p></div>
        </div>
      </section>

      <section class="lp-section">
        <h2>Main features</h2>
        <div class="lp-grid">${features}</div>
      </section>

      <section class="lp-final">
        <h2>Ready to know your numbers?</h2>
        <div class="lp-cta">
          <button onclick="goAuth('signup')" class="lp-btn lp-btn-light">Create account</button>
          <button onclick="goAuth('login')" class="lp-btn lp-btn-outline">Log in</button>
        </div>
      </section>
    </div>`;
}

async function ViewAuth() {
  if (authMode === "forgot") return ViewForgotPassword();
  if (authMode === "landing") return ViewLanding();
  if (authMode === "staff") return xViewStaffLogin();
  if (authMode === "recover") return xViewRecover();
  const signup = authMode === "signup";
  return `
    <div class="max-w-sm mx-auto mt-10 md:mt-20">
      <div class="text-center mb-6">
        <h1 class="brand-row brand-row-center font-display text-3xl font-extrabold text-primary-dark"><img src="icons/icon-192.png" alt="" width="36" height="36" class="brand-logo brand-logo-lg" /><span>Denquva</span></h1>
        <p class="text-sm text-ink/50 mt-1">Your whole business covered.</p>
      </div>
      <div class="flex bg-black/5 rounded-full p-1 mb-5">
        <button onclick="goAuth('login')" class="flex-1 py-2 rounded-full text-sm font-semibold ${!signup ? "bg-white shadow-sm" : "text-ink/50"}">Log in</button>
        <button onclick="goAuth('signup')" class="flex-1 py-2 rounded-full text-sm font-semibold ${signup ? "bg-white shadow-sm" : "text-ink/50"}">Sign up</button>
      </div>
      <div class="card p-4 space-y-3">
        ${signup ? `<input id="auth-shopname" placeholder="Shop name" autocomplete="organization" class="w-full border border-black/10 rounded-xl px-3 py-2.5" />` : ""}
        <input id="auth-email" type="email" inputmode="email" autocomplete="email" placeholder="Email" class="w-full border border-black/10 rounded-xl px-3 py-2.5" />
        ${passwordFieldHtml("auth-password", signup ? "Choose a password (6+ characters)" : "Password", `autocomplete="${signup ? "new-password" : "current-password"}" onkeydown="if(event.key==='Enter') submitAuth()"`)}
        ${signup ? `
          <input id="auth-security-question" placeholder="A security question only you'd know the answer to" class="w-full border border-black/10 rounded-xl px-3 py-2.5" />
          <input id="auth-security-answer" placeholder="Your answer" class="w-full border border-black/10 rounded-xl px-3 py-2.5" />
          <label class="flex items-start gap-2 text-xs text-ink/70 cursor-pointer">
            <input id="auth-terms" type="checkbox" style="width:18px;height:18px;flex:none;margin-top:1px;accent-color:#0F6B4C" />
            <span>I agree to the
              <a href="#" onclick="openLegal(event,'terms')" class="text-primary underline">Terms of Service</a> and
              <a href="#" onclick="openLegal(event,'privacy')" class="text-primary underline">Privacy Policy</a>.</span>
          </label>
          <div id="turnstile-box" style="min-height:0"></div>
        ` : ""}
        <button id="auth-submit-btn" onclick="submitAuth()" class="w-full bg-primary text-white font-semibold py-2.5 rounded-xl">
          ${signup ? "Create account" : "Log in"}
        </button>
        ${!signup ? `<button onclick="goAuth('forgot')" class="w-full text-xs text-primary underline text-center">Forgot your password?</button>` : ""}
        ${!signup ? `<button onclick="goAuth('staff')" class="w-full text-xs text-ink/60 underline text-center">Staff login</button>` : ""}
      </div>
      <p class="text-xs text-ink/40 text-center mt-4">${signup ? "Free for 7 days, no card needed to start." : ""}</p>
      <button onclick="goAuth('landing')" class="block mx-auto mt-2 text-xs text-ink/50 underline">What is Denquva?</button>
    </div>
  `;
}

let forgotStep = "email"; // then "answer"
let forgotEmail = "";
let forgotQuestion = "";

function ViewForgotPassword() {
  return `
    <div class="max-w-sm mx-auto mt-10 md:mt-20">
      <div class="text-center mb-6">
        <h1 class="font-display text-3xl font-extrabold text-primary-dark">Denquva</h1>
        <p class="text-sm text-ink/50 mt-1">Reset your password</p>
      </div>
      <div class="card p-4 space-y-3">
        ${forgotStep === "email" ? `
          <input id="forgot-email" type="email" placeholder="Email" class="w-full border border-black/10 rounded-xl px-3 py-2.5"
            onkeydown="if(event.key==='Enter') submitForgotEmail()" />
          <button id="forgot-submit-btn" onclick="submitForgotEmail()" class="w-full bg-primary text-white font-semibold py-2.5 rounded-xl">Continue with security question</button>
          <button onclick="goAuth('recover')" class="w-full text-xs text-primary underline text-center">I have a recovery code instead</button>
        ` : `
          <p class="text-sm font-medium">${forgotQuestion}</p>
          <input id="forgot-answer" placeholder="Your answer" class="w-full border border-black/10 rounded-xl px-3 py-2.5" />
          ${passwordFieldHtml("forgot-new-password", "New password")}
          ${passwordFieldHtml("forgot-confirm-password", "Confirm new password")}
          <button id="forgot-submit-btn" onclick="submitForgotAnswer()" class="w-full bg-primary text-white font-semibold py-2.5 rounded-xl">Update password</button>
        `}
        <button onclick="forgotStep='email'; goAuth('login')" class="w-full text-xs text-ink/50 underline text-center">Back to log in</button>
      </div>
    </div>
  `;
}

async function submitForgotEmail() {
  const email = document.getElementById("forgot-email").value.trim();
  if (!email) { toast("Enter your email"); return; }
  const btn = document.getElementById("forgot-submit-btn");
  btn.disabled = true;
  btn.classList.add("opacity-60");
  btn.textContent = "Checking…";
  try {
    const { question } = await Api.getSecurityQuestion(email);
    forgotEmail = email;
    forgotQuestion = question;
    forgotStep = "answer";
    render();
  } catch (err) {
    toast(err.message);
    btn.disabled = false;
    btn.classList.remove("opacity-60");
    btn.textContent = "Continue";
  }
}

async function submitForgotAnswer() {
  const answer = document.getElementById("forgot-answer").value.trim();
  const next = document.getElementById("forgot-new-password").value;
  const confirm = document.getElementById("forgot-confirm-password").value;
  if (!answer) { toast("Enter your answer"); return; }
  if (!next || next.length < 6) { toast("Password must be at least 6 characters"); return; }
  if (next !== confirm) { toast("Passwords don't match"); return; }

  const btn = document.getElementById("forgot-submit-btn");
  btn.disabled = true;
  btn.classList.add("opacity-60");
  btn.textContent = "Updating…";
  try {
    await Api.resetPasswordWithAnswer(forgotEmail, answer, next);
    authMode = "login";
    forgotStep = "email";
    toast("Password updated, log in with your new password.");
    render();
  } catch (err) {
    toast(err.message);
    btn.disabled = false;
    btn.classList.remove("opacity-60");
    btn.textContent = "Update password";
  }
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

async function submitAuth() {
  const email = document.getElementById("auth-email").value.trim();
  const password = document.getElementById("auth-password").value;
  if (!email || !password) { toast("Email and password are required"); return; }
  if (!EMAIL_RE.test(email)) { toast("Enter a valid email address"); return; }

  // Validate every sign up field before the button locks.
  let signupData = null;
  if (authMode === "signup") {
    const shop_name = document.getElementById("auth-shopname").value.trim();
    const security_question = document.getElementById("auth-security-question").value.trim();
    const security_answer = document.getElementById("auth-security-answer").value.trim();
    if (!shop_name) { toast("Shop name is required"); return; }
    if (password.length < 6) { toast("Password must be at least 6 characters"); return; }
    if (!security_question || !security_answer) { toast("A security question and answer are required, they're how you recover your password"); return; }
    if (!document.getElementById("auth-terms").checked) { toast("Please agree to the Terms of Service and Privacy Policy"); return; }
    if (TURNSTILE_SITE_KEY && !turnstileToken) { toast("Please complete the human verification"); return; }
    signupData = { shop_name, email, password, security_question, security_answer };
  }

  const btn = document.getElementById("auth-submit-btn");
  const originalLabel = btn.textContent;
  btn.disabled = true;
  btn.classList.add("opacity-60");
  btn.textContent = authMode === "signup" ? "Creating account…" : "Logging in…";
  const restoreBtn = () => {
    btn.disabled = false;
    btn.classList.remove("opacity-60");
    btn.textContent = originalLabel;
  };

  try {
    if (authMode === "signup") {
      const result = await Api.signup({
        ...signupData,
        turnstile_token: turnstileToken,
        terms_accepted: true,
        terms_version: TERMS_VERSION,
      });
      authToken = result.token;
      localStorage.setItem("denquva_token", authToken);
      localStorage.setItem("denquva_returning", "1");
      if (result.authorization_url) {
        window.location.href = result.authorization_url;
        return;
      }
      toast(result.error || "Account created, enjoy your free trial!");
      currentShop = null;
      render();
    } else {
      const result = await Api.login({ email, password });
      authToken = result.token;
      localStorage.setItem("denquva_token", authToken);
      localStorage.setItem("denquva_returning", "1");
      currentShop = null;
      render();
    }
  } catch (err) {
    toast(err.message);
    if (authMode === "signup") resetTurnstile(); // tokens are single use
    restoreBtn();
  }
}

async function ViewPaymentPending() {
  const status = currentShop?.subscription_status;
  const isTrialExpired = status === "trial";
  const message = isTrialExpired
    ? "Your 7 day free trial has ended. Subscribe to keep using Denquva."
    : status === "past_due"
    ? "Your last payment didn't go through. Renew to keep using Denquva."
    : status === "canceled"
    ? "Your subscription was canceled. Resubscribe to keep using Denquva."
    : "Complete your payment to start using Denquva.";
  return `
    <div class="max-w-sm mx-auto mt-16 text-center">
      <div class="flex justify-center mb-3">${isTrialExpired
        ? `<svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="text-primary"><circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/></svg>`
        : `<svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="text-amber"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>`
      }</div>
      <h1 class="font-display text-xl font-extrabold mb-2">${isTrialExpired ? "Trial complete" : "Almost there"}</h1>
      <p class="text-sm text-ink/50 mb-5">${message}</p>
      <button onclick="resumePaymentFlow()" class="w-full bg-primary text-white font-semibold py-2.5 rounded-xl mb-3">Continue to payment</button>
      <button onclick="refreshSession()" class="w-full border border-black/10 py-2.5 rounded-xl font-semibold mb-3">I already paid, refresh</button>
      <button onclick="xDownloadBackup()" class="w-full border border-black/10 py-2.5 rounded-xl font-semibold mb-3">Download my data</button>
      <button onclick="xOpenSupport()" class="w-full border border-black/10 py-2.5 rounded-xl font-semibold mb-3">Contact support</button>
      <button onclick="logout()" class="text-xs text-ink/40 underline">Log out</button>
      <button onclick="openDeleteAccount()" class="block mx-auto mt-4 text-xs text-danger underline">Delete account</button>
    </div>
  `;
}

async function resumePaymentFlow() {
  try {
    const result = await Api.resumePayment();
    window.location.href = result.authorization_url;
  } catch (err) {
    toast(err.message);
  }
}

async function refreshSession() {
  try {
    const updated = await Api.me();
    currentShop = updated;
    if (isSessionUsable(updated)) {
      toast("Payment confirmed!");
    } else {
      toast("Still not showing as paid yet. This can take a minute after paying, try again shortly.");
    }
    render();
  } catch (err) {
    toast("Could not check your status. Check your connection and try again.");
  }
}

// ---------------- DASHBOARD VIEW ----------------

// Always visible in Settings, unlike the trial banner (which only
// covers the trial-to-active transition), so a subscribed owner has a
// permanent place that confirms they're paid up, billed quarterly.
function subscriptionCardHtml() {
  const status = currentShop?.subscription_status;
  if (status === "active") {
    return `
    <div class="card p-4 mt-4">
      <h2 class="font-display font-bold mb-1">Subscription</h2>
      <p class="text-sm text-ink/50 mb-3">Billed quarterly.</p>
      <button disabled class="w-full bg-primary-light text-primary-dark font-semibold py-2.5 rounded-xl cursor-default mb-2">Subscribed</button>
      <button onclick="cancelSubscriptionFlow()" class="w-full text-xs text-ink/40 underline">Cancel subscription</button>
    </div>`;
  }
  const message = status === "trial"
    ? "You're on the free trial. Subscribe anytime to keep going past it."
    : "Subscribe to keep using Denquva.";
  return `
    <div class="card p-4 mt-4">
      <h2 class="font-display font-bold mb-1">Subscription</h2>
      <p class="text-sm text-ink/50 mb-3">${message}</p>
      <button onclick="resumePaymentFlow()" class="w-full bg-primary text-white font-semibold py-2.5 rounded-xl">Subscribe now</button>
    </div>`;
}

async function cancelSubscriptionFlow() {
  const confirmed = confirm("Cancel your Denquva subscription? This takes effect immediately and stops billing, your data stays saved if you resubscribe later.");
  if (!confirmed) return;
  try {
    await Api.cancelSubscription();
    const updated = await Api.me();
    currentShop = updated;
    toast("Subscription canceled.");
    render();
  } catch (err) {
    toast(err.message);
  }
}

function trialBannerHtml() {
  if (isStaff()) return "";
  if (window.xReadOnly && currentShop) {
    const left = Math.max(0, Math.ceil((xLapsedAt(currentShop) + GRACE_DAYS * 86400000 - Date.now()) / 86400000));
    return `
    <div class="bg-danger-light text-danger text-sm font-semibold rounded-xl px-4 py-2.5 mb-4">
      <div>Your subscription has ended. Denquva is read only for ${left} more day${left === 1 ? "" : "s"}.</div>
      <div class="flex gap-4 mt-1"><button onclick="resumePaymentFlow()" class="underline">Subscribe</button><button onclick="xDownloadBackup()" class="underline">Download my data</button></div>
    </div>`;
  }
  if (USE_SAMPLE_DATA || !currentShop || currentShop.subscription_status !== "trial" || !currentShop.trial_ends_at) return "";
  const daysLeft = Math.max(0, Math.ceil((new Date(currentShop.trial_ends_at).getTime() - Date.now()) / (1000 * 60 * 60 * 24)));
  return `
    <div class="bg-amber-light text-amber-dark text-sm font-semibold rounded-xl px-4 py-2.5 mb-4 flex items-center justify-between">
      <span>${daysLeft} day${daysLeft === 1 ? "" : "s"} left in your free trial</span>
      <button onclick="setView('settings')" class="underline">Subscribe</button>
    </div>`;
}

let lastRenderedSales = [];

function saleRowHtml(s) {
  return `
        <div onclick="openSaleDetail(${s.id})" class="flex items-center justify-between py-2.5 border-b border-black/5 last:border-0 cursor-pointer active:bg-black/5 rounded-lg px-1 -mx-1">
          <div>
            <div class="font-medium">${escapeHtml(s.product_name)}</div>
            <div class="text-xs text-ink/45">${s.quantity} units</div>
          </div>
          <div class="font-semibold">${formatMoney(s.total_amount)}</div>
        </div>`;
}

async function ViewDashboard() {
  const [d, insights] = await Promise.all([Api.getDashboard(), Api.getInsights()]);
  lastRenderedSales = d.recent_sales;
  const stat = (label, value) => `
    <div class="stat-card">
      <div class="text-xs text-ink/50 mb-1">${label}</div>
      <div class="font-display text-2xl font-extrabold">${value}</div>
    </div>`;

  const lowStockHtml = d.low_stock_products.length
    ? d.low_stock_products.map(p => `
        <div class="flex items-center justify-between py-2.5 border-b border-black/5 last:border-0">
          <span>${escapeHtml(p.name)}</span>
          <span class="text-xs font-semibold text-danger bg-danger-light px-2 py-1 rounded-full">${p.quantity} left</span>
        </div>`).join("")
    : `<div class="text-sm text-ink/40 py-4 text-center">Nothing running low. Nice.</div>`;

  const recentHtml = d.recent_sales.length
    ? d.recent_sales.map(saleRowHtml).join("")
    : `<div class="text-sm text-ink/40 py-4 text-center">No sales recorded yet.</div>`;

  return `
    ${trialBannerHtml()}
    <div class="flex items-center justify-between mb-5">
      <h1 class="font-display text-2xl font-extrabold hidden md:block">Dashboard</h1>
      <button onclick="openMultiSaleModal()" class="bg-primary text-white font-semibold px-4 py-2.5 rounded-full text-sm">+ New Sale</button>
    </div>
    <div class="grid grid-cols-2 gap-3 mb-5">
      ${stat("Total Products", d.total_products)}
      ${stat("Units In Stock", d.total_stock)}
      ${stat("Today's Sales", d.today_sales_count)}
      ${stat("Today's Revenue", formatMoney(d.today_revenue))}
    </div>
    ${businessInsightsCardHtml(insights)}
    <div class="card p-4 mb-5">
      <h2 class="font-display font-bold mb-1">Low Stock</h2>
      ${lowStockHtml}
    </div>
    <div class="card p-4">
      <div class="flex items-center justify-between mb-1">
        <h2 class="font-display font-bold">Recent Sales</h2>
        ${d.recent_sales.length ? `<button onclick="setView('sales')" class="text-xs font-semibold text-primary">View all →</button>` : ""}
      </div>
      ${recentHtml}
    </div>
  `;
}

function businessInsightsCardHtml(insights) {
  if (!insights) return "";
  const trend = insights.sales_change_percent === null
    ? "Not enough prior sales for a comparison"
    : `${insights.sales_change_percent > 0 ? "+" : ""}${insights.sales_change_percent}% vs previous 7 days`;
  const items = (insights.recommendations || []).slice(0, 8);
  const rows = items.length ? items.map(item => `
    <li class="py-2.5 border-b border-black/5 last:border-0">
      <div class="flex items-start justify-between gap-3">
        <span class="text-sm">${escapeHtml(item.message)}</span>
        ${item.type === "reorder" && item.suggested_reorder_quantity > 0
          ? `<span class="shrink-0 text-xs font-semibold text-primary-dark bg-primary-light px-2 py-1 rounded-full">Review ${item.suggested_reorder_quantity} to reorder</span>` : ""}
      </div>
    </li>`).join("") : `<li class="text-sm text-ink/45 py-3">No suggestions from recent sales and stock data.</li>`;
  return `
    <section class="card p-4 mb-5" aria-label="Read-only business insights">
      <div class="flex items-start justify-between gap-3 mb-1">
        <div><h2 class="font-display font-bold">Business insights</h2><p class="text-xs text-ink/50 mt-1">Read-only checks from your saved sales and stock</p></div>
        <span class="text-xs font-semibold text-primary-dark bg-primary-light px-2 py-1 rounded-full">${escapeHtml(trend)}</span>
      </div>
      <ul>${rows}</ul>
      <p class="text-xs text-ink/40 mt-3">Stock suggestions use a 14-day target or your low-stock threshold. Supplier lead times and future demand can differ; review before reordering. Nothing changes automatically.</p>
    </section>`;
}

// ---------------- PRODUCTS VIEW ----------------

let productSearchTerm = "";

let productShowArchived = false;
async function ViewProducts() {
  if (isStaff()) productShowArchived = false;
  const products = await Api.getProducts(productSearchTerm, { archived: productShowArchived });
  cachedProducts = products;
  const cards = products.length
    ? products.map(p => productCard(p, productShowArchived)).join("")
    : `<div class="text-center py-16 text-ink/40">${productShowArchived ? "No archived products." : "No products yet. Add your first one."}</div>`;

  return `
    <div class="flex items-center justify-between mb-4 gap-3">
      <h1 class="font-display text-2xl font-extrabold hidden md:block">Products</h1>
      <input id="product-search" type="text" placeholder="Search name, SKU or category"
        value="${productSearchTerm}"
        oninput="productSearchTerm = this.value; render()"
        class="flex-1 md:flex-none md:w-64 bg-surface border border-black/10 rounded-full px-4 py-2.5 text-sm" />
      ${isStaff() ? "" : `<button onclick="openProductForm()" class="bg-primary text-white font-semibold px-4 py-2.5 rounded-full text-sm whitespace-nowrap">+ Add</button>`}
    </div>
    ${productShowArchived ? `<div class="bg-amber-light text-amber-dark text-sm font-semibold rounded-xl px-4 py-2.5 mb-3 flex items-center justify-between"><span>Archived products. Their sales history is kept.</span><button onclick="xToggleArchived()" class="underline">Back</button></div>` : `
    <div class="flex justify-end flex-wrap gap-2 mb-3">
      <button onclick="xOpenStocktake()" class="bg-black/5 font-semibold px-4 py-2 rounded-full text-sm">Stocktake</button>
      ${isStaff() ? "" : `<button onclick="xToggleArchived()" class="bg-black/5 font-semibold px-4 py-2 rounded-full text-sm">Archived</button>`}
    </div>`}
    <div class="flex justify-end gap-2 mb-3">
      <button onclick="posOpenLabels()" class="bg-primary-light text-primary-dark font-semibold px-4 py-2 rounded-full text-sm">Barcode labels</button>
      <button onclick="openMultiSaleModal()" class="bg-amber text-white font-semibold px-4 py-2 rounded-full text-sm flex items-center gap-1.5"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="21" r="1"/><circle cx="19" cy="21" r="1"/><path d="M2.05 2.05h2l2.66 12.42a2 2 0 0 0 2 1.58h9.78a2 2 0 0 0 1.95-1.57l1.65-7.43H5.12"/></svg>Multi Sale</button>
    </div>
    <div class="product-grid">${cards}</div>
  `;
}

function productCard(p, archivedView = false) {
  const isLow = p.quantity <= p.low_stock_threshold;
  const thumb = p.image_url
    ? `<div class="product-thumb bg-cover bg-center" style="background-image:url('${safeCssUrl(p.image_url)}')"></div>`
    : `<div class="product-thumb bg-black/5 flex items-center justify-center text-ink/30"><svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"/><path d="m3.3 7 8.7 5 8.7-5"/><path d="M12 22V12"/></svg></div>`;
  return `
    <div class="relative overflow-hidden rounded-2xl">
      ${isStaff() || archivedView ? "" : `<div class="absolute inset-0 bg-danger flex items-center justify-between px-6 text-white font-semibold rounded-2xl" aria-hidden="true">
        <span>Remove</span><span>Remove</span>
      </div>`}
      <div class="card product-card p-3 flex flex-col gap-2 relative bg-surface h-full"
        style="touch-action: pan-y;"
        ontouchstart="${isStaff() || archivedView ? "" : `swipeStart(event, ${p.id})`}"
        ontouchmove="swipeMove(event, ${p.id})"
        ontouchend="swipeEnd(event, ${p.id})"
        ontouchcancel="swipeCancel()">
        <div class="flex items-start gap-2.5">
          ${thumb}
          <div class="min-w-0 flex-1">
            <div class="font-display font-bold text-sm product-name">${escapeHtml(p.name)}</div>
            <div class="text-xs text-ink/45 truncate">${escapeHtml(p.category || "Uncategorized")}</div>
          </div>
        </div>
        <div class="flex items-end justify-between gap-2">
          <div class="font-semibold text-sm">${formatMoney(p.selling_price)}</div>
          <div class="text-xs text-right ${isLow ? "text-danger font-semibold" : "text-ink/45"}">${p.quantity} left${isLow ? " · LOW" : ""}</div>
        </div>
        ${archivedView ? "" : `<div class="grid grid-cols-2 gap-1.5 mt-auto">
          <button onclick="openSellModal(${p.id})" title="Record a sale, reduces stock automatically" class="bg-primary text-white font-semibold py-2 rounded-xl text-xs whitespace-nowrap">SELL</button>
          <button onclick="openStockModal(${p.id})" title="Restock this product and log the movement" class="bg-amber-light text-amber-dark font-semibold py-2 rounded-xl text-xs whitespace-nowrap">ADD STOCK</button>
        </div>`}
        ${archivedView
          ? `<div class="flex gap-3 text-xs text-ink/45 mt-auto"><button onclick="xRestoreProduct(${p.id})" class="underline font-semibold text-primary">Restore</button></div>`
          : `<div class="flex gap-3 text-xs text-ink/45">
          ${isStaff() ? "" : `<button onclick="openProductForm(${p.id})" class="underline">Edit</button>`}
          <button onclick="xOpenAdjust(${p.id})" class="underline">Adjust</button>
          ${isStaff() ? "" : `<button onclick="confirmDeleteProduct(${p.id})" class="underline">Remove</button>`}
        </div>`}
      </div>
    </div>`;
}

// ---- Swipe to delete (Products only, the only page with a real
// delete action to attach it to) ----
// Deliberately built on touchstart/touchmove/touchend, not generic
// pointer events, so desktop mouse behavior is completely untouched,
// this only ever activates on an actual touchscreen.
let swipeState = null;

function swipeStart(event, id) {
  const touch = event.touches[0];
  swipeState = { id, startX: touch.clientX, startY: touch.clientY, currentX: 0, axisLocked: null };
}

function swipeMove(event, id) {
  if (!swipeState || swipeState.id !== id) return;
  const touch = event.touches[0];
  const deltaX = touch.clientX - swipeState.startX;
  const deltaY = touch.clientY - swipeState.startY;

  // Decide once, early, whether this is a horizontal swipe (ours to
  // handle) or a vertical scroll (never touched, left entirely to the
  // browser). A tap with no real movement never reaches this branch at
  // all, so buttons and links underneath keep working normally.
  if (swipeState.axisLocked === null && (Math.abs(deltaX) > 8 || Math.abs(deltaY) > 8)) {
    swipeState.axisLocked = Math.abs(deltaX) > Math.abs(deltaY) ? "x" : "y";
  }
  if (swipeState.axisLocked !== "x") return;

  event.preventDefault();
  swipeState.currentX = Math.max(-120, Math.min(120, deltaX));
  event.currentTarget.style.transform = `translateX(${swipeState.currentX}px)`;
}

function swipeEnd(event, id) {
  if (!swipeState || swipeState.id !== id) return;
  const el = event.currentTarget;
  const shouldDelete = Math.abs(swipeState.currentX) > 90;
  el.style.transition = "transform 0.2s ease";
  el.style.transform = "";
  setTimeout(() => { el.style.transition = ""; }, 200);
  const swipedId = swipeState.id;
  swipeState = null;
  // Swiping is already a deliberate gesture, so it deletes straight away
  // with no popup. (Products are archived, not erased, on the server.)
  if (shouldDelete) deleteProductNow(swipedId);
}

function swipeCancel() {
  swipeState = null;
}

function openProductForm(id) {
  const product = id ? cachedProducts.find(p => p.id === id) : null;
  pendingProductImage = product?.image_url || null;
  originalProductImage = product?.image_url || null;
  const modal = document.getElementById("product-modal");
  document.getElementById("product-modal-body").innerHTML = `
    <h2 class="font-display text-xl font-extrabold mb-4">${product ? "Edit product" : "Add product"}</h2>
    <div class="space-y-3">
      <div class="flex items-center gap-3">
        <div id="product-photo-preview" class="w-14 h-14 rounded-xl bg-black/5 bg-cover bg-center flex items-center justify-center text-ink/30 flex-shrink-0"
          style="${product?.image_url ? `background-image:url('${safeCssUrl(product.image_url)}')` : ""}">${product?.image_url ? "" : `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"/><path d="m3.3 7 8.7 5 8.7-5"/><path d="M12 22V12"/></svg>`}</div>
        <div class="flex flex-col items-start gap-1">
          <label id="product-photo-label" class="text-sm font-semibold text-primary cursor-pointer">${product?.image_url ? "Change photo" : "Add photo"}<input type="file" accept="image/*" class="hidden" onchange="onProductPhotoSelected(event)" /></label>
          <button type="button" id="product-photo-remove" onclick="removeProductPhoto()" class="text-xs font-semibold text-danger ${product?.image_url ? "" : "hidden"}">Remove photo</button>
        </div>
      </div>
      <input id="pf-name" placeholder="Product name" value="${escapeHtml(product?.name || "")}" class="w-full border border-black/10 rounded-xl px-3 py-2.5" />
      <div class="flex gap-2">
        <input id="pf-desc" placeholder="Description" value="${escapeHtml(product?.description || "")}" class="flex-1 border border-black/10 rounded-xl px-3 py-2.5" />
        <button onclick="generateAIDescription()" class="text-xs bg-primary-light text-primary-dark font-semibold px-3 rounded-xl whitespace-nowrap flex items-center gap-1"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z"/></svg>AI</button>
      </div>
      <div class="grid grid-cols-2 gap-2">
        <input id="pf-category" placeholder="Category" value="${escapeHtml(product?.category || "")}" class="border border-black/10 rounded-xl px-3 py-2.5" />
        <div class="flex gap-1 min-w-0">
          <input id="pf-sku" placeholder="SKU or barcode" value="${escapeHtml(product?.sku || "")}" class="min-w-0 flex-1 border border-black/10 rounded-xl px-3 py-2.5" />
          <button type="button" onclick="posScanIntoSku()" title="Scan barcode" class="pos-cam-btn"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7V5a2 2 0 0 1 2-2h2"/><path d="M17 3h2a2 2 0 0 1 2 2v2"/><path d="M21 17v2a2 2 0 0 1-2 2h-2"/><path d="M7 21H5a2 2 0 0 1-2-2v-2"/><path d="M7 12h10"/></svg></button>
        </div>
      </div>
      <div class="grid grid-cols-2 gap-2">
        <input id="pf-price" type="number" placeholder="Selling price" value="${product?.selling_price ?? ""}" class="border border-black/10 rounded-xl px-3 py-2.5" />
        <input id="pf-cost" type="number" placeholder="Cost price" value="${product?.cost_price ?? ""}" class="border border-black/10 rounded-xl px-3 py-2.5" />
      </div>
      <div class="grid grid-cols-2 gap-2">
        <input id="pf-qty" type="number" placeholder="Quantity" value="${product?.quantity ?? 0}" ${product ? "disabled" : ""} class="border border-black/10 rounded-xl px-3 py-2.5 ${product ? "bg-black/5" : ""}" />
        <input id="pf-threshold" type="number" placeholder="Low stock alert at" value="${product?.low_stock_threshold ?? 5}" class="border border-black/10 rounded-xl px-3 py-2.5" />
      </div>
      ${product ? `<p class="text-xs text-ink/40">Use "Add Stock" to change quantity, so movement history stays accurate.</p>` : ""}
    </div>
    <div class="flex gap-2 mt-5">
      <button onclick="closeModal('product-modal')" class="flex-1 py-2.5 rounded-xl border border-black/10 font-semibold">Cancel</button>
      <button onclick="saveProduct(${id || "null"})" class="flex-1 py-2.5 rounded-xl bg-primary text-white font-semibold">Save</button>
    </div>
  `;
  modal.classList.remove("hidden");
}

let pendingProductImage = null;
let originalProductImage = null;
const PRODUCT_PLACEHOLDER_SVG = `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"/><path d="m3.3 7 8.7 5 8.7-5"/><path d="M12 22V12"/></svg>`;

function refreshProductPhotoControls() {
  const has = !!pendingProductImage;
  const preview = document.getElementById("product-photo-preview");
  if (preview) {
    preview.style.backgroundImage = has ? `url('${pendingProductImage}')` : "";
    preview.innerHTML = has ? "" : PRODUCT_PLACEHOLDER_SVG;
  }
  const label = document.getElementById("product-photo-label");
  if (label) label.firstChild.textContent = has ? "Change photo" : "Add photo";
  const remove = document.getElementById("product-photo-remove");
  if (remove) remove.classList.toggle("hidden", !has);
}

function removeProductPhoto() {
  pendingProductImage = "";
  refreshProductPhotoControls();
}

async function onProductPhotoSelected(event) {
  const file = event.target.files[0];
  if (!file) return;
  try {
    pendingProductImage = await compressImageToDataUrl(file, 400, 400);
    refreshProductPhotoControls();
  } catch (err) {
    toast("Could not read that image, try a different file");
  }
}

async function generateAIDescription() {
  const name = document.getElementById("pf-name").value;
  const category = document.getElementById("pf-category").value;
  if (!name) { toast("Enter a product name first"); return; }
  const { description } = await Api.generateDescription(name, category, "");
  document.getElementById("pf-desc").value = description;
}

async function saveProduct(id) {
  const data = {
    name: document.getElementById("pf-name").value.trim(),
    description: document.getElementById("pf-desc").value.trim(),
    category: document.getElementById("pf-category").value.trim(),
    sku: document.getElementById("pf-sku").value.trim(),
    selling_price: parseFloat(document.getElementById("pf-price").value) || 0,
    cost_price: parseFloat(document.getElementById("pf-cost").value) || 0,
    low_stock_threshold: parseInt(document.getElementById("pf-threshold").value) || 5,
  };
  if (!data.name) { toast("Product name is required"); return; }
  if (data.sku && typeof cachedProducts !== "undefined") {
    const dup = cachedProducts.find(p => p.id !== id && String(p.sku || "").trim().toLowerCase() === data.sku.toLowerCase());
    if (dup) { toast(`That SKU is already used by ${dup.name}`); return; }
  }
  if (!id) data.quantity = parseInt(document.getElementById("pf-qty").value) || 0;
  // Only send the photo when it changed. An empty string clears it.
  if ((pendingProductImage ?? "") !== (originalProductImage ?? "")) data.image_url = pendingProductImage ?? "";

  try {
    if (id) await Api.updateProduct(id, data);
    else await Api.createProduct(data);

    pendingProductImage = null;
    closeModal("product-modal");
    toast(id ? "Product updated" : "Product added");
    render();
  } catch (err) {
    toast(err.message);
  }
}

async function deleteProductNow(id) {
  try {
    const r = await Api.deleteProduct(id);
    toast(r && r.archived ? "Archived. Sales history is kept." : "Product removed");
    render();
  } catch (err) {
    toast(err.message);
  }
}

async function confirmDeleteProduct(id) {
  if (!confirm("Remove this product? If it has sales, it is archived and its history is kept. You can restore it any time.")) return;
  try {
    const r = await Api.deleteProduct(id);
    toast(r && r.archived ? "Archived. Sales history is kept." : "Product removed");
    render();
  } catch (err) {
    toast(err.message);
  }
}

// ---------------- SELL MODAL ----------------

let sellQty = 1;

function openSellModal(productId) {
  sellQty = 1;
  renderSellModal(productId);
  document.getElementById("sell-modal").classList.remove("hidden");
}

function renderSellModal(productId) {
  const p = cachedProducts.find(p => p.id === productId);
  document.getElementById("sell-modal-body").innerHTML = `
    <h2 class="font-display text-xl font-extrabold mb-1">${escapeHtml(p.name)}</h2>
    <p class="text-sm text-ink/50 mb-4">${p.quantity} units available · ${formatMoney(p.selling_price)} each</p>
    <div class="flex items-center justify-center gap-5 mb-4">
      <div class="qty-btn" onclick="changeSellQty(${productId}, -1)">−</div>
      <div class="font-display text-3xl font-extrabold w-12 text-center">${sellQty}</div>
      <div class="qty-btn" onclick="changeSellQty(${productId}, 1)">+</div>
    </div>
    <p class="text-center font-semibold mb-5">Total: ${formatMoney(p.selling_price * sellQty)}</p>
    <div class="flex gap-2">
      <button onclick="closeModal('sell-modal')" class="flex-1 py-2.5 rounded-xl border border-black/10 font-semibold">Cancel</button>
      <button onclick="confirmSale(${productId})" class="flex-1 py-2.5 rounded-xl bg-primary text-white font-semibold">Confirm Sale</button>
    </div>
  `;
}

function changeSellQty(productId, delta) {
  sellQty = Math.max(1, sellQty + delta);
  renderSellModal(productId);
}

async function confirmSale(productId) {
  try {
    const result = await Api.sell(productId, sellQty);
    closeModal("sell-modal");
    toast(`Sold. New stock: ${result.new_quantity}`);
    if (result.sale_id && typeof reverseShowUndoBar === "function") {
      const p = typeof cachedProducts !== "undefined" ? cachedProducts.find(x => x.id === productId) : null;
      reverseShowUndoBar([{ id: result.sale_id, product_name: p ? p.name : "Item", quantity: sellQty, total_amount: result.total_amount }]);
    }
    render();
  } catch (err) {
    toast(err.message);
  }
}

// ---------------- MULTI SALE MODAL ----------------
// Lets a cashier ring up a whole basket, several products in one
// session, instead of opening the single Sell modal once per item.
// The cart lives entirely in memory until "Confirm Sale", nothing is
// written to inventory or sales until that one tap, then everything
// (stock, sales records, today's totals) updates in a single batch
// request, going through the exact same stock check and audit trail
// as a normal single sale, just looped server side.

let multiSaleCart = new Map(); // product_id -> quantity
let multiSaleProducts = [];
let multiSaleTopProducts = [];
let multiSaleSearchTerm = "";

async function openMultiSaleModal() {
  multiSaleCart = new Map();
  multiSaleSearchTerm = "";
  try {
    const [products, dashboard] = await Promise.all([Api.getProducts(""), Api.getDashboard()]);
    multiSaleProducts = products;
    multiSaleTopProducts = dashboard.top_products || [];
  } catch (err) {
    toast(err.message || "Could not load products");
    return;
  }
  renderMultiSaleModal();
  document.getElementById("multisale-modal").classList.remove("hidden");
  if (typeof posOnMultiSaleOpen === "function") posOnMultiSaleOpen();
}

function multiSaleFilteredProducts() {
  const term = multiSaleSearchTerm.trim().toLowerCase();
  if (!term) return multiSaleProducts;
  return multiSaleProducts.filter(p =>
    p.name.toLowerCase().includes(term) || (p.sku || "").toLowerCase().includes(term) || (p.category || "").toLowerCase().includes(term)
  );
}

function renderMultiSaleModal() {
  const filtered = multiSaleFilteredProducts();
  const cartCount = multiSaleCart.size;
  const cartTotal = [...multiSaleCart.entries()].reduce((sum, [id, qty]) => {
    const p = multiSaleProducts.find(p => p.id === id);
    return sum + (p ? p.selling_price * qty : 0);
  }, 0);

  // Frequently sold products not already in the cart, quick tap to add.
  const suggestionChips = multiSaleTopProducts
    .filter(tp => tp.product_id && !multiSaleCart.has(tp.product_id) && multiSaleProducts.some(p => p.id === tp.product_id))
    .slice(0, 6)
    .map(tp => `<button onclick="addToMultiSaleCart(${tp.product_id})" class="bg-primary-light text-primary-dark text-xs font-semibold px-3 py-1.5 rounded-full whitespace-nowrap">+ ${escapeHtml(tp.product_name)}</button>`)
    .join("");

  const productListHtml = filtered.length
    ? filtered.map(p => {
        const inCart = multiSaleCart.has(p.id);
        const outOfStock = p.quantity <= 0;
        return `
        <div class="picker-tile">
          <div class="min-w-0">
            <div class="font-medium text-sm truncate">${escapeHtml(p.name)}</div>
            <div class="text-xs text-ink/45">${formatMoney(p.selling_price)} · ${p.quantity} left</div>
          </div>
          <button onclick="addToMultiSaleCart(${p.id})" ${outOfStock ? "disabled" : ""}
            class="w-full text-xs font-semibold px-3 py-1.5 rounded-full ${inCart ? "bg-primary-light text-primary-dark" : outOfStock ? "bg-black/5 text-ink/30" : "bg-primary text-white"}">
            ${outOfStock ? "Out of stock" : inCart ? "Added" : "+ Add"}
          </button>
        </div>`;
      }).join("")
    : `<div class="text-sm text-ink/40 py-4 text-center col-span-full">No products match "${multiSaleSearchTerm}"</div>`;

  const cartHtml = cartCount
    ? [...multiSaleCart.entries()].map(([id, qty]) => {
        const p = multiSaleProducts.find(p => p.id === id);
        if (!p) return "";
        return `
        <div class="flex items-center justify-between gap-2 py-2 border-b border-black/5 last:border-0">
          <div class="min-w-0 flex-1">
            <div class="font-medium truncate">${escapeHtml(p.name)}</div>
            <div class="text-xs text-ink/45">${formatMoney(p.selling_price * qty)}</div>
          </div>
          <div class="flex items-center gap-2 flex-shrink-0">
            <div class="qty-btn" onclick="changeMultiSaleQty(${id}, -1)">−</div>
            <div class="w-6 text-center font-semibold">${qty}</div>
            <div class="qty-btn" onclick="changeMultiSaleQty(${id}, 1)">+</div>
            <button onclick="removeFromMultiSaleCart(${id})" class="text-danger text-sm px-1" title="Remove">✕</button>
          </div>
        </div>`;
      }).join("")
    : `<div class="text-sm text-ink/40 py-3 text-center">No items selected yet</div>`;

  setHtmlKeepingFocus(document.getElementById("multisale-modal-body"), `
    <h2 class="font-display text-xl font-extrabold mb-3">Multi Sale</h2>

    <div class="flex gap-2 mb-2">
      <input id="multisale-search" type="text" placeholder="Search products or scan a barcode"
        value="${multiSaleSearchTerm}"
        oninput="multiSaleSearchTerm = this.value; renderMultiSaleModal()"
        class="flex-1 min-w-0 border border-black/10 rounded-xl px-3 py-2.5" />
      <button onclick="posScanWithCamera()" title="Scan with camera" class="pos-cam-btn"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7V5a2 2 0 0 1 2-2h2"/><path d="M17 3h2a2 2 0 0 1 2 2v2"/><path d="M21 17v2a2 2 0 0 1-2 2h-2"/><path d="M7 21H5a2 2 0 0 1-2-2v-2"/><path d="M7 12h10"/></svg></button>
    </div>
    <div class="flex items-center justify-between gap-2 mb-2">
      <div class="text-xs text-ink/45 flex items-center gap-1.5"><span class="pos-ready-dot"></span>Scanner ready. Scan an item to add it.</div>
      ${posPendingCount ? `<button onclick="posShowPendingList()" class="text-xs bg-amber-light text-amber-dark font-semibold px-3 py-1 rounded-full whitespace-nowrap">Awaiting payment (${posPendingCount})</button>` : ""}
    </div>

    ${suggestionChips ? `
    <div class="mb-2">
      <div class="text-xs font-semibold text-ink/45 mb-1">Frequently sold</div>
      <div class="flex gap-2 overflow-x-auto pb-1">${suggestionChips}</div>
    </div>` : ""}

    <div class="max-h-56 overflow-y-auto border border-black/5 rounded-xl p-2 mb-4"><div class="picker-grid">${productListHtml}</div></div>

    <div class="border-t border-black/10 pt-3 mb-3">
      <div class="flex items-center justify-between mb-2">
        <h3 class="font-display font-bold">Cart (${cartCount})</h3>
        <span class="font-semibold">${formatMoney(cartTotal)}</span>
      </div>
      <div class="max-h-52 overflow-y-auto">${cartHtml}</div>
    </div>

    <div class="flex gap-2">
      <button onclick="closeModal('multisale-modal')" class="flex-1 py-2.5 rounded-xl border border-black/10 font-semibold">Cancel</button>
      <button onclick="posOpenCharge()" ${cartCount ? "" : "disabled"} class="flex-1 py-2.5 rounded-xl font-semibold ${cartCount ? "bg-primary text-white" : "bg-black/10 text-ink/30"}">Charge ${cartCount ? formatMoney(cartTotal) : ""}</button>
    </div>
  `);
}

function addToMultiSaleCart(productId) {
  const p = multiSaleProducts.find(p => p.id === productId);
  if (!p || p.quantity <= 0) return;
  const current = multiSaleCart.get(productId) || 0;
  if (current >= p.quantity) { toast(`Only ${p.quantity} units of ${p.name} available`); return; }
  multiSaleCart.set(productId, current + 1);
  renderMultiSaleModal();
}

function changeMultiSaleQty(productId, delta) {
  const p = multiSaleProducts.find(p => p.id === productId);
  const current = multiSaleCart.get(productId) || 0;
  const next = current + delta;
  if (next <= 0) { multiSaleCart.delete(productId); }
  else if (p && next > p.quantity) { toast(`Only ${p.quantity} units of ${p.name} available`); return; }
  else { multiSaleCart.set(productId, next); }
  renderMultiSaleModal();
}

function removeFromMultiSaleCart(productId) {
  multiSaleCart.delete(productId);
  renderMultiSaleModal();
}

async function confirmMultiSale() {
  if (typeof posMixedPaymentsLocked !== "undefined" && posMixedPaymentsLocked) { toast("Finish retrying the previous Mixed payment with its original amounts first."); return; }
  if (multiSaleCart.size === 0) return;
  const items = [...multiSaleCart.entries()].map(([product_id, quantity]) => ({ product_id, quantity }));
  const snapshot = typeof posCartSnapshot === "function" ? posCartSnapshot() : null;
  const ref = typeof xNewRef === "function" ? xNewRef() : "";

  const btn = document.querySelector('#multisale-modal-body button[onclick="posOpenCharge()"]');
  if (btn) { btn.disabled = true; btn.textContent = "Selling…"; }

  try {
    // A cash sale never waits on a bad connection: after 20 seconds it is saved on the phone and synced later.
    const result = await Api.sellBatch(items, { method: "cash", ref, timeoutMs: 20000, discountPercent: snapshot ? snapshot.discountPercent : 0 });
    closeModal("multisale-modal");

    if (result.failed && result.failed.length) {
      toast(`Sold ${result.succeeded.length} of ${items.length} items, ${formatMoney(result.total_amount)} total. ${result.failed.length} couldn't be sold, see console.`);
      console.warn("Multi sale issues:", result.failed);
    } else {
      toast(`Sold ${result.succeeded.length} items for ${formatMoney(result.total_amount)}`);
    }
    if (snapshot) posAfterCashSale(snapshot, result);
    if (typeof hardwareAfterCashSale === "function") await hardwareAfterCashSale(result, ref);
    if (typeof hardwareDiscountPercent === "number") hardwareDiscountPercent = 0;

    multiSaleCart = new Map();
    render();
  } catch (err) {
    if (!USE_SAMPLE_DATA && ref && typeof xIsNetworkError === "function" && xIsNetworkError(err)) {
      await xOfflineCashSale(ref, items, snapshot);
      return;
    }
    toast(err.message || "Could not complete the sale");
    renderMultiSaleModal();
  }
}

// ---------------- ADD STOCK MODAL ----------------

function openStockModal(productId) {
  const p = cachedProducts.find(p => p.id === productId);
  document.getElementById("stock-modal-body").innerHTML = `
    <h2 class="font-display text-xl font-extrabold mb-1">Add stock — ${escapeHtml(p.name)}</h2>
    <p class="text-sm text-ink/50 mb-4">Current stock: ${p.quantity}</p>
    <div class="space-y-3">
      <input id="as-qty" type="number" placeholder="Quantity to add" class="w-full border border-black/10 rounded-xl px-3 py-2.5" />
      <input id="as-cost" type="number" placeholder="Cost per unit (optional)" class="w-full border border-black/10 rounded-xl px-3 py-2.5" />
      <input id="as-supplier" placeholder="Supplier (optional)" class="w-full border border-black/10 rounded-xl px-3 py-2.5" />
      ${isStaff() ? "" : `<label class="flex items-start gap-2 text-sm cursor-pointer"><input id="as-owe" type="checkbox" style="width:18px;height:18px;flex:none;margin-top:1px;accent-color:#0F6B4C" /><span>I have not paid the supplier yet. Add it to Debts.</span></label>`}
    </div>
    <div class="flex gap-2 mt-5">
      <button onclick="closeModal('stock-modal')" class="flex-1 py-2.5 rounded-xl border border-black/10 font-semibold">Cancel</button>
      <button onclick="confirmAddStock(${productId})" class="flex-1 py-2.5 rounded-xl bg-amber text-white font-semibold">Add Stock</button>
    </div>
  `;
  document.getElementById("stock-modal").classList.remove("hidden");
}

async function confirmAddStock(productId) {
  const qty = parseInt(document.getElementById("as-qty").value);
  if (!qty || qty <= 0) { toast("Enter a valid quantity"); return; }
  const cost = parseFloat(document.getElementById("as-cost").value) || 0;
  const supplier = document.getElementById("as-supplier").value.trim();
  try {
    const owe = document.getElementById("as-owe");
    if (owe && owe.checked && (!supplier || !(cost > 0))) { toast("To add it to Debts, enter the supplier and the cost per unit"); return; }
    const result = await Api.addStock(productId, qty, cost, supplier, "");
    if (owe && owe.checked) {
      const p = cachedProducts.find(x => x.id === productId);
      try { await Api.createDebt({ creditor_name: supplier, amount: qty * cost, note: `${qty} x ${p ? p.name : "stock"}`, debt_date: localDateStr(), due_date: null }); }
      catch (e) { toast("Stock added, but the debt was not saved: " + e.message); }
    }
    closeModal("stock-modal");
    toast(`Stock updated. New stock: ${result.new_quantity}`);
    render();
  } catch (err) {
    toast(err.message);
  }
}

function closeModal(id) {
  document.getElementById(id).classList.add("hidden");
}

// ---------------- FOOTER INFO ----------------
// Placeholder copy for About/Support/Privacy/Terms. The privacy and
// terms text especially should be reviewed by a lawyer before this is
// relied on as an actual legal policy, this is a reasonable starting
// draft, not legal advice.
const FOOTER_INFO = {
  about: {
    title: "About Denquva",
    body: `Denquva is a complete business management platform that helps business owners manage inventory, sales, profit, customer credit, debts, and multiple shops in one place, with an AI powered business assistance.
    Add products with photos and pricing, record sales with one tap, and every transaction is logged with a full audit trail. A built-in AI assistant answers business questions and reads uploaded receipts and invoices to help explain your data. One account supports multiple shops or branches, each fully independent.`,
  },
  support: {
    title: "Support",
    body: `Need help with your account, billing, or something in the app isn't working as expected? Email
      <a href="mailto:denquva@gmail.com" class="text-primary-dark underline">denquva@gmail.com</a>
      and describe what happened, including your shop name if you can. We aim to respond as quickly as possible.`,
  },
  privacy: {
    title: "Privacy Policy",
    body: `Denquva stores the business data you enter, products, sales, stock movements, and settings, to provide
      the service. Payment is processed by Paystack, Denquva does not store your card details. If you connect a Moniepoint or OPay terminal, Denquva stores your connection keys encrypted and the payment status of sales you send to the terminal, and it never sees card numbers. Questions you ask
      the AI assistant, and any documents you upload, are sent to Google's Gemini API to generate a response;
      document uploads are summarized and the summary is kept, the original file is not stored. New sign ups are checked with Cloudflare Turnstile to block bots, and the date you accepted
      the Terms and Privacy Policy is recorded with your account. Your data is
      never sold. Data for each shop is kept separate and is never visible to other shops on the platform.
      Contact <a href="mailto:denquva@gmail.com" class="text-primary-dark underline">denquva@gmail.com</a>
      with any privacy questions.`,
  },
  terms: {
    title: "Terms of Service",
    body: `By using Denquva you agree to use it for lawful business purposes and to keep your login credentials
      secure. New accounts include a 7 day free trial; continued use after the trial requires an active paid
      subscription, billed in advance for the period selected. Subscriptions do not renew automatically onto a
      different price without notice. Denquva is provided as-is; we work to keep it reliable but cannot guarantee
      uninterrupted service. You are responsible for the accuracy of the business data you enter. Contact
      <a href="mailto:denquva@gmail.com" class="text-primary-dark underline">denquva@gmail.com</a>
      with any questions about these terms.`,
  },
};

function showFooterInfo(key) {
  const info = FOOTER_INFO[key];
  if (!info) return;
  document.getElementById("info-modal-body").innerHTML = `
    <h2 class="font-display text-xl font-extrabold mb-3">${escapeHtml(info.title)}</h2>
    <p class="text-sm text-ink/70 leading-relaxed whitespace-pre-line">${info.body}</p>
    <button onclick="closeModal('info-modal')" class="w-full bg-primary text-white font-semibold py-2.5 rounded-xl mt-5">Close</button>
  `;
  document.getElementById("info-modal").classList.remove("hidden");
}

// ---------------- SALES VIEW ----------------

let salesRange = "today";

async function ViewSales() {
  if (salesRange === "reversed") return ViewReversedSales();
  if (salesRange === "expenses" && !isStaff()) return xViewExpenses();
  if (salesRange === "eod") return xViewEod();
  const sales = await Api.getSales(salesRange);
  lastRenderedSales = sales;
  const terminalIds = [...new Set(sales.map(s => s.terminal_id).filter(Boolean))].sort();
  if (salesTerminalFilter !== "all" && !terminalIds.includes(salesTerminalFilter)) salesTerminalFilter = "all";
  const visibleSales = salesTerminalFilter === "all" ? sales : sales.filter(s => s.terminal_id === salesTerminalFilter);
  const staff = isStaff();
  const totalRevenue = visibleSales.reduce((a, s) => a + s.total_amount, 0);
  const totalProfit = staff ? 0 : visibleSales.reduce((a, s) => a + (s.estimated_profit || 0), 0);
  let expenses = 0;
  if (!staff && !USE_SAMPLE_DATA) { try { expenses = (await XApi.summary(salesRange)).expenses || 0; } catch {} }

  const tabs = salesTabsHtml();

  const rows = visibleSales.length
    ? visibleSales.map(s => `
        <div onclick="openSaleDetail(${s.id})" class="flex items-center justify-between py-3 border-b border-black/5 last:border-0 cursor-pointer active:bg-black/5 rounded-lg px-1 -mx-1">
          <div>
            <div class="font-medium">${escapeHtml(s.product_name)}</div>
            <div class="text-xs text-ink/45">${dbDate(s.sold_at).toLocaleString()} · ${s.quantity} units</div>
          </div>
          <div class="text-right">
            <div class="font-semibold">${formatMoney(s.total_amount)}</div>
            ${staff ? "" : `<div class="text-xs text-primary">+${formatMoney(s.estimated_profit)} profit</div>`}
          </div>
        </div>`).join("")
    : `<div class="text-center py-12 text-ink/40">No sales in this range.</div>`;

  return `
    <h1 class="font-display text-2xl font-extrabold hidden md:block mb-4">Sales</h1>
    <div class="flex gap-2 mb-4 flex-wrap">${tabs}</div>
    ${terminalIds.length ? `<label class="block mb-3 text-sm font-semibold">Register <select class="border border-black/10 rounded-xl px-3 py-2 bg-white" onchange="salesTerminalFilter=this.value;render()"><option value="all" ${salesTerminalFilter === "all" ? "selected" : ""}>All registers</option>${terminalIds.map(id => `<option value="${escapeHtml(id)}" ${salesTerminalFilter === id ? "selected" : ""}>Register ${escapeHtml(id.slice(-8).toUpperCase())}</option>`).join("")}</select></label>` : ""}
    <div class="grid grid-cols-2 gap-3 mb-4">
      <div class="stat-card"><div class="text-xs text-ink/50">Revenue</div><div class="font-display text-xl font-extrabold">${formatMoney(totalRevenue)}</div></div>
      ${staff
        ? `<div class="stat-card"><div class="text-xs text-ink/50">Items sold</div><div class="font-display text-xl font-extrabold">${sales.reduce((a, s) => a + s.quantity, 0)}</div></div>`
        : `<div class="stat-card"><div class="text-xs text-ink/50">Estimated profit</div><div class="font-display text-xl font-extrabold">${formatMoney(totalProfit)}</div></div>`}
      ${expenses > 0 ? `
      <div class="stat-card"><div class="text-xs text-ink/50">Expenses</div><div class="font-display text-xl font-extrabold text-danger">${formatMoney(expenses)}</div></div>
      <div class="stat-card"><div class="text-xs text-ink/50">Net profit</div><div class="font-display text-xl font-extrabold ${totalProfit - expenses < 0 ? "text-danger" : ""}">${formatMoney(totalProfit - expenses)}</div></div>` : ""}
    </div>
    <div class="card p-4">${rows}</div>
  `;
}

function salesTabsHtml() {
  const ranges = [["today", "Today"], ["week", "This week"], ["month", "This month"], ["all", "All"], ["reversed", "Reversed"], ["eod", "End of day"]];
  if (!isStaff()) ranges.push(["expenses", "Expenses"]);
  return ranges.map(([key, label]) => `
    <button onclick="salesRange='${key}'; render()" class="px-3 py-1.5 rounded-full text-sm font-medium ${salesRange === key ? "bg-primary text-white" : "bg-surface border border-black/10"}">${label}</button>
  `).join("");
}

// ---- Reversed sales ----
// Sales the owner undid. They are not in Revenue or Profit. This list is the
// record of what was reversed, when, why, and whether stock went back.
async function ViewReversedSales() {
  return xViewReversed();
}

// ---- Sale detail modal ----
// The list rows only ever show product, quantity and total, same as a
// banking app's transaction list. Tapping one opens the full record
// (unit price, cost, profit, exact timestamp, sale id) instead of
// cramming all of that into the row itself.
function openSaleDetail(saleId) {
  const s = lastRenderedSales.find(s => s.id === saleId);
  if (!s) return;
  document.getElementById("sale-detail-modal-body").innerHTML = `
    <div class="flex items-center justify-between mb-4">
      <h2 class="font-display text-xl font-extrabold">Sale #${s.id}</h2>
      <button onclick="closeModal('sale-detail-modal')" class="text-ink/40 text-xl leading-none">✕</button>
    </div>
    <div class="space-y-3 text-sm">
      <div class="flex justify-between"><span class="text-ink/50">Product</span><span class="font-semibold text-right">${escapeHtml(s.product_name)}</span></div>
      <div class="flex justify-between"><span class="text-ink/50">Quantity</span><span class="font-semibold">${s.quantity}</span></div>
      <div class="flex justify-between"><span class="text-ink/50">Unit price</span><span class="font-semibold">${formatMoney(s.unit_price)}</span></div>
      ${isStaff() ? "" : `<div class="flex justify-between"><span class="text-ink/50">Unit cost</span><span class="font-semibold">${formatMoney(s.unit_cost)}</span></div>`}
      <div class="flex justify-between border-t border-black/10 pt-3"><span class="text-ink/50">Total amount</span><span class="font-bold">${formatMoney(s.total_amount)}</span></div>
      ${isStaff() ? "" : `<div class="flex justify-between"><span class="text-ink/50">Estimated profit</span><span class="font-semibold text-primary">${formatMoney(s.estimated_profit)}</span></div>`}
      <div class="flex justify-between border-t border-black/10 pt-3"><span class="text-ink/50">Date & time</span><span class="font-semibold text-right">${dbDate(s.sold_at).toLocaleString()}</span></div>
    </div>
    <button onclick="openReverseSheetById(${s.id})" class="w-full mt-5 py-2.5 rounded-xl bg-danger-light text-danger font-semibold">Reverse this sale</button>
    <button onclick="closeModal('sale-detail-modal')" class="w-full mt-2 py-2.5 rounded-xl border border-black/10 font-semibold">Close</button>
  `;
  document.getElementById("sale-detail-modal").classList.remove("hidden");
}

// ---------------- CREDIT SALES VIEW ----------------

let creditSearchTerm = "";
let creditStatusFilter = ""; // "", "pending", "paid"
let creditSortKey = "date";
let creditSortDir = "desc";
let creditSelected = new Set();
let lastRenderedCreditSales = [];

async function ViewCredit() {
  const sales = await Api.getCreditSales({ search: creditSearchTerm, status: creditStatusFilter, sort: creditSortKey, dir: creditSortDir });
  lastRenderedCreditSales = sales;
  const totalOutstanding = sales.filter(s => s.status === "pending").reduce((a, s) => a + s.outstanding_amount, 0);
  // Drop selections for anything no longer visible or no longer pending
  // (e.g. paid by someone else since the last render).
  creditSelected = new Set([...creditSelected].filter(id => sales.some(s => s.id === id && s.status === "pending")));

  const statusTabs = [["", "All"], ["pending", "Pending"], ["paid", "Paid"]].map(([key, label]) => `
    <button onclick="creditStatusFilter='${key}'; render()" class="px-3 py-1.5 rounded-full text-sm font-medium ${creditStatusFilter === key ? "bg-primary text-white" : "bg-surface border border-black/10"}">${label}</button>
  `).join("");

  const sortOptions = [["date", "Date"], ["customer", "Customer"], ["status", "Status"], ["outstanding", "Outstanding"]]
    .map(([key, label]) => `<option value="${key}" ${creditSortKey === key ? "selected" : ""}>${label}</option>`).join("");

  const rows = sales.length ? sales.map(s => {
    const itemsSummary = (s.items || []).map(i => `${escapeHtml(i.product_name)} x${i.quantity}`).join(", ");
    return `
    <div onclick="openCreditDetail(${s.id})" class="flex items-start gap-3 py-3 border-b border-black/5 last:border-0 cursor-pointer active:bg-black/5 rounded-lg px-1 -mx-1">
      ${s.status === "pending"
        ? `<input type="checkbox" class="mt-1.5" ${creditSelected.has(s.id) ? "checked" : ""} onclick="event.stopPropagation()" onchange="toggleCreditSelect(${s.id}, this.checked)" />`
        : `<div class="w-4"></div>`}
      <div class="flex-1 min-w-0">
        <div class="flex items-center justify-between gap-2">
          <div class="font-medium truncate">${escapeHtml(s.customer_name)}</div>
          <span class="text-xs font-semibold px-2 py-0.5 rounded-full flex-shrink-0 ${s.status === "paid" ? "bg-primary-light text-primary-dark" : "bg-amber-light text-amber-dark"}">${s.status === "paid" ? "Paid" : "Pending"}</span>
        </div>
        <div class="text-xs text-ink/45 truncate">${itemsSummary}</div>
        <div class="text-xs text-ink/45">${dbDate(s.purchase_date).toLocaleString()}${s.discount > 0 ? ` · ${formatMoney(s.discount)} discount` : ""}</div>
      </div>
      <div class="text-right flex-shrink-0">
        <div class="font-semibold">${formatMoney(s.total_price)}</div>
        ${s.status === "pending" ? `<div class="text-xs text-danger">${formatMoney(s.outstanding_amount)} owed${(s.paid_so_far || 0) > 0 ? ` · ${formatMoney(s.paid_so_far)} paid` : ""}</div>` : `<div class="text-xs text-primary">Settled</div>`}
      </div>
    </div>`;
  }).join("") : `<div class="text-center py-12 text-ink/40">No credit sales${creditSearchTerm ? ` matching "${creditSearchTerm}"` : ""}.</div>`;

  return `
    <div class="flex items-center justify-between mb-4 gap-2">
      <h1 class="font-display text-2xl font-extrabold hidden md:block">Credit Sales</h1>
      <button onclick="openCreditSaleModal()" class="bg-primary text-white font-semibold px-4 py-2.5 rounded-full text-sm whitespace-nowrap">+ New Credit Sale</button>
    </div>

    <div class="stat-card mb-4">
      <div class="text-xs text-ink/50">Total outstanding</div>
      <div class="font-display text-xl font-extrabold text-danger">${formatMoney(totalOutstanding)}</div>
    </div>

    <input type="text" placeholder="Search by customer" value="${creditSearchTerm}"
      oninput="creditSearchTerm = this.value; render()"
      class="w-full border border-black/10 rounded-xl px-3 py-2.5 mb-3" />

    <div class="flex items-center justify-between gap-2 mb-3 flex-wrap">
      <div class="flex gap-2">${statusTabs}</div>
      <div class="flex items-center gap-1">
        <select onchange="creditSortKey=this.value; render()" class="border border-black/10 rounded-lg px-2 py-1.5 text-sm">${sortOptions}</select>
        <button onclick="creditSortDir = creditSortDir === 'asc' ? 'desc' : 'asc'; render()" class="border border-black/10 rounded-lg px-2 py-1.5 text-sm" title="Toggle sort direction">${creditSortDir === "asc" ? "↑" : "↓"}</button>
      </div>
    </div>

    ${creditSelected.size > 0 ? `
    <div class="bg-primary-light text-primary-dark rounded-xl p-3 mb-3 flex items-center justify-between">
      <span class="text-sm font-medium">${creditSelected.size} selected</span>
      <button onclick="markSelectedCreditPaid()" class="bg-primary text-white text-sm font-semibold px-3 py-1.5 rounded-full">Mark as Paid</button>
    </div>` : ""}

    <div class="card p-4">${rows}</div>
  `;
}

function toggleCreditSelect(id, checked) {
  if (checked) creditSelected.add(id);
  else creditSelected.delete(id);
  render();
}

async function markSelectedCreditPaid() {
  if (creditSelected.size === 0) return;
  const ids = [...creditSelected];
  xAskPayMethod("How did the customer pay the full balance?", async (method) => {
    try {
      const result = await Api.markCreditSalesPaid(ids, method);
      toast(`Marked ${result.updated.length} as paid${result.skipped.length ? `, ${result.skipped.length} skipped` : ""}`);
      creditSelected = new Set();
      render();
    } catch (err) {
      toast(err.message || "Could not update those credit sales");
    }
  });
}

// ---- Credit sale detail modal ----
function openCreditDetail(creditSaleId) {
  xOpenCreditDetail(creditSaleId);
}

// ---- New Credit Sale modal ----
// Reuses the same cart pattern as Multi Sale (search, add, quantity
// steppers, review list), with a customer name and a discount added on
// top, since a credit sale is a Multi Sale where payment is deferred.

let creditSaleCart = new Map(); // product_id -> quantity
let creditSaleProducts = [];
let creditSaleSearchTerm = "";
let creditSaleCustomerName = "";
let creditSaleDiscount = 0;
let creditSalePhone = "";

async function openCreditSaleModal() {
  creditSaleCart = new Map();
  creditSaleSearchTerm = "";
  creditSaleCustomerName = "";
  creditSalePhone = "";
  creditSaleDiscount = 0;
  if (typeof xLoadCustomers === "function") await xLoadCustomers();
  try {
    creditSaleProducts = await Api.getProducts("");
  } catch (err) {
    toast(err.message || "Could not load products");
    return;
  }
  renderCreditSaleModal();
  document.getElementById("creditsale-modal").classList.remove("hidden");
}

function creditSaleFilteredProducts() {
  const term = creditSaleSearchTerm.trim().toLowerCase();
  if (!term) return creditSaleProducts;
  return creditSaleProducts.filter(p =>
    p.name.toLowerCase().includes(term) || (p.sku || "").toLowerCase().includes(term) || (p.category || "").toLowerCase().includes(term)
  );
}

function renderCreditSaleModal() {
  const filtered = creditSaleFilteredProducts();
  const cartCount = creditSaleCart.size;
  const subtotal = [...creditSaleCart.entries()].reduce((sum, [id, qty]) => {
    const p = creditSaleProducts.find(p => p.id === id);
    return sum + (p ? p.selling_price * qty : 0);
  }, 0);
  const total = Math.max(0, subtotal - (Number(creditSaleDiscount) || 0));

  const productListHtml = filtered.length
    ? filtered.map(p => {
        const inCart = creditSaleCart.has(p.id);
        const outOfStock = p.quantity <= 0;
        return `
        <div class="picker-tile">
          <div class="min-w-0">
            <div class="font-medium text-sm truncate">${escapeHtml(p.name)}</div>
            <div class="text-xs text-ink/45">${formatMoney(p.selling_price)} · ${p.quantity} left</div>
          </div>
          <button onclick="addToCreditSaleCart(${p.id})" ${outOfStock ? "disabled" : ""}
            class="w-full text-xs font-semibold px-3 py-1.5 rounded-full ${inCart ? "bg-primary-light text-primary-dark" : outOfStock ? "bg-black/5 text-ink/30" : "bg-primary text-white"}">
            ${outOfStock ? "Out of stock" : inCart ? "Added" : "+ Add"}
          </button>
        </div>`;
      }).join("")
    : `<div class="text-sm text-ink/40 py-4 text-center col-span-full">No products match "${creditSaleSearchTerm}"</div>`;

  const cartHtml = cartCount
    ? [...creditSaleCart.entries()].map(([id, qty]) => {
        const p = creditSaleProducts.find(p => p.id === id);
        if (!p) return "";
        return `
        <div class="flex items-center justify-between gap-2 py-2 border-b border-black/5 last:border-0">
          <div class="min-w-0 flex-1">
            <div class="font-medium truncate">${escapeHtml(p.name)}</div>
            <div class="text-xs text-ink/45">${formatMoney(p.selling_price * qty)}</div>
          </div>
          <div class="flex items-center gap-2 flex-shrink-0">
            <div class="qty-btn" onclick="changeCreditSaleQty(${id}, -1)">−</div>
            <div class="w-6 text-center font-semibold">${qty}</div>
            <div class="qty-btn" onclick="changeCreditSaleQty(${id}, 1)">+</div>
            <button onclick="removeFromCreditSaleCart(${id})" class="text-danger text-sm px-1" title="Remove">✕</button>
          </div>
        </div>`;
      }).join("")
    : `<div class="text-sm text-ink/40 py-3 text-center">No items selected yet</div>`;

  setHtmlKeepingFocus(document.getElementById("creditsale-modal-body"), `
    <h2 class="font-display text-xl font-extrabold mb-3">New Credit Sale</h2>

    <input id="creditsale-customer" type="text" placeholder="Customer name" value="${creditSaleCustomerName}" list="x-cust-list" autocomplete="off"
      oninput="creditSaleCustomerName = this.value; xFillPhone()"
      class="w-full border border-black/10 rounded-xl px-3 py-2.5 mb-2" />
    ${typeof xCustomerListHtml === "function" ? xCustomerListHtml() : ""}
    <input id="creditsale-phone" type="tel" inputmode="tel" placeholder="Customer phone (for reminders)" value="${creditSalePhone}"
      oninput="creditSalePhone = this.value"
      class="w-full border border-black/10 rounded-xl px-3 py-2.5 mb-2" />

    <input id="creditsale-search" type="text" placeholder="Search products to add"
      value="${creditSaleSearchTerm}"
      oninput="creditSaleSearchTerm = this.value; renderCreditSaleModal()"
      class="w-full border border-black/10 rounded-xl px-3 py-2.5 mb-2" />

    <div class="max-h-56 overflow-y-auto border border-black/5 rounded-xl p-2 mb-4"><div class="picker-grid">${productListHtml}</div></div>

    <div class="border-t border-black/10 pt-3 mb-3">
      <h3 class="font-display font-bold mb-2">Items (${cartCount})</h3>
      <div class="max-h-40 overflow-y-auto">${cartHtml}</div>
    </div>

    <div class="flex items-center justify-between gap-2 mb-1 text-sm">
      <span class="text-ink/50">Subtotal</span>
      <span>${formatMoney(subtotal)}</span>
    </div>
    <div class="flex items-center justify-between gap-2 mb-3">
      <label class="text-sm text-ink/50">Discount</label>
      <input id="creditsale-discount" type="number" min="0" step="any" value="${creditSaleDiscount}"
        oninput="creditSaleDiscount = this.value; renderCreditSaleModal()"
        class="w-28 border border-black/10 rounded-lg px-2 py-1.5 text-right" />
    </div>
    <div class="flex items-center justify-between gap-2 mb-4">
      <span class="font-display font-bold">Total (owed)</span>
      <span class="font-display font-bold text-lg">${formatMoney(total)}</span>
    </div>

    <div class="flex gap-2">
      <button onclick="closeModal('creditsale-modal')" class="flex-1 py-2.5 rounded-xl border border-black/10 font-semibold">Cancel</button>
      <button onclick="confirmCreditSale()" ${cartCount ? "" : "disabled"} class="flex-1 py-2.5 rounded-xl font-semibold ${cartCount ? "bg-primary text-white" : "bg-black/10 text-ink/30"}">Record Sale</button>
    </div>
  `);
}

function addToCreditSaleCart(productId) {
  const p = creditSaleProducts.find(p => p.id === productId);
  if (!p || p.quantity <= 0) return;
  const current = creditSaleCart.get(productId) || 0;
  if (current >= p.quantity) { toast(`Only ${p.quantity} units of ${p.name} available`); return; }
  creditSaleCart.set(productId, current + 1);
  renderCreditSaleModal();
}

function changeCreditSaleQty(productId, delta) {
  const p = creditSaleProducts.find(p => p.id === productId);
  const current = creditSaleCart.get(productId) || 0;
  const next = current + delta;
  if (next <= 0) { creditSaleCart.delete(productId); }
  else if (p && next > p.quantity) { toast(`Only ${p.quantity} units of ${p.name} available`); return; }
  else { creditSaleCart.set(productId, next); }
  renderCreditSaleModal();
}

function removeFromCreditSaleCart(productId) {
  creditSaleCart.delete(productId);
  renderCreditSaleModal();
}

async function confirmCreditSale() {
  if (creditSaleCart.size === 0) return;
  const customerName = creditSaleCustomerName.trim();
  if (!customerName) { toast("Enter the customer's name"); return; }

  const items = [...creditSaleCart.entries()].map(([product_id, quantity]) => ({ product_id, quantity }));

  const payload = { customer_name: customerName, customer_phone: creditSalePhone.trim(), items, discount: Number(creditSaleDiscount) || 0 };
  try {
    try {
      await Api.createCreditSale(payload);
    } catch (err) {
      // Over the customer's credit limit: the owner can allow it.
      if (err.code === "credit_limit" && confirm(`${err.message}\n\nAllow this credit sale anyway?`)) await Api.createCreditSale(payload, { override: true });
      else throw err;
    }
    closeModal("creditsale-modal");
    toast(`Credit sale recorded for ${customerName}`);
    render();
  } catch (err) {
    toast(err.message || "Could not record that credit sale");
  }
}



let aiMessages = [
  { role: "assistant", text: "Ask me things like \"what did I sell today\" or \"which products are running low\". You can type or tap the mic to speak." },
];

async function ViewAI() {
  const bubbles = aiMessages.map((m, i) => `
    <div class="flex ${m.role === "user" ? "justify-end" : "justify-start"} mb-3">
      <div data-msg-index="${i}" class="max-w-[80%] px-4 py-2.5 rounded-2xl text-sm ${m.role === "user" ? "bg-primary text-white" : "bg-surface border border-black/10"}">${escapeHtml(m.text)}</div>
    </div>`).join("");
  const documents = USE_SAMPLE_DATA ? [] : await Api.listDocuments();
  cachedDocuments = documents;

  return `
    <h1 class="font-display text-2xl font-extrabold hidden md:block mb-4">AI Assistant</h1>
    <div class="card p-4 mb-3 min-h-[50vh] flex flex-col justify-end" id="ai-thread">${bubbles}</div>
    ${pendingAttachment ? `
      <div class="flex items-center justify-between bg-primary-light text-primary-dark text-xs font-medium rounded-full px-3 py-2 mb-2">
        <span class="flex items-center gap-1.5"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>${escapeHtml(pendingAttachment.name)}</span>
        <button onclick="clearAttachment()" class="font-bold">✕</button>
      </div>
    ` : ""}
    <div class="flex gap-2">
      <label title="Attach a receipt, invoice, or document to this question only" class="w-11 h-11 rounded-full bg-surface border border-black/10 flex items-center justify-center flex-shrink-0 cursor-pointer">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>
        <input type="file" accept="image/*,.pdf" class="hidden" onchange="onAttachmentSelected(event)" />
      </label>
      <button id="mic-btn" onclick="toggleVoiceInput()" title="Record a voice question"
        class="w-11 h-11 rounded-full bg-surface border border-black/10 flex items-center justify-center flex-shrink-0">
        <svg id="mic-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"></path>
          <path d="M19 10v2a7 7 0 0 1-14 0v-2"></path>
          <line x1="12" y1="19" x2="12" y2="23"></line>
          <line x1="8" y1="23" x2="16" y2="23"></line>
        </svg>
      </button>
      <input id="ai-input" placeholder="Ask about your business" class="flex-1 border border-black/10 rounded-full px-4 py-2.5"
        onkeydown="if(event.key==='Enter') sendAIMessage()" />
      <button onclick="sendAIMessage()" class="bg-primary text-white font-semibold px-4 py-2.5 rounded-full">Ask</button>
    </div>

    <div class="card p-4 mt-4">
      <div class="flex items-center justify-between mb-1">
        <h2 class="font-display font-bold">Business Documents</h2>
        <label class="text-xs bg-primary-light text-primary-dark font-semibold px-3 py-1.5 rounded-full cursor-pointer whitespace-nowrap">
          + Upload
          <input type="file" accept="image/*,.pdf" class="hidden" onchange="onDocumentUpload(event)" />
        </label>
      </div>
      <p class="text-xs text-ink/40 mb-2">Receipts, invoices, purchase orders. Every question the AI answers can already draw on all of these together, not just one you attach.</p>
      ${documents.length ? documents.map(d => `
        <div class="border-b border-black/5 last:border-0 py-2">
          <div class="flex items-start justify-between gap-2 cursor-pointer" onclick="toggleDocumentExpanded(${d.id})">
            <div>
              <div class="text-sm font-medium">${escapeHtml(d.label || d.vendor || d.document_type || "Document")}</div>
              <div class="text-xs text-ink/45">${escapeHtml(d.document_type || "")}${d.amount ? " · " + formatMoney(d.amount) : ""}${d.document_date ? " · " + d.document_date : ""}</div>
            </div>
            <span class="text-xs text-ink/30 flex-shrink-0">${expandedDocumentId === d.id ? "▲" : "▼"}</span>
          </div>
          ${expandedDocumentId === d.id ? `
            <div class="mt-2 pl-1 space-y-2">
              <p class="text-sm text-ink/70">${escapeHtml(d.summary)}</p>
              <p class="text-xs text-ink/40">No original file is kept, only what was read from it, so this is the full record.</p>
              ${documentLineItemsHtml(d)}
              <div class="flex gap-2 flex-wrap">
                <button onclick="editDocumentLabel(${d.id})" class="text-xs bg-black/5 font-semibold px-3 py-1.5 rounded-full">Edit label</button>
                <button onclick="askAIAboutDocument(${d.id})" class="text-xs bg-primary-light text-primary-dark font-semibold px-3 py-1.5 rounded-full">Ask AI about this</button>
                <button onclick="deleteDocumentFlow(${d.id})" class="text-xs bg-danger-light text-danger font-semibold px-3 py-1.5 rounded-full">Delete</button>
              </div>
            </div>
          ` : ""}
        </div>
      `).join("") : `<div class="text-sm text-ink/40 py-3 text-center">No documents uploaded yet.</div>`}
    </div>
  `;
}

let pendingAttachment = null; // { name, mimeType, data }

async function onAttachmentSelected(event) {
  const file = event.target.files[0];
  if (!file) return;
  try {
    let data, mimeType;
    if (file.type === "application/pdf") {
      data = await blobToBase64(file);
      mimeType = "application/pdf";
    } else {
      data = (await compressImageToDataUrl(file, 1200, 1200, 0.8)).split(",")[1];
      mimeType = "image/jpeg";
    }
    pendingAttachment = { name: file.name, mimeType, data };
    render();
  } catch {
    toast("Could not read that file");
  }
}

function clearAttachment() {
  pendingAttachment = null;
  render();
}

async function onDocumentUpload(event) {
  const file = event.target.files[0];
  if (!file) return;
  toast("Reading document…");
  try {
    let data, mimeType;
    if (file.type === "application/pdf") {
      data = await blobToBase64(file);
      mimeType = "application/pdf";
    } else {
      data = (await compressImageToDataUrl(file, 1200, 1200, 0.8)).split(",")[1];
      mimeType = "image/jpeg";
    }
    const saved = await Api.uploadDocument(data, mimeType);
    toast(`Saved: ${saved.vendor || saved.document_type}${saved.amount ? " · " + formatMoney(saved.amount) : ""}. Add a label anytime by opening it.`);
    render();
  } catch (err) {
    toast(err.message || "Could not read that document");
  }
  event.target.value = "";
}

let cachedDocuments = [];
let cachedProducts = [];
let expandedDocumentId = null;
let pendingAIQuestion = null;

function toggleDocumentExpanded(id) {
  expandedDocumentId = expandedDocumentId === id ? null : id;
  render();
}

async function editDocumentLabel(id) {
  const doc = cachedDocuments.find(d => d.id === id);
  const label = prompt("Label for this document:", doc?.label || "");
  if (label === null) return;
  try {
    await Api.updateDocumentLabel(id, label.trim());
    toast("Label updated");
    render();
  } catch (err) {
    toast(err.message);
  }
}

function askAIAboutDocument(id) {
  const doc = cachedDocuments.find(d => d.id === id);
  if (!doc) return;
  expandedDocumentId = null;
  pendingAIQuestion = `Tell me more about this ${doc.document_type || "document"}${doc.label ? ` ("${doc.label}")` : ""}, and how it relates to my other business records.`;
  setView("ai");
}

async function deleteDocumentFlow(id) {
  if (!confirm("Remove this document? The AI will no longer be able to refer back to it.")) return;
  try {
    await Api.deleteDocument(id);
    toast("Document removed");
    render();
  } catch (err) {
    toast(err.message);
  }
}

// ---------------- DEBTS VIEW (people the business owes) ----------------
// A simple ledger of what the business owes suppliers and others. Each
// debt keeps its own payment history, so part payments are recorded
// and the balance always adds up. It does not touch stock, sales,
// revenue or profit.
let debtSearchTerm = "";
let debtStatusFilter = ""; // "", "pending", "paid"
let debtSortKey = "date";
let debtSortDir = "desc";
let lastRenderedDebts = [];

function localDateStr(d = new Date()) {
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${m}-${day}`;
}
function formatDay(str) {
  if (!str) return "";
  const d = new Date(String(str).slice(0, 10) + "T12:00:00");
  return isNaN(d.getTime()) ? "" : d.toLocaleDateString();
}
function isDebtOverdue(d) {
  return d.status === "pending" && !!d.due_date && String(d.due_date).slice(0, 10) < localDateStr();
}

async function ViewDebts() {
  const all = await Api.getDebts();
  lastRenderedDebts = all;

  const open = all.filter(d => d.status === "pending");
  const totalOwed = open.reduce((a, d) => a + d.balance, 0);
  const overdue = open.filter(isDebtOverdue);
  const overdueTotal = overdue.reduce((a, d) => a + d.balance, 0);

  const term = debtSearchTerm.trim().toLowerCase();
  let rowsData = all.filter(d => {
    if (debtStatusFilter && d.status !== debtStatusFilter) return false;
    if (!term) return true;
    return d.creditor_name.toLowerCase().includes(term) || (d.note || "").toLowerCase().includes(term);
  });
  const keyFn = {
    date: d => d.debt_date || "",
    name: d => d.creditor_name.toLowerCase(),
    due: d => d.due_date || "9999-99-99",
    balance: d => d.balance,
  }[debtSortKey] || (d => d.debt_date || "");
  rowsData = [...rowsData].sort((a, b) => {
    const x = keyFn(a), y = keyFn(b);
    const cmp = x > y ? 1 : x < y ? -1 : 0;
    return debtSortDir === "asc" ? cmp : -cmp;
  });

  const statusTabs = [["", "All"], ["pending", "Owing"], ["paid", "Settled"]].map(([key, label]) => `
    <button onclick="debtStatusFilter='${key}'; render()" class="px-3 py-1.5 rounded-full text-sm font-medium ${debtStatusFilter === key ? "bg-primary text-white" : "bg-surface border border-black/10"}">${label}</button>
  `).join("");
  const sortOptions = [["date", "Date"], ["name", "Name"], ["due", "Due date"], ["balance", "Balance"]]
    .map(([key, label]) => `<option value="${key}" ${debtSortKey === key ? "selected" : ""}>${label}</option>`).join("");

  const rows = rowsData.length ? rowsData.map(d => {
    const late = isDebtOverdue(d);
    const pill = d.status === "paid"
      ? `<span class="text-xs font-semibold px-2 py-0.5 rounded-full flex-shrink-0 bg-primary-light text-primary-dark">Settled</span>`
      : late
        ? `<span class="text-xs font-semibold px-2 py-0.5 rounded-full flex-shrink-0 pill-overdue">Overdue</span>`
        : `<span class="text-xs font-semibold px-2 py-0.5 rounded-full flex-shrink-0 bg-amber-light text-amber-dark">Owing</span>`;
    return `
    <div onclick="openDebtDetail(${d.id})" class="flex items-start gap-3 py-3 border-b border-black/5 last:border-0 cursor-pointer active:bg-black/5 rounded-lg px-1 -mx-1">
      <div class="flex-1 min-w-0">
        <div class="flex items-center justify-between gap-2">
          <div class="font-medium truncate">${escapeHtml(d.creditor_name)}</div>
          ${pill}
        </div>
        ${d.note ? `<div class="text-xs text-ink/45 truncate">${escapeHtml(d.note)}</div>` : ""}
        <div class="text-xs text-ink/45">Owed since ${formatDay(d.debt_date)}${d.due_date ? ` · Due ${formatDay(d.due_date)}` : ""}</div>
      </div>
      <div class="text-right flex-shrink-0">
        ${d.status === "pending"
          ? `<div class="font-semibold text-danger">${formatMoney(d.balance)}</div>${d.amount_paid > 0 ? `<div class="text-xs text-ink/45">of ${formatMoney(d.total_amount)}</div>` : `<div class="text-xs text-ink/45">owed</div>`}`
          : `<div class="font-semibold">${formatMoney(d.total_amount)}</div><div class="text-xs text-primary">Paid in full</div>`}
      </div>
    </div>`;
  }).join("") : `<div class="text-center py-12 text-ink/40">${all.length ? "No debts match your search or filter." : "No debts recorded yet. Tap + Add Debt when you owe someone."}</div>`;

  return `
    <div class="flex items-center justify-between mb-4 gap-2">
      <h1 class="font-display text-2xl font-extrabold hidden md:block">Debts</h1>
      <button onclick="openDebtForm()" class="bg-primary text-white font-semibold px-4 py-2.5 rounded-full text-sm whitespace-nowrap">+ Add Debt</button>
    </div>

    <div class="grid grid-cols-2 gap-3 mb-4">
      <div class="stat-card">
        <div class="text-xs text-ink/50">Total you owe</div>
        <div class="font-display text-xl font-extrabold text-danger">${formatMoney(totalOwed)}</div>
        <div class="text-xs text-ink/40">${open.length} ${open.length === 1 ? "person" : "people"}</div>
      </div>
      <div class="stat-card">
        <div class="text-xs text-ink/50">Overdue</div>
        <div class="font-display text-xl font-extrabold ${overdue.length ? "text-danger" : ""}">${formatMoney(overdueTotal)}</div>
        <div class="text-xs text-ink/40">${overdue.length} past due date</div>
      </div>
    </div>

    <input type="text" placeholder="Search by name or note" value="${escapeHtml(debtSearchTerm)}"
      oninput="debtSearchTerm = this.value; render()"
      class="w-full border border-black/10 rounded-xl px-3 py-2.5 mb-3" />

    <div class="flex items-center justify-between gap-2 mb-3 flex-wrap">
      <div class="flex gap-2">${statusTabs}</div>
      <div class="flex items-center gap-1">
        <select onchange="debtSortKey=this.value; render()" class="border border-black/10 rounded-lg px-2 py-1.5 text-sm">${sortOptions}</select>
        <button onclick="debtSortDir = debtSortDir === 'asc' ? 'desc' : 'asc'; render()" class="border border-black/10 rounded-lg px-2 py-1.5 text-sm" title="Toggle sort direction">${debtSortDir === "asc" ? "↑" : "↓"}</button>
      </div>
    </div>

    <div class="card p-4">${rows}</div>
  `;
}

// ---- Add debt ----
function openDebtForm(editId = null) {
  const d = editId ? lastRenderedDebts.find(x => x.id === editId) : null;
  if (editId && !d) return;
  document.getElementById("debt-modal-body").innerHTML = `
    <div class="flex items-center justify-between mb-4">
      <h2 class="font-display text-xl font-extrabold">${d ? "Edit debt" : "Add debt"}</h2>
      <button onclick="closeModal('debt-modal')" class="text-ink/40 text-xl leading-none">✕</button>
    </div>
    <div class="space-y-3">
      <div>
        <label class="text-xs font-semibold text-ink/50">Who do you owe?</label>
        <input id="debt-name" maxlength="120" value="${d ? escapeHtml(d.creditor_name) : ""}" placeholder="Name of person or supplier" class="w-full border border-black/10 rounded-xl px-3 py-2.5 mt-1" />
      </div>
      <div>
        <label class="text-xs font-semibold text-ink/50">Amount owed</label>
        <input id="debt-amount" type="number" inputmode="decimal" min="0" step="any" value="${d ? d.total_amount : ""}" placeholder="0" class="w-full border border-black/10 rounded-xl px-3 py-2.5 mt-1" />
        ${d && d.amount_paid > 0 ? `<div class="text-xs text-ink/45 mt-1">${formatMoney(d.amount_paid)} already paid. The total cannot be less than that.</div>` : ""}
      </div>
      <div>
        <label class="text-xs font-semibold text-ink/50">What is it for? (optional)</label>
        <input id="debt-note" maxlength="500" value="${d ? escapeHtml(d.note || "") : ""}" placeholder="e.g. 20 cartons of noodles" class="w-full border border-black/10 rounded-xl px-3 py-2.5 mt-1" />
      </div>
      <div class="grid grid-cols-2 gap-3">
        <div>
          <label class="text-xs font-semibold text-ink/50">Date owed</label>
          <input id="debt-date" type="date" value="${d ? String(d.debt_date).slice(0, 10) : localDateStr()}" class="w-full border border-black/10 rounded-xl px-3 py-2.5 mt-1" />
        </div>
        <div>
          <label class="text-xs font-semibold text-ink/50">Due date (optional)</label>
          <input id="debt-due" type="date" value="${d && d.due_date ? String(d.due_date).slice(0, 10) : ""}" class="w-full border border-black/10 rounded-xl px-3 py-2.5 mt-1" />
        </div>
      </div>
    </div>
    <div class="flex gap-2 mt-5">
      <button onclick="closeModal('debt-modal')" class="flex-1 py-2.5 rounded-xl border border-black/10 font-semibold">Cancel</button>
      <button id="debt-save-btn" onclick="submitDebt(${d ? d.id : "null"})" class="flex-1 py-2.5 rounded-xl bg-primary text-white font-semibold">${d ? "Save changes" : "Save debt"}</button>
    </div>
  `;
  document.getElementById("debt-modal").classList.remove("hidden");
}

async function submitDebt(editId = null) {
  const creditor_name = document.getElementById("debt-name").value.trim();
  const amount = Number(document.getElementById("debt-amount").value);
  const note = document.getElementById("debt-note").value.trim();
  const debt_date = document.getElementById("debt-date").value || localDateStr();
  const due_date = document.getElementById("debt-due").value || null;

  if (!creditor_name) { toast("Enter who you owe"); return; }
  if (!isFinite(amount) || amount <= 0) { toast("Enter an amount greater than zero"); return; }
  if (due_date && due_date < debt_date) { toast("The due date cannot be before the date owed"); return; }

  const btn = document.getElementById("debt-save-btn");
  const label = btn.textContent;
  btn.disabled = true; btn.classList.add("opacity-60"); btn.textContent = "Saving…";
  try {
    if (editId) await Api.updateDebt(editId, { creditor_name, amount, note, debt_date, due_date });
    else await Api.createDebt({ creditor_name, amount, note, debt_date, due_date });
    closeModal("debt-modal");
    toast(editId ? "Debt updated" : "Debt recorded");
    render();
  } catch (err) {
    toast(err.message || "Could not save that debt");
    btn.disabled = false; btn.classList.remove("opacity-60"); btn.textContent = label;
  }
}

// ---- Debt detail, payments and delete ----
function openDebtDetail(id) {
  const d = lastRenderedDebts.find(x => x.id === id);
  if (!d) return;
  const late = isDebtOverdue(d);
  const pill = d.status === "paid"
    ? `<span class="inline-block text-xs font-semibold px-2 py-0.5 rounded-full mb-4 bg-primary-light text-primary-dark">Settled</span>`
    : late
      ? `<span class="inline-block text-xs font-semibold px-2 py-0.5 rounded-full mb-4 pill-overdue">Overdue</span>`
      : `<span class="inline-block text-xs font-semibold px-2 py-0.5 rounded-full mb-4 bg-amber-light text-amber-dark">Owing</span>`;

  const payments = (d.payments || []).map(p => `
    <div class="flex justify-between py-1.5 border-b border-black/5 last:border-0 text-sm">
      <span>${dbDate(p.paid_at).toLocaleDateString()}${p.note ? ` <span class="text-ink/40">${escapeHtml(p.note)}</span>` : ""}</span>
      <span class="font-medium">${formatMoney(p.amount)}</span>
    </div>`).join("");

  document.getElementById("debt-modal-body").innerHTML = `
    <div class="flex items-center justify-between mb-1">
      <h2 class="font-display text-xl font-extrabold break-words min-w-0">${escapeHtml(d.creditor_name)}</h2>
      <button onclick="closeModal('debt-modal')" class="text-ink/40 text-xl leading-none">✕</button>
    </div>
    ${pill}
    ${d.note ? `<p class="text-sm text-ink/60 mb-4 break-words">${escapeHtml(d.note)}</p>` : ""}

    <div class="space-y-2 text-sm border-t border-black/10 pt-3">
      <div class="flex justify-between"><span class="text-ink/50">Total owed</span><span class="font-bold">${formatMoney(d.total_amount)}</span></div>
      <div class="flex justify-between"><span class="text-ink/50">Paid so far</span><span class="font-semibold text-primary">${formatMoney(d.amount_paid)}</span></div>
      <div class="flex justify-between"><span class="text-ink/50">Balance</span><span class="font-semibold ${d.status === "pending" ? "text-danger" : "text-primary"}">${d.status === "pending" ? formatMoney(d.balance) : "Settled"}</span></div>
      <div class="flex justify-between border-t border-black/10 pt-3"><span class="text-ink/50">Owed since</span><span class="font-semibold text-right">${formatDay(d.debt_date)}</span></div>
      ${d.due_date ? `<div class="flex justify-between"><span class="text-ink/50">Due date</span><span class="font-semibold text-right ${late ? "text-danger" : ""}">${formatDay(d.due_date)}</span></div>` : ""}
      ${d.paid_at ? `<div class="flex justify-between"><span class="text-ink/50">Settled on</span><span class="font-semibold text-right">${dbDate(d.paid_at).toLocaleDateString()}</span></div>` : ""}
    </div>

    <div class="mt-4">
      <div class="text-xs font-semibold text-ink/45 mb-1">Payments made</div>
      ${payments || `<div class="text-sm text-ink/40">No payments yet</div>`}
    </div>

    ${d.status === "pending" ? `
    <div class="mt-5 border-t border-black/10 pt-4 space-y-2">
      <label class="text-xs font-semibold text-ink/50">Record a payment</label>
      <input id="debt-pay-amount" type="number" inputmode="decimal" min="0" step="any" value="${d.balance}" class="w-full border border-black/10 rounded-xl px-3 py-2.5" />
      <input id="debt-pay-note" maxlength="200" placeholder="Note (optional)" class="w-full border border-black/10 rounded-xl px-3 py-2.5" />
      <button id="debt-pay-btn" onclick="submitDebtPayment(${d.id})" class="w-full bg-primary text-white font-semibold py-2.5 rounded-xl">Record payment</button>
    </div>` : ""}

    <div class="flex gap-2 mt-4">
      <button onclick="closeModal('debt-modal')" class="flex-1 py-2.5 rounded-xl border border-black/10 font-semibold">Close</button>
      <button onclick="openDebtForm(${d.id})" class="py-2.5 px-4 rounded-xl border text-primary font-semibold" style="border-color:rgba(15,107,76,0.3)">Edit</button>
      <button onclick="removeDebt(${d.id})" class="py-2.5 px-4 rounded-xl border border-danger/20 text-danger font-semibold">Delete</button>
    </div>
  `;
  document.getElementById("debt-modal").classList.remove("hidden");
}

async function submitDebtPayment(id) {
  const amount = Number(document.getElementById("debt-pay-amount").value);
  const note = document.getElementById("debt-pay-note").value.trim();
  if (!isFinite(amount) || amount <= 0) { toast("Enter a payment amount greater than zero"); return; }
  const btn = document.getElementById("debt-pay-btn");
  btn.disabled = true; btn.classList.add("opacity-60"); btn.textContent = "Saving…";
  try {
    await Api.addDebtPayment(id, { amount, note });
    closeModal("debt-modal");
    toast("Payment recorded");
    render();
  } catch (err) {
    toast(err.message || "Could not record that payment");
    btn.disabled = false; btn.classList.remove("opacity-60"); btn.textContent = "Record payment";
  }
}

async function removeDebt(id) {
  if (!confirm("Delete this debt and its payment history? This cannot be undone.")) return;
  try {
    await Api.deleteDebt(id);
    closeModal("debt-modal");
    toast("Debt deleted");
    render();
  } catch (err) {
    toast(err.message || "Could not delete that debt");
  }
}

// ---------------- APPLY DOCUMENT ITEMS TO STOCK ----------------
// Extracted line items are always shown for review, never applied
// automatically, a misread quantity should never silently corrupt
// real stock numbers.

let reviewingDocumentId = null;
let reviewItems = [];
let reviewProductsCache = null;

function documentLineItemsHtml(d) {
  let items = [];
  try { items = JSON.parse(d.line_items || "[]"); } catch { items = []; }
  if (!items.length) return "";

  if (d.applied) {
    return `<p class="text-xs text-primary-dark bg-primary-light rounded-full px-3 py-1.5 inline-block">✓ ${items.length} item${items.length === 1 ? "" : "s"} already applied to stock</p>`;
  }

  const directionLabel = d.direction === "sale" ? "sale" : "purchase";
  return `
    <button onclick="toggleReviewItems(${d.id})" class="text-xs bg-amber-light text-amber-dark font-semibold px-3 py-1.5 rounded-full">
      Review ${items.length} item${items.length === 1 ? "" : "s"} found (looks like a ${directionLabel})
    </button>
    ${reviewingDocumentId === d.id ? renderReviewItemsHtml(d.direction) : ""}
  `;
}

function guessProductMatch(description) {
  if (!reviewProductsCache) return null;
  const desc = description.toLowerCase().trim();
  let match = reviewProductsCache.find((p) => p.name.toLowerCase() === desc);
  if (!match) match = reviewProductsCache.find((p) => desc.includes(p.name.toLowerCase()) || p.name.toLowerCase().includes(desc));
  return match ? match.id : null;
}

async function toggleReviewItems(id) {
  if (reviewingDocumentId === id) {
    reviewingDocumentId = null;
    render();
    return;
  }
  const doc = cachedDocuments.find((d) => d.id === id);
  if (!doc) return;
  try { reviewItems = JSON.parse(doc.line_items || "[]"); } catch { reviewItems = []; }
  reviewingDocumentId = id;

  if (!reviewProductsCache) {
    try { reviewProductsCache = await Api.getProducts(""); } catch { reviewProductsCache = []; }
  }
  render();
}

function renderReviewItemsHtml(direction) {
  if (!reviewProductsCache) return `<p class="text-xs text-ink/40 py-2">Loading products…</p>`;
  const defaultDirection = direction === "sale" ? "sale" : "purchase";
  return `
    <div class="mt-2 space-y-3 bg-black/5 rounded-xl p-3">
      ${reviewItems.map((item, i) => `
        <div>
          <p class="text-xs text-ink/50 mb-1">"${escapeHtml(item.description)}" on the document</p>
          <div class="flex items-center gap-2 flex-wrap">
            <select id="review-product-${i}" class="flex-1 min-w-[140px] border border-black/10 rounded-lg px-2 py-1.5 text-xs bg-white">
              <option value="">— no match, skip —</option>
              ${reviewProductsCache.map((p) => `<option value="${p.id}" ${guessProductMatch(item.description) === p.id ? "selected" : ""}>${escapeHtml(p.name)}</option>`).join("")}
            </select>
            <input id="review-qty-${i}" type="number" value="${item.quantity}" class="w-16 border border-black/10 rounded-lg px-2 py-1.5 text-xs" />
            <select id="review-direction-${i}" class="border border-black/10 rounded-lg px-2 py-1.5 text-xs bg-white">
              <option value="purchase" ${defaultDirection === "purchase" ? "selected" : ""}>+ Add stock</option>
              <option value="sale" ${defaultDirection === "sale" ? "selected" : ""}>− Sell</option>
            </select>
          </div>
        </div>
      `).join("")}
      <button onclick="applyReviewedItems(${reviewingDocumentId})" class="w-full bg-primary text-white text-xs font-semibold py-2 rounded-lg">Apply to stock</button>
    </div>
  `;
}

async function applyReviewedItems(documentId) {
  let appliedCount = 0;
  let skippedCount = 0;

  for (let i = 0; i < reviewItems.length; i++) {
    const productSelect = document.getElementById(`review-product-${i}`);
    const qtyInput = document.getElementById(`review-qty-${i}`);
    const directionSelect = document.getElementById(`review-direction-${i}`);
    if (!productSelect || !productSelect.value) { skippedCount++; continue; }
    const productId = Number(productSelect.value);
    const quantity = parseInt(qtyInput.value);
    if (!quantity || quantity <= 0) { skippedCount++; continue; }

    try {
      if (directionSelect.value === "sale") await Api.sell(productId, quantity);
      else await Api.addStock(productId, quantity, 0, "", "From uploaded document");
      appliedCount++;
    } catch {
      skippedCount++;
    }
  }

  try { await Api.markDocumentApplied(documentId); } catch {}
  reviewingDocumentId = null;
  reviewProductsCache = null;
  toast(`Applied ${appliedCount} item${appliedCount === 1 ? "" : "s"} to stock${skippedCount ? `, skipped ${skippedCount}` : ""}`);
  render();
}

async function sendAIMessage() {
  const input = document.getElementById("ai-input");
  const question = input.value.trim();
  if (!question) return;
  const attachment = pendingAttachment;
  aiMessages.push({ role: "user", text: attachment ? `Attached: ${attachment.name}\n${question}` : question });
  input.value = "";
  pendingAttachment = null;
  const replyIndex = aiMessages.length;
  aiMessages.push({ role: "assistant", text: "···" });
  render();

  let answer;
  try {
    const result = await Api.askAI(question, attachment);
    answer = result.answer || "Sorry, I could not get an answer just now.";
  } catch (err) {
    answer = "Sorry, I could not reach the AI assistant. Check your connection and try again.";
  }
  await typeOutMessage(replyIndex, answer);
}

// Reveals the AI's reply a few characters at a time so it reads like
// it is being typed live, instead of the full answer appearing at once.
function typeOutMessage(index, fullText) {
  return new Promise((resolve) => {
    const bubble = document.querySelector(`[data-msg-index="${index}"]`);
    let shown = 0;
    const timer = setInterval(() => {
      shown += 2;
      const text = fullText.slice(0, shown);
      aiMessages[index].text = text;
      if (bubble) bubble.textContent = text;
      if (shown >= fullText.length) {
        clearInterval(timer);
        aiMessages[index].text = fullText;
        resolve();
      }
    }, 15);
  });
}

// Records real audio and sends it to Gemini to transcribe, an actual
// AI feature rather than the browser's own built in speech engine.
// Falls back gracefully where microphone access isn't available.
let mediaRecorder = null;
let recordedChunks = [];

async function toggleVoiceInput() {
  if (!navigator.mediaDevices || !window.MediaRecorder) {
    toast("Voice recording is not supported on this browser");
    return;
  }

  const micBtn = document.getElementById("mic-btn");

  if (mediaRecorder && mediaRecorder.state === "recording") {
    mediaRecorder.stop();
    return;
  }

  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch {
    toast("Microphone access was blocked or unavailable");
    return;
  }

  const candidates = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg"];
  const mimeType = candidates.find((t) => MediaRecorder.isTypeSupported(t)) || "";

  mediaRecorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
  recordedChunks = [];

  mediaRecorder.ondataavailable = (e) => { if (e.data.size > 0) recordedChunks.push(e.data); };

  mediaRecorder.onstop = async () => {
    stream.getTracks().forEach((track) => track.stop());
    micBtn.classList.remove("mic-active");
    setMicIcon("idle");

    const blob = new Blob(recordedChunks, { type: mediaRecorder.mimeType || mimeType || "audio/webm" });
    if (blob.size === 0) { mediaRecorder = null; return; }

    setMicIcon("loading");
    try {
      const base64 = await blobToBase64(blob);
      const { text } = await Api.transcribeAudio(base64, blob.type);
      if (text) document.getElementById("ai-input").value = text;
      else toast("Didn't catch that, try again");
    } catch (err) {
      toast(err.message || "Could not transcribe that recording");
    }
    setMicIcon("idle");
    mediaRecorder = null;
  };

  mediaRecorder.start();
  micBtn.classList.add("mic-active");
  setMicIcon("recording");
}

function setMicIcon(state) {
  const icon = document.getElementById("mic-icon");
  if (!icon) return;
  if (state === "loading") {
    icon.innerHTML = `<circle cx="12" cy="12" r="3"><animate attributeName="opacity" values="1;0.2;1" dur="1s" repeatCount="indefinite" /></circle>`;
  } else if (state === "recording") {
    icon.innerHTML = `<circle cx="12" cy="12" r="6" fill="currentColor" stroke="none"></circle>`;
  } else {
    icon.innerHTML = `
      <path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"></path>
      <path d="M19 10v2a7 7 0 0 1-14 0v-2"></path>
      <line x1="12" y1="19" x2="12" y2="23"></line>
      <line x1="8" y1="23" x2="16" y2="23"></line>`;
  }
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.split(",")[1]);
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

// ---------------- SETTINGS VIEW ----------------

async function ViewSettings() {
  if (isStaff()) return xStaffSettingsHtml();
  const xData = USE_SAMPLE_DATA ? null : await xLoadOwnerData();
  const s = USE_SAMPLE_DATA ? sampleSettings : await Api.getSettings();
  shopSettings = s;
  originalLogo = s.logo_url || "";
  pendingLogoDataUrl = null;
  const shops = USE_SAMPLE_DATA ? [] : await Api.listShops();
  const posSettings = !USE_SAMPLE_DATA && typeof posLoadCfg === "function" ? await posLoadCfg(true) : null;

  return `
    <h1 class="font-display text-2xl font-extrabold hidden md:block mb-4">Settings</h1>

    ${!USE_SAMPLE_DATA && shops.length ? `
    <div class="card p-4 mb-4">
      <h2 class="font-display font-bold mb-1">Your shops</h2>
      <p class="text-sm text-ink/50 mb-3">One login, several shops or branches. Switch between them anytime.</p>
      <div class="space-y-2">
        ${shops.map(sh => `
          <div class="flex items-center justify-between py-2 border-b border-black/5 last:border-0">
            <div>
              <div class="font-medium">${escapeHtml(sh.shop_name)}${String(sh.id) === activeShopId ? " (current)" : ""}</div>
            </div>
            <div class="flex gap-2">
              ${String(sh.id) !== activeShopId ? `<button onclick="switchShop(${sh.id})" class="text-xs bg-primary-light text-primary-dark font-semibold px-3 py-1.5 rounded-full">Switch</button>` : ""}
              <button onclick="duplicateShopFlow(${sh.id})" class="text-xs bg-black/5 font-semibold px-3 py-1.5 rounded-full">Duplicate</button>
              ${!sh.is_owner ? `<button onclick="deleteShopFlow(${sh.id}, ${jsArg(sh.shop_name)})" class="text-xs bg-danger-light text-danger font-semibold px-3 py-1.5 rounded-full">Delete</button>` : ""}
            </div>
          </div>
        `).join("")}
      </div>
      <button onclick="createShopFlow()" class="w-full bg-primary text-white font-semibold py-2.5 rounded-xl mt-3">+ Create another shop</button>
    </div>
    ` : ""}

    <div class="card p-4 space-y-3">
      <div class="flex items-center gap-3">
        <div id="logo-preview" class="w-14 h-14 rounded-full bg-black/5 bg-cover bg-center flex items-center justify-center text-ink/30 overflow-hidden"
          style="${s.logo_url ? `background-image:url('${safeCssUrl(s.logo_url)}')` : ""}">${s.logo_url ? "" : `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 7h20"/><path d="M19 7V4a1 1 0 0 0-1-1H6a1 1 0 0 0-1 1v3"/><path d="M4 7v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7"/><path d="M8 14h8"/></svg>`}</div>
        <div class="flex flex-col items-start gap-1">
          <label id="logo-label" class="text-sm font-semibold text-primary cursor-pointer">${s.logo_url ? "Change logo" : "Add logo"}<input type="file" accept="image/*" class="hidden" onchange="onLogoSelected(event)" /></label>
          <button type="button" id="logo-remove" onclick="removeLogo()" class="text-xs font-semibold text-danger ${s.logo_url ? "" : "hidden"}">Remove logo</button>
        </div>
      </div>
      <div>
        <label class="text-xs text-ink/50">Business name</label>
        <input id="set-name" value="${escapeHtml(s.business_name || "")}" class="w-full border border-black/10 rounded-xl px-3 py-2.5 mt-1" />
      </div>
      <div>
        <label class="text-xs text-ink/50">Business description</label>
        <input id="set-desc" value="${escapeHtml(s.business_description || "")}" class="w-full border border-black/10 rounded-xl px-3 py-2.5 mt-1" />
      </div>
      <div>
        <label class="text-xs text-ink/50">Currency</label>
        <select id="set-currency" class="w-full border border-black/10 rounded-xl px-3 py-2.5 mt-1 bg-white">
          ${Object.entries(CURRENCIES).map(([code, c]) => `
            <option value="${code}" ${((s.currency_code || "NGN") === code) ? "selected" : ""}>${code} — ${c.symbol} ${escapeHtml(c.name)}</option>
          `).join("")}
        </select>
      </div>
      <div>
        <label class="text-xs text-ink/50">Default low stock alert</label>
        <input id="set-threshold" type="number" value="${s.default_low_stock_threshold ?? 5}" class="w-full border border-black/10 rounded-xl px-3 py-2.5 mt-1" />
      </div>
      <button onclick="saveSettings()" class="w-full bg-primary text-white font-semibold py-2.5 rounded-xl mt-2">Save Settings</button>
    </div>

    ${!USE_SAMPLE_DATA && typeof posSettingsCardHtml === "function" ? posSettingsCardHtml(posSettings) : ""}

    <div class="card p-4 mt-4">
      <h2 class="font-display font-bold mb-1">Business report</h2>
      <p class="text-sm text-ink/50 mb-3">Download products, sales, and profit as a spreadsheet file.</p>
      <button onclick="downloadReport()" class="w-full bg-primary text-white font-semibold py-2.5 rounded-xl">Download report (CSV)</button>
    </div>

    ${!USE_SAMPLE_DATA ? `
    <div class="card p-4 mt-4">
      <h2 class="font-display font-bold mb-1">Bulk import</h2>
      <p class="text-sm text-ink/50 mb-3">Already have products, sales, or stock in a spreadsheet? Upload it instead of typing everything in by hand.</p>
      <select id="import-type" class="w-full border border-black/10 rounded-xl px-3 py-2.5 mb-2 bg-white">
        <option value="products">Products (name, selling_price, cost_price, quantity, sku, category, description, low_stock_threshold)</option>
        <option value="sales">Sales history (product_name or sku, quantity, unit_price, unit_cost, sold_at)</option>
        <option value="stock">Stock additions (product_name or sku, quantity_change, note)</option>
      </select>
      <input id="import-file" type="file" accept=".csv,.xlsx,.xls" onchange="showFileSelection('import-file')" class="w-full border border-black/10 rounded-xl px-3 py-2.5 mb-2" />
      <div id="import-file-info"></div>
      <p class="text-xs text-ink/40 mb-2">First row must be column headers matching the names above. Products import creates new products or updates existing ones matched by SKU or name. Sales import logs history without changing current stock. Stock import adds to current stock, same as Add Stock.</p>
      <button onclick="runBulkImport()" class="w-full bg-amber text-white font-semibold py-2.5 rounded-xl">Import file</button>
      <div id="import-review"></div>

      <div class="border-t border-black/5 mt-4 pt-4">
        <p class="text-sm font-medium mb-1">File in a different format?</p>
        <p class="text-xs text-ink/40 mb-2">Use your own column names, whatever your spreadsheet already has, and the AI will figure out how they line up. You'll get a chance to review before anything is imported. You can select more than one file, they're reviewed and imported one at a time.</p>
        <input id="smart-import-file" type="file" accept=".csv,.xlsx,.xls" multiple onchange="showFileSelection('smart-import-file')" class="w-full border border-black/10 rounded-xl px-3 py-2.5 mb-2" />
        <div id="smart-import-file-info"></div>
        <button onclick="runSmartImport()" class="w-full bg-primary-light text-primary-dark font-semibold py-2.5 rounded-xl">Smart import (any format)</button>
      </div>
      <div id="smart-import-review"></div>
    </div>
    ` : ""}

    ${!USE_SAMPLE_DATA ? xOwnerCardsHtml(xData) : ""}

    ${!USE_SAMPLE_DATA ? `
    ${subscriptionCardHtml()}
    <div class="card p-4 space-y-3 mt-4">
      <h2 class="font-display font-bold">Change password</h2>
      ${passwordFieldHtml("cp-current", "Current password")}
      ${passwordFieldHtml("cp-new", "New password")}
      ${passwordFieldHtml("cp-confirm", "Confirm new password")}
      <button onclick="submitChangePassword()" class="w-full bg-primary text-white font-semibold py-2.5 rounded-xl">Update Password</button>
    </div>
    <div class="card p-4 space-y-3 mt-4">
      <h2 class="font-display font-bold">Security question</h2>
      <p class="text-sm text-ink/50">This is what unlocks a password reset if you're ever locked out. Update it if you want a different one.</p>
      ${passwordFieldHtml("sq-current-password", "Current password")}
      <input id="sq-question" placeholder="New security question" class="w-full border border-black/10 rounded-xl px-3 py-2.5" />
      <input id="sq-answer" placeholder="New answer" class="w-full border border-black/10 rounded-xl px-3 py-2.5" />
      <button onclick="submitUpdateSecurityQuestion()" class="w-full bg-primary text-white font-semibold py-2.5 rounded-xl">Update Security Question</button>
    </div>
    <button onclick="logout()" class="w-full text-danger font-semibold py-2.5 rounded-xl border border-danger/20 mt-4">Log out</button>
    <div class="card p-4 mt-8" style="border-color:rgba(193,68,60,0.35)">
      <h2 class="font-display font-bold text-danger">Delete account</h2>
      <p class="text-sm text-ink/60 mt-1 mb-3">Permanently delete your account and all of its data. This cannot be undone.</p>
      <button onclick="openDeleteAccount()" class="w-full text-white font-semibold py-2.5 rounded-xl" style="background:#C1443C">Delete account</button>
    </div>
    ` : ""}
  `;
}

async function submitChangePassword() {
  const current = document.getElementById("cp-current").value;
  const next = document.getElementById("cp-new").value;
  const confirm = document.getElementById("cp-confirm").value;

  if (!current || !next) { toast("Fill in both password fields"); return; }
  if (next.length < 6) { toast("New password must be at least 6 characters"); return; }
  if (next !== confirm) { toast("New passwords don't match"); return; }

  try {
    await Api.changePassword(current, next);
    toast("Password updated");
    document.getElementById("cp-current").value = "";
    document.getElementById("cp-new").value = "";
    document.getElementById("cp-confirm").value = "";
  } catch (err) {
    toast(err.message);
  }
}

// ---------------- DELETE ACCOUNT ----------------

function openDeleteAccount() {
  document.getElementById("info-modal-body").innerHTML = `
    <h2 class="font-display text-xl font-extrabold mb-3 text-danger">Delete your account?</h2>
    <div class="rounded-2xl p-3 text-sm leading-relaxed mb-4" style="background:#F8E2DF;color:#7A2620">
      <p class="font-semibold mb-1">This is permanent and cannot be undone.</p>
      <p>Everything in your account is deleted: all shops and branches, products, stock history, sales, credit sales, uploaded document summaries, and settings. Any active subscription is cancelled so you will not be billed again. To use Denquva again you will need to create a new account.</p>
    </div>
    <div class="space-y-3">
      ${passwordFieldHtml("del-password", "Enter your password", `autocomplete="current-password"`)}
      <input id="del-confirm" placeholder="Type DELETE to confirm" autocomplete="off" autocapitalize="characters" class="w-full border border-black/10 rounded-xl px-3 py-2.5" />
    </div>
    <button id="del-submit-btn" onclick="submitDeleteAccount()" class="w-full text-white font-semibold py-2.5 rounded-xl mt-4" style="background:#C1443C">Delete my account forever</button>
    <button onclick="closeModal('info-modal')" class="w-full border border-black/10 font-semibold py-2.5 rounded-xl mt-2">Cancel</button>
  `;
  document.getElementById("info-modal").classList.remove("hidden");
}

async function submitDeleteAccount() {
  const password = document.getElementById("del-password").value;
  const typed = document.getElementById("del-confirm").value.trim().toUpperCase();
  if (!password) { toast("Enter your password to continue"); return; }
  if (typed !== "DELETE") { toast("Type DELETE to confirm"); return; }

  const btn = document.getElementById("del-submit-btn");
  btn.disabled = true;
  btn.classList.add("opacity-60");
  btn.textContent = "Deleting…";
  try {
    await Api.deleteAccount(password);
    closeModal("info-modal");
    logout({ wipe: true });
    toast("Your account has been deleted.");
  } catch (err) {
    toast(err.message);
    btn.disabled = false;
    btn.classList.remove("opacity-60");
    btn.textContent = "Delete my account forever";
  }
}

// ---------------- MULTI SHOP ----------------

function switchShop(id) {
  activeShopId = String(id);
  localStorage.setItem("denquva_active_shop_id", activeShopId);
  shopSettings = null;
  toast("Switched shop");
  render();
}

async function createShopFlow() {
  const name = prompt("Name for the new shop:");
  if (!name || !name.trim()) return;
  try {
    const newShop = await Api.createShop(name.trim());
    toast(`${newShop.shop_name} created`);
    switchShop(newShop.id);
  } catch (err) {
    toast(err.message);
  }
}

async function duplicateShopFlow(id) {
  if (!confirm("Duplicate this shop? It copies the product catalog and settings into a brand new shop, starting with zero stock and no sales history.")) return;
  try {
    const newShop = await Api.duplicateShop(id);
    toast(`Duplicated as "${newShop.shop_name}" (${newShop.products_copied} products copied)`);
    render();
  } catch (err) {
    toast(err.message);
  }
}

async function deleteShopFlow(id, name) {
  if (!confirm(`Delete "${name}"? This only works if nothing has been sold or restocked there yet, it's meant for undoing a shop you just created or duplicated by mistake.`)) return;
  try {
    await Api.deleteShop(id);
    if (activeShopId === String(id)) {
      activeShopId = String(currentShop.id);
      localStorage.setItem("denquva_active_shop_id", activeShopId);
      shopSettings = null;
    }
    toast(`"${name}" deleted`);
    render();
  } catch (err) {
    toast(err.message);
  }
}

async function submitUpdateSecurityQuestion() {
  const current_password = document.getElementById("sq-current-password").value;
  const security_question = document.getElementById("sq-question").value.trim();
  const security_answer = document.getElementById("sq-answer").value.trim();
  if (!current_password || !security_question || !security_answer) { toast("Fill in all three fields"); return; }

  try {
    await Api.updateSecurityQuestion(current_password, security_question, security_answer);
    toast("Security question updated");
    document.getElementById("sq-current-password").value = "";
    document.getElementById("sq-question").value = "";
    document.getElementById("sq-answer").value = "";
  } catch (err) {
    toast(err.message);
  }
}

// ---------------- BUSINESS REPORT (CSV) ----------------

function csvEscape(value) {
  const str = String(value ?? "");
  return /[",\n]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
}

async function downloadReport() {
  try {
    const [products, sales, dashboard] = await Promise.all([
      Api.getProducts(""), Api.getSales("all"), Api.getDashboard(),
    ]);
    const shopName = shopSettings?.business_name || "My Shop";
    const now = new Date();
    const rows = [];

    rows.push(["Denquva business report"]);
    rows.push(["Shop", shopName]);
    rows.push(["Generated", now.toLocaleDateString(), now.toLocaleTimeString()]);
    rows.push(["Total products", dashboard.total_products]);
    rows.push(["Units in stock", dashboard.total_stock]);
    rows.push(["Total revenue (all time)", sales.reduce((a, s) => a + s.total_amount, 0)]);
    rows.push(["Total estimated profit (all time)", sales.reduce((a, s) => a + s.estimated_profit, 0)]);
    rows.push([]);

    rows.push(["PRODUCTS"]);
    rows.push(["Name", "Category", "SKU", "Selling price", "Cost price", "Quantity left", "Low stock threshold", "Low stock?"]);
    products.forEach(p => rows.push([
      p.name, p.category, p.sku, p.selling_price, p.cost_price, p.quantity, p.low_stock_threshold,
      p.quantity <= p.low_stock_threshold ? "Yes" : "No",
    ]));
    rows.push([]);

    rows.push(["SALES"]);
    rows.push(["Date", "Time", "Product", "Quantity", "Unit price", "Total", "Estimated profit/loss"]);
    sales.forEach(s => {
      const d = dbDate(s.sold_at);
      rows.push([d.toLocaleDateString(), d.toLocaleTimeString(), s.product_name, s.quantity, s.unit_price, s.total_amount, s.estimated_profit]);
    });

    const csv = rows.map(row => row.map(csvEscape).join(",")).join("\n");
    const blob = new Blob([csv], { type: "text/csv" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${shopName.replace(/[^a-z0-9]+/gi, "-")}-report-${now.toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  } catch (err) {
    toast(err.message || "Could not build the report");
  }
}

// ---------------- BULK IMPORT ----------------

async function parseFileToRows(file) {
  await loadLib(file.name.toLowerCase().endsWith(".csv") ? "papa" : "xlsx");
  return new Promise((resolve, reject) => {
    const name = file.name.toLowerCase();
    if (name.endsWith(".csv")) {
      Papa.parse(file, {
        header: true, skipEmptyLines: true,
        complete: (result) => resolve(result.data),
        error: reject,
      });
    } else {
      const reader = new FileReader();
      reader.onload = (e) => {
        try {
          const workbook = XLSX.read(e.target.result, { type: "array" });
          const firstSheet = workbook.Sheets[workbook.SheetNames[0]];
          resolve(XLSX.utils.sheet_to_json(firstSheet, { defval: "" }));
        } catch (err) {
          reject(err);
        }
      };
      reader.onerror = reject;
      reader.readAsArrayBuffer(file);
    }
  });
}

// Column names in the file can vary a bit, this maps common
// alternatives onto the fields the Worker actually expects.
const IMPORT_HEADER_ALIASES = {
  product_name: ["product_name", "product", "name"],
  sku: ["sku"],
  category: ["category"],
  description: ["description", "desc"],
  selling_price: ["selling_price", "price", "sale_price"],
  cost_price: ["cost_price", "cost"],
  quantity: ["quantity", "qty", "stock"],
  quantity_change: ["quantity_change", "quantity", "qty", "qty_added"],
  low_stock_threshold: ["low_stock_threshold", "threshold"],
  unit_price: ["unit_price", "price"],
  unit_cost: ["unit_cost", "cost"],
  sold_at: ["sold_at", "date"],
  note: ["note", "supplier"],
};

// Shows the file(s) just chosen with a way to cancel, in case the
// wrong file got selected, without having to hunt for the tiny native
// file picker's own clear control.
function showFileSelection(inputId) {
  const input = document.getElementById(inputId);
  const info = document.getElementById(`${inputId}-info`);
  if (!info) return;
  const files = Array.from(input.files || []);
  if (!files.length) { info.innerHTML = ""; return; }

  const names = files.map((f) => escapeHtml(f.name)).join(", ");
  info.innerHTML = `
    <div class="flex items-center justify-between gap-2 bg-black/5 rounded-lg px-3 py-2 mb-2 text-xs">
      <span class="truncate">${names}</span>
      <button onclick="clearFileSelection('${inputId}')" class="flex-shrink-0 w-5 h-5 rounded-full bg-black/10 hover:bg-black/20 font-bold" title="Remove selected file">✕</button>
    </div>`;
}

function clearFileSelection(inputId) {
  const input = document.getElementById(inputId);
  input.value = "";
  document.getElementById(`${inputId}-info`).innerHTML = "";
  if (inputId === "smart-import-file") {
    smartImportQueue = [];
    smartImportTotalFiles = 0;
    smartImportState = null;
    importPanel("smart-import-review", "");
  }
  if (inputId === "import-file") {
    bulkImportPending = null;
    importPanel("import-review", "");
  }
}

function mapImportRow(row, fields) {
  const lowerRow = {};
  for (const key in row) lowerRow[key.trim().toLowerCase()] = row[key];

  const mapped = {};
  for (const field of fields) {
    const aliases = IMPORT_HEADER_ALIASES[field] || [field];
    for (const alias of aliases) {
      if (lowerRow[alias] !== undefined && lowerRow[alias] !== "") {
        mapped[field] = lowerRow[alias];
        break;
      }
    }
  }
  return mapped;
}

// Imports are sent in small batches so very large files work (the server
// accepts up to 500 rows per request) and so a long import can be stopped.
const IMPORT_BATCH_SIZE = 100;
let importRunning = false;
let importCancelRequested = false;
let bulkImportPending = null; // { type, rows }

const IMPORT_TYPE_LABELS = { products: "product", sales: "sales history", stock: "stock addition" };

function importPanel(id, html) {
  const el = document.getElementById(id);
  if (el) el.innerHTML = html;
}

function importSummary(type, agg) {
  const base = type === "products"
    ? `${agg.created} added, ${agg.updated} updated, skipped ${agg.skipped}`
    : `Imported ${agg.imported}, skipped ${agg.skipped}`;
  if (agg.error) return `Import stopped: ${agg.error}. ${agg.done} of ${agg.total} rows were processed. ${base}`;
  if (agg.cancelled) return `Import cancelled. ${agg.done} of ${agg.total} rows were already processed. ${base}`;
  return base;
}

async function importRowsInChunks(type, rows, panelId) {
  importRunning = true;
  importCancelRequested = false;
  const total = rows.length;
  const agg = { created: 0, updated: 0, imported: 0, skipped: 0, errors: [], done: 0, total, cancelled: false, error: null };
  try {
    for (let i = 0; i < total; i += IMPORT_BATCH_SIZE) {
      if (importCancelRequested) { agg.cancelled = true; break; }
      importPanel(panelId, `
        <div class="bg-primary-light text-primary-dark text-sm rounded-xl p-3 mt-3">
          <p class="mb-2">Importing… ${agg.done} of ${total} rows</p>
          ${total > IMPORT_BATCH_SIZE
            ? `<button onclick="requestImportCancel()" class="w-full bg-white text-danger font-semibold py-2 rounded-lg text-sm border border-danger/20">Cancel import</button>
               <p class="text-xs mt-2 text-primary-dark/70">Rows already imported stay saved.</p>`
            : ""}
        </div>`);
      const chunk = rows.slice(i, i + IMPORT_BATCH_SIZE);
      let r;
      try {
        r = type === "products" ? await Api.importProducts(chunk)
          : type === "sales" ? await Api.importSales(chunk)
          : await Api.importStock(chunk);
      } catch (err) {
        agg.error = err.message || "Import failed";
        break;
      }
      agg.created += r.created || 0;
      agg.updated += r.updated || 0;
      agg.imported += r.imported || 0;
      agg.skipped += r.skipped || 0;
      (r.errors || []).forEach(e => { if (agg.errors.length < 50) agg.errors.push({ ...e, row: e.row + i }); });
      agg.done += chunk.length;
    }
    if (!agg.error && importCancelRequested && agg.done < total) agg.cancelled = true;
  } finally {
    importRunning = false;
    importCancelRequested = false;
  }
  return agg;
}

function requestImportCancel() {
  importCancelRequested = true;
  toast("Cancelling after the current batch…");
}

async function runBulkImport() {
  if (importRunning) return;
  const type = document.getElementById("import-type").value;
  const fileInput = document.getElementById("import-file");
  const file = fileInput.files[0];
  if (!file) { toast("Choose a file first"); return; }

  try {
    const rawRows = await parseFileToRows(file);
    if (!rawRows.length) { toast("That file has no rows"); return; }

    let rows;
    if (type === "products") {
      rows = rawRows.map(r => mapImportRow(r, ["product_name", "sku", "category", "description", "selling_price", "cost_price", "quantity", "low_stock_threshold"]))
        .map(r => ({ name: r.product_name, ...r }));
    } else if (type === "sales") {
      rows = rawRows.map(r => mapImportRow(r, ["product_name", "sku", "quantity", "unit_price", "unit_cost", "sold_at"]));
    } else {
      rows = rawRows.map(r => mapImportRow(r, ["product_name", "sku", "quantity_change", "note"]));
    }

    // Nothing is saved yet: show a confirm step with a cancel option.
    bulkImportPending = { type, rows, fileName: file.name };
    importPanel("import-review", `
      <div class="bg-primary-light text-primary-dark text-sm rounded-xl p-3 mt-3">
        <p class="mb-2">Ready to import ${rows.length} ${IMPORT_TYPE_LABELS[type]} row${rows.length === 1 ? "" : "s"} from ${escapeHtml(file.name)}. Nothing is saved until you confirm.</p>
        <div class="flex gap-2">
          <button onclick="cancelBulkImport()" class="flex-1 bg-white font-semibold py-2 rounded-lg text-sm border border-black/10">Cancel</button>
          <button onclick="confirmBulkImport()" class="flex-1 bg-primary text-white font-semibold py-2 rounded-lg text-sm">Import ${rows.length} rows</button>
        </div>
      </div>`);
  } catch (err) {
    toast(err.message || "Could not read that file");
  }
}

function cancelBulkImport() {
  bulkImportPending = null;
  importPanel("import-review", "");
  const input = document.getElementById("import-file");
  if (input) input.value = "";
  importPanel("import-file-info", "");
  toast("Import cancelled, nothing was saved");
}

async function confirmBulkImport() {
  if (!bulkImportPending || importRunning) return;
  const { type, rows } = bulkImportPending;
  const agg = await importRowsInChunks(type, rows, "import-review");
  bulkImportPending = null;
  toast(importSummary(type, agg) + (agg.errors.length ? " (see console for details)" : ""));
  if (agg.errors.length) console.warn("Import issues:", agg.errors);
  importPanel("import-review", "");
  const input = document.getElementById("import-file");
  if (input) input.value = "";
  importPanel("import-file-info", "");
  render();
}

// ---------------- SMART IMPORT (any column format) ----------------
// The AI maps unfamiliar column names onto Denquva's fields, but nothing
// gets imported until the shop owner reviews the result and fills in
// anything that's still missing, the same "propose, don't just do"
// pattern used everywhere else AI touches real data in this app.

let smartImportState = null;
// Each file can have its own column layout, so files are reviewed and
// imported one at a time, in the order chosen, rather than merging
// every file's rows into a single mapping.
let smartImportQueue = [];
let smartImportTotalFiles = 0;

async function runSmartImport() {
  const fileInput = document.getElementById("smart-import-file");
  const files = Array.from(fileInput.files || []);
  if (!files.length) { toast("Choose a file first"); return; }

  smartImportQueue = files;
  smartImportTotalFiles = files.length;
  await processNextSmartImportFile();
}

async function processNextSmartImportFile() {
  const type = document.getElementById("import-type").value;
  const file = smartImportQueue.shift();
  if (!file) return;

  try {
    const rawRows = await parseFileToRows(file);
    if (!rawRows.length) {
      toast(`${file.name} has no rows, skipping`);
      return processNextSmartImportFile();
    }

    const headers = Object.keys(rawRows[0]);
    const sampleRows = rawRows.slice(0, 3);
    const fileLabel = smartImportTotalFiles > 1
      ? `Reading ${file.name} (${smartImportTotalFiles - smartImportQueue.length} of ${smartImportTotalFiles})…`
      : "Reading your column headers…";
    toast(fileLabel);
    const { mapping, required, identifiers } = await Api.smartMapImport(type, headers, sampleRows);

    const mappedRows = rawRows.map((row) => {
      const mapped = {};
      for (const header of headers) {
        const field = mapping[header];
        if (field) mapped[field] = row[header];
      }
      return mapped;
    });

    smartImportState = { type, mappedRows, required, identifiers, fileName: file.name };
    renderSmartImportReview();
  } catch (err) {
    toast(err.message || `Could not read ${file.name}`);
    return processNextSmartImportFile();
  }
}

function rowMissingFields(row, state) {
  const missing = [];
  for (const field of state.required) {
    if (row[field] === undefined || row[field] === "" || row[field] === null) missing.push(field);
  }
  if (state.identifiers && !state.identifiers.some((f) => row[f] !== undefined && row[f] !== "" && row[f] !== null)) {
    missing.push(state.identifiers[0]);
  }
  return missing;
}

function renderSmartImportReview() {
  const container = document.getElementById("smart-import-review");
  if (!container || !smartImportState) return;
  const { mappedRows } = smartImportState;

  const neededFields = new Set();
  mappedRows.forEach((row) => rowMissingFields(row, smartImportState).forEach((f) => neededFields.add(f)));

  const fileTag = smartImportTotalFiles > 1 ? ` from ${escapeHtml(smartImportState.fileName)}` : "";

  if (neededFields.size === 0) {
    container.innerHTML = `
      <div class="bg-primary-light text-primary-dark text-sm rounded-xl p-3 mt-3">
        <p class="mb-2">Matched all ${mappedRows.length} rows${fileTag}.</p>
        <div class="flex gap-2">
          <button onclick="cancelSmartImport()" class="flex-1 bg-white font-semibold py-2 rounded-lg text-sm border border-black/10">Cancel</button>
          <button onclick="finalizeSmartImport()" class="flex-1 bg-primary text-white font-semibold py-2 rounded-lg text-sm">Import ${mappedRows.length} rows</button>
        </div>
      </div>`;
    return;
  }

  const fieldsList = Array.from(neededFields);
  container.innerHTML = `
    <div class="bg-amber-light text-amber-dark text-xs rounded-xl p-3 mt-3">
      <p class="mb-2 font-semibold">Some rows are missing: ${fieldsList.join(", ")}. Fill these in below, or set one value for every row at once.</p>
      ${fieldsList.map((f) => `
        <div class="flex items-center gap-2 mb-2">
          <span class="w-28 flex-shrink-0">${f}</span>
          <input id="smart-fillall-${f}" placeholder="Apply to all rows" class="flex-1 border border-black/10 rounded-lg px-2 py-1.5 bg-white" />
          <button onclick="applySmartFillAll('${f}')" class="bg-black/5 px-2 py-1.5 rounded-lg font-semibold">Set all</button>
        </div>
      `).join("")}
    </div>
    <div class="overflow-x-auto mt-2">
      <table class="w-full text-xs border-collapse">
        <thead><tr>
          <th class="text-left p-1 border-b border-black/10">Row</th>
          ${fieldsList.map((f) => `<th class="text-left p-1 border-b border-black/10">${f}</th>`).join("")}
        </tr></thead>
        <tbody>
          ${mappedRows.map((row, i) => {
            const missing = rowMissingFields(row, smartImportState);
            if (missing.length === 0) return "";
            const label = row.name || row.product_name || row.sku || `Row ${i + 1}`;
            return `<tr>
              <td class="p-1 border-b border-black/5">${escapeHtml(label)}</td>
              ${fieldsList.map((f) => `<td class="p-1 border-b border-black/5">
                ${missing.includes(f) ? `<input id="smart-row-${i}-${f}" class="w-20 border border-black/10 rounded px-1 py-1" />` : `<span class="text-ink/30">—</span>`}
              </td>`).join("")}
            </tr>`;
          }).join("")}
        </tbody>
      </table>
    </div>
    <div class="flex gap-2 mt-3">
      <button onclick="cancelSmartImport()" class="flex-1 py-2.5 rounded-xl border border-black/10 font-semibold">Cancel</button>
      <button onclick="finalizeSmartImport()" class="flex-1 bg-primary text-white font-semibold py-2.5 rounded-xl">Fill in and import</button>
    </div>
  `;
}

function applySmartFillAll(field) {
  const value = document.getElementById(`smart-fillall-${field}`).value;
  if (!value) return;
  smartImportState.mappedRows.forEach((row) => { row[field] = value; });
  renderSmartImportReview();
}

function cancelSmartImport() {
  if (importRunning) { requestImportCancel(); return; }
  smartImportState = null;
  smartImportQueue = [];
  smartImportTotalFiles = 0;
  importPanel("smart-import-review", "");
  const input = document.getElementById("smart-import-file");
  if (input) input.value = "";
  importPanel("smart-import-file-info", "");
  toast("Import cancelled, nothing was saved");
}

async function finalizeSmartImport() {
  if (!smartImportState || importRunning) return;
  const { mappedRows, type } = smartImportState;

  mappedRows.forEach((row, i) => {
    rowMissingFields(row, smartImportState).forEach((f) => {
      const input = document.getElementById(`smart-row-${i}-${f}`);
      if (input && input.value) row[f] = input.value;
    });
  });

  const agg = await importRowsInChunks(type, mappedRows, "smart-import-review");
  toast(importSummary(type, agg) + (agg.errors.length ? " (see console for details)" : ""));
  if (agg.errors.length) console.warn("Smart import issues:", agg.errors);

  if (agg.cancelled || agg.error) {
    // Stop here, including any files still waiting in the queue.
    smartImportQueue = [];
    smartImportTotalFiles = 0;
  }

  if (smartImportQueue.length > 0) {
    // More files were selected, move straight on to the next one.
    importPanel("smart-import-review", "");
    return processNextSmartImportFile();
  }

  smartImportState = null;
  smartImportTotalFiles = 0;
  importPanel("smart-import-review", "");
  const input = document.getElementById("smart-import-file");
  if (input) input.value = "";
  importPanel("smart-import-file-info", "");
  render();
}

let pendingLogoDataUrl = null; // null = unchanged, "" = remove
let originalLogo = "";
const LOGO_PLACEHOLDER_SVG = `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 7h20"/><path d="M19 7V4a1 1 0 0 0-1-1H6a1 1 0 0 0-1 1v3"/><path d="M4 7v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7"/><path d="M8 14h8"/></svg>`;

function refreshLogoControls() {
  const current = pendingLogoDataUrl !== null ? pendingLogoDataUrl : originalLogo;
  const has = !!current;
  const preview = document.getElementById("logo-preview");
  if (preview) {
    preview.style.backgroundImage = has ? `url('${current}')` : "";
    preview.innerHTML = has ? "" : LOGO_PLACEHOLDER_SVG;
  }
  const label = document.getElementById("logo-label");
  if (label) label.firstChild.textContent = has ? "Change logo" : "Add logo";
  const remove = document.getElementById("logo-remove");
  if (remove) remove.classList.toggle("hidden", !has);
}

function removeLogo() {
  pendingLogoDataUrl = "";
  refreshLogoControls();
}

async function onLogoSelected(event) {
  const file = event.target.files[0];
  if (!file) return;
  try {
    pendingLogoDataUrl = await compressImageToDataUrl(file, 200, 200);
    refreshLogoControls();
  } catch (err) {
    toast("Could not read that image, try a different file");
  }
}

async function saveSettings() {
  const currencyCode = document.getElementById("set-currency").value;
  const data = {
    business_name: document.getElementById("set-name").value.trim() || "My Shop",
    business_description: document.getElementById("set-desc").value.trim(),
    currency_code: currencyCode,
    currency_symbol: CURRENCIES[currencyCode]?.symbol || "₦",
    default_low_stock_threshold: parseInt(document.getElementById("set-threshold").value) || 5,
  };
  if (pendingLogoDataUrl !== null) data.logo_url = pendingLogoDataUrl;
  try {
    const updated = await Api.updateSettings(data);
    shopSettings = USE_SAMPLE_DATA ? sampleSettings : updated;
    if (currentShop && String(activeShopId) === String(currentShop.id)) {
      currentShop.shop_name = data.business_name;
    }
    pendingLogoDataUrl = null;
    toast("Settings saved");
    render();
  } catch (err) {
    toast(err.message);
  }
}

// ---------------- INIT ----------------

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("service-worker.js").catch(() => {});
  });
}

window.addEventListener("offline", () => document.getElementById("offline-pill").classList.remove("hidden"));
window.addEventListener("online", () => {
  document.getElementById("offline-pill").classList.add("hidden");
  // Refresh any screen that is only showing saved data.
  if (lastPaintedView === null && authToken) render();
});
if (!navigator.onLine) document.getElementById("offline-pill").classList.remove("hidden");

render();
warmLibsWhenIdle();
