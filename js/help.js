/* Denquva Help: manual, search, getting started, demos and guided tours.
   Self contained. Makes no API calls and never changes shop data. */
(() => {
  // [title, category, pages, ownerOnly, steps split by |]
  const A = [
    ["Create an account and log in", "Start", "", 0, "Tap Create account and fill in shop name, email, password and a security question.|Pass the human check, accept the Terms and Privacy Policy, then create the account.|Forgot your password? Tap the link on the log in page and answer your security question, or use a recovery code."],
    ["Read your Dashboard", "Start", "dashboard", 0, "See total products, units in stock, today's sales and today's revenue.|Low Stock lists what to buy.|Recent Sales shows your latest sales. Tap View all for the rest."],
    ["Put Denquva on your home screen", "Start", "settings", 0, "Open Denquva in your phone browser.|Open the browser menu and choose Add to Home screen or Install app."],
    ["Add a product", "Products", "products", 1, "Tap Products, then + Add.|Enter name, selling price, cost price, quantity and low stock alert. SKU is the barcode.|Tap Save."],
    ["Add new stock", "Products", "products", 1, "When goods arrive, tap ADD STOCK on the product.|Type the quantity, plus cost per unit and supplier if you like.|Tap Add Stock."],
    ["Correct a wrong quantity", "Products", "products", 1, "Tap Adjust under the product and type what is really on the shelf.|To count many items at once, tap Stocktake."],
    ["Remove a product", "Products", "products", 1, "Tap Delete under the product and confirm.|A product with sales is archived, its history is kept and you can restore it."],
    ["Sell with Multi Sale", "Selling", "dashboard products hardware-pos", 0, "Tap + New Sale or Multi Sale.|Add items by tapping, searching or scanning. Set quantities with the plus and minus buttons.|Tap Charge and choose Cash, Card POS, Transfer, Mixed or Credit.|Print the receipt, share it on WhatsApp or tap Done."],
    ["Card, transfer and mixed payments", "Selling", "hardware-pos sales", 0, "Card and transfer sales wait for payment.|A connected terminal or bank alert confirms them. Otherwise check that the money arrived, then tap Payment received.|Mixed splits one total across cash, POS and transfer."],
    ["Use a barcode scanner", "Selling", "hardware-pos products", 0, "Save the packet barcode as the product SKU.|Scan with a USB or Bluetooth scanner, or the phone camera.|Products without a barcode can get printed labels from Barcode labels."],
    ["Selling without internet", "Selling", "hardware-pos dashboard", 0, "Sales made without network are kept on this phone.|They are sent when you are back online. Do not clear browser data before then."],
    ["Reverse a wrong sale", "Selling", "sales", 0, "Open Sales, tap the sale, then Reverse this sale. You can also use the link on the receipt or the Undo bar.|Keep Put the items back in stock ticked unless the item never left your stock.|Choose a reason and confirm. Staff may need the owner PIN.|Denquva does not send money back. Refund the customer yourself."],
    ["Check sales and profit", "Money", "sales", 0, "Choose Today, This week, This month or All.|Reversed lists undone sales. End of day helps you close the day.|Owners also see profit and Expenses. Expenses come off profit to give net profit."],
    ["Record a credit sale", "Money", "credit", 0, "Tap Credit Sales, then + New Credit Sale.|Enter the customer, add items and any discount, then Record Sale.|Stock drops now. Money counts as revenue only when paid."],
    ["Mark credit as paid", "Money", "credit", 0, "Tick each paid sale in Credit Sales.|Tap Mark as Paid.|To follow up, open a sale and tap Remind on WhatsApp."],
    ["Track money you owe", "Money", "debts", 1, "Tap Debts, then + Add Debt.|Open a debt to record part or full payment.|Debts do not change sales, stock or profit."],
    ["Manage deliveries", "Delivery", "delivery", 0, "Share your customer order link from Deliveries.|Review each request and accept or reject it. Accepting reserves stock.|Choose your own driver or a courier.|A successful delivery records the sale. A cancelled or failed one releases the stock."],
    ["Ask the AI Assistant", "AI", "ai", 1, "Type or speak a question, such as what sold best this week.|Attach a receipt or invoice for it to read.|The AI only reads your data. Check important numbers on Sales and never type passwords."],
    ["Shops, currency and business details", "Settings", "settings", 1, "Settings lets you add, switch or duplicate shops.|Change logo, business name, currency and default low stock alert, then Save Settings."],
    ["Staff and owner PIN", "Settings", "settings", 1, "Add staff in Settings under Staff and approvals and tick the shops they can work in.|Set an owner PIN to approve reversals, stock changes and manual payments.|Staff tap Staff login and enter your email, their name and PIN."],
    ["Import, reports and backup", "Settings", "settings", 1, "Bulk import takes CSV or Excel. Smart import matches different column names and lets you review first.|Download report (CSV) each month.|Full backup keeps a copy of your data. Activity log shows who did what."],
    ["Subscription", "Settings", "settings", 1, "New accounts get 7 free days.|After that, billing is every quarter through Paystack.|Manage or cancel it on the subscription screen."],
    ["Something looks wrong", "Fixes", "", 0, "Cannot sell? The stock may be zero.|Old screen or missing button? Refresh twice.|Still stuck? Use Support at the bottom of the app."],
  ];
  // Demo step: [screen lines, button]
  const D = {
    "Make a sale": [["Rice 1kg · ₦1,700 · 30 left|Cart is empty", "+ Add Rice"], ["Cart: 1 × Rice 1kg|Total ₦1,700", "Charge ₦1,700"], ["How does the customer pay?", "Cash"], ["✓ Sale recorded|Rice 1kg now 29 left"]],
    "Receive stock": [["Bread · 3 left · LOW", "ADD STOCK"], ["Quantity to add: 20|Cost per unit: ₦1,000", "Add Stock"], ["✓ Bread now 23 left|Low stock warning cleared"]],
    "Collect credit": [["Mama Ade · Pending|₦8,200 owed", "Tick the sale"], ["1 selected", "Mark as Paid"], ["✓ Paid|₦8,200 now counts in revenue"]],
    "Reverse a sale": [["Sale: 6 × Bottled water|₦1,200", "Reverse this sale"], ["✓ Put the items back in stock|Why? Sold the wrong item", "Reverse sale"], ["✓ Sale removed from revenue|6 bottles are back in stock"]],
  };
  // Tour step: [page, element, title, text, ownerOnly]
  const nav = (v) => `#bottom-nav [onclick="setView('${v}')"], #sidebar-nav [onclick="setView('${v}')"]`;
  const T = {
    "Tour of the app": ["dashboard", "products", "hardware-pos", "sales", "delivery", "credit", "debts", "ai", "settings"].map((v) => {
      const a = A.find((x) => x[2].split(" ").includes(v));
      return [v, nav(v), a[0], a[4].split("|")[0], v === "debts" || v === "ai"];
    }),
    "Your first sale": [["dashboard", '#app [onclick="openMultiSaleModal()"]', "Start here", "Tap + New Sale when a customer is ready. Add items, tap Charge, then pick how they pay."], ["sales", nav("sales"), "Find it again", "Every completed sale is listed here. Tap one to see details or reverse it."]],
    "Stock your shelves": [["products", '#app [onclick="openProductForm()"]', "Add a product", "Start with your ten best sellers.", 1], ["products", '#app [onclick="xOpenStocktake()"]', "Count the shelf", "Stocktake corrects quantities after counting."], ["products", '#app [onclick="posOpenLabels()"]', "Barcode labels", "Print labels for goods without a barcode."]],
  };
  const START = [["Add your business details", "settings", 1], ["Add 10 best selling products", "products", 1], ["Make a real sale", "dashboard", 0], ["Add credit customers", "credit", 0], ["Record what you owe", "debts", 1], ["Ask the AI one question", "ai", 1]];

  const $ = (h) => { const t = document.createElement("template"); t.innerHTML = h.trim(); return t.content.firstChild; };
  const loggedIn = () => !!authToken && !document.body.classList.contains("auth-screen") && document.getElementById("bottom-nav").childElementCount > 0 && !document.getElementById("bottom-nav").classList.contains("!hidden");
  const staff = () => !!authToken && isStaff();
  const allowed = (ownerOnly) => !(ownerOnly && staff());
  const store = { get: (k) => { try { return localStorage.getItem(k); } catch { return null; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch {} } };
  const key = () => `denquva_help_start_${(typeof activeShopId !== "undefined" && activeShopId) || "x"}`;
  let root, body, opener;

  const article = ([title, , , , steps], open) => `<details ${open ? "open" : ""}><summary>${title}</summary><ol>${steps.split("|").map((s) => `<li>${s}</li>`).join("")}</ol></details>`;

  function manual(q = "") {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    const hits = A.filter((a) => allowed(a[3]) && words.every((w) => `${a[0]} ${a[1]} ${a[4]}`.toLowerCase().includes(w)));
    let cat = "";
    return hits.map((a) => (a[1] !== cat ? `<h3>${(cat = a[1])}</h3>` : "") + article(a, words.length && hits.length < 3)).join("") || "<p>No guide matches. Try a shorter word such as stock, credit or PIN.</p>";
  }

  const tabs = {
    page() {
      const view = loggedIn() ? currentView : "";
      const hits = A.filter((a) => allowed(a[3]) && (view ? a[2].split(" ").includes(view) : a[1] === "Start"));
      body.innerHTML = `<h3>Help for this page</h3>${hits.map((a, i) => article(a, !i)).join("")}<button class="hp-btn" data-go="manual">Search all guides</button>`;
    },
    manual() {
      body.innerHTML = `<input type="search" placeholder="Search guides" aria-label="Search guides"><div>${manual()}</div>`;
      const input = body.firstChild;
      input.oninput = () => { input.nextSibling.innerHTML = manual(input.value); };
    },
    start() {
      let done = [];
      try { done = JSON.parse(store.get(key())) || []; } catch {}
      body.innerHTML = "<h3>Getting started</h3><p></p>" + START.map(([label, view, o], i) => allowed(o) ? `<div class="hp-card hp-check"><input type="checkbox" id="hp-c${i}" data-i="${i}" ${done.includes(i) ? "checked" : ""}><label for="hp-c${i}" style="flex:1">${label}</label>${loggedIn() ? `<button class="hp-chip" data-view="${view}">Open</button>` : ""}</div>` : "").join("");
      const count = () => { const boxes = [...body.querySelectorAll("[data-i]")]; body.querySelector("p").textContent = `${boxes.filter((b) => b.checked).length} of ${boxes.length} done`; };
      body.onchange = (e) => {
        if (!e.target.dataset.i) return;
        store.set(key(), JSON.stringify([...body.querySelectorAll("[data-i]:checked")].map((b) => +b.dataset.i)));
        count();
      };
      count();
    },
    demos() {
      body.innerHTML = (loggedIn() ? "<h3>Guided walkthroughs</h3>" + Object.keys(T).filter((n) => T[n].some((s) => allowed(s[4]))).map((n) => `<button class="hp-btn" data-tour="${n}">${n}</button>`).join("") : "<p>Log in to take a guided walkthrough.</p>") +
        "<h3>Practice demos</h3><p>Sample data only. Your shop is not touched.</p>" + Object.keys(D).map((n) => `<button class="hp-chip" style="margin:.5rem .4rem 0 0" data-demo="${n}">${n}</button>`).join("");
    },
  };

  function demo(name, i) {
    const [lines, button] = D[name][i];
    body.innerHTML = `<h3>${name}</h3><p>Step ${i + 1} of ${D[name].length}. Sample data.</p><div class="hp-card" role="status">${lines.split("|").map((l) => `<p>${l}</p>`).join("")}${button ? `<button class="hp-btn" data-demo="${name}" data-step="${i + 1}">${button}</button>` : ""}</div>${button ? "" : `<button class="hp-btn" data-demo="${name}">Practise again</button>`}<button class="hp-chip" data-go="demos">All demos</button>`;
    body.querySelector("button").focus();
  }

  function show(tab) {
    body.onchange = null;
    root.querySelectorAll("[role=tab]").forEach((b) => b.setAttribute("aria-selected", b.dataset.go === tab));
    tabs[tab]();
    body.scrollTop = 0;
  }

  function close() {
    root?.remove();
    root = null;
    opener?.focus();
  }

  function open() {
    close();
    opener = document.activeElement;
    store.set("denquva_help_seen", "1");
    document.querySelectorAll(".hp-new").forEach((b) => b.classList.remove("hp-new"));
    root = $(`<div id="hp"><div class="hp-panel" role="dialog" aria-modal="true" aria-label="Denquva help"><div class="hp-top"><b>Help</b><button data-close>Close</button></div><div class="hp-tabs" role="tablist">${[["page", "This page"], ["manual", "User manual"], ["start", "Get started"], ["demos", "Demos and tours"]].map(([id, l]) => `<button role="tab" data-go="${id}">${l}</button>`).join("")}</div><div class="hp-body"></div></div></div>`);
    body = root.querySelector(".hp-body");
    root.onclick = (e) => {
      if (e.target === root) return close();
      const b = e.target.closest("button");
      if (!b) return;
      const d = b.dataset;
      if ("close" in d) close();
      else if (d.go) show(d.go);
      else if (d.view) { close(); setView(d.view); }
      else if (d.demo) demo(d.demo, +d.step || 0);
      else if (d.tour) { close(); tour(T[d.tour].filter((s) => allowed(s[4]))); }
    };
    document.body.append(root);
    show("page");
    root.querySelector("[data-close]").focus();
  }

  let tourEl, steps, at, seq = 0;
  const visible = (sel) => [...document.querySelectorAll(sel)].find((el) => el.getClientRects().length);

  function endTour() { seq++; tourEl?.remove(); tourEl = null; }

  function tour(list) {
    endTour();
    steps = list;
    tourEl = $('<div id="hp-tour"><div class="hp-spot"></div><div class="hp-tip" role="dialog" aria-live="polite"></div></div>');
    document.body.append(tourEl);
    step(0);
  }

  async function step(i) {
    at = i;
    const mine = ++seq;
    const [view, sel, title, text] = steps[i];
    const [spot, tip] = tourEl.children;
    if (currentView !== view) setView(view);
    let el;
    for (let n = 0; n < 25 && !(el = visible(sel)); n++) await new Promise((r) => setTimeout(r, 120));
    if (mine !== seq) return;
    el?.scrollIntoView({ block: "center" });
    tip.innerHTML = `<small>${i + 1} of ${steps.length}</small><h3 class="font-display font-extrabold">${title}</h3><p class="text-sm">${text}</p><div class="hp-row"><button class="hp-chip" data-t="end">End tour</button>${i ? '<button class="hp-chip" data-t="back">Back</button>' : ""}<button class="hp-btn" data-t="next">${i + 1 < steps.length ? "Next" : "Finish"}</button></div>`;
    place(el);
    tip.querySelector('[data-t="next"]').focus();
    tourEl.onclick = (e) => {
      const t = e.target.closest("[data-t]")?.dataset.t;
      if (!t) return;
      if (t === "back") step(at - 1);
      else if (t === "next" && at + 1 < steps.length) step(at + 1);
      else endTour();
    };
  }

  function place(el) {
    if (!tourEl) return;
    const [spot, tip] = tourEl.children;
    const r = el?.getBoundingClientRect();
    Object.assign(spot.style, r ? { left: `${r.left - 5}px`, top: `${r.top - 5}px`, width: `${r.width + 10}px`, height: `${r.height + 10}px` } : { left: "50%", top: "50%", width: "0px", height: "0px" });
    const low = r && r.top > innerHeight / 2;
    Object.assign(tip.style, { top: low ? "5rem" : "auto", bottom: low ? "auto" : "5rem" });
  }

  addEventListener("resize", () => tourEl && place(visible(steps[at][1])));
  addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    if (tourEl) endTour(); else if (root) close();
  });

  const button = (cls) => {
    const b = $(`<button type="button" class="${cls}" aria-haspopup="dialog">Help</button>`);
    if (!store.get("denquva_help_seen")) b.classList.add("hp-new");
    b.onclick = open;
    return b;
  };
  document.querySelector("#mobile-header > span:last-child").prepend(button("hp-head"));
  const side = button("nav-item");
  side.style.marginTop = ".5rem";
  document.getElementById("sidebar-nav").after(side);
  document.body.append(button("hp-fab"));
})();
