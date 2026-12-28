# Runs guide/downloads/Enable-Ldaps.ps1 on a disposable Windows Server that pretends to be a domain controller.
$ErrorActionPreference = 'Stop'
if (-not $env:GITHUB_ACTIONS) { throw 'This changes the computer it runs on. It is only for GitHub Actions.' }
function Assert($Condition, $Name) { if (-not $Condition) { throw "FAILED: $Name" }; Write-Host "ok - $Name" }
$script = Get-Content (Join-Path $PSScriptRoot '../guide/downloads/Enable-Ldaps.ps1') -Raw
$name = 'dc01.school.test'
Add-Content "$env:SystemRoot\System32\drivers\etc\hosts" "`r`n127.0.0.1 $name"

$refused = try { $script | Invoke-Expression; '' } catch { "$_" }
Assert ($refused -match 'Run this on a domain controller') 'refuses to run anywhere else'

function Get-CimInstance { [pscustomobject]@{ DomainRole = 5; DNSHostName = 'DC01'; Domain = 'school.test' } }
# Stands in for Active Directory: while the script waits, Windows starts using its new certificate on port 636.
$global:listener = $null
function Start-Sleep {
    if ($global:listener) { return }
    $new = Get-ChildItem Cert:\LocalMachine\My | Where-Object Subject -eq "CN=$name"
    & netsh http add sslcert ipport=0.0.0.0:636 certhash=$($new.Thumbprint) "appid={$([guid]::NewGuid())}" | Out-Null
    $global:listener = New-Object Net.HttpListener
    $global:listener.Prefixes.Add('https://+:636/')
    $global:listener.Start()
}
$output = $script | Invoke-Expression 6>&1 | Out-String -Width 5000
Assert ($output -match 'LDAPS is working on dc01\.school\.test') 'makes a certificate that Windows can use for TLS 1.2'
$certificate = Get-ChildItem Cert:\LocalMachine\My | Where-Object Subject -eq "CN=$name"
Assert (@($certificate).Count -eq 1 -and $certificate.EnhancedKeyUsageList.ObjectId -contains '1.3.6.1.5.5.7.3.1') 'one certificate, for servers only'

# The line for the app server.
Remove-Item "Cert:\LocalMachine\Root\$($certificate.Thumbprint)"
$line = [regex]::Match($output, '(?m)^\$s = .*$').Value.Trim()
Assert (($line | Invoke-Expression) -eq "Trusted $name") 'the printed line runs'
$added = Get-Item "Cert:\LocalMachine\Root\$($certificate.Thumbprint)"
Assert (-not $added.HasPrivateKey) 'it carries only the public half'
$setup = Get-Content (Join-Path $PSScriptRoot '../deploy/iis/Setup.ps1') -Raw
$ast = [Management.Automation.Language.Parser]::ParseInput($setup, [ref]$null, [ref]$null)
. ([scriptblock]::Create($ast.Find({ $args[0].Name -eq 'Test-Ldaps' }, $true).Extent.Text))
Assert (Test-Ldaps $name) 'the Asset Desk installer now accepts this domain controller'

$again = $script | Invoke-Expression 6>&1 | Out-String -Width 5000
Assert ($again -match 'nothing was changed' -and @(Get-ChildItem Cert:\LocalMachine\My | Where-Object Subject -eq "CN=$name").Count -eq 1) 'running it again changes nothing'
$global:listener.Stop()
exit 0
