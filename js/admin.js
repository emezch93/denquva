const API = "https://denquva-api.emezch93.workers.dev";
const el = (tag, text = "", cls = "") => Object.assign(document.createElement(tag), { textContent: text, className: cls });
const $ = (id) => document.getElementById(id);
let data = { me: 0, shops: [] };

const state = (s) => s.subscription_status === "active" ? "active"
  : s.subscription_status === "trial" && Date.parse(s.trial_ends_at) > Date.now() ? "trial" : "expired";

async function call(path, body) {
  const res = await fetch(API + path, {
    method: body ? "POST" : "GET",
    headers: { Authorization: `Bearer ${localStorage.getItem("denquva_token")}`, "Content-Type": "application/json" },
    body: body && JSON.stringify(body),
  });
  const out = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(res.status === 401 ? "Log in to Denquva first, then reopen this page." : res.status === 404 ? "This page is for the platform owner only." : out.error || "Something went wrong. Try again.");
  return out;
}

function draw() {
  const count = (k) => data.shops.filter((s) => state(s) === k).length;
  $("stats").replaceChildren(...[["Accounts", data.shops.length], ["Active", count("active")], ["Paying", data.shops.filter((s) => s.paying && state(s) === "active").length], ["On trial", count("trial")], ["Ended", count("expired")]].map(([label, n]) => {
    const card = el("div", "", "card");
    card.append(el("b", n), el("small", label));
    return card;
  }));
  const q = $("q").value.toLowerCase(), f = $("f").value;
  $("list").replaceChildren(...data.shops.filter((s) => (!f || state(s) === f) && `${s.shop_name} ${s.email}`.toLowerCase().includes(q)).map((s) => {
    const card = el("div", "", "card");
    const k = state(s);
    const until = k === "trial" ? ` until ${new Date(s.trial_ends_at).toLocaleDateString()}` : "";
    card.append(el("b", s.shop_name), el("div", s.email), el("small", `${{ active: s.paying ? "Paying" : "Free access", trial: "Trial", expired: "Ended" }[k]}${until}. Branches: ${s.branches}. Last seen: ${s.last_active_at ? s.last_active_at.slice(0, 10) : "never"}`));
    if (s.id !== data.me && !(s.paying && k === "active")) {
      const row = el("div");
      [["free", "Give free access", k !== "active"], ["trial", "Add 7 days", k !== "active"], ["end", "End access", k !== "expired"]].forEach(([action, label, ok]) => {
        if (!ok) return;
        const b = el("button", label, action === "end" ? "end" : "");
        b.onclick = async () => {
          // second tap confirms
          if (b.textContent === label) { b.textContent = `Confirm: ${label}`; setTimeout(() => (b.textContent = label), 4000); return; }
          b.disabled = true;
          try { await call(`/api/platform/shops/${s.id}`, { action }); await load(); }
          catch (e) { $("msg").textContent = e.message; b.disabled = false; }
        };
        row.append(b);
      });
      card.append(row);
    }
    return card;
  }));
}

async function load() {
  try { data = await call("/api/platform/shops"); $("msg").textContent = ""; draw(); }
  catch (e) { $("msg").textContent = e.message; }
}
$("q").oninput = $("f").onchange = draw;
load();
