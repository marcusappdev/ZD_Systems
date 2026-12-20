/* =====================================================================
   ZD Licensing - the ONLY file that changes between tenants.

   Two sites, one copy of the app (chosen below in ZD_SITES):
     prod - ZD Systems' own tenant "ZD Licensing" (zdlicensing.com), site
            /sites/ZD_Licensing. Used at https://app.zdlicensing.com/
     poc  - the proof of concept on Concept Group's tenant, /sites/ZD_POC.
            Used at https://marcusappdev.github.io/ZD_Systems/
   Testers can switch with ?env=prod or ?env=poc on the address (remembered
   on that computer until ?env=auto). Each site keeps its own offline data,
   so the two never mix.

   While CLIENT_ID starts with "<<" the app runs in DEMO mode: no Microsoft
   sign-in, nothing read from or saved to SharePoint (data stays in this
   browser), and the face check is simulated.

   This repository is PUBLIC: IDs and addresses only. Never put licence
   holders, photos, staff details or passwords anywhere in this repo.
   ===================================================================== */
const ZD_SITES = {
  prod: {
    LABEL:     "ZD Licensing",
    HOSTS:     ["app.zdlicensing.com"],                      // addresses that open this site by default
    CLIENT_ID: "a63b8958-0b2d-4979-b535-2858eecabfec",       // Entra app "ZD Licensing" (SPA) in the ZD Licensing tenant
    TENANT_ID: "ef15f83d-1d72-4f90-9b2a-3b14266ddd25",       // ZD Licensing (zdlicensing.com)
    SP_HOST:   "zdlicensing.sharepoint.com",
    SITE_PATH: "/sites/ZD_Licensing",
    FACE_API:  "https://tocpbrezoob2rhekzju5r4wex40dwsib.lambda-url.ap-southeast-2.on.aws/",   // zd-face-api-prod (Concept-RPYC-POC account, Sydney)
    READ_API:  "https://nriqrbo240.execute-api.ap-southeast-2.amazonaws.com/read"             // zd-reader-prod stack (Concept-RPYC-POC account, Sydney)
  },
  poc: {
    LABEL:     "ZD Licensing POC (Concept)",
    HOSTS:     ["marcusappdev.github.io"],
    CLIENT_ID: "35593863-9ae0-4018-8dcc-a82a44e59c51",       // Entra app "ZD Licensing" (SPA) in Concept Group
    TENANT_ID: "ea9e105c-2df6-47ef-a8e3-b4aa1d788423",       // Concept Group (POC)
    SP_HOST:   "conceptcompg.sharepoint.com",
    SITE_PATH: "/sites/ZD_POC",
    FACE_API:  "https://fffkbkm4phzo7ivupypwqq4xbq0razio.lambda-url.ap-southeast-2.on.aws/",   // zd-face-api (Concept-RPYC-POC account, Sydney)
    READ_API:  "https://ig5e5gddil.execute-api.ap-southeast-2.amazonaws.com/read"             // zd-reader stack (Concept-RPYC-POC account, Sydney)
  }
};

/* Which site this page uses: ?env=prod / ?env=poc (kept on this computer),
   ?env=auto to forget it; otherwise by the address (HOSTS above); otherwise POC. */
const ZD_ENV = (() => {
  const ls = typeof localStorage !== "undefined" ? localStorage : null;
  let pick = null;
  try {
    const q = typeof location !== "undefined" ? new URLSearchParams(location.search).get("env") : null;
    if (q === "auto") ls && ls.removeItem("zd-env");
    else if (q && ZD_SITES[q]) ls && ls.setItem("zd-env", q);
    pick = (ls && ls.getItem("zd-env")) || null;
  } catch {}
  const host = typeof location !== "undefined" ? location.hostname : "";
  const byHost = Object.keys(ZD_SITES).find(k => ZD_SITES[k].HOSTS.includes(host)) || "poc";
  const name = pick && ZD_SITES[pick] ? pick : byHost;
  return { name, switched: name !== byHost, site: ZD_SITES[name] };
})();

const ZD_TENANT = {
  CLIENT_ID: ZD_ENV.site.CLIENT_ID,
  TENANT_ID: ZD_ENV.site.TENANT_ID,
  SP_HOST:   ZD_ENV.site.SP_HOST,
  SITE_PATH: ZD_ENV.site.SITE_PATH
};

/* Face recognition service (aws/zd-face-api). Leave "" in DEMO mode.
   Outside DEMO mode the app will not open without it: the face check at
   sign-in is mandatory. Set per site in ZD_SITES (FACE_API). */
const ZD_FACE_API = ZD_ENV.site.FACE_API;

/* Back-capture "Read automatically" service (aws/zd-reader, CloudFormation stacks
   "zd-reader" (POC) and "zd-reader-prod"). Set per site in ZD_SITES (READ_API),
   then set ZD_RULES.AUTO_READ to true. "" = not set up. These are ZD's own
   stacks - never DPM's dpm-reader address. */
const ZD_READ_API = ZD_ENV.site.READ_API;

/* A tester who switched site with ?env= sees a small reminder in the corner. */
if (ZD_ENV.switched && typeof document !== "undefined") {
  document.addEventListener("DOMContentLoaded", () => {
    const b = document.createElement("div"), st = document.createElement("style");
    b.id = "zdEnvTag"; st.textContent = "@media print{#zdEnvTag{display:none!important}}";
    document.head.appendChild(st);
    b.textContent = `Site: ${ZD_ENV.site.LABEL} (switched) - add ?env=auto to the address to go back`;
    b.style.cssText = "position:fixed;left:8px;bottom:8px;z-index:9999;background:#b45309;color:#fff;font:12px system-ui;padding:4px 8px;border-radius:4px;pointer-events:none";
    document.body.appendChild(b);
  });
}

/* =====================================================================
   Branding and names
     COMPANY      - shown on the sign-in page and printouts
     SHORT        - short name for page titles and messages
     CARD_TITLE   - heading printed on cards whose background asks for it
     ISSUER       - small line under the heading on the card
     LIST_PREFIX  - start of every SharePoint list / library name
                    (ZD_ -> ZD_Licences). Must match the setup script's -Prefix.
     OFFICE_GROUP - SharePoint group whose members can read/write the lists
     REGISTRAR    - name printed after "Registrar" on cards that have it
     STORE_TAG    - keeps this site's offline data apart from other copies
                    opened in the same browser ("" = use the site address)
   ===================================================================== */
const ZD_BRAND = {
  COMPANY:      "ZD Systems",
  SHORT:        "ZD",
  CARD_TITLE:   "FIREARMS LICENCE",
  ISSUER:       "ZD Systems",
  LIST_PREFIX:  "ZD_",
  OFFICE_GROUP: "ZD Licensing Office",
  REGISTRAR:    "",                    // printed after "Registrar" on the PNG Firearm Licence card ("" = left blank)
  STORE_TAG:    null
};

/* =====================================================================
   Choices offered on the licence form. Placeholder values for the POC:
   replace them with ZD Systems' real licence types before go-live.
   ===================================================================== */
const ZD_CHOICES = {
  // Licence types and the prefix the app puts in front of the number the officer types:
  //   Individual  12345678     one per firearm, held by a person
  //   Company     C12345679    one per firearm owned by a company
  //   LTC         LC12345671   licence to carry one of the company's firearms - the carrier's photo and details
  LICENCE_TYPES: { Individual: { prefix: "", label: "Individual" }, Company: { prefix: "C", label: "Company firearm" }, LTC: { prefix: "LC", label: "Licence to carry" } },
  REP_ROLES: ["Owner", "Chief Executive Officer", "Managing Director", "Director", "General Manager"],
  FIREARM_TYPES: ["Rifle", "Shotgun", "Handgun", "Other"],   // old free-text types (records made before the Type codes)
  // STARTING LISTS ONLY. Admins keep the real Class, Purpose and Type codes in
  // the ZD_Codes SharePoint list (Codes page). These are used until a set has
  // been saved there, and can be copied there with one click.
  // Type codes from ZD Systems' updated list (Nov 2026). Printed in the card's
  // "Type" box; not all of them appear on the back of the legacy card.
  TYPES: ["REV", "RBA", "RSA", "SPA", "SSA", "AIR", "GAS", "DBS", "PSA", "RLA", "RPA", "RSS", "SSB", "SBA",
          "SDB", "SLA", "SLV", "SOU", "OBS", "SW", "SXS", "SSS", "SSP", "SSG", "ARMS", "MP", "PCA", "PDA",
          "SAP", "SB", "SDU", "PRV", "S/GUN"],
  // Class codes as printed on the back of the PNG Firearm Licence card (kept on record, not printed).
  CLASSES: [
    ["A", ".22 and Air Rifle"], ["B", "All Shotguns"], ["C", "All Pistols"], ["D", "All Other Rifles"], ["E", "Other"]
  ],
  // Purpose codes as printed on the back of the PNG Firearm Licence card.
  // The card's front prints only the letter.
  PURPOSES: [
    ["A", "Club Activities"],    ["B", "Self Protection"],      ["C", "Veterinary"],
    ["D", "Scientific"],         ["E", "Commercial Hunting"],   ["F", "Destruction Livestock"],
    ["G", "Sporting Purposes"],  ["H", "Subsistence Hunting"],  ["I", "Dealer Firearms"],
    ["J", "Dealer Ammunition"]
  ],
  // Document types offered when a document is attached (starting list - Admins keep the real one on the Codes page)
  DOC_TYPES: ["PTB", "Delivery Docket", "NOD", "Application form", "Identity document", "Police clearance", "Medical certificate", "Competency certificate",
              "Payment receipt", "Previous licence", "Firearm photo", "Purchase / transfer", "Correspondence", "Other"],
  STATUSES:      ["Active", "Suspended", "Cancelled", "Expired"]
};

/* =====================================================================
   Rules
     FACE_RECHECK_HOURS  - a face check at sign-in lasts this long on a
                           device before another one is asked for
     OFFLINE_GRACE_HOURS - with no internet the face check can't run, so a
                           device that passed one within this many hours
                           may keep working offline. 0 = never work offline.
     LICENCE_YEARS       - default expiry = issue date + this many years
     AUTO_READ           - Back-capture "Read automatically" button (reads the
                           scans with Claude on AWS Bedrock through the zd-reader
                           stack, ZD_READ_API above). Leave false until that is
                           set up and approved.
   ===================================================================== */
const ZD_RULES = {
  FACE_RECHECK_HOURS:  12,
  OFFLINE_GRACE_HOURS: 12,
  LICENCE_YEARS:       1,
  AUTO_READ:           true
};

/* =====================================================================
   Shop (point of sale, shared/zd-shop.js)
     NAME .. GST_NO    - printed at the top of every receipt / tax invoice
                         (from ZD's own quotation / proforma invoice letterhead)
     FOOTER            - last line of the receipt
     GST_RATE          - prices are GST-inclusive, as in MYOB
     PAY_METHODS       - the payment buttons at the till
     PAY_BANKS         - methods where the till asks which bank (EFTPOS: BSP / Kina Bank)
     S65A_NOTE         - the wording when the buyer withholds the GST under GST Act s65A
     CONTROL_BY_DEPT   - departments whose items need a licence holder:
                           "Firearm" = holder + serial no + Permit to Buy
                           "Licence" = holder with a current licence
                         (an item can override this on its own record)
     SERVICE_DEPTS     - departments with no stock (fees, services)
     LICENCE_RULE      - "block" = no current licence, no sale of ammunition
                         or magazines; "warn" = show a warning only
     FIREARM_NEEDS_PTB - a firearm can't be sold without the PTB number
     DISCOUNT_ROLES    - who may change a price or give a discount at the till
     QUOTE_VALID_DAYS / INVOICE_DUE_DAYS / XERO - quotations, invoices, Xero export
   ===================================================================== */
const ZD_SHOP = {
  NAME:    "ZD Systems",
  LEGAL:   "Kargo-Nau Limited",          // the company trading as ZD Systems
  ADDRESS: "Sec 64 Lot 11 Gabaka St, Gordons, Port Moresby · PO Box 6669, Boroko, NCD 111",
  PHONE:   "(+675) 325 4665",
  EMAIL:   "zdsystems@zd.com.pg",
  TIN:     "500002542",
  GST_NO:  "5622",                       // GST registration no, printed beside the TIN
  FOOTER:  "Thank you for your business",
  GST_RATE: 0.10,
  PAY_METHODS: ["Cash", "EFTPOS", "Bank transfer", "Cheque"],
  PAY_BANKS: { EFTPOS: ["BSP", "Kina Bank"] },   // the bank's machine is chosen for these methods (e.g. add "Bank transfer": ["BSP", "Kina Bank"])
  S65A_NOTE: "GST withheld by the buyer under GST Act s65A and paid by them directly to IRC",  // printed on s65A receipts and invoices
  CONTROL_BY_DEPT: { Firearms: "Firearm", Ammo: "Licence", Magazine: "Licence" },
  SERVICE_DEPTS: ["Service 01", "ID"],
  LICENCE_RULE: "block",
  FIREARM_NEEDS_PTB: true,
  DISCOUNT_ROLES: ["Admin"],
  QUOTE_VALID_DAYS: 30,                  // "Valid for" on quotations
  INVOICE_DUE_DAYS: 7,                   // due date on invoices
  // Xero export (draft invoices from a CSV, the same columns as PSP HUB). Check these against ZD's Xero.
  //   ACCOUNT_CODE - sales account in ZD's chart of accounts     TAX_GST / TAX_NONE - ZD's Xero tax rate names, exactly as set up
  //                (sales use "GST SALES (10%)", no-GST items "Tax Exempt"; "GST PUR (10%)" is for purchases, not used here)
  //   AMOUNTS      - "Inclusive" (choose "Tax inclusive" when importing) or "Exclusive"
  //   CASH_CONTACT - the Xero contact each day's till takings go to
  //   TRACKING_NAME - Xero tracking category for the shop (each location's "Xero option", or its name);
  //                   "" for none. The category and its options must already exist in ZD's Xero.
  XERO: { ACCOUNT_CODE: "200", TAX_GST: "GST SALES (10%)", TAX_NONE: "Tax Exempt", AMOUNTS: "Inclusive", CURRENCY: "PGK",
          CASH_CONTACT: "Cash Sales", TRACKING_NAME: "Location", TRACKING_OPTION: "",
          TILL_DETAIL: "Receipt",    // till takings: "Receipt" (an invoice per receipt, customer as contact), "Detail" (a day, line by line) or "Department"
          DATE_FORMAT: "DD/MM/YYYY" }  // as ZD's Xero takes them; "YYYY-MM-DD" to send ISO dates
};
