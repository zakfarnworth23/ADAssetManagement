#Requires -Version 5.1
<#
.SYNOPSIS
  Lets the Remote control button in Asset Desk open mstsc on this PC.
.DESCRIPTION
  Install it on each technician's PC, from an elevated PowerShell window:

    .\Install-RemoteControl.ps1 -Domain school.local

  It registers the assetdesk-remote: link type. A link finds who is signed in on
  the computer, then opens "mstsc /shadow" with the technician's own rights. The
  person using the computer is asked for permission first.

  Technicians on a Mac need a Windows computer to do this for them, because only mstsc
  can join a live session. On that computer, run:

    .\Install-RemoteControl.ps1 -Domain school.local -MacHost

  Remove it with:  .\Install-RemoteControl.ps1 -Uninstall
.PARAMETER MacHost
  Also offer the helper to Remote Desktop users as a RemoteApp, for technicians on a Mac.
.PARAMETER Domain
  Only computers in this DNS domain can be opened. This stops other websites
  using the link to make this PC connect somewhere else.
#>
[CmdletBinding(DefaultParameterSetName = 'Install')]
param(
    [Parameter(ParameterSetName = 'Install', Mandatory)]
    [ValidatePattern('^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$')][string]$Domain,
    [Parameter(ParameterSetName = 'Install')][switch]$MacHost,
    [Parameter(ParameterSetName = 'Uninstall', Mandatory)][switch]$Uninstall
)

$ErrorActionPreference = 'Stop'
$Folder = Join-Path $env:ProgramFiles 'AssetDeskRemote'
$Handler = Join-Path $Folder 'Open-RemoteControl.ps1'
$Key = 'HKLM:\SOFTWARE\Classes\assetdesk-remote'
$RemoteApp = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Terminal Server\TSAppAllowList\Applications\AssetDeskRemote'

$HandlerScript = @'
[CmdletBinding()]
param([string]$Link)

$ErrorActionPreference = 'Stop'
$Domain = '__DOMAIN__'
$Host.UI.RawUI.WindowTitle = 'Asset Desk remote control'

function Get-ComputerFromLink([string]$Link) {
    if ($Link -notmatch '^assetdesk-remote://connect/([A-Za-z0-9][A-Za-z0-9.-]{0,252})/?$') {
        throw 'This remote control link is not valid.'
    }
    $computer = $Matches[1]
    if (-not $computer.EndsWith(".$Domain", [StringComparison]::OrdinalIgnoreCase)) {
        throw "$computer is not in $Domain, so it was not opened."
    }
    $computer
}

function Read-Computer {
    # From a Mac, the computer's name arrives on the clipboard. It is only a suggestion.
    $copied = try { "$(Get-Clipboard)".Trim() } catch { '' }
    $suggested = try { Get-ComputerFromLink "assetdesk-remote://connect/$copied" } catch { '' }
    if ($suggested) {
        $typed = Read-Host "Computer to control (press Enter for $suggested)"
        if (-not $typed) { return $suggested }
    }
    else { $typed = Read-Host "Computer to control, such as pc-01.$Domain" }
    Get-ComputerFromLink "assetdesk-remote://connect/$($typed.Trim())"
}

function Get-LiveSession([string[]]$QuserOutput) {
    # A disconnected session has no session name, so it never matches. Matching on the
    # session name also works when Windows is not in English.
    foreach ($line in $QuserOutput) {
        if ($line -match '^[ >]?(.+?)\s+(console|rdp-tcp#\d+)\s+(\d+)\s') {
            [pscustomobject]@{ User = $Matches[1].Trim(); Id = [int]$Matches[3] }
        }
    }
}

try {
    $computer = if ($Link) { Get-ComputerFromLink $Link } else { Read-Computer }
    Write-Host "Looking for who is signed in on $computer..."
    $ErrorActionPreference = 'Continue'
    $output = & "$env:SystemRoot\System32\quser.exe" "/server:$computer" 2>&1 | ForEach-Object { "$_" }
    $ErrorActionPreference = 'Stop'

    $sessions = @(Get-LiveSession $output)
    if (-not $sessions) {
        throw "No live session was found on $computer. Windows said: $($output -join ' ')"
    }
    $session = $sessions[0]
    if ($sessions.Count -gt 1) {
        $sessions | ForEach-Object { Write-Host "  $($_.Id)  $($_.User)" }
        $choice = Read-Host 'Type the number of the session to open'
        $session = $sessions | Where-Object { "$($_.Id)" -eq $choice }
        if (-not $session) { throw 'That is not one of the sessions.' }
    }
    Write-Host "Asking $($session.User) for permission..."
    Start-Process "$env:SystemRoot\System32\mstsc.exe" -ArgumentList "/v:$computer", "/shadow:$($session.Id)", '/control' -Wait
}
catch {
    Write-Host $_.Exception.Message -ForegroundColor Red
    Read-Host 'Press Enter to close' | Out-Null
    exit 1
}
'@

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object Security.Principal.WindowsPrincipal $identity
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Run this from an elevated PowerShell window (Run as administrator).'
}

if ($Uninstall) {
    if (Test-Path $Key) { Remove-Item $Key -Recurse -Force }
    if (Test-Path $RemoteApp) { Remove-Item $RemoteApp -Recurse -Force }
    if (Test-Path $Handler) { Remove-Item $Handler -Force }
    Write-Host 'Remote control has been removed from this PC.'
    return
}

if ($MacHost -and (Get-CimInstance Win32_ComputerSystem).DomainRole -ge 4) {
    throw 'This is a domain controller. Technicians should not sign in to it for this. Use another computer.'
}

New-Item -ItemType Directory -Path $Folder -Force | Out-Null
Set-Content -Path $Handler -Value $HandlerScript.Replace('__DOMAIN__', $Domain) -Encoding UTF8

$powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
New-Item -Path "$Key\shell\open\command" -Force | Out-Null
Set-ItemProperty -Path $Key -Name '(default)' -Value 'URL:Asset Desk remote control'
Set-ItemProperty -Path $Key -Name 'URL Protocol' -Value ''
Set-ItemProperty -Path "$Key\shell\open\command" -Name '(default)' -Value "`"$powershell`" -NoProfile -ExecutionPolicy Bypass -File `"$Handler`" `"%1`""
Write-Host "Installed. The Remote control button now opens computers in $Domain."

if ($MacHost) {
    New-Item -Path $RemoteApp -Force | Out-Null
    Set-ItemProperty -Path $RemoteApp -Name 'Name' -Value 'Asset Desk remote control'
    Set-ItemProperty -Path $RemoteApp -Name 'Path' -Value $powershell
    # 2 means always use this command line, whatever an RDP file asks for.
    Set-ItemProperty -Path $RemoteApp -Name 'CommandLineSetting' -Value 2 -Type DWord
    Set-ItemProperty -Path $RemoteApp -Name 'RequiredCommandLine' -Value "-NoProfile -ExecutionPolicy Bypass -File `"$Handler`""
    Set-ItemProperty -Path $RemoteApp -Name 'ShowInTSWA' -Value 0 -Type DWord
    Write-Host 'Technicians on a Mac can now use this computer. Set REMOTE_CONTROL_HOST in the web app to its full name.'
}
