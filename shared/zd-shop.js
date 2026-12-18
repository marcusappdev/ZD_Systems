/* =====================================================================
   SHOP - a basic point of sale for the ZD Systems shop
   Screens (#/shop/...):
     Till        scan or search items, the customer, payment, receipt
     Items       the item list with stock on hand (Admin edits)
     Stock       receive deliveries, stock take, recent movements (Admin)
     Sales       receipts by date: reprint, refund (Admin)
     Reports     takings, sales by item, stock on hand, low stock,
                 controlled items register
     Quotes & invoices  quotations and (proforma) invoices in ZD's own
                 layout, with packages (one price, several items); an invoice
                 is paid at the till, which takes the items out of stock
     Xero export the invoices and each day's till takings as a CSV that Xero
                 imports as draft invoices (same columns as PSP HUB) (Admin)
     Goods received  book in a delivery from a supplier: a numbered goods received
                 note (GRN) with the supplier's invoice no, the location it came
                 into and firearms' serial numbers; saving it puts the stock on
     Labels      product barcode labels on plain A4 (2 or 3 across), from
                 picked items or a goods received note
     Import      load the item list exported from MYOB RetailManager (Admin)

   Lists (created by setup/Setup-ZD-Licensing.ps1):
     ZD_Items       one row per item; OpeningQty = stock when it was loaded
     ZD_Sales       one row per sale or refund; its lines and payments are
                    kept as JSON on the row, so a sale is saved in one go
     ZD_StockMoves  deliveries, adjustments and stock-take corrections
     ZD_Quotes      quotations, invoices, stock transfers and goods received notes (Kind), lines as
                    JSON; also a "TillDay" row for each day's takings sent to Xero
     ZD_Locations   the shops and warehouses. Every sale, stock movement and
                    document carries its location (LocRef); stock is worked out
                    per location. A till belongs to a shop; warehouses only hold
                    stock (receive, transfer, count). Rows from before locations
                    existed count at the first shop in the list.
   Stock on hand = OpeningQty + stock moves - quantities sold (+ refunds
   put back on the shelf). Nothing is ever overwritten, so two tills, or a
   till working offline, can't lose each other's sales.

   Licence checks: firearms, ammunition and magazines (by department, see
   ZD_SHOP in zd-config.js) can only be sold to a holder from the licence
   register. Ammunition and magazines need a current licence; a firearm
   needs its serial number and the Permit to Buy number, and the sale can
   open a new licence with the firearm filled in.

   Prices are GST-inclusive (as in MYOB); money is handled in toea
   (whole numbers) so totals never drift.
   Uses index.html's globals (D, S, LISTS, enqueue, holder, statusOf ...).
   ===================================================================== */

const SHOP_CFG = Object.assign({
  NAME: "ZD Systems", LEGAL: "", ADDRESS: "", PHONE: "", EMAIL: "", TIN: "", GST_NO: "", FOOTER: "Thank you for your business",
  GST_RATE: 0.10,
  PAY_METHODS: ["Cash", "EFTPOS", "Bank transfer", "Cheque"],
  PAY_BANKS: { EFTPOS: ["BSP", "Kina Bank"] },
  S65A_NOTE: "GST withheld by the buyer under GST Act s65A and paid by them directly to IRC",
  CONTROL_BY_DEPT: { Firearms: "Firearm", Ammo: "Licence", Magazine: "Licence" },
  SERVICE_DEPTS: ["Service 01", "ID"],
  LICENCE_RULE: "block",
  FIREARM_NEEDS_PTB: true,
  DISCOUNT_ROLES: ["Admin"],
  QUOTE_VALID_DAYS: 30, INVOICE_DUE_DAYS: 7,
  XERO: {}
}, typeof ZD_SHOP === "object" ? ZD_SHOP : {});
SHOP_CFG.XERO = Object.assign({ ACCOUNT_CODE: "200", TAX_GST: "GST SALES (10%)", TAX_NONE: "Tax Exempt", AMOUNTS: "Inclusive", CURRENCY: "PGK",
  CASH_CONTACT: "Cash Sales", TRACKING_NAME: "", TRACKING_OPTION: "" }, SHOP_CFG.XERO || {});
if (typeof LISTS === "object") Object.assign(LISTS, { items: L("Items"), sales: L("Sales"), moves: L("StockMoves"), quotes: L("Quotes"), locations: L("Locations") });

/* ---------------- money, barcodes, totals (no screen code - tested in tests/zd-shop.test.js) ---------------- */
const shNum = v => { const n = Number(v); return v === "" || v == null || !isFinite(n) ? 0 : n; };
/* kina (number or "1,234.50") -> toea */
const toT = v => { if (typeof v === "number") return isFinite(v) ? Math.round(v * 100) : 0; const n = Number(String(v ?? "").replace(/[^0-9.\-]/g, "")); return isFinite(n) ? Math.round(n * 100) : 0; };
/* toea -> "1,234.50" */
const kina = t => { t = Math.round(t || 0); const a = Math.abs(t); return (t < 0 ? "-" : "") + String(Math.floor(a / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, ",") + "." + String(a % 100).padStart(2, "0"); };
const K = t => (t < 0 ? "-K" : "K") + kina(Math.abs(t || 0));
/* Barcodes are compared without spaces, case or leading zeros ("020892200180" = "20892200180") */
const bcKey = b => { const s = String(b ?? "").trim().toUpperCase().replace(/\s+/g, ""); return /^\d+$/.test(s) ? (s.replace(/^0+/, "") || "0") : s; };
/* GST inside a GST-inclusive amount */
const gstT = (amountT, taxed, rate = 0.1) => taxed ? Math.round(amountT * rate / (1 + rate)) : 0;
const lineT = l => l.priceT * l.qty - (l.discT || 0);
/* GST Act s65A: the buyer (e.g. a government department) is still invoiced the full price with GST,
   but withholds the GST and pays it directly to IRC - so ZD receives the total less the GST.
   withheldT = the GST withheld, dueT = what ZD is paid. (Kept in the GstFree column: "Yes" = s65A.) */
function cartTotals(lines, rate = 0.1, s65a = false) {
  let count = 0, grossT = 0, discT = 0, totalT = 0, gst = 0;
  for (const l of lines) {
    const a = lineT(l);
    count += l.qty; grossT += l.priceT * l.qty; discT += l.discT || 0; totalT += a; gst += gstT(a, l.taxed, rate);
  }
  const withheldT = s65a ? gst : 0;
  return { count, grossT, discT, totalT, gstT: gst, withheldT, dueT: totalT - withheldT };
}
const isS65 = x => x?.GstFree === "Yes";
const withheldOf = s => isS65(s) ? toT(s.GST) : 0;
/* how a payment reads on receipts and reports: "EFTPOS · BSP" */
const payName = p => `${p.method}${p.bank ? " · " + p.bank : ""}`;
const splitPayName = n => { const [method, bank] = String(n).split(" · "); return bank ? { method, bank } : { method }; };
/* every way of paying, with each EFTPOS bank as its own choice */
const payChoices = (cfg = SHOP_CFG) => cfg.PAY_METHODS.flatMap(m => ((cfg.PAY_BANKS || {})[m] || []).length ? cfg.PAY_BANKS[m].map(b => `${m} · ${b}`) : [m]);
/* "Firearm" (holder + serial + PTB), "Licence" (holder with a current licence) or "None" */
const controlOf = (it, cfg = SHOP_CFG) => ["Firearm", "Licence", "None"].includes(it?.Control) ? it.Control : (cfg.CONTROL_BY_DEPT?.[it?.Department] || "None");
const isService = (it, cfg = SHOP_CFG) => it?.Service === "Yes" || (cfg.SERVICE_DEPTS || []).includes(it?.Department);
function saleLines(s) {
  if (!s) return [];
  if (s._lines && s._linesSrc === s.Lines) return s._lines;
  let a = []; try { a = JSON.parse(s.Lines || "[]"); } catch {}
  Object.defineProperty(s, "_lines", { value: a, writable: true, configurable: true, enumerable: false });
  Object.defineProperty(s, "_linesSrc", { value: s.Lines, writable: true, configurable: true, enumerable: false });
  return a;
}
const salePays = s => { try { return JSON.parse(s?.Payments || "[]"); } catch { return []; } };
/* item ClientRef -> location -> quantity on hand. A row with no location (made before locations
   were set up) counts at defLoc, the first shop. */
function stockMap(items, sales, moves, defLoc = "") {
  const m = new Map(items.map(i => [i.ClientRef, new Map()]));
  const add = (item, loc, q) => { const x = m.get(item); if (!x || !q) return; loc = loc || defLoc; x.set(loc, (x.get(loc) || 0) + q); };
  for (const i of items) add(i.ClientRef, i.OpeningLoc, shNum(i.OpeningQty));
  for (const mv of moves) add(mv.ItemRef, mv.LocRef, shNum(mv.Qty));
  for (const s of sales) {
    if (s.SaleStatus === "Voided") continue;
    for (const l of saleLines(s)) if (!l.noStock) add(l.item, s.LocRef, -shNum(l.qty));
  }
  return m;
}
/* item ClientRef -> quantity on hand everywhere */
function onHandMap(items, sales, moves) {
  const out = new Map();
  for (const [k, v] of stockMap(items, sales, moves)) out.set(k, [...v.values()].reduce((a, b) => a + b, 0));
  return out;
}
/* item ClientRef -> quantity sent on transfers not yet received */
function inTransitMap(docs) {
  const m = new Map();
  for (const d of docs) if (d.Kind === "Transfer" && d.DocStatus === "In transit") for (const l of (() => { try { return JSON.parse(d.Lines || "[]"); } catch { return []; } })()) m.set(l.item, (m.get(l.item) || 0) + shNum(l.qty));
  return m;
}
/* Payments: change can only come out of cash */
function payState(totalT, pays) {
  const paidT = pays.reduce((a, p) => a + p.amountT, 0), cashT = pays.filter(p => p.method === "Cash").reduce((a, p) => a + p.amountT, 0);
  const over = paidT - totalT;
  return { paidT, dueT: Math.max(0, totalT - paidT), changeT: over > 0 ? Math.min(over, cashT) : 0, ok: paidT >= totalT && over <= cashT };
}
/* T1-261206-003: till, date, number of the day on that till */
const receiptNo = (till, ymdStr, n) => `${till}-${ymdStr.slice(2, 4)}${ymdStr.slice(5, 7)}${ymdStr.slice(8, 10)}-${String(n).padStart(3, "0")}`;
/* What stops the sale (block) and what the cashier should know (warn).
   ctx: { hasHolder, name, current (licences active or expiring), suspended, onHand(line) -> qty|null, cfg } */
function licenceCheck(lines, ctx) {
  const cfg = ctx.cfg || SHOP_CFG, block = [], warn = [];
  const ctl = lines.filter(l => l.control === "Firearm" || l.control === "Licence");
  if (ctl.length && !ctx.hasHolder) block.push(`Choose the licence holder - ${[...new Set(ctl.map(l => l.desc))].slice(0, 2).join(", ")}${ctl.length > 2 ? " …" : ""} can only be sold to a licence holder.`);
  if (ctx.hasHolder && lines.some(l => l.control === "Licence") && !ctx.current)
    (cfg.LICENCE_RULE === "warn" ? warn : block).push(`${ctx.name} has no current licence (none active - expired, suspended or cancelled). Ammunition and magazines need one.`);
  if (ctx.hasHolder && ctl.length && ctx.suspended) warn.push(`${ctx.name} has ${ctx.suspended} suspended licence${ctx.suspended === 1 ? "" : "s"}.`);
  const seen = new Map();
  for (const l of lines.filter(l => l.control === "Firearm")) {
    const sn = String(l.serial || "").trim();
    if (!sn) block.push(`Enter the serial number of the ${l.desc}.`);
    else { const k = sn.toUpperCase().replace(/[\s\-./]+/g, ""); if (seen.has(k)) block.push(`Serial number ${sn} is entered twice.`); seen.set(k, 1); }
    if (cfg.FIREARM_NEEDS_PTB && !String(l.ptbNo || "").trim()) block.push(`Enter the Permit to Buy number for the ${l.desc}.`);
  }
  if (ctx.onHand) {
    const want = new Map();
    for (const l of lines) if (!l.service) want.set(l.item, { l, q: (want.get(l.item)?.q || 0) + l.qty });
    for (const { l, q } of want.values()) { const h = ctx.onHand(l); if (h != null && q > h) warn.push(h <= 0 ? `${l.desc}: none in stock on the records.` : `${l.desc}: only ${h} in stock on the records.`); }
  }
  return { block, warn };
}
/* MYOB RetailManager item export (tab-delimited, quoted) or a CSV -> rows keyed by the header */
function parseExport(text) {
  text = String(text || "").replace(/^﻿/, "");
  const first = text.split(/\r?\n/)[0] || "", delim = first.includes("\t") ? "\t" : ",";
  const rows = []; let row = [], cell = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) { if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += ch; continue; }
    if (ch === '"' && cell.trim() === "") { cell = ""; q = true; }
    else if (ch === delim) { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") { if (ch === "\r" && text[i + 1] === "\n") i++; row.push(cell); rows.push(row); row = []; cell = ""; }
    else cell += ch;
  }
  if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
  const head = (rows.shift() || []).map(h => h.trim());
  return rows.filter(r => r.some(c => c.trim() !== "")).map(r => Object.fromEntries(head.map((h, i) => [h, String(r[i] ?? "").trim()])));
}
function itemFromExport(r) {
  return { Barcode: String(r.Barcode || "").trim(), Title: String(r.Description || "").trim(), ExtendedDesc: r.Extended_Desc || "",
    Department: r.Department || "", Category1: r.Category_1 || "", Brand: r.Category_2 || "", TypeCode: r.Category_3 || "",
    Cost: Math.round(shNum(r.Cost) * 100) / 100, Sell: Math.round(shNum(r.Sell) * 100) / 100, TaxCode: String(r.Sales_Tax || "").toUpperCase() === "N-T" ? "N-T" : "GST",
    MinQty: shNum(r.Min_Qty), TrackSerial: String(r.Track_Serial) === "1" ? "Yes" : "", Inactive: String(r.Inactive) === "1" ? "Yes" : "", Quantity: shNum(r.Quantity) };
}
const IMPORT_DETAILS = ["Title", "ExtendedDesc", "Department", "Category1", "Brand", "TypeCode", "Cost", "Sell", "TaxCode", "MinQty", "TrackSerial", "Inactive"];
/* New items, items whose details changed, unchanged, and rows that can't be used */
function importPlan(rows, items) {
  const have = new Map(items.map(i => [bcKey(i.Barcode), i])), seen = new Set(), add = [], update = [], skip = []; let same = 0;
  for (const r of rows) {
    const f = itemFromExport(r), k = bcKey(f.Barcode);
    if (!k || !f.Title) { skip.push({ f, why: "no barcode or description" }); continue; }
    if (seen.has(k)) { skip.push({ f, why: "the barcode is in the file twice" }); continue; }
    seen.add(k);
    const cur = have.get(k);
    if (!cur) { add.push(f); continue; }
    const changes = IMPORT_DETAILS.filter(c => typeof f[c] === "number" ? shNum(cur[c]) !== f[c] : String(cur[c] ?? "") !== String(f[c] ?? ""));
    if (changes.length) update.push({ item: cur, fields: Object.fromEntries(changes.map(c => [c, f[c]])), changes }); else same++;
  }
  return { add, update, same, skip };
}

/* =====================================================================
   STATE AND DATA
   ===================================================================== */
const SHOP = { grn: null, gq: "", gfrom: "", gto: "", loaded: false, items: [], sales: [], moves: [], docs: [], locs: [], iloc: "", rloc: "", tq: "", tfilter: "transit", tr: null, edit: null, dq: "", dfilter: "open", xsel: null, xshow: false, at: "", offline: false, missing: [], err: null, cart: null,
  byBc: new Map(), byRef: new Map(), stock: new Map(), iq: "", idept: "", ifilter: "all", from: "", to: "", sq: "", rep: "takings", rdept: "", recv: null, take: null };
const shopArr = list => list === LISTS.items ? SHOP.items : list === LISTS.sales ? SHOP.sales : list === LISTS.moves ? SHOP.moves : list === LISTS.quotes ? SHOP.docs : list === LISTS.locations ? SHOP.locs : null;
const shopClean = r => Object.fromEntries(Object.entries(r).filter(([k]) => !k.startsWith("_")));
const notLocal = r => !String(r.id).startsWith("local-");
const shopSnap = () => kvSet("shopsnap", { items: SHOP.items.filter(notLocal).map(shopClean), sales: SHOP.sales.filter(notLocal).map(shopClean),
  moves: SHOP.moves.filter(notLocal).map(shopClean), docs: SHOP.docs.filter(notLocal).map(shopClean), locs: SHOP.locs.filter(notLocal).map(shopClean), at: SHOP.at }).catch(() => {});
function shopMerge(list, ref, fields) {
  const arr = shopArr(list); if (!arr) return null;
  let row = arr.find(r => r.ClientRef === ref);
  if (row) Object.assign(row, fields, { _pending: true }); else { row = { id: "local-" + ref, ...fields, ClientRef: ref, _pending: true }; arr.push(row); }
  return row;
}
async function shopLoad() {
  SHOP.missing = []; SHOP.err = null;
  const soft = (p, name) => p.catch(e => { if (!isNetErr(e) && isMissingList(e)) { SHOP.missing.push(name); return []; } throw e; });
  try {
    if (!online()) throw Object.assign(new Error("offline"), { kind: "offline" });
    if (!DEMO && !siteId) await getSite();
    const [items, sales, moves, docs, locs] = await Promise.all([soft(listItems(LISTS.items), LISTS.items), soft(listItems(LISTS.sales), LISTS.sales),
      soft(listItems(LISTS.moves), LISTS.moves), soft(listItems(LISTS.quotes), LISTS.quotes), soft(listItems(LISTS.locations), LISTS.locations)]);
    Object.assign(SHOP, { items, sales, moves, docs, locs, at: new Date().toISOString(), offline: false });
    shopSnap();
  } catch (e) {
    if (!isNetErr(e)) SHOP.err = e;
    const snap = await kvGet("shopsnap").catch(() => null);
    if (snap) Object.assign(SHOP, { items: snap.items || [], sales: snap.sales || [], moves: snap.moves || [], docs: snap.docs || [], locs: snap.locs || [], at: snap.at, offline: true });
  }
  for (const op of await qMine()) if (op.kind === "upsert" && shopArr(op.list)) shopMerge(op.list, op.ref, op.fields);
  SHOP.loaded = true; shopIndex();
}
function shopIndex() {
  SHOP.byBc = new Map(); SHOP.byRef = new Map();
  for (const it of SHOP.items) { SHOP.byRef.set(it.ClientRef, it); const k = bcKey(it.Barcode); if (k && !(SHOP.byBc.has(k) && it.Inactive === "Yes")) SHOP.byBc.set(k, it); }
  SHOP.stock = stockMap(SHOP.items, SHOP.sales, SHOP.moves, defLoc());
  SHOP.transit = inTransitMap(SHOP.docs);
}
/* stock of an item at one location, or everywhere when no location is given */
const onHand = (it, loc) => { const x = SHOP.stock.get(it?.ClientRef); if (!x) return 0; if (loc) return x.get(loc) || 0; let t = 0; for (const v of x.values()) t += v; return t; };
/* ---- locations ---- */
const locSort = (a, b) => shNum(a.SortOrder) - shNum(b.SortOrder) || String(a.Title).localeCompare(String(b.Title));
const locsActive = () => SHOP.locs.filter(l => l.Active !== "No").sort(locSort);
const shopLocs = () => locsActive().filter(l => l.LocType !== "Warehouse");
const defLoc = () => (shopLocs()[0] || locsActive()[0] || {}).ClientRef || "";
const locOf = ref => SHOP.locs.find(l => l.ClientRef === (ref || defLoc()));
const locName = ref => locOf(ref)?.Title || "";
const tillLoc = () => { const t = tillSettings(); return t.loc && SHOP.locs.some(l => l.ClientRef === t.loc && l.Active !== "No") ? t.loc : defLoc(); };
const locOptions = (cur, { all = "", shopsOnly = false } = {}) => (all ? `<option value="">${esc(all)}</option>` : "")
  + (shopsOnly ? shopLocs() : locsActive()).map(l => `<option value="${esc(l.ClientRef)}" ${l.ClientRef === cur ? "selected" : ""}>${esc(l.Title)}${l.LocType === "Warehouse" ? " (warehouse)" : ""}</option>`).join("");
const atLoc = (row, loc) => !loc || (row.LocRef || defLoc()) === loc;
const tagFor = it => { const c = controlOf(it); return c === "Firearm" ? `<span class="tag bad">Firearm</span>` : c === "Licence" ? `<span class="tag warn">Licence needed</span>` : ""; };
const stockTag = (it, loc) => { if (isService(it)) return `<span class="tag">service</span>`; const q = onHand(it, loc);
  return q <= 0 ? `<span class="tag bad">${q}</span>` : shNum(it.MinQty) > 0 && q <= shNum(it.MinQty) ? `<span class="tag warn">${q}</span>` : `<span class="tag ok">${q}</span>`; };
const staffName = email => D.staff.find(s => String(s.Email || "").toLowerCase() === String(email || "").toLowerCase())?.Title || email || "";
const canDiscount = () => (SHOP_CFG.DISCOUNT_ROLES || []).includes(S.role);
const depts = () => [...new Set(SHOP.items.map(i => i.Department).filter(Boolean))].sort((a, b) => a.localeCompare(b));

if (typeof SENT_HOOKS === "object") SENT_HOOKS.push((op, saved) => {
  const arr = shopArr(op.list); if (!arr || op.kind !== "upsert") return;
  const i = arr.findIndex(r => r.ClientRef === op.ref), row = { ...saved }; delete row._pending;
  if (i >= 0) arr[i] = row; else arr.push(row);
  shopIndex(); shopSnap();
  if (S.route !== "shop") return;
  if (shopTab() !== "" && shopTab() !== "doc" && !$("#dlg").open && !$("#ask").open && !document.activeElement?.closest?.("#main input, #main select, #main textarea")) pageShop();
});
/* index.html's quiet refresh (after a licence change is sent) must not redraw the till under the cashier */
function shopQuiet() { if (shopTab() !== "" && shopTab() !== "doc" && !$("#dlg").open) pageShop(); }

/* This computer's till: its code (part of every receipt number), the usual receipt, and whether the app opens on the till */
const TILL_KEY = () => storeKey("zd-till");
function tillSettings() { const d = { code: "", receipt: "80", openOnTill: false }; try { return Object.assign(d, JSON.parse(localStorage.getItem(TILL_KEY()) || "{}")); } catch { return d; } }
const saveTill = t => localStorage.setItem(TILL_KEY(), JSON.stringify(t));
const emptyCart = () => ({ lines: [], holderRef: "", custName: "", custPhone: "", notes: "" });
const CART_KEY = () => storeKey("zd-cart|" + me());
function cart() { if (!SHOP.cart) { try { SHOP.cart = JSON.parse(localStorage.getItem(CART_KEY()) || "null"); } catch {} SHOP.cart ||= emptyCart(); } return SHOP.cart; }
const saveCart = () => { try { localStorage.setItem(CART_KEY(), JSON.stringify(SHOP.cart)); } catch {} };
if (typeof localStorage !== "undefined" && typeof storeKey === "function") {
  try { if (JSON.parse(localStorage.getItem(storeKey("zd-till")) || "{}").openOnTill && /^#?\/?$/.test(location.hash)) history.replaceState(null, "", location.pathname + location.search + "#/shop"); } catch {}
}

/* =====================================================================
   SHOP PAGE + TABS
   ===================================================================== */
const SHOP_TABS = [["", "Till", () => canEdit()], ["docs", "Quotes & invoices", () => canEdit()], ["items", "Items", () => true], ["labels", "Labels", () => canEdit()], ["grn", "Goods received", () => canEdit()], ["stock", "Stock", () => isAdmin()],
  ["transfers", "Transfers", () => canEdit()], ["sales", "Sales", () => true], ["reports", "Reports", () => true], ["xero", "Xero export", () => isAdmin()],
  ["locations", "Locations", () => isAdmin()], ["import", "Import items", () => isAdmin()],
  ["doc", "", () => canEdit(), "hidden"], ["transfer", "", () => canEdit(), "hidden"]];
function shopTab() { const t = S.param || ""; return SHOP_TABS.some(x => x[0] === t && x[2]()) ? t : canEdit() ? "" : "items"; }
function shopBanners() {
  let h = "";
  if (SHOP.missing.length) h += `<div class="banner err">The shop isn't set up on the SharePoint site yet (<b>${SHOP.missing.map(esc).join(", ")}</b> missing). Run the set-up script (setup/Setup-ZD-Licensing.ps1) again - it adds the shop lists and keeps everything else.</div>`;
  if (!SHOP.missing.length && !SHOP.locs.some(l => l.Active !== "No" && l.LocType !== "Warehouse"))
    h += `<div class="banner err">No shop locations yet. ${isAdmin() ? `Add the shops and warehouses under <a href="#/shop/locations"><b>Locations</b></a> first (the shop that holds today's stock first - the MYOB import goes there).` : "Ask an Admin to set up the shop's locations."}</div>`;
  if (SHOP.err) h += `<div class="banner err">Couldn't load the shop from SharePoint: ${esc(SHOP.err.message)}</div>`;
  if (SHOP.offline && !D.offlineCopy) h += `<div class="banner">Shop: showing the copy saved on this device${SHOP.at ? " at " + esc(localStamp(SHOP.at)) : ""}. Sales are kept on this device and sent when the connection is back.</div>`;
  return h;
}
async function pageShop() {
  if (!SHOP.loaded) {
    $("#main").innerHTML = banners() + `<div class="card empty">Loading the shop…</div>`;
    await shopLoad();
    if (S.route !== "shop") return;
  }
  const tab = shopTab(), t = tillSettings();
  $("#main").innerHTML = banners() + shopBanners() + `<div class="bar noprint"><h2>Shop</h2>
      ${SHOP_TABS.filter(x => x[2]() && !x[3]).map(([k, n]) => `<a class="btn sm ${k === tab || (k === "docs" && tab === "doc") || (k === "transfers" && tab === "transfer") ? "primary" : ""}" href="#/shop${k ? "/" + k : ""}">${n}</a>`).join(" ")}
      <span class="grow"></span>${tab === "" ? `<span class="small muted">Till <b>${esc(t.code || "?")}</b> · ${esc(locName(tillLoc()) || "no shop")}</span><button class="btn sm" id="tillSet" type="button">Till settings</button>` : ""}
      <button class="btn sm" id="shopRefresh" type="button" title="Load the latest items and sales from SharePoint">Refresh</button></div>
    <div id="shopBody"></div>`;
  $("#shopRefresh").onclick = async () => { SHOP.loaded = false; await pageShop(); toast(SHOP.offline ? "Offline - showing the copy on this device" : "Shop refreshed"); };
  if ($("#tillSet")) $("#tillSet").onclick = () => tillSetup(false);
  SHOP.enterDoc = true;                                   // the document editor starts from the saved copy
  ({ "": pageTill, docs: pageDocs, doc: pageDoc, items: pageItems, stock: pageStock, transfers: pageTransfers, transfer: pageTransfer, sales: pageSales,
     reports: pageShopReports, xero: pageXero, locations: pageLocations, import: pageImport, grn: pageGrn, labels: pageLabels })[tab]();
}
function tillSetup(first) {
  const t = tillSettings();
  openDialog({ title: first ? "Set up this computer as a till" : "Till settings (this computer)", save: "Save",
    body: `${first ? `<p class="small">Each computer that sells needs its own till code. It goes at the start of every receipt number (T1-261206-001), so two tills never give the same number.</p>` : ""}
      <label>Till code (letters and numbers, e.g. T1)<input type="text" name="code" value="${esc(t.code || "T1")}" maxlength="6" required pattern="[A-Za-z0-9]{1,6}"></label>
      <label>Shop this till is in<select name="loc" required>${shopLocs().length ? locOptions(tillLoc(), { shopsOnly: true }) : `<option value="">(add the shops under Locations first)</option>`}</select></label>
      <label>Usual receipt<select name="receipt">${[["80", "80mm till slip"], ["A4", "A4 tax invoice"], ["none", "No receipt"]].map(([v, n]) => `<option value="${v}" ${t.receipt === v ? "selected" : ""}>${n}</option>`).join("")}</select></label>
      <label class="chk"><input type="checkbox" name="openOnTill" ${t.openOnTill ? "checked" : ""}> Open the app on the till on this computer</label>
      <p class="small muted">80mm receipts: in the print window choose the receipt printer, <b>Margins: None</b>, and turn off headers and footers. The browser remembers it.</p>`,
    onSubmit: f => { if (!f.loc) { toast("Choose the shop"); return false; }
      saveTill({ ...t, code: f.code.toUpperCase().replace(/[^A-Z0-9]/g, ""), loc: f.loc, receipt: f.receipt, openOnTill: !!f.openOnTill }); pageShop(); } });
}

/* ---------------- item search box (till, receiving) ---------------- */
function findItems(q) {
  q = String(q || "").trim().toLowerCase(); if (!q) return [];
  const words = q.split(/\s+/), k = bcKey(q);
  const hit = it => (k.length >= 2 && bcKey(it.Barcode).startsWith(k)) || words.every(w => `${it.Title} ${it.Brand} ${it.Department} ${it.ExtendedDesc}`.toLowerCase().includes(w));
  return SHOP.items.filter(it => it.Inactive !== "Yes" && hit(it))
    .sort((a, b) => (bcKey(b.Barcode) === k) - (bcKey(a.Barcode) === k) || String(a.Title).localeCompare(String(b.Title))).slice(0, 12);
}
function wireItemSearch(inp, box, onPick, loc) {
  let res = [], sel = 0;
  const draw = () => {
    box.hidden = !res.length;
    box.innerHTML = res.map((it, i) => `<div class="si ${i === sel ? "on" : ""}" data-i="${i}"><span class="grow"><b>${esc(it.Title)}</b> ${tagFor(it)}<br><span class="small muted mono">${esc(it.Barcode)}</span> <span class="small muted">${esc(it.Department || "")}</span></span>
      <span class="small">${isService(it) ? "" : loc ? `${onHand(it, loc)} here · ${onHand(it)} in all` : `${onHand(it)} in stock`}</span><b class="nowrap">${K(toT(it.Sell))}</b></div>`).join("");
    box.querySelectorAll(".si").forEach(d => d.onmousedown = e => { e.preventDefault(); pick(res[+d.dataset.i]); });
  };
  const pick = it => { if (!it) return; inp.value = ""; res = []; draw(); onPick(it); };
  inp.oninput = () => { res = findItems(inp.value); sel = 0; draw(); };
  inp.onkeydown = e => {
    if (e.key === "ArrowDown" && res.length) { e.preventDefault(); sel = (sel + 1) % res.length; draw(); }
    else if (e.key === "ArrowUp" && res.length) { e.preventDefault(); sel = (sel - 1 + res.length) % res.length; draw(); }
    else if (e.key === "Enter") {
      e.preventDefault();
      const ex = SHOP.byBc.get(bcKey(inp.value));
      if (ex) { if (ex.Inactive === "Yes") toast(`${ex.Title} is marked inactive`); return pick(ex); }
      if (res.length) return pick(res[sel]);
      if (inp.value.trim()) { toast(`No item with the barcode or name "${inp.value.trim()}"`); inp.select(); }
    } else if (e.key === "Escape") { res = []; draw(); }
  };
  inp.onblur = () => setTimeout(() => { res = []; draw(); }, 150);
}

/* =====================================================================
   TILL
   ===================================================================== */
const holderLics = h => h ? D.licences.filter(l => l.HolderRef === h.ClientRef || l.CarrierRef === h.ClientRef) : [];
function tillCheck() {
  const c = cart(), h = holder(c.holderRef), ls = holderLics(h);
  const r = licenceCheck(c.lines, { hasHolder: !!h, name: h ? fullName(h) : "", current: ls.filter(l => ["Active", "Expiring"].includes(statusOf(l))).length,
    suspended: ls.filter(l => statusOf(l) === "Suspended").length, onHand: l => l.service || !SHOP.byRef.has(l.item) ? null : onHand(SHOP.byRef.get(l.item), tillLoc()), cfg: SHOP_CFG });
  // a serial number that's already licensed to someone else
  for (const l of c.lines.filter(l => l.control === "Firearm" && l.serial)) {
    const x = typeof serialClash === "function" ? serialClash(l.serial, "").live : null;
    if (x && x.HolderRef !== c.holderRef) r.warn.push(`Serial ${l.serial} is already on ${clashText(x)}.`);
  }
  return r;
}
function addToCart(it) {
  const c = cart(), control = controlOf(it), service = isService(it);
  const same = control !== "Firearm" && c.lines.find(l => l.item === it.ClientRef && !l.discT && !l.inv && l.priceT === toT(it.Sell));
  if (same) same.qty++;
  else c.lines.push({ key: newRef().slice(0, 10), item: it.ClientRef, barcode: it.Barcode, desc: it.Title, dept: it.Department || "", priceT: toT(it.Sell), qty: 1, discT: 0,
    taxed: it.TaxCode !== "N-T", control, service, cost: shNum(it.Cost), serial: "", ptbNo: "", ptbDate: "" });
  saveCart();
  if (!service && onHand(it, tillLoc()) <= 0) toast(`${it.Title}: none in stock at ${locName(tillLoc())} on the records${onHand(it) > 0 ? ` (${onHand(it)} at other locations)` : ""}`);
  pageTill();
  if (control === "Firearm") setTimeout(() => { const ins = $$("input[data-f=serial]"); ins[ins.length - 1]?.focus(); }, 0);
}
function pageTill() {
  const t = tillSettings();
  if (!t.code || !shopLocs().some(l => l.ClientRef === t.loc)) { $("#shopBody").innerHTML = `<div class="card empty">${t.code ? "Choose which shop this till is in." : "This computer isn't set up as a till yet."} <button class="btn primary" id="tillGo" type="button">Set up the till</button></div>`; $("#tillGo").onclick = () => tillSetup(true); return; }
  if (!canEdit()) { location.hash = "#/shop/items"; return; }
  const c = cart(), dis = canDiscount();
  $("#shopBody").innerHTML = `<div class="till">
    <div>
      ${c.invRef ? `<div class="banner info">Payment for <b>invoice ${esc(c.invNo)}</b>${c.custName ? " · " + esc(c.custName) : ""}. Its lines can't be changed here; add any extra items as usual. <a href="#/shop/doc/${encodeURIComponent(c.invRef)}">Open the invoice</a></div>` : ""}
      <div class="card scancard"><div class="scanwrap"><input id="scan" class="scan" type="search" autocomplete="off" placeholder="Scan a barcode, or type to search items…"><div id="sugg" class="sugg" hidden></div></div>
        ${SHOP.items.length ? "" : `<p class="small muted" style="margin:8px 0 0">No items yet. ${isAdmin() ? `Load them from MYOB under <a href="#/shop/import">Import items</a>.` : "Ask an Admin to import the item list."}</p>`}</div>
      <div class="card rowlist">${c.lines.length ? `<table class="rows cart"><thead><tr><th>Item</th><th class="r">Qty</th><th class="r">Price</th><th class="r">Discount</th><th class="r">Amount</th><th></th></tr></thead><tbody>
        ${c.lines.map(l => `<tr data-k="${esc(l.key)}"><td><b>${esc(l.desc)}</b> ${l.control === "Firearm" ? `<span class="tag bad">Firearm</span>` : l.control === "Licence" ? `<span class="tag warn">Licence needed</span>` : ""}${l.taxed ? "" : ` <span class="tag">no GST</span>`}
            <div class="small muted">Code <span class="mono">${esc(l.barcode)}</span></div></td>
          <td class="r">${l.control === "Firearm" || l.inv ? `<span class="fixedqty" title="${l.control === "Firearm" ? "One line per firearm, for its serial number" : "From the invoice"}">${l.qty}</span>` : `<input class="qty" type="number" min="1" step="1" value="${l.qty}" data-f="qty">`}</td>
          <td class="r">${dis && !l.inv ? `<input type="text" class="money" data-f="price" value="${kina(l.priceT)}" inputmode="decimal">` : l.pkg ? `<span class="small muted">included</span>` : K(l.priceT)}</td>
          <td class="r">${dis && !l.inv ? `<input type="text" class="money" data-f="disc" value="${l.discT ? kina(l.discT) : ""}" placeholder="0.00" inputmode="decimal">` : l.discT ? K(l.discT) : "—"}</td>
          <td class="r"><b>${l.pkg ? "" : K(lineT(l))}</b></td><td>${l.inv ? "" : `<button class="btn sm danger" type="button" data-del title="Remove">✕</button>`}</td></tr>
          ${l.control === "Firearm" ? `<tr data-k="${esc(l.key)}" class="sub"><td colspan="6"><div class="gunrow">
            <label>Serial no<input type="text" data-f="serial" value="${esc(l.serial)}" autocomplete="off"></label>
            <label>Permit to Buy no${SHOP_CFG.FIREARM_NEEDS_PTB ? "" : " (optional)"}<input type="text" data-f="ptbNo" value="${esc(l.ptbNo)}" autocomplete="off"></label>
            <label>Permit to Buy date<input type="date" data-f="ptbDate" value="${esc(l.ptbDate)}"></label></div></td></tr>` : ""}`).join("")}
        </tbody></table>` : `<div class="empty">Scan an item to start a sale.</div>`}</div>
    </div>
    <div id="tillSide"></div></div>`;
  wireItemSearch($("#scan"), $("#sugg"), addToCart, tillLoc());
  const lineOf = el => c.lines.find(l => l.key === el.closest("tr").dataset.k);
  $$("table.cart [data-f]").forEach(inp => {
    const f = inp.dataset.f;
    if (["serial", "ptbNo", "ptbDate"].includes(f)) inp.oninput = () => { lineOf(inp)[f] = inp.value; saveCart(); tillSide(); };
    else inp.onchange = () => {
      const l = lineOf(inp);
      if (f === "qty") l.qty = Math.max(1, Math.round(shNum(inp.value)) || 1);
      if (f === "price") l.priceT = Math.max(0, toT(inp.value));
      if (f === "disc") l.discT = Math.min(Math.max(0, toT(inp.value)), l.priceT * l.qty);
      saveCart(); pageTill();
    };
  });
  $$("[data-del]").forEach(b => b.onclick = () => { const l = lineOf(b); c.lines = c.lines.filter(x => x !== l); saveCart(); pageTill(); });
  tillSide();
  if (!document.activeElement || document.activeElement === document.body) $("#scan").focus();
}
function tillSide() {
  const c = cart(), h = holder(c.holderRef), tot = cartTotals(c.lines, SHOP_CFG.GST_RATE, c.gstFree), chk = tillCheck(), side = $("#tillSide"); if (!side) return;
  const needs = c.lines.some(l => l.control !== "None");
  const ls = holderLics(h).sort((a, b) => (statusOf(a) !== "Active") - (statusOf(b) !== "Active"));
  side.innerHTML = `<div class="card"><div class="bar"><h3>Customer</h3><span class="grow"></span>${h ? `<button class="btn sm" type="button" id="custX">Change</button>` : ""}</div>
      ${h ? `<div class="cust"><img class="thumb" data-photo="${esc(h.ClientRef)}" alt=""><div class="grow"><b>${esc(fullName(h))}</b>${isCompany(h) ? `<div class="small muted">${esc(personName(h))}</div>` : ""}
          <div class="small">Licence no <b class="mono">${esc(h.LicenceNo || "none")}</b>${h.Phone ? " · " + esc(h.Phone) : ""}</div></div></div>
        <ul class="plain small" style="margin-top:8px">${ls.length ? ls.slice(0, 6).map(l => { const st = statusOf(l); return `<li><span class="grow"><b class="mono">${esc(l.Title)}</b> ${esc(gunText(l))}${l.Calibre ? " · " + esc(l.Calibre) : ""}</span><span class="tag ${STATUS_TAG[st] || ""}">${st}</span></li>`; }).join("")
          + (ls.length > 6 ? `<li class="muted">… and ${ls.length - 6} more</li>` : "") : `<li class="muted">No licences in the register.</li>`}</ul>`
      : `<label>Licence holder ${needs ? `<span class="tag warn">needed</span>` : `<span class="muted">(optional)</span>`}<input type="search" id="hs" placeholder="Name, licence no or phone…" autocomplete="off"></label>
        <div id="hsr" class="picklist"></div>
        ${needs ? "" : `<div class="grid2"><label>Or customer name<input type="text" id="cn" value="${esc(c.custName)}" autocomplete="off"></label><label>Phone<input type="text" id="cp" value="${esc(c.custPhone)}" autocomplete="off"></label></div>`}
        ${canEdit() ? `<p class="small muted" style="margin:0">Not in the register? <a href="#/newholder">Add the licence holder</a>, then come back - the sale is kept.</p>` : ""}`}</div>
    <div class="card totals">
      ${chk.block.length || chk.warn.length ? `<ul class="checks">${chk.block.map(m => `<li class="block">${esc(m)}</li>`).join("")}${chk.warn.map(m => `<li class="warn">${esc(m)}</li>`).join("")}</ul>` : ""}
      <div class="row"><span>Items</span><span>${tot.count}</span></div>
      ${tot.discT ? `<div class="row"><span>Discount</span><span>-${K(tot.discT)}</span></div>` : ""}
      <div class="row muted"><span>GST included</span><span>${K(tot.gstT)}</span></div>
      <div class="row grand"><span>Total</span><span>${K(tot.totalT)}</span></div>
      ${c.gstFree ? `<div class="row"><span>Less GST withheld by buyer (s65A)</span><span>-${K(tot.withheldT)}</span></div><div class="row grand"><span>To pay</span><span>${K(tot.dueT)}</span></div>` : ""}
      ${c.invRef ? `<div class="small muted">Invoice ${esc(c.invNo)}</div>` : ""}
      <button class="btn primary pay" type="button" id="payBtn" ${!c.lines.length || chk.block.length ? "disabled" : ""}>Pay <span class="small">(F9)</span></button>
      <div class="bar" style="margin:10px 0 0"><button class="btn sm" type="button" id="clearBtn" ${c.lines.length || c.holderRef ? "" : "disabled"}>Clear sale</button><span class="grow"></span>
        <a class="small" href="#/shop/sales">Today's sales</a></div></div>`;
  fillThumbs();
  if ($("#custX")) $("#custX").onclick = () => { c.holderRef = ""; saveCart(); pageTill(); };
  const hs = $("#hs");
  if (hs) hs.oninput = () => {
    const q = hs.value.trim().toLowerCase(), qn = q.replace(/\s+/g, "");
    const hits = !q ? [] : D.holders.filter(x => [fullName(x), personName(x), x.LicenceNo, x.Phone, x.CompanyRegNo].some(v => String(v || "").toLowerCase().replace(/\s+/g, "").includes(qn)) ||
      String(fullName(x)).toLowerCase().includes(q)).slice(0, 8);
    $("#hsr").innerHTML = hits.map(x => `<button type="button" class="pick" data-h="${esc(x.ClientRef)}"><b>${esc(fullName(x))}</b><span class="small muted"> · ${esc(x.LicenceNo || "no licence no")}${x.Phone ? " · " + esc(x.Phone) : ""}</span></button>`).join("")
      || (q ? `<div class="small muted">No holder matches.</div>` : "");
    $$("#hsr [data-h]").forEach(b => b.onclick = () => { c.holderRef = b.dataset.h; c.custName = ""; c.custPhone = ""; saveCart(); pageTill(); });
  };
  if ($("#cn")) $("#cn").oninput = e => { c.custName = e.target.value; saveCart(); };
  if ($("#cp")) $("#cp").oninput = e => { c.custPhone = e.target.value; saveCart(); };
  $("#payBtn").onclick = openPay;
  $("#clearBtn").onclick = async () => { if (await ask("Clear this sale? The items and customer are removed.", { title: "Clear sale", yes: "Clear", danger: true })) { SHOP.cart = emptyCart(); saveCart(); pageTill(); } };
}
if (typeof document !== "undefined") document.addEventListener("keydown", e => {
  if (e.key === "F9" && S.route === "shop" && shopTab() === "" && !$("#dlg").open && !$("#ask").open) { e.preventDefault(); const b = $("#payBtn"); if (b && !b.disabled) openPay(); }
});

/* ---------------- payment ---------------- */
const payLabel = pays => [...new Set(pays.map(payName))].join(" + ") || "No charge";
const s65Note = (tot, on) => on ? `Invoice ${K(tot.totalT)} less GST ${K(tot.withheldT)} the buyer pays to IRC` : "";
function openPay() {
  const c = cart(), pays = [], t = tillSettings();
  if (tillCheck().block.length) return;
  let tot = cartTotals(c.lines, SHOP_CFG.GST_RATE, c.gstFree), method = SHOP_CFG.PAY_METHODS[0], bank = "";
  const banksOf = m => (SHOP_CFG.PAY_BANKS || {})[m] || [];
  openDialog({ title: "Payment", save: "Complete sale",
    body: `<div class="paytot"><span id="pTotL">${c.gstFree ? "To pay" : "Total"}</span><b id="pTot">${K(tot.dueT)}</b></div>
      <div class="gstfree"><label class="chk" style="margin:0"><input type="checkbox" id="pFree" ${c.gstFree ? "checked" : ""}> Buyer withholds the GST (GST Act s65A)</label>
        <span class="small muted" id="pFreeNote">${s65Note(tot, c.gstFree)}</span></div>
      <div class="chips" id="pMeth">${SHOP_CFG.PAY_METHODS.map(m => `<button type="button" class="chip ${m === method ? "on" : ""}" data-m="${esc(m)}">${esc(m)}</button>`).join("")}</div>
      <div class="chips" id="pBank" style="margin-top:8px" hidden></div>
      <div class="grid2" style="margin-top:12px"><label>Amount (K)<input type="text" id="pAmt" class="money big" inputmode="decimal" autocomplete="off" style="max-width:none"></label>
        <label id="pRefL">Reference <span class="muted">(card slip, transfer or cheque no)</span><input type="text" id="pRef" autocomplete="off"></label></div>
      <div class="bar" style="margin:0"><button type="button" class="btn" id="pAdd">Add this payment</button><span class="small muted">For a split payment, add each part.</span></div>
      <ul class="plain" id="pList"></ul>
      <div class="paysum" id="pSum"></div>
      <div class="subhead">Receipt</div>
      <div class="chips">${[["80", "80mm till slip"], ["A4", "A4 tax invoice"], ["none", "No receipt"]].map(([v, n]) => `<label class="chk chip"><input type="radio" name="rcpt" value="${v}" ${t.receipt === v ? "checked" : ""}> ${n}</label>`).join("")}</div>
      <div id="pMsg" class="small" style="color:var(--bad);margin-top:8px"></div>`,
    onSubmit: async f => {
      if (pays.length === 0 || payState(tot.dueT, pays).dueT > 0) { if (toT($("#pAmt").value) > 0 && !addPay()) return false; }
      const st = payState(tot.dueT, pays);
      if (!st.ok) { $("#pMsg").textContent = st.dueT > 0 ? `Still to pay: ${K(st.dueT)}` : "Only cash can be more than the amount due (change is given in cash)."; return false; }
      await completeSale(pays, st, f.rcpt || "none");
    } });
  const amt = $("#pAmt"), ref = $("#pRef");
  const draw = () => {
    const st = payState(tot.dueT, pays);
    $("#pList").innerHTML = pays.map((p, i) => `<li><span class="grow"><b>${esc(payName(p))}</b>${p.ref ? ` <span class="small muted">${esc(p.ref)}</span>` : ""}</span><b>${K(p.amountT)}</b>
      <button type="button" class="btn sm danger" data-pdel="${i}">✕</button></li>`).join("");
    $$("[data-pdel]").forEach(b => b.onclick = () => { pays.splice(+b.dataset.pdel, 1); draw(); });
    $("#pSum").innerHTML = `<div class="row"><span>Paid</span><b>${K(st.paidT)}</b></div>` + (st.dueT > 0 ? `<div class="row"><span>Still to pay</span><b style="color:var(--bad)">${K(st.dueT)}</b></div>` : "")
      + (st.changeT > 0 ? `<div class="row"><span>Change</span><b style="color:var(--ok);font-size:22px">${K(st.changeT)}</b></div>` : "");
    amt.value = st.dueT > 0 ? kina(st.dueT) : ""; $("#pRefL").hidden = method === "Cash";
    $("#pMsg").textContent = "";
  };
  const addPay = () => {
    const a = toT(amt.value); if (a <= 0) return true;
    if (banksOf(method).length && !bank) { $("#pMsg").textContent = `Choose which bank's ${method} machine took the payment.`; return false; }
    pays.push({ method, bank: banksOf(method).length ? bank : "", amountT: a, ref: method === "Cash" ? "" : ref.value.trim() }); ref.value = ""; draw(); return true;
  };
  const drawBanks = () => {
    const bs = banksOf(method), box = $("#pBank"); box.hidden = !bs.length;
    box.innerHTML = bs.length ? `<span class="small muted" style="align-self:center">${esc(method)} machine:</span>` + bs.map(x => `<button type="button" class="chip ${x === bank ? "on" : ""}" data-bank="${esc(x)}">${esc(x)}</button>`).join("") : "";
    $$("#pBank [data-bank]").forEach(b => b.onclick = () => { bank = b.dataset.bank; drawBanks(); $("#pMsg").textContent = ""; amt.focus(); });
  };
  $$("#pMeth [data-m]").forEach(b => b.onclick = () => { method = b.dataset.m; bank = ""; $$("#pMeth .chip").forEach(x => x.classList.toggle("on", x === b)); $("#pRefL").hidden = method === "Cash"; drawBanks(); amt.focus(); amt.select(); });
  // s65A buyer: the amount to pay drops by the GST they withhold; payments already added stay as they are
  $("#pFree").onchange = e => {
    c.gstFree = e.target.checked; saveCart(); tot = cartTotals(c.lines, SHOP_CFG.GST_RATE, c.gstFree);
    $("#pTot").textContent = K(tot.dueT); $("#pTotL").textContent = c.gstFree ? "To pay" : "Total"; $("#pFreeNote").textContent = s65Note(tot, c.gstFree);
    draw(); tillSide();
  };
  $("#pAdd").onclick = () => { addPay(); amt.focus(); };
  draw(); setTimeout(() => { amt.focus(); amt.select(); }, 50);
}
function nextReceiptNo(till) {
  const stem = receiptNo(till, today(), 0).slice(0, -3), key = storeKey("zd-rcpt|" + stem);
  let n = +(localStorage.getItem(key) || 0);
  for (const s of SHOP.sales) if (String(s.Title || "").startsWith(stem)) n = Math.max(n, parseInt(String(s.Title).slice(stem.length), 10) || 0);
  n++; localStorage.setItem(key, String(n));
  return receiptNo(till, today(), n);
}
/* a line of the sale (always at the full GST-inclusive price - s65A changes only what is paid, not the invoice) */
const saleLine = (l, rate) => { const a = lineT(l); return { item: l.item, barcode: l.barcode, desc: l.desc, dept: l.dept, qty: l.qty,
  price: l.priceT / 100, disc: (l.discT || 0) / 100, amount: a / 100, gst: gstT(a, l.taxed, rate) / 100, taxed: !!l.taxed, cost: l.cost || 0, control: l.control || "None",
  ...(l.service ? { noStock: true } : {}), ...(l.pkg ? { pkg: true } : {}), ...(l.control === "Firearm" ? { serial: String(l.serial || "").trim(), ptbNo: String(l.ptbNo || "").trim(), ptbDate: l.ptbDate || "" } : {}) }; };
async function completeSale(pays, st, rcpt) {
  const c = cart(), rate = SHOP_CFG.GST_RATE, free = !!c.gstFree, tot = cartTotals(c.lines, rate, free), t = tillSettings(), ref = newRef(), no = nextReceiptNo(t.code), h = holder(c.holderRef);
  const lines = c.lines.map(l => saleLine(l, rate));
  const fields = { Title: no, SaleDate: today(), SaleTime: hhmm(new Date()), SoldBy: me(), Till: t.code, LocRef: tillLoc(),
    CustomerName: h ? fullName(h) : c.custName.trim(), CustomerPhone: h ? String(h.Phone || "") : c.custPhone.trim(), HolderRef: h?.ClientRef || "", LicenceNo: h?.LicenceNo ? String(h.LicenceNo) : "",
    ItemCount: tot.count, Total: tot.totalT / 100, GST: tot.gstT / 100, Discount: tot.discT / 100, Change: st.changeT / 100,
    PayMethod: payLabel(pays), Payments: JSON.stringify(pays.map(p => ({ method: p.method, ...(p.bank ? { bank: p.bank } : {}), amount: p.amountT / 100, ref: p.ref || "" }))),
    GstFree: free ? "Yes" : "",
    Lines: JSON.stringify(lines), SaleStatus: "Completed", RefundOf: "",
    Notes: [c.invRef ? `Payment of invoice ${c.invNo}` : c.notes || "", free ? `${SHOP_CFG.S65A_NOTE}: GST ${K(tot.withheldT)} withheld, ${K(tot.dueT)} paid to ZD` : ""].filter(Boolean).join(" · "), SourceRef: c.invRef || "", ClientRef: ref };
  const sale = shopMerge(LISTS.sales, ref, fields); shopIndex();
  await enqueue({ kind: "upsert", list: LISTS.sales, ref, label: `Sale ${no} · ${K(tot.totalT)}`, fields });
  const ctl = lines.filter(l => l.control !== "None");
  if (free) logActivity("Shop s65A sale", h, null, `${no}: invoice ${K(tot.totalT)}, GST ${K(tot.withheldT)} withheld by the buyer (s65A, paid to IRC), ${K(tot.dueT)} received · ${fields.CustomerName || "customer not named"}`);
  if (ctl.length) logActivity("Shop sale", h, null, `${no}: ` + ctl.map(l => `${l.qty} × ${l.desc}${l.serial ? " · SN " + l.serial : ""}${l.ptbNo ? " · PTB " + l.ptbNo : ""}`).join("; "));
  if (c.invRef) await saveDoc(c.invRef, { DocStatus: "Paid", PaidDate: today(), SaleRef: ref, SaleNo: no }, `Invoice ${c.invNo} paid`);
  if (rcpt !== t.receipt) saveTill({ ...t, receipt: rcpt });
  SHOP.cart = emptyCart(); saveCart();
  pageTill();
  if (rcpt === "80" || rcpt === "A4") printReceipt(sale, rcpt);
  const guns = lines.filter(l => l.control === "Firearm");
  setTimeout(() => openDialog({ title: `Sale ${no} complete`, save: "Next sale",
    body: `${st.changeT ? `<p class="center">Change to give</p><div class="change">${K(st.changeT)}</div>` : `<p class="center muted">No change to give.</p>`}
      ${guns.length && h && canEdit() ? `<div class="subhead">Licence for the firearm${guns.length > 1 ? "s" : ""}</div><p class="small">Opens a new licence for ${esc(fullName(h))} with the firearm, permit and this receipt filled in.</p>
        ${guns.map((g, i) => `<button type="button" class="btn" data-gun="${i}">Create licence · ${esc(g.desc)} · SN ${esc(g.serial)}</button>`).join(" ")}` : ""}`,
    extra: `<button type="button" class="btn" id="again80">Print 80mm</button> <button type="button" class="btn" id="againA4">Print A4</button>` }), 60);
  setTimeout(() => {
    if ($("#again80")) $("#again80").onclick = () => printReceipt(sale, "80");
    if ($("#againA4")) $("#againA4").onclick = () => printReceipt(sale, "A4");
    $$("[data-gun]").forEach(b => b.onclick = () => { $("#dlg").close(); licenceFromSale(sale, guns[+b.dataset.gun]); });
    $("#dlg").addEventListener("close", () => { if (S.route === "shop") $("#scan")?.focus(); }, { once: true });
  }, 120);
  toast(`Sale ${no} saved`);
}
/* A new licence for the buyer, with the firearm sold filled in (index.html's pageLicence reads S.shopGun) */
function licenceFromSale(sale, g) {
  const h = holder(sale.HolderRef); if (!h) return;
  const it = SHOP.byRef.get(g.item) || {};
  S.shopGun = { holder: h.ClientRef, SerialNo: g.serial, Make: it.Brand || "", Model: g.desc, FirearmType: it.TypeCode || "", PTBNo: g.ptbNo, PTBDate: g.ptbDate,
    DeliveredDate: sale.SaleDate, PrevOwner: String(SHOP_CFG.NAME || "").toUpperCase(), Notes: `Sold by the ${SHOP_CFG.NAME} shop, receipt ${sale.Title}` };
  location.hash = `#/newlicence/${encodeURIComponent(h.ClientRef)}/${isCompany(h) ? "Company" : "Individual"}`;
}

/* ---------------- receipts: 80mm till slip and A4 tax invoice ---------------- */
const RC80_CSS = `@page{margin:0}body{margin:0;font:12px/1.35 "Segoe UI",Arial,sans-serif;color:#000}.rc{width:72mm;padding:3mm 4mm}
  .c{text-align:center}.b{font-weight:700}.big{font-size:16px}.hr{border-top:1px dashed #000;margin:5px 0}.row{display:flex;justify-content:space-between;gap:6px}
  .sm{font-size:10.5px}.tot{font-size:15px;font-weight:700}.ln{margin-top:3px}`;
const A4_CSS = `@page{size:A4;margin:14mm}body{margin:0;font:12px/1.45 "Segoe UI",Arial,sans-serif;color:#000}table{width:100%;border-collapse:collapse}
  .hd td{vertical-align:top;padding:0}.nm{font-size:22px;font-weight:800}.ti{font-size:20px;font-weight:800;letter-spacing:1px}.r{text-align:right}
  .to{margin:18px 0;padding:10px 12px;border:1px solid #999;border-radius:6px;width:55%}
  .ln th{background:#222;color:#fff;text-align:left;padding:6px;font-size:11px}.ln th.r{text-align:right}.ln td{border-bottom:1px solid #bbb;padding:6px;vertical-align:top}
  .sum{width:45%;margin:12px 0 0 auto}.sum td{padding:4px 6px}.sum .g td{font-size:16px;font-weight:800;border-top:2px solid #000}.ft{margin-top:26px;font-size:11px;color:#333}`;
/* letterhead lines: the shop's own address and phone when its location has them */
function shopHead(locRef) {
  const C = SHOP_CFG, lo = locOf(locRef);
  const addr = lo && lo.Address ? String(lo.Address).split(/\r?\n/) : String(C.ADDRESS || "").split(" · ");
  return [C.LEGAL, ...addr, (lo?.Phone || C.PHONE) && "Phone " + (lo?.Phone || C.PHONE), C.EMAIL, [C.TIN && "TIN " + C.TIN, C.GST_NO && "GST " + C.GST_NO].filter(Boolean).join(" · ")].filter(Boolean);
}
function receiptHtml(s, kind) {
  const C = SHOP_CFG, ls = saleLines(s), pays = salePays(s), refund = s.SaleStatus === "Refund", orig = refund ? SHOP.sales.find(x => x.ClientRef === s.RefundOf) : null;
  const head = shopHead(s.LocRef);
  const title = refund ? "REFUND" : "TAX INVOICE";
  const gunLine = l => l.serial ? `Serial no ${esc(l.serial)}${l.ptbNo ? " · Permit to Buy " + esc(l.ptbNo) : ""}` : "";
  if (kind === "80") return `<div class="rc"><div class="c b big">${esc(C.NAME)}</div>${head.map(x => `<div class="c sm">${esc(x)}</div>`).join("")}
    <div class="c b" style="margin-top:6px">${title}</div><div class="hr"></div>
    <div class="row"><span>Receipt</span><b>${esc(s.Title)}</b></div>
    <div class="row"><span>Date</span><span>${esc(fmtDate(s.SaleDate))} ${esc(s.SaleTime || "")}</span></div>
    <div class="row"><span>Served by</span><span>${esc(staffName(s.SoldBy))}</span></div>
    ${orig ? `<div class="row"><span>Refund of</span><span>${esc(orig.Title)}</span></div>` : ""}
    ${s.CustomerName ? `<div class="row"><span>Customer</span><span>${esc(s.CustomerName)}</span></div>` : ""}
    ${s.LicenceNo ? `<div class="row"><span>Licence no</span><span>${esc(s.LicenceNo)}</span></div>` : ""}
    <div class="hr"></div>
    ${ls.map(l => l.pkg ? `<div class="sm">&nbsp;&nbsp;incl. ${Math.abs(l.qty)} × ${esc(l.desc)}</div>${gunLine(l) ? `<div class="sm">&nbsp;&nbsp;${gunLine(l)}</div>` : ""}` : `<div class="ln">${esc(l.desc)}</div><div class="row sm"><span>${Math.abs(l.qty)} × ${K(toT(l.price))}${l.disc ? " less " + K(toT(Math.abs(l.disc))) : ""}${l.taxed || l.gstFree ? "" : " (no GST)"}</span><b>${K(toT(l.amount))}</b></div>
      ${gunLine(l) ? `<div class="sm">${gunLine(l)}</div>` : ""}`).join("")}
    <div class="hr"></div>
    <div class="row tot"><span>${refund ? "REFUNDED" : "TOTAL"}</span><span>${K(toT(s.Total))}</span></div>
    <div class="row sm"><span>Includes GST</span><span>${K(toT(s.GST))}</span></div>
    ${isS65(s) ? `<div class="row"><span>Less GST withheld (s65A)</span><span>(${K(withheldOf(s))})</span></div><div class="row b"><span>${refund ? "Amount refunded" : "Amount received"}</span><span>${K(toT(s.Total) - withheldOf(s))}</span></div>
      <div class="sm">${esc(SHOP_CFG.S65A_NOTE)}</div>` : ""}
    ${toT(s.Discount) ? `<div class="row sm"><span>You saved</span><span>${K(toT(s.Discount))}</span></div>` : ""}
    <div class="hr"></div>
    ${pays.map(p => `<div class="row"><span>${esc(payName(p))}${p.ref ? " " + esc(p.ref) : ""}</span><span>${K(toT(p.amount))}</span></div>`).join("")}
    ${toT(s.Change) ? `<div class="row b"><span>Change</span><span>${K(toT(s.Change))}</span></div>` : ""}
    <div class="hr"></div><div class="c sm">${esc(C.FOOTER)}</div>${refund && s.Notes ? `<div class="c sm">${esc(s.Notes)}</div>` : ""}</div>`;
  return `<table class="hd"><tr><td><div class="nm">${esc(C.NAME)}</div>${head.map(x => `<div>${esc(x)}</div>`).join("")}</td>
      <td class="r"><div class="ti">${title}</div><div>No <b>${esc(s.Title)}</b></div><div>Date ${esc(fmtDate(s.SaleDate))} ${esc(s.SaleTime || "")}</div><div>Served by ${esc(staffName(s.SoldBy))}</div>
        ${orig ? `<div>Refund of ${esc(orig.Title)}</div>` : ""}</td></tr></table>
    <div class="to"><b>Customer</b><br>${esc(s.CustomerName || "Cash sale")}${s.LicenceNo ? `<br>Firearms licence no ${esc(s.LicenceNo)}` : ""}${s.CustomerPhone ? `<br>Phone ${esc(s.CustomerPhone)}` : ""}</div>
    <table class="ln"><thead><tr><th>Description</th><th>Code</th><th class="r">Qty</th><th class="r">Unit price</th><th class="r">Discount</th><th class="r">GST</th><th class="r">Amount</th></tr></thead><tbody>
      ${ls.map(l => l.pkg ? `<tr><td style="padding-left:20px"><small>incl. ${esc(l.desc)}${gunLine(l) ? " · " + gunLine(l) : ""}</small></td><td><small>${esc(l.barcode)}</small></td><td class="r"><small>${l.qty}</small></td><td colspan="4"></td></tr>` : `<tr><td>${esc(l.desc)}${gunLine(l) ? `<br><small>${gunLine(l)}</small>` : ""}</td><td>${esc(l.barcode)}</td><td class="r">${l.qty}</td><td class="r">${K(toT(l.price))}</td>
        <td class="r">${l.disc ? K(toT(l.disc)) : ""}</td><td class="r">${l.taxed ? K(toT(l.gst)) : l.gstFree ? "GST-free" : "no GST"}</td><td class="r">${K(toT(l.amount))}</td></tr>`).join("")}</tbody></table>
    <table class="sum"><tr><td>Total excluding GST</td><td class="r">${K(toT(s.Total) - toT(s.GST))}</td></tr><tr><td>GST</td><td class="r">${K(toT(s.GST))}</td></tr>
      <tr class="g"><td>${refund ? "Total refunded" : "Total"}</td><td class="r">${K(toT(s.Total))}</td></tr>
      ${isS65(s) ? `<tr><td>Less GST withheld under s65A</td><td class="r">(${K(withheldOf(s))})</td></tr><tr class="g"><td>${refund ? "Amount refunded" : "Amount received"}</td><td class="r">${K(toT(s.Total) - withheldOf(s))}</td></tr>` : ""}
      ${pays.map(p => `<tr><td>${refund ? "Refunded by" : "Paid by"} ${esc(payName(p))}${p.ref ? " (" + esc(p.ref) + ")" : ""}</td><td class="r">${K(toT(p.amount))}</td></tr>`).join("")}
      ${toT(s.Change) ? `<tr><td>Change</td><td class="r">${K(toT(s.Change))}</td></tr>` : ""}</table>
    <div class="ft">${isS65(s) ? `<b>${esc(SHOP_CFG.S65A_NOTE)}</b>. ` : ""}${`Prices include GST at ${Math.round(SHOP_CFG.GST_RATE * 100)}% unless marked "no GST".`} ${esc(C.FOOTER)}${refund && s.Notes ? "<br>" + esc(s.Notes) : ""}</div>`;
}
const receiptDoc = (s, kind) => `<!doctype html><html><head><meta charset="utf-8"><title>${esc(s.Title)}</title><style>${kind === "80" ? RC80_CSS : A4_CSS}</style></head><body>${receiptHtml(s, kind)}</body></html>`;
function printDoc(html) {
  const f = document.createElement("iframe");
  f.style.cssText = "position:fixed;right:0;bottom:0;width:0;height:0;border:0";
  document.body.appendChild(f);
  const d = f.contentWindow.document; d.open(); d.write(html); d.close();
  setTimeout(() => { f.contentWindow.focus(); f.contentWindow.print(); setTimeout(() => f.remove(), 60000); }, 250);
}
const printReceipt = (s, kind) => s && printDoc(receiptDoc(s, kind));

/* =====================================================================
   ITEMS
   ===================================================================== */
const ITEM_FILTERS = [["all", "All"], ["instock", "In stock"], ["low", "Low stock"], ["out", "None in stock"], ["controlled", "Licence / firearm"], ["inactive", "Inactive"]];
function itemPass(it, f) {
  const q = onHand(it, SHOP.iloc), svc = isService(it);
  if (f !== "inactive" && it.Inactive === "Yes") return false;
  return f === "all" ? true : f === "instock" ? !svc && q > 0 : f === "low" ? !svc && shNum(it.MinQty) > 0 && q <= shNum(it.MinQty) : f === "out" ? !svc && q <= 0
    : f === "controlled" ? controlOf(it) !== "None" : f === "inactive" ? it.Inactive === "Yes" : true;
}
function pageItems() {
  const q = SHOP.iq.trim().toLowerCase(), k = bcKey(q), admin = isAdmin();
  const base = SHOP.items.filter(it => (!SHOP.idept || it.Department === SHOP.idept) && (!q || bcKey(it.Barcode).includes(k) || `${it.Title} ${it.Brand} ${it.ExtendedDesc}`.toLowerCase().includes(q)));
  const rows = base.filter(it => itemPass(it, SHOP.ifilter)).sort((a, b) => String(a.Department).localeCompare(String(b.Department)) || String(a.Title).localeCompare(String(b.Title)));
  $("#shopBody").innerHTML = `<div class="bar"><input type="search" id="iq" placeholder="Search description, brand or barcode…" value="${esc(SHOP.iq)}" style="max-width:320px">
      <select id="idept" style="max-width:200px"><option value="">All departments</option>${depts().map(d => `<option ${d === SHOP.idept ? "selected" : ""}>${esc(d)}</option>`).join("")}</select>
      <select id="iloc" style="max-width:200px">${locOptions(SHOP.iloc, { all: "Stock at all locations" })}</select>
      <span class="grow"></span>${admin ? `<button class="btn primary" type="button" id="newItem">+ New item</button>` : ""}</div>
    <div class="chips" style="margin-bottom:12px">${ITEM_FILTERS.map(([f, t]) => `<button class="chip ${SHOP.ifilter === f ? "on" : ""}" data-if="${f}">${t} <span class="muted">${base.filter(it => itemPass(it, f)).length}</span></button>`).join("")}</div>
    <div class="card rowlist">${rows.length ? `<table class="rows"><thead><tr><th>Barcode</th><th>Description</th><th>Department</th><th>Brand</th><th class="r">Price</th>${admin ? `<th class="r">Cost (ex GST)</th>` : ""}<th class="r">${SHOP.iloc ? "On hand here" : "On hand"}</th><th></th></tr></thead><tbody>
      ${rows.slice(0, 600).map(it => `<tr class="${admin ? "go" : ""}" data-it="${esc(it.ClientRef)}"><td class="mono">${esc(it.Barcode)}</td><td><b>${esc(it.Title)}</b>${it._pending ? ` <span class="tag info">waiting to send</span>` : ""}${it.Inactive === "Yes" ? ` <span class="tag">inactive</span>` : ""}</td>
        <td>${esc(it.Department)}</td><td>${esc(it.Brand)}</td><td class="r">${K(toT(it.Sell))}${it.TaxCode === "N-T" ? ` <span class="tag">no GST</span>` : ""}</td>${admin ? `<td class="r">${K(toT(it.Cost))}</td>` : ""}
        <td class="r" title="${esc(stockBreakdown(it))}">${stockTag(it, SHOP.iloc)}</td><td>${tagFor(it)}</td></tr>`).join("")}</tbody></table>${rows.length > 600 ? `<p class="small muted" style="padding:8px">Showing the first 600 - search to narrow down.</p>` : ""}`
      : `<div class="empty">${SHOP.items.length ? "Nothing matches." : `No items yet.${admin ? ` <a href="#/shop/import">Import the item list from MYOB</a>.` : ""}`}</div>`}</div>`;
  $("#iq").oninput = e => { SHOP.iq = e.target.value; const pos = e.target.selectionStart; pageItems(); const n = $("#iq"); n.focus(); n.setSelectionRange(pos, pos); };
  $("#idept").onchange = e => { SHOP.idept = e.target.value; pageItems(); };
  $("#iloc").onchange = e => { SHOP.iloc = e.target.value; pageItems(); };
  $$("[data-if]").forEach(b => b.onclick = () => { SHOP.ifilter = b.dataset.if; pageItems(); });
  if (admin) { $("#newItem").onclick = () => itemDialog(null); $$("tr[data-it]").forEach(tr => tr.onclick = () => itemDialog(SHOP.byRef.get(tr.dataset.it))); }
}
/* "Gordons 4 · Warehouse 10 · 2 in transit" */
function stockBreakdown(it) {
  if (isService(it)) return "";
  const parts = locsActive().map(l => [l.Title, onHand(it, l.ClientRef)]).filter(([, q]) => q).map(([n, q]) => `${n} ${q}`);
  const tr = SHOP.transit?.get(it.ClientRef);
  return [...parts, tr ? `${tr} in transit` : ""].filter(Boolean).join(" · ") || "none";
}
function itemDialog(it) {
  const isNew = !it; it = it || { TaxCode: "GST" };
  const ctlAuto = SHOP_CFG.CONTROL_BY_DEPT?.[it.Department] || "None";
  const sel = (name, opts, cur) => `<select name="${name}">${opts.map(([v, n]) => `<option value="${esc(v)}" ${String(cur ?? "") === v ? "selected" : ""}>${esc(n)}</option>`).join("")}</select>`;
  const moves = isNew ? [] : SHOP.moves.filter(m => m.ItemRef === it.ClientRef).sort((a, b) => String(b.MoveDate).localeCompare(String(a.MoveDate))).slice(0, 8);
  openDialog({ title: isNew ? "New item" : it.Title, save: "Save",
    extra: isNew ? "" : `<button type="button" class="btn" id="adjBtn">Adjust stock</button> <button type="button" class="btn" id="lblBtn">Print labels</button>`,
    body: `<div class="grid2"><label>Barcode<input type="text" name="Barcode" value="${esc(it.Barcode || "")}" required autocomplete="off"></label>
        <label>Department<input type="text" name="Department" value="${esc(it.Department || "")}" list="deptList" required></label></div>
      <datalist id="deptList">${depts().map(d => `<option value="${esc(d)}">`).join("")}</datalist>
      <label>Description (on the receipt)<input type="text" name="Title" value="${esc(it.Title || "")}" required maxlength="80"></label>
      <label>Longer description<textarea name="ExtendedDesc">${esc(it.ExtendedDesc || "")}</textarea></label>
      <div class="grid3"><label>Brand / make<input type="text" name="Brand" value="${esc(it.Brand || "")}"></label><label>Firearm type code<input type="text" name="TypeCode" value="${esc(it.TypeCode || "")}" placeholder="e.g. PSA"></label>
        <label>Category<input type="text" name="Category1" value="${esc(it.Category1 || "")}"></label></div>
      <div class="grid3"><label>Price incl GST (K)<input type="text" name="Sell" value="${it.Sell != null ? kina(toT(it.Sell)) : ""}" inputmode="decimal" required></label>
        <label>Cost excl GST (K)<input type="text" name="Cost" value="${it.Cost != null ? kina(toT(it.Cost)) : ""}" inputmode="decimal"></label>
        <label>GST${sel("TaxCode", [["GST", "GST 10%"], ["N-T", "No GST"]], it.TaxCode || "GST")}</label></div>
      <div class="grid3"><label>Licence check${sel("Control", [["", `Automatic (${ctlAuto === "Firearm" ? "firearm" : ctlAuto === "Licence" ? "licence needed" : "none"} for this department)`], ["Firearm", "Firearm - serial + PTB"], ["Licence", "Licence needed"], ["None", "None"]], it.Control || "")}</label>
        <label>Stock${sel("Service", [["", "Kept in stock"], ["Yes", "Service - no stock"]], it.Service || "")}</label>
        <label>Reorder at (low stock)<input name="MinQty" type="number" step="1" value="${shNum(it.MinQty) || ""}"></label></div>
      ${isNew ? `<div class="grid2"><label>Opening stock<input name="OpeningQty" type="number" step="1" value="0"></label><label>at<select name="OpeningLoc">${locOptions(SHOP.iloc || tillLoc())}</select></label></div>`
        : `<p class="small">On hand: <b>${onHand(it)}</b> - ${esc(stockBreakdown(it))}</p>`}
      <div class="grid3">
        <label>Serial numbers${sel("TrackSerial", [["", "Not tracked"], ["Yes", "Tracked"]], it.TrackSerial || "")}</label>
        <label>Status${sel("Inactive", [["", "Active"], ["Yes", "Inactive - not sold"]], it.Inactive || "")}</label></div>
      ${moves.length ? `<div class="subhead">Recent stock movements</div><table class="rows small"><tbody>${moves.map(m => `<tr><td>${esc(fmtDate(String(m.MoveDate).slice(0, 10)))}</td><td>${esc(m.Title)}</td><td>${esc(locName(m.LocRef))}</td><td class="r">${shNum(m.Qty) > 0 ? "+" : ""}${shNum(m.Qty)}</td><td>${esc(m.Reference || m.Reason || "")}</td></tr>`).join("")}</tbody></table>` : ""}`,
    onSubmit: async f => {
      const k = bcKey(f.Barcode), clash = SHOP.items.find(x => x !== it && bcKey(x.Barcode) === k);
      if (clash) { toast(`That barcode is already used by ${clash.Title}`); return false; }
      const ref = it.ClientRef || newRef();
      const fields = { Title: f.Title, Barcode: f.Barcode.trim(), ExtendedDesc: f.ExtendedDesc, Department: f.Department, Brand: f.Brand, TypeCode: f.TypeCode, Category1: f.Category1,
        Sell: toT(f.Sell) / 100, Cost: toT(f.Cost) / 100, TaxCode: f.TaxCode, Control: f.Control, Service: f.Service, MinQty: shNum(f.MinQty), TrackSerial: f.TrackSerial, Inactive: f.Inactive, ClientRef: ref };
      if (isNew) Object.assign(fields, { OpeningQty: Math.round(shNum(f.OpeningQty)), OpeningLoc: f.OpeningLoc || defLoc(), OpeningDate: today() });
      shopMerge(LISTS.items, ref, fields); shopIndex();
      await enqueue({ kind: "upsert", list: LISTS.items, ref, label: (isNew ? "New item · " : "Item · ") + f.Title, fields });
      pageShop();
    } });
  if ($("#adjBtn")) $("#adjBtn").onclick = () => { $("#dlg").close(); setTimeout(() => adjustDialog(it), 50); };
  if ($("#lblBtn")) $("#lblBtn").onclick = () => { $("#dlg").close(); labelsAdd([{ item: it.ClientRef, qty: 1 }]); location.hash = "#/shop/labels"; };
}
const ADJ_REASONS = ["Correction", "Damaged", "Lost or stolen", "Found", "Returned to supplier", "Used in the shop", "Other"];
function adjustDialog(it) {
  let loc = SHOP.iloc || tillLoc(), q = onHand(it, loc);
  openDialog({ title: `Adjust stock · ${it.Title}`, save: "Save adjustment",
    body: `<label>Location<select id="adjLoc">${locOptions(loc)}</select></label><p>On hand there now: <b id="adjNow">${q}</b></p>
      <div class="grid2"><label>Change by (+ adds, - removes)<input name="Qty" type="number" step="1" id="adjQ" autocomplete="off"></label><label>Or set on hand to<input type="number" step="1" id="adjSet" autocomplete="off"></label></div>
      <div class="grid2"><label>Reason<select name="Reason">${ADJ_REASONS.map(r => `<option>${r}</option>`).join("")}</select></label><label>Note<input type="text" name="Note" autocomplete="off"></label></div>`,
    onSubmit: async f => {
      const set = $("#adjSet").value.trim(), d = set !== "" ? Math.round(shNum(set)) - q : Math.round(shNum(f.Qty));
      if (!d) { toast("No change entered"); return false; }
      await postMoves([{ it, qty: d, loc, type: "Adjust", reason: [f.Reason, f.Note].filter(Boolean).join(" - ") }]);
      toast(`${it.Title}: ${d > 0 ? "+" : ""}${d} at ${locName(loc)} · now ${onHand(it, loc)}`); pageShop();
    } });
  $("#adjSet").oninput = () => { $("#adjQ").value = ""; };
  $("#adjLoc").onchange = e => { loc = e.target.value; q = onHand(it, loc); $("#adjNow").textContent = q; };
}
/* Stock movements: Receive, Adjust, Count, Transfer out / in. One SharePoint row each, at a location. */
async function postMoves(list, reference = "") {
  for (const m of list) {
    const ref = newRef(), fields = { Title: m.type, ItemRef: m.it.ClientRef, Barcode: m.it.Barcode || "", ItemName: m.it.Title || "", Qty: m.qty, UnitCost: m.cost != null ? m.cost : shNum(m.it.Cost),
      MoveDate: `${today()} ${hhmm(new Date())}`, MovedBy: me(), Reference: reference || m.reference || "", Reason: m.reason || "", LocRef: m.loc || defLoc(), SerialNo: m.serial || "", ClientRef: ref };
    shopMerge(LISTS.moves, ref, fields);
    await enqueue({ kind: "upsert", list: LISTS.moves, ref, label: `${m.type} · ${m.it.Title} ${m.qty > 0 ? "+" : ""}${m.qty}`, fields });
  }
  shopIndex();
  if (list.some(m => controlOf(m.it) !== "None")) logActivity("Shop stock " + list[0].type.toLowerCase(), null, null,
    list.filter(m => controlOf(m.it) !== "None").map(m => `${m.it.Title}${m.serial ? " SN " + m.serial : ""} ${m.qty > 0 ? "+" : ""}${m.qty} at ${locName(m.loc)}${m.reason ? " (" + m.reason + ")" : ""}`).join("; ") + (reference ? " · " + reference : ""));
}

/* =====================================================================
   STOCK (Admin): receive a delivery, stock take, recent movements
   ===================================================================== */
const TAKE_KEY = () => storeKey("zd-stocktake");
function pageStock() {
  if (!SHOP.take) { try { SHOP.take = JSON.parse(localStorage.getItem(TAKE_KEY()) || "null"); } catch {} SHOP.take ||= { dept: "", counts: {} }; }
  const T = SHOP.take, saveTake = () => localStorage.setItem(TAKE_KEY(), JSON.stringify(T));
  if (!T.loc || !locOf(T.loc)) T.loc = SHOP.iloc || tillLoc();
  const takeItems = SHOP.items.filter(it => it.Inactive !== "Yes" && !isService(it) && (!T.dept || it.Department === T.dept)).sort((a, b) => String(a.Department).localeCompare(String(b.Department)) || String(a.Title).localeCompare(String(b.Title)));
  const counted = takeItems.filter(it => T.counts[it.ClientRef] !== undefined && T.counts[it.ClientRef] !== "");
  const recent = [...SHOP.moves].sort((a, b) => String(b.MoveDate).localeCompare(String(a.MoveDate))).slice(0, 40);
  $("#shopBody").innerHTML = `<div class="card"><h3>Deliveries</h3><p class="small" style="margin:0">Stock that arrives from a supplier is booked in under
      <a href="#/shop/grn"><b>Goods received</b></a>: one numbered goods received note per delivery, with the supplier's invoice no and the serial numbers of any firearms.</p></div>
    <div class="card"><h3>Stock take</h3>
      <div class="bar"><label style="margin:0;min-width:220px">Location<select id="tloc">${locOptions(T.loc)}</select></label>
        <label style="margin:0;min-width:220px">Department<select id="tdept"><option value="">All departments</option>${depts().map(d => `<option ${d === T.dept ? "selected" : ""}>${esc(d)}</option>`).join("")}</select></label>
        <span class="grow"></span><button class="btn" type="button" id="tprint">Print count sheet</button>
        <button class="btn primary" type="button" id="tpost" ${counted.length ? "" : "disabled"}>Post ${counted.length} count${counted.length === 1 ? "" : "s"}</button>
        <button class="btn" type="button" id="tclear" ${counted.length ? "" : "disabled"}>Clear counts</button></div>
      <p class="small muted">Print the sheet, count the shelves, then type the counts in here. Only items with a count are changed; the difference is posted as a stock-take correction. Counts typed here are kept on this computer until they're posted.</p>
      <table class="rows"><thead><tr><th>Barcode</th><th>Description</th><th>Department</th><th class="r">On record</th><th class="r">Counted</th><th class="r">Difference</th></tr></thead><tbody>
        ${takeItems.map(it => { const v = T.counts[it.ClientRef] ?? "", d = v === "" ? "" : Math.round(shNum(v)) - onHand(it, T.loc); return `<tr><td class="mono">${esc(it.Barcode)}</td><td>${esc(it.Title)}</td><td>${esc(it.Department)}</td>
          <td class="r">${onHand(it, T.loc)}</td><td class="r"><input class="qty" type="number" step="1" data-tc="${esc(it.ClientRef)}" value="${esc(v)}"></td>
          <td class="r" data-td="${esc(it.ClientRef)}">${d === "" ? "" : d === 0 ? `<span class="tag ok">0</span>` : `<span class="tag ${d < 0 ? "bad" : "warn"}">${d > 0 ? "+" : ""}${d}</span>`}</td></tr>`; }).join("")}</tbody></table></div>
    <div class="card"><h3>Recent stock movements</h3>${recent.length ? `<table class="rows"><thead><tr><th>When</th><th>Type</th><th>Location</th><th>Item</th><th class="r">Qty</th><th>By</th><th>Reference / reason</th></tr></thead><tbody>
      ${recent.map(m => `<tr><td class="nowrap">${esc(whenText(m.MoveDate))}</td><td>${esc(m.Title)}${m._pending ? ` <span class="tag info">waiting</span>` : ""}</td><td>${esc(locName(m.LocRef))}</td><td>${esc(m.ItemName || SHOP.byRef.get(m.ItemRef)?.Title || "")}</td>
        <td class="r">${shNum(m.Qty) > 0 ? "+" : ""}${shNum(m.Qty)}</td><td>${esc(staffName(m.MovedBy))}</td><td>${esc([m.Reference, m.Reason].filter(Boolean).join(" · "))}</td></tr>`).join("")}</tbody></table>`
      : `<div class="empty">No stock movements yet.</div>`}</div>`;
  $("#tloc").onchange = async e => {
    if (Object.keys(T.counts).length && !await ask("Counts typed for this location haven't been posted. Clear them and count another location?", { yes: "Clear and switch", danger: true })) { e.target.value = T.loc; return; }
    T.loc = e.target.value; T.counts = {}; saveTake(); pageStock();
  };
  $("#tdept").onchange = e => { T.dept = e.target.value; saveTake(); pageStock(); };
  $$("[data-tc]").forEach(i => i.oninput = () => {
    const r = i.dataset.tc; if (i.value === "") delete T.counts[r]; else T.counts[r] = i.value; saveTake();
    const it = SHOP.byRef.get(r), d = i.value === "" ? "" : Math.round(shNum(i.value)) - onHand(it, T.loc), cell = document.querySelector(`[data-td="${CSS.escape(r)}"]`);
    if (cell) cell.innerHTML = d === "" ? "" : d === 0 ? `<span class="tag ok">0</span>` : `<span class="tag ${d < 0 ? "bad" : "warn"}">${d > 0 ? "+" : ""}${d}</span>`;
    const n = takeItems.filter(x => T.counts[x.ClientRef] !== undefined && T.counts[x.ClientRef] !== "").length;
    $("#tpost").textContent = `Post ${n} count${n === 1 ? "" : "s"}`; $("#tpost").disabled = $("#tclear").disabled = !n;
  });
  $("#tprint").onclick = () => printDoc(countSheet(takeItems, T.dept, T.loc));
  $("#tclear").onclick = async () => { if (await ask("Clear the counts typed in on this computer?", { yes: "Clear counts", danger: true })) { T.counts = {}; saveTake(); pageStock(); } };
  $("#tpost").onclick = async () => {
    const list = takeItems.filter(it => T.counts[it.ClientRef] !== undefined && T.counts[it.ClientRef] !== "")
      .map(it => ({ it, qty: Math.round(shNum(T.counts[it.ClientRef])) - onHand(it, T.loc), loc: T.loc, type: "Count", reason: `Counted ${Math.round(shNum(T.counts[it.ClientRef]))}, record ${onHand(it, T.loc)}` }));
    const diff = list.filter(m => m.qty !== 0);
    if (!await ask(`${locName(T.loc)}: ${list.length} item${list.length === 1 ? "" : "s"} counted, ${diff.length} with a difference. Post the differences to stock?`, { title: "Post stock take", yes: "Post" })) return;
    await postMoves(diff, `Stock take ${fmtDate(today())} · ${locName(T.loc)}${T.dept ? " · " + T.dept : ""}`);
    for (const m of list) delete T.counts[m.it.ClientRef]; saveTake();
    toast(diff.length ? `${diff.length} stock correction${diff.length === 1 ? "" : "s"} posted` : "Counts match the records - nothing to post"); pageStock();
  };
}
/* The count sheet, laid out like the shop's own: no quantities on it (a blind count), signatures at the end */
function countSheet(items, dept, loc) {
  return `<!doctype html><html><head><meta charset="utf-8"><title>Stock sheet</title><style>${A4_CSS} .ln td.cnt{width:70px;border-left:1px solid #bbb} .sig{display:flex;gap:40px;margin-top:30px}.sig div{flex:1;border-top:1px solid #000;padding-top:4px}</style></head><body>
    <div class="nm">${esc(String(SHOP_CFG.NAME).toUpperCase())} (SHOP)</div><div class="ti" style="font-size:15px">STOCK SHEETS · ${esc(String(locName(loc)).toUpperCase())}${dept ? " · " + esc(dept) : ""}</div><div>${esc(fmtDate(today()))}</div>
    <table class="ln" style="margin-top:12px"><thead><tr><th>Barcode</th><th>Description</th><th>Brand</th><th>Department</th><th>Count</th></tr></thead><tbody>
    ${items.map(it => `<tr><td>${esc(it.Barcode)}</td><td>${esc(it.Title)}</td><td>${esc(it.Brand || "")}</td><td>${esc(it.Department)}</td><td class="cnt"></td></tr>`).join("")}</tbody></table>
    <div class="sig"><div>Counted by</div><div>Witnessed by</div><div>Confirmed by</div></div></body></html>`;
}

/* =====================================================================
   SALES - receipts by date; reprint; refund (Admin)
   ===================================================================== */
const refundsOf = s => SHOP.sales.filter(x => x.SaleStatus === "Refund" && x.RefundOf === s.ClientRef);
function pageSales() {
  SHOP.from ||= today(); SHOP.to ||= today();
  const q = SHOP.sq.trim().toLowerCase();
  const many = shopLocs().length > 1;
  const rows = SHOP.sales.filter(s => s.SaleDate >= SHOP.from && s.SaleDate <= SHOP.to && atLoc(s, SHOP.sloc) && (!q || [s.Title, s.CustomerName, s.LicenceNo, s.SoldBy, s.Lines].some(v => String(v || "").toLowerCase().includes(q))))
    .sort((a, b) => `${b.SaleDate} ${b.SaleTime}`.localeCompare(`${a.SaleDate} ${a.SaleTime}`));
  const total = rows.reduce((a, s) => a + toT(s.Total), 0);
  $("#shopBody").innerHTML = `<div class="bar"><label style="margin:0">From<input type="date" id="sf" value="${esc(SHOP.from)}"></label><label style="margin:0">To<input type="date" id="st" value="${esc(SHOP.to)}"></label>
      ${many ? `<select id="sl" style="max-width:200px;align-self:flex-end">${locOptions(SHOP.sloc || "", { all: "All shops", shopsOnly: true })}</select>` : ""}
      <input type="search" id="sq" placeholder="Receipt no, customer, item, serial…" value="${esc(SHOP.sq)}" style="max-width:280px;align-self:flex-end"><span class="grow"></span>
      <span class="muted">${rows.length} receipt${rows.length === 1 ? "" : "s"} · <b>${K(total)}</b></span></div>
    <div class="card rowlist">${rows.length ? `<table class="rows"><thead><tr><th>Receipt</th><th>When</th>${many ? "<th>Shop</th>" : ""}<th>Sold by</th><th>Customer</th><th class="r">Items</th><th>Paid by</th><th class="r">Total</th><th></th></tr></thead><tbody>
      ${rows.map(s => `<tr class="go" data-s="${esc(s.ClientRef)}"><td class="mono"><b>${esc(s.Title)}</b></td><td class="nowrap">${esc(fmtDate(s.SaleDate))} ${esc(s.SaleTime || "")}</td>${many ? `<td>${esc(locName(s.LocRef))}</td>` : ""}<td>${esc(staffName(s.SoldBy))}</td>
        <td>${esc(s.CustomerName || "")}${s.LicenceNo ? ` <span class="small muted mono">${esc(s.LicenceNo)}</span>` : ""}</td><td class="r">${shNum(s.ItemCount)}</td><td>${esc(s.PayMethod || "")}</td><td class="r"><b>${K(toT(s.Total))}</b></td>
        <td>${s.SaleStatus === "Refund" ? `<span class="tag warn">refund</span>` : refundsOf(s).length ? `<span class="tag">part refunded</span>` : ""}${s._pending ? ` <span class="tag info">waiting to send</span>` : ""}</td></tr>`).join("")}</tbody></table>`
      : `<div class="empty">No sales ${SHOP.from === SHOP.to ? "on " + esc(fmtDate(SHOP.from)) : "in these dates"}.</div>`}</div>`;
  $("#sf").onchange = e => { SHOP.from = e.target.value || today(); if (SHOP.to < SHOP.from) SHOP.to = SHOP.from; pageSales(); };
  $("#st").onchange = e => { SHOP.to = e.target.value || today(); pageSales(); };
  if ($("#sl")) $("#sl").onchange = e => { SHOP.sloc = e.target.value; pageSales(); };
  $("#sq").oninput = e => { SHOP.sq = e.target.value; const pos = e.target.selectionStart; pageSales(); const n = $("#sq"); n.focus(); n.setSelectionRange(pos, pos); };
  $$("tr[data-s]").forEach(tr => tr.onclick = () => openSale(SHOP.sales.find(s => s.ClientRef === tr.dataset.s)));
}
function openSale(s) {
  if (!s) return;
  const canRefund = isAdmin() && s.SaleStatus === "Completed" && refundable(s).some(l => l.left > 0);
  openDialog({ title: `${s.SaleStatus === "Refund" ? "Refund" : "Receipt"} ${s.Title}`, save: "",
    body: `<iframe class="rcview" srcdoc="${esc(receiptDoc(s, "80"))}"></iframe>
      ${refundsOf(s).length ? `<p class="small">Refunds: ${refundsOf(s).map(r => `<b>${esc(r.Title)}</b> ${K(toT(r.Total))}`).join(", ")}</p>` : ""}`,
    extra: `<button type="button" class="btn" id="rp80">Print 80mm</button> <button type="button" class="btn" id="rpA4">Print A4</button>${canRefund ? ` <button type="button" class="btn danger" id="rfBtn">Refund…</button>` : ""}` });
  $("#rp80").onclick = () => printReceipt(s, "80"); $("#rpA4").onclick = () => printReceipt(s, "A4");
  if ($("#rfBtn")) $("#rfBtn").onclick = () => { $("#dlg").close(); setTimeout(() => refundDialog(s), 50); };
}
function refundable(s) {
  const done = new Map();
  for (const r of refundsOf(s)) for (const l of saleLines(r)) done.set(l.src, (done.get(l.src) || 0) - shNum(l.qty));
  return saleLines(s).map((l, i) => ({ ...l, i, left: shNum(l.qty) - (done.get(i) || 0) }));
}
function refundDialog(s) {
  const ls = refundable(s).filter(l => l.left > 0), pays = salePays(s);
  openDialog({ title: `Refund from ${s.Title}`, save: "Refund",
    body: `<table class="rows"><thead><tr><th>Item</th><th class="r">Can refund</th><th class="r">Refund</th><th>Back on the shelf</th></tr></thead><tbody>
      ${ls.map(l => `<tr><td>${esc(l.desc)}${l.serial ? `<div class="small muted">SN ${esc(l.serial)}</div>` : ""}</td><td class="r">${l.left}</td>
        <td class="r"><input class="qty" type="number" min="0" max="${l.left}" step="1" value="${l.left}" name="q${l.i}"></td>
        <td>${l.noStock ? `<span class="small muted">service</span>` : `<label class="chk" style="margin:0"><input type="checkbox" name="rs${l.i}" checked> Yes</label>`}</td></tr>`).join("")}</tbody></table>
      <div class="grid2" style="margin-top:12px"><label>Refund by<select name="method">${[...new Set([...pays.map(payName), ...payChoices()])].map(m => `<option>${esc(m)}</option>`).join("")}</select></label>
        <label>Reason<input type="text" name="reason" required autocomplete="off"></label></div>
      ${shopLocs().length > 1 ? `<label>Returned at (items back on the shelf there)<select name="loc">${locOptions(tillSettings().loc ? tillLoc() : s.LocRef || defLoc(), { shopsOnly: true })}</select></label>` : ""}
      <label class="chk"><input type="checkbox" name="print" checked> Print a refund slip (80mm)</label>`,
    onSubmit: async f => {
      const rate = SHOP_CFG.GST_RATE, out = [];
      for (const l of ls) {
        const n = Math.min(l.left, Math.max(0, Math.round(shNum(f["q" + l.i])))); if (!n) continue;
        const unitDisc = toT(l.disc) / shNum(l.qty), amtT = -(toT(l.price) * n - Math.round(unitDisc * n));
        out.push({ ...l, qty: -n, disc: -Math.round(unitDisc * n) / 100, amount: amtT / 100, gst: gstT(amtT, l.taxed, rate) / 100, src: l.i, noStock: l.noStock || !f["rs" + l.i] ? true : undefined, left: undefined, i: undefined });
      }
      if (!out.length) { toast("Nothing to refund"); return false; }
      const totT = out.reduce((a, l) => a + toT(l.amount), 0), gst = out.reduce((a, l) => a + toT(l.gst), 0), ref = newRef(), no = nextReceiptNo(tillSettings().code || "R");
      const fields = { Title: no, SaleDate: today(), SaleTime: hhmm(new Date()), SoldBy: me(), Till: tillSettings().code || "", LocRef: f.loc || s.LocRef || defLoc(), CustomerName: s.CustomerName || "", CustomerPhone: s.CustomerPhone || "",
        HolderRef: s.HolderRef || "", LicenceNo: s.LicenceNo || "", ItemCount: out.reduce((a, l) => a + l.qty, 0), Total: totT / 100, GST: gst / 100, Discount: out.reduce((a, l) => a + toT(l.disc), 0) / 100, Change: 0,
        PayMethod: f.method, Payments: JSON.stringify([{ ...splitPayName(f.method), amount: (totT - (isS65(s) ? gst : 0)) / 100, ref: "" }]), Lines: JSON.stringify(out.map(l => JSON.parse(JSON.stringify(l)))),
        SaleStatus: "Refund", RefundOf: s.ClientRef, GstFree: s.GstFree || "", Notes: `Refund of ${s.Title}: ${f.reason}`, ClientRef: ref };
      const r = shopMerge(LISTS.sales, ref, fields); shopIndex();
      await enqueue({ kind: "upsert", list: LISTS.sales, ref, label: `Refund ${no} · ${K(totT)}`, fields });
      const ctl = out.filter(l => l.control && l.control !== "None");
      if (ctl.length) logActivity("Shop refund", holder(s.HolderRef), null, `${no} (refund of ${s.Title}): ` + ctl.map(l => `${-l.qty} × ${l.desc}${l.serial ? " · SN " + l.serial : ""}`).join("; ") + ` · ${f.reason}`);
      if (f.print) printReceipt(r, "80");
      toast(`Refunded ${K(-(totT - (isS65(s) ? gst : 0)))} by ${f.method}${isS65(s) ? " (s65A: the GST was withheld by the buyer)" : ""}`); pageShop();
    } });
}

/* =====================================================================
   SHOP REPORTS
   ===================================================================== */
const SHOP_REPORTS = [["takings", "Takings"], ["byitem", "Sales by item"], ["stock", "Stock on hand"], ["low", "Low stock"], ["controlled", "Firearms & ammunition sold"]];
const inRange = s => s.SaleDate >= SHOP.from && s.SaleDate <= SHOP.to && s.SaleStatus !== "Voided" && atLoc(s, SHOP.rloc);
const locSub = () => SHOP.rloc ? esc(locName(SHOP.rloc)) : "All locations";
function pageShopReports() {
  SHOP.from ||= today(); SHOP.to ||= today();
  const dated = ["takings", "byitem", "controlled"].includes(SHOP.rep);
  $("#shopBody").innerHTML = `<div class="bar noprint">${SHOP_REPORTS.map(([k, t]) => `<button class="btn sm ${k === SHOP.rep ? "primary" : ""}" data-rep="${k}" type="button">${t}</button>`).join(" ")}<span class="grow"></span>
      ${dated ? `<label style="margin:0">From<input type="date" id="rf" value="${esc(SHOP.from)}"></label><label style="margin:0">To<input type="date" id="rt" value="${esc(SHOP.to)}"></label>`
        : `<select id="rd" style="max-width:220px"><option value="">All departments</option>${depts().map(d => `<option ${d === SHOP.rdept ? "selected" : ""}>${esc(d)}</option>`).join("")}</select>`}
      <select id="rl" style="max-width:220px">${locOptions(SHOP.rloc, { all: "All locations", shopsOnly: dated })}</select></div>
    <div id="rep" class="card"></div>`;
  $$("[data-rep]").forEach(b => b.onclick = () => { SHOP.rep = b.dataset.rep; pageShopReports(); });
  if ($("#rf")) { $("#rf").onchange = e => { SHOP.from = e.target.value || today(); pageShopReports(); }; $("#rt").onchange = e => { SHOP.to = e.target.value || today(); pageShopReports(); }; }
  if ($("#rd")) $("#rd").onchange = e => { SHOP.rdept = e.target.value; pageShopReports(); };
  $("#rl").onchange = e => { SHOP.rloc = e.target.value; pageShopReports(); };
  ({ takings: repTakings, byitem: repByItem, stock: repStock, low: repLow, controlled: repControlled })[SHOP.rep]();
}
const period = () => (SHOP.from === SHOP.to ? esc(fmtDate(SHOP.from)) : `${esc(fmtDate(SHOP.from))} to ${esc(fmtDate(SHOP.to))}`) + " · " + locSub();
const sumTable = (title, m) => `<div><div class="subhead">${title}</div><table class="rows"><tbody>${[...m].sort((a, b) => b[1] - a[1]).map(([k, v]) => `<tr><td>${esc(k)}</td><td class="r">${K(v)}</td></tr>`).join("") || `<tr><td class="muted">none</td></tr>`}</tbody></table></div>`;
function repTakings() {
  const ss = SHOP.sales.filter(inRange), add = (m, k, v) => m.set(k || "-", (m.get(k || "-") || 0) + v);
  const byPay = new Map(), byDept = new Map(), byWho = new Map(), byTill = new Map(), byLoc = new Map();
  let tot = 0, gst = 0, disc = 0, nSales = 0, nRef = 0, refT = 0, nFree = 0, freeT = 0;
  for (const s of ss) {
    const t = toT(s.Total); tot += t; gst += toT(s.GST); disc += toT(s.Discount);
    if (s.SaleStatus === "Refund") { nRef++; refT += t; } else nSales++;
    for (const p of salePays(s)) add(byPay, payName(p), toT(p.amount) - (p.method === "Cash" ? toT(s.Change) : 0));
    if (isS65(s)) { nFree++; freeT += withheldOf(s); }
    for (const l of saleLines(s)) add(byDept, l.dept, toT(l.amount));
    add(byWho, staffName(s.SoldBy), t); add(byTill, s.Till, t); add(byLoc, locName(s.LocRef), t);
  }
  $("#rep").innerHTML = repHead("Takings", period()) + `<div class="tiles">
      <div class="tile">Takings<b>${K(tot)}</b></div><div class="tile">GST included<b>${K(gst)}</b></div><div class="tile">Excluding GST<b>${K(tot - gst)}</b></div>
      <div class="tile">Sales<b>${nSales}</b></div><div class="tile">Refunds<b>${nRef}${nRef ? ` <span class="small">${K(refT)}</span>` : ""}</b></div><div class="tile">Discounts given<b>${K(disc)}</b></div>${nFree ? `<div class="tile">GST withheld by buyers (s65A)<b>${K(freeT)} <span class="small">${nFree} sale${nFree === 1 ? "" : "s"}</span></b></div><div class="tile">Received<b>${K(tot - freeT)}</b></div>` : ""}</div>
    <div class="grid2">${sumTable("By payment method and bank (cash after change)", byPay)}${sumTable("By department", byDept)}${shopLocs().length > 1 && !SHOP.rloc ? sumTable("By shop", byLoc) : ""}${sumTable("By staff", byWho)}${sumTable("By till", byTill)}</div>`;
  wireRepButtons(() => downloadCsv(`Shop takings ${SHOP.from} to ${SHOP.to}.csv`, ["Receipt", "Date", "Time", "Shop", "Till", "Sold by", "Customer", "Licence no", "Status", "Paid by", "Total", "GST", "Excl GST", "Discount", "s65A GST withheld", "Received"],
    ss.map(s => [s.Title, s.SaleDate, s.SaleTime, locName(s.LocRef), s.Till, staffName(s.SoldBy), s.CustomerName, s.LicenceNo, s.SaleStatus, s.PayMethod, kina(toT(s.Total)), kina(toT(s.GST)), kina(toT(s.Total) - toT(s.GST)), kina(toT(s.Discount)), isS65(s) ? kina(withheldOf(s)) : "", kina(toT(s.Total) - withheldOf(s))])));
}
function repByItem() {
  const admin = isAdmin(), m = new Map();
  for (const s of SHOP.sales.filter(inRange)) for (const l of saleLines(s)) {
    const r = m.get(l.item) || m.set(l.item, { desc: l.desc, barcode: l.barcode, dept: l.dept, qty: 0, amt: 0, gst: 0, cost: 0 }).get(l.item);
    r.qty += shNum(l.qty); r.amt += toT(l.amount); r.gst += toT(l.gst); r.cost += Math.round(shNum(l.cost) * 100 * shNum(l.qty));
  }
  const rows = [...m.values()].sort((a, b) => b.amt - a.amt);
  const t = rows.reduce((a, r) => ({ amt: a.amt + r.amt, gst: a.gst + r.gst, cost: a.cost + r.cost }), { amt: 0, gst: 0, cost: 0 });
  $("#rep").innerHTML = repHead("Sales by item", period()) + (rows.length ? `<table class="rows"><thead><tr><th>Item</th><th>Department</th><th class="r">Qty</th><th class="r">Sales incl GST</th><th class="r">Excl GST</th>${admin ? `<th class="r">Cost</th><th class="r">Margin</th>` : ""}</tr></thead><tbody>
    ${rows.map(r => `<tr><td><b>${esc(r.desc)}</b> <span class="small muted mono">${esc(r.barcode)}</span></td><td>${esc(r.dept)}</td><td class="r">${r.qty}</td><td class="r">${K(r.amt)}</td><td class="r">${K(r.amt - r.gst)}</td>
      ${admin ? `<td class="r">${K(r.cost)}</td><td class="r">${K(r.amt - r.gst - r.cost)}</td>` : ""}</tr>`).join("")}
    <tr><td colspan="3"><b>Total</b></td><td class="r"><b>${K(t.amt)}</b></td><td class="r"><b>${K(t.amt - t.gst)}</b></td>${admin ? `<td class="r"><b>${K(t.cost)}</b></td><td class="r"><b>${K(t.amt - t.gst - t.cost)}</b></td>` : ""}</tr></tbody></table>` : `<div class="empty">No sales in these dates.</div>`);
  wireRepButtons(() => downloadCsv(`Shop sales by item ${SHOP.from} to ${SHOP.to}.csv`, ["Barcode", "Item", "Department", "Qty", "Sales incl GST", "Excl GST", ...(admin ? ["Cost", "Margin"] : [])],
    rows.map(r => [r.barcode, r.desc, r.dept, r.qty, kina(r.amt), kina(r.amt - r.gst), ...(admin ? [kina(r.cost), kina(r.amt - r.gst - r.cost)] : [])])));
}
function repStock() {
  const admin = isAdmin(), its = SHOP.items.filter(it => it.Inactive !== "Yes" && !isService(it) && (!SHOP.rdept || it.Department === SHOP.rdept))
    .sort((a, b) => String(a.Department).localeCompare(String(b.Department)) || String(a.Title).localeCompare(String(b.Title)));
  let qty = 0, cost = 0, sell = 0;
  for (const it of its) { const q = Math.max(0, onHand(it, SHOP.rloc)); qty += q; cost += q * toT(it.Cost); sell += q * toT(it.Sell); }
  $("#rep").innerHTML = repHead("Stock on hand", (SHOP.rdept ? esc(SHOP.rdept) : "All departments") + " · " + locSub() + " · as at " + esc(fmtDate(today()))) + `<div class="tiles"><div class="tile">Units<b>${qty}</b></div>
      ${admin ? `<div class="tile">Value at cost (excl GST)<b>${K(cost)}</b></div>` : ""}<div class="tile">Value at selling price<b>${K(sell)}</b></div></div>
    <table class="rows"><thead><tr><th>Barcode</th><th>Item</th><th>Department</th><th class="r">On hand</th>${admin ? `<th class="r">Cost each</th><th class="r">Value at cost</th>` : ""}<th class="r">Price</th></tr></thead><tbody>
    ${its.map(it => `<tr><td class="mono">${esc(it.Barcode)}</td><td>${esc(it.Title)}</td><td>${esc(it.Department)}</td><td class="r">${onHand(it, SHOP.rloc)}</td>
      ${admin ? `<td class="r">${K(toT(it.Cost))}</td><td class="r">${K(Math.max(0, onHand(it, SHOP.rloc)) * toT(it.Cost))}</td>` : ""}<td class="r">${K(toT(it.Sell))}</td></tr>`).join("")}</tbody></table>`;
  wireRepButtons(() => downloadCsv(`Shop stock on hand ${SHOP.rloc ? locName(SHOP.rloc) + " " : ""}${today()}.csv`, ["Barcode", "Item", "Department", "Brand", "On hand", ...(admin ? ["Cost each", "Value at cost"] : []), "Price"],
    its.map(it => [it.Barcode, it.Title, it.Department, it.Brand, onHand(it, SHOP.rloc), ...(admin ? [kina(toT(it.Cost)), kina(Math.max(0, onHand(it, SHOP.rloc)) * toT(it.Cost))] : []), kina(toT(it.Sell))])));
}
function repLow() {
  const its = SHOP.items.filter(it => it.Inactive !== "Yes" && !isService(it) && (!SHOP.rdept || it.Department === SHOP.rdept) && (shNum(it.MinQty) > 0 ? onHand(it, SHOP.rloc) <= shNum(it.MinQty) : onHand(it, SHOP.rloc) <= 0))
    .sort((a, b) => String(a.Department).localeCompare(String(b.Department)) || String(a.Title).localeCompare(String(b.Title)));
  $("#rep").innerHTML = repHead("Low stock", "Items at or below their reorder level, and items with none on hand · " + locSub()) + (its.length ? `<table class="rows"><thead><tr><th>Barcode</th><th>Item</th><th>Department</th><th>Brand</th><th class="r">On hand</th><th class="r">Reorder at</th></tr></thead><tbody>
    ${its.map(it => `<tr><td class="mono">${esc(it.Barcode)}</td><td>${esc(it.Title)}</td><td>${esc(it.Department)}</td><td>${esc(it.Brand)}</td><td class="r">${stockTag(it, SHOP.rloc)}</td><td class="r">${shNum(it.MinQty) || ""}</td></tr>`).join("")}</tbody></table>` : `<div class="empty">Nothing is low.</div>`);
  wireRepButtons(() => downloadCsv(`Shop low stock ${today()}.csv`, ["Barcode", "Item", "Department", "Brand", "On hand", "Reorder at"], its.map(it => [it.Barcode, it.Title, it.Department, it.Brand, onHand(it, SHOP.rloc), shNum(it.MinQty) || ""])));
}
function repControlled() {
  const rows = [];
  for (const s of SHOP.sales.filter(inRange)) for (const l of saleLines(s)) if (l.control && l.control !== "None") rows.push({ s, l });
  rows.sort((a, b) => `${a.s.SaleDate} ${a.s.SaleTime}`.localeCompare(`${b.s.SaleDate} ${b.s.SaleTime}`));
  $("#rep").innerHTML = repHead("Firearms & ammunition sold", period()) + (rows.length ? `<table class="rows"><thead><tr><th>Date</th><th>Receipt</th><th>Shop</th><th>Licence holder</th><th>Licence no</th><th>Item</th><th class="r">Qty</th><th>Serial no</th><th>Permit to Buy</th><th>Sold by</th></tr></thead><tbody>
    ${rows.map(({ s, l }) => `<tr><td class="nowrap">${esc(fmtDate(s.SaleDate))} ${esc(s.SaleTime || "")}</td><td class="mono">${esc(s.Title)}${s.SaleStatus === "Refund" ? ` <span class="tag warn">refund</span>` : ""}</td><td>${esc(locName(s.LocRef))}</td>
      <td>${s.HolderRef ? `<a href="#/holder/${encodeURIComponent(s.HolderRef)}">${esc(s.CustomerName)}</a>` : esc(s.CustomerName)}</td><td class="mono">${esc(s.LicenceNo)}</td><td>${esc(l.desc)}</td><td class="r">${l.qty}</td>
      <td class="mono">${esc(l.serial || "")}</td><td>${esc([l.ptbNo, l.ptbDate ? fmtDate(l.ptbDate) : ""].filter(Boolean).join(" · "))}</td><td>${esc(staffName(s.SoldBy))}</td></tr>`).join("")}</tbody></table>` : `<div class="empty">No firearms, ammunition or magazines sold in these dates.</div>`);
  wireRepButtons(() => downloadCsv(`Shop controlled items sold ${SHOP.from} to ${SHOP.to}.csv`, ["Date", "Time", "Receipt", "Status", "Shop", "Licence holder", "Licence no", "Item", "Barcode", "Qty", "Serial no", "PTB no", "PTB date", "Sold by"],
    rows.map(({ s, l }) => [s.SaleDate, s.SaleTime, s.Title, s.SaleStatus, locName(s.LocRef), s.CustomerName, s.LicenceNo, l.desc, l.barcode, l.qty, l.serial || "", l.ptbNo || "", l.ptbDate || "", staffName(s.SoldBy)])));
}

/* =====================================================================
   IMPORT (Admin) - the item list exported from MYOB RetailManager
   ===================================================================== */
function pageImport() {
  const P = SHOP.plan;
  $("#shopBody").innerHTML = `<div class="card"><h3>Import items from MYOB</h3>
      <p class="small">Choose the item export from MYOB RetailManager (the tab-separated text file, e.g. <b>Stock21112026.txt</b>). Items are matched by barcode:
        new barcodes are added, and existing items can have their description, prices and departments brought up to date. Prices in the file include GST, and costs exclude it, as in MYOB.</p>
      <p class="small">Stock on hand: a <b>new</b> item starts with the file's quantity. Existing items keep their stock - correct those with a stock take.</p>
      <label class="btn">Choose the export file<input type="file" id="impFile" accept=".txt,.csv,.tsv,text/plain" hidden></label></div>
    ${P ? `<div class="card"><h3>${esc(P.file)}</h3>
      <div class="tiles"><div class="tile">New items<b>${P.add.length}</b></div><div class="tile">Details changed<b>${P.update.length}</b></div><div class="tile">Unchanged<b>${P.same}</b></div><div class="tile">Can't be used<b>${P.skip.length}</b></div></div>
      ${P.skip.length ? `<p class="small">Not imported: ${P.skip.slice(0, 10).map(x => `${esc(x.f.Title || x.f.Barcode || "(blank)")} - ${esc(x.why)}`).join("; ")}${P.skip.length > 10 ? " …" : ""}</p>` : ""}
      ${P.update.length ? `<details><summary class="small">Show the ${P.update.length} changed item${P.update.length === 1 ? "" : "s"}</summary><table class="rows small"><tbody>${P.update.slice(0, 200).map(u => `<tr><td>${esc(u.item.Title)}</td><td>${u.changes.map(c => `${esc(c)}: ${esc(String(u.item[c] ?? ""))} → <b>${esc(String(u.fields[c]))}</b>`).join("<br>")}</td></tr>`).join("")}</tbody></table></details>` : ""}
      <label style="max-width:340px">New items' stock is at<select id="impLoc">${locOptions(SHOP.impLoc || defLoc())}</select></label>
      <label class="chk"><input type="checkbox" id="impUpd" ${P.update.length ? "checked" : "disabled"}> Update the ${P.update.length} changed item${P.update.length === 1 ? "" : "s"}</label>
      <div id="impProg"></div>
      <button class="btn primary" type="button" id="impGo" ${P.add.length + P.update.length ? "" : "disabled"}>Import</button> <button class="btn" type="button" id="impX">Cancel</button></div>` : ""}`;
  $("#impFile").onchange = async e => {
    const f = e.target.files[0]; if (!f) return;
    const rows = parseExport(await f.text());
    if (!rows.length || !("Barcode" in rows[0]) || !("Description" in rows[0])) { toast("That file doesn't look like the MYOB item export (it needs Barcode and Description columns)"); return; }
    SHOP.plan = { file: f.name, ...importPlan(rows, SHOP.items) }; pageImport();
  };
  if (!P) return;
  $("#impX").onclick = () => { SHOP.plan = null; pageImport(); };
  $("#impGo").onclick = async () => {
    if (!online()) return toast("Importing needs an internet connection");
    const impLoc = $("#impLoc").value; if (!impLoc) return toast("Add the shop's locations first (Locations tab)");
    SHOP.impLoc = impLoc;
    const upd = $("#impUpd").checked, btn = $("#impGo"); btn.disabled = true; $("#impX").disabled = true;
    if (!DEMO && !siteId) await getSite();
    const jobs = [...P.add.map(f => async () => {
        const { Quantity, ...rest } = f, fields = { ...rest, OpeningQty: Math.round(Quantity), OpeningLoc: impLoc, OpeningDate: today(), ClientRef: newRef() };
        SHOP.items.push(await saveItem(LISTS.items, null, fields));
      }), ...(upd ? P.update.filter(u => notLocal(u.item)).map(u => async () => { await saveItem(LISTS.items, u.item.id, u.fields); Object.assign(u.item, u.fields); }) : [])];
    let done = 0; const errs = [], prog = $("#impProg"), total = jobs.length;
    const show = () => prog.innerHTML = `<div class="progress"><i style="width:${Math.round(done / total * 100)}%"></i></div><p class="small">${done} of ${total} saved - keep this page open${errs.length ? ` · <span style="color:var(--bad)">${errs.length} failed</span>` : ""}</p>`;
    show();
    // four at a time; SharePoint's "busy" replies are waited out by graph()
    const work = async () => { while (jobs.length) { const j = jobs.shift(); try { await j(); done++; } catch (e) { errs.push(e.message); if (isNetErr(e)) break; } show(); } };
    await Promise.all([work(), work(), work(), work()]);
    shopIndex(); shopSnap();
    logActivity("Shop items imported", null, null, `${P.file}: ${P.add.length} new${upd ? `, ${P.update.length} updated` : ""}${errs.length ? `, ${errs.length} failed` : ""}`);
    SHOP.plan = null;
    toast(errs.length ? `Import finished with ${errs.length} problem${errs.length === 1 ? "" : "s"}: ${errs[0]} - run it again to finish` : `Import finished: ${done} item${done === 1 ? "" : "s"} saved`);
    location.hash = "#/shop/items";
  };
}

/* =====================================================================
   QUOTES & INVOICES
   A quotation becomes an invoice (proforma until it's paid, then a tax
   invoice). An invoice is paid at the till: its lines go into the sale,
   so the licence checks, serial numbers and stock work as for any sale.
   A line can be a package - one price, with included items that come
   out of stock too (e.g. a pistol with 2 packs of ammunition, a holster
   and a case for K35,000).
   ===================================================================== */
/* ZD's numbering: the date and the number of the day (20201013-1); quotes and invoices count separately */
const docNo = (ymdStr, n) => `${String(ymdStr).replace(/-/g, "")}-${n}`;
function nextDocNumber(docs, kind, ymdStr, prefix = "") {
  const stem = prefix + String(ymdStr).replace(/-/g, "") + "-"; let n = 0;
  for (const d of docs) if (d.Kind === kind && String(d.Title || "").startsWith(stem)) n = Math.max(n, parseInt(String(d.Title).slice(stem.length), 10) || 0);
  return prefix + docNo(ymdStr, n + 1);
}
const docLineAmtT = l => toT(l.price) * shNum(l.qty);
/* the invoice total is always the full GST-inclusive price; an s65A buyer pays it less the GST they withhold */
function docTotals(lines, rate = 0.1, s65a = false) {
  let totalT = 0, gst = 0;
  for (const l of lines) { const a = docLineAmtT(l); totalT += a; gst += gstT(a, l.taxed !== false, rate); }
  return { totalT, gstT: gst, withheldT: s65a ? gst : 0, dueT: totalT - (s65a ? gst : 0) };
}
const isFree = isS65;
const docLines = d => { try { return JSON.parse(d?.Lines || "[]"); } catch { return []; } };
/* one line of text for Xero: "Norinco ... - includes 2 × S&B 9MM ..., 1 × holster" */
const docLineText = l => String(l.desc || "") + (l.includes?.length ? ` - includes ${l.includes.map(i => `${shNum(i.qty)} × ${i.desc}`).join(", ")}` : "");

/* ---------------- Xero: draft invoices from a CSV (same columns as PSP HUB) ---------------- */
const XERO_HEAD = ["ContactName", "EmailAddress", "POAddressLine1", "POCity", "POCountry", "PORegion", "InvoiceNumber", "Reference", "InvoiceDate", "DueDate", "Total",
  "InventoryItemCode", "Description", "Quantity", "UnitAmount", "AccountCode", "TaxType", "TaxAmount", "TrackingName1", "TrackingOption1", "Currency"];
/* Unit price for Xero. "Inclusive" (the default) sends ZD's own GST-inclusive prices, so totals match to the toea;
   choose "Tax inclusive" when importing. A quantity that doesn't divide evenly goes as 1 × the line amount. */
function xeroAmounts(amountT, qty, taxed, rate, mode) {
  const taxT = gstT(amountT, taxed, rate), base = mode === "Exclusive" ? amountT - taxT : amountT;
  qty = shNum(qty);
  if (qty && base % qty === 0) return { qty, unitT: base / qty || 0, taxT, folded: false };   // a refund goes as a minus quantity
  return { qty: 1, unitT: base, taxT, folded: true };
}
const money2 = t => (Math.round(t) / 100).toFixed(2);
/* Xero dates: ZD's Xero takes day/month/year ("DD/MM/YYYY"); "YYYY-MM-DD" leaves them as they are */
const xeroDate = (iso, fmt = "DD/MM/YYYY") => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || "")); return !m || fmt === "YYYY-MM-DD" ? String(iso || "") : `${m[3]}/${m[2]}/${m[1]}`; };
/* The till's takings for one day, by department and GST: invoices paid at the till are left out (the invoice goes to Xero itself) */
function tillDayLines(sales, date, loc = "", defLoc = "") {
  const m = new Map();
  for (const s of sales) {
    if (s.SaleDate !== date || s.SaleStatus === "Voided" || s.SourceRef) continue;
    if (loc && (s.LocRef || defLoc) !== loc) continue;
    for (const l of saleLines(s)) {
      const a = toT(l.amount); if (!a) continue;
      const k = `${l.dept || "Other"}|${l.taxed ? 1 : 0}`, r = m.get(k) || m.set(k, { dept: l.dept || "Other", taxed: !!l.taxed, amountT: 0 }).get(k);
      r.amountT += a;
    }
  }
  return [...m.values()].filter(r => r.amountT).sort((a, b) => a.dept.localeCompare(b.dept));
}
/* The same day, line by line: every item sold or refunded, with its receipt, code, serial and customer */
function tillDayDetail(sales, date, loc = "", defLoc = "") {
  const out = [];
  const sorted = sales.filter(s => s.SaleDate === date && s.SaleStatus !== "Voided" && !s.SourceRef && (!loc || (s.LocRef || defLoc) === loc))
    .sort((a, b) => String(a.SaleTime || "").localeCompare(String(b.SaleTime || "")) || String(a.Title).localeCompare(String(b.Title), undefined, { numeric: true }));
  for (const s of sorted) {
    const pays = salePays(s).map(payName).filter(Boolean), refund = s.SaleStatus === "Refund";
    const cust = s.CustomerName ? s.CustomerName + (s.LicenceNo ? " (licence " + s.LicenceNo + ")" : "") : "";
    for (const l of saleLines(s)) {
      const a = toT(l.amount); if (!a) continue;
      const item = (refund ? "Refund: " : "") + (l.desc || "Item"), bits = [l.barcode ? "code " + l.barcode : "",
        l.serial ? "SN " + l.serial : "", l.ptbNo ? (/^ptb/i.test(l.ptbNo) ? "" : "PTB ") + l.ptbNo : "", toT(l.disc) ? "less " + kina(Math.abs(toT(l.disc))) : ""];
      const tail = [isS65(s) ? `s65A: GST ${kina(Math.abs(toT(l.gst)))} withheld by buyer` : "", pays.length ? "paid " + pays.join(" + ") : ""];
      const text = [s.Title + (s.SaleTime ? " " + s.SaleTime : ""), item, ...bits, cust, ...tail].filter(Boolean).join(" · ");
      const itemText = [item, ...bits, ...tail].filter(Boolean).join(" · ");          // for one invoice per receipt (the customer is the contact)
      out.push({ receipt: s.Title, customer: cust, refund, dept: l.dept || "Other", qty: shNum(l.qty) || 1, amountT: a, taxed: !!l.taxed, text, itemText });
    }
  }
  return out;
}
/* rows for the CSV: one per invoice line, then one per department for each shop's day of till sales.
   optFor(locRef) gives the shop's Xero tracking option (the location's own, or its name). */
function xeroRows(invoices, days, cfg = SHOP_CFG, optFor = () => "") {
  const X = cfg.XERO, rate = cfg.GST_RATE, rows = [];
  const row = o => rows.push(XERO_HEAD.map(h => o[h] ?? ""));
  const track = loc => ({ TrackingName1: X.TRACKING_NAME, TrackingOption1: X.TRACKING_NAME ? (optFor(loc) || X.TRACKING_OPTION || "") : "" });
  const base = { AccountCode: X.ACCOUNT_CODE, Currency: X.CURRENCY };
  const dt = iso => xeroDate(iso, X.DATE_FORMAT), posNo = day => `POS-${day.date.replace(/-/g, "")}${day.code ? "-" + day.code : ""}`;
  for (const d of invoices) {
    const common = { ...base, ...track(d.LocRef) };
    const addr = String(d.Address || "").split(/\r?\n/).map(x => x.trim()).filter(Boolean);
    for (const l of docLines(d)) {
      const taxed = l.taxed !== false, a = xeroAmounts(docLineAmtT(l), l.qty, taxed, rate, X.AMOUNTS);
      row({ ...common, ContactName: d.CustomerName, EmailAddress: d.Email, POAddressLine1: addr.slice(0, -1).join(", ") || addr[0] || "", POCity: addr.length > 1 ? addr[addr.length - 1] : "",
        InvoiceNumber: d.Title, Reference: d.Reference || (d.FromNo ? `Quotation ${d.FromNo}` : ""), InvoiceDate: dt(d.DocDate), DueDate: dt(d.DueDate || d.DocDate),
        InventoryItemCode: "", Description: (a.folded ? `${shNum(l.qty)} × ` : "") + docLineText(l), Quantity: a.qty, UnitAmount: money2(a.unitT),
        TaxType: taxed ? X.TAX_GST : X.TAX_NONE, TaxAmount: money2(a.taxT) });
    }
  }
  for (const day of days) if (day.receipts) for (const r of day.detail) {
    // one Xero invoice per receipt: the customer is the contact, the receipt no the invoice no, POS-date-shop the reference.
    // A refund receipt goes as a credit note (Xero makes one from a negative invoice): positive quantity, negative unit price.
    const a = xeroAmounts(r.amountT, r.qty, r.taxed, rate, X.AMOUNTS), flip = r.refund && a.qty < 0 ? -1 : 1;
    row({ ...base, ...track(day.loc), ContactName: r.customer || X.CASH_CONTACT, InvoiceNumber: r.receipt, Reference: posNo(day), InvoiceDate: dt(day.date), DueDate: dt(day.date),
      Description: (a.folded ? `${r.qty} × ` : "") + r.itemText + ` [${r.dept}]`, Quantity: a.qty * flip, UnitAmount: money2(a.unitT * flip), TaxType: r.taxed ? X.TAX_GST : X.TAX_NONE, TaxAmount: money2(a.taxT) });
  } else if (day.detail) for (const r of day.detail) {
    const a = xeroAmounts(r.amountT, r.qty, r.taxed, rate, X.AMOUNTS);
    row({ ...base, ...track(day.loc), ContactName: X.CASH_CONTACT, InvoiceNumber: posNo(day), Reference: `${day.name ? day.name + " " : "Shop "}till sales ${day.date}`,
      InvoiceDate: dt(day.date), DueDate: dt(day.date), Description: (a.folded ? `${r.qty} × ` : "") + r.text + ` [${r.dept}]`, Quantity: a.qty, UnitAmount: money2(a.unitT), TaxType: r.taxed ? X.TAX_GST : X.TAX_NONE, TaxAmount: money2(a.taxT) });
  } else for (const r of day.lines) {
    const a = xeroAmounts(r.amountT, 1, r.taxed, rate, X.AMOUNTS), common = { ...base, ...track(day.loc) };
    row({ ...common, ContactName: X.CASH_CONTACT, InvoiceNumber: posNo(day), Reference: `${day.name ? day.name + " " : "Shop "}till sales ${day.date}`, InvoiceDate: dt(day.date), DueDate: dt(day.date),
      Description: `Till sales ${day.date}${day.name ? " " + day.name : ""} - ${r.dept}${r.taxed ? "" : " (no GST)"}`, Quantity: 1, UnitAmount: money2(a.unitT), TaxType: r.taxed ? X.TAX_GST : X.TAX_NONE, TaxAmount: money2(a.taxT) });
  }
  return rows;
}
/* Plain CSV like PSP HUB's (no byte-order mark: Xero must see "ContactName" as the first heading) */
const xeroCsv = rows => [XERO_HEAD, ...rows].map(r => r.map(v => { const t = String(v ?? ""); return /[",\r\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; }).join(",")).join("\n");

/* ---------------- document settings (terms, bank details) - kept in SharePoint, not in this public repo ---------------- */
const SHOP_TEXT = [
  ["DELIVERY", "Delivery", "Ex-ZD SYSTEMS, Gabaka Street, Gordons"],
  ["PAYMENT_TERMS", "Terms of payment", "By direct deposit &/or bank cheque"],
  ["LEAD_TIME", "Delivery lead time", "Immediately after receipt of payment"],
  ["SUBJECT_TO", "Subject to (quotes with firearms, ammunition or magazines)", "Valid PNG Firearm Licence"],
  ["BANK_NAME", "Bank", ""], ["BANK_BSB", "BSB no (branch)", ""], ["BANK_ACCOUNT", "Account no", ""], ["BANK_ACCOUNT_NAME", "Account name", ""],
  ["SIGN_TITLE", "Title under the signature (e.g. Manager)", "Manager"]];
function shopText(key) {
  const r = (typeof D === "object" ? D.codes || [] : []).find(c => c.CodeSet === "ShopText" && c.Title === key);
  return r ? String(r.Description ?? "") : (SHOP_TEXT.find(x => x[0] === key) || [])[2] || "";
}
function docSettings() {
  openDialog({ title: "Quote and invoice settings", save: "Save",
    body: `<p class="small muted">Printed on quotations and invoices. Kept in SharePoint (the ${esc(LISTS.codes)} list), so the bank details never go into the public code.</p>
      ${SHOP_TEXT.map(([k, n]) => `<label>${esc(n)}<input type="text" name="${k}" value="${esc(shopText(k))}" maxlength="250" autocomplete="off"></label>`).join("")}`,
    onSubmit: async f => {
      if (S.missing.includes(LISTS.codes)) { toast(`The ${LISTS.codes} list isn't set up - run the set-up script`); return false; }
      for (const [k] of SHOP_TEXT) {
        if ((f[k] || "") === shopText(k)) continue;
        const ref = "shoptext" + k.toLowerCase().replace(/_/g, ""), fields = { Title: k, CodeSet: "ShopText", Description: f[k] || "", Active: "Yes", ClientRef: ref };
        mergeLocal(LISTS.codes, ref, fields);
        await enqueue({ kind: "upsert", list: LISTS.codes, ref, label: `Document setting · ${k}`, fields });
      }
      toast("Saved"); pageShop();
    } });
}

/* ---------------- list ---------------- */
const docState = d => d.Kind === "Quote" ? (d.DocStatus === "Open" && d.DueDate && d.DueDate < today() ? "Expired" : d.DocStatus || "Open") : d.DocStatus || "Unpaid";
const DOC_TAG = { Open: "info", Expired: "warn", Invoiced: "ok", Declined: "", Unpaid: "warn", Paid: "ok", Cancelled: "" };
const DOC_FILTERS = [["open", "Open quotes & unpaid invoices"], ["Quote", "Quotations"], ["Invoice", "Invoices"], ["Paid", "Paid"], ["all", "All"]];
function docPass(d, f) {
  if (d.Kind !== "Quote" && d.Kind !== "Invoice") return false;
  const st = docState(d);
  return f === "all" ? true : f === "open" ? ["Open", "Expired", "Unpaid"].includes(st) : f === "Paid" ? st === "Paid" : d.Kind === f;
}
const kindName = d => d.Kind === "Quote" ? "Quotation" : d.DocStatus === "Paid" ? "Tax invoice" : "Proforma invoice";
function pageDocs() {
  const q = SHOP.dq.trim().toLowerCase();
  const base = SHOP.docs.filter(d => !q || [d.Title, d.CustomerName, d.Attn, d.LicenceNo, d.Reference, d.Lines].some(v => String(v || "").toLowerCase().includes(q)));
  const rows = base.filter(d => docPass(d, SHOP.dfilter)).sort((a, b) => String(b.DocDate).localeCompare(String(a.DocDate)) || String(b.Title).localeCompare(String(a.Title), undefined, { numeric: true }));
  $("#shopBody").innerHTML = `<div class="bar"><input type="search" id="dq" placeholder="Number, customer, item…" value="${esc(SHOP.dq)}" style="max-width:300px"><span class="grow"></span>
      ${isAdmin() ? `<button class="btn" type="button" id="docSet">Terms & bank details</button>` : ""}
      <a class="btn" href="#/shop/doc/new-Invoice">+ New invoice</a><a class="btn primary" href="#/shop/doc/new-Quote">+ New quotation</a></div>
    <div class="chips" style="margin-bottom:12px">${DOC_FILTERS.map(([f, t]) => `<button class="chip ${SHOP.dfilter === f ? "on" : ""}" data-df="${f}">${t} <span class="muted">${base.filter(d => docPass(d, f)).length}</span></button>`).join("")}</div>
    <div class="card rowlist">${rows.length ? `<table class="rows"><thead><tr><th>Number</th><th>Type</th><th>Date</th><th>Customer</th><th class="r">Total</th><th>Status</th><th>Xero</th></tr></thead><tbody>
      ${rows.map(d => { const st = docState(d); return `<tr class="go" data-d="${esc(d.ClientRef)}"><td class="mono"><b>${esc(d.Title)}</b></td><td>${kindName(d)}</td><td class="nowrap">${esc(fmtDate(d.DocDate))}</td>
        <td><b>${esc(d.CustomerName)}</b>${d.Attn ? `<div class="small muted">Attn ${esc(d.Attn)}</div>` : ""}</td><td class="r"><b>${K(toT(d.Total))}</b></td>
        <td><span class="tag ${DOC_TAG[st] || ""}">${st}</span>${d.InvoiceNo ? ` <span class="small muted">→ ${esc(d.InvoiceNo)}</span>` : ""}${d._pending ? ` <span class="tag info">waiting to send</span>` : ""}</td>
        <td>${d.XeroExported ? `<span class="small">${esc(fmtDate(d.XeroExported))}</span>` : d.Kind === "Invoice" ? `<span class="small muted">not yet</span>` : ""}</td></tr>`; }).join("")}</tbody></table>`
      : `<div class="empty">${SHOP.docs.some(d => d.Kind === "Quote" || d.Kind === "Invoice") ? "Nothing matches." : "No quotations or invoices yet."}</div>`}</div>`;
  $("#dq").oninput = e => { SHOP.dq = e.target.value; const pos = e.target.selectionStart; pageDocs(); const n = $("#dq"); n.focus(); n.setSelectionRange(pos, pos); };
  $$("[data-df]").forEach(b => b.onclick = () => { SHOP.dfilter = b.dataset.df; pageDocs(); });
  $$("tr[data-d]").forEach(tr => tr.onclick = () => location.hash = "#/shop/doc/" + encodeURIComponent(tr.dataset.d));
  if ($("#docSet")) $("#docSet").onclick = docSettings;
}

/* ---------------- editor ---------------- */
const blankDoc = kind => ({ Kind: kind, DocDate: today(), DueDate: addDays(today(), kind === "Quote" ? SHOP_CFG.QUOTE_VALID_DAYS : SHOP_CFG.INVOICE_DUE_DAYS),
  DocStatus: kind === "Quote" ? "Open" : "Unpaid", LocRef: tillLoc(), CustomerName: "", Attn: "", Address: "", Phone: "", Email: "", HolderRef: "", LicenceNo: "", Reference: "", Notes: "" });
function pageDoc() {
  const key = S.sub || "", entering = SHOP.enterDoc; SHOP.enterDoc = false;
  if (SHOP.keepEdit) { SHOP.keepEdit = false; S.dirty = true; }
  else if ((entering && !S.dirty) || !SHOP.edit || SHOP.edit.key !== key) {
    if (key.startsWith("new-")) SHOP.edit = { key, isNew: true, d: blankDoc(key === "new-Invoice" ? "Invoice" : "Quote"), lines: [], target: null };
    else {
      const d = SHOP.docs.find(x => x.ClientRef === key);
      if (!d) { $("#shopBody").innerHTML = `<div class="card empty">That quotation or invoice isn't here${SHOP.offline ? " (working from the copy on this device)" : ""}. <a href="#/shop/docs">Back to the list</a></div>`; return; }
      SHOP.edit = { key, isNew: false, d: { ...d }, lines: docLines(d), target: null };
    }
  }
  const E = SHOP.edit, d = E.d, quote = d.Kind === "Quote", st = E.isNew ? "New" : docState(d);
  const locked = !E.isNew && ["Paid", "Cancelled", "Invoiced", "Declined"].includes(d.DocStatus), ro = locked ? "disabled" : "";
  const h = holder(d.HolderRef), hasCtl = E.lines.some(l => [l.item, ...(l.includes || []).map(i => i.item)].some(r => r && controlOf(SHOP.byRef.get(r) || {}) !== "None"));
  const title = E.isNew ? `New ${quote ? "quotation" : "invoice"}` : `${kindName(d)} ${d.Title}`;
  const tgt = E.target != null && E.lines[E.target] ? E.lines[E.target] : null;
  $("#shopBody").innerHTML = `<div class="bar"><h2>${esc(title)}</h2>${E.isNew ? "" : `<span class="tag ${DOC_TAG[st] || ""}">${st}</span>`}
      ${d.FromNo ? `<span class="small muted">from quotation <a href="#/shop/doc/${encodeURIComponent(d.FromRef)}">${esc(d.FromNo)}</a></span>` : ""}
      ${d.InvoiceNo ? `<span class="small muted">invoiced as <a href="#/shop/doc/${encodeURIComponent(d.InvoiceRef)}">${esc(d.InvoiceNo)}</a></span>` : ""}
      ${d.SaleNo ? `<span class="small muted">paid ${esc(fmtDate(d.PaidDate))} · receipt ${esc(d.SaleNo)}</span>` : ""}
      <span class="grow"></span>
      <button class="btn primary" type="button" id="saveBtn" ${E.isNew || S.dirty ? "" : "hidden"}>${E.isNew ? "Save" : "Save changes"}</button>
      ${E.isNew ? "" : `<button class="btn" type="button" id="dPrint">Print</button>
        ${quote && d.DocStatus === "Open" ? `<button class="btn" type="button" id="dConvert">Make it an invoice</button><button class="btn danger" type="button" id="dStop">Declined</button>` : ""}
        ${!quote && d.DocStatus === "Unpaid" ? `<button class="btn primary" type="button" id="dPay">Take payment</button><button class="btn danger" type="button" id="dStop">Cancel invoice</button>` : ""}
        <button class="btn" type="button" id="dCopy">Copy</button>`}</div>
    ${locked ? `<div class="banner info">This ${quote ? "quotation" : "invoice"} is ${st.toLowerCase()}, so it can't be changed. Use <b>Copy</b> to start a new one from it.</div>` : ""}
    <div class="cols"><div class="card"><h3>Customer</h3>
        ${locked ? "" : `<label>Fill in from a licence holder<input type="search" id="dh" placeholder="Name, licence no or phone…" autocomplete="off"></label><div id="dhr" class="picklist"></div>`}
        ${h ? `<p class="small">Licence holder <b>${esc(fullName(h))}</b> · licence no <b class="mono">${esc(h.LicenceNo || "none")}</b> ${locked ? "" : `<a href="#" id="dhx">unlink</a>`}</p>` : hasCtl ? `<p class="small" style="color:var(--warn)">Firearms, ammunition or magazines are on this ${quote ? "quotation" : "invoice"}: link the licence holder (it's checked again when it's paid).</p>` : ""}
        <div class="grid2"><label>Name (company or person) *<input type="text" data-d="CustomerName" value="${esc(d.CustomerName)}" ${ro}></label><label>Attention<input type="text" data-d="Attn" value="${esc(d.Attn)}" ${ro} placeholder="e.g. Marcus Scully, Manager"></label></div>
        <label>Address<textarea data-d="Address" rows="2" ${ro}>${esc(d.Address)}</textarea></label>
        <div class="grid2"><label>Phone<input type="text" data-d="Phone" value="${esc(d.Phone)}" ${ro}></label><label>Email (Xero contact)<input type="text" data-d="Email" value="${esc(d.Email)}" ${ro}></label></div></div>
      <div class="card"><h3>Details</h3>
        ${shopLocs().length > 1 ? `<label>Shop<select data-d="LocRef" ${ro}>${locOptions(d.LocRef || defLoc(), { shopsOnly: true })}</select></label>` : ""}
        <div class="grid2"><label>Date<input type="date" data-d="DocDate" value="${esc(d.DocDate)}" ${ro || (E.isNew ? "" : "disabled")}></label>
          <label>${quote ? "Valid until" : "Due"}<input type="date" data-d="DueDate" value="${esc(d.DueDate)}" ${ro}></label></div>
        <label>Reference / order no<input type="text" data-d="Reference" value="${esc(d.Reference)}" ${ro}></label>
        <div class="gstfree"><label class="chk" style="margin:0"><input type="checkbox" id="dFree" ${isFree(d) ? "checked" : ""} ${ro}> Buyer withholds the GST (GST Act s65A)</label></div>
        <label>Notes (printed)<textarea data-d="Notes" rows="2" ${ro}>${esc(d.Notes)}</textarea></label>
        ${E.isNew ? `<p class="small muted">The number (${esc(nextDocNumber(SHOP.docs, d.Kind, d.DocDate))}) is given when it's saved.</p>` : ""}</div></div>
    <div class="card scancard"><h3>Lines</h3>
      ${locked ? "" : `<div class="scanwrap"><input id="dscan" class="scan" type="search" autocomplete="off" placeholder="${tgt ? `Scan or search an item to include in: ${esc(tgt.desc)}` : "Scan or search an item to add a line…"}"><div id="dsugg" class="sugg" hidden></div></div>
        <div class="bar" style="margin:8px 0 0">${tgt ? `<span class="tag info">Adding included items to line ${E.target + 1}</span><button class="btn sm" type="button" id="dTgtX">Done</button>` : ""}<span class="grow"></span>
          <button class="btn sm" type="button" id="dText">+ Line without an item (e.g. a service)</button></div>`}
      ${E.lines.length ? `<table class="rows cart" style="margin-top:10px"><thead><tr><th>Code</th><th>Description</th><th class="r">Qty</th><th class="r">Unit price incl GST</th><th class="r">Amount</th><th></th></tr></thead><tbody>
        ${E.lines.map((l, i) => `<tr><td class="mono small">${esc(l.barcode || "")}</td>
          <td><input type="text" data-l="${i}" data-f="desc" value="${esc(l.desc)}" ${ro}>${l.taxed === false ? `<span class="tag">no GST</span>` : ""}</td>
          <td class="r"><input class="qty" type="number" min="1" step="1" data-l="${i}" data-f="qty" value="${shNum(l.qty)}" ${ro}></td>
          <td class="r"><input type="text" class="money" data-l="${i}" data-f="price" value="${kina(toT(l.price))}" inputmode="decimal" ${ro}></td>
          <td class="r"><b data-amt="${i}">${K(docLineAmtT(l))}</b></td>
          <td class="nowrap">${locked ? "" : `<button class="btn sm" type="button" data-inc="${i}" title="Add items included in this line's price">+ Includes</button> <button class="btn sm danger" type="button" data-ldel="${i}">✕</button>`}</td></tr>
          ${(l.includes || []).map((x, j) => `<tr class="sub"><td class="mono small">${esc(x.barcode || "")}</td><td class="small">includes: <b>${esc(x.desc)}</b></td>
            <td class="r"><input class="qty" type="number" min="1" step="1" data-l="${i}" data-i="${j}" data-f="iqty" value="${shNum(x.qty)}" ${ro}></td><td colspan="2" class="small muted r">in the price</td>
            <td>${locked ? "" : `<button class="btn sm danger" type="button" data-idel="${i}/${j}">✕</button>`}</td></tr>`).join("")}`).join("")}
        </tbody></table>` : `<div class="empty">No lines yet.</div>`}
      <div class="totals" style="max-width:360px;margin:12px 0 0 auto" id="dTot"></div></div>`;
  const dirty = () => { S.dirty = true; const b = $("#saveBtn"); if (b) b.hidden = false; };
  const totals = () => { const t = docTotals(E.lines, SHOP_CFG.GST_RATE, isFree(d));
    $("#dTot").innerHTML = `<div class="row"><span>Sub total</span><span>${K(t.totalT)}</span></div><div class="row muted"><span>${Math.round(SHOP_CFG.GST_RATE * 100)}% GST (inclusive)</span><span>${K(t.gstT)}</span></div>
      <div class="row grand"><span>${quote ? "Total" : "Invoice total"}</span><span>${K(t.totalT)}</span></div>
      ${isFree(d) ? `<div class="row"><span>Less GST withheld (s65A)</span><span>-${K(t.withheldT)}</span></div><div class="row grand"><span>Amount payable</span><span>${K(t.dueT)}</span></div>` : ""}`; };
  totals();
  $$("[data-d]").forEach(el => el.oninput = () => { d[el.dataset.d] = el.value; dirty(); });
  if ($("#dFree")) $("#dFree").onchange = e => { d.GstFree = e.target.checked ? "Yes" : ""; dirty(); pageDoc(); };
  $$("[data-l]").forEach(el => el.oninput = () => {
    const l = E.lines[+el.dataset.l], f = el.dataset.f;
    if (f === "desc") l.desc = el.value;
    if (f === "qty") l.qty = Math.max(1, Math.round(shNum(el.value)) || 1);
    if (f === "price") l.price = Math.max(0, toT(el.value)) / 100;
    if (f === "iqty") l.includes[+el.dataset.i].qty = Math.max(1, Math.round(shNum(el.value)) || 1);
    const a = $(`[data-amt="${el.dataset.l}"]`); if (a) a.textContent = K(docLineAmtT(l));
    totals(); dirty();
  });
  $$("[data-ldel]").forEach(b => b.onclick = () => { E.lines.splice(+b.dataset.ldel, 1); E.target = null; dirty(); pageDoc(); });
  $$("[data-idel]").forEach(b => b.onclick = () => { const [i, j] = b.dataset.idel.split("/").map(Number); E.lines[i].includes.splice(j, 1); dirty(); pageDoc(); });
  $$("[data-inc]").forEach(b => b.onclick = () => { E.target = +b.dataset.inc; pageDoc(); $("#dscan")?.focus(); });
  if ($("#dTgtX")) $("#dTgtX").onclick = () => { E.target = null; pageDoc(); };
  if ($("#dText")) $("#dText").onclick = () => { E.lines.push({ item: "", barcode: "", desc: "", qty: 1, price: 0, taxed: true, includes: [] }); dirty(); pageDoc(); const ins = $$("[data-f=desc]"); ins[ins.length - 1]?.focus(); };
  if ($("#dscan")) wireItemSearch($("#dscan"), $("#dsugg"), it => {
    if (tgt) (tgt.includes ||= []).push({ item: it.ClientRef, barcode: it.Barcode, desc: it.Title, qty: 1 });
    else E.lines.push({ item: it.ClientRef, barcode: it.Barcode, desc: it.Title, qty: 1, price: shNum(it.Sell), taxed: it.TaxCode !== "N-T", includes: [] });
    dirty(); pageDoc(); $("#dscan")?.focus();
  });
  const dh = $("#dh");
  if (dh) dh.oninput = () => {
    const q = dh.value.trim().toLowerCase().replace(/\s+/g, "");
    const hits = !q ? [] : D.holders.filter(x => [fullName(x), personName(x), x.LicenceNo, x.Phone, x.CompanyRegNo].some(v => String(v || "").toLowerCase().replace(/\s+/g, "").includes(q))).slice(0, 8);
    $("#dhr").innerHTML = hits.map(x => `<button type="button" class="pick" data-h="${esc(x.ClientRef)}"><b>${esc(fullName(x))}</b><span class="small muted"> · ${esc(x.LicenceNo || "no licence no")}${x.Phone ? " · " + esc(x.Phone) : ""}</span></button>`).join("") || (q ? `<div class="small muted">No holder matches.</div>` : "");
    $$("#dhr [data-h]").forEach(b => b.onclick = () => {
      const x = holder(b.dataset.h);
      Object.assign(d, { HolderRef: x.ClientRef, LicenceNo: x.LicenceNo ? String(x.LicenceNo) : "", CustomerName: fullName(x), Attn: isCompany(x) ? [personName(x), x.RepRole].filter(Boolean).join(", ") : d.Attn,
        Address: x.Address || d.Address, Phone: x.Phone || d.Phone, Email: x.Email || d.Email });
      dirty(); pageDoc();
    });
  };
  if ($("#dhx")) $("#dhx").onclick = e => { e.preventDefault(); d.HolderRef = ""; d.LicenceNo = ""; dirty(); pageDoc(); };
  $("#saveBtn").onclick = saveEditedDoc;
  if (E.isNew) return;
  const needSaved = () => { if (S.dirty) { toast("Save the changes first"); return false; } return true; };
  $("#dPrint").onclick = () => { if (needSaved()) printDoc(docDocument(SHOP.docs.find(x => x.ClientRef === d.ClientRef) || d)); };
  $("#dCopy").onclick = () => {
    const kind = quote ? "Quote" : "Invoice", nd = blankDoc(kind);
    for (const k of ["CustomerName", "Attn", "Address", "Phone", "Email", "HolderRef", "LicenceNo", "Notes", "LocRef", "GstFree"]) nd[k] = d[k] || nd[k] || "";
    SHOP.edit = { key: "new-" + kind, isNew: true, d: nd, lines: JSON.parse(JSON.stringify(E.lines)), target: null };
    S.dirty = false; SHOP.keepEdit = true; location.hash = "#/shop/doc/new-" + kind;
  };
  if ($("#dStop")) $("#dStop").onclick = async () => {
    if (!needSaved()) return;
    if (!await ask(quote ? `Mark quotation ${d.Title} as declined?` : `Cancel invoice ${d.Title}? It stays on record as cancelled and won't be sent to Xero.`, { title: quote ? "Declined" : "Cancel invoice", yes: quote ? "Declined" : "Cancel invoice", no: "Back", danger: true })) return;
    await saveDoc(d.ClientRef, { DocStatus: quote ? "Declined" : "Cancelled" }, `${kindName(d)} ${d.Title} ${quote ? "declined" : "cancelled"}`);
    S.dirty = false; pageShop();
  };
  if ($("#dConvert")) $("#dConvert").onclick = async () => {
    if (!needSaved()) return;
    const ref = newRef(), no = nextDocNumber(SHOP.docs, "Invoice", today());
    const fields = { ...docFields({ ...d, Kind: "Invoice", DocDate: today(), DueDate: addDays(today(), SHOP_CFG.INVOICE_DUE_DAYS), DocStatus: "Unpaid", FromRef: d.ClientRef, FromNo: d.Title, Title: no }, E.lines), ClientRef: ref };
    await saveDoc(ref, fields, `Invoice ${no} from quotation ${d.Title}`);
    await saveDoc(d.ClientRef, { DocStatus: "Invoiced", InvoiceRef: ref, InvoiceNo: no }, `Quotation ${d.Title} invoiced`);
    toast(`Invoice ${no} made from quotation ${d.Title}`); S.dirty = false; location.hash = "#/shop/doc/" + encodeURIComponent(ref);
  };
  if ($("#dPay")) $("#dPay").onclick = async () => { if (needSaved()) payInvoice(SHOP.docs.find(x => x.ClientRef === d.ClientRef) || d); };
}
/* the SharePoint row for a quotation / invoice */
function docFields(d, lines) {
  const t = docTotals(lines, SHOP_CFG.GST_RATE, isFree(d));
  return { Title: d.Title, Kind: d.Kind, GstFree: isFree(d) ? "Yes" : "", DocDate: d.DocDate, DueDate: d.DueDate || "", CustomerName: String(d.CustomerName || "").trim(), Attn: d.Attn || "", Address: d.Address || "",
    Phone: d.Phone || "", Email: String(d.Email || "").trim(), HolderRef: d.HolderRef || "", LicenceNo: d.LicenceNo || "", Reference: d.Reference || "", Notes: d.Notes || "", LocRef: d.LocRef || defLoc(),
    Lines: JSON.stringify(lines.map(l => ({ item: l.item || "", barcode: l.barcode || "", desc: String(l.desc || "").trim(), qty: shNum(l.qty), price: toT(l.price) / 100, taxed: l.taxed !== false,
      includes: (l.includes || []).map(x => ({ item: x.item, barcode: x.barcode, desc: x.desc, qty: shNum(x.qty) })) }))),
    Total: t.totalT / 100, GST: t.gstT / 100, DocStatus: d.DocStatus, FromRef: d.FromRef || "", FromNo: d.FromNo || "", PreparedBy: d.PreparedBy || me() };
}
async function saveDoc(ref, fields, label) {
  shopMerge(LISTS.quotes, ref, fields);
  await enqueue({ kind: "upsert", list: LISTS.quotes, ref, label, fields });
  return SHOP.docs.find(x => x.ClientRef === ref);
}
async function saveEditedDoc() {
  const E = SHOP.edit, d = E.d;
  if (!String(d.CustomerName || "").trim()) return toast("Enter the customer's name");
  if (!E.lines.length) return toast("Add at least one line");
  if (E.lines.some(l => !String(l.desc || "").trim())) return toast("Every line needs a description");
  const ref = E.isNew ? newRef() : d.ClientRef;
  const fields = { ...docFields({ ...d, Title: d.Title || nextDocNumber(SHOP.docs, d.Kind, d.DocDate) }, E.lines), ClientRef: ref };
  if (!E.isNew) { delete fields.DocStatus; delete fields.PreparedBy; }
  await saveDoc(ref, fields, `${d.Kind === "Quote" ? "Quotation" : "Invoice"} ${fields.Title}`);
  toast(`${d.Kind === "Quote" ? "Quotation" : "Invoice"} ${fields.Title} saved`);
  SHOP.edit = null; S.dirty = false;
  if (E.isNew) location.hash = "#/shop/doc/" + encodeURIComponent(ref); else pageShop();
}
/* An invoice into the till: the same lines (and included items) at the invoice's prices. A firearm becomes one line each, for its serial no. */
function payInvoice(d) {
  const c = emptyCart();
  const push = (it, l) => { const n = l.qty; if (l.control === "Firearm" && n > 1) for (let k = 0; k < n; k++) c.lines.push({ ...l, key: newRef().slice(0, 10), qty: 1 }); else c.lines.push({ ...l, key: newRef().slice(0, 10) }); };
  for (const l of docLines(d)) {
    const it = l.item ? SHOP.byRef.get(l.item) : null;
    push(it, { item: l.item || "", barcode: l.barcode || "", desc: l.desc, dept: it?.Department || "", priceT: toT(l.price), qty: shNum(l.qty), discT: 0, taxed: l.taxed !== false,
      control: it ? controlOf(it) : "None", service: !it || isService(it), cost: shNum(it?.Cost), serial: "", ptbNo: "", ptbDate: "", inv: true });
    for (const x of l.includes || []) {
      const xi = SHOP.byRef.get(x.item);
      push(xi, { item: x.item || "", barcode: x.barcode || "", desc: x.desc, dept: xi?.Department || "", priceT: 0, qty: shNum(x.qty) * shNum(l.qty), discT: 0, taxed: l.taxed !== false,
        control: xi ? controlOf(xi) : "None", service: !xi || isService(xi), cost: shNum(xi?.Cost), serial: "", ptbNo: "", ptbDate: "", inv: true, pkg: true });
    }
  }
  Object.assign(c, { holderRef: d.HolderRef || "", custName: d.CustomerName || "", custPhone: d.Phone || "", invRef: d.ClientRef, invNo: d.Title, gstFree: isFree(d) });
  const go = () => { SHOP.cart = c; saveCart(); S.dirty = false; location.hash = "#/shop"; };
  if (cart().lines.length) ask("The till already has a sale on it. Replace it with this invoice?", { title: "Take payment", yes: "Replace" }).then(ok => ok && go()); else go();
}

/* ---------------- printed quotation / invoice (A4, ZD's own layout) ---------------- */
const DOC_CSS = `@page{size:A4;margin:14mm}body{margin:0;font:12px/1.45 "Segoe UI",Arial,sans-serif;color:#000}table{width:100%;border-collapse:collapse}
  .lh{display:flex;justify-content:space-between;align-items:flex-start}.nm{font-size:24px;font-weight:800}.legal{color:#666;font-size:14px}.ct td{padding:0 4px;font-weight:700;font-size:12px}
  .addr{border-bottom:2px solid #000;padding:6px 0 4px;margin:6px 0 14px;font-size:11.5px;color:#444}.to td{vertical-align:top;padding:1px 4px}.ti{text-align:center;text-decoration:underline;font-size:14px;margin:16px 0 10px}
  .ln th,.ln td{border:1px solid #777;padding:5px 7px;vertical-align:top}.ln th{background:#f0f0f0;font-weight:600}.r{text-align:right}.inc{margin-top:4px;color:#222}
  .tot{width:42%;margin:0 0 0 auto}.tot td{border:1px solid #777;padding:5px 7px}.tot .g td{font-weight:800}
  .terms{margin-top:18px}.terms td{padding:2px 6px 2px 0;vertical-align:top}.terms td:first-child{width:150px}.sig{margin-top:28px}.sig .line{width:220px;border-bottom:1px solid #000;height:46px}
  .paid{display:inline-block;border:2px solid #090;color:#090;font-weight:800;padding:4px 12px;margin-top:10px;transform:rotate(-3deg)}.ft{margin-top:24px;font-size:10.5px;color:#444}`;
function docDocument(d) {
  const C = SHOP_CFG, quote = d.Kind === "Quote", paid = d.DocStatus === "Paid", lines = docLines(d), free = isFree(d), t = docTotals(lines, C.GST_RATE, free);
  const anyCtl = lines.some(l => [l.item, ...(l.includes || []).map(i => i.item)].some(r => r && controlOf(SHOP.byRef.get(r) || {}) !== "None"));
  const heading = quote ? `Quotation No. ${esc(d.Title)}` : `${paid ? "TAX INVOICE" : "PROFORMA INVOICE"} No. ${esc(d.Title)}`;
  const bank = [["Bank", shopText("BANK_NAME")], ["Account No.", shopText("BANK_ACCOUNT")], ["BSB No.", shopText("BANK_BSB")], ["Account Name", shopText("BANK_ACCOUNT_NAME")]].filter(x => x[1]);
  const terms = quote ? [["Delivery", shopText("DELIVERY")], ["Terms of Payment", shopText("PAYMENT_TERMS")], ["Delivery Lead Time", shopText("LEAD_TIME")],
      ["Valid For", d.DueDate ? `${Math.max(0, daysBetween(d.DocDate, d.DueDate))} Days (until ${fmtDate(d.DueDate)})` : ""], ["Subject to", anyCtl ? shopText("SUBJECT_TO") : ""]].filter(x => x[1])
    : [["Terms of Payment", shopText("PAYMENT_TERMS")], ["Due", d.DueDate ? fmtDate(d.DueDate) : ""]].filter(x => x[1] && !paid);
  const tr = (rows, cls) => rows.length ? `<table class="${cls}">${rows.map(([a, b]) => `<tr><td>${esc(a)}</td><td>:&nbsp; ${esc(b)}</td></tr>`).join("")}</table>` : "";
  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc((quote ? "Quotation " : "Invoice ") + d.Title)}</title><style>${DOC_CSS}</style></head><body>
    <div class="lh"><div><div class="nm">${esc(C.NAME)}</div>${C.LEGAL ? `<div class="legal">${esc(C.LEGAL)}</div>` : ""}</div>
      <table class="ct" style="width:auto">${C.PHONE ? `<tr><td>T:</td><td>${esc(C.PHONE)}</td></tr>` : ""}${C.EMAIL ? `<tr><td>E:</td><td>${esc(C.EMAIL)}</td></tr>` : ""}</table></div>
    <div class="addr">${esc(locOf(d.LocRef)?.Address ? String(locOf(d.LocRef).Address).replace(/\r?\n/g, ", ") : C.ADDRESS)}${C.TIN ? ` &nbsp;·&nbsp; TIN ${esc(C.TIN)}` : ""}${C.GST_NO ? ` &nbsp;·&nbsp; GST ${esc(C.GST_NO)}` : ""}</div>
    <table class="to"><tr><td style="width:55px">To:</td><td><b>${esc(d.CustomerName)}</b>${d.Address ? "<br>" + esc(d.Address).replace(/\n/g, "<br>") : ""}</td><td style="width:220px">Date: ${esc(fmtDate(d.DocDate))}</td></tr>
      ${d.Attn ? `<tr><td>Attn.:</td><td>${esc(d.Attn)}</td><td>${d.Phone ? "Tel: " + esc(d.Phone) : ""}</td></tr>` : d.Phone ? `<tr><td></td><td></td><td>Tel: ${esc(d.Phone)}</td></tr>` : ""}
      ${d.LicenceNo ? `<tr><td></td><td>Firearms licence no ${esc(d.LicenceNo)}</td><td></td></tr>` : ""}
      ${d.Reference || d.FromNo ? `<tr><td></td><td></td><td>${d.Reference ? "Ref: " + esc(d.Reference) : ""}${d.FromNo ? `${d.Reference ? "<br>" : ""}Quotation ${esc(d.FromNo)}` : ""}</td></tr>` : ""}</table>
    <div class="ti">${heading}</div>
    <table class="ln"><thead><tr><th style="width:28px"></th><th style="width:110px">Code</th><th>Description</th><th style="width:44px">Qty.</th><th style="width:95px" class="r">Unit Price</th><th style="width:105px" class="r">Amount Total</th></tr></thead><tbody>
      ${lines.map((l, i) => `<tr><td>${i + 1}.</td><td>${esc(l.barcode || "")}</td><td>${esc(l.desc)}${l.taxed === false ? " <i>(no GST)</i>" : ""}
          ${l.includes?.length ? `<div class="inc">Includes:<br>${l.includes.map(x => `${shNum(x.qty) * shNum(l.qty)} x ${esc(x.desc)}`).join("<br>")}</div>` : ""}</td>
        <td class="r">${shNum(l.qty)}</td><td class="r">${kina(toT(l.price))}</td><td class="r">${kina(docLineAmtT(l))}</td></tr>`).join("")}</tbody></table>
    <table class="tot"><tr><td>Sub Total</td><td class="r">${kina(t.totalT)}</td></tr><tr><td>${Math.round(C.GST_RATE * 100)}% GST</td><td class="r">(Inclusive) ${kina(t.gstT)}</td></tr>
      <tr class="g"><td>${quote ? "Total" : "Invoice Total"}</td><td class="r">K${kina(t.totalT)}</td></tr>
      ${free ? `<tr><td>Less: GST withheld under Section 65A</td><td class="r">(${kina(t.withheldT)})</td></tr><tr class="g"><td>Amount payable to ${esc(C.NAME)}</td><td class="r">K${kina(t.dueT)}</td></tr>` : ""}</table>
    ${paid ? `<div class="paid">PAID ${esc(fmtDate(d.PaidDate))}${d.SaleNo ? " · RECEIPT " + esc(d.SaleNo) : ""}</div>` : ""}
    ${d.Notes ? `<p style="margin-top:14px">${esc(d.Notes).replace(/\n/g, "<br>")}</p>` : ""}
    ${terms.length ? `<div class="terms"><b>${quote ? "TERMS &amp; CONDITIONS:" : "PAYMENT:"}</b>${tr(terms, "")}</div>` : ""}
    ${bank.length && !paid ? `<div class="terms"><b>Bank Details:</b>${tr(bank, "")}</div>` : ""}
    <div class="sig">For &amp; on behalf of<br>${esc(String(C.NAME).toUpperCase())}<div class="line"></div>${esc(staffName(d.PreparedBy))}<br>${esc(shopText("SIGN_TITLE"))}</div>
    <div class="ft">Prices include GST at ${Math.round(C.GST_RATE * 100)}%.${free ? ` <b>${esc(C.S65A_NOTE)}.</b>` : ""}</div></body></html>`;
}

/* =====================================================================
   XERO EXPORT (Admin): invoices + each day's till takings -> draft invoices
   ===================================================================== */
function pageXero() {
  const X = SHOP_CFG.XERO;
  if (!SHOP.xfrom) { const t = today(); SHOP.xfrom = t.slice(0, 8) + "01"; SHOP.xto = t; }
  const inR = dt => dt >= SHOP.xfrom && dt <= SHOP.xto;
  const invs = SHOP.docs.filter(d => d.Kind === "Invoice" && d.DocStatus !== "Cancelled" && inR(d.DocDate) && (SHOP.xshow || !d.XeroExported))
    .sort((a, b) => String(a.DocDate).localeCompare(String(b.DocDate)) || String(a.Title).localeCompare(String(b.Title), undefined, { numeric: true }));
  // one draft per shop per day
  const many = shopLocs().length > 1, dl = defLoc();
  const keys = [...new Set(SHOP.sales.filter(s => inR(s.SaleDate) && !s.SourceRef && s.SaleStatus !== "Voided").map(s => `${s.SaleDate}|${s.LocRef || dl}`))].sort();
  if (!SHOP.xmode) { try { SHOP.xmode = localStorage.getItem("zdXeroTill2") || ""; } catch {} SHOP.xmode ||= X.TILL_DETAIL || "Receipt"; }
  const byReceipt = SHOP.xmode === "Receipt", detail = SHOP.xmode !== "Department";
  const dayRow = (date, loc) => SHOP.docs.find(x => x.Kind === "TillDay" && x.DocDate === date && (x.LocRef || dl) === loc);
  const days = keys.map(k => { const [date, loc] = k.split("|"), lo = locOf(loc);
      return { key: k, date, loc, name: many ? lo?.Title || "" : "", code: String(lo?.LocCode || "").toUpperCase(), lines: tillDayLines(SHOP.sales, date, loc, dl), detail: detail ? tillDayDetail(SHOP.sales, date, loc, dl) : null, receipts: byReceipt, done: dayRow(date, loc)?.XeroExported || "" }; })
    .filter(x => x.lines.length && (SHOP.xshow || !x.done));
  const optFor = loc => locOf(loc)?.XeroOption || locName(loc);
  SHOP.xsel ||= {};
  const sel = (k, done) => SHOP.xsel[k] ?? !done;          // ticked unless already exported
  $("#shopBody").innerHTML = `<div class="bar"><label style="margin:0">From<input type="date" id="xf" value="${esc(SHOP.xfrom)}"></label><label style="margin:0">To<input type="date" id="xt" value="${esc(SHOP.xto)}"></label>
      <label class="chk" style="margin:0;align-self:flex-end"><input type="checkbox" id="xs" ${SHOP.xshow ? "checked" : ""}> Show ones already exported</label><label style="margin:0">Till takings<select id="xm">${[["Receipt", "One invoice per receipt (customer as the contact)"], ["Detail", "One invoice per day, line by line"], ["Department", "One invoice per day, by department"]]
        .map(([v, n]) => `<option value="${v}" ${SHOP.xmode === v ? "selected" : ""}>${n}</option>`).join("")}</select></label><span class="grow"></span>
      <button class="btn primary" type="button" id="xGo">Download for Xero</button></div>
    <div class="banner info">Makes a CSV that Xero imports as <b>draft</b> invoices, as PSP HUB does. In Xero: <b>Sales → Invoices → Import</b>, choose the file, and when asked how amounts are entered choose
      <b>${X.AMOUNTS === "Exclusive" ? "Tax exclusive" : "Tax inclusive"}</b>. Check the drafts in Xero, then approve them. ${byReceipt ? `Each till receipt goes as its own invoice: the customer (with their licence no, or <b>${esc(X.CASH_CONTACT)}</b> if not named) is the contact,
      the receipt no is the invoice no and POS-date-shop code the reference, with a line for each item (code, serial and PTB, discount, s65A GST withheld, how it was paid, department). A refund goes as a credit note` : `Each day's till takings go as one invoice to <b>${esc(X.CASH_CONTACT)}</b>
      (POS-date-shop code, one per shop), ${detail ? "with a line for every item sold or refunded (receipt no and time, item and code, serial and PTB, discount, customer and licence, s65A GST withheld, how it was paid)" : "with one line per department"}`}; dates are ${esc(X.DATE_FORMAT || "DD/MM/YYYY")}; sales that paid an invoice are left out of it, because the invoice itself goes. Account code <b>${esc(X.ACCOUNT_CODE)}</b>, tax types "${esc(X.TAX_GST)}" / "${esc(X.TAX_NONE)}"${X.TRACKING_NAME ? `, tracking category "<b>${esc(X.TRACKING_NAME)}</b>" with each shop's option (${shopLocs().map(l => esc(optFor(l.ClientRef))).join(", ") || "add the shops under Locations"}) - these must already exist in Xero` : ""} (ZD_SHOP.XERO in zd-config.js).</div>
    <div class="card"><h3>Invoices</h3>${invs.length ? `<table class="rows"><thead><tr><th></th><th>Invoice</th><th>Date</th>${many ? "<th>Shop</th>" : ""}<th>Customer</th><th>Status</th><th class="r">Total</th><th>Exported</th></tr></thead><tbody>
      ${invs.map(d => `<tr><td><input type="checkbox" data-x="i:${esc(d.ClientRef)}" ${sel("i:" + d.ClientRef, d.XeroExported) ? "checked" : ""}></td>
        <td class="mono"><a href="#/shop/doc/${encodeURIComponent(d.ClientRef)}">${esc(d.Title)}</a></td><td>${esc(fmtDate(d.DocDate))}</td>${many ? `<td>${esc(locName(d.LocRef))}</td>` : ""}<td>${esc(d.CustomerName)}</td><td>${esc(docState(d))}</td>
        <td class="r">${K(toT(d.Total))}</td><td>${d.XeroExported ? esc(fmtDate(d.XeroExported)) : ""}</td></tr>`).join("")}</tbody></table>` : `<div class="empty">No invoices to export in these dates.</div>`}</div>
    <div class="card"><h3>Till takings ${byReceipt ? "(one draft invoice per receipt)" : "(one draft invoice per day)"}</h3>${days.length ? `<table class="rows"><thead><tr><th></th><th>Day</th>${many ? "<th>Shop</th>" : ""}<th>${detail ? "Lines" : "Departments"}</th><th class="r">Takings</th><th>Exported</th></tr></thead><tbody>
      ${days.map(x => `<tr><td><input type="checkbox" data-x="d:${esc(x.key)}" ${sel("d:" + x.key, x.done) ? "checked" : ""}></td><td>${esc(fmtDate(x.date))} <span class="small muted mono">POS-${x.date.replace(/-/g, "")}${x.code ? "-" + esc(x.code) : ""}</span></td>${many ? `<td>${esc(x.name)}</td>` : ""}
        <td class="small">${detail ? `${x.detail.length} line${x.detail.length === 1 ? "" : "s"} from ${new Set(x.detail.map(r => r.receipt)).size} receipt${new Set(x.detail.map(r => r.receipt)).size === 1 ? "" : "s"} · ` : ""}${x.lines.map(r => `${esc(r.dept)}${r.taxed ? "" : " (no GST)"} ${K(r.amountT)}`).join(" · ")}</td><td class="r">${K(x.lines.reduce((a, r) => a + r.amountT, 0))}</td><td>${x.done ? esc(fmtDate(x.done)) : ""}</td></tr>`).join("")}</tbody></table>`
      : `<div class="empty">No till takings to export in these dates.</div>`}</div>`;
  $("#xf").onchange = e => { SHOP.xfrom = e.target.value || SHOP.xfrom; pageXero(); };
  $("#xt").onchange = e => { SHOP.xto = e.target.value || SHOP.xto; pageXero(); };
  $("#xm").onchange = e => { SHOP.xmode = e.target.value; try { localStorage.setItem("zdXeroTill2", SHOP.xmode); } catch {} pageXero(); };
  $("#xs").onchange = e => { SHOP.xshow = e.target.checked; SHOP.xsel = {}; pageXero(); };
  $$("[data-x]").forEach(cb => cb.onchange = () => { SHOP.xsel[cb.dataset.x] = cb.checked; });
  $("#xGo").onclick = async () => {
    const pick = $$("[data-x]").filter(cb => cb.checked).map(cb => cb.dataset.x);
    const pi = invs.filter(d => pick.includes("i:" + d.ClientRef)), pd = days.filter(x => pick.includes("d:" + x.key));
    if (!pi.length && !pd.length) return toast("Nothing ticked to export");
    const unpaid = pi.filter(d => d.DocStatus !== "Paid").length;
    if (unpaid && !await ask(`${unpaid} of the invoices ${unpaid === 1 ? "isn't" : "aren't"} paid yet (proforma). Export ${unpaid === 1 ? "it" : "them"} to Xero too?`, { title: "Unpaid invoices", yes: "Export them too" })) return;
    const csv = xeroCsv(xeroRows(pi, pd, SHOP_CFG, optFor)), a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv" })); a.download = `ZD Xero draft invoices ${SHOP.xfrom} to ${SHOP.xto}.csv`;
    document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    for (const d of pi) await saveDoc(d.ClientRef, { XeroExported: today() }, `Invoice ${d.Title} exported to Xero`);
    for (const x of pd) { const tot = x.lines.reduce((s, r) => s + r.amountT, 0), gst = x.lines.reduce((s, r) => s + gstT(r.amountT, r.taxed, SHOP_CFG.GST_RATE), 0);
      await saveDoc("tillday" + x.date.replace(/-/g, "") + (x.loc === dl ? "" : String(x.loc).slice(0, 8)), { Title: `POS-${x.date.replace(/-/g, "")}${x.code ? "-" + x.code : ""}`, Kind: "TillDay", DocDate: x.date, LocRef: x.loc, Total: tot / 100, GST: gst / 100, XeroExported: today(), DocStatus: "Exported" }, `Till takings ${x.date} exported to Xero`); }
    logActivity("Shop Xero export", null, null, `${pi.length} invoice${pi.length === 1 ? "" : "s"}${pi.length ? " (" + pi.map(d => d.Title).join(", ") + ")" : ""}, ${pd.length} day${pd.length === 1 ? "" : "s"} of till takings`);
    SHOP.xsel = {}; toast(`Downloaded: ${pi.length} invoice${pi.length === 1 ? "" : "s"} and ${pd.length} day${pd.length === 1 ? "" : "s"} of till takings - import it into Xero`); pageXero();
  };
}

/* =====================================================================
   LOCATIONS (Admin): the shops and warehouses
   ===================================================================== */
function pageLocations() {
  const rows = [...SHOP.locs].sort(locSort), units = l => SHOP.items.reduce((a, it) => a + Math.max(0, onHand(it, l.ClientRef)), 0);
  $("#shopBody").innerHTML = `<div class="bar"><span class="muted">Shops have tills and sell; warehouses only hold stock (receive, transfer, count). The first shop in the list is the main one: anything recorded before locations were set up counts there.</span>
      <span class="grow"></span><button class="btn primary" type="button" id="newLoc">+ New location</button></div>
    <div class="card rowlist">${rows.length ? `<table class="rows"><thead><tr><th>Order</th><th>Name</th><th>Code</th><th>Type</th><th>Address</th><th>Phone</th><th>Xero option</th><th class="r">Units in stock</th><th></th></tr></thead><tbody>
      ${rows.map(l => `<tr class="go" data-l="${esc(l.ClientRef)}"><td>${shNum(l.SortOrder)}</td><td><b>${esc(l.Title)}</b>${l.ClientRef === defLoc() ? ` <span class="tag info">main shop</span>` : ""}</td><td class="mono">${esc(l.LocCode || "")}</td>
        <td>${esc(l.LocType || "Shop")}</td><td class="small">${esc(String(l.Address || "").replace(/\r?\n/g, ", "))}</td><td>${esc(l.Phone || "")}</td><td>${l.LocType === "Warehouse" ? "" : esc(l.XeroOption || l.Title)}</td>
        <td class="r">${units(l)}</td><td>${l.Active === "No" ? `<span class="tag">not in use</span>` : ""}${l._pending ? ` <span class="tag info">waiting to send</span>` : ""}</td></tr>`).join("")}</tbody></table>`
      : `<div class="empty">No locations yet. Add the shop that holds today's stock first (e.g. Gordons), then the other shops and the warehouses.</div>`}</div>`;
  $("#newLoc").onclick = () => locDialog(null);
  $$("tr[data-l]").forEach(tr => tr.onclick = () => locDialog(SHOP.locs.find(l => l.ClientRef === tr.dataset.l)));
}
function locDialog(l) {
  const isNew = !l; l = l || { LocType: "Shop", Active: "Yes", SortOrder: (SHOP.locs.length + 1) * 10 };
  openDialog({ title: isNew ? "New location" : l.Title, save: "Save",
    body: `<div class="grid2"><label>Name *<input type="text" name="Title" value="${esc(l.Title || "")}" required placeholder="e.g. Gordons"></label>
        <label>Short code (on till-takings numbers)<input type="text" name="LocCode" value="${esc(l.LocCode || "")}" maxlength="5" pattern="[A-Za-z0-9]{1,5}" placeholder="e.g. GOR"></label></div>
      <div class="grid3"><label>Type<select name="LocType"><option ${l.LocType !== "Warehouse" ? "selected" : ""}>Shop</option><option ${l.LocType === "Warehouse" ? "selected" : ""}>Warehouse</option></select></label>
        <label>Order in lists<input name="SortOrder" type="number" step="1" value="${shNum(l.SortOrder)}"></label>
        <label>In use<select name="Active"><option value="Yes">Yes</option><option value="No" ${l.Active === "No" ? "selected" : ""}>No</option></select></label></div>
      <label>Address (printed on this shop's receipts and documents)<textarea name="Address" rows="2">${esc(l.Address || "")}</textarea></label>
      <div class="grid2"><label>Phone<input type="text" name="Phone" value="${esc(l.Phone || "")}"></label>
        <label>Xero tracking option (shops)<input type="text" name="XeroOption" value="${esc(l.XeroOption || "")}" placeholder="the name, if blank"></label></div>`,
    onSubmit: async f => {
      if (SHOP.missing.includes(LISTS.locations)) { toast(`The ${LISTS.locations} list isn't set up - run the set-up script`); return false; }
      if (!isNew && f.Active === "No" && SHOP.items.some(it => onHand(it, l.ClientRef) > 0) && !await ask(`${l.Title} still has stock on the records. Take it out of use anyway? (Transfer the stock out first.)`, { yes: "Take out of use", danger: true })) return false;
      const ref = l.ClientRef || newRef(), fields = { Title: f.Title, LocCode: String(f.LocCode || "").toUpperCase(), LocType: f.LocType, SortOrder: shNum(f.SortOrder), Active: f.Active,
        Address: f.Address, Phone: f.Phone, XeroOption: f.XeroOption, ClientRef: ref };
      shopMerge(LISTS.locations, ref, fields); shopIndex();
      await enqueue({ kind: "upsert", list: LISTS.locations, ref, label: `Location · ${f.Title}`, fields });
      pageShop();
    } });
}

/* =====================================================================
   TRANSFERS - a docket from one location to another
   Send: "Transfer out" at the sending location; the stock is in transit.
   Receive: "Transfer in" at the receiving location, for what arrived.
   A firearm goes as one line each, with its serial number.
   ===================================================================== */
const TR_FILTERS = [["transit", "In transit"], ["done", "Received"], ["all", "All"]];
const TR_TAG = { "In transit": "warn", Received: "ok", "Received short": "bad", Cancelled: "" };
const trUnits = d => docLines(d).reduce((a, l) => a + shNum(l.qty), 0);
function pageTransfers() {
  const q = SHOP.tq.trim().toLowerCase();
  const base = SHOP.docs.filter(d => d.Kind === "Transfer" && (!q || [d.Title, locName(d.FromLoc), locName(d.ToLoc), d.Lines, d.Notes].some(v => String(v || "").toLowerCase().includes(q))));
  const pass = (d, f) => f === "all" || (f === "transit" ? d.DocStatus === "In transit" : String(d.DocStatus).startsWith("Received"));
  const rows = base.filter(d => pass(d, SHOP.tfilter)).sort((a, b) => String(b.DocDate).localeCompare(String(a.DocDate)) || String(b.Title).localeCompare(String(a.Title), undefined, { numeric: true }));
  $("#shopBody").innerHTML = `<div class="bar"><input type="search" id="tq" placeholder="Number, location, item, serial…" value="${esc(SHOP.tq)}" style="max-width:300px"><span class="grow"></span>
      <a class="btn primary" href="#/shop/transfer/new">+ New transfer</a></div>
    <div class="chips" style="margin-bottom:12px">${TR_FILTERS.map(([f, t]) => `<button class="chip ${SHOP.tfilter === f ? "on" : ""}" data-tf="${f}">${t} <span class="muted">${base.filter(d => pass(d, f)).length}</span></button>`).join("")}</div>
    <div class="card rowlist">${rows.length ? `<table class="rows"><thead><tr><th>Number</th><th>Sent</th><th>From</th><th>To</th><th class="r">Units</th><th>Status</th><th>Received</th></tr></thead><tbody>
      ${rows.map(d => `<tr class="go" data-t="${esc(d.ClientRef)}"><td class="mono"><b>${esc(d.Title)}</b></td><td>${esc(fmtDate(d.DocDate))}</td><td>${esc(locName(d.FromLoc))}</td><td>${esc(locName(d.ToLoc))}</td>
        <td class="r">${trUnits(d)}</td><td><span class="tag ${TR_TAG[d.DocStatus] || ""}">${esc(d.DocStatus)}</span>${d._pending ? ` <span class="tag info">waiting to send</span>` : ""}</td>
        <td>${d.ReceivedDate ? `${esc(fmtDate(d.ReceivedDate))} <span class="small muted">${esc(staffName(d.ReceivedBy))}</span>` : ""}</td></tr>`).join("")}</tbody></table>`
      : `<div class="empty">${SHOP.docs.some(d => d.Kind === "Transfer") ? "Nothing matches." : "No transfers yet."}</div>`}</div>`;
  $("#tq").oninput = e => { SHOP.tq = e.target.value; const pos = e.target.selectionStart; pageTransfers(); const n = $("#tq"); n.focus(); n.setSelectionRange(pos, pos); };
  $$("[data-tf]").forEach(b => b.onclick = () => { SHOP.tfilter = b.dataset.tf; pageTransfers(); });
  $$("tr[data-t]").forEach(tr => tr.onclick = () => location.hash = "#/shop/transfer/" + encodeURIComponent(tr.dataset.t));
}
function pageTransfer() {
  if ((S.sub || "new") === "new") return newTransfer();
  const d = SHOP.docs.find(x => x.ClientRef === S.sub && x.Kind === "Transfer");
  if (!d) { $("#shopBody").innerHTML = `<div class="card empty">That transfer isn't here. <a href="#/shop/transfers">Back to transfers</a></div>`; return; }
  const lines = docLines(d), open = d.DocStatus === "In transit";
  $("#shopBody").innerHTML = `<div class="bar"><h2>Transfer ${esc(d.Title)}</h2><span class="tag ${TR_TAG[d.DocStatus] || ""}">${esc(d.DocStatus)}</span><span class="grow"></span>
      <button class="btn" type="button" id="trPrint">Print docket</button>
      ${open && isAdmin() ? `<button class="btn danger" type="button" id="trCancel">Cancel transfer</button>` : ""}</div>
    <div class="card"><div class="grid3"><div><div class="subhead">From</div><b>${esc(locName(d.FromLoc))}</b><div class="small muted">Sent ${esc(fmtDate(d.DocDate))} by ${esc(staffName(d.PreparedBy))}</div></div>
      <div><div class="subhead">To</div><b>${esc(locName(d.ToLoc))}</b>${d.ReceivedDate ? `<div class="small muted">Received ${esc(fmtDate(d.ReceivedDate))} by ${esc(staffName(d.ReceivedBy))}</div>` : ""}</div>
      <div>${d.Notes ? `<div class="subhead">Notes</div>${esc(d.Notes)}` : ""}</div></div></div>
    <div class="card rowlist"><table class="rows"><thead><tr><th>Barcode</th><th>Item</th><th>Serial no</th><th class="r">Sent</th><th class="r">Received</th></tr></thead><tbody>
      ${lines.map((l, i) => `<tr><td class="mono">${esc(l.barcode || "")}</td><td>${esc(l.desc)}</td><td class="mono">${esc(l.serial || "")}</td><td class="r">${shNum(l.qty)}</td>
        <td class="r">${open && canEdit() ? `<input class="qty" type="number" min="0" max="${shNum(l.qty)}" step="1" data-rv="${i}" value="${shNum(l.qty)}">`
          : l.recv != null ? (shNum(l.recv) < shNum(l.qty) ? `<span class="tag bad">${shNum(l.recv)}</span>` : shNum(l.recv)) : ""}</td></tr>`).join("")}</tbody></table></div>
    ${open && canEdit() ? `<div class="bar"><span class="small muted">Count what arrived at ${esc(locName(d.ToLoc))}. Anything short is recorded on the docket as not received.</span><span class="grow"></span>
      <button class="btn primary" type="button" id="trRecv">Receive at ${esc(locName(d.ToLoc))}</button></div>` : ""}`;
  $("#trPrint").onclick = () => printDoc(transferDocket(SHOP.docs.find(x => x.ClientRef === d.ClientRef) || d));
  if ($("#trRecv")) $("#trRecv").onclick = async () => {
    const got = lines.map((l, i) => ({ ...l, recv: Math.min(shNum(l.qty), Math.max(0, Math.round(shNum($(`[data-rv="${i}"]`).value)))) }));
    const short = got.reduce((a, l) => a + shNum(l.qty) - l.recv, 0);
    if (!await ask(`Receive ${got.reduce((a, l) => a + l.recv, 0)} unit(s) into ${locName(d.ToLoc)}?${short ? `\n\n${short} unit(s) short - they'll be recorded as not received.` : ""}`, { title: "Receive transfer", yes: "Receive" })) return;
    await postMoves(got.filter(l => l.recv > 0 && SHOP.byRef.has(l.item)).map(l => ({ it: SHOP.byRef.get(l.item), qty: l.recv, loc: d.ToLoc, type: "Transfer in", serial: l.serial || "" })), d.Title);
    await saveDoc(d.ClientRef, { DocStatus: short ? "Received short" : "Received", ReceivedDate: today(), ReceivedBy: me(), Lines: JSON.stringify(got) }, `Transfer ${d.Title} received`);
    toast(`Transfer ${d.Title} received${short ? ` - ${short} short` : ""}`); pageShop();
  };
  if ($("#trCancel")) $("#trCancel").onclick = async () => {
    if (!await ask(`Cancel transfer ${d.Title}? The stock goes back on the records at ${locName(d.FromLoc)}.`, { title: "Cancel transfer", yes: "Cancel transfer", no: "Back", danger: true })) return;
    await postMoves(lines.filter(l => SHOP.byRef.has(l.item)).map(l => ({ it: SHOP.byRef.get(l.item), qty: shNum(l.qty), loc: d.FromLoc, type: "Transfer cancelled", serial: l.serial || "" })), d.Title);
    await saveDoc(d.ClientRef, { DocStatus: "Cancelled" }, `Transfer ${d.Title} cancelled`);
    pageShop();
  };
}
function newTransfer() {
  const W = locsActive().filter(l => l.LocType === "Warehouse");
  SHOP.tr ||= { from: (W[0] || {}).ClientRef || tillLoc(), to: tillLoc(), lines: [], notes: "" };
  const T = SHOP.tr;
  if (!locOf(T.from)) T.from = defLoc();
  if (locsActive().length < 2) { $("#shopBody").innerHTML = `<div class="card empty">Transfers need at least two locations.${isAdmin() ? ` Add them under <a href="#/shop/locations">Locations</a>.` : ""}</div>`; return; }
  $("#shopBody").innerHTML = `<div class="bar"><h2>New transfer</h2><span class="grow"></span><a class="btn" href="#/shop/transfers">Back to transfers</a></div>
    <div class="card"><div class="grid3"><label>From<select id="trFrom">${locOptions(T.from)}</select></label><label>To<select id="trTo">${locOptions(T.to)}</select></label>
      <label>Notes (driver, vehicle…)<input type="text" id="trNotes" value="${esc(T.notes)}" autocomplete="off"></label></div></div>
    <div class="card scancard"><div class="scanwrap"><input id="trScan" class="scan" type="search" autocomplete="off" placeholder="Scan or search the items to send…"><div id="trSugg" class="sugg" hidden></div></div>
      ${T.lines.length ? `<table class="rows cart" style="margin-top:10px"><thead><tr><th>Item</th><th class="r">At ${esc(locName(T.from))}</th><th class="r">Send</th><th>Serial no</th><th></th></tr></thead><tbody>
        ${T.lines.map((l, i) => { const it = SHOP.byRef.get(l.item) || {}, gun = controlOf(it) === "Firearm";
          return `<tr><td><b>${esc(it.Title || l.desc)}</b> ${tagFor(it)}<div class="small muted">Code <span class="mono">${esc(it.Barcode || "")}</span></div></td><td class="r">${onHand(it, T.from)}</td>
          <td class="r"><input class="qty" type="number" min="1" step="1" value="${l.qty}" data-tq="${i}" ${gun ? "disabled" : ""}></td>
          <td>${gun ? `<input type="text" data-ts="${i}" value="${esc(l.serial || "")}" placeholder="required" autocomplete="off">` : ""}</td><td><button class="btn sm danger" type="button" data-tdel="${i}">✕</button></td></tr>`; }).join("")}</tbody></table>
        <div class="bar" style="margin-top:12px"><span class="grow"></span><button class="btn" type="button" id="trClear">Clear</button>
          <button class="btn primary" type="button" id="trSend">Send ${T.lines.reduce((a, l) => a + l.qty, 0)} unit(s) to ${esc(locName(T.to))}</button></div>`
      : `<p class="small muted" style="margin:8px 0 0">Scan each item being sent; scanning again adds one more. Firearms go one line each, with the serial number.</p>`}</div>`;
  $("#trFrom").onchange = e => { T.from = e.target.value; pageTransfer(); };
  $("#trTo").onchange = e => { T.to = e.target.value; pageTransfer(); };
  $("#trNotes").oninput = e => { T.notes = e.target.value; };
  wireItemSearch($("#trScan"), $("#trSugg"), it => {
    if (isService(it)) return toast(`${it.Title} is a service - it has no stock`);
    const gun = controlOf(it) === "Firearm", l = !gun && T.lines.find(x => x.item === it.ClientRef);
    if (l) l.qty++; else T.lines.push({ item: it.ClientRef, barcode: it.Barcode, desc: it.Title, qty: 1, serial: "" });
    pageTransfer();
    if (gun) { const ins = $$("[data-ts]"); ins[ins.length - 1]?.focus(); } else $("#trScan").focus();
  }, T.from);
  $$("[data-tq]").forEach(i => i.onchange = () => { T.lines[+i.dataset.tq].qty = Math.max(1, Math.round(shNum(i.value))); pageTransfer(); });
  $$("[data-ts]").forEach(i => i.oninput = () => { T.lines[+i.dataset.ts].serial = i.value; });
  $$("[data-tdel]").forEach(b => b.onclick = () => { T.lines.splice(+b.dataset.tdel, 1); pageTransfer(); });
  if ($("#trClear")) $("#trClear").onclick = () => { SHOP.tr = null; pageTransfer(); };
  if ($("#trSend")) $("#trSend").onclick = async () => {
    if (T.from === T.to) return toast("From and To are the same location");
    const noSn = T.lines.filter(l => controlOf(SHOP.byRef.get(l.item) || {}) === "Firearm" && !String(l.serial || "").trim());
    if (noSn.length) return toast(`Enter the serial number of each firearm (${noSn.length} missing)`);
    const want = new Map(); for (const l of T.lines) want.set(l.item, (want.get(l.item) || 0) + l.qty);
    const over = [...want].filter(([r, q]) => q > onHand(SHOP.byRef.get(r), T.from)).map(([r]) => SHOP.byRef.get(r)?.Title);
    if (over.length && !await ask(`The records show less at ${locName(T.from)} than you're sending for: ${over.slice(0, 5).join(", ")}${over.length > 5 ? " …" : ""}. Send anyway?`, { title: "More than on record", yes: "Send anyway" })) return;
    const ref = newRef(), no = nextDocNumber(SHOP.docs, "Transfer", today(), "TR-");
    const lines = T.lines.map(l => ({ item: l.item, barcode: l.barcode, desc: l.desc, qty: l.qty, ...(String(l.serial || "").trim() ? { serial: String(l.serial).trim() } : {}) }));
    await saveDoc(ref, { Title: no, Kind: "Transfer", DocDate: today(), DocStatus: "In transit", FromLoc: T.from, ToLoc: T.to, LocRef: T.from, CustomerName: `${locName(T.from)} → ${locName(T.to)}`,
      Lines: JSON.stringify(lines), Notes: T.notes, Total: 0, GST: 0, PreparedBy: me(), ClientRef: ref }, `Transfer ${no} sent`);
    await postMoves(lines.map(l => ({ it: SHOP.byRef.get(l.item), qty: -l.qty, loc: T.from, type: "Transfer out", serial: l.serial || "" })), no);
    SHOP.tr = null; toast(`Transfer ${no} sent - in transit to ${locName(T.to)}`);
    location.hash = "#/shop/transfer/" + encodeURIComponent(ref);
    setTimeout(() => { const d = SHOP.docs.find(x => x.ClientRef === ref); if (d) printDoc(transferDocket(d)); }, 300);
  };
}
/* The printed docket: travels with the stock and is signed at both ends */
function transferDocket(d) {
  const lines = docLines(d), from = locOf(d.FromLoc) || {}, to = locOf(d.ToLoc) || {}, got = lines.some(l => l.recv != null);
  const adr = l => [l.Title, ...String(l.Address || "").split(/\r?\n/), l.Phone ? "Phone " + l.Phone : ""].filter(Boolean).map(esc).join("<br>");
  return `<!doctype html><html><head><meta charset="utf-8"><title>Transfer ${esc(d.Title)}</title><style>${DOC_CSS} .two td{vertical-align:top;width:50%;padding:6px 8px;border:1px solid #777} .sigs{display:flex;gap:30px;margin-top:40px}.sigs div{flex:1;border-top:1px solid #000;padding-top:4px}</style></head><body>
    <div class="lh"><div><div class="nm">${esc(SHOP_CFG.NAME)}</div>${SHOP_CFG.LEGAL ? `<div class="legal">${esc(SHOP_CFG.LEGAL)}</div>` : ""}</div><div style="text-align:right"><b>STOCK TRANSFER</b><br>No. ${esc(d.Title)}<br>Date ${esc(fmtDate(d.DocDate))}</div></div>
    <div class="addr"></div>
    <table class="two"><tr><td><b>From</b><br>${adr(from)}</td><td><b>To</b><br>${adr(to)}</td></tr></table>
    ${d.Notes ? `<p>${esc(d.Notes)}</p>` : ""}
    <table class="ln" style="margin-top:12px"><thead><tr><th style="width:28px"></th><th style="width:120px">Code</th><th>Description</th><th style="width:130px">Serial no</th><th style="width:60px" class="r">Sent</th><th style="width:75px" class="r">Received</th></tr></thead><tbody>
      ${lines.map((l, i) => `<tr><td>${i + 1}.</td><td>${esc(l.barcode || "")}</td><td>${esc(l.desc)}</td><td>${esc(l.serial || "")}</td><td class="r">${shNum(l.qty)}</td><td class="r">${l.recv != null ? shNum(l.recv) : ""}</td></tr>`).join("")}
      <tr><td></td><td></td><td><b>Total units</b></td><td></td><td class="r"><b>${trUnits(d)}</b></td><td class="r">${got ? `<b>${lines.reduce((a, l) => a + shNum(l.recv), 0)}</b>` : ""}</td></tr></tbody></table>
    <div class="sigs"><div>Sent by: ${esc(staffName(d.PreparedBy))}</div><div>Carried by</div><div>Received by${d.ReceivedBy ? ": " + esc(staffName(d.ReceivedBy)) : ""}</div></div></body></html>`;
}

/* =====================================================================
   GOODS RECEIVED - one numbered note (GRN) per delivery from a supplier
   Saving it puts the stock on at the location it arrived at ("Receive"
   movements, with the GRN number as their reference). Firearms are one
   line each, with the serial number. Costs are seen and set by Admin.
   Kept in ZD_Quotes with Kind "GRN": CustomerName = supplier,
   Reference = supplier's invoice / docket no, LocRef = received at,
   Total = cost excl GST.
   ===================================================================== */
const GRN_KEY = () => storeKey("zd-grn-draft");
function grnDraft() {
  if (!SHOP.grn) { try { SHOP.grn = JSON.parse(localStorage.getItem(GRN_KEY()) || "null"); } catch {}
    SHOP.grn ||= { loc: SHOP.iloc || tillLoc(), date: today(), supplier: "", invNo: "", notes: "", updCost: true, lines: [] }; }
  return SHOP.grn;
}
const saveGrnDraft = () => { try { localStorage.setItem(GRN_KEY(), JSON.stringify(SHOP.grn)); } catch {} };
const grnLinesCostT = lines => lines.reduce((a, l) => a + Math.round(toT(l.cost) * shNum(l.qty)), 0);
const grnUnits = lines => lines.reduce((a, l) => a + shNum(l.qty), 0);
const grnSuppliers = () => [...new Set(SHOP.docs.filter(d => d.Kind === "GRN").map(d => String(d.CustomerName || "").trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b));
const GRN_TAG = { Received: "ok", Cancelled: "" };
function pageGrn() { if (S.sub === "new") return newGrn(); if (S.sub) return viewGrn(S.sub); listGrn(); }

function listGrn() {
  const admin = isAdmin();
  if (!SHOP.gfrom) { SHOP.gfrom = addDays(today(), -30); SHOP.gto = today(); }
  const q = SHOP.gq.trim().toLowerCase();
  const rows = SHOP.docs.filter(d => d.Kind === "GRN" && d.DocDate >= SHOP.gfrom && d.DocDate <= SHOP.gto && atLoc(d, SHOP.iloc)
      && (!q || [d.Title, d.CustomerName, d.Reference, d.Lines, d.Notes].some(v => String(v || "").toLowerCase().includes(q))))
    .sort((a, b) => String(b.DocDate).localeCompare(String(a.DocDate)) || String(b.Title).localeCompare(String(a.Title), undefined, { numeric: true }));
  const draft = SHOP.grn || (() => { try { return JSON.parse(localStorage.getItem(GRN_KEY()) || "null"); } catch { return null; } })();
  $("#shopBody").innerHTML = `<div class="bar"><label style="margin:0">From<input type="date" id="gf" value="${esc(SHOP.gfrom)}"></label><label style="margin:0">To<input type="date" id="gt" value="${esc(SHOP.gto)}"></label>
      <select id="gl" style="max-width:200px;align-self:flex-end">${locOptions(SHOP.iloc, { all: "All locations" })}</select>
      <input type="search" id="gq" placeholder="GRN no, supplier, invoice no, item, serial…" value="${esc(SHOP.gq)}" style="max-width:300px;align-self:flex-end"><span class="grow"></span>
      <button class="btn" type="button" id="gCsv">Download CSV</button><a class="btn primary" href="#/shop/grn/new">${draft?.lines?.length ? "Continue booking in" : "+ Book in a delivery"}</a></div>
    <div class="card rowlist">${rows.length ? `<table class="rows"><thead><tr><th>GRN no</th><th>Received</th><th>Supplier</th><th>Supplier invoice</th><th>Received at</th><th class="r">Units</th>${admin ? `<th class="r">Cost excl GST</th>` : ""}<th>By</th><th></th></tr></thead><tbody>
      ${rows.map(d => { const ls = docLines(d); return `<tr class="go" data-g="${esc(d.ClientRef)}"><td class="mono"><b>${esc(d.Title)}</b></td><td>${esc(fmtDate(d.DocDate))}</td><td>${esc(d.CustomerName)}</td>
        <td>${esc(d.Reference || "")}</td><td>${esc(locName(d.LocRef))}</td><td class="r">${grnUnits(ls)}</td>${admin ? `<td class="r">${K(toT(d.Total))}</td>` : ""}<td>${esc(staffName(d.ReceivedBy || d.PreparedBy))}</td>
        <td>${d.DocStatus === "Cancelled" ? `<span class="tag">cancelled</span>` : ""}${d._pending ? ` <span class="tag info">waiting to send</span>` : ""}</td></tr>`; }).join("")}</tbody></table>`
      : `<div class="empty">${SHOP.docs.some(d => d.Kind === "GRN") ? "No goods received in these dates." : "No deliveries booked in yet."}</div>`}</div>`;
  $("#gf").onchange = e => { SHOP.gfrom = e.target.value || SHOP.gfrom; listGrn(); };
  $("#gt").onchange = e => { SHOP.gto = e.target.value || SHOP.gto; listGrn(); };
  $("#gl").onchange = e => { SHOP.iloc = e.target.value; listGrn(); };
  $("#gq").oninput = e => { SHOP.gq = e.target.value; const pos = e.target.selectionStart; listGrn(); const n = $("#gq"); n.focus(); n.setSelectionRange(pos, pos); };
  $$("tr[data-g]").forEach(tr => tr.onclick = () => location.hash = "#/shop/grn/" + encodeURIComponent(tr.dataset.g));
  $("#gCsv").onclick = () => downloadCsv(`Goods received ${SHOP.gfrom} to ${SHOP.gto}.csv`,
    ["GRN no", "Date received", "Received at", "Supplier", "Supplier invoice", "Status", "Code", "Item", "Serial no", "Qty", ...(admin ? ["Cost each excl GST", "Amount excl GST"] : []), "Received by"],
    rows.flatMap(d => docLines(d).map(l => [d.Title, d.DocDate, locName(d.LocRef), d.CustomerName, d.Reference || "", d.DocStatus, l.barcode || "", l.desc, l.serial || "", shNum(l.qty),
      ...(admin ? [kina(toT(l.cost)), kina(Math.round(toT(l.cost) * shNum(l.qty)))] : []), staffName(d.ReceivedBy || d.PreparedBy)])));
}

function newGrn() {
  const G = grnDraft(), admin = isAdmin();
  if (!locOf(G.loc)) G.loc = defLoc();
  if (!locsActive().length) { $("#shopBody").innerHTML = `<div class="card empty">Add the shop's locations first${admin ? ` (<a href="#/shop/locations">Locations</a>)` : ""}.</div>`; return; }
  const nextNo = nextDocNumber(SHOP.docs, "GRN", G.date || today(), "GRN-");
  $("#shopBody").innerHTML = `<div class="bar"><h2>Book in a delivery</h2><span class="muted">will be ${esc(nextNo)}</span><span class="grow"></span><a class="btn" href="#/shop/grn">Back to goods received</a></div>
    <div class="card"><div class="grid2"><label>Supplier *<input type="text" id="gSup" list="gSupList" value="${esc(G.supplier)}" autocomplete="off" placeholder="e.g. Outdoor Outfitters"></label>
        <label>Supplier's invoice / delivery docket no<input type="text" id="gInv" value="${esc(G.invNo)}" autocomplete="off"></label></div>
      <datalist id="gSupList">${grnSuppliers().map(x => `<option value="${esc(x)}">`).join("")}</datalist>
      <div class="grid3"><label>Received at<select id="gLoc">${locOptions(G.loc)}</select></label><label>Date received<input type="date" id="gDate" value="${esc(G.date)}" max="${today()}"></label>
        <label>Notes<input type="text" id="gNotes" value="${esc(G.notes)}" autocomplete="off" placeholder="e.g. 2 cartons, 1 damaged"></label></div></div>
    <div class="card scancard"><div class="bar" style="margin:0 0 8px"><h3 style="margin:0">Items received</h3><span class="grow"></span>${admin ? `<button class="btn sm" type="button" id="gNewItem">+ New item (not in the list yet)</button>` : ""}</div>
      <div class="scanwrap"><input id="gScan" class="scan" type="search" autocomplete="off" placeholder="Scan or search each item received…"><div id="gSugg" class="sugg" hidden></div></div>
      ${G.lines.length ? `<table class="rows cart" style="margin-top:10px"><thead><tr><th>Item</th><th class="r">On hand at ${esc(locName(G.loc))}</th><th class="r">Received</th>${admin ? `<th class="r">Cost each excl GST (K)</th><th class="r">Amount</th>` : ""}<th>Serial no</th><th></th></tr></thead><tbody>
        ${G.lines.map((l, i) => { const it = SHOP.byRef.get(l.item) || {}, gun = controlOf(it) === "Firearm";
          return `<tr><td><b>${esc(it.Title || l.desc)}</b> ${tagFor(it)}<div class="small muted">Code <span class="mono">${esc(it.Barcode || l.barcode || "")}</span></div></td><td class="r">${onHand(it, G.loc)}</td>
          <td class="r">${gun ? `<span class="fixedqty">1</span>` : `<input class="qty" type="number" min="1" step="1" value="${shNum(l.qty)}" data-gq="${i}">`}</td>
          ${admin ? `<td class="r"><input type="text" class="money" value="${kina(toT(l.cost))}" data-gc="${i}" inputmode="decimal"></td><td class="r" data-ga="${i}">${K(Math.round(toT(l.cost) * shNum(l.qty)))}</td>` : ""}
          <td>${gun ? `<input type="text" data-gs="${i}" value="${esc(l.serial || "")}" placeholder="required" autocomplete="off">` : ""}</td>
          <td><button class="btn sm danger" type="button" data-gd="${i}">✕</button></td></tr>`; }).join("")}</tbody></table>
        <div class="bar" style="margin-top:12px"><span><b>${grnUnits(G.lines)}</b> unit(s)${admin ? ` · cost excl GST <b id="gTot">${K(grnLinesCostT(G.lines))}</b>` : ""}</span><span class="grow"></span>
          ${admin ? `<label class="chk" style="margin:0"><input type="checkbox" id="gUpd" ${G.updCost ? "checked" : ""}> Update each item's cost to the cost here</label>` : ""}
          <button class="btn" type="button" id="gClear">Clear</button><button class="btn primary" type="button" id="gSave">Save and add ${grnUnits(G.lines)} to stock at ${esc(locName(G.loc))}</button></div>`
      : `<p class="small muted" style="margin:8px 0 0">Scan each item off the delivery; scanning again adds one more. Firearms go one line each, with the serial number. What's typed here is kept on this computer until it's saved.</p>`}</div>`;
  const keep = () => saveGrnDraft();
  $("#gSup").oninput = e => { G.supplier = e.target.value; keep(); };
  $("#gInv").oninput = e => { G.invNo = e.target.value; keep(); };
  $("#gNotes").oninput = e => { G.notes = e.target.value; keep(); };
  $("#gDate").onchange = e => { G.date = e.target.value || today(); keep(); newGrn(); };
  $("#gLoc").onchange = e => { G.loc = e.target.value; keep(); newGrn(); };
  if ($("#gNewItem")) $("#gNewItem").onclick = () => itemDialog(null);
  wireItemSearch($("#gScan"), $("#gSugg"), it => {
    if (isService(it)) return toast(`${it.Title} is a service - it has no stock`);
    const gun = controlOf(it) === "Firearm", l = !gun && G.lines.find(x => x.item === it.ClientRef);
    if (l) l.qty++; else G.lines.push({ item: it.ClientRef, barcode: it.Barcode, desc: it.Title, qty: 1, cost: shNum(it.Cost), serial: "" });
    keep(); newGrn();
    if (gun) { const ins = $$("[data-gs]"); ins[ins.length - 1]?.focus(); } else $("#gScan").focus();
  }, G.loc);
  $$("[data-gq]").forEach(i => i.onchange = () => { G.lines[+i.dataset.gq].qty = Math.max(1, Math.round(shNum(i.value))); keep(); newGrn(); });
  $$("[data-gc]").forEach(i => i.oninput = () => {
    const l = G.lines[+i.dataset.gc]; l.cost = Math.max(0, toT(i.value)) / 100; keep();
    $(`[data-ga="${i.dataset.gc}"]`).textContent = K(Math.round(toT(l.cost) * shNum(l.qty))); if ($("#gTot")) $("#gTot").textContent = K(grnLinesCostT(G.lines));
  });
  $$("[data-gs]").forEach(i => i.oninput = () => { G.lines[+i.dataset.gs].serial = i.value; keep(); });
  $$("[data-gd]").forEach(b => b.onclick = () => { G.lines.splice(+b.dataset.gd, 1); keep(); newGrn(); });
  if ($("#gUpd")) $("#gUpd").onchange = e => { G.updCost = e.target.checked; keep(); };
  if ($("#gClear")) $("#gClear").onclick = async () => { if (await ask("Clear this delivery? Nothing has been saved yet.", { yes: "Clear", danger: true })) { SHOP.grn = null; localStorage.removeItem(GRN_KEY()); newGrn(); } };
  if ($("#gSave")) $("#gSave").onclick = () => saveGrn();
}
async function saveGrn() {
  const G = grnDraft(), admin = isAdmin(), sup = String(G.supplier || "").trim(), inv = String(G.invNo || "").trim();
  if (!sup) { toast("Enter the supplier"); $("#gSup")?.focus(); return; }
  if (!G.lines.length) return toast("Scan the items received first");
  const noSn = G.lines.filter(l => controlOf(SHOP.byRef.get(l.item) || {}) === "Firearm" && !String(l.serial || "").trim());
  if (noSn.length) return toast(`Enter the serial number of each firearm (${noSn.length} missing)`);
  const sns = G.lines.map(l => String(l.serial || "").trim().toUpperCase().replace(/[\s\-./]+/g, "")).filter(Boolean);
  if (new Set(sns).size !== sns.length) return toast("A serial number is entered twice");
  const dup = inv && SHOP.docs.find(d => d.Kind === "GRN" && d.DocStatus !== "Cancelled" && String(d.CustomerName || "").trim().toLowerCase() === sup.toLowerCase() && String(d.Reference || "").trim().toLowerCase() === inv.toLowerCase());
  if (dup && !await ask(`${sup} invoice ${inv} was already booked in on ${dup.Title} (${fmtDate(dup.DocDate)}). Book it in again?`, { title: "Already received?", yes: "Book in again", danger: true })) return;
  if (!inv && !await ask("No supplier invoice or docket number. Save anyway?", { yes: "Save anyway" })) return;
  const ref = newRef(), date = G.date || today(), no = nextDocNumber(SHOP.docs, "GRN", date, "GRN-");
  const lines = G.lines.map(l => ({ item: l.item, barcode: l.barcode, desc: l.desc, qty: shNum(l.qty), cost: Math.round(toT(l.cost)) / 100, ...(String(l.serial || "").trim() ? { serial: String(l.serial).trim() } : {}) }));
  await saveDoc(ref, { Title: no, Kind: "GRN", DocDate: date, DocStatus: "Received", LocRef: G.loc, CustomerName: sup, Reference: inv, Notes: G.notes || "", Lines: JSON.stringify(lines),
    Total: grnLinesCostT(lines) / 100, GST: 0, PreparedBy: me(), ReceivedBy: me(), ReceivedDate: today(), ClientRef: ref }, `Goods received ${no} · ${sup}`);
  await postMoves(lines.map(l => ({ it: SHOP.byRef.get(l.item), qty: l.qty, loc: G.loc, type: "Receive", cost: l.cost, serial: l.serial || "" })).filter(m => m.it), `${no} · ${sup}${inv ? " inv " + inv : ""}`);
  if (admin && G.updCost) for (const l of lines) {
    const it = SHOP.byRef.get(l.item); if (!it || toT(it.Cost) === toT(l.cost)) continue;
    const fields = { Cost: l.cost }; shopMerge(LISTS.items, it.ClientRef, fields);
    await enqueue({ kind: "upsert", list: LISTS.items, ref: it.ClientRef, label: `Item cost · ${it.Title}`, fields });
  }
  shopIndex(); SHOP.grn = null; localStorage.removeItem(GRN_KEY());
  toast(`${no} saved - ${grnUnits(lines)} unit(s) added to stock at ${locName(G.loc)}`);
  location.hash = "#/shop/grn/" + encodeURIComponent(ref);
}
function viewGrn(ref) {
  const d = SHOP.docs.find(x => x.ClientRef === ref && x.Kind === "GRN"), admin = isAdmin();
  if (!d) { $("#shopBody").innerHTML = `<div class="card empty">That goods received note isn't here. <a href="#/shop/grn">Back to goods received</a></div>`; return; }
  const ls = docLines(d);
  $("#shopBody").innerHTML = `<div class="bar"><h2>Goods received ${esc(d.Title)}</h2><span class="tag ${GRN_TAG[d.DocStatus] || ""}">${esc(d.DocStatus)}</span><span class="grow"></span>
      <a class="btn" href="#/shop/grn">Back</a><button class="btn" type="button" id="gLabels">Labels for this delivery</button><button class="btn" type="button" id="gPrint">Print</button>${admin && d.DocStatus === "Received" ? `<button class="btn danger" type="button" id="gCancel">Cancel GRN</button>` : ""}</div>
    <div class="card"><div class="grid3"><div><div class="subhead">Supplier</div><b>${esc(d.CustomerName)}</b>${d.Reference ? `<div>Invoice / docket <b>${esc(d.Reference)}</b></div>` : ""}</div>
      <div><div class="subhead">Received at</div><b>${esc(locName(d.LocRef))}</b><div class="small muted">${esc(fmtDate(d.DocDate))} · booked in by ${esc(staffName(d.ReceivedBy || d.PreparedBy))}</div></div>
      <div>${d.Notes ? `<div class="subhead">Notes</div>${esc(d.Notes)}` : ""}</div></div></div>
    <div class="card rowlist"><table class="rows"><thead><tr><th>Code</th><th>Item</th><th>Serial no</th><th class="r">Qty</th>${admin ? `<th class="r">Cost each excl GST</th><th class="r">Amount</th>` : ""}</tr></thead><tbody>
      ${ls.map(l => `<tr><td class="mono">${esc(l.barcode || "")}</td><td>${esc(l.desc)}</td><td class="mono">${esc(l.serial || "")}</td><td class="r">${shNum(l.qty)}</td>
        ${admin ? `<td class="r">${K(toT(l.cost))}</td><td class="r">${K(Math.round(toT(l.cost) * shNum(l.qty)))}</td>` : ""}</tr>`).join("")}
      <tr><td></td><td><b>Total</b></td><td></td><td class="r"><b>${grnUnits(ls)}</b></td>${admin ? `<td></td><td class="r"><b>${K(toT(d.Total))}</b></td>` : ""}</tr></tbody></table></div>`;
  $("#gPrint").onclick = () => printDoc(grnDocument(d, admin));
  $("#gLabels").onclick = () => { labelsAdd(ls.map(l => ({ item: l.item, qty: shNum(l.qty) }))); location.hash = "#/shop/labels"; };
  if ($("#gCancel")) $("#gCancel").onclick = async () => {
    if (!await ask(`Cancel ${d.Title}? The ${grnUnits(ls)} unit(s) come off the stock at ${locName(d.LocRef)} again. Use this only for a delivery booked in by mistake.`, { title: "Cancel goods received", yes: "Cancel GRN", no: "Back", danger: true })) return;
    await postMoves(ls.filter(l => SHOP.byRef.has(l.item)).map(l => ({ it: SHOP.byRef.get(l.item), qty: -shNum(l.qty), loc: d.LocRef, type: "Receive cancelled", cost: l.cost, serial: l.serial || "" })), d.Title);
    await saveDoc(d.ClientRef, { DocStatus: "Cancelled" }, `Goods received ${d.Title} cancelled`);
    toast(`${d.Title} cancelled`); pageShop();
  };
}
/* The printed goods received note: signed by whoever received and checked the delivery. Costs only on an Admin's print. */
function grnDocument(d, withCost) {
  const ls = docLines(d), lo = locOf(d.LocRef) || {};
  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(d.Title)}</title><style>${DOC_CSS} .two td{vertical-align:top;width:50%;padding:6px 8px;border:1px solid #777} .sigs{display:flex;gap:30px;margin-top:40px}.sigs div{flex:1;border-top:1px solid #000;padding-top:4px}</style></head><body>
    <div class="lh"><div><div class="nm">${esc(SHOP_CFG.NAME)}</div>${SHOP_CFG.LEGAL ? `<div class="legal">${esc(SHOP_CFG.LEGAL)}</div>` : ""}</div>
      <div style="text-align:right"><b>GOODS RECEIVED NOTE</b><br>No. ${esc(d.Title)}<br>Date received ${esc(fmtDate(d.DocDate))}${d.DocStatus === "Cancelled" ? "<br><b>CANCELLED</b>" : ""}</div></div>
    <div class="addr"></div>
    <table class="two"><tr><td><b>Supplier</b><br>${esc(d.CustomerName)}${d.Reference ? `<br>Invoice / docket no ${esc(d.Reference)}` : ""}</td>
      <td><b>Received at</b><br>${[lo.Title, ...String(lo.Address || "").split(/\r?\n/)].filter(Boolean).map(esc).join("<br>")}</td></tr></table>
    ${d.Notes ? `<p>${esc(d.Notes)}</p>` : ""}
    <table class="ln" style="margin-top:12px"><thead><tr><th style="width:28px"></th><th style="width:120px">Code</th><th>Description</th><th style="width:130px">Serial no</th><th style="width:55px" class="r">Qty</th>
      ${withCost ? `<th style="width:95px" class="r">Cost each</th><th style="width:105px" class="r">Amount</th>` : ""}</tr></thead><tbody>
      ${ls.map((l, i) => `<tr><td>${i + 1}.</td><td>${esc(l.barcode || "")}</td><td>${esc(l.desc)}</td><td>${esc(l.serial || "")}</td><td class="r">${shNum(l.qty)}</td>
        ${withCost ? `<td class="r">${kina(toT(l.cost))}</td><td class="r">${kina(Math.round(toT(l.cost) * shNum(l.qty)))}</td>` : ""}</tr>`).join("")}
      <tr><td></td><td></td><td><b>Total units</b></td><td></td><td class="r"><b>${grnUnits(ls)}</b></td>${withCost ? `<td></td><td class="r"><b>${kina(toT(d.Total))}</b></td>` : ""}</tr></tbody></table>
    ${withCost ? `<div class="ft">Costs exclude GST.</div>` : ""}
    <div class="sigs"><div>Received by: ${esc(staffName(d.ReceivedBy || d.PreparedBy))}</div><div>Checked by</div><div>Date</div></div></body></html>`;
}

/* =====================================================================
   LABELS - product barcode labels on plain A4 paper (or label sheets)
   Each label: the barcode, its number, the description and the price
   ("K88.00 inc Tax"), like ZD's own shelf labels. 13-digit retail
   barcodes (and 12-digit UPC) print as EAN-13, anything else (ZD's own
   short codes such as 12 or PTHPC008) as Code 128. The list is kept on
   this computer until it's printed or cleared.
   ===================================================================== */
/* EAN-13: the check digit, and the 95 modules (1 = bar) */
function eanCheck(d12) { let s = 0; for (let i = 0; i < 12; i++) s += +d12[i] * (i % 2 ? 3 : 1); return String((10 - s % 10) % 10); }
const EAN_L = ["0001101", "0011001", "0010011", "0111101", "0100011", "0110001", "0101111", "0111011", "0110111", "0001011"];
const EAN_G = EAN_L.map(c => [...c].reverse().map(b => b === "1" ? "0" : "1").join(""));
const EAN_R = EAN_L.map(c => [...c].map(b => b === "1" ? "0" : "1").join(""));
const EAN_PARITY = ["LLLLLL", "LLGLGG", "LLGGLG", "LLGGGL", "LGLLGG", "LGGLLG", "LGGGLL", "LGLGLG", "LGLGGL", "LGGLGL"];
function ean13Modules(code) {
  const d = String(code), p = EAN_PARITY[+d[0]];
  let m = "101";
  for (let i = 1; i <= 6; i++) m += (p[i - 1] === "L" ? EAN_L : EAN_G)[+d[i]];
  m += "01010";
  for (let i = 7; i <= 12; i++) m += EAN_R[+d[i]];
  return m + "101";
}
/* How a barcode prints: { kind, modules ("1"/"0" string), text (under the bars) } */
function labelBarcode(raw) {
  const s = String(raw ?? "").trim().replace(/\s+/g, "");
  let d = /^\d+$/.test(s) ? s : "";
  if (d.length === 12 && eanCheck("0" + d.slice(0, 11)) === d[11]) d = "0" + d;         // UPC-A
  if (d.length === 13 && eanCheck(d.slice(0, 12)) === d[12])
    return { kind: "EAN-13", modules: ean13Modules(d), text: `${d[0]} ${d.slice(1, 7)} ${d.slice(7)}`, guards: true };
  if (!s) return null;
  const widths = typeof ZDCard === "object" ? ZDCard.code128(s) : [];
  let m = "", bar = true; for (const w of widths) { m += (bar ? "1" : "0").repeat(w); bar = !bar; }
  return { kind: "Code 128", modules: m, text: s, guards: false };
}
/* The bars as SVG, one unit per module, with quiet zones */
function barcodeSvg(bc, heightMm, widthMm) {
  const q = 10, n = bc.modules.length + q * 2;
  let x = q, rects = "";
  for (let i = 0; i < bc.modules.length;) {
    if (bc.modules[i] === "1") { let j = i; while (bc.modules[j] === "1") j++; rects += `<rect x="${q + i}" y="0" width="${j - i}" height="100"/>`; i = j; } else i++;
  }
  return `<svg class="bars" viewBox="0 0 ${n} 100" preserveAspectRatio="none" style="width:${widthMm}mm;height:${heightMm}mm" shape-rendering="crispEdges">${rects}</svg>`;
}
const LABEL_LAYOUTS = {
  "24": { name: "3 across, 24 per page (63.5 × 33.9 mm) - ZD's usual", cols: 3, rows: 8, w: 63.5, h: 33.9, top: 12.9, left: 7.2, gapX: 2.5, gapY: 0, font: 0.82 },
  "2": { name: "2 across, 14 per page (99 × 38 mm) - large", cols: 2, rows: 7, w: 99.1, h: 38.1, top: 15.15, left: 4.65, gapX: 2.5, gapY: 0, font: 1 },
  "3": { name: "3 across, 21 per page (63.5 × 38 mm)", cols: 3, rows: 7, w: 63.5, h: 38.1, top: 15.15, left: 7.2, gapX: 2.5, gapY: 0, font: 0.85 },
  "3s": { name: "3 across, 30 per page (63.5 × 27 mm) - small", cols: 3, rows: 10, w: 63.5, h: 27, top: 13.5, left: 7.2, gapX: 2.5, gapY: 0, font: 0.75 }
};
const LBL_KEY = () => storeKey("zd-labels");
function labelState() {
  if (!SHOP.labels) { try { SHOP.labels = JSON.parse(localStorage.getItem(LBL_KEY()) || "null"); } catch {}
    SHOP.labels ||= { lines: [], layout: "24", price: true, cut: true, skip: 0 }; }
  return SHOP.labels;
}
const saveLabels = () => { try { localStorage.setItem(LBL_KEY(), JSON.stringify(SHOP.labels)); } catch {} };
function labelsAdd(list) {
  const L = labelState();
  for (const x of list) { if (!x.item || !(x.qty > 0)) continue; const l = L.lines.find(y => y.item === x.item); if (l) l.qty += x.qty; else L.lines.push({ item: x.item, qty: x.qty }); }
  saveLabels(); toast(`${list.reduce((a, x) => a + (x.qty || 0), 0)} label(s) added`);
}
const priceLabel = it => `K${kina(toT(it.Sell))}${it.TaxCode === "N-T" ? "" : " inc Tax"}`;
function labelHtml(it, f) {
  const bc = labelBarcode(it.Barcode), barW = Math.min(f.w - 7, bc ? (bc.modules.length + 20) * 0.75 : 0);
  return `<div class="lbl">${bc ? barcodeSvg(bc, f.h * (f.rows > 7 ? 0.3 : 0.36), barW) : `<div class="nobc">no barcode</div>`}
    <div class="num" style="width:${barW}mm;padding-left:${bc ? (barW * 10 / (bc.modules.length + 20)).toFixed(2) : 0}mm">${esc(bc ? bc.text : "")}</div>
    <div class="desc">${esc(it.Title)}</div>${f.price ? `<div class="price">${esc(priceLabel(it))}</div>` : ""}</div>`;
}
/* The pages: one label per unit, laid out in rows; "skip" leaves used spaces on a part-used label sheet */
function labelsDocument(L) {
  const lay = LABEL_LAYOUTS[L.layout] || LABEL_LAYOUTS["24"], per = lay.cols * lay.rows, f = { ...lay, price: L.price };
  const cells = [...Array(Math.max(0, Math.min(per - 1, Math.round(shNum(L.skip))))).fill(null)];
  for (const l of L.lines) { const it = SHOP.byRef.get(l.item); if (it) for (let k = 0; k < l.qty; k++) cells.push(it); }
  const pages = []; for (let i = 0; i < cells.length; i += per) pages.push(cells.slice(i, i + per));
  const fs = lay.font;
  return `<!doctype html><html><head><meta charset="utf-8"><title>Product labels</title><style>
    @page{size:A4;margin:0}*{box-sizing:border-box}body{margin:0;font-family:Arial,Helvetica,sans-serif;color:#000}
    .sheet{width:210mm;height:297mm;padding:${lay.top}mm 0 0 ${lay.left}mm;display:grid;grid-template-columns:repeat(${lay.cols},${lay.w}mm);grid-auto-rows:${lay.h}mm;column-gap:${lay.gapX}mm;row-gap:${lay.gapY}mm;page-break-after:always;overflow:hidden}
    .sheet:last-child{page-break-after:auto}
    .cell{position:relative;overflow:hidden;padding:2.8mm 3.5mm 2mm;${L.cut ? "outline:0.2mm dashed #bbb;outline-offset:-0.1mm;" : ""}}
    .bars{display:block;fill:#000}.num{font-size:${(7 * fs).toFixed(1)}pt;letter-spacing:.3px;margin-top:.4mm;white-space:nowrap}
    .desc{font-size:${(9 * fs).toFixed(1)}pt;margin-top:1.6mm;line-height:1.15;max-height:2.3em;overflow:hidden}
    .price{position:absolute;right:3.5mm;bottom:2.4mm;font-weight:700;font-size:${(12 * fs).toFixed(1)}pt}
    .nobc{font-size:8pt;color:#888;height:8mm}
  </style></head><body>${pages.map(p => `<div class="sheet">${p.map(it => `<div class="cell">${it ? labelHtml(it, f) : ""}</div>`).join("")}</div>`).join("")}</body></html>`;
}
function pageLabels() {
  const L = labelState(), lay = LABEL_LAYOUTS[L.layout] || LABEL_LAYOUTS["24"];
  const total = L.lines.reduce((a, l) => a + l.qty, 0), per = lay.cols * lay.rows, sheets = Math.ceil((total + shNum(L.skip)) / per);
  const grns = SHOP.docs.filter(d => d.Kind === "GRN" && d.DocStatus !== "Cancelled").sort((a, b) => String(b.DocDate).localeCompare(String(a.DocDate)) || String(b.Title).localeCompare(String(a.Title), undefined, { numeric: true })).slice(0, 30);
  $("#shopBody").innerHTML = `<div class="cols"><div class="card scancard"><h3>Labels to print</h3>
        <div class="scanwrap"><input id="lScan" class="scan" type="search" autocomplete="off" placeholder="Scan or search an item to add its labels…"><div id="lSugg" class="sugg" hidden></div></div>
        ${grns.length ? `<div class="bar" style="margin:10px 0 0"><select id="lGrn" style="max-width:none;flex:1"><option value="">Add one label per unit from a delivery (goods received)…</option>
          ${grns.map(d => `<option value="${esc(d.ClientRef)}">${esc(d.Title)} · ${esc(fmtDate(d.DocDate))} · ${esc(d.CustomerName)} · ${grnUnits(docLines(d))} unit(s)</option>`).join("")}</select></div>` : ""}
        ${L.lines.length ? `<table class="rows cart" style="margin-top:10px"><thead><tr><th>Item</th><th>Barcode</th><th class="r">Price</th><th class="r">Labels</th><th></th></tr></thead><tbody>
          ${L.lines.map((l, i) => { const it = SHOP.byRef.get(l.item); if (!it) return ""; const bc = labelBarcode(it.Barcode);
            return `<tr><td><b>${esc(it.Title)}</b></td><td class="small"><span class="mono">${esc(it.Barcode || "")}</span> <span class="muted">${bc ? bc.kind : "none - no label barcode"}</span></td>
              <td class="r">${esc(priceLabel(it))}</td><td class="r"><input class="qty" type="number" min="1" step="1" value="${l.qty}" data-lq="${i}"></td>
              <td><button class="btn sm danger" type="button" data-ld="${i}">✕</button></td></tr>`; }).join("")}</tbody></table>`
          : `<p class="small muted" style="margin:10px 0 0">Scan or search items to add them (scanning again adds another label), or add a whole delivery. Items also have a <b>Print labels</b> button, and so does each goods received note.</p>`}</div>
      <div class="card"><h3>Paper</h3>
        <label>Layout<select id="lLay">${Object.entries(LABEL_LAYOUTS).map(([k, x]) => `<option value="${k}" ${k === L.layout ? "selected" : ""}>${esc(x.name)}</option>`).join("")}</select></label>
        <label class="chk"><input type="checkbox" id="lPrice" ${L.price ? "checked" : ""}> Show the price</label>
        <label class="chk"><input type="checkbox" id="lCut" ${L.cut ? "checked" : ""}> Print light cutting lines (plain paper)</label>
        <label>Start at label no. (skip the ones already used on a label sheet)<input type="number" id="lSkip" min="1" max="${per}" step="1" value="${shNum(L.skip) + 1}"></label>
        <p class="small muted">In the print window choose <b>A4</b>, <b>Scale 100%</b> (not "Fit to page"), <b>Margins: None</b>, and turn off headers and footers, so the labels line up with a label sheet.</p>
        <div class="bar" style="margin:0"><span><b>${total}</b> label(s) · ${sheets || 0} page(s)</span><span class="grow"></span>
          <button class="btn" type="button" id="lClear" ${L.lines.length ? "" : "disabled"}>Clear</button><button class="btn" type="button" id="lPrev" ${total ? "" : "disabled"}>Preview</button>
          <button class="btn primary" type="button" id="lPrint" ${total ? "" : "disabled"}>Print</button></div></div></div>
    <div id="lView"></div>`;
  wireItemSearch($("#lScan"), $("#lSugg"), it => { labelsAdd([{ item: it.ClientRef, qty: 1 }]); pageLabels(); $("#lScan").focus(); });
  if ($("#lGrn")) $("#lGrn").onchange = e => { const d = SHOP.docs.find(x => x.ClientRef === e.target.value); if (d) { labelsAdd(docLines(d).map(l => ({ item: l.item, qty: shNum(l.qty) }))); pageLabels(); } };
  $$("[data-lq]").forEach(i => i.onchange = () => { L.lines[+i.dataset.lq].qty = Math.max(1, Math.round(shNum(i.value))); saveLabels(); pageLabels(); });
  $$("[data-ld]").forEach(b => b.onclick = () => { L.lines.splice(+b.dataset.ld, 1); saveLabels(); pageLabels(); });
  $("#lLay").onchange = e => { L.layout = e.target.value; saveLabels(); pageLabels(); };
  $("#lPrice").onchange = e => { L.price = e.target.checked; saveLabels(); };
  $("#lCut").onchange = e => { L.cut = e.target.checked; saveLabels(); };
  $("#lSkip").onchange = e => { L.skip = Math.max(0, Math.min(per - 1, Math.round(shNum(e.target.value)) - 1)); saveLabels(); pageLabels(); };
  $("#lClear").onclick = () => { L.lines = []; L.skip = 0; saveLabels(); pageLabels(); };
  $("#lPrev").onclick = () => { $("#lView").innerHTML = `<div class="card"><h3>Preview (first page)</h3><iframe class="lblview" srcdoc="${esc(labelsDocument(L))}"></iframe></div>`; };
  $("#lPrint").onclick = () => printDoc(labelsDocument(L));
}
