#Requires -Version 5.1
<#
.SYNOPSIS
  Installs or updates Asset Desk as an IIS website on this server.
.DESCRIPTION
  Run it from an elevated PowerShell window in the project folder. See docs/iis.md.

    .\deploy\iis\Install-Site.ps1 -HostName assets.school.local -CertificateThumbprint <thumbprint>

  Run it again to update. It keeps your settings (.env) and your database (data).
.PARAMETER CertificateThumbprint
  A certificate for HostName in the computer's Personal store.
.PARAMETER EntraTenantId
  With EntraClientId, fills in the sign-in settings on a first install. It asks for the secret.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidatePattern('^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$')][string]$HostName,
    [Parameter(Mandatory)][ValidatePattern('^[A-Fa-f0-9]{40}$')][string]$CertificateThumbprint,
    [ValidatePattern('^[0-9a-fA-F-]{36}$')][string]$EntraTenantId,
    [ValidatePattern('^[0-9a-fA-F-]{36}$')][string]$EntraClientId,
    [ValidatePattern('^[^''\r\n]*$')][string]$OrganisationName = 'My School',
    [string]$Folder = 'C:\inetpub\AssetDesk',
    [string]$SiteName = 'AssetDesk'
)

$ErrorActionPreference = 'Stop'
$project = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path

function Invoke-Checked([string]$Command, [string[]]$Arguments) {
    & $Command @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Command failed with code $LASTEXITCODE." }
}

function Set-Setting([string]$Text, [string]$Name, [string]$Value) {
    # Matches the line whether or not it is commented out. "$$" is a plain dollar sign in a replacement.
    $Text -replace "(?m)^(# )?$Name=[^\r\n]*", ("$Name='$Value'".Replace('$', '$$'))
}

function Copy-Folder([string]$Name) {
    & robocopy.exe (Join-Path $project $Name) (Join-Path $Folder $Name) /MIR /NFL /NDL /NJH /NJS /NP | Out-Null
    # Robocopy uses codes below 8 for success.
    if ($LASTEXITCODE -ge 8) { throw "Copying $Name failed with code $LASTEXITCODE." }
}

$identity = New-Object Security.Principal.WindowsPrincipal ([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $identity.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Run this from an elevated PowerShell window (Run as administrator).'
}
if ((Get-CimInstance Win32_ComputerSystem).DomainRole -ge 4) {
    throw 'This is a domain controller. Do not host a website on it. Use another server.'
}
if (-not (Test-Path "$env:ProgramFiles\nodejs\node.exe")) { throw 'Install Node.js 22 (64-bit) for all users first.' }
Import-Module WebAdministration
if (-not (Get-WebGlobalModule -Name httpPlatformHandler)) { throw 'Install the IIS HttpPlatformHandler module first. See docs/iis.md.' }
if (-not (Test-Path "Cert:\LocalMachine\My\$CertificateThumbprint")) { throw 'That certificate is not in the computer''s Personal store.' }

Push-Location $project
try {
    Invoke-Checked 'npm.cmd' @('ci')
    Invoke-Checked 'npm.cmd' @('run', 'build:iis')
    Invoke-Checked 'npm.cmd' @('prune', '--omit=dev')
}
finally { Pop-Location }

$pool = "IIS:\AppPools\$SiteName"
if (-not (Test-Path $pool)) { New-WebAppPool -Name $SiteName | Out-Null }
elseif ((Get-WebAppPoolState $SiteName).Value -ne 'Stopped') {
    Stop-WebAppPool $SiteName
    while ((Get-WebAppPoolState $SiteName).Value -ne 'Stopped') { Start-Sleep -Milliseconds 500 }
    Start-Sleep -Seconds 2
}
Set-ItemProperty $pool -Name managedRuntimeVersion -Value ''
Set-ItemProperty $pool -Name processModel.identityType -Value ApplicationPoolIdentity
# SQLite allows one writer, so run one copy of the app.
Set-ItemProperty $pool -Name processModel.maxProcesses -Value 1
Set-ItemProperty $pool -Name recycling.disallowOverlappingRotation -Value $true

New-Item -ItemType Directory -Path $Folder, "$Folder\data", "$Folder\logs" -Force | Out-Null
Copy-Folder 'dist-iis'
Copy-Folder 'node_modules'
Copy-Item (Join-Path $project 'package.json'), (Join-Path $PSScriptRoot 'web.config') $Folder -Force
# Only administrators and this website can open the folder. The website can write only to data and logs.
# *S-1-5-18 is SYSTEM and *S-1-5-32-544 is Administrators.
$account = "IIS AppPool\$SiteName"
Invoke-Checked 'icacls.exe' @($Folder, '/inheritance:r', '/grant:r', '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F', "${account}:(OI)(CI)RX", '/Q')
foreach ($name in 'data', 'logs') { Invoke-Checked 'icacls.exe' @("$Folder\$name", '/grant:r', "${account}:(OI)(CI)M", '/Q') }

if (-not (Test-Path "$Folder\.env")) {
    $settings = Get-Content (Join-Path $project '.env.example') -Raw -Encoding UTF8
    $settings = Set-Setting $settings 'PUBLIC_URL' "https://$HostName"
    $settings = Set-Setting $settings 'ENVIRONMENT_NAME' ''
    $settings = Set-Setting $settings 'ORG_NAME' $OrganisationName
    if ($EntraTenantId -and $EntraClientId) {
        $secure = Read-Host 'Paste the Entra client secret' -AsSecureString
        $settings = Set-Setting $settings 'ENTRA_TENANT_ID' $EntraTenantId
        $settings = Set-Setting $settings 'ENTRA_CLIENT_ID' $EntraClientId
        $settings = Set-Setting $settings 'ENTRA_CLIENT_SECRET' (New-Object Net.NetworkCredential('', $secure)).Password.Trim()
    }
    [IO.File]::WriteAllText("$Folder\.env", $settings)
}

# The app does the signing in, through Entra ID, so IIS lets requests through as this website's own account.
if (-not (Get-Website | Where-Object Name -eq $SiteName)) {
    New-Website -Name $SiteName -PhysicalPath $Folder -ApplicationPool $SiteName -HostHeader $HostName -Port 443 -Ssl -SslFlags 1 | Out-Null
}
Set-WebConfigurationProperty -PSPath 'MACHINE/WEBROOT/APPHOST' -Location $SiteName -Filter 'system.webServer/security/authentication/anonymousAuthentication' -Name userName -Value ''
$binding = Get-WebBinding -Name $SiteName -Protocol https -HostHeader $HostName
if (-not $binding) {
    New-WebBinding -Name $SiteName -Protocol https -HostHeader $HostName -Port 443 -SslFlags 1
    $binding = Get-WebBinding -Name $SiteName -Protocol https -HostHeader $HostName
}
$binding.AddSslCertificate($CertificateThumbprint, 'My')
Start-WebAppPool $SiteName
Start-Website $SiteName
Write-Host "Installed at https://$HostName. Settings: $Folder\.env. After changing them, run: Restart-WebAppPool $SiteName"
