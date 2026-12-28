# Checks the two Windows scripts with stand-ins for Active Directory. Run: pwsh tests/agent.test.ps1
$ErrorActionPreference = 'Stop'
$scripts = Join-Path $PSScriptRoot '../public/downloads'
function Get-Functions($Text) {
    $errors = $null
    $ast = [Management.Automation.Language.Parser]::ParseInput($Text, [ref]$null, [ref]$errors)
    if ($errors) { throw "Does not parse: $errors" }
    ($ast.FindAll({ $args[0] -is [Management.Automation.Language.FunctionDefinitionAst] }, $true) | ForEach-Object { $_.Extent.Text }) -join "`n"
}
function Assert($Condition, $Name) { if (-not $Condition) { throw "FAILED: $Name" }; Write-Host "ok - $Name" }

. ([scriptblock]::Create((Get-Functions (Get-Content "$scripts/AssetDeskAgent.ps1" -Raw))))
$Version = 'test'
function Import-Module {}
function Get-ADDomain { [pscustomobject]@{ DNSRoot = 'school.example' } }
$one = [guid]::NewGuid(); $two = [guid]::NewGuid()
function Get-ADUser {
    param($Filter, $Properties, $SearchBase)
    [pscustomobject]@{ ObjectGUID = $one; SamAccountName = 'b.oneil'; DisplayName = "Bronwen O’Neil"; EmailAddress = $null; Department = 'Maths'; Title = $null; Enabled = $true }
    if ($SearchBase -ne 'OU=Staff') { [pscustomobject]@{ ObjectGUID = $two; SamAccountName = 'left'; DisplayName = $null; EmailAddress = $null; Department = $null; Title = $null; Enabled = $false } }
}
function Get-ADComputer {
    param($Filter, $Properties, $SearchBase)
    [pscustomobject]@{ ObjectGUID = $two; Name = 'PC-01'; DNSHostName = 'PC-01.school.example'; OperatingSystem = 'Windows 11'; LastLogonDate = [datetime]'2026-12-01'; Enabled = $true }
}
$config = '{"ServerUrl":"https://x","Token":"t","UserOU":[],"ComputerOU":[],"EveryMinutes":60}' | ConvertFrom-Json
$report = Get-Report $config
Assert ($report.users.Count -eq 2 -and $report.computers.Count -eq 1) 'reads the whole domain by default'
$config.UserOU = @('OU=Staff', 'OU=Staff')
$json = Get-Report $config | ConvertTo-Json -Depth 4 -Compress
Assert (($json | ConvertFrom-Json).users.Count -eq 1) 'reads only the chosen OUs, without repeats, and one user is still a list'
Assert ($json.Contains('"computers":[{')) 'one computer is still a list'

$zip = New-Object IO.Compression.GZipStream((New-Object IO.MemoryStream(, (Compress-Text $json))), [IO.Compression.CompressionMode]::Decompress)
$back = (New-Object IO.StreamReader($zip, [Text.Encoding]::UTF8)).ReadToEnd()
Assert ($back -ceq $json) 'compressing keeps accented names'

if ($env:TEST_SERVER) {
    $config.ServerUrl = $env:TEST_SERVER; $config.Token = $env:TEST_TOKEN; $config.UserOU = @()
    $answer = Send-Report $config
    Assert ($answer.people -eq 1 -and $answer.computers -eq 1) 'the web app accepts a report'
    $config.Token = 'wrong'
    $message = try { Send-Report $config; '' } catch { "$_" }
    Assert ($message -like '*token is not valid*') 'a refused report says why'
}

[void](Get-Functions (Get-Content (Join-Path $PSScriptRoot '../deploy/iis/Install-Site.ps1') -Raw))
Write-Host 'ok - the IIS installer parses'

$installer = Get-Content "$scripts/Install-RemoteControl.ps1" -Raw
[void](Get-Functions $installer)
$handler = [regex]::Match($installer, "(?s)\`$HandlerScript = @'\r?\n(.*?)\r?\n'@").Groups[1].Value.Replace('__DOMAIN__', 'school.example')
. ([scriptblock]::Create((Get-Functions $handler)))
$Domain = 'school.example'
Assert ((Get-ComputerFromLink 'assetdesk-remote://connect/pc-01.school.example') -eq 'pc-01.school.example') 'opens a computer in the domain'
foreach ($link in 'assetdesk-remote://connect/evil.example', 'assetdesk-remote://connect/school.example.evil.example',
    'assetdesk-remote://connect/evilschool.example', 'assetdesk-remote://connect/a.school.example /noConsentPrompt',
    'assetdesk-remote://connect/a.school.example%20/x', 'assetdesk-remote://connect/a" & calc & ".school.example',
    "assetdesk-remote://connect/a.evil.example/`n.school.example", "assetdesk-remote://connect/a.school.example`n", 'https://a.school.example') {
    $refused = try { $r = Get-ComputerFromLink $link; "$r" -eq 'a.school.example' } catch { $true }
    Assert $refused "refuses $($link.Replace("`n", '\n'))"
}
$quser = @(' USERNAME              SESSIONNAME        ID  STATE   IDLE TIME  LOGON TIME',
    ' b.oneil               console             2  Active      none   28/12/2026 08:41',
    ' t.ward                                    3  Disc            1  28/12/2026 07:10',
    '>a.tech                rdp-tcp#12          4  Active          .  28/12/2026 09:00')
$live = @(Get-LiveSession $quser)
Assert ($live.Count -eq 2 -and $live[0].User -eq 'b.oneil' -and $live[0].Id -eq 2 -and $live[1].User -eq 'a.tech' -and $live[1].Id -eq 4) 'finds only live sessions'
Assert (-not ($handler -match '(?i)/noConsentPrompt')) 'never asks Windows to skip permission'
