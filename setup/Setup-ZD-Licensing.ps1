# =====================================================================
#  ZD Licensing - set up the SharePoint site, lists and libraries
#
#  WHAT IT DOES (it pauses before each step - press Enter to go on):
#    1. Creates the site ($SitePath below - private, no Microsoft 365 group)
#       - skipped if it exists
#    2. Creates the lists:  ZD_Holders, ZD_Licences, ZD_Firearms (old), ZD_Staff, ZD_Activity, ZD_Codes,
#       and for the Shop (point of sale): ZD_Locations, ZD_Items, ZD_Sales, ZD_StockMoves, ZD_Quotes
#    3. Creates the libraries:  ZD_LicencePhotos, ZD_CardBackgrounds, ZD_Documents
#    4. Creates the SharePoint group "ZD Licensing Office" with Edit rights
#       and adds you to it
#    No other site, list or group is touched.
#
#  SAFE TO RE-RUN: every step checks first and skips what already exists
#  (missing columns are added to lists that are already there).
#
#  TWO SITES: set $Target below before running.
#    "PROD" - ZD Systems' own tenant "ZD Licensing" (zdlicensing.com),
#             site /sites/ZD_Licensing. Sign in as admin@zdlicensing.com.
#             It shows a code instead of opening a browser: type the code at
#             https://microsoft.com/devicelogin in your INCOGNITO window, so
#             you can't sign in to Concept by mistake.
#    "POC"  - the proof of concept on Concept Group's tenant, /sites/ZD_POC.
#  -Prefix stays "ZD_".
#
#  NEEDS: PowerShell 7 and PnP.PowerShell (the same set-up as before).
#  If a step shows red text, stop and send Claude a screenshot.
# =====================================================================

$ErrorActionPreference = "Stop"

$Target      = "PROD"      # "PROD" (ZD Licensing tenant) or "POC" (Concept Group)

if ($Target -eq "PROD") {
    $TenantName  = "zdlicensing"
    $SitePath    = "/sites/ZD_Licensing"
    $SiteTitle   = "ZD Licensing"
    $ClientId    = "3cbf3f36-92ac-4c16-aa2a-0cb4f4d813ec"   # PnP app "PnP PowerShell (ZD)" in ZD Licensing
    $Owner       = "admin@zdlicensing.com"
    $TenantId    = "ef15f83d-1d72-4f90-9b2a-3b14266ddd25"
    $DeviceLogin = $true                                    # code typed in the Incognito window
} elseif ($Target -eq "POC") {
    $TenantName  = "conceptcompg"
    $SitePath    = "/sites/ZD_POC"
    $SiteTitle   = "ZD Licensing (POC)"
    $ClientId    = "38ab6537-f037-49a3-9837-af7aab9b5ca1"   # your PnP app registration (Concept)
    $Owner       = "mscully@concept.com.pg"
    $TenantId    = "ea9e105c-2df6-47ef-a8e3-b4aa1d788423"
    $DeviceLogin = $false
} else { throw "Set `$Target to PROD or POC at the top of the script" }
$Prefix      = "ZD_"
$OfficeGroup = "ZD Licensing Office"

$SiteUrl  = "https://$TenantName.sharepoint.com$SitePath"
$AdminUrl = "https://$TenantName-admin.sharepoint.com"

function Pause-Step($text) {
    Write-Host ""
    Write-Host "------------------------------------------------------------" -ForegroundColor DarkGray
    Write-Host $text -ForegroundColor Cyan
    Read-Host "Press Enter to continue (or Ctrl+C to stop)" | Out-Null
}
function Ok($text)   { Write-Host "  OK  $text" -ForegroundColor Green }
function Skip($text) { Write-Host "  --  $text (already there)" -ForegroundColor DarkYellow }

Import-Module PnP.PowerShell

# Sign in to a SharePoint address: PROD shows a code for the Incognito window, POC opens the browser
function Connect-ZD($url) {
    if ($DeviceLogin) { Connect-PnPOnline -Url $url -DeviceLogin -ClientId $ClientId -Tenant $TenantId }
    else              { Connect-PnPOnline -Url $url -Interactive -ClientId $ClientId }
}

Write-Host ""
Write-Host "  Target: $Target  ->  https://$TenantName.sharepoint.com$SitePath" -ForegroundColor Yellow

# ---------------------------------------------------------------------
Pause-Step "STEP 1 of 4 - Create the site $SitePath (you'll be asked to sign in)"
Connect-ZD $AdminUrl
$site = $null
try { $site = Get-PnPTenantSite -Identity $SiteUrl -ErrorAction Stop } catch { $site = $null }
if ($site) {
    Skip "Site $SiteUrl"
} else {
    Write-Host "  Creating the site - this can take a minute or two..."
    New-PnPSite -Type TeamSiteWithoutMicrosoft365Group -Title $SiteTitle -Url $SiteUrl -Owner $Owner -Wait | Out-Null
    Ok "Site created: $SiteUrl"
}

Connect-ZD $SiteUrl

# Helpers ---------------------------------------------------------------
function Ensure-List($name, $template, $description) {
    $found = $null; try { $found = Get-PnPList -Identity $name -ErrorAction Stop } catch { $found = $null }
    if ($found) { Skip "List $name"; return }
    New-PnPList -Title $name -Url $name -Template $template -EnableVersioning | Out-Null
    Set-PnPList -Identity $name -Description $description | Out-Null
    Ok "List $name"
}
# Plain text column ("Text", up to 255) or long text ("Note") or number ("Number")
function Ensure-Field($list, $name, $type, [switch]$Indexed) {
    $f = $null; try { $f = Get-PnPField -List $list -Identity $name -ErrorAction Stop } catch { $f = $null }
    if ($f) { Skip "  $list.$name" }
    else {
        Add-PnPField -List $list -DisplayName $name -InternalName $name -Type $type -AddToDefaultView | Out-Null
        Ok "  $list.$name"
    }
    if ($Indexed) { Set-PnPField -List $list -Identity $name -Values @{ Indexed = $true } | Out-Null }
}
function Set-TitleName($list, $label) {
    Set-PnPField -List $list -Identity "Title" -Values @{ Title = $label } | Out-Null
}

# ---------------------------------------------------------------------
Pause-Step "STEP 2 of 4 - Create the lists ${Prefix}Holders, ${Prefix}Licences, ${Prefix}Firearms, ${Prefix}Staff, ${Prefix}Activity, ${Prefix}Codes and the Shop lists"
# Dates are stored as plain text YYYY-MM-DD (no time-zone shift), like the other Hubs.

# Licence holders - a person, or a company (with its owner / CEO). Photo and face record belong here.
$H = "${Prefix}Holders"
Ensure-List $H "GenericList" "Licence holders - one row per person (ZD Licensing app)"
Set-TitleName $H "Name"
foreach ($c in "Surname","GivenNames","MiddleName","DateOfBirth","Sex","Phone","Email","PhotoItemId","PhotoDate",
               "FaceId","FaceStatus","FaceDate","CapturedBy") { Ensure-Field $H $c "Text" }
# Company holders: the company's details (the person fields hold its owner / CEO)
foreach ($c in "HolderKind","CompanyName","CompanyRegNo","RepRole") { Ensure-Field $H $c "Text" }
# The holder's licence number - every one of their licences shows it (357, C677, LTC677)
Ensure-Field $H "LicenceNo" "Text" -Indexed
foreach ($c in "Address","Notes","PhotoUrl","FaceNote") { Ensure-Field $H $c "Note" }
Ensure-Field $H "ClientRef" "Text" -Indexed

# Licences - one per firearm, each with its own number, purpose, dates and card
$L = "${Prefix}Licences"
Ensure-List $L "GenericList" "Firearms licences - one row per licence = one firearm (ZD Licensing app)"
Set-TitleName $L "Licence no"
foreach ($c in "Surname","GivenNames","DateOfBirth","Sex","Phone","Email","LicenceType","LicenceStatus",
               "IssueDate","ExpiryDate","PhotoItemId","PhotoDate","FaceId","FaceStatus","FaceDate",
               "CardBackground","CardOrientation","LastPrinted","CapturedBy") { Ensure-Field $L $c "Text" }
foreach ($c in "Address","Notes","PhotoUrl","FaceNote") { Ensure-Field $L $c "Note" }
Ensure-Field $L "PrintCount" "Number"
foreach ($c in "SerialNo","Make","Model","FirearmType","Calibre","Purpose","Class","BarcodeNo") { Ensure-Field $L $c "Text" }
# Licences to carry (LTC): the person carrying one of the company's firearms
foreach ($c in "CarrierSurname","CarrierGivenNames","CarrierMiddleName","CarrierDOB","CarrierSex","CarrierPhone") { Ensure-Field $L $c "Text" }
Ensure-Field $L "CarrierAddress" "Note"
Ensure-Field $L "CarryForRef" "Text" -Indexed
Ensure-Field $L "CarrierRef" "Text" -Indexed     # the carrier's own holder record, when they have one - their LC number follows it
# Back-capture of the paper files: Permit to Buy, Delivery Docket, Notice of Disposal
foreach ($c in "Capacity","PTBNo","PTBDate","ReceiptNo","OfficeOfIssue","DeliveredDate","NODDate","PrevOwner","PrevLicenceNo") { Ensure-Field $L $c "Text" }
Ensure-Field $L "PrevOwnerRef" "Text" -Indexed   # the previous owner's holder record (e.g. ZD SYSTEMS), when they're in the register
Ensure-Field $L "SourceFile" "Note"              # the scanned file names the licence was captured from
Ensure-Field $L "HolderRef" "Text" -Indexed
Ensure-Field $L "ClientRef" "Text" -Indexed

$F = "${Prefix}Firearms"
Ensure-List $F "GenericList" "Firearms recorded on each licence"
Set-TitleName $F "Serial no"
foreach ($c in "LicenceNo","FirearmType","Make","Model","Calibre","Purpose","Removed") { Ensure-Field $F $c "Text" }
Ensure-Field $F "LicenceRef" "Text" -Indexed
Ensure-Field $F "ClientRef" "Text" -Indexed

$S = "${Prefix}Staff"
Ensure-List $S "GenericList" "Who can use ZD Licensing, and their role (Admin, Officer, Viewer)"
Set-TitleName $S "Name"
foreach ($c in "Email","HubRole","StaffStatus") { Ensure-Field $S $c "Text" }
Ensure-Field $S "ClientRef" "Text" -Indexed

# Class, Purpose and Type codes - kept by Admins on the app's Codes page
$CodesList = "${Prefix}Codes"
Ensure-List $CodesList "GenericList" "Class, Purpose and firearm Type codes offered on the licence form (ZD Licensing app)"
Set-TitleName $CodesList "Code"
foreach ($c in "Description","Active") { Ensure-Field $CodesList $c "Text" }
Ensure-Field $CodesList "SortOrder" "Number"
Ensure-Field $CodesList "CodeSet" "Text" -Indexed
Ensure-Field $CodesList "ClientRef" "Text" -Indexed

$A = "${Prefix}Activity"
Ensure-List $A "GenericList" "Activity log - sign-ins, licence changes, photos, cards printed"
Set-TitleName $A "Action"
foreach ($c in "LicenceNo","ActivityBy","ActivityAt") { Ensure-Field $A $c "Text" }
Ensure-Field $A "Details" "Note"
Ensure-Field $A "LicenceRef" "Text" -Indexed
Ensure-Field $A "HolderRef" "Text" -Indexed
Ensure-Field $A "ClientRef" "Text" -Indexed
Ensure-Field $A "ActivityAt" "Text" -Indexed     # the Reports activity log searches by date

# ---- Shop (point of sale) ----
# Locations: the shops (with tills) and warehouses (stock only). Every sale, stock movement
# and document records its location; the first shop in the list is the main one.
$LO = "${Prefix}Locations"
Ensure-List $LO "GenericList" "Shop locations - shops and warehouses (ZD Shop point of sale)"
Set-TitleName $LO "Name"
foreach ($c in "LocCode","LocType","Phone","XeroOption","Active") { Ensure-Field $LO $c "Text" }
Ensure-Field $LO "SortOrder" "Number"
Ensure-Field $LO "Address" "Note"
Ensure-Field $LO "ClientRef" "Text" -Indexed

# Items: one row per item. Sell includes GST, Cost excludes it (as in MYOB).
# OpeningQty = stock when the item was loaded; stock on hand is worked out from it,
# the stock movements and the sales, so nothing is ever overwritten.
$IT = "${Prefix}Items"
Ensure-List $IT "GenericList" "Shop items - one row per item (ZD Shop point of sale)"
Set-TitleName $IT "Description"
foreach ($c in "Department","Category1","Brand","TypeCode","TaxCode","Control","Service","TrackSerial","Inactive","OpeningDate","OpeningLoc") { Ensure-Field $IT $c "Text" }
foreach ($c in "Sell","Cost","MinQty","OpeningQty") { Ensure-Field $IT $c "Number" }
Ensure-Field $IT "ExtendedDesc" "Note"
Ensure-Field $IT "Barcode" "Text" -Indexed
Ensure-Field $IT "ClientRef" "Text" -Indexed

# Sales and refunds: one row each. The lines and payments are kept on the row (as JSON).
$SA = "${Prefix}Sales"
Ensure-List $SA "GenericList" "Shop sales and refunds - one row per receipt (ZD Shop point of sale)"
Set-TitleName $SA "Receipt no"
foreach ($c in "SaleTime","SoldBy","Till","CustomerName","CustomerPhone","LicenceNo","PayMethod","SaleStatus","SourceRef","GstFree") { Ensure-Field $SA $c "Text" }
foreach ($c in "ItemCount","Total","GST","Discount","Change") { Ensure-Field $SA $c "Number" }
foreach ($c in "Lines","Payments","Notes") { Ensure-Field $SA $c "Note" }
Ensure-Field $SA "SaleDate" "Text" -Indexed      # the Sales screen and reports search by date
Ensure-Field $SA "HolderRef" "Text" -Indexed
Ensure-Field $SA "RefundOf" "Text" -Indexed
Ensure-Field $SA "LocRef" "Text" -Indexed        # the shop the sale was made in
Ensure-Field $SA "ClientRef" "Text" -Indexed

# Stock movements: deliveries received, adjustments and stock-take corrections (+ adds, - removes)
$SM = "${Prefix}StockMoves"
Ensure-List $SM "GenericList" "Shop stock movements - deliveries, adjustments, stock takes (ZD Shop point of sale)"
Set-TitleName $SM "Movement"
foreach ($c in "Barcode","ItemName","MoveDate","MovedBy","Reference","SerialNo") { Ensure-Field $SM $c "Text" }
Ensure-Field $SM "LocRef" "Text" -Indexed        # the location whose stock changed
foreach ($c in "Qty","UnitCost") { Ensure-Field $SM $c "Number" }
Ensure-Field $SM "Reason" "Note"
Ensure-Field $SM "ItemRef" "Text" -Indexed
Ensure-Field $SM "ClientRef" "Text" -Indexed

# Quotations and invoices (Kind = Quote / Invoice), lines as JSON. "TillDay" rows record each
# day of till takings already exported to Xero.
$QU = "${Prefix}Quotes"
Ensure-List $QU "GenericList" "Shop quotations, invoices and stock transfers (ZD Shop point of sale)"
Set-TitleName $QU "Number"
foreach ($c in "Kind","DueDate","CustomerName","Attn","Phone","Email","LicenceNo","Reference","DocStatus","FromRef","FromNo",
               "InvoiceRef","InvoiceNo","SaleRef","SaleNo","PaidDate","PreparedBy","XeroExported",
               "LocRef","FromLoc","ToLoc","ReceivedDate","ReceivedBy","GstFree") { Ensure-Field $QU $c "Text" }
foreach ($c in "Total","GST") { Ensure-Field $QU $c "Number" }
foreach ($c in "Address","Lines","Notes") { Ensure-Field $QU $c "Note" }
Ensure-Field $QU "DocDate" "Text" -Indexed
Ensure-Field $QU "HolderRef" "Text" -Indexed
Ensure-Field $QU "ClientRef" "Text" -Indexed

# ---------------------------------------------------------------------
Pause-Step "STEP 3 of 4 - Create the libraries ${Prefix}LicencePhotos, ${Prefix}CardBackgrounds and ${Prefix}Documents"
Ensure-List "${Prefix}LicencePhotos" "DocumentLibrary" "Licence holders' photos (one folder per licence)"
$B = "${Prefix}CardBackgrounds"
Ensure-List $B "DocumentLibrary" "ID card background pictures. Best size 1012 x 638 px (or 638 x 1012 upright)"
foreach ($c in "Orientation","TextColour","ShowHeader","Active","TextPanel","Layout","Preprinted") { Ensure-Field $B $c "Text" }

# Documents attached to a licence holder or to one of their licences (a folder per holder)
$DocLib = "${Prefix}Documents"
Ensure-List $DocLib "DocumentLibrary" "Documents attached to licence holders and their licences (ZD Licensing app)"
foreach ($c in "DocType","DocDate","HolderName","LicenceNo","OriginalName","UploadedBy","UploadedAt") { Ensure-Field $DocLib $c "Text" }
Ensure-Field $DocLib "DocDescription" "Note"
Ensure-Field $DocLib "HolderRef" "Text" -Indexed
Ensure-Field $DocLib "LicenceRef" "Text" -Indexed
Ensure-Field $DocLib "ClientRef" "Text" -Indexed

# ---------------------------------------------------------------------
Pause-Step "STEP 4 of 4 - Create the SharePoint group '$OfficeGroup' (Edit rights) and add you"
$g = $null; try { $g = Get-PnPGroup -Identity $OfficeGroup -ErrorAction Stop } catch { $g = $null }
if ($g) { Skip "Group $OfficeGroup" }
else {
    New-PnPGroup -Title $OfficeGroup -Description "People who use the ZD Licensing app" | Out-Null
    Set-PnPGroupPermissions -Identity $OfficeGroup -AddRole "Edit" | Out-Null
    Ok "Group $OfficeGroup (Edit)"
}
Add-PnPGroupMember -Group $OfficeGroup -LoginName $Owner | Out-Null
Ok "Added $Owner to $OfficeGroup"

Write-Host ""
Write-Host "All done. shared/zd-config.js (ZD_SITES) should already hold these values:" -ForegroundColor Cyan
Write-Host "  TENANT_ID: `"$TenantId`""
Write-Host "  SP_HOST:   `"$TenantName.sharepoint.com`""
Write-Host "  SITE_PATH: `"$SitePath`""
Write-Host ""
Write-Host "Add the other users to the group in the browser: site Settings (gear) > Site permissions >" -ForegroundColor Cyan
Write-Host "Advanced permissions settings > '$OfficeGroup' > New > Add users." -ForegroundColor Cyan
