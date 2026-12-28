#Requires -Version 5.1
#Requires -PSEdition Desktop
<#
.SYNOPSIS
  Installs or updates the Asset Desk website. Setup.ps1 asks the questions, then runs this.
.DESCRIPTION
  From a release, it installs the files beside it. From the source code, it builds them
  first, which needs Node.js 22. An update keeps the settings (.env) and database (data).
.PARAMETER CertificateThumbprint
  A certificate for HostName in the computer's Personal store.
.PARAMETER Settings
  Values for .env, by name. Used only on a first install. The names are in .env.example.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidatePattern('^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$')][string]$HostName,
    [Parameter(Mandatory)][ValidatePattern('^[A-Fa-f0-9]{40}$')][string]$CertificateThumbprint,
    [hashtable]$Settings = @{},
    [string]$Folder = 'C:\inetpub\AssetDesk',
    [string]$SiteName = 'AssetDesk'
)

$ErrorActionPreference = 'Stop'
$fromSource = -not (Test-Path (Join-Path $PSScriptRoot 'dist-iis'))
$project = if ($fromSource) { (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path }
$source = if ($fromSource) { Join-Path $project 'release' } else { $PSScriptRoot }

function Invoke-Checked([string]$Command, [string[]]$Arguments) {
    & $Command @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Command failed with code $LASTEXITCODE." }
}

function Set-Setting([string]$Text, [string]$Name, [string]$Value) {
    # Matches the line whether or not it is commented out. "$$" is a plain dollar sign in a replacement.
    $quote = if ($Value.Contains("'")) { '"' } else { "'" }
    if ($Value.Contains($quote) -or $Value -match '[\r\n]') { throw "The value for $Name cannot be saved." }
    $Text -replace "(?m)^(# )?$Name=[^\r\n]*", ("$Name=$quote$Value$quote".Replace('$', '$$'))
}

function Copy-Folder([string]$Name) {
    & robocopy.exe (Join-Path $source $Name) (Join-Path $Folder $Name) /MIR /NFL /NDL /NJH /NJS /NP | Out-Null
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
Import-Module WebAdministration
if (-not (Get-WebGlobalModule -Name httpPlatformHandler)) { throw 'Install the IIS HttpPlatformHandler module first. See docs/iis.md.' }
if (-not (Test-Path "Cert:\LocalMachine\My\$CertificateThumbprint")) { throw 'That certificate is not in the computer''s Personal store.' }

if ($fromSource) {
    Push-Location $project
    try {
        Invoke-Checked 'npm.cmd' @('ci')
        Invoke-Checked 'npm.cmd' @('run', 'build:iis')
    }
    finally { Pop-Location }
}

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
Copy-Folder 'node'
foreach ($name in 'web.config', 'version.txt') { Copy-Item (Join-Path $source $name) $Folder -Force }
# Only administrators and this website can open the folder. The website can write only to data and logs.
# *S-1-5-18 is SYSTEM and *S-1-5-32-544 is Administrators.
$account = "IIS AppPool\$SiteName"
Invoke-Checked 'icacls.exe' @($Folder, '/inheritance:r', '/grant:r', '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F', "${account}:(OI)(CI)RX", '/Q')
foreach ($name in 'data', 'logs') { Invoke-Checked 'icacls.exe' @("$Folder\$name", '/grant:r', "${account}:(OI)(CI)M", '/Q') }

if (-not (Test-Path "$Folder\.env")) {
    $text = Get-Content (Join-Path $source '.env.example') -Raw -Encoding UTF8
    $text = Set-Setting $text 'PUBLIC_URL' "https://$HostName"
    $text = Set-Setting $text 'ENVIRONMENT_NAME' ''
    foreach ($name in $Settings.Keys) { $text = Set-Setting $text $name $Settings[$name] }
    [IO.File]::WriteAllText("$Folder\.env", $text)
}
else {
    # An update changes only these two, which an older version may not have.
    $text = [IO.File]::ReadAllText("$Folder\.env")
    foreach ($name in 'INBOX_TOKEN', 'INVENTORY_SHARE') {
        if (-not $Settings[$name]) { continue }
        if ($text -notmatch "(?m)^(# )?$name=") { $text = $text.TrimEnd() + "`r`n$name=`r`n" }
        $text = Set-Setting $text $name $Settings[$name]
    }
    [IO.File]::WriteAllText("$Folder\.env", $text)
}

# The app does the signing in, so IIS lets requests through as this website's own account.
if (-not (Get-Website | Where-Object Name -eq $SiteName)) {
    New-Website -Name $SiteName -PhysicalPath $Folder -ApplicationPool $SiteName -HostHeader $HostName -Port 443 -Ssl -SslFlags 1 | Out-Null
}
Set-WebConfigurationProperty -PSPath 'MACHINE/WEBROOT/APPHOST' -Location $SiteName -Filter 'system.webServer/security/authentication/anonymousAuthentication' -Name userName -Value ''
# A new IIS does not let a site's own web.config choose what handles its requests. Allow it for
# this site only: every other site stays as strict as it was.
foreach ($section in 'handlers', 'httpPlatform') {
    Invoke-Checked "$env:SystemRoot\System32\inetsrv\appcmd.exe" @('unlock', 'config', $SiteName, "/section:system.webServer/$section", '/commit:apphost')
}
$binding = Get-WebBinding -Name $SiteName -Protocol https -HostHeader $HostName
if (-not $binding) {
    New-WebBinding -Name $SiteName -Protocol https -HostHeader $HostName -Port 443 -SslFlags 1
    $binding = Get-WebBinding -Name $SiteName -Protocol https -HostHeader $HostName
}
$binding.AddSslCertificate($CertificateThumbprint, 'My')
Start-WebAppPool $SiteName
Start-Website $SiteName
Write-Host "Installed at https://$HostName. Settings: $Folder\.env. After changing them, run: Restart-WebAppPool $SiteName"
