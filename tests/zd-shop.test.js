// Shop (point of sale): money, GST, stock on hand, licence checks and the MYOB import.
// Run: node --test tests/*.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

// zd-shop.js is a browser script; load it into a sandbox and pick out what we test.
const ctx = vm.createContext({});
vm.runInContext(fs.readFileSync(__dirname + "/../shared/zd-shop.js", "utf8") +
  "\n;Object.assign(this, { toT, kina, K, bcKey, gstT, cartTotals, controlOf, isService, onHandMap, payState, receiptNo, licenceCheck, parseExport, itemFromExport, importPlan, SHOP_CFG });", ctx);
const { toT, kina, K, bcKey, gstT, cartTotals, controlOf, isService, onHandMap, payState, receiptNo, licenceCheck, parseExport, itemFromExport, importPlan } = ctx;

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
