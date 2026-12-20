# ZD Licensing — firearms licence register and ID cards (proof of concept)

Served from **https://marcusappdev.github.io/ZD_Systems/**

Records firearms licence holders in SharePoint, takes their photo from a camera, puts
it with their details on a CR80 ID card (on one of several backgrounds, or none) and
prints it on the card printer. A face check is **required to sign in**, and licence
holders' faces can be registered so a licence can be found from a photo later.
Everything keeps working without internet and is sent to SharePoint when the
connection comes back.

Built the same way as the CG HUBS and MJE Hubs: a single-page app on GitHub Pages,
Microsoft sign-in (MSAL, PKCE, redirect only), SharePoint lists through Microsoft
Graph, and a small AWS Lambda using Amazon Rekognition for faces.

| Folder / file | What it is |
|---|---|
| `index.html` | The app |
| `shared/zd-config.js` | **The only file that changes between tenants**: client ID, tenant, site, names, choices, rules |
| `shared/zd-core.js` | Sign-in, SharePoint, the offline queue, the face service |
| `shared/zd-shop.js` | The Shop: a basic point of sale (till, items, stock, sales, reports, MYOB import) |
| `shared/zd-card.js` | Card drawing and printing (300 dpi, backgrounds always fill the card) |
| `sw.js` | Lets the app open with no internet |
| `aws/zd-face-api/` | The face service (AWS Lambda). Not served by GitHub Pages |
| `aws/zd-reader/` | Back-capture "Read automatically" service: a CloudFormation stack (Lambda + HTTP API, Claude on Amazon Bedrock). Steps in its README |
| `setup/Setup-ZD-Licensing.ps1` | Creates the SharePoint site, lists, libraries and group |
| `tests/` | Automatic tests (run on every pull request) |

## Demo mode

While `CLIENT_ID` in `shared/zd-config.js` starts with `<<`, the app runs in **demo
mode**: no Microsoft sign-in, nothing goes to SharePoint (data stays in that browser)
and the face check is simulated. Add `?role=Officer` or `?role=Viewer` to the address
to try other roles; **Settings → Pretend to be offline** tests the offline behaviour.

## Screens and roles

Roles come from the `ZD_Staff` list (**HubRole**). The first person to sign in before
anyone is an Admin gets the Admin view to set things up.

| Screen | Admin | Officer | Viewer |
|---|:-:|:-:|:-:|
| Register (search, filters: expiring, expired, face to check, waiting to send) | ✓ | ✓ | ✓ |
| Licence — details, photo, firearms, card preview, history | ✓ | ✓ | view |
| New licence, take photo, print card, find by face | ✓ | ✓ | |
| Card backgrounds, Staff & roles, sign-in face resets | ✓ | | |
| Settings — card printer adjustment for this computer | ✓ | ✓ | ✓ |

The role only decides which screens open. **Who can read or change the data is decided
by SharePoint**: only members of the *ZD Licensing Office* group have access to the site.

## How the face check at sign-in works

1. The person signs in with Microsoft, then the app asks for a photo from the camera.
2. First time: that photo becomes their face record (`zd-staff` collection). It's
   refused if the face is already set up for someone else.
3. Every sign-in after that: the photo must match the signed-in person, and they must
   be the best match. Otherwise the app stays locked.
4. A check lasts for the browser session (up to `FACE_RECHECK_HOURS`, default 12).
5. **No internet:** the check can't run, so a device that passed one for that person
   within `OFFLINE_GRACE_HOURS` (default 12) may carry on offline. Set it to `0` to
   never allow offline work.

Who is who always comes from the Microsoft sign-in token checked inside AWS, never from
the browser. Photos sent to AWS are not kept, only Rekognition face prints.

**Limits to know (proof of concept):** like CG Time Attendance's selfie check, this is a
strong deterrent and an audit trail, not a guarantee. There is no liveness detection
yet (someone holding up a photo); Rekognition Face Liveness can be added at extra cost.
The face check guards the app; the SharePoint group is what guards the data.

## Licence holders' faces (the "face recognition" option)

When a photo is taken with **Register the face** ticked, the face is added to the
`zd-licensees` collection, labelled with the licence's reference, and the licence gets a
**FaceId**. If the same face is already on a *different* licence, the licence is marked
**Face: check** with the other licence number(s) — one person, two licences. A new photo
replaces the old face record. **Find by face** lists the licences whose holder matches a
new photo.

## Working offline

Every change (new licence, edits, photos, faces, firearms, card prints, the activity log)
goes into a queue in the browser first and is sent in order when there's a connection.
Each row carries a `ClientRef` made on the device; before sending, SharePoint is checked
for it, so a retry can never make a duplicate. The register, photos and backgrounds are
also kept on the device, so cards can be looked up and printed offline. The status button
in the header shows what's waiting; click it to see or send.

## Cards

- CR80 (85.6 × 54 mm), drawn at the printer's 300 dpi: **1012 × 638 px** landscape or
  **638 × 1012 px** upright.
- **Backgrounds always fill the whole card.** A picture of any size is enlarged until it
  covers the card and the overflow is trimmed evenly — so a background with the wrong shape
  can't leave a white strip. The Backgrounds screen shows how much is trimmed.
- Each background has: card direction, text colour (dark/light), whether the card heading
  is printed (No when the picture already carries it), a shaded panel behind the text for
  busy pictures, and whether it's offered. "No background" is always available.
- **Printing:** choose the card printer, *Margins: None*, *Scale 100%*, no headers/footers.
  **Settings** has a bleed (default 0.5 mm past each edge) and left/right/up/down nudges
  saved per computer, plus a test card with lines 1, 2 and 3 mm from each edge.
- **Save as picture** gives a 300 dpi PNG for the printer's own software (Entrust Instant ID).

## Setting it up

### 1. SharePoint
Run `setup/Setup-ZD-Licensing.ps1` (PowerShell 7 + PnP.PowerShell). It pauses before each
step and is safe to re-run. Then add the users to the *ZD Licensing Office* group.

### 2. Microsoft Entra app registration
In the Entra admin centre → **App registrations → New registration**:
- Name **ZD Licensing**, single tenant.
- Platform **Single-page application**, redirect URI `https://marcusappdev.github.io/ZD_Systems/`
  (add `http://localhost:8080/` too if you test locally).
- API permissions (delegated): Microsoft Graph **Sites.ReadWrite.All** and **User.Read** →
  *Grant admin consent*.
- Recommended: **Enterprise applications → ZD Licensing → Properties → Assignment required
  = Yes**, then under *Users and groups* add only the people who should use it. Nobody else
  can then get a sign-in token for the app at all — which also locks the face service.

Put the **Application (client) ID** into `CLIENT_ID` in `shared/zd-config.js` (by pull request).

### 3. The face service in AWS (CloudShell, Sydney `ap-southeast-2`)
Same steps as `cg-staff-face-api` in CG HUBS. Run each command on its own.

**Collections**
```
aws rekognition create-collection --collection-id zd-staff --region ap-southeast-2
aws rekognition create-collection --collection-id zd-licensees --region ap-southeast-2
```
**Role** (logs + these two collections only)
```
ACCOUNT=$(aws sts get-caller-identity --query Account --output text); echo $ACCOUNT
```
```
aws iam create-role --role-name zd-face-api-role --assume-role-policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"lambda.amazonaws.com"},"Action":"sts:AssumeRole"}]}'
```
```
aws iam attach-role-policy --role-name zd-face-api-role --policy-arn arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole
```
```
aws iam put-role-policy --role-name zd-face-api-role --policy-name zd-rekognition-access --policy-document "{\"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",\"Action\":[\"rekognition:SearchFacesByImage\",\"rekognition:IndexFaces\",\"rekognition:DeleteFaces\",\"rekognition:ListFaces\"],\"Resource\":[\"arn:aws:rekognition:ap-southeast-2:$ACCOUNT:collection/zd-staff\",\"arn:aws:rekognition:ap-southeast-2:$ACCOUNT:collection/zd-licensees\"]},{\"Effect\":\"Allow\",\"Action\":\"rekognition:DetectFaces\",\"Resource\":\"*\"}]}"
```
**Function** (replace `<<CLIENT_ID>>` with the ZD Licensing client ID)
```
curl -sSo index.mjs https://raw.githubusercontent.com/marcusappdev/ZD_Systems/main/aws/zd-face-api/index.mjs && zip -q function.zip index.mjs && ls -l function.zip
```
```
aws lambda create-function --function-name zd-face-api --runtime nodejs22.x --handler index.handler --zip-file fileb://function.zip --role arn:aws:iam::$ACCOUNT:role/zd-face-api-role --timeout 15 --memory-size 256 --region ap-southeast-2 --environment "Variables={TENANT_ID=ea9e105c-2df6-47ef-a8e3-b4aa1d788423,CLIENT_ID=<<CLIENT_ID>>,ADMIN_USERS=mscully@concept.com.pg}"
```
If it says the role "cannot be assumed", wait 10 seconds and run it again.

**Web address** (only the GitHub Pages site may call it from a browser)
```
aws lambda create-function-url-config --function-name zd-face-api --auth-type NONE --region ap-southeast-2 --cors '{"AllowOrigins":["https://marcusappdev.github.io"],"AllowMethods":["POST"],"AllowHeaders":["authorization","content-type"],"MaxAge":86400}'
```
```
aws lambda add-permission --function-name zd-face-api --statement-id FunctionURLAllowPublicAccess --action lambda:InvokeFunctionUrl --principal "*" --function-url-auth-type NONE --region ap-southeast-2
```
```
aws lambda add-permission --function-name zd-face-api --statement-id FunctionURLInvokeAllowPublicAccess --action lambda:InvokeFunction --principal "*" --invoked-via-function-url --region ap-southeast-2
```
**Test** — without a sign-in it must refuse:
```
URL=$(aws lambda get-function-url-config --function-name zd-face-api --region ap-southeast-2 --query FunctionUrl --output text); echo $URL
curl -s -X POST $URL -H "content-type: application/json" -d '{"action":"status"}'
```
Expected: `{"error":"Missing sign-in token","code":"UNAUTHORISED"}`. Put the URL into
`ZD_FACE_API` in `shared/zd-config.js` (by pull request).

| Lambda setting | Value |
|---|---|
| `TENANT_ID`, `CLIENT_ID` | As in `shared/zd-config.js` |
| `ADMIN_USERS` | Comma-separated sign-ins who can list/reset faces |
| `STAFF_COLLECTION` / `LICENSEE_COLLECTION` | Optional, default `zd-staff` / `zd-licensees` |
| `MATCH_THRESHOLD` | Optional, default `90` (sign-in check and duplicate warning) |
| `SEARCH_THRESHOLD` | Optional, default `85` (Find by face) |

**Updating the code later**, after a change to `index.mjs` is merged:
```
curl -sSo index.mjs https://raw.githubusercontent.com/marcusappdev/ZD_Systems/main/aws/zd-face-api/index.mjs && zip -q function.zip index.mjs && aws lambda update-function-code --function-name zd-face-api --zip-file fileb://function.zip --region ap-southeast-2 --query LastUpdateStatus
```

## Back-capture: reading the old paper files automatically

The **Back-capture** screen turns the lever-arch files (PTB, Delivery Docket, NOD scans) into
holders and licences. **Read automatically** sends the pages of one set to Claude on Amazon
Bedrock (Australian regions, nothing stored) through ZD's own **zd-reader** stack in the
Concept-RPYC-POC account. It fills the form; the person checks each value and nothing is saved
until **Save**. The fields and instructions live in the app (`capReadRequest` in
`shared/zd-capture.js`); the stack is generic. Off until `ZD_READ_API` is set and
`ZD_RULES.AUTO_READ` is `true` - see [aws/zd-reader/README.md](aws/zd-reader/README.md).

## Shop (point of sale)

**Shop** in the menu. It replaces MYOB RetailManager for the shop; the accounts are in Xero, which takes the shop's invoices and takings as draft invoices.

| Tab | Who | What |
|---|---|---|
| Locations | Admin | The shops (with tills) and warehouses (stock only). Each shop can have its own address and phone on receipts and documents, a short code, and its Xero tracking option. The first shop in the list is the main one |
| Till | Admin, Officer | Scan a barcode (or type to search), choose the customer, **Pay** (F9): cash, EFTPOS, bank transfer, cheque, or a split. Change is worked out. Prints an 80mm till slip or an A4 tax invoice |
| Quotes & invoices | Admin, Officer | Quotations and invoices in ZD's own layout and numbering (20201013-1). A line can be a **package**: one price with included items (pistol + ammunition + holster + case). *Make it an invoice* turns a quotation into a proforma invoice; *Take payment* puts the invoice on the till, where the licence checks, serial numbers and stock work as for any sale, and it then prints as a tax invoice. Terms and bank details are set in the app (kept in SharePoint, not in this public repo) |
| Items | everyone (Admin edits) | The item list with stock on hand; low stock / none in stock / licence filters; adjust stock |
| Labels | Admin, Officer | Product barcode labels on plain A4 (or label sheets): barcode, its number, description and price ("K88.00 inc Tax"), like ZD's own. **3 across × 8 = 24 per page (ZD's usual, the default)**, 2 across (14), 3 across (21) or small 3 across (30); light cutting lines; start part-way down a used label sheet. Add items by scanning, all units of a goods received note, or *Print labels* on an item. 13-digit retail barcodes (and 12-digit UPC) print as EAN-13, ZD's own short codes as Code 128 |
| Goods received | Admin, Officer | Book in a delivery from a supplier: a numbered goods received note (GRN-20261210-1) with the supplier, their invoice / docket no, the location it arrived at and the date. Scan each item; firearms go one line each with the serial number. Saving puts the stock on at that location. Admin sees and sets the costs (and can update the items' costs from them) and can cancel a GRN booked in by mistake. Warns if the same supplier invoice was already booked in. Prints for signing; CSV of deliveries by date |
| Stock | Admin | Stock take (print a blind count sheet, type the counts, post the differences), recent movements |
| Transfers | Admin, Officer | A transfer docket from one location to another: *Send* takes the stock off the sending location (in transit), *Receive* puts what arrived on at the other end, short items are recorded. Firearms go one line each with the serial number. The docket prints for signing at both ends |
| Sales | everyone (Admin refunds) | Receipts by date: view, reprint 80mm or A4, refund (back on the shelf or not) |
| Reports | everyone | Takings (by payment, department, staff, till), sales by item (margin for Admin), stock on hand, low stock, **firearms & ammunition sold** |
| Xero export | Admin | A CSV of draft invoices for Xero with the same columns as PSP HUB: each invoice line, plus each day's till takings as one invoice to *Cash Sales* (POS-date, by department). Sales that paid an invoice are left out of the takings because the invoice itself goes. In Xero: Sales → Invoices → Import, **Tax inclusive**. Exported invoices and days are marked so they're not sent twice. Account code and tax types: `ZD_SHOP.XERO` |
| Import items | Admin | Loads the item export from MYOB RetailManager (`Stock*.txt`), matched by barcode |

**Licence checks at the till.** Items in the *Firearms* department need a licence holder from the register,
the firearm's **serial number** and the **Permit to Buy** number. *Ammo* and *Magazine* items need a holder with a
**current** licence (active or expiring); otherwise the sale is stopped. Departments and rules are in `ZD_SHOP` in
`shared/zd-config.js`; an item can override its department on its own record. After a firearm sale, **Create licence**
opens a new licence for the buyer with the firearm, permit and receipt filled in.

**How stock is kept.** Nothing is overwritten: stock on hand = the item's opening quantity + deliveries,
adjustments, stock-take corrections and transfers (`ZD_StockMoves`) − sales + refunds put back on the shelf
(`ZD_Sales`, one row per receipt, with its lines). Every one of them records its **location**, so stock is known
per shop and warehouse; a till sells from its own shop. So two tills, or a till that was offline, can never lose each other's sales.

**Each computer is a till** with its own code (T1, T2 …) and its shop, set under *Till settings*; it starts every receipt number
(T1-261206-001). Sales made offline wait on the computer and are sent in order, like everything else.

**Paying:** for EFTPOS the till asks which bank's machine took it (BSP or Kina Bank, `PAY_BANKS`), and the bank
shows on the receipt, refunds and the takings report. A buyer who **withholds the GST under GST Act s65A** (e.g. a government department) is ticked on the payment
screen (or on a quotation / invoice). The invoice is still the full price with GST (K11,000 with K1,000 GST),
then shows "Less: GST withheld under Section 65A (K1,000)" and the amount payable (K10,000), which is all the
till asks for; the buyer pays the GST to IRC. The sale is logged, the takings report shows the GST withheld and
what was received, and Xero gets the full invoice with GST as normal.

**Till takings to Xero:** on the Xero export tab, **Till takings** has three choices. **One invoice per receipt**
(the default, matching ZD's sample file): the customer and licence no is the Xero contact (Cash Sales if not
named), the receipt no is the invoice no, POS-date-shop code is the reference, and each item is a line (code,
serial and PTB, discount, s65A GST withheld, how it was paid, department); a refund goes as a credit note.
**One invoice per day, line by line**, or **one invoice per day, by department** (to Cash Sales). Dates go as
DD/MM/YYYY (`ZD_SHOP.XERO.DATE_FORMAT`); the default choice is `ZD_SHOP.XERO.TILL_DETAIL`.

**Prices** include GST (10%), costs exclude it, as in MYOB. Money is worked in toea, so totals never drift. Only the
roles in `DISCOUNT_ROLES` (Admin) can change a price or give a discount at the till. The shop's name, address, phone,
**TIN** and GST number in `ZD_SHOP` print on every tax invoice (taken from ZD's own letterhead).

**Receipt printer (80mm):** in the print window choose the receipt printer, *Margins: None*, headers and footers off.

## Production: ZD Systems' own tenant (ZD Licensing)

| | Production | POC |
|---|---|---|
| Tenant | ZD Licensing (zdlicensing.com) `ef15f83d-1d72-4f90-9b2a-3b14266ddd25` | Concept Group `ea9e105c-2df6-47ef-a8e3-b4aa1d788423` |
| Site | `zdlicensing.sharepoint.com/sites/ZD_Licensing` | `conceptcompg.sharepoint.com/sites/ZD_POC` |
| Web address | `https://app.zdlicensing.com/` | `https://marcusappdev.github.io/ZD_Systems/` |
| Face service | `zd-face-api-prod` (collections `zd-prod-staff`, `zd-prod-licensees`) | `zd-face-api` (`zd-staff`, `zd-licensees`) |
| Back-capture reader | stack `zd-reader-prod` | stack `zd-reader` |

Both run from this one repository: `shared/zd-config.js` holds both sites in `ZD_SITES` and picks one
by the web address. Until the custom domain is live, open production with
`https://marcusappdev.github.io/ZD_Systems/?env=prod` (remembered on that computer; `?env=auto` goes back).
Both AWS services stay in the Concept-RPYC-POC account (Sydney) for now. **Never touch DPM's `dpm-reader`.**

Do everything in the ZD Licensing tenant in an **Incognito** window signed in as `admin@zdlicensing.com`.
PowerShell sign-ins for production open your normal browser: choose **Use another account** and sign in as
`admin@zdlicensing.com`. (Device-code sign-in is blocked by the tenant's security defaults, error 530035.)

### P1. PnP app for PowerShell (done 20 Dec 2026)
`Register-PnPEntraIDAppForInteractiveLogin -ApplicationName "PnP PowerShell (ZD)" -Tenant zdlicensing.onmicrosoft.com -DeviceLogin`
→ client ID `3cbf3f36-92ac-4c16-aa2a-0cb4f4d813ec`. Check in Entra → **App registrations → PnP PowerShell (ZD) →
Authentication**: the redirect URI `http://localhost` must be there (it is by default).

### P2. SharePoint site and lists
Run `setup/Setup-ZD-Licensing.ps1` with `$Target = "PROD"` (the default). Site owner `admin@zdlicensing.com`.

### P3. Entra app "ZD Licensing" (SPA) in the ZD Licensing tenant
As in section 2 above, with **both** redirect URIs: `https://app.zdlicensing.com/` and
`https://marcusappdev.github.io/ZD_Systems/`. Assignment required = Yes; the plan is Entra ID Free, so users
are added one by one (no groups). Put its client ID in `ZD_SITES.prod.CLIENT_ID` (by pull request).

### P4. Copy the settings from the POC
Run `setup/Copy-ZD-Settings.ps1`: card backgrounds (print formats), codes (incl. ShopText) and locations.
Everything else starts empty — holders, licences, photos, documents, staff, activity log and all shop data
(the inventory is loaded at go-live).

### P5. Face service `zd-face-api-prod` (CloudShell, Sydney)
As in section 3, run each command on its own, with these names (the POC's `zd-face-api` is left as it is):
```
aws rekognition create-collection --collection-id zd-prod-staff --region ap-southeast-2
aws rekognition create-collection --collection-id zd-prod-licensees --region ap-southeast-2
```
```
ACCOUNT=$(aws sts get-caller-identity --query Account --output text); echo $ACCOUNT
```
```
aws iam create-role --role-name zd-face-api-prod-role --assume-role-policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"lambda.amazonaws.com"},"Action":"sts:AssumeRole"}]}'
```
```
aws iam attach-role-policy --role-name zd-face-api-prod-role --policy-arn arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole
```
```
aws iam put-role-policy --role-name zd-face-api-prod-role --policy-name zd-prod-rekognition-access --policy-document "{\"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",\"Action\":[\"rekognition:SearchFacesByImage\",\"rekognition:IndexFaces\",\"rekognition:DeleteFaces\",\"rekognition:ListFaces\"],\"Resource\":[\"arn:aws:rekognition:ap-southeast-2:$ACCOUNT:collection/zd-prod-staff\",\"arn:aws:rekognition:ap-southeast-2:$ACCOUNT:collection/zd-prod-licensees\"]},{\"Effect\":\"Allow\",\"Action\":\"rekognition:DetectFaces\",\"Resource\":\"*\"}]}"
```
```
curl -sSo index.mjs https://raw.githubusercontent.com/marcusappdev/ZD_Systems/main/aws/zd-face-api/index.mjs && zip -q function.zip index.mjs && ls -l function.zip
```
Replace `<<CLIENT_ID>>` with the client ID from P3:
```
aws lambda create-function --function-name zd-face-api-prod --runtime nodejs22.x --handler index.handler --zip-file fileb://function.zip --role arn:aws:iam::$ACCOUNT:role/zd-face-api-prod-role --timeout 15 --memory-size 256 --region ap-southeast-2 --environment '{"Variables":{"TENANT_ID":"ef15f83d-1d72-4f90-9b2a-3b14266ddd25","CLIENT_ID":"<<CLIENT_ID>>","ADMIN_USERS":"admin@zdlicensing.com,rdolores@zdlicensing.com","STAFF_COLLECTION":"zd-prod-staff","LICENSEE_COLLECTION":"zd-prod-licensees"}}'
```
```
aws lambda create-function-url-config --function-name zd-face-api-prod --auth-type NONE --region ap-southeast-2 --cors '{"AllowOrigins":["https://app.zdlicensing.com","https://marcusappdev.github.io"],"AllowMethods":["POST"],"AllowHeaders":["authorization","content-type"],"MaxAge":86400}'
```
```
aws lambda add-permission --function-name zd-face-api-prod --statement-id FunctionURLAllowPublicAccess --action lambda:InvokeFunctionUrl --principal "*" --function-url-auth-type NONE --region ap-southeast-2
```
```
aws lambda add-permission --function-name zd-face-api-prod --statement-id FunctionURLInvokeAllowPublicAccess --action lambda:InvokeFunction --principal "*" --invoked-via-function-url --region ap-southeast-2
```
Test as in section 3 (`--function-name zd-face-api-prod`), then put the URL in `ZD_SITES.prod.FACE_API`.
After a change to `index.mjs`, update **both** functions (`zd-face-api` and `zd-face-api-prod`).

### P6. Back-capture reader `zd-reader-prod`
From `aws/zd-reader` in CloudShell (see its README), with the **new stack name**:
```
aws cloudformation deploy --region ap-southeast-2 --stack-name zd-reader-prod --template-file zd-reader.yaml --capabilities CAPABILITY_IAM --parameter-overrides TenantId=ef15f83d-1d72-4f90-9b2a-3b14266ddd25 ClientId=<<CLIENT_ID>> "AllowedOrigin=https://app.zdlicensing.com,https://marcusappdev.github.io" ModelId=au.anthropic.claude-haiku-4-5-20251001-v1:0
```
Its `ReadUrl` output goes in `ZD_SITES.prod.READ_API`. It shares the account's Bedrock limit and the
US$20 monthly spend limit with the POC and DPM.

### P7. Web address app.zdlicensing.com
1. Where zdlicensing.com's DNS is kept, add a **CNAME** record: `app` → `marcusappdev.github.io`.
2. GitHub → this repository → **Settings → Pages → Custom domain** = `app.zdlicensing.com`, then
   **Enforce HTTPS** once the certificate is ready.
3. From then on `marcusappdev.github.io/ZD_Systems/` forwards to `app.zdlicensing.com`, which opens
   production. The POC is still reachable with `?env=poc`.

### P8. Users and go-live
- For each person: a Business Standard user in ZD Licensing, add them to the **ZD Licensing** Enterprise app
  and to the site's **ZD Licensing Office** group. The first Admin to sign in adds the staff on the **Staff** page.
- Each person enrols their face on first sign-in. On each computer, set the card printer offsets (Settings) and
  each till's code and shop again — they are kept per computer and per site.
- Then the shop's *Before go-live* list: Xero tracking category, item import, stock take.

## How changes are made

1. Every change is made on its own branch and arrives as a **pull request**.
2. The pull request is reviewed (**Files changed** tab) and merged into `main`.
3. GitHub Pages publishes `main` automatically within a few minutes.
4. To undo a change, open the merged pull request and click **Revert**.

## Rules for this repository

- **This repository is public.** Only IDs and addresses belong here — never passwords,
  licence holders, photos, staff data or customer data.
- Settings live in one place: `shared/zd-config.js`.
- Dates are plain `YYYY-MM-DD` text built from local calendar parts, never `toISOString()`.

Tests: `node --test tests/*.test.js`

© Concept Group Limited
