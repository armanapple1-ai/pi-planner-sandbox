[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [Parameter(Mandatory = $false)]
    [string]$ManifestPath = "",

    [Parameter(Mandatory = $false)]
    [switch]$Unregister
)

$ErrorActionPreference = "Stop"
$ProgId = "Jarvis.OutlookAddIn"
$RegPath = "HKCU:\Software\Microsoft\Office\Outlook\Addins\$ProgId"

function Get-OutlookBitness {
    $c2r = "HKLM:\SOFTWARE\Microsoft\Office\ClickToRun\Configuration"
    if (Test-Path $c2r) {
        $platform = (Get-ItemProperty -Path $c2r -Name "Platform" -ErrorAction SilentlyContinue).Platform
        if ($platform) { return $platform }
    }
    $appPath64 = "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\OUTLOOK.EXE"
    if (Test-Path $appPath64) {
        $exe = (Get-ItemProperty -Path $appPath64 -ErrorAction SilentlyContinue)."(default)"
        if ($exe -like "*Program Files (x86)*") { return "x86" }
        if ($exe -like "*Program Files*") { return "x64" }
    }
    return "unknown"
}

$outlookBitness = Get-OutlookBitness
$osBitness = if ([Environment]::Is64BitOperatingSystem) { "x64" } else { "x86" }
Write-Host "Detected Outlook bitness: $outlookBitness (OS: $osBitness)"

if ($Unregister) {
    if (Test-Path $RegPath) {
        if ($PSCmdlet.ShouldProcess($RegPath, "Remove Jarvis Outlook Add-in registration")) {
            Remove-Item -Path $RegPath -Recurse -Force
            Write-Host "Unregistered $ProgId from $RegPath"
        }
    } else {
        Write-Host "$ProgId is not registered."
    }
    return
}

if ([string]::IsNullOrWhiteSpace($ManifestPath)) {
    throw "Specify -ManifestPath pointing to the built JarvisOutlookAddIn.vsto manifest (append '|vstolocal' for dev loading)."
}

if ($PSCmdlet.ShouldProcess($RegPath, "Register Jarvis Outlook Add-in (HKCU per-user)")) {
    if (-not (Test-Path $RegPath)) {
        New-Item -Path $RegPath -Force | Out-Null
    }
    Set-ItemProperty -Path $RegPath -Name "FriendlyName" -Value "Jarvis Local Assistant" -Type String
    Set-ItemProperty -Path $RegPath -Name "Description" -Value "Safe local Forward/Reply to Jarvis capture over current-user Named Pipe." -Type String
    Set-ItemProperty -Path $RegPath -Name "LoadBehavior" -Value 3 -Type DWord
    Set-ItemProperty -Path $RegPath -Name "Manifest" -Value $ManifestPath -Type String
    Write-Host "Registered $ProgId in $RegPath with LoadBehavior=3"
    Write-Host "Build matching platform target ($outlookBitness) in Visual Studio before starting Outlook."
}
