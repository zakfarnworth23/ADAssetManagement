#Requires -Version 5.1
<#
.SYNOPSIS
  Receives hardware details from computers, on the app server.
.DESCRIPTION
  Computers hand their own details in to the encrypted share AssetDesk$. This runs all the
  time as NETWORK SERVICE, checks which computer wrote each file, and passes the details to
  Asset Desk. Setup.ps1 installs it. Do not put it on a domain controller.

  The share can hold only 500 MB, so no computer can fill this server's disk.
#>
[CmdletBinding()]
param([switch]$Install, [switch]$Uninstall, [uri]$ServerUrl, [string]$Token)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$TaskName = 'Asset Desk Inbox'
$ProgramFolder = Join-Path $env:ProgramFiles 'AssetDeskInbox'
$DataFolder = Join-Path $env:ProgramData 'AssetDeskInbox'
$ConfigFile = Join-Path $DataFolder 'inbox.json'
$LogFile = Join-Path $DataFolder 'inbox.log'
$DevicesFolder = Join-Path $DataFolder 'Devices'
$ShareName = 'AssetDesk$'

function Write-Log([string]$Message) {
    if ((Test-Path $LogFile) -and (Get-Item $LogFile).Length -gt 1MB) {
        Move-Item $LogFile "$LogFile.old" -Force
    }
    Add-Content -Path $LogFile -Value "$(Get-Date -Format s) $Message" -Encoding UTF8
}

function Compress-Text([string]$Text) {
    $bytes = [Text.Encoding]::UTF8.GetBytes($Text)
    $output = New-Object IO.MemoryStream
    $gzip = New-Object IO.Compression.GZipStream($output, [IO.Compression.CompressionMode]::Compress)
    $gzip.Write($bytes, 0, $bytes.Length)
    $gzip.Dispose()
    # The comma stops PowerShell splitting the array into single bytes.
    , $output.ToArray()
}

function Send-ToApp($Config, $Content) {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    $json = $Content | ConvertTo-Json -Depth 8 -Compress
    $request = @{
        Uri             = "$($Config.ServerUrl)/api/report"
        Method          = 'Post'
        Headers         = @{ Authorization = "Bearer $($Config.Token)" }
        ContentType     = 'application/gzip'
        Body            = Compress-Text $json
        # Never follow a redirect, which could send the token to another server.
        MaximumRedirection = 0
        TimeoutSec      = 120
        UseBasicParsing = $true
    }
    try {
        Invoke-RestMethod @request
    }
    catch {
        # The web app explains what is wrong in the body of its answer.
        if ($_.ErrorDetails.Message) { throw "The web app refused the report: $($_.ErrorDetails.Message)" }
        throw
    }
}

# Windows records which computer wrote each file. Believe a file only if it is about that computer.
function Test-Writer([string]$Path, [string]$Computer) {
    $owner = (Get-Acl $Path).GetOwner([Security.Principal.SecurityIdentifier])
    # This server writes to its own share as SYSTEM or an administrator.
    if ($Computer -eq $env:COMPUTERNAME -and $owner.Value -in 'S-1-5-18', 'S-1-5-32-544') { return $true }
    try { $owner.Translate([Security.Principal.NTAccount]).Value -eq "$((Get-Content $ConfigFile -Raw | ConvertFrom-Json).Domain)\$Computer$" } catch { $false }
}

function Read-Inbox {
    foreach ($file in Get-ChildItem "$DevicesFolder\inbox" -File | Sort-Object LastWriteTime | Select-Object -First 1000) {
        # Still being written. Anything too big or too old to be that is thrown away below.
        if ($file.Extension -eq '.tmp' -and $file.Length -lt 200KB -and $file.LastWriteTime -gt (Get-Date).AddMinutes(-10)) { continue }
        $item = $null
        if ($file.Name -match '^([A-Za-z0-9-]{1,63})\.[0-9a-f]{32}\.json$' -and $file.Length -lt 200KB) {
            $computer = $Matches[1]
            if (Test-Writer $file.FullName $computer) {
                try { $item = @{ computer = $computer; data = Get-Content $file.FullName -Raw -Encoding UTF8 | ConvertFrom-Json } } catch { $item = $null }
            }
            if (-not $item) { Write-Log "Ignored $($file.Name): it was not written by that computer, or is damaged." }
        }
        [pscustomobject]@{ Path = $file.FullName; Item = $item }
    }
}

# Leaves a note for each computer someone wants refreshed. Computers can read these but not write them.
function Set-Requests([string[]]$Names) {
    $wanted = @($Names | Where-Object { $_ -match '^[A-Za-z0-9-]{1,63}$' })
    foreach ($old in Get-ChildItem "$DevicesFolder\requests" -File) { if ($old.Name -notin $wanted) { Remove-Item $old.FullName -Force } }
    foreach ($name in $wanted) { if (-not (Test-Path "$DevicesFolder\requests\$name")) { New-Item -ItemType File -Path "$DevicesFolder\requests\$name" | Out-Null } }
}

function Invoke-Inbox {
    $config = Get-Content $ConfigFile -Raw -Encoding UTF8 | ConvertFrom-Json
    $files = @(Read-Inbox)
    $items = @($files | Where-Object Item | ForEach-Object { $_.Item })
    # The web app takes a hundred at a time.
    for ($i = 0; $i -eq 0 -or $i -lt $items.Count; $i += 100) {
        $answer = Send-ToApp $config @{ items = @($items | Select-Object -Skip $i -First 100) }
    }
    $files | ForEach-Object { Remove-Item $_.Path -Force }
    if ($items) { Write-Log "Sent the details of $($items.Count) computers." }
    Set-Requests @($answer.refresh)
}

function New-Rule([string]$Sid, $Rights, [string]$Inherit = 'ContainerInherit,ObjectInherit', [string]$Spread = 'None') {
    # Use SIDs, because account names are translated on some systems.
    New-Object Security.AccessControl.FileSystemAccessRule((New-Object Security.Principal.SecurityIdentifier $Sid), $Rights, $Inherit, $Spread, 'Allow')
}

function Set-FolderAccess([string]$Path, $Rules) {
    $acl = New-Object Security.AccessControl.DirectorySecurity
    $acl.SetAccessRuleProtection($true, $false)
    $Rules | ForEach-Object { $acl.AddAccessRule($_) }
    Set-Acl -Path $Path -AclObject $acl
}

function Get-OwnRules { New-Rule 'S-1-5-18' FullControl; New-Rule 'S-1-5-32-544' FullControl; New-Rule 'S-1-5-20' Modify }

# Computers can add a file to the inbox and see their own requests. They can't list, read or change
# anything that another computer handed in.
function New-DeviceShare([string]$DomainSid) {
    $computers = "$DomainSid-515", "$DomainSid-516"
    New-Item -ItemType Directory -Path "$DevicesFolder\inbox", "$DevicesFolder\requests" -Force | Out-Null
    Set-FolderAccess $DevicesFolder @(Get-OwnRules; $computers | ForEach-Object { New-Rule $_ 'ReadAttributes,Traverse' None })
    Set-FolderAccess "$DevicesFolder\requests" @(Get-OwnRules; $computers | ForEach-Object { New-Rule $_ ReadAndExecute })
    Set-FolderAccess "$DevicesFolder\inbox" @(Get-OwnRules
        $computers | ForEach-Object { New-Rule $_ 'CreateFiles,ReadAttributes,Traverse' None }
        New-Rule 'S-1-3-0' Modify ObjectInherit InheritOnly)
    if (-not (Get-SmbShare -Name $ShareName -ErrorAction SilentlyContinue)) {
        $names = $computers | ForEach-Object { (New-Object Security.Principal.SecurityIdentifier $_).Translate([Security.Principal.NTAccount]).Value }
        New-SmbShare -Name $ShareName -Path $DevicesFolder -ChangeAccess $names -EncryptData $true -CachingMode None | Out-Null
    }
}

function Set-SizeLimit {
    if (-not (Get-WindowsFeature FS-Resource-Manager).Installed) {
        Write-Host 'Adding File Server Resource Manager, to limit how much computers can hand in...'
        Install-WindowsFeature FS-Resource-Manager -IncludeManagementTools | Out-Null
    }
    Import-Module FileServerResourceManager
    # Just after it is added, the service can take a moment before it answers.
    for ($try = 1; ; $try++) {
        try {
            if ((Get-Service srmsvc).Status -ne 'Running') { Start-Service srmsvc }
            # Sometimes the service starts before the part of Windows it relies on, and only notices after a restart.
            elseif ($try -in 3, 8, 15) { & fltmc.exe load Quota 2>&1 | Out-Null; Restart-Service srmsvc -Force; Start-Sleep -Seconds 5 }
            if (Get-FsrmQuota -Path $DevicesFolder -ErrorAction SilentlyContinue) { Set-FsrmQuota -Path $DevicesFolder -Size 500MB -SoftLimit:$false }
            else { New-FsrmQuota -Path $DevicesFolder -Size 500MB | Out-Null }
            break
        }
        catch {
            if ($try -ge 25) { throw "Windows would not set the size limit yet, so the drop-off folder was not opened: $($_.Exception.Message)" }
            Start-Sleep -Seconds 3
        }
    }
    $quota = Get-FsrmQuota -Path $DevicesFolder
    if ($quota.Size -ne 500MB -or $quota.SoftLimit) { throw 'The size limit is not in place, so the drop-off folder was not opened.' }
}

function Install-Inbox {
    $computer = Get-CimInstance Win32_ComputerSystem
    if ($computer.DomainRole -ge 4) { throw 'This is a domain controller. Computers must not send files to it. Use another server.' }
    if (-not $computer.PartOfDomain) { throw 'This server is not joined to a domain.' }
    # A computer's own account gives the domain's number, which its groups are based on.
    $me = New-Object Security.Principal.NTAccount "$($computer.Domain)\$env:COMPUTERNAME$"
    $sid = $me.Translate([Security.Principal.SecurityIdentifier])
    $netbios = $sid.Translate([Security.Principal.NTAccount]).Value.Split('\')[0]

    New-Item -ItemType Directory -Path $ProgramFolder, $DataFolder, $DevicesFolder -Force | Out-Null
    Set-FolderAccess $DataFolder @(Get-OwnRules)
    # The limit comes first, so the share never exists without it.
    Set-SizeLimit
    @{ ServerUrl = $ServerUrl.AbsoluteUri.TrimEnd('/'); Token = $Token; Domain = $netbios } | ConvertTo-Json | Set-Content $ConfigFile -Encoding UTF8
    Copy-Item $PSCommandPath "$ProgramFolder\Inbox.ps1" -Force
    New-DeviceShare $sid.AccountDomainSid.Value
    if (-not (Get-NetFirewallRule -Name 'AssetDeskInbox' -ErrorAction SilentlyContinue)) {
        New-NetFirewallRule -Name 'AssetDeskInbox' -DisplayName 'Asset Desk: hardware details from domain computers' -Direction Inbound -Protocol TCP -LocalPort 445 -Profile Domain -Action Allow | Out-Null
    }
    Register-InboxTask
    Write-Host "Computers can hand their details in to \\$($computer.DNSHostName).$($computer.Domain)\$ShareName"
}

function Register-InboxTask {
    # An older one may be on its watch. Let the new one take over.
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    $powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $action = New-ScheduledTaskAction -Execute $powershell -Argument "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$ProgramFolder\Inbox.ps1`""
    $trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 1)
    $principal = New-ScheduledTaskPrincipal -UserId 'S-1-5-20' -LogonType ServiceAccount -RunLevel Limited
    $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 30)
    Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
    Start-ScheduledTask -TaskName $TaskName
}

function Uninstall-Inbox {
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
    if (Get-SmbShare -Name $ShareName -ErrorAction SilentlyContinue) { Remove-SmbShare -Name $ShareName -Force }
    Remove-NetFirewallRule -Name 'AssetDeskInbox' -ErrorAction SilentlyContinue
    foreach ($file in $ConfigFile, $LogFile, "$LogFile.old", "$ProgramFolder\Inbox.ps1") { if (Test-Path $file) { Remove-Item $file -Force } }
}

if ($Install) { Install-Inbox; return }
if ($Uninstall) { Uninstall-Inbox; return }
try {
    # Look every few seconds, so that a computer's answer reaches the app at once. Windows starts this
    # again within a minute of it ending.
    $end = (Get-Date).AddMinutes(10)
    do { Invoke-Inbox; Start-Sleep -Seconds 4 } while ((Get-Date) -lt $end)
}
catch {
    Write-Log "Failed: $($_.Exception.Message)"
    exit 1
}
