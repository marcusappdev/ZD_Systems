// Shop (point of sale): money, GST, stock on hand, licence checks and the MYOB import.
// Run: node --test tests/*.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

// zd-shop.js is a browser script; load it into a sandbox and pick out what we test.
const ctx = vm.createContext({});
vm.runInContext(fs.readFileSync(__dirname + "/../shared/zd-shop.js", "utf8") +
  "\n;Object.assign(this, { toT, kina, K, bcKey, gstT, cartTotals, controlOf, isService, onHandMap, payState, receiptNo, licenceCheck, parseExport, itemFromExport, importPlan, SHOP_CFG, nextDocNumber, docTotals, docLineText, xeroAmounts, xeroRows, xeroCsv, tillDayLines, tillDayDetail, XERO_HEAD, stockMap, inTransitMap, grnLinesCostT, grnUnits });", ctx);
const { toT, kina, K, bcKey, gstT, cartTotals, controlOf, isService, onHandMap, payState, receiptNo, licenceCheck, parseExport, itemFromExport, importPlan,
  nextDocNumber, docTotals, docLineText, xeroAmounts, xeroRows, xeroCsv, tillDayLines, tillDayDetail, XERO_HEAD, stockMap, inTransitMap, grnLinesCostT, grnUnits } = ctx;

test("money is kept in toea and shown as kina", () => {
  assert.equal(toT("1,234.50"), 123450);
  assert.equal(toT(0.1 + 0.2), 30);
  assert.equal(toT("K 22.00"), 2200);
  assert.equal(kina(123450), "1,234.50");
  assert.equal(kina(5), "0.05");
  assert.equal(K(-2200), "-K22.00");
});

test("barcodes match without leading zeros, spaces or case", () => {
  assert.equal(bcKey("   020892200180"), bcKey("20892200180"));
  assert.equal(bcKey(" wb-020 "), "WB-020");
  assert.equal(bcKey("000"), "0");
});

test("GST is the tenth part of a GST-inclusive price (1/11)", () => {
  assert.equal(gstT(18500_00, true), 1681_82);   // K18,500 firearm -> K1,681.82 GST
  assert.equal(gstT(44000, false), 0);            // the refundable bond has no GST
  const t = cartTotals([
    { priceT: 18700, qty: 2, discT: 0, taxed: true },
    { priceT: 44000, qty: 1, discT: 0, taxed: false },
    { priceT: 2200, qty: 3, discT: 600, taxed: true }
  ]);
  assert.equal(t.count, 6);
  assert.equal(t.totalT, 37400 + 44000 + 6000);
  assert.equal(t.discT, 600);
  assert.equal(t.gstT, gstT(37400, true) + gstT(6000, true));
});

test("departments decide the licence check unless the item says otherwise", () => {
  assert.equal(controlOf({ Department: "Firearms" }), "Firearm");
  assert.equal(controlOf({ Department: "Ammo" }), "Licence");
  assert.equal(controlOf({ Department: "Magazine" }), "Licence");
  assert.equal(controlOf({ Department: "Holster" }), "None");
  assert.equal(controlOf({ Department: "Holster", Control: "Licence" }), "Licence");
  assert.equal(controlOf({ Department: "Ammo", Control: "None" }), "None");
  assert.ok(isService({ Department: "Service 01" }));
});

test("stock on hand = opening + movements - sold + refunds put back", () => {
  const items = [{ ClientRef: "a", OpeningQty: 10 }, { ClientRef: "b", OpeningQty: 0 }];
  const moves = [{ ItemRef: "a", Qty: 5 }, { ItemRef: "a", Qty: -1 }, { ItemRef: "b", Qty: 2 }];
  const sales = [
    { SaleStatus: "Completed", Lines: JSON.stringify([{ item: "a", qty: 3 }, { item: "b", qty: 1 }]) },
    { SaleStatus: "Refund", Lines: JSON.stringify([{ item: "a", qty: -1 }]) },
    { SaleStatus: "Refund", Lines: JSON.stringify([{ item: "b", qty: -1, noStock: true }]) },   // damaged: not back on the shelf
    { SaleStatus: "Voided", Lines: JSON.stringify([{ item: "a", qty: 9 }]) }
  ];
  const m = onHandMap(items, sales, moves);
  assert.equal(m.get("a"), 10 + 5 - 1 - 3 + 1);
  assert.equal(m.get("b"), 0 + 2 - 1);
});

test("change only comes out of cash", () => {
  assert.deepEqual(JSON.parse(JSON.stringify(payState(18700, [{ method: "Cash", amountT: 20000 }]))), { paidT: 20000, dueT: 0, changeT: 1300, ok: true });
  assert.equal(payState(18700, [{ method: "EFTPOS", amountT: 20000 }]).ok, false);
  assert.equal(payState(18700, [{ method: "EFTPOS", amountT: 10000 }]).dueT, 8700);
  const split = payState(18700, [{ method: "EFTPOS", amountT: 10000 }, { method: "Cash", amountT: 10000 }]);
  assert.equal(split.ok, true); assert.equal(split.changeT, 1300);
  assert.equal(payState(0, []).ok, true);
});

test("receipt numbers carry the till and the day", () => {
  assert.equal(receiptNo("T1", "2026-12-06", 3), "T1-261206-003");
});

test("ammunition needs a holder with a current licence", () => {
  const ammo = [{ item: "x", desc: "22LR Aguila", qty: 1, control: "Licence" }];
  assert.match(licenceCheck(ammo, { hasHolder: false }).block[0], /licence holder/);
  assert.match(licenceCheck(ammo, { hasHolder: true, name: "J SMITH", current: 0 }).block[0], /no current licence/);
  assert.equal(licenceCheck(ammo, { hasHolder: true, name: "J SMITH", current: 1 }).block.length, 0);
  const warnOnly = licenceCheck(ammo, { hasHolder: true, name: "J SMITH", current: 0, cfg: { LICENCE_RULE: "warn" } });
  assert.equal(warnOnly.block.length, 0); assert.equal(warnOnly.warn.length, 1);
});

test("a firearm needs its serial number and Permit to Buy", () => {
  const gun = l => [{ item: "g", desc: "Glock 19", qty: 1, control: "Firearm", ...l }];
  const c = { hasHolder: true, name: "J SMITH", current: 0, cfg: { FIREARM_NEEDS_PTB: true } };
  assert.equal(licenceCheck(gun({}), c).block.length, 2);
  assert.equal(licenceCheck(gun({ serial: "ABC123", ptbNo: "PTB 55" }), c).block.length, 0);   // first firearm: no licence needed yet
  const two = [...gun({ serial: "abc-123", ptbNo: "1" }), ...gun({ serial: "ABC 123", ptbNo: "2" })];
  assert.match(licenceCheck(two, c).block.join(" "), /entered twice/);
});

test("selling more than the records show is a warning, not a stop", () => {
  const r = licenceCheck([{ item: "h", desc: "Holster", qty: 2, control: "None" }], { hasHolder: false, onHand: () => 1 });
  assert.equal(r.block.length, 0); assert.match(r.warn[0], /only 1 in stock/);
  assert.equal(licenceCheck([{ item: "s", desc: "Fee", qty: 1, control: "None", service: true }], { onHand: () => 0 }).warn.length, 0);
});

const SAMPLE = '"Barcode"\t"Description"\t"Category_1"\t"Category_2"\t"Category_3"\t"Department"\t"Extended_Desc"\t"Cost"\t"Sales_Tax"\t"Sell"\t"Min_Qty"\t"Quantity"\t"Inactive"\t"Track_Serial"\r\n' +
  '"            223"\t"Remington Pump Action 12G"\t""\t"Remton"\t"SPA"\t"Firearms"\t""\t"11772.73"\t"GST"\t"18500.00"\t0.00\t0.00\t0\t1\r\n' +
  '"          20058"\t"GCL Rifle 48"" Deluxe BLK (12B96SG)"\t""\t"GCL"\t""\t"Bags Backp"\t""\t"297.27"\t"GST"\t"550.00"\t0.00\t3.00\t0\t0\r\n' +
  '"             47"\t"Bond Fee 9mm Glock Firearm - Refundable"\t""\t"Stor"\t""\t"Service 01"\t""\t"0.00"\t"N-T"\t"440.00"\t0.00\t0.00\t0\t0\r\n';

test("the MYOB RetailManager export is read (tabs, quotes, doubled quotes)", () => {
  const rows = parseExport(SAMPLE);
  assert.equal(rows.length, 3);
  const g = itemFromExport(rows[1]);
  assert.equal(g.Barcode, "20058"); assert.equal(g.Title, 'GCL Rifle 48" Deluxe BLK (12B96SG)'); assert.equal(g.Quantity, 3);
  const f = itemFromExport(rows[0]);
  assert.equal(f.TypeCode, "SPA"); assert.equal(f.Sell, 18500); assert.equal(f.Cost, 11772.73); assert.equal(f.TrackSerial, "Yes"); assert.equal(f.TaxCode, "GST");
  assert.equal(itemFromExport(rows[2]).TaxCode, "N-T");
});

test("the import adds new barcodes and only changes what changed", () => {
  const rows = parseExport(SAMPLE);
  const fresh = importPlan(rows, []);
  assert.equal(fresh.add.length, 3);
  const existing = [{ id: "1", ClientRef: "r", Barcode: "223", Title: "Remington Pump Action 12G", Department: "Firearms", Brand: "Remton", TypeCode: "SPA", Cost: 11772.73, Sell: 17000, TaxCode: "GST", TrackSerial: "Yes",
    Category1: "", ExtendedDesc: "", MinQty: 0, Inactive: "" }];
  const p = importPlan(rows, existing);
  assert.equal(p.add.length, 2);
  assert.equal(p.update.length, 1);
  assert.equal(p.update[0].changes.join(","), "Sell");
  assert.equal(importPlan([...rows, rows[0]], []).skip[0].why, "the barcode is in the file twice");
});

test("the real export from 21 Nov 2026 reads cleanly (if present)", () => {
  const p = process.env.ZD_EXPORT; if (!p || !fs.existsSync(p)) return;
  const rows = parseExport(fs.readFileSync(p, "latin1"));
  const plan = importPlan(rows, []);
  assert.equal(rows.length, 606);
  assert.equal(plan.add.length + plan.skip.length, 606);
  assert.equal(plan.skip.length, 0);
});

/* ---------------- quotations, invoices, Xero ---------------- */
// The quotation in ZD's own PDF (13 Oct 2020): one pistol package at K35,000 with ammunition, holster and case included
const PACKAGE = { item: "hp77b", barcode: "777777777", desc: "Norinco (SIG 226) Semi-Auto Pistol, Calibre 9mm, Capacity 15 rds", qty: 1, price: 35000, taxed: true,
  includes: [{ item: "sb9", desc: "S&B 9MM FMJ Cartridge, 50 rds per pack", qty: 2 }, { item: "hol", desc: "BagMaster Universal Inside-the-Pant Holster", qty: 1 }] };

test("ZD's numbering: the date and the number of the day, quotes and invoices apart", () => {
  const docs = [{ Kind: "Quote", Title: "20201013-1" }, { Kind: "Quote", Title: "20201013-2" }, { Kind: "Invoice", Title: "20201013-1" }, { Kind: "Quote", Title: "20201012-9" }];
  assert.equal(nextDocNumber(docs, "Quote", "2020-10-13"), "20201013-3");
  assert.equal(nextDocNumber(docs, "Invoice", "2020-10-13"), "20201013-2");
  assert.equal(nextDocNumber(docs, "Invoice", "2020-10-19"), "20201019-1");
});

test("a package has one price and lists what it includes", () => {
  const t = docTotals([PACKAGE]);
  assert.equal(t.totalT, 3500000); assert.equal(t.gstT, 318182);
  assert.equal(docLineText(PACKAGE), "Norinco (SIG 226) Semi-Auto Pistol, Calibre 9mm, Capacity 15 rds - includes 2 × S&B 9MM FMJ Cartridge, 50 rds per pack, 1 × BagMaster Universal Inside-the-Pant Holster");
});

test("Xero amounts: inclusive keeps ZD's prices exact; uneven quantities go as one line", () => {
  assert.equal(JSON.stringify(xeroAmounts(3500000, 1, true, 0.1, "Inclusive")), JSON.stringify({ qty: 1, unitT: 3500000, taxT: 318182, folded: false }));
  assert.equal(xeroAmounts(3500000, 1, true, 0.1, "Exclusive").unitT, 3181818);
  const odd = xeroAmounts(1000, 7, true, 0.1, "Exclusive");    // K10.00 incl -> K9.09 excl does not split into 7
  assert.equal(odd.qty, 1); assert.equal(odd.folded, true);
  assert.equal(xeroAmounts(44000, 1, false, 0.1, "Inclusive").taxT, 0);
});

test("the Xero CSV has PSP HUB's columns and one row per invoice line", () => {
  const inv = { Kind: "Invoice", Title: "20201019-1", CustomerName: "Ivalisa Investments", Email: "a@b.pg", Address: "PO Box 684\nPort Moresby NCD 121", DocDate: "2020-10-19", DueDate: "2020-10-26",
    FromNo: "20201013-1", Lines: JSON.stringify([PACKAGE, { item: "", desc: "Bond fee, refundable", qty: 1, price: 440, taxed: false }]) };
  const rows = xeroRows([inv], [], ctx.SHOP_CFG);
  assert.equal(rows.length, 2);
  const r = Object.fromEntries(XERO_HEAD.map((h, i) => [h, rows[0][i]]));
  assert.equal(r.ContactName, "Ivalisa Investments"); assert.equal(r.InvoiceNumber, "20201019-1"); assert.equal(r.Reference, "Quotation 20201013-1");
  assert.equal(r.POAddressLine1, "PO Box 684"); assert.equal(r.POCity, "Port Moresby NCD 121");
  assert.equal(r.UnitAmount, "35000.00"); assert.equal(r.TaxAmount, "3181.82"); assert.equal(r.TaxType, "GST SALES (10%)"); assert.equal(r.AccountCode, "200"); assert.equal(r.Currency, "PGK");
  assert.equal(rows[1][XERO_HEAD.indexOf("TaxType")], "Tax Exempt");
  const csv = xeroCsv(rows);
  assert.ok(csv.startsWith("ContactName,EmailAddress,POAddressLine1,"));   // no byte-order mark
  assert.match(csv, /"Norinco \(SIG 226\) Semi-Auto Pistol, Calibre 9mm/);
});

test("till takings go to Xero by day and department, without sales that paid an invoice", () => {
  const sales = [
    { SaleDate: "2026-12-06", SaleStatus: "Completed", Lines: JSON.stringify([{ dept: "Ammo", taxed: true, amount: 187 }, { dept: "Service 01", taxed: false, amount: 440 }]) },
    { SaleDate: "2026-12-06", SaleStatus: "Refund", Lines: JSON.stringify([{ dept: "Ammo", taxed: true, amount: -22 }]) },
    { SaleDate: "2026-12-06", SaleStatus: "Completed", SourceRef: "inv1", Lines: JSON.stringify([{ dept: "Firearms", taxed: true, amount: 35000 }]) },
    { SaleDate: "2026-12-07", SaleStatus: "Completed", Lines: JSON.stringify([{ dept: "Ammo", taxed: true, amount: 99 }]) }];
  const lines = tillDayLines(sales, "2026-12-06");
  assert.equal(lines.length, 2);
  assert.equal(lines[0].dept, "Ammo"); assert.equal(lines[0].amountT, 16500);
  const rows = xeroRows([], [{ date: "2026-12-06", lines }], ctx.SHOP_CFG);
  assert.equal(rows[0][XERO_HEAD.indexOf("InvoiceNumber")], "POS-20261206");
  assert.equal(rows[0][XERO_HEAD.indexOf("ContactName")], "Cash Sales");
});

/* ---------------- locations and transfers ---------------- */
test("stock is kept per location; rows from before locations count at the main shop", () => {
  const items = [{ ClientRef: "a", OpeningQty: 10, OpeningLoc: "GOR" }, { ClientRef: "b", OpeningQty: 3 }];
  const moves = [{ ItemRef: "a", Qty: -4, LocRef: "GOR", Title: "Transfer out" }, { ItemRef: "a", Qty: 4, LocRef: "WH1", Title: "Transfer in" }, { ItemRef: "b", Qty: 1 }];
  const sales = [{ SaleStatus: "Completed", LocRef: "GOR", Lines: JSON.stringify([{ item: "a", qty: 2 }]) }, { SaleStatus: "Completed", Lines: JSON.stringify([{ item: "b", qty: 1 }]) }];
  const m = stockMap(items, sales, moves, "GOR");
  assert.equal(m.get("a").get("GOR"), 4); assert.equal(m.get("a").get("WH1"), 4);
  assert.equal(m.get("b").get("GOR"), 3);                       // no location -> the main shop
});

test("a transfer in transit is counted until it's received", () => {
  const docs = [{ Kind: "Transfer", DocStatus: "In transit", Lines: JSON.stringify([{ item: "a", qty: 4 }, { item: "g", qty: 1, serial: "K805021" }]) },
    { Kind: "Transfer", DocStatus: "Received", Lines: JSON.stringify([{ item: "a", qty: 9, recv: 9 }]) }];
  const t = inTransitMap(docs);
  assert.equal(t.get("a"), 4); assert.equal(t.get("g"), 1);
  assert.equal(nextDocNumber([{ Kind: "Transfer", Title: "TR-20261206-1" }], "Transfer", "2026-12-06", "TR-"), "TR-20261206-2");
});

test("Xero: each shop's till takings are a separate draft with the shop's tracking option", () => {
  const sales = [
    { SaleDate: "2026-12-06", SaleStatus: "Completed", LocRef: "GOR", Lines: JSON.stringify([{ dept: "Ammo", taxed: true, amount: 187 }]) },
    { SaleDate: "2026-12-06", SaleStatus: "Completed", LocRef: "WAI", Lines: JSON.stringify([{ dept: "Ammo", taxed: true, amount: 99 }]) },
    { SaleDate: "2026-12-06", SaleStatus: "Completed", Lines: JSON.stringify([{ dept: "Holster", taxed: true, amount: 55 }]) }];   // old sale -> main shop
  const gor = tillDayLines(sales, "2026-12-06", "GOR", "GOR"), wai = tillDayLines(sales, "2026-12-06", "WAI", "GOR");
  assert.equal(gor.reduce((a, r) => a + r.amountT, 0), 24200); assert.equal(wai.reduce((a, r) => a + r.amountT, 0), 9900);
  const cfg = { ...ctx.SHOP_CFG, XERO: { ...ctx.SHOP_CFG.XERO, TRACKING_NAME: "Location" } };
  const opt = { GOR: "Gordons", WAI: "Waigani" };
  const rows = xeroRows([{ Kind: "Invoice", Title: "20261206-1", LocRef: "WAI", CustomerName: "X", DocDate: "2026-12-06", Lines: JSON.stringify([{ desc: "Case", qty: 1, price: 330, taxed: true }]) }],
    [{ date: "2026-12-06", loc: "GOR", code: "GOR", name: "Gordons", lines: gor }, { date: "2026-12-06", loc: "WAI", code: "WAI", name: "Waigani", lines: wai }], cfg, l => opt[l]);
  const col = h => rows.map(r => r[XERO_HEAD.indexOf(h)]);
  assert.equal(col("TrackingName1").join(), "Location,Location,Location,Location");
  assert.equal(col("TrackingOption1").join(), "Waigani,Gordons,Gordons,Waigani");
  assert.equal(col("InvoiceNumber").join(), "20261206-1,POS-20261206-GOR,POS-20261206-GOR,POS-20261206-WAI");
});

/* ---------------- goods received ---------------- */
test("goods received: numbered by day, units and cost add up, stock goes on at the location", () => {
  const docs = [{ Kind: "GRN", Title: "GRN-20261210-1" }, { Kind: "Transfer", Title: "TR-20261210-4" }];
  assert.equal(nextDocNumber(docs, "GRN", "2026-12-10", "GRN-"), "GRN-20261210-2");
  const lines = [{ item: "a", qty: 10, cost: 83 }, { item: "g", qty: 1, cost: 13636.36, serial: "K805021" }];
  assert.equal(grnUnits(lines), 11); assert.equal(grnLinesCostT(lines), 83000 + 1363636);   // K830 + K13,636.36
  const m = stockMap([{ ClientRef: "a", OpeningQty: 2, OpeningLoc: "GOR" }, { ClientRef: "g" }], [],
    [{ ItemRef: "a", Qty: 10, LocRef: "WH1", Title: "Receive" }, { ItemRef: "g", Qty: 1, LocRef: "WH1", Title: "Receive" }, { ItemRef: "g", Qty: -1, LocRef: "WH1", Title: "Receive cancelled" }], "GOR");
  assert.equal(m.get("a").get("WH1"), 10); assert.equal(m.get("a").get("GOR"), 2); assert.equal(m.get("g").get("WH1") || 0, 0);
});

/* ---------------- product labels ---------------- */
test("label barcodes: real retail barcodes print as EAN-13, ZD's own codes as Code 128", () => {
  const c = vm.createContext({});
  vm.runInContext(fs.readFileSync(__dirname + "/../shared/zd-card.js", "utf8") + "\n" + fs.readFileSync(__dirname + "/../shared/zd-shop.js", "utf8") + "\n;this.labelBarcode = labelBarcode; this.eanCheck = eanCheck;", c);
  const flash = c.labelBarcode("6957883800262");                          // BA-10 Flashlight, from ZD's own label
  assert.equal(flash.kind, "EAN-13"); assert.equal(flash.text, "6 957883 800262"); assert.equal(flash.modules.length, 95);
  assert.equal(flash.modules.slice(0, 3), "101"); assert.equal(flash.modules.slice(45, 50), "01010");
  assert.equal(c.labelBarcode("   640420001432").kind, "EAN-13");        // 12-digit UPC (Aguila .22) -> EAN-13 with a leading 0
  assert.equal(c.labelBarcode("6957883800263").kind, "Code 128");        // wrong check digit: printed as it is
  const own = c.labelBarcode("12");
  assert.equal(own.kind, "Code 128"); assert.equal(own.text, "12");
  assert.equal(c.eanCheck("695788380026"), "2");
  assert.equal(c.labelBarcode(""), null);
});

/* ---------------- GST-free buyers (s65A) and EFTPOS banks ---------------- */
test("s65A: the invoice keeps its GST, the buyer pays it less the GST they withhold", () => {
  const c = vm.createContext({});
  vm.runInContext(fs.readFileSync(__dirname + "/../shared/zd-shop.js", "utf8") + "\n;this.cartTotals = cartTotals; this.docTotals = docTotals; this.xeroRows = xeroRows; this.XERO_HEAD = XERO_HEAD; this.SHOP_CFG = SHOP_CFG; this.saleLine = saleLine;", c);
  // ZD's worked example: K10,000 + K1,000 GST = K11,000 invoiced, K1,000 withheld, K10,000 received
  const lines = [{ priceT: 1100000, qty: 1, discT: 0, taxed: true }];
  const t = c.cartTotals(lines, 0.1, true);
  assert.equal(t.totalT, 1100000); assert.equal(t.gstT, 100000); assert.equal(t.withheldT, 100000); assert.equal(t.dueT, 1000000);
  const n = c.cartTotals(lines, 0.1); assert.equal(n.withheldT, 0); assert.equal(n.dueT, 1100000);
  const mixed = c.cartTotals([{ priceT: 8800, qty: 2, discT: 0, taxed: true }, { priceT: 44000, qty: 1, discT: 0, taxed: false }], 0.1, true);
  assert.equal(mixed.totalT, 61600); assert.equal(mixed.withheldT, 1600); assert.equal(mixed.dueT, 60000);
  assert.equal(c.saleLine({ priceT: 1100000, qty: 1, taxed: true }, 0.1).amount, 11000);       // the receipt line keeps its full price
  const pkg = [{ desc: "Services", qty: 1, price: 11000, taxed: true }], d = c.docTotals(pkg, 0.1, true);
  assert.equal(d.totalT, 1100000); assert.equal(d.withheldT, 100000); assert.equal(d.dueT, 1000000);
  const rows = c.xeroRows([{ Kind: "Invoice", Title: "20261218-1", CustomerName: "Dept of Defence", DocDate: "2026-12-18", GstFree: "Yes", Lines: JSON.stringify(pkg) }], [], c.SHOP_CFG);
  assert.equal(rows[0][c.XERO_HEAD.indexOf("UnitAmount")], "11000.00"); assert.equal(rows[0][c.XERO_HEAD.indexOf("TaxType")], "GST SALES (10%)"); assert.equal(rows[0][c.XERO_HEAD.indexOf("TaxAmount")], "1000.00");
});

test("EFTPOS asks which bank's machine; the bank shows on receipts and reports", () => {
  const c = vm.createContext({});
  vm.runInContext(fs.readFileSync(__dirname + "/../shared/zd-shop.js", "utf8") + "\n;this.payChoices = payChoices; this.payName = payName; this.splitPayName = splitPayName;", c);
  assert.equal(c.payChoices().join("|"), "Cash|EFTPOS · BSP|EFTPOS · Kina Bank|Bank transfer|Cheque");
  assert.equal(c.payName({ method: "EFTPOS", bank: "Kina Bank" }), "EFTPOS · Kina Bank");
  assert.equal(c.payName({ method: "Cash" }), "Cash");
  assert.equal(JSON.stringify(c.splitPayName("EFTPOS · BSP")), JSON.stringify({ method: "EFTPOS", bank: "BSP" }));
});

/* ---------------- till takings to Xero line by line ---------------- */
test("till takings can go to Xero line by line, with receipt, code, serial, customer and payment", () => {
  const sales = [
    { Title: "CS1-261217-002", SaleDate: "2026-12-17", SaleTime: "12:40", SaleStatus: "Completed", CustomerName: "Department of Defence", LicenceNo: "C 677", GstFree: "Yes",
      Payments: JSON.stringify([{ method: "EFTPOS", bank: "BSP", amount: 22160 }]),
      Lines: JSON.stringify([{ desc: "BA-10 Flashlight", barcode: "6957883800262", dept: "Flashlight", qty: 2, price: 80, amount: 160, gst: 14.55, taxed: true },
        { desc: ".22LR Ranger", barcode: "12", dept: "Firearms", qty: 1, price: 22000, amount: 22000, gst: 2000, taxed: true, serial: "0001-23456", ptbNo: "PTB 4411" }]) },
    { Title: "CS1-261217-001", SaleDate: "2026-12-17", SaleTime: "09:05", SaleStatus: "Completed", Payments: JSON.stringify([{ method: "Cash", amount: 33 }]),
      Lines: JSON.stringify([{ desc: "Cleaning kit", dept: "Accessories", qty: 3, price: 11, disc: 0, amount: 33, taxed: true }]) },
    { Title: "CS1-261217-003", SaleDate: "2026-12-17", SaleTime: "15:00", SaleStatus: "Refund", Payments: JSON.stringify([{ method: "Cash", amount: -11 }]),
      Lines: JSON.stringify([{ desc: "Cleaning kit", dept: "Accessories", qty: -1, price: 11, amount: -11, taxed: true }]) },
    { Title: "CS1-261217-009", SaleDate: "2026-12-17", SaleStatus: "Completed", SourceRef: "inv1", Lines: JSON.stringify([{ desc: "Paid invoice", dept: "Firearms", qty: 1, amount: 900, taxed: true }]) }];
  const det = tillDayDetail(sales, "2026-12-17");
  assert.equal(det.length, 4);
  assert.equal(det[0].receipt, "CS1-261217-001");                       // in time order; the invoice payment is left out
  assert.match(det[2].text, /CS1-261217-002 12:40 · \.22LR Ranger · code 12 · SN 0001-23456 · PTB 4411 · Department of Defence \(licence C 677\) · s65A: GST 2,000\.00 withheld by buyer · paid EFTPOS · BSP/);
  const rows = xeroRows([], [{ date: "2026-12-17", lines: tillDayLines(sales, "2026-12-17"), detail: det }], ctx.SHOP_CFG);
  const col = h => rows.map(r => r[XERO_HEAD.indexOf(h)]);
  assert.equal(rows.length, 4);
  assert.equal(col("Quantity").join("|"), "3|2|1|-1");
  assert.equal(col("UnitAmount").join("|"), "11.00|80.00|22000.00|11.00");
  assert.equal(col("TaxType").join("|"), "GST SALES (10%)|GST SALES (10%)|GST SALES (10%)|GST SALES (10%)");
  assert.equal(new Set(col("InvoiceNumber")).size, 1);
  assert.match(col("Description")[3], /Refund: Cleaning kit/);
  const sum = rows.reduce((a, r) => a + Number(r[XERO_HEAD.indexOf("Quantity")]) * Number(r[XERO_HEAD.indexOf("UnitAmount")]), 0);
  assert.equal(sum.toFixed(2), "22182.00");                                // same total as the department summary
  assert.equal(tillDayLines(sales, "2026-12-17").reduce((a, r) => a + r.amountT, 0), 2218200);
});

/* ---------------- Xero: one invoice per receipt (ZD's sample, 18 Dec) ---------------- */
test("till takings can go one invoice per receipt, in ZD's sample layout (made-up customers)", () => {
  const sales = [
    { Title: "T1-261214-004", SaleDate: "2026-12-14", SaleTime: "10:15", SaleStatus: "Completed", CustomerName: "Test BUYER", LicenceNo: "900001", Payments: JSON.stringify([{ method: "Cash", amount: 1350 }]),
      Lines: JSON.stringify([{ desc: "9mm FIOCCHI FMJ 115gr", barcode: "762344058009", dept: "Ammo", qty: 3, price: 450, amount: 1350, gst: 122.73, taxed: true }]) },
    { Title: "T1-261214-001", SaleDate: "2026-12-14", SaleTime: "09:02", SaleStatus: "Completed", Payments: JSON.stringify([{ method: "EFTPOS", amount: 99 }]),
      Lines: JSON.stringify([{ desc: "OMITAC Backpack,  NAVY GREEN", barcode: "661", dept: "Bags Backp", qty: 1, price: 99, amount: 99, gst: 9, taxed: true }]) },
    { Title: "T1-261214-009", SaleDate: "2026-12-14", SaleTime: "16:00", SaleStatus: "Refund", CustomerName: "Sample CUSTOMER", LicenceNo: "900002", Payments: JSON.stringify([{ method: "Cash", amount: -44 }]),
      Lines: JSON.stringify([{ desc: "12G RIO No. 4 Cartridge", barcode: "8435101630351", dept: "Ammo", qty: -2, price: 22, amount: -44, gst: -4, taxed: true }]) }];
  const day = { date: "2026-12-14", code: "RET", loc: "RET", lines: tillDayLines(sales, "2026-12-14"), detail: tillDayDetail(sales, "2026-12-14"), receipts: true };
  const cfg = { ...ctx.SHOP_CFG, XERO: { ...ctx.SHOP_CFG.XERO, TRACKING_NAME: "Location" } }, rows = xeroRows([], [day], cfg, () => "Retail Shop"), col = h => rows.map(r => r[XERO_HEAD.indexOf(h)]);
  assert.equal(col("ContactName").join("|"), "Cash Sales|Test BUYER (licence 900001)|Sample CUSTOMER (licence 900002)");
  assert.equal(col("InvoiceNumber").join("|"), "T1-261214-001|T1-261214-004|T1-261214-009");
  assert.equal(col("Reference").join("|"), "POS-20261214-RET|POS-20261214-RET|POS-20261214-RET");
  assert.equal(col("InvoiceDate").join("|"), "14/12/2026|14/12/2026|14/12/2026");
  assert.equal(col("Description")[1], "9mm FIOCCHI FMJ 115gr · code 762344058009 · paid Cash [Ammo]");
  assert.equal(col("Quantity").join("|"), "1|3|2");                    // the refund: positive quantity ...
  assert.equal(col("UnitAmount").join("|"), "99.00|450.00|-22.00");    // ... negative price, so Xero makes a credit note
  assert.equal(col("TaxAmount").join("|"), "9.00|122.73|-4.00");
  assert.equal(col("TaxType")[0], "GST SALES (10%)"); assert.equal(col("TrackingOption1")[0], "Retail Shop");
});
