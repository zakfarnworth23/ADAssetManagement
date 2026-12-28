#Requires -Version 5.1
<#
.SYNOPSIS
  Reports Active Directory users and computers to Asset Desk.
.DESCRIPTION
  Install it once on a domain controller, from an elevated PowerShell window:

    .\AssetDeskAgent.ps1 -Install -ServerUrl https://assetmanagement.prod.farnworth.org.uk

  It asks for the token from the Agent page, then runs as a scheduled task under
  the low-privilege NETWORK SERVICE account. It only reads Active Directory and
  only makes outgoing connections. It never accepts commands from the web app.

  Remove it with:  .\AssetDeskAgent.ps1 -Uninstall
.PARAMETER UserOU
  Only report users in these OUs. The default is the whole domain.
.PARAMETER ComputerOU
  Only report computers in these OUs. The default is the whole domain.
#>
[CmdletBinding(DefaultParameterSetName = 'Report')]
param(
    [Parameter(ParameterSetName = 'Install', Mandatory)][switch]$Install,
    [Parameter(ParameterSetName = 'Install', Mandatory)][uri]$ServerUrl,
    [Parameter(ParameterSetName = 'Install')][string[]]$UserOU = @(),
    [Parameter(ParameterSetName = 'Install')][string[]]$ComputerOU = @(),
    [Parameter(ParameterSetName = 'Install')][ValidateRange(5, 1440)][int]$EveryMinutes = 60,
    [Parameter(ParameterSetName = 'Uninstall', Mandatory)][switch]$Uninstall
)

$ErrorActionPreference = 'Stop'
$Version = '1.0.0'
$TaskName = 'Asset Desk Agent'
$ProgramFolder = Join-Path $env:ProgramFiles 'AssetDesk'
$DataFolder = Join-Path $env:ProgramData 'AssetDesk'
$ConfigFile = Join-Path $DataFolder 'agent.json'
$LogFile = Join-Path $DataFolder 'agent.log'

function Assert-Administrator {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal $identity
    if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        throw 'Run this from an elevated PowerShell window (Run as administrator).'
    }
}

function Write-Log([string]$Message) {
    if ((Test-Path $LogFile) -and (Get-Item $LogFile).Length -gt 1MB) {
        Move-Item $LogFile "$LogFile.old" -Force
    }
    Add-Content -Path $LogFile -Value "$(Get-Date -Format s) $Message" -Encoding UTF8
}

function Get-FromEachOU([string[]]$OU, [scriptblock]$Search) {
    if (-not $OU) { return & $Search @{} }
    foreach ($base in $OU) { & $Search @{ SearchBase = $base } }
}

function Get-Report($Config) {
    Import-Module ActiveDirectory

    # Overlapping OUs can return the same object twice, so keep one of each.
    $users = Get-FromEachOU $Config.UserOU {
        param($Scope)
        Get-ADUser -Filter * -Properties DisplayName, EmailAddress, Department, Title @Scope
    } | Sort-Object ObjectGUID -Unique | ForEach-Object {
        @{
            guid       = $_.ObjectGUID.ToString()
            username   = [string]$_.SamAccountName
            name       = [string]$_.DisplayName
            email      = [string]$_.EmailAddress
            department = [string]$_.Department
            title      = [string]$_.Title
            enabled    = [bool]$_.Enabled
        }
    }
    $computers = Get-FromEachOU $Config.ComputerOU {
        param($Scope)
        Get-ADComputer -Filter * -Properties OperatingSystem, LastLogonDate @Scope
    } | Sort-Object ObjectGUID -Unique | ForEach-Object {
        @{
            guid      = $_.ObjectGUID.ToString()
            name      = [string]$_.Name
            dns       = [string]$_.DNSHostName
            os        = [string]$_.OperatingSystem
            lastLogon = if ($_.LastLogonDate) { $_.LastLogonDate.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ') } else { $null }
            enabled   = [bool]$_.Enabled
        }
    }
    @{
        version   = $Version
        host      = [Environment]::MachineName
        domain    = [string](Get-ADDomain).DNSRoot
        minutes   = $Config.EveryMinutes
        users     = @($users)
        computers = @($computers)
    }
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

function Send-Report($Config) {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    $json = Get-Report $Config | ConvertTo-Json -Depth 4 -Compress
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

function Protect-DataFolder {
    # Use SIDs, because these account names are translated on some systems.
    $acl = New-Object Security.AccessControl.DirectorySecurity
    $acl.SetAccessRuleProtection($true, $false)
    $access = @{ 'S-1-5-18' = 'FullControl'; 'S-1-5-32-544' = 'FullControl'; 'S-1-5-20' = 'Modify' }
    foreach ($sid in $access.Keys) {
        $account = New-Object Security.Principal.SecurityIdentifier $sid
        $rule = New-Object Security.AccessControl.FileSystemAccessRule($account, $access[$sid], 'ContainerInherit,ObjectInherit', 'None', 'Allow')
        $acl.AddAccessRule($rule)
    }
    Set-Acl -Path $DataFolder -AclObject $acl
}

function Install-Agent {
    Assert-Administrator
    if ($ServerUrl.Scheme -ne 'https') { throw 'ServerUrl must start with https://.' }
    if (-not (Get-Module -ListAvailable ActiveDirectory)) {
        throw 'The ActiveDirectory module is missing. Run: Install-WindowsFeature RSAT-AD-PowerShell'
    }
    $secure = Read-Host 'Paste the agent token' -AsSecureString
    $token = (New-Object Net.NetworkCredential('', $secure)).Password.Trim()
    if (-not $token) { throw 'A token is needed. Create one on the Agent page of the web app.' }

    $config = [pscustomobject]@{
        ServerUrl    = $ServerUrl.AbsoluteUri.TrimEnd('/')
        Token        = $token
        UserOU       = @($UserOU)
        ComputerOU   = @($ComputerOU)
        EveryMinutes = $EveryMinutes
    }
    Write-Host 'Sending a first report...'
    $result = Send-Report $config
    Write-Host "Accepted: $($result.people) people and $($result.computers) computers."

    New-Item -ItemType Directory -Path $ProgramFolder, $DataFolder -Force | Out-Null
    Protect-DataFolder
    $config | ConvertTo-Json | Set-Content -Path $ConfigFile -Encoding UTF8
    $script = Join-Path $ProgramFolder 'AssetDeskAgent.ps1'
    if ($PSCommandPath -ne $script) { Copy-Item $PSCommandPath $script -Force }

    $powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $action = New-ScheduledTaskAction -Execute $powershell -Argument "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$script`""
    $trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(5) -RepetitionInterval (New-TimeSpan -Minutes $EveryMinutes)
    $principal = New-ScheduledTaskPrincipal -UserId 'S-1-5-20' -LogonType ServiceAccount -RunLevel Limited
    $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 30)
    Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
    Start-ScheduledTask -TaskName $TaskName
    Write-Host "Installed. It reports every $EveryMinutes minutes. Log: $LogFile"
}

function Uninstall-Agent {
    Assert-Administrator
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
    foreach ($file in $ConfigFile, $LogFile, "$LogFile.old", (Join-Path $ProgramFolder 'AssetDeskAgent.ps1')) {
        if (Test-Path $file) { Remove-Item $file -Force }
    }
    Write-Host 'The Asset Desk agent has been removed.'
}

if ($Install) { Install-Agent; return }
if ($Uninstall) { Uninstall-Agent; return }

if (-not (Test-Path $ConfigFile)) { throw 'The agent is not installed. Run this script with -Install.' }
try {
    $result = Send-Report (Get-Content $ConfigFile -Raw -Encoding UTF8 | ConvertFrom-Json)
    Write-Log "Reported $($result.people) people and $($result.computers) computers."
}
catch {
    Write-Log "Failed: $($_.Exception.Message)"
    exit 1
}
