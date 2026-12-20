# =====================================================================
#  ZD Licensing - copy the settings from the POC to the production site
#
#  FROM  conceptcompg.sharepoint.com/sites/ZD_POC        (Concept Group)
#  TO    zdlicensing.sharepoint.com/sites/ZD_Licensing   (ZD Licensing)
#
#  WHAT IT COPIES (it pauses before each step - press Enter to go on):
#    1. ZD_CardBackgrounds - the card backgrounds and print formats
#       (every picture with its Layout, Orientation, TextColour, ShowHeader,
#       TextPanel, Preprinted and Active settings)
#    2. ZD_Codes           - Class, Purpose, Type and DocType codes, and the
#                            ShopText set (quote terms and bank details)
#    3. ZD_Locations       - the shops and warehouses
#
#  NOT COPIED (production starts with them empty): holders, licences, the old
#  firearms list, photos, documents, staff, activity log, shop items, sales,
#  stock moves, quotes / invoices / goods received / transfers.
#
#  It only READS the POC site - nothing there is changed.
#  SAFE TO RE-RUN: rows already in production (same ClientRef) and pictures
#  already there (same file name) are skipped.
#
#  BEFORE RUNNING: run setup/Setup-ZD-Licensing.ps1 with $Target = "PROD"
#  first, so the production lists exist.
#
#  SIGNING IN (two sign-ins):
#    - Production first: a code is shown - open https://microsoft.com/devicelogin
#      in your INCOGNITO window, type the code, sign in as admin@zdlicensing.com.
#    - Then the POC: a browser window opens - sign in as mscully@concept.com.pg.
#
#  NEEDS: PowerShell 7 and PnP.PowerShell (the same set-up as before).
#  If a step shows red text, stop and send Claude a screenshot.
# =====================================================================

$ErrorActionPreference = "Stop"

# From: the POC (Concept Group)
$PocUrl      = "https://conceptcompg.sharepoint.com/sites/ZD_POC"
$PocClientId = "38ab6537-f037-49a3-9837-af7aab9b5ca1"    # PnP app in Concept Group

# To: production (ZD Licensing)
$ZdUrl       = "https://zdlicensing.sharepoint.com/sites/ZD_Licensing"
$ZdClientId  = "3cbf3f36-92ac-4c16-aa2a-0cb4f4d813ec"    # "PnP PowerShell (ZD)" in ZD Licensing
$ZdTenantId  = "ef15f83d-1d72-4f90-9b2a-3b14266ddd25"

$Prefix = "ZD_"

function Pause-Step($text) {
    Write-Host ""
    Write-Host "------------------------------------------------------------" -ForegroundColor DarkGray
    Write-Host $text -ForegroundColor Cyan
    Read-Host "Press Enter to continue (or Ctrl+C to stop)" | Out-Null
}
function Ok($text)   { Write-Host "  OK  $text" -ForegroundColor Green }
function Skip($text) { Write-Host "  --  $text (already there)" -ForegroundColor DarkYellow }

Import-Module PnP.PowerShell

# ---------------------------------------------------------------------
# Production first, WITHOUT -ReturnConnection: with it, PnP hides the device code
# (the code message is swallowed into the variable), so nothing appears to happen.
Pause-Step "SIGN IN 1 of 2 - production (a code is shown: type it at microsoft.com/devicelogin in the INCOGNITO window, as admin@zdlicensing.com)"
Connect-PnPOnline -Url $ZdUrl -DeviceLogin -ClientId $ZdClientId -Tenant $ZdTenantId
$zd = Get-PnPConnection
Ok "Signed in to $ZdUrl"

Pause-Step "SIGN IN 2 of 2 - the POC (a browser opens: sign in as mscully@concept.com.pg)"
$poc = Connect-PnPOnline -Url $PocUrl -Interactive -ClientId $PocClientId -ReturnConnection
Ok "Signed in to $PocUrl"

# The settings worth copying from a row: only these columns, and only when they have a value
function Pick-Values($item, $columns) {
    $v = @{}
    foreach ($c in $columns) {
        $x = $item.FieldValues[$c]
        if ($null -ne $x -and "$x" -ne "") { $v[$c] = $x }
    }
    return $v
}

# Copy the rows of one list, skipping any whose ClientRef (or, without one, Title) is already there
function Copy-ListRows($list, $columns) {
    $have = @{}
    foreach ($r in (Get-PnPListItem -List $list -PageSize 500 -Connection $zd)) {
        $k = $r.FieldValues["ClientRef"]; if (-not $k) { $k = "title:" + $r.FieldValues["Title"] }
        $have[$k] = $true
    }
    $added = 0; $skipped = 0
    foreach ($r in (Get-PnPListItem -List $list -PageSize 500 -Connection $poc)) {
        $k = $r.FieldValues["ClientRef"]; if (-not $k) { $k = "title:" + $r.FieldValues["Title"] }
        if ($have[$k]) { $skipped++; continue }
        Add-PnPListItem -List $list -Values (Pick-Values $r $columns) -Connection $zd | Out-Null
        $have[$k] = $true; $added++
    }
    Ok "$list - $added copied, $skipped already there"
}

# ---------------------------------------------------------------------
$B = "${Prefix}CardBackgrounds"
Pause-Step "STEP 1 of 3 - Copy the card backgrounds and print formats ($B)"
$bgCols = "Title","Orientation","TextColour","ShowHeader","Active","TextPanel","Layout","Preprinted"
$haveFiles = @{}
foreach ($r in (Get-PnPListItem -List $B -PageSize 500 -Connection $zd)) { $haveFiles[$r.FieldValues["FileLeafRef"]] = $true }
$added = 0; $skipped = 0
foreach ($r in (Get-PnPListItem -List $B -PageSize 500 -Connection $poc)) {
    if ($r.FileSystemObjectType -ne "File") { continue }
    $name = $r.FieldValues["FileLeafRef"]
    if ($haveFiles[$name]) { Skip "  $name"; $skipped++; continue }
    $stream = Get-PnPFile -Url $r.FieldValues["FileRef"] -AsMemoryStream -Connection $poc
    $stream.Position = 0
    Add-PnPFile -Folder $B -FileName $name -Stream $stream -Values (Pick-Values $r $bgCols) -Connection $zd | Out-Null
    $stream.Dispose()
    Ok "  $name"; $added++
}
Ok "$B - $added copied, $skipped already there"

# ---------------------------------------------------------------------
Pause-Step "STEP 2 of 3 - Copy the codes (${Prefix}Codes: Class, Purpose, Type, DocType and ShopText)"
Copy-ListRows "${Prefix}Codes" @("Title","Description","Active","SortOrder","CodeSet","ClientRef")

# ---------------------------------------------------------------------
Pause-Step "STEP 3 of 3 - Copy the shops and warehouses (${Prefix}Locations)"
Copy-ListRows "${Prefix}Locations" @("Title","LocCode","LocType","Phone","XeroOption","Active","SortOrder","Address","ClientRef")

Write-Host ""
Write-Host "All done. Open the production app and check:" -ForegroundColor Cyan
Write-Host "  - Settings: every card background is there, with its layout" -ForegroundColor Cyan
Write-Host "  - Codes: Class, Purpose, Type and DocType" -ForegroundColor Cyan
Write-Host "  - Shop > Locations, and Quotes & invoices > Terms & bank details" -ForegroundColor Cyan
Write-Host "Then set each computer's card printer offsets (Settings) and each till's code and shop again." -ForegroundColor Cyan
