# Checks the hardware details, the inbox and the OU picker on a disposable Windows Server.
$ErrorActionPreference = 'Stop'
if (-not $env:GITHUB_ACTIONS) { throw 'This changes the computer it runs on. It is only for GitHub Actions.' }
function Assert($Condition, $Name) { if (-not $Condition) { throw "FAILED: $Name" }; Write-Host "ok - $Name" }
$root = Split-Path $PSScriptRoot
$agent = "$root\agent\AssetDeskAgent.ps1"
$ast = [Management.Automation.Language.Parser]::ParseFile($agent, [ref]$null, [ref]$null)
. ([scriptblock]::Create((($ast.FindAll({ $args[0] -is [Management.Automation.Language.FunctionDefinitionAst] }, $false) | ForEach-Object { $_.Extent.Text }) -join "`n")))
$embedded = $ast.Find({ $args[0] -is [Management.Automation.Language.AssignmentStatementAst] -and $args[0].Left.Extent.Text -eq '$DeviceScript' }, $true).Right.Expression.Value
$source = (Get-Content "$root\agent\Get-DeviceDetails.ps1" -Raw).TrimEnd()
Assert ($embedded.Replace("`r", '') -eq $source.Replace("`r", '')) 'the agent carries the current device script'

# The collector on the app server.
$inbox = [Management.Automation.Language.Parser]::ParseFile("$root\deploy\iis\Inbox.ps1", [ref]$null, [ref]$null)
. ([scriptblock]::Create((($inbox.FindAll({ $args[0] -is [Management.Automation.Language.FunctionDefinitionAst] }, $false) | ForEach-Object { $_.Extent.Text }) -join "`n")))
$agentText = Get-Content $agent -Raw
Assert ($agentText -notmatch 'New-SmbShare|Read-Inbox|CreateFiles') 'nothing on the domain controller receives files'

Get-Volume | Where-Object DriveLetter | ForEach-Object { Write-Host "Drive $($_.DriveLetter) is $($_.FileSystem)" }
# On C:, where the installer puts it.
$DataFolder = "$env:ProgramData\AssetDeskTest"; $DevicesFolder = "$DataFolder\Devices"; $LogFile = "$DataFolder\inbox.log"
$StateFile = "$DataFolder\agent.state"; $ConfigFile = "$DataFolder\inbox.json"; $PolicyName = 'Asset Desk inventory'; $ShareName = 'AssetDesk$'
New-Item -ItemType Directory "$DevicesFolder\inbox", "$DevicesFolder\requests" -Force | Out-Null

@{ ServerUrl = 'https://x'; Token = 't'; Domain = $env:COMPUTERNAME } | ConvertTo-Json | Set-Content $ConfigFile

# --- A real computer's details ---
Set-Content "$env:RUNNER_TEMP\details.ps1" $embedded -Encoding UTF8
$run = { & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$env:RUNNER_TEMP\details.ps1" -Share $DevicesFolder; if ($LASTEXITCODE) { throw 'The device script failed.' } }
& $run
$files = @(Get-ChildItem "$DevicesFolder\inbox")
Assert ($files.Count -eq 1 -and $files[0].Name -match "^$env:COMPUTERNAME\.[0-9a-f]{32}\.json$") 'a computer hands in one file'
$json = Get-Content $files[0].FullName -Raw
Write-Host $json
$details = $json | ConvertFrom-Json
Assert ($details.manufacturer -and $details.model -and $details.cpu.name -and $details.memory.bytes -gt 1GB -and $details.volumes[0].bytes -gt 1GB -and $details.os.name -match 'Windows') 'it knows its maker, model, processor, memory, drives and system'
Assert ($details.form -eq 'Virtual machine') 'it knows what kind of machine it is'
& $run
Assert (@(Get-ChildItem "$DevicesFolder\inbox").Count -eq 1) 'it does not hand in details again the same day'
Set-Requests @($env:COMPUTERNAME, '..\..\evil', 'C:\evil')
Assert ((Get-ChildItem "$DevicesFolder\requests").Name -eq $env:COMPUTERNAME) 'the web app can only name computers'
& $run
Assert (@(Get-ChildItem "$DevicesFolder\inbox").Count -eq 2) 'it does when someone asks for a refresh'
# Who is signed in, for schools that choose it.
Assert ($json -notmatch 'session') 'it does not say who is signed in unless asked to'
Get-ChildItem "$DevicesFolder\inbox" | Remove-Item -Force
$who = { & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$env:RUNNER_TEMP\details.ps1" -Share $DevicesFolder -Users; if ($LASTEXITCODE) { throw 'The device script failed.' } }
& $who; & $who
$told = @(Get-ChildItem "$DevicesFolder\inbox")
Assert ($told.Count -eq 1) 'it says who is signed in once, not every time'
$light = Get-Content $told[0].FullName -Raw; Write-Host $light
Assert ($light -match '"session"' -and $light -notmatch 'manufacturer') 'and sends only that between daily readings'
Get-ChildItem "$DevicesFolder\inbox" | Remove-Item -Force
Set-Requests @()
Assert (-not (Get-ChildItem "$DevicesFolder\requests")) 'finished requests are cleared'

# Warranty dates, from stand-ins for what Lenovo's and Dell's own tools keep in Windows.
function Add-Stand([string]$Parent, [string]$Child, [string]$Class, [string]$End, [string]$Type) {
    $space = ([wmiclass]"\\.\${Parent}:__Namespace").CreateInstance(); $space.Name = $Child; $space.Put() | Out-Null
    if (-not $Class) { return }
    $new = [System.Management.ManagementClass]::new([System.Management.ManagementScope]::new("\\.\$Parent\$Child"), [System.Management.ManagementPath]::new(), $null)
    $new['__CLASS'] = $Class
    $new.Properties.Add('Id', [System.Management.CimType]::String, $false); $new.Properties['Id'].Qualifiers.Add('key', $true)
    $new.Properties.Add('EndDate', [System.Management.CimType]$Type, $false); $new.Put() | Out-Null
    $row = ([wmiclass]"\\.\$Parent\${Child}:$Class").CreateInstance(); $row.Id = '1'; $row.EndDate = $End; $row.Put() | Out-Null
}
$functions = ($embedded -split '(?m)^# Looks once')[0] -replace '(?m)^param\(.*$', ''
. ([scriptblock]::Create($functions))
Assert ($null -eq (Get-WarrantyEnd)) 'a computer without those tools reports no warranty'
Add-Stand 'root' 'Lenovo' 'Lenovo_WarrantyInformation' '2027-03-31' 'String'
Assert ((Get-WarrantyEnd) -eq '2027-03-31') 'it reads the date Lenovo keeps'
Add-Stand 'root' 'dcim'
Add-Stand 'root\dcim' 'sysman' 'DCIM_AssetWarrantyInformation' '20280630120000.000000+000' 'DateTime'
Assert ((Get-WarrantyEnd) -eq '2028-06-30') 'and the date Dell keeps, choosing the later one'
Remove-Item "$env:ProgramData\AssetDesk\device.json" -Force
Get-ChildItem "$DevicesFolder\inbox" | Remove-Item -Force
& $who
$handed = Get-ChildItem "$DevicesFolder\inbox" -Filter *.json | Get-Content -Raw | ConvertFrom-Json
Assert ($handed.warrantyEnds -eq '2028-06-30') 'and hands it in with the other details'

# On its watch, it answers a request within seconds.
Get-ChildItem "$DevicesFolder\inbox" | Remove-Item -Force
$watch = Start-Process powershell.exe -PassThru -WindowStyle Hidden -ArgumentList "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$env:RUNNER_TEMP\details.ps1`" -Share `"$DevicesFolder`" -WatchMinutes 1 -Users"
Start-Sleep -Seconds 12
$quiet = @(Get-ChildItem "$DevicesFolder\inbox" -Filter *.json).Count
Set-Requests @($env:COMPUTERNAME)
$clock = [Diagnostics.Stopwatch]::StartNew()
while ($clock.Elapsed.TotalSeconds -lt 40 -and @(Get-ChildItem "$DevicesFolder\inbox" -Filter *.json).Count -le $quiet) { Start-Sleep -Milliseconds 300 }
Assert ($quiet -eq 0 -and $clock.Elapsed.TotalSeconds -lt 30) "on its watch, it stays quiet, then answers a request in $([math]::Round($clock.Elapsed.TotalSeconds)) seconds"
Assert ($watch.WaitForExit(75000) -and $watch.ExitCode -eq 0) 'and it ends by itself'
Set-Requests @()
Get-ChildItem "$DevicesFolder\inbox" | Remove-Item -Force

# --- Who wrote it? Local accounts stand in for computer accounts. ---
$plain = "Aa1!$([guid]::NewGuid())".Substring(0, 14)
$password = ConvertTo-SecureString $plain -AsPlainText -Force
foreach ($name in 'PCONE$', 'PCTWO$') { New-LocalUser $name -Password $password | Out-Null }
New-LocalGroup 'TestComputers' | Out-Null
Add-LocalGroupMember 'TestComputers' 'PCONE$', 'PCTWO$'
$group = (Get-LocalGroup 'TestComputers').SID.Value
# Real computer accounts end in a dollar sign. These stand-ins do too.
# The same access as New-DeviceShare gives, for the stand-in group.
$text = ${function:New-DeviceShare}.ToString() -replace '\$computers = .*', "`$computers = @('$group')"
& ([scriptblock]::Create($text)) 'unused'
$share = "\\$env:COMPUTERNAME\AssetDesk$"
Assert ((Get-SmbShare 'AssetDesk$').EncryptData) 'the share is encrypted'
function Invoke-As([string]$Name, [scriptblock]$Do) {
    & net.exe use $share $plain /user:"$env:COMPUTERNAME\$Name$" | Out-Null
    if ($LASTEXITCODE) { throw "Could not open the share as $Name." }
    try { & $Do } finally { & net.exe use $share /delete /y | Out-Null }
}
function Test-Works([scriptblock]$Do) { try { & $Do | Out-Null; $true } catch { $false } }
Get-ChildItem "$DevicesFolder\inbox" | Remove-Item -Force
$id = { [guid]::NewGuid().ToString('N') }
Invoke-As 'PCONE' {
    $script:honest = "PCONE.$(& $id).json"; $script:forged = "PCTWO.$(& $id).json"
    # The same two steps as the device script.
    [IO.File]::WriteAllText("$share\inbox\$honest.tmp", '{"model":"honest"}')
    [IO.File]::Move("$share\inbox\$honest.tmp", "$share\inbox\$honest")
    [IO.File]::WriteAllText("$share\inbox\$forged", '{"model":"forged"}')
}
Invoke-As 'PCTWO' {
    Assert (Test-Works { [IO.File]::WriteAllText("$share\inbox\PCTWO.$(& $id).tmp", 'x') }) 'another computer can hand in its own'
    Assert (-not (Test-Works { [IO.Directory]::GetFiles("$share\inbox") })) 'but cannot list what others handed in'
    Assert (-not (Test-Works { [IO.File]::ReadAllText("$share\inbox\$honest") })) 'or read it'
    Assert (-not (Test-Works { [IO.File]::WriteAllText("$share\inbox\$honest", 'x') })) 'or change it'
    Assert (-not (Test-Works { [IO.File]::Delete("$share\inbox\$honest") })) 'or delete it'
    Assert (-not (Test-Works { [IO.File]::WriteAllText("$share\requests\PCONE", 'x') })) 'or make requests'
}
Assert (Test-Path "$DevicesFolder\inbox\$honest") 'and the first one is still there'
Set-Content "$DevicesFolder\inbox\PCONE.$(& $id).json" ('x' * 300KB)
$items = @(Read-Inbox | Where-Object Item)
Assert ($items.Count -eq 1 -and $items[0].Item.computer -eq 'PCONE' -and $items[0].Item.data.model -eq 'honest') 'only a file written by the computer it is about is believed'

# --- One run of the collector ---
$global:sent = @()
function Send-ToApp($Config, $Content) { $global:sent += , $Content; [pscustomobject]@{ refresh = @('PCTWO'); report = '2026-12-28T10:00:00Z' } }
Invoke-Inbox
Assert ($sent[0].items.Count -eq 1 -and -not (Get-ChildItem "$DevicesFolder\inbox" -Filter *.json) -and (Get-ChildItem "$DevicesFolder\requests").Name -eq 'PCTWO') 'the collector passes details on, and passes requests back'

# --- The size limit ---
try { Set-SizeLimit } catch { & fltmc.exe; Get-Service srmsvc | Format-List; Get-WinEvent -FilterHashtable @{ LogName = 'Application', 'System'; Level = 1, 2, 3; StartTime = (Get-Date).AddMinutes(-10) } -ErrorAction SilentlyContinue | Where-Object ProviderName -match 'SRM|Quota|Filter' | Select-Object -First 6 | Format-List TimeCreated, ProviderName, Message; throw }
$quota = Get-FsrmQuota -Path $DevicesFolder
Assert ($quota.Size -eq 500MB -and -not $quota.SoftLimit) 'the drop-off folder has a hard limit of 500 MB'
Set-FsrmQuota -Path $DevicesFolder -Size 5MB
Invoke-As 'PCTWO' {
    $full = 0
    foreach ($i in 1..10) { try { [IO.File]::WriteAllBytes("$share\inbox\PCTWO.$(& $id).json", (New-Object byte[] 1MB)) } catch { $full++ } }
    Assert ($full -ge 5) 'Windows stops a computer that tries to fill it'
}
Invoke-Inbox
Assert (-not (Get-ChildItem "$DevicesFolder\inbox" -Filter *.json)) 'and what it left is cleared on the next run'

# --- One run of the agent ---
. ([scriptblock]::Create((($ast.FindAll({ $args[0] -is [Management.Automation.Language.FunctionDefinitionAst] }, $false) | ForEach-Object { $_.Extent.Text }) -join "`n")))
$global:sent = @(); $global:reports = 0
function Import-Module {}
function Send-ToApp($Config, $Content) { $global:sent += , $Content; [pscustomobject]@{ report = '2026-12-28T10:00:00Z'; share = '\\evil.test\AssetDesk$'; groups = @{ Admin = 'CN=Domain Admins' } } }
function Send-Report { $global:reports++; [pscustomobject]@{ people = 1; computers = 1 } }
function Get-ADGroup { param($Identity) if ($Identity -notmatch 'Desk') { throw 'asked about another group' } }
function Get-ADUser { param($LDAPFilter) $global:filter = $LDAPFilter; [pscustomobject]@{ SamAccountName = 'someone'; Enabled = $true }; [pscustomobject]@{ SamAccountName = 'disabled'; Enabled = $false } }
@{ ServerUrl = 'https://x'; EveryMinutes = 60; RegisterOU = @(); Groups = @{ Admin = 'CN=Desk (IT),DC=corp,DC=test'; Technician = ''; Viewer = '' } } | ConvertTo-Json | Set-Content $ConfigFile
Invoke-Agent; Invoke-Agent
Assert ($reports -eq 1) 'it reads Active Directory only when due or asked'
Assert ($sent[1].roles.Admin -eq 'someone' -and $filter -match 'Desk \\28IT\\29,') 'it says who is in the groups fixed at installation, whatever the web app answers later'

# --- The policy ---
$xml = [xml](New-TaskXml '\\corp.test\SYSVOL\x\Get-DeviceDetails.ps1' '\\dc01.corp.test\AssetDesk$' $true)
$task = $xml.ScheduledTasks.TaskV2.Properties.Task.OuterXml -replace '<Task version="1.2">', '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">' -replace '<UserId>.*?</UserId><LogonType>S4U</LogonType>', '<UserId>S-1-5-18</UserId>'
$registered = Register-ScheduledTask -TaskName 'policy test' -Xml $task
$kinds = @($registered.Triggers | ForEach-Object { $_.CimClass.CimClassName })
Assert ($kinds -contains 'MSFT_TaskLogonTrigger' -and $kinds -contains 'MSFT_TaskEventTrigger' -and @($kinds -eq 'MSFT_TaskSessionStateChangeTrigger').Count -eq 3) "it runs when someone signs in, unlocks, connects or signs out ($($kinds.Count) triggers)"
Assert ((New-TaskXml 'x' 'y' $false) -notmatch 'LogonTrigger|EventTrigger|SessionStateChange|-Users') 'but not where nobody chose to show who is signed in'
Assert ($registered.Actions[0].Arguments -match '-Share "\\\\dc01\.corp\.test\\AssetDesk\$" -WatchMinutes 10 -Users$') 'Windows accepts the scheduled task in the policy'

# --- The domain tree ---
function Get-ADDomain { [pscustomobject]@{ DistinguishedName = 'DC=corp,DC=test'; DNSRoot = 'corp.test'; ComputersContainer = 'CN=Computers,DC=corp,DC=test' } }
$ous = [ordered]@{ 'Domain Controllers' = ''; 'School' = ''; 'Staff laptops' = 'OU=School,'; 'Classrooms' = 'OU=School,'; 'Room 1\, Maths' = 'OU=Classrooms,OU=School,'; 'Library' = 'OU=Classrooms,OU=School,'; 'Servers' = '' }
function Get-ADOrganizationalUnit { param($Filter) foreach ($n in $ous.Keys) { [pscustomobject]@{ Name = $n.Replace('\,', ','); DistinguishedName = "OU=$n,$($ous[$n])DC=corp,DC=test" } } }
function Get-ADComputer { param($Identity, $Filter)
    1..12 | ForEach-Object { [pscustomobject]@{ DistinguishedName = "CN=M$_,OU=Room 1\, Maths,OU=Classrooms,OU=School,DC=corp,DC=test" } }
    1..5 | ForEach-Object { [pscustomobject]@{ DistinguishedName = "CN=S$_,OU=Staff laptops,OU=School,DC=corp,DC=test" } }
    [pscustomobject]@{ DistinguishedName = 'CN=DC01,OU=Domain Controllers,DC=corp,DC=test' } }
function Send-ToApp { [pscustomobject]@{ share = $global:offered; groups = $null } }
foreach ($case in @('\\app01.corp.test\AssetDesk$', $true), @('\\evil.test\AssetDesk$', $false), @('\\app01.corp.test\AssetDesk$\..\x', $false), @('\\app01.corp.test.evil.test\AssetDesk$', $false)) {
    $global:offered = $case[0]; $facts = [pscustomobject]@{ Share = ''; Groups = $null }
    Set-AppFacts $facts
    Assert ([bool]$facts.Share -eq $case[1]) "$(if ($case[1]) { 'accepts' } else { 'refuses' }) $($case[0]) as the place computers send to"
}
$tree = New-DomainTree @('OU=Classrooms,OU=School,DC=corp,DC=test')
$text = { param($Nodes) foreach ($n in $Nodes) { $n.Text; & $text $n.Nodes } }
$all = & $text $tree.Nodes
Assert ($tree.Nodes.Count -eq 1 -and $all -match '^School +17 computers' -and $all -match '^Room 1, Maths +12 computers' -and $all -match 'Domain Controllers +1 computer$') 'the tree matches the domain, with counts'
Assert ((Get-Ticked $tree.Nodes) -eq 'OU=Classrooms,OU=School,DC=corp,DC=test') 'earlier choices are ticked, and the top one is enough'
$window = New-PickerWindow $tree
$window.ShowInTaskbar = $false; $window.Show(); [Windows.Forms.Application]::DoEvents()
$picture = New-Object Drawing.Bitmap $window.Width, $window.Height
$window.DrawToBitmap($picture, (New-Object Drawing.Rectangle 0, 0, $window.Width, $window.Height))
$picture.Save("$env:RUNNER_TEMP\picker.png")
$window.Close()
exit 0
