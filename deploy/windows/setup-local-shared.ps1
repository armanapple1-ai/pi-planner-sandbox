<# First-time HTTPS setup on the destination PC. Windows PowerShell 5.1/.NET 4.8,
   Python 3.11+ and an existing planner database are required. No admin rights,
   certificate-store changes, database changes, firewall changes or downloads.
#>
param([string]$Address = '', [string]$Python = '', [ValidateRange(1,65535)][int]$Port = 8443)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'local-hosting-paths.ps1')
$location = Get-LocalHostingLocation
if (Test-Path -LiteralPath $location.Settings) {
    $existing = Read-LocalHostingSettings
    Write-Host "This installation is already configured: $($existing.Url)"
    Write-Host 'Existing settings and keys were retained. Rechecking readiness.'
    & (Join-Path $PSScriptRoot 'start-local-shared.ps1') -Check
    exit $LASTEXITCODE
}
if (-not (Test-Path -LiteralPath (Join-Path $location.AppFolder 'planner.sqlite3') -PathType Leaf)) {
    throw 'Existing app\planner.sqlite3 was not found. Copy/preserve your existing planner data first. Setup will not create or replace a database.'
}
if (-not $Python) {
    $launcher = Get-Command py.exe -ErrorAction SilentlyContinue
    if ($launcher) { $Python = (& $launcher.Source -3 -c 'import sys; print(sys.executable)').Trim() }
    if (-not $Python) {
        $launcher = Get-Command python.exe -ErrorAction SilentlyContinue
        if ($launcher) { $Python = (& $launcher.Source -c 'import sys; print(sys.executable)').Trim() }
    }
}
if (-not $Python -or -not (Test-Path -LiteralPath $Python -PathType Leaf)) {
    throw 'Python could not be found on THIS PC. Install Python 3.11 or newer, or pass -Python with its local python.exe path.'
}
& $Python -B -c 'import sys; sys.exit(0 if sys.version_info >= (3,11) else 1)'
if ($LASTEXITCODE -ne 0) { throw 'Python 3.11 or newer is required on this PC.' }
$addresses = @(Get-NetIPAddress -AddressFamily IPv4 | Where-Object {
    $_.AddressState -eq 'Preferred' -and $_.IPAddress -ne '127.0.0.1' -and $_.IPAddress -notlike '169.254.*'
})
if (-not $Address) {
    $choices = @(Get-NetIPConfiguration | Where-Object { $_.IPv4DefaultGateway } | ForEach-Object {
        $alias = $_.InterfaceAlias
        foreach ($ip in $_.IPv4Address) { [pscustomobject]@{Address=$ip.IPAddress; Interface=$alias} }
    })
    if (-not $choices) { $choices = @($addresses | ForEach-Object { [pscustomobject]@{Address=$_.IPAddress; Interface=$_.InterfaceAlias} }) }
    if (-not $choices) { throw 'No active internal IPv4 address was found. Connect this PC to the office network first.' }
    if ($choices.Count -eq 1) { $Address = $choices[0].Address }
    else {
        Write-Host 'Choose the connection that colleagues can reach:'
        for ($i=0; $i -lt $choices.Count; $i++) { Write-Host "$($i+1). $($choices[$i].Interface) - $($choices[$i].Address)" }
        $selection = 0
        if (-not [int]::TryParse((Read-Host 'Connection number'), [ref]$selection) -or $selection -lt 1 -or $selection -gt $choices.Count) { throw 'No valid connection was selected.' }
        $Address = $choices[$selection-1].Address
    }
}
if (-not (Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.IPAddress -eq $Address })) {
    throw 'The selected address does not belong to this PC.'
}
if (Get-NetTCPConnection -State Listen -LocalAddress $Address -LocalPort $Port -ErrorAction SilentlyContinue) { throw 'The selected port is already in use. Stop the existing server first.' }

# Check destination access before generating a key. Keep key material account-private.
New-Item -ItemType Directory -Force -Path $location.Runtime | Out-Null
$ownerSid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$acl = New-Object Security.AccessControl.DirectorySecurity
$acl.SetAccessRuleProtection($true, $false)
foreach ($sid in @($ownerSid, [Security.Principal.SecurityIdentifier]::new('S-1-5-18'))) {
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
}
# Apply only the DACL. PowerShell 5 Set-Acl can unnecessarily request audit/owner
# privileges when reapplied to an existing restricted directory.
[IO.Directory]::SetAccessControl($location.Runtime, $acl)
$tls = Join-Path $location.Runtime 'tls'
$share = Join-Path (Split-Path -Parent $location.AppFolder) 'Share with colleagues'
New-Item -ItemType Directory -Force -Path $tls,$share | Out-Null
$certPath = Join-Path $tls 'server.crt.pem'
$keyPath = Join-Path $tls 'server.key.pem'
if ((Test-Path -LiteralPath $certPath) -or (Test-Path -LiteralPath $keyPath)) { throw 'An earlier setup left key material here. Existing keys were not overwritten; investigate before retrying.' }
function Write-Pem([string]$Path, [string]$Label, [byte[]]$Bytes) {
    $body = [Convert]::ToBase64String($Bytes, [Base64FormattingOptions]::InsertLineBreaks)
    [IO.File]::WriteAllText($Path, "-----BEGIN $Label-----`r`n$body`r`n-----END $Label-----`r`n", [Text.Encoding]::ASCII)
}
$creation = [Security.Cryptography.CngKeyCreationParameters]::new()
$creation.ExportPolicy = [Security.Cryptography.CngExportPolicies]::AllowPlaintextExport
$creation.Parameters.Add([Security.Cryptography.CngProperty]::new('Length', [BitConverter]::GetBytes(3072), [Security.Cryptography.CngPropertyOptions]::None))
# PowerShell 5 coerces a null string argument to an empty persisted key name.
# Reflection preserves a genuine null so this key is ephemeral and repeated setup
# on separate installations cannot collide with a Windows key-container name.
$createKey = [Security.Cryptography.CngKey].GetMethod('Create', [type[]]@([Security.Cryptography.CngAlgorithm], [string], [Security.Cryptography.CngKeyCreationParameters]))
$key = $createKey.Invoke($null, [object[]]@([Security.Cryptography.CngAlgorithm]::Rsa, $null, $creation))
$rsa = [Security.Cryptography.RSACng]::new($key)
$certificate = $null
try {
    $request = [Security.Cryptography.X509Certificates.CertificateRequest]::new("CN=PI Planner on $Address", $rsa, [Security.Cryptography.HashAlgorithmName]::SHA256, [Security.Cryptography.RSASignaturePadding]::Pkcs1)
    $request.CertificateExtensions.Add([Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]::new($false,$false,0,$true))
    $request.CertificateExtensions.Add([Security.Cryptography.X509Certificates.X509KeyUsageExtension]::new([Security.Cryptography.X509Certificates.X509KeyUsageFlags]::DigitalSignature -bor [Security.Cryptography.X509Certificates.X509KeyUsageFlags]::KeyEncipherment,$true))
    $eku = [Security.Cryptography.OidCollection]::new()
    $null = $eku.Add([Security.Cryptography.Oid]::new('1.3.6.1.5.5.7.3.1'))
    $request.CertificateExtensions.Add([Security.Cryptography.X509Certificates.X509EnhancedKeyUsageExtension]::new($eku,$false))
    $san = [Security.Cryptography.X509Certificates.SubjectAlternativeNameBuilder]::new()
    $san.AddIpAddress([Net.IPAddress]::Parse($Address))
    $request.CertificateExtensions.Add($san.Build())
    $certificate = $request.CreateSelfSigned([DateTimeOffset]::UtcNow.AddMinutes(-5),[DateTimeOffset]::UtcNow.AddDays(180))
    $publicBytes = $certificate.Export([Security.Cryptography.X509Certificates.X509ContentType]::Cert)
    Write-Pem $certPath 'CERTIFICATE' $publicBytes
    Write-Pem $keyPath 'PRIVATE KEY' ($key.Export([Security.Cryptography.CngKeyBlobFormat]::Pkcs8PrivateBlob))
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $fingerprint = ([BitConverter]::ToString($sha.ComputeHash($publicBytes))).Replace('-','') }
    finally { $sha.Dispose() }
    $url = "https://${Address}:$Port"
    $settings = [ordered]@{AppFolder=$location.AppFolder; Machine=$env:COMPUTERNAME; OwnerSid=$ownerSid.Value;
        Address=$Address; Port=$Port; Url=$url; Python=$Python; Certificate=$certPath; PrivateKey=$keyPath;
        CertificateSha256=$fingerprint; Expires=$certificate.NotAfter.ToUniversalTime().ToString('o')}
    $settings | ConvertTo-Json | Set-Content -LiteralPath $location.Settings -Encoding UTF8
    [IO.File]::WriteAllBytes((Join-Path $share 'PI-Planner.cer'), $publicBytes)
    @"
PI PLANNER ON $env:COMPUTERNAME
$url

Send only this folder to colleagues. Keep the hosting PC awake and connected.
On each Windows account, including the host: double-click PI-Planner.cer,
Install Certificate > Current User > Place all certificates > Browse >
Trusted Root Certification Authorities > Next > Finish.
Only accept the Windows warning after confirming this certificate with the host.
Reopen Chrome/Edge and visit the address above. Do not ignore remaining warnings.
Managed PCs may block installation; this setup does not bypass company controls.

SHA-256 fingerprint (confirm with the host through a separate trusted channel):
$fingerprint
To display it: certutil -hashfile PI-Planner.cer SHA256
Expires: $($certificate.NotAfter.ToString('yyyy-MM-dd'))
If the PC changes network address, the URL/certificate need updating.
This folder contains the PUBLIC certificate only, never the private key or database.
"@ | Set-Content -LiteralPath (Join-Path $share 'README.txt') -Encoding UTF8
} finally {
    if ($certificate) { $certificate.Dispose() }
    $rsa.Dispose(); $key.Dispose()
}
Write-Host "HTTPS configured for THIS PC: $url"
Write-Host 'Checking local readiness. This does not start the server or contact Jira.'
& (Join-Path $PSScriptRoot 'start-local-shared.ps1') -Check
exit $LASTEXITCODE
