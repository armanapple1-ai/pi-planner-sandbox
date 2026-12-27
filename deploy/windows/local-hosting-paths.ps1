# Settings belong to one Windows account and one installation folder.
# The profile root avoids packaged desktop applications redirecting LocalAppData.
function Get-LocalHostingLocation {
    $appFolder = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..\app'))
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $suffix = ([BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($appFolder.ToLowerInvariant())))).Replace('-', '').Substring(0, 16) }
    finally { $sha.Dispose() }
    $runtime = Join-Path $env:USERPROFILE ('.pi-planner-hosting\' + $suffix)
    return [pscustomobject]@{ AppFolder = $appFolder; Runtime = $runtime; Settings = (Join-Path $runtime 'settings.json') }
}

function Read-LocalHostingSettings {
    $location = Get-LocalHostingLocation
    $candidates = @($location.Settings,
        (Join-Path $env:LOCALAPPDATA 'PIPlanner4-hosting\settings.json'),
        (Join-Path $env:LOCALAPPDATA 'Packages\OpenAI.Codex_2p2nqsd0c76g0\LocalCache\Local\PIPlanner4-hosting\settings.json'))
    foreach ($candidate in $candidates) {
        if (-not (Test-Path -LiteralPath $candidate -PathType Leaf)) { continue }
        $settings = Get-Content -Raw -LiteralPath $candidate | ConvertFrom-Json
        if ($settings.AppFolder -ne $location.AppFolder) { continue }
        if ($settings.PSObject.Properties['Machine'] -and $settings.Machine -ne $env:COMPUTERNAME) { continue }
        if ($settings.PSObject.Properties['OwnerSid'] -and $settings.OwnerSid -ne [Security.Principal.WindowsIdentity]::GetCurrent().User.Value) { continue }
        $runtime = Split-Path -Parent $candidate
        $settings | Add-Member -NotePropertyName OriginalCertificate -NotePropertyValue $settings.Certificate -Force
        # Resolve legacy files against the folder that actually contains settings.
        # Never grant another account access or adopt another machine's settings.
        foreach ($field in @('Certificate', 'PrivateKey')) {
            $localFile = Join-Path $runtime ('tls\' + [IO.Path]::GetFileName($settings.$field))
            if (Test-Path -LiteralPath $localFile -PathType Leaf) { $settings.$field = $localFile }
        }
        $settings | Add-Member -NotePropertyName Runtime -NotePropertyValue $runtime -Force
        return $settings
    }
    throw 'Hosting is not set up for this PC/account and folder. Double-click "Start PI Planner 5.bat" here and choose 4 (Shared website: set up) first. Do not copy settings or private keys from another PC.'
}
