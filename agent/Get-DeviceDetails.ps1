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
