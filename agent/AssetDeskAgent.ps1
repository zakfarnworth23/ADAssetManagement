#Requires -Version 5.1
<#
.SYNOPSIS
  Connects Active Directory, and the hardware details of its computers, to Asset Desk.
.DESCRIPTION
  Set it up from an elevated Windows PowerShell window:

    .\AssetDeskAgent.ps1 -Setup

  Run that on a domain controller first. It makes a service account that can read Active Directory
  but not change it, and the Group Policy that has computers read their own hardware details and
  hand them in. Then run it on the server that will do the reading, such as the app server. That
  part needs a domain account that is an administrator of that server, not a domain administrator. It asks for the token from the
  Agent page and shows your domain as a tree, to tick the OUs whose computers go in the register.

  It runs as a scheduled task and only makes outgoing connections. The web app can ask it for one
  thing: to read Active Directory again now. No computer sends anything to a domain controller.

  Update it, keeping the token and OUs:

    & 'C:\Program Files\AssetDesk\AssetDeskAgent.ps1' -Update

  That gets the latest release from GitHub and checks it. It never takes code from the app
  server. Without internet access here, copy a newer script over and run that with -Update.

  Choose the OUs again with:  .\AssetDeskAgent.ps1 -ChooseOUs
  Remove it with:             .\AssetDeskAgent.ps1 -Uninstall
.PARAMETER UserOU
  Only report users in these OUs. The default is the whole domain.
.PARAMETER ComputerOU
  Only report computers in these OUs. The default is the whole domain.
#>
[CmdletBinding(DefaultParameterSetName = 'Report')]
param(
    [Parameter(ParameterSetName = 'Setup', Mandatory)][switch]$Setup,
    [Parameter(ParameterSetName = 'Install', Mandatory)][switch]$Install,
    [Parameter(ParameterSetName = 'Install', Mandatory)][uri]$ServerUrl,
    [Parameter(ParameterSetName = 'Install')][string[]]$UserOU = @(),
    [Parameter(ParameterSetName = 'Install')][string[]]$ComputerOU = @(),
    [Parameter(ParameterSetName = 'Install')][ValidateRange(5, 1440)][int]$EveryMinutes = 60,
    # Run as this server's own account in Active Directory, not a service account. It is also an ordinary one.
    [Parameter(ParameterSetName = 'Install')][switch]$ComputerAccount,
    [Parameter(ParameterSetName = 'Update', Mandatory)][switch]$Update,
    [Parameter(ParameterSetName = 'ChooseOUs', Mandatory)][switch]$ChooseOUs,
    [Parameter(ParameterSetName = 'Uninstall', Mandatory)][switch]$Uninstall
)

$ErrorActionPreference = 'Stop'
$Version = '1.7.0'
# The only place updates come from. Never the app server: a break-in there must not reach this one.
$Repository = 'zakfarnworth23/ADAssetManagement'
$TaskName = 'Asset Desk Agent'
$ProgramFolder = Join-Path $env:ProgramFiles 'AssetDesk'
$DataFolder = Join-Path $env:ProgramData 'AssetDesk'
$ConfigFile = Join-Path $DataFolder 'agent.json'
$LogFile = Join-Path $DataFolder 'agent.log'
$StateFile = Join-Path $DataFolder 'agent.state'
$PolicyName = 'Asset Desk inventory'
# What a domain controller remembers about the Group Policy. It holds no token.
$PolicyFile = Join-Path $DataFolder 'policy.json'
$AccountName = 'AssetDeskAgent'

# Each computer runs this on itself. Source: agent/Get-DeviceDetails.ps1
$DeviceScript = @'
#Requires -Version 5.1
# Asset Desk: reads this computer's own hardware details and hands them in. Group Policy runs it.
# It changes nothing here, needs no password, and leaves out files and installed programs. It says who
# is signed in only with -Users, which the person installing the agent has to choose.
param([Parameter(Mandatory)][string]$Share, [switch]$Users, [ValidateRange(0, 30)][int]$WatchMinutes = 0)

$ErrorActionPreference = 'Stop'
$folder = Join-Path $env:ProgramData 'AssetDesk'
$memory = Join-Path $folder 'device.json'

function Get-Quietly([scriptblock]$Read) { try { & $Read } catch { $null } }
function Get-Class([string]$Class, [string]$Namespace = 'root\cimv2', [string]$Filter) {
    $query = @{ ClassName = $Class; Namespace = $Namespace; OperationTimeoutSec = 30 }
    if ($Filter) { $query.Filter = $Filter }
    Get-Quietly { Get-CimInstance @query }
}
function ConvertTo-Day($Date) { if ($Date) { ([datetime]$Date).ToString('yyyy-MM-dd') } }
function ConvertFrom-Codes($Codes) { -join ($Codes | Where-Object { $_ } | ForEach-Object { [char]$_ }) }

function Get-Form($System, $Chassis) {
    if ("$($System.Manufacturer) $($System.Model)" -match 'Virtual|VMware|KVM|QEMU|Xen|HVM|Parallels') { return 'Virtual machine' }
    if ($System.DomainRole -ge 2) { return 'Server' }
    if ($Chassis | Where-Object { $_ -in 30, 32 }) { return 'Tablet' }
    if ($System.PCSystemType -eq 2 -or ($Chassis | Where-Object { $_ -in 8, 9, 10, 14, 31 })) { return 'Laptop' }
    'Desktop'
}

# When the maker's own tool keeps the warranty in Windows: Lenovo Commercial Vantage, with its policy to
# write it to WMI, or Dell Command | Monitor. Only a year-first date is taken, so none is misread.
function Get-WarrantyEnd {
    @(Get-Class Lenovo_WarrantyInformation 'root\Lenovo') + @(Get-Class DCIM_AssetWarrantyInformation 'root\dcim\sysman') +
    @(Get-Class DCIM_AssetExtendedWarrantyInformation 'root\dcim\sysman') | ForEach-Object {
        if ($_.EndDate -is [datetime]) { $_.EndDate.ToString('yyyy-MM-dd') }
        elseif ("$($_.EndDate)" -match '^(20\d\d)[-/]?(\d\d)[-/]?(\d\d)') { "$($Matches[1])-$($Matches[2])-$($Matches[3])" }
    } | Sort-Object | Select-Object -Last 1
}

function Get-Details {
    $system = Get-Class Win32_ComputerSystem
    $product = Get-Class Win32_ComputerSystemProduct | Select-Object -First 1
    $bios = Get-Class Win32_BIOS | Select-Object -First 1
    $enclosure = Get-Class Win32_SystemEnclosure | Select-Object -First 1
    $os = Get-Class Win32_OperatingSystem
    $cpu = @(Get-Class Win32_Processor)
    $modules = @(Get-Class Win32_PhysicalMemory)
    $tpm = Get-Class Win32_Tpm 'root\cimv2\Security\MicrosoftTpm' | Select-Object -First 1
    $drive = Get-Class Win32_EncryptableVolume 'root\cimv2\Security\MicrosoftVolumeEncryption' "DriveLetter='$env:SystemDrive'"
    $antivirus = Get-Class AntiVirusProduct 'root\SecurityCenter2' | Sort-Object { $_.displayName -match 'Defender' } | Select-Object -First 1
    $battery = Get-Class Win32_Battery | Select-Object -First 1
    $full = (Get-Class BatteryFullChargedCapacity 'root\wmi' | Measure-Object FullChargedCapacity -Sum).Sum
    $designed = (Get-Class BatteryStaticData 'root\wmi' | Measure-Object DesignedCapacity -Sum).Sum
    $build = Get-Quietly { Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion' }
    $updated = Get-Class Win32_QuickFixEngineering | ForEach-Object { Get-Quietly { $_.InstalledOn } } | Sort-Object | Select-Object -Last 1

    $details = @{
        manufacturer = $system.Manufacturer
        # Lenovo puts a part number in Model, and the name people know in the product version.
        model        = if ($system.Manufacturer -match 'Lenovo' -and "$($product.Version)" -match '[a-z]{3}') { $product.Version } else { $system.Model }
        serial       = $bios.SerialNumber
        form         = Get-Form $system $enclosure.ChassisTypes
        biosVersion  = $bios.SMBIOSBIOSVersion
        biosDate     = ConvertTo-Day $bios.ReleaseDate
        assetTag     = $enclosure.SMBIOSAssetTag
        board        = (Get-Class Win32_BaseBoard | Select-Object -First 1).Product
        os           = @{
            name = $os.Caption; version = $build.DisplayVersion; build = "$($os.BuildNumber).$($build.UBR)"
            installed = ConvertTo-Day $os.InstallDate; updated = ConvertTo-Day $updated
            started = if ($os.LastBootUpTime) { $os.LastBootUpTime.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ') }
        }
        cpu          = @{
            name = $cpu[0].Name; mhz = $cpu[0].MaxClockSpeed
            cores = ($cpu | Measure-Object NumberOfCores -Sum).Sum; threads = ($cpu | Measure-Object NumberOfLogicalProcessors -Sum).Sum
        }
        memory       = @{
            bytes = $(if ($modules) { ($modules | Measure-Object Capacity -Sum).Sum } else { $system.TotalPhysicalMemory })
            slots = (Get-Class Win32_PhysicalMemoryArray | Measure-Object MemoryDevices -Sum).Sum
            modules = @($modules | ForEach-Object { @{ bytes = $_.Capacity; mhz = $(if ($_.ConfiguredClockSpeed) { $_.ConfiguredClockSpeed } else { $_.Speed }); maker = $_.Manufacturer; slot = $_.DeviceLocator } })
        }
        graphics     = @(Get-Class Win32_VideoController | ForEach-Object { @{ name = $_.Name; resolution = $(if ($_.CurrentHorizontalResolution) { "$($_.CurrentHorizontalResolution) x $($_.CurrentVerticalResolution)" }) } })
        disks        = @(Get-Class MSFT_PhysicalDisk 'root\Microsoft\Windows\Storage' | Where-Object BusType -ne 7 | ForEach-Object {
                @{ name = $_.FriendlyName; bytes = $_.Size
                    type = $(if ($_.BusType -eq 17) { 'NVMe SSD' } elseif ($_.MediaType -eq 4) { 'SSD' } elseif ($_.MediaType -eq 3) { 'Hard drive' } else { 'Drive' })
                    health = @{ 0 = 'Healthy'; 1 = 'Warning'; 2 = 'Failing' }[[int]$_.HealthStatus] } })
        volumes      = @(Get-Class Win32_LogicalDisk -Filter 'DriveType=3' | ForEach-Object { @{ letter = $_.DeviceID; bytes = $_.Size; free = $_.FreeSpace } })
        network      = @(Get-Class Win32_NetworkAdapterConfiguration -Filter 'IPEnabled=TRUE' | ForEach-Object { @{ name = $_.Description; mac = $_.MACAddress; addresses = @($_.IPAddress | Where-Object { $_ -notmatch '^fe80' }) } })
        monitors     = @(Get-Class WmiMonitorID 'root\wmi' | ForEach-Object { @{ maker = ConvertFrom-Codes $_.ManufacturerName; name = ConvertFrom-Codes $_.UserFriendlyName; serial = ConvertFrom-Codes $_.SerialNumberID } })
        warrantyEnds = Get-WarrantyEnd
        security     = @{
            tpm = $(if ($tpm) { "$($tpm.SpecVersion)".Split(',')[0].Trim() } else { 'None' })
            secureBoot = Get-Quietly { [bool](Confirm-SecureBootUEFI) }
            encrypted = $(if ($drive) { $drive.ProtectionStatus -eq 1 })
            antivirus = $antivirus.displayName
        }
    }
    if ($battery) {
        $details.battery = @{ charge = $battery.EstimatedChargeRemaining; health = $(if ($designed -gt 0 -and $full -gt 0) { [math]::Round(100 * $full / $designed) }) }
    }
    $details
}

# Everyone with a desktop open here, at the keyboard or by Remote Desktop.
function Get-Session {
    $open = @(Get-Class Win32_Process -Filter "Name='explorer.exe'" | Sort-Object CreationDate | ForEach-Object {
            $shell = $_
            $owner = Get-Quietly { Invoke-CimMethod -InputObject $shell -MethodName GetOwner }
            if ($owner.User) { [pscustomobject]@{ name = "$($owner.Domain)\$($owner.User)"; since = $shell.CreationDate.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ') } }
        } | Group-Object name | ForEach-Object { $_.Group[0] })
    $last = Get-Quietly { (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Authentication\LogonUI').LastLoggedOnUser }
    @{ users = $open; last = $last }
}

# Looks once whether there is something to hand in, and does so.
function Invoke-Check {
    # Off the school network there is nowhere to hand it in, so try again next time.
    if (-not (Get-Quietly { Test-Path "$Share\inbox" })) { return }
    $last = Get-Quietly { Get-Content $memory -Raw | ConvertFrom-Json }
    $asked = Get-Quietly { (Get-Item "$Share\requests\$env:COMPUTERNAME" -ErrorAction Stop).LastWriteTimeUtc.Ticks.ToString() }
    $age = if ("$($last.sent)" -match '^\d+$') { [datetime]::UtcNow - [datetime]::new([long]$last.sent) } else { [timespan]::MaxValue }
    $full = $age.TotalHours -ge 24 -or $age.TotalHours -lt 0 -or ($asked -and $asked -ne $last.asked)

    # Who is signed in goes as soon as it changes, and every half hour to show that this computer is on.
    $session = $null; $names = $null; $tell = $false
    if ($Users) {
        # A quick look first. Asking Windows who owns each desktop is slower, so do that only when needed.
        $desktops = (Get-Process explorer -ErrorAction SilentlyContinue | Sort-Object Id | ForEach-Object { "$($_.Id)" }) -join ','
        $quiet = if ("$($last.told)" -match '^\d+$') { [datetime]::UtcNow - [datetime]::new([long]$last.told) } else { [timespan]::MaxValue }
        $due = $quiet.TotalMinutes -ge 30 -or $quiet.TotalMinutes -lt 0
        if ($full -or $due -or $desktops -ne $script:desktops) {
            $session = Get-Session
            $names = ($session.users | ForEach-Object { $_.name }) -join ';'
            $tell = $due -or $names -ne "$($last.names)"
            $script:desktops = $desktops
        }
    }
    if (-not $full -and -not $tell) { return }

    $details = if ($full) { Get-Details } else { @{} }
    if ($Users) { $details.session = $session }
    $name = "$env:COMPUTERNAME.$([guid]::NewGuid().ToString('N'))"
    [IO.File]::WriteAllText("$Share\inbox\$name.tmp", ($details | ConvertTo-Json -Depth 5 -Compress))
    # Not Rename-Item: PowerShell first looks around the folder, which computers are not allowed to do.
    [IO.File]::Move("$Share\inbox\$name.tmp", "$Share\inbox\$name.json")
    New-Item -ItemType Directory -Path $folder -Force | Out-Null
    $now = [datetime]::UtcNow.Ticks.ToString()
    # Plain text throughout: Windows PowerShell saves an empty value as {}, which can't be read back.
    $note = @{ sent = "$($last.sent)"; asked = "$($last.asked)"; names = "$($last.names)"; told = "$($last.told)" }
    if ($full) { $note.sent = $now; $note.asked = "$asked" }
    if ($Users) { $note.names = "$names"; $note.told = $now }
    $note | ConvertTo-Json | Set-Content $memory -Encoding UTF8
}

# Keep a light watch, so that someone looking at this computer in Asset Desk gets an answer in seconds.
# Group Policy starts this again soon after it ends. On battery it looks less often.
$script:desktops = $null
$end = (Get-Date).AddMinutes($WatchMinutes)
$wait = if ((Get-Class Win32_Battery | Select-Object -First 1).BatteryStatus -eq 1) { 45 } else { 10 }
while ($true) {
    Invoke-Check
    if ((Get-Date).AddSeconds($wait) -ge $end) { break }
    Start-Sleep -Seconds $wait
}
exit 0
'@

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

function Test-DomainController { (Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\ProductOptions').ProductType -eq 'LanmanNT' }

# --- What the agent does each time it runs ---

# On some domains an ordinary account can't see whether people are disabled. Going on would report
# everyone as having left, so stop.
function Assert-CanSee($People) {
    if ($People | Where-Object { $null -eq $_.Enabled }) {
        throw "This account can't see which people are disabled in Active Directory, so nothing was sent. Give it Read access to them. See docs/windows.md."
    }
}

# Where the Group Policy is linked, read from Active Directory, because another server may have made it.
function Get-PolicyOUs($Config) {
    $known = @($Config.PolicyOU | Where-Object { $_ })
    if ($known) { return $known }
    $policy = Get-ADObject -LDAPFilter "(&(objectClass=groupPolicyContainer)(displayName=$PolicyName))" | Select-Object -First 1
    if (-not $policy) { return }
    Get-ADOrganizationalUnit -Filter * | Where-Object { "$($_.LinkedGroupPolicyObjects)" -like "*$($policy.Name)*" } | ForEach-Object { $_.DistinguishedName }
}

function Get-ParentDN([string]$DN) { $DN -replace '^(?:\\.|[^,\\])+,', '' }

function Get-Report($Config) {
    Import-Module ActiveDirectory

    # Overlapping OUs can return the same object twice, so keep one of each.
    $found = @(Get-FromEachOU $Config.UserOU {
            param($Scope)
            Get-ADUser -Filter * -Properties DisplayName, EmailAddress, Department, Title @Scope
        } | Sort-Object ObjectGUID -Unique)
    Assert-CanSee $found
    $users = $found | ForEach-Object {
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
            ou        = Get-ParentDN $_.DistinguishedName
        }
    }
    # Nothing at all until someone has chosen, so an early report can't undo a choice made elsewhere.
    $register = $null
    if ($null -ne $Config.RegisterOU) { $register = @($Config.RegisterOU | Where-Object { $_ }) }
    $domain = Get-ADDomain
    @{
        version   = $Version
        host      = [Environment]::MachineName
        domain    = [string]$domain.DNSRoot
        minutes   = $Config.EveryMinutes
        users     = @($users)
        computers = @($computers)
        # For the tree on the Agent page.
        ous       = @($domain.DistinguishedName; $domain.ComputersContainer; Get-ADOrganizationalUnit -Filter * | ForEach-Object { $_.DistinguishedName }) | Where-Object { $_ }
        register  = $register
        policy    = @(Get-PolicyOUs $Config)
        # The app suggests moving it if so.
        onDC      = [bool](Test-DomainController)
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

function Send-Report($Config) { Send-ToApp $Config (Get-Report $Config) }

# Who is in each of the app's groups now, so that removing someone takes effect within minutes. The
# groups were fixed when the agent was installed: the web app can't ask about any others.
function Get-Roles($Groups) {
    $roles = @{}
    foreach ($role in 'Admin', 'Technician', 'Viewer') {
        $dn = $Groups.$role
        if (-not $dn) { continue }
        [void](Get-ADGroup $dn)
        $safe = $dn.Replace('\', '\5c').Replace('*', '\2a').Replace('(', '\28').Replace(')', '\29')
        # The number follows groups inside groups.
        $members = @(Get-ADUser -LDAPFilter "(memberOf:1.2.840.113556.1.4.1941:=$safe)")
        Assert-CanSee $members
        $roles[$role] = @($members | Where-Object { $_.Enabled } | ForEach-Object { $_.SamAccountName })
    }
    $roles
}

function Invoke-Agent {
    $config = Get-Content $ConfigFile -Raw -Encoding UTF8 | ConvertFrom-Json
    $state = if (Test-Path $StateFile) { Get-Content $StateFile -Raw | ConvertFrom-Json } else { [pscustomobject]@{ reported = ''; wanted = '' } }
    $poll = @{ poll = $true }
    if ($config.Groups) { Import-Module ActiveDirectory; $poll.roles = Get-Roles $config.Groups }
    $answer = Send-ToApp $config $poll

    $due = -not $state.reported -or ([datetime]::UtcNow - [datetime]::new([long]$state.reported)).TotalMinutes -ge $config.EveryMinutes
    if ($due -or "$($answer.report)" -ne $state.wanted) {
        $result = Send-Report $config
        Write-Log "Reported $($result.people) people and $($result.computers) computers."
        @{ reported = [datetime]::UtcNow.Ticks.ToString(); wanted = "$($answer.report)" } | ConvertTo-Json | Set-Content $StateFile -Encoding UTF8
    }
}

# --- Choosing OUs ---

# Returns the domain as a TreeView, with the number of computers in and under each OU.
function New-DomainTree([string[]]$Selected) {
    Import-Module ActiveDirectory
    Add-Type -AssemblyName System.Windows.Forms
    $domain = Get-ADDomain
    $places = @([pscustomobject]@{ DN = $domain.DistinguishedName; Name = "$($domain.DNSRoot) (everything)" }
        [pscustomobject]@{ DN = $domain.ComputersContainer; Name = 'Computers (default folder)' })
    $places += @(Get-ADOrganizationalUnit -Filter * | ForEach-Object { [pscustomobject]@{ DN = $_.DistinguishedName; Name = $_.Name } })
    $counts = @{}
    foreach ($computer in Get-ADComputer -Filter *) {
        for ($dn = Get-ParentDN $computer.DistinguishedName; $dn -match ',DC='; $dn = Get-ParentDN $dn) { $counts[$dn] = 1 + $counts[$dn] }
    }
    $tree = New-Object Windows.Forms.TreeView
    $tree.CheckBoxes = $true
    $nodes = @{}
    foreach ($place in $places | Sort-Object { $_.DN.Length }, Name) {
        $count = [int]$counts[$place.DN]
        $node = New-Object Windows.Forms.TreeNode "$($place.Name)   $count $(if ($count -eq 1) { 'computer' } else { 'computers' })"
        $node.Tag = $place.DN
        $nodes[$place.DN] = $node
        $parent = $nodes[(Get-ParentDN $place.DN)]
        if ($parent) { [void]$parent.Nodes.Add($node); $node.Checked = $parent.Checked } else { [void]$tree.Nodes.Add($node) }
        if ($place.DN -in $Selected) { $node.Checked = $true }
    }
    $tree.ExpandAll()
    # Ticking an OU takes everything inside it. Unticking one inside also unticks the OUs around it.
    $tree.Add_AfterCheck({
            param($sender, $change)
            if ($change.Action -eq 'Unknown') { return }
            $below = New-Object Collections.Stack (, @($change.Node.Nodes))
            while ($below.Count) { $n = $below.Pop(); $n.Checked = $change.Node.Checked; foreach ($m in $n.Nodes) { $below.Push($m) } }
            if (-not $change.Node.Checked) { for ($n = $change.Node.Parent; $n; $n = $n.Parent) { $n.Checked = $false } }
        })
    , $tree
}

# The highest ticked OUs. Everything under them is included, so listing it again would add nothing.
function Get-Ticked($Nodes) { foreach ($node in $Nodes) { if ($node.Checked) { $node.Tag } else { Get-Ticked $node.Nodes } } }

function New-PickerWindow($Tree) {
    [Windows.Forms.Application]::EnableVisualStyles()
    $form = New-Object Windows.Forms.Form
    $form.Text = 'Asset Desk: choose OUs'
    $form.Font = New-Object Drawing.Font 'Segoe UI', 10
    $form.Size = New-Object Drawing.Size 620, 680
    $form.MinimumSize = New-Object Drawing.Size 460, 420
    $form.StartPosition = 'CenterScreen'
    $form.TopMost = $true
    $form.BackColor = 'White'
    $title = New-Object Windows.Forms.Label
    $title.Dock = 'Top'; $title.Height = 84; $title.BackColor = [Drawing.Color]::FromArgb(255, 210, 31); $title.Padding = '16,12,16,8'
    $title.Text = "Tick the OUs whose computers belong in the register and should hand in their`nhardware details. Ticking an OU takes everything inside it."
    $buttons = New-Object Windows.Forms.FlowLayoutPanel
    $buttons.Dock = 'Bottom'; $buttons.Height = 60; $buttons.FlowDirection = 'RightToLeft'; $buttons.Padding = '10,10,10,10'
    $save = New-Object Windows.Forms.Button
    $save.Text = 'Use these OUs'; $save.DialogResult = 'OK'; $save.Size = '150,36'; $save.FlatStyle = 'Flat'
    $save.BackColor = [Drawing.Color]::FromArgb(23, 24, 26); $save.ForeColor = 'White'
    $cancel = New-Object Windows.Forms.Button
    $cancel.Text = 'Cancel'; $cancel.DialogResult = 'Cancel'; $cancel.Size = '100,36'; $cancel.FlatStyle = 'Flat'
    $buttons.Controls.AddRange(@($save, $cancel))
    $Tree.Dock = 'Fill'; $Tree.BorderStyle = 'None'; $Tree.ItemHeight = 28; $Tree.ShowLines = $false
    # The last one added is placed first, so the tree gets the space that is left.
    $form.Controls.AddRange(@($Tree, $buttons, $title))
    $form.AcceptButton = $save; $form.CancelButton = $cancel
    $form
}

function Select-OUs([string[]]$Selected) {
    try {
        $tree = New-DomainTree $Selected
        $window = New-PickerWindow $tree
        $answer = $window.ShowDialog()
        $window.Dispose()
    }
    catch [InvalidOperationException] {
        throw 'This server cannot show windows (Server Core). Tick the OUs on the Agent page of the app, or run this on a server with a desktop.'
    }
    if ($answer -ne 'OK') { Write-Host 'No change was made to the chosen OUs.'; return $Selected }
    @(Get-Ticked $tree.Nodes)
}

# --- Setting up ---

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

# The agent's own account can use its folder, and nobody else but administrators can open it.
function Get-OwnRules([string]$Sid) { New-Rule 'S-1-5-18' FullControl; New-Rule 'S-1-5-32-544' FullControl; if ($Sid) { New-Rule $Sid Modify } }

# --- The account it runs as ---

# Refuses an account that can do more than an ordinary one. Any account can read Active Directory.
function Assert-OrdinaryAccount([string]$DN) {
    $groups = @((Get-ADObject $DN -Properties tokenGroups).tokenGroups | ForEach-Object { "$_" })
    if (-not $groups) { throw "Could not check which groups $DN is in. Nothing was changed." }
    # Administrators, operators and domain controllers, whatever the language calls them.
    $strong = @($groups | Where-Object { $_ -match '^S-1-5-32-(544|548|549|550|551|552)$|^S-1-5-9$|^S-1-5-21-[\d-]+-(498|512|516|517|518|519|520|521|526|527)$' })
    if ($strong) { throw "$DN is in a group with administrator rights ($($strong -join ', ')). The agent only needs to read. Take it out of that group first." }
}

# Lets the account run in the background on this server, keeping everyone who already may.
function Add-LogonRight([string]$Sid) {
    $folder = Join-Path $env:ProgramFiles "AssetDeskSetup-$([guid]::NewGuid().ToString('N'))"
    New-Item -ItemType Directory -Path $folder | Out-Null
    try {
        & secedit.exe /export /cfg "$folder\now.inf" /areas USER_RIGHTS /quiet | Out-Null
        if (-not (Test-Path "$folder\now.inf")) { throw 'Windows did not say who may run background tasks here.' }
        $now = Get-Content "$folder\now.inf"
        # Windows treats a service account's task as either kind, depending on the version.
        $lines = foreach ($right in 'SeBatchLogonRight', 'SeServiceLogonRight') {
            $line = $now | Where-Object { $_ -match "^$right\s*=" } | Select-Object -First 1
            $who = @(if ($line) { $line.Split('=', 2)[1].Split(',') | ForEach-Object { $_.Trim() } | Where-Object { $_ } })
            if ("*$Sid" -notin $who) { "$right = $((@($who) + "*$Sid") -join ',')" }
        }
        if (-not $lines) { return }
        @('[Unicode]', 'Unicode=yes', '[Version]', 'signature="$CHICAGO$"', 'Revision=1', '[Privilege Rights]') + $lines | Set-Content "$folder\new.inf" -Encoding Unicode
        & secedit.exe /configure /db "$folder\new.sdb" /cfg "$folder\new.inf" /areas USER_RIGHTS /quiet | Out-Null
        if ($LASTEXITCODE) { throw "Windows did not let the account run background tasks here (secedit $LASTEXITCODE)." }
    }
    finally { Remove-Item $folder -Recurse -Force -ErrorAction SilentlyContinue }
}

# The tools for reading Active Directory, which are part of Windows Server.
function Install-ReadingTools {
    if (Get-Module -ListAvailable ActiveDirectory) { return }
    if (-not (Get-Command Install-WindowsFeature -ErrorAction SilentlyContinue)) { throw 'The agent needs a Windows Server, with the ActiveDirectory module for PowerShell.' }
    if ((Read-Host 'This server needs the Active Directory tools for PowerShell (RSAT-AD-PowerShell). Install them now? (y/n)') -notmatch '^y') { throw 'Stopped. Nothing was changed.' }
    Write-Host 'Installing them...'
    Install-WindowsFeature RSAT-AD-PowerShell | Out-Null
}

# Chooses who the agent runs as on this server, and makes sure that is an ordinary account.
function Set-AgentAccount($Config) {
    $domain = Get-ADDomain
    if (-not $ComputerAccount) {
        $account = Get-ADServiceAccount -Filter "SamAccountName -eq '$AccountName$'"
        $ready = $false
        if ($account) {
            try { Install-ADServiceAccount $account; $ready = Test-ADServiceAccount $AccountName } catch { Write-Host "$_" -ForegroundColor Yellow }
        }
        if ($ready) {
            Assert-OrdinaryAccount $account.DistinguishedName
            Add-LogonRight $account.SID.Value
            $Config.Account = "$($domain.NetBIOSName)\$AccountName$"
            $Config.AccountSid = $account.SID.Value
            Write-Host "It will run as $($Config.Account), which can read Active Directory and not change it."
            return
        }
        if ($account) { Write-Host "`
This server can't use the service account $AccountName yet. On a domain controller, run the same command and choose this server, $env:COMPUTERNAME." -ForegroundColor Yellow }
        else { Write-Host "`
There is no service account yet. It is made by running the same command on a domain controller first." -ForegroundColor Yellow }
        Write-Host "You can stop and do that, or use this server's own account. That can also only read, but other Windows services here share it."
        if ((Read-Host "Use this server's own account? (y/n)") -notmatch '^y') { throw 'Stopped. Nothing was changed.' }
    }
    Assert-OrdinaryAccount (Get-ADComputer $env:COMPUTERNAME).DistinguishedName
    $Config.Account = ''
    $Config.AccountSid = 'S-1-5-20'
}

# --- On a domain controller: the service account and the Group Policy ---

# Windows makes service accounts' passwords from one key for the whole forest. Returns whether it is ready.
function Initialize-PasswordKey {
    $keys = @(Get-KdsRootKey)
    if ($keys | Where-Object { $_.EffectiveTime -le (Get-Date) }) { return $true }
    if ($keys) { Write-Host "Your domain's key for service accounts is ready at $(($keys | Sort-Object EffectiveTime)[0].EffectiveTime). Run this again then." -ForegroundColor Yellow; return $false }
    Write-Host "`
Service accounts that look after their own passwords need a key in Active Directory, once for the whole forest. You don't have one."
    if ((Read-Host 'Create it? It is a normal part of Windows and changes nothing else (y/n)') -notmatch '^y') { return $false }
    if (@(Get-ADDomainController -Filter *).Count -eq 1 -and @((Get-ADForest).Domains).Count -eq 1) {
        # The usual ten hours are for other domain controllers to receive it, and there are none.
        Add-KdsRootKey -EffectiveTime (Get-Date).AddHours(-10) | Out-Null
        return $true
    }
    Add-KdsRootKey -EffectiveImmediately | Out-Null
    Write-Host 'Created. Your other domain controllers need ten hours to receive it. Run this again after that.' -ForegroundColor Yellow
    $false
}

# Makes the account, or lets a different server use it. Only that one server can.
function Set-ServiceAccount($Computer) {
    $domain = Get-ADDomain
    $about = 'Asset Desk agent. Reads Active Directory. Needs no groups. Made by AssetDeskAgent.ps1.'
    $account = Get-ADServiceAccount -Filter "SamAccountName -eq '$AccountName$'"
    if ($account) { Set-ADServiceAccount $account -PrincipalsAllowedToRetrieveManagedPassword $Computer.DistinguishedName -Description $about }
    else { New-ADServiceAccount -Name $AccountName -DNSHostName "$AccountName.$($domain.DNSRoot)" -PrincipalsAllowedToRetrieveManagedPassword $Computer.DistinguishedName -KerberosEncryptionType AES128, AES256 -Description $about }
    $account = Get-ADServiceAccount -Filter "SamAccountName -eq '$AccountName$'"
    Assert-OrdinaryAccount $account.DistinguishedName
    Write-Host "The service account $($domain.NetBIOSName)\$AccountName$ is ready. It can read Active Directory and not change it, and only $($Computer.Name) can use it." -ForegroundColor Green
}

function Read-Json([string]$Path) { if (Test-Path $Path) { Get-Content $Path -Raw -Encoding UTF8 | ConvertFrom-Json } }

# What this domain controller knows about the Group Policy, from here or from an agent that ran here before.
function Get-PolicyFacts {
    $saved = Read-Json $PolicyFile
    if (-not $saved) { $saved = Read-Json $ConfigFile }
    [pscustomobject]@{ Server = "$($saved.Server)"; Share = "$($saved.Share)"; Users = [bool]$saved.Users; PolicyOU = @($saved.PolicyOU | Where-Object { $_ }) }
}

function Save-PolicyFacts($Facts) {
    if (-not (Test-Path $DataFolder)) { New-Item -ItemType Directory -Path $DataFolder | Out-Null; Set-FolderAccess $DataFolder @(Get-OwnRules) }
    $Facts | ConvertTo-Json | Set-Content -Path $PolicyFile -Encoding UTF8
}

function Read-UsersChoice {
    Write-Host "`
It can also show who is signed in to each computer, or was last. That is personal data: only choose it"
    Write-Host 'if you need it, and tell your staff and pupils. Technicians and Admins see it, and only the latest is kept.'
    (Read-Host 'Show who is signed in? (y/n)') -match '^y'
}

# Chooses which OUs hand in hardware details. It talks to nobody but Active Directory.
function Set-Policy($Facts) {
    if (-not $Facts.Share) {
        $domain = (Get-ADDomain).DNSRoot
        $name = (Read-Host 'Which server runs Asset Desk? Computers hand their details in there (its name)').Trim().Split('.')[0]
        if ($name -notmatch '^[A-Za-z0-9-]{1,15}$' -or -not (Get-ADComputer -Filter "Name -eq '$name'")) { throw "There is no computer called $name in the domain." }
        $Facts.Share = "\\$($name.ToLower()).$domain\AssetDesk$"
    }
    $before = $Facts.PolicyOU
    $Facts.PolicyOU = @(Select-OUs $before)
    if (-not $Facts.PolicyOU) { Write-Host 'No OUs are ticked, so no computers hand in their details.'; if (-not $before) { return } }
    else { $Facts.Users = Read-UsersChoice }
    Publish-Policy $Facts.PolicyOU $before $Facts.Share $Facts.Users
    Save-PolicyFacts $Facts
}

function Set-UpDomainController {
    if (-not (Get-Module -ListAvailable ActiveDirectory)) { throw 'The ActiveDirectory module is missing. Run: Install-WindowsFeature RSAT-AD-PowerShell' }
    $facts = Get-PolicyFacts
    $here = Test-Path $ConfigFile
    Write-Host "`
The agent should run on another server, as an account that can only read Active Directory. The app server is fine."
    $name = (Read-Host "Which server? Type its name$(if ($facts.Server) { ", or nothing for $($facts.Server)" } elseif ($here) { ', or nothing to leave it on this domain controller' })").Trim().Split('.')[0]
    if (-not $name) { $name = $facts.Server }
    if (-not $name -and $here) { Update-Agent; return }
    $computer = if ($name -match '^[A-Za-z0-9-]{1,15}$') { Get-ADComputer -Filter "Name -eq '$name'" -Properties PrimaryGroupID }
    if (-not $computer) { throw "There is no computer called $name in the domain. Nothing was changed." }
    if ($computer.PrimaryGroupID -in 516, 521) { throw "$name is a domain controller. Choose another server. Nothing was changed." }
    if (-not (Initialize-PasswordKey)) { return }
    Set-ServiceAccount $computer
    $facts.Server = $computer.Name
    Save-PolicyFacts $facts

    if ($facts.Share -and $facts.PolicyOU) {
        Publish-Policy $facts.PolicyOU $facts.PolicyOU $facts.Share $facts.Users
    }
    elseif ((Read-Host 'Should your computers hand in their own hardware details? This makes a Group Policy (y/n)') -match '^y') { Set-Policy $facts }

    if ($here -and (Read-Host "`
There is an older agent on this domain controller. Does the Agent page already show $name reporting, so that I can remove this one? (y/n)") -match '^y') {
        Uninstall-Agent
        Write-Host "All done. The agent runs only on $name now." -ForegroundColor Green
        return
    }
    Write-Host "`
Next:" -ForegroundColor Green
    Write-Host '  1. In the app, open Admin, Agent and choose New token.'
    Write-Host "  2. On $name, run the same command as here. Sign in with a domain account that is an administrator of that server, but not a domain administrator."
    if ($here) { Write-Host "  3. When the Agent page shows $name reporting, run it here once more to remove the older agent." }
}

# One command for every case: what it does depends on which computer this is.
function Start-Setup {
    Assert-Administrator
    if (Test-DomainController) { Set-UpDomainController; return }
    if (Test-Path $ConfigFile) { Update-Agent; return }
    $address = (Read-Host 'The address of your Asset Desk, such as https://assets.school.local').Trim()
    if ($address -notmatch '^https?://') { $address = "https://$address" }
    $script:ServerUrl = [uri]$address
    Install-Agent
}

function New-TaskXml([string]$Script, [string]$Share, [bool]$Users) {
    $e = { param($t) [Security.SecurityElement]::Escape($t) }
    $arguments = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$Script`" -Share `"$Share`" -WatchMinutes 10$(if ($Users) { ' -Users' })"
    $now = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'
    $moments = ''
    if ($Users) {
        # Also run when someone signs in, unlocks, connects or signs out, so the app knows soon after. The
        # short wait lets the desktop open first. Windows logs event 7002 when someone signs out.
        $signOut = & $e '<QueryList><Query Id="0" Path="System"><Select Path="System">*[System[Provider[@Name="Microsoft-Windows-Winlogon"] and EventID=7002]]</Select></Query></QueryList>'
        $moments = '<LogonTrigger><Enabled>true</Enabled><Delay>PT20S</Delay></LogonTrigger>'
        foreach ($change in 'SessionUnlock', 'ConsoleConnect', 'RemoteConnect') { $moments += "<SessionStateChangeTrigger><Enabled>true</Enabled><Delay>PT10S</Delay><StateChange>$change</StateChange></SessionStateChangeTrigger>" }
        $moments += "<EventTrigger><Enabled>true</Enabled><Subscription>$signOut</Subscription><Delay>PT10S</Delay></EventTrigger>"
    }
    @"
<?xml version="1.0" encoding="utf-8"?>
<ScheduledTasks clsid="{CC63F200-7309-4ba0-B154-A71CD118DBCC}"><TaskV2 clsid="{D8896631-B747-47a7-84A6-C155337F3BC8}" name="$PolicyName" image="2" changed="$now" uid="{$([guid]::NewGuid().ToString().ToUpper())}" userContext="0" removePolicy="0"><Properties action="U" name="$PolicyName" runAs="NT AUTHORITY\System" logonType="S4U"><Task version="1.2"><RegistrationInfo><Author>Asset Desk</Author><Description>Reads this computer's hardware details for the asset register.</Description></RegistrationInfo><Principals><Principal id="Author"><UserId>NT AUTHORITY\System</UserId><LogonType>S4U</LogonType><RunLevel>HighestAvailable</RunLevel></Principal></Principals><Settings><IdleSettings><StopOnIdleEnd>false</StopOnIdleEnd><RestartOnIdle>false</RestartOnIdle></IdleSettings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><AllowHardTerminate>true</AllowHardTerminate><StartWhenAvailable>true</StartWhenAvailable><RunOnlyIfNetworkAvailable>true</RunOnlyIfNetworkAvailable><AllowStartOnDemand>true</AllowStartOnDemand><Enabled>true</Enabled><Hidden>false</Hidden><ExecutionTimeLimit>PT20M</ExecutionTimeLimit><Priority>7</Priority></Settings><Triggers><TimeTrigger><Enabled>true</Enabled><StartBoundary>2026-01-01T00:00:00</StartBoundary><RandomDelay>PT20S</RandomDelay><Repetition><Interval>PT1M</Interval><StopAtDurationEnd>false</StopAtDurationEnd></Repetition></TimeTrigger>$moments</Triggers><Actions Context="Author"><Exec><Command>%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe</Command><Arguments>$(& $e $arguments)</Arguments></Exec></Actions></Task></Properties></TaskV2></ScheduledTasks>
"@
}

# Creates or updates the Group Policy, and links it to the chosen OUs.
function Publish-Policy([string[]]$OUs, [string[]]$Before, [string]$Share, [bool]$Users) {
    Import-Module GroupPolicy
    $domain = Get-ADDomain
    $me = "$env:COMPUTERNAME.$($domain.DNSRoot)"
    $policy = Get-GPO -Name $PolicyName -Server $me -ErrorAction SilentlyContinue
    if (-not $policy) { $policy = New-GPO -Name $PolicyName -Server $me -Comment 'Computers hand their hardware details to Asset Desk. Made by AssetDeskAgent.ps1.' }
    $id = "{$($policy.Id.ToString().ToUpper())}"
    $folder = "\\$me\SYSVOL\$($domain.DNSRoot)\Policies\$id"
    New-Item -ItemType Directory -Path "$folder\Machine\AssetDesk", "$folder\Machine\Preferences\ScheduledTasks" -Force | Out-Null
    Set-Content "$folder\Machine\AssetDesk\Get-DeviceDetails.ps1" $DeviceScript -Encoding UTF8
    $script = "\\$($domain.DNSRoot)\SYSVOL\$($domain.DNSRoot)\Policies\$id\Machine\AssetDesk\Get-DeviceDetails.ps1"
    Set-Content "$folder\Machine\Preferences\ScheduledTasks\ScheduledTasks.xml" (New-TaskXml $script $Share $Users) -Encoding UTF8

    # Tell Windows that this policy contains a scheduled task, and that it has changed.
    $object = Get-ADObject "CN=$id,CN=Policies,CN=System,$($domain.DistinguishedName)" -Properties versionNumber -Server $me
    $number = [int]$object.versionNumber + 1
    Set-ADObject $object -Server $me -Replace @{
        versionNumber = $number
        gPCMachineExtensionNames = '[{00000000-0000-0000-0000-000000000000}{CAB54552-DEEA-4691-817E-ED4A4D1AFC72}][{AADCED64-746C-4633-A97C-D61349046527}{CAB54552-DEEA-4691-817E-ED4A4D1AFC72}]'
    }
    Set-Content "$folder\GPT.INI" "[General]`r`nVersion=$number" -Encoding ascii

    foreach ($ou in $OUs) {
        if ($ou -eq $domain.ComputersContainer) {
            Write-Host 'Windows does not allow policies on the default Computers folder. Its computers go in the register, but without hardware details. Move them to an OU to get those.' -ForegroundColor Yellow
            continue
        }
        $links = (Get-GPInheritance -Target $ou -Server $me).GpoLinks.DisplayName
        if ($PolicyName -notin $links) { New-GPLink -Name $PolicyName -Target $ou -LinkEnabled Yes -Server $me | Out-Null }
    }
    foreach ($ou in $Before | Where-Object { $_ -notin $OUs -and $_ -ne $domain.ComputersContainer }) {
        Remove-GPLink -Name $PolicyName -Target $ou -Server $me -ErrorAction SilentlyContinue | Out-Null
    }
    Write-Host "The Group Policy '$PolicyName' is in place. Computers pick it up within about two hours, or at once with: gpupdate"
}

function Set-RegisterOUs($Config) {
    $before = @($Config.RegisterOU | Where-Object { $_ })
    $Config.RegisterOU = @(Select-OUs $before)
    if (-not $Config.RegisterOU) { Write-Host 'No OUs are ticked, so computers are listed on the Agent page but not added to the register.'; return }
    $Config.RegisterOU | ForEach-Object { Write-Host "  $_" }
    if (-not (Test-DomainController)) { return }
    if (-not $Config.Share) {
        Write-Host 'Hardware details need Asset Desk to run on your own Windows server, so that step is left out.'
        return
    }
    Write-Host "`nAsset Desk can also read each computer's maker, model, battery and so on. This makes a Group Policy,"
    Write-Host "linked to those OUs, that has each computer hand its own details in to the app server:  $($Config.Share)"
    if ((Read-Host 'Is that your app server, and shall I create or update the policy? (y/n)') -match '^y') {
        $Config.Users = Read-UsersChoice
        Publish-Policy $Config.RegisterOU @($Config.PolicyOU) $Config.Share $Config.Users
        $Config.PolicyOU = $Config.RegisterOU
    }
}

# The app says where details are handed in and which groups may sign in. Both are shown to the person
# installing this and then kept, so a break-in on the website can't change them later.
function Set-AppFacts($Config) {
    $about = Send-ToApp $Config @{ poll = $true }
    $domain = [regex]::Escape((Get-ADDomain).DNSRoot)
    $Config.Share = if ("$($about.share)" -match "^\\\\[a-z0-9-]+\.$domain\\AssetDesk\$`$") { $about.share } else { '' }
    $Config.Groups = $about.groups
}

# The same, for an agent that already has groups. The app may not change them without a yes from here.
function Update-AppFacts($Config) {
    $before = $Config.Groups
    Set-AppFacts $Config
    $changed = @('Admin', 'Technician', 'Viewer' | Where-Object { "$($before.$_)" -ne "$($Config.Groups.$_)" })
    if (-not $changed) { return }
    Write-Host "`nThe app now names other groups. The agent would tell it who is in them:" -ForegroundColor Yellow
    $changed | ForEach-Object { Write-Host "  $_`: $($Config.Groups.$_)" }
    if ((Read-Host 'Did you change them on the app server? Use these groups? (y/n)') -notmatch '^y') { $Config.Groups = $before }
}

function Save-Config($Config) { $Config | ConvertTo-Json | Set-Content -Path $ConfigFile -Encoding UTF8 }

# A site with a certificate of its own making is not trusted here yet. Show it, and ask.
function Confirm-Certificate([uri]$Site) {
    $global:AssetDeskProblem = 'None'
    $tcp = New-Object Net.Sockets.TcpClient $Site.Host, $Site.Port
    try {
        $stream = New-Object Net.Security.SslStream($tcp.GetStream(), $false, [Net.Security.RemoteCertificateValidationCallback] { param($s, $c, $chain, $problem) $global:AssetDeskProblem = "$problem"; $true })
        $stream.AuthenticateAsClient($Site.Host, $null, [Security.Authentication.SslProtocols]::Tls12, $false)
        $certificate = New-Object Security.Cryptography.X509Certificates.X509Certificate2 $stream.RemoteCertificate
    }
    finally { $tcp.Close() }
    if ($global:AssetDeskProblem -eq 'None') { return }
    if ($global:AssetDeskProblem -ne 'RemoteCertificateChainErrors') { throw "The certificate at $Site is not for that name ($($global:AssetDeskProblem))." }
    if ($certificate.Subject -ne $certificate.Issuer) { throw "This server does not trust $($certificate.Issuer), which issued the certificate for $Site. Add its root certificate first." }
    Write-Host "`nThis server does not trust the certificate at $Site yet." -ForegroundColor Yellow
    Write-Host "Its fingerprint is:  $($certificate.Thumbprint)"
    Write-Host 'On the app server, this shows the right one:'
    Write-Host '  Import-Module WebAdministration; (Get-WebBinding AssetDesk).certificateHash'
    if ((Read-Host 'Are they the same? Trust it? (y/n)') -notmatch '^y') { throw 'Stopped. Nothing was sent.' }
    $store = New-Object Security.Cryptography.X509Certificates.X509Store 'Root', 'LocalMachine'
    $store.Open('ReadWrite'); $store.Add($certificate); $store.Close()
}

function Install-Agent {
    Assert-Administrator
    if ($ServerUrl.Scheme -ne 'https') { throw 'ServerUrl must start with https://.' }
    Install-ReadingTools
    Confirm-Certificate $ServerUrl
    $secure = Read-Host 'Paste the agent token' -AsSecureString
    $token = (New-Object Net.NetworkCredential('', $secure)).Password.Trim()
    if ($token -notmatch '^[A-Za-z0-9_-]{43}$') { throw "That is not an agent token: it has $($token.Length) characters, and a token has 43. Copy one from the Agent page of the web app." }

    $config = [pscustomobject]@{
        ServerUrl    = $ServerUrl.AbsoluteUri.TrimEnd('/')
        Token        = $token
        UserOU       = @($UserOU)
        ComputerOU   = @($ComputerOU)
        RegisterOU   = $null
        PolicyOU     = @()
        Share        = ''
        Users        = $false
        Groups       = $null
        EveryMinutes = $EveryMinutes
        Account      = ''
        AccountSid   = 'S-1-5-20'
    }
    if (-not (Test-DomainController)) { Set-AgentAccount $config }
    Write-Host 'Sending a first report...'
    $result = Send-Report $config
    Write-Host "Accepted: $($result.people) people and $($result.computers) computers."

    New-Item -ItemType Directory -Path $ProgramFolder, $DataFolder -Force | Out-Null
    if (Test-Path $ConfigFile) {
        $old = Get-Content $ConfigFile -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($null -ne $old.RegisterOU) { $config.RegisterOU = @($old.RegisterOU | Where-Object { $_ }) }
        $config.PolicyOU = @($old.PolicyOU | Where-Object { $_ })
    }
    if (Test-Path $StateFile) { Remove-Item $StateFile -Force }
    Set-FolderAccess $DataFolder @(Get-OwnRules $config.AccountSid)
    Set-AppFacts $config
    if ($config.Groups) {
        Write-Host "`nTo end access within minutes when someone leaves, it will watch who is in these groups:"
        'Admin', 'Technician', 'Viewer' | ForEach-Object { if ($config.Groups.$_) { Write-Host "  $($config.Groups.$_)" } }
    }
    Save-Config $config
    Set-RegisterOUs $config
    Save-Config $config
    Register-Agent $config
    Write-Host "Installed. It checks Active Directory every $EveryMinutes minutes. Log: $LogFile"
    Show-FirstRun
}

# Puts this version of the script in place, and has Windows run it.
function Register-Agent($Config) {
    $script = Join-Path $ProgramFolder 'AssetDeskAgent.ps1'
    if ($PSCommandPath -ne $script) { Copy-Item $PSCommandPath $script -Force }

    $powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $action = New-ScheduledTaskAction -Execute $powershell -Argument "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$script`""
    $trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(2) -RepetitionInterval (New-TimeSpan -Minutes 2)
    # Windows fetches a service account's password itself, so none is typed or stored here.
    $principal = if ($Config.Account) { New-ScheduledTaskPrincipal -UserId $Config.Account -LogonType Password -RunLevel Limited }
    else { New-ScheduledTaskPrincipal -UserId 'S-1-5-20' -LogonType ServiceAccount -RunLevel Limited }
    $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 30)
    Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
    Start-ScheduledTask -TaskName $TaskName
}

# Waits for the first run as its own account, and says how it went. Until now it was you doing the reading.
function Show-FirstRun {
    Write-Host 'Checking that it works as its own account...'
    $since = (Get-Date).AddSeconds(-5)
    for ($i = 0; $i -lt 45; $i++) {
        Start-Sleep -Seconds 2
        $line = if ((Test-Path $LogFile) -and (Get-Item $LogFile).LastWriteTime -ge $since) { Get-Content $LogFile -Tail 1 }
        if ($line -match 'Failed: ') { Write-Host "It started, but: $line" -ForegroundColor Yellow; return }
        if ($line) { Write-Host "It works. $line" -ForegroundColor Green; return }
    }
    $code = (Get-ScheduledTaskInfo $TaskName).LastTaskResult
    Write-Host ('It has not reported yet. Windows says 0x{0:X8}. See "If the agent does not start" in docs/windows.md.' -f $code) -ForegroundColor Yellow
}

# Saves the agent from the latest release in a folder, once it matches what GitHub recorded when it was
# published. Returns nothing if this one is already the latest.
function Save-LatestAgent([string]$Folder) {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    $release = Invoke-RestMethod "https://api.github.com/repos/$Repository/releases/latest" -UseBasicParsing
    $file = $release.assets | Where-Object { $_.name -eq 'AssetDeskAgent.ps1' }
    if (-not $file -or $file.digest -notmatch '^sha256:[0-9a-f]{64}$') { throw 'The latest release has no agent. Nothing was changed.' }
    if (-not "$($file.browser_download_url)".StartsWith("https://github.com/$Repository/releases/download/")) { throw 'The agent is not where it should be. Nothing was changed.' }
    $new = Join-Path $Folder 'AssetDeskAgent.ps1'
    Invoke-WebRequest $file.browser_download_url -OutFile $new -UseBasicParsing
    if ("sha256:$((Get-FileHash $new -Algorithm SHA256).Hash.ToLower())" -ne $file.digest) { throw 'The download does not match what GitHub published. Nothing was changed.' }
    $found = [regex]::Match((Get-Content $new -Raw), "(?m)^\`$Version = '(\d+\.\d+\.\d+)'").Groups[1].Value
    if (-not $found) { throw 'The download is not an agent. Nothing was changed.' }
    # Never go back to an older one, which could have a fault that was fixed since.
    if ([version]$found -lt [version]$Version) { throw "The latest release has agent $found, which is older than this one, $Version. Nothing was changed." }
    if ([version]$found -gt [version]$Version) { $new }
}

# A newer version over an older one. The token, OUs and addresses stay as they are.
function Update-Agent {
    Assert-Administrator
    if (-not (Test-Path $ConfigFile)) { throw 'The agent is not installed here. Run this script with -Setup.' }
    if ($PSCommandPath -eq (Join-Path $ProgramFolder 'AssetDeskAgent.ps1')) {
        # Only administrators can write here, so nobody can swap the file before it runs.
        $folder = Join-Path $env:ProgramFiles "AssetDeskSetup-$([guid]::NewGuid().ToString('N'))"
        New-Item -ItemType Directory -Path $folder | Out-Null
        try {
            $new = Save-LatestAgent $folder
            if ($new) { & $new -Update } else { Write-Host "The agent is version $Version, which is the latest." }
        }
        finally { Remove-Item $folder -Recurse -Force -ErrorAction SilentlyContinue }
        return
    }
    $config = Get-Content $ConfigFile -Raw -Encoding UTF8 | ConvertFrom-Json
    if (Test-Path $StateFile) { Remove-Item $StateFile -Force }
    Register-Agent $config
    $policy = @($config.PolicyOU | Where-Object { $_ })
    # The policy carries the script that computers run, so renew that too.
    $onDC = Test-DomainController
    if ($onDC -and $policy -and $config.Share) { Publish-Policy $policy $policy $config.Share ([bool]$config.Users) }
    Write-Host "The agent is now version $Version. It reports again within two minutes."
    if ($onDC) { Write-Host "It still runs on this domain controller, with more rights than it needs. To move it to another server as a read-only account, run the same command again and type that server's name when it asks." -ForegroundColor Yellow }
}

function Uninstall-Agent {
    Assert-Administrator
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
    foreach ($file in $ConfigFile, $StateFile, $LogFile, "$LogFile.old", (Join-Path $ProgramFolder 'AssetDeskAgent.ps1')) {
        if (Test-Path $file) { Remove-Item $file -Force }
    }
    Write-Host "The Asset Desk agent has been removed. If you made the Group Policy '$PolicyName', delete it in Group Policy Management."
}

if ($Setup) { Start-Setup; return }
if ($Install) { Install-Agent; return }
if ($Update) { Update-Agent; return }
if ($Uninstall) { Uninstall-Agent; return }

if ($ChooseOUs -and -not (Test-Path $ConfigFile) -and (Test-DomainController)) { Assert-Administrator; Set-Policy (Get-PolicyFacts); return }
if (-not (Test-Path $ConfigFile)) { throw 'The agent is not installed. Run this script with -Setup.' }
if ($ChooseOUs) {
    Assert-Administrator
    $config = Get-Content $ConfigFile -Raw -Encoding UTF8 | ConvertFrom-Json
    # An older version did not have this one.
    if (-not $config.PSObject.Properties['Users']) { $config | Add-Member Users $false }
    Update-AppFacts $config
    Set-RegisterOUs $config
    Save-Config $config
    if (Test-Path $StateFile) { Remove-Item $StateFile -Force }
    Start-ScheduledTask -TaskName $TaskName
    Write-Host 'Saved.'
    return
}
try { Invoke-Agent }
catch {
    Write-Log "Failed: $($_.Exception.Message)"
    exit 1
}
