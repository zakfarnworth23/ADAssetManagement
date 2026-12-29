# Installs everything on a real, disposable Windows Server and checks it. GitHub runs this.
# Do NOT run it on a computer you care about: it installs IIS and changes the hosts file.
$ErrorActionPreference = 'Stop'
if (-not $env:GITHUB_ACTIONS) { throw 'This changes the computer it runs on. It is only for GitHub Actions.' }
function Assert($Condition, $Name) { if (-not $Condition) { throw "FAILED: $Name" }; Write-Host "ok - $Name" }

$root = Split-Path $PSScriptRoot
$site = 'assets.school.test'
$folder = 'C:\inetpub\AssetDesk'
Write-Host "Windows PowerShell $($PSVersionTable.PSVersion), Node $(node --version)"


# --- The one-line install, with a stand-in for GitHub's latest release ---
Push-Location $root
& npm.cmd ci --no-audit --no-fund; if ($LASTEXITCODE) { throw 'npm ci failed' }
& npm.cmd run build:iis; if ($LASTEXITCODE) { throw 'The build failed' }
Pop-Location
$zip = "$env:RUNNER_TEMP\release.zip"
Compress-Archive "$root\release\*" $zip
Write-Host "The release is $([math]::Round((Get-Item $zip).Length / 1MB)) MB"
$digest = "sha256:$((Get-FileHash $zip -Algorithm SHA256).Hash.ToLower())"
$realDownload = Get-Command Invoke-WebRequest -CommandType Cmdlet
function Invoke-RestMethod {
    [pscustomobject]@{ tag_name = 'v-test'; assets = @([pscustomobject]@{ name = 'AssetDesk-Windows.zip'; digest = $global:digest; browser_download_url = 'release' }) }
}
function Invoke-WebRequest {
    param($Uri, $OutFile, [switch]$UseBasicParsing)
    if ($Uri -eq 'release') { Copy-Item $global:zip $OutFile } else { & $global:realDownload $Uri -OutFile $OutFile -UseBasicParsing }
}
$global:zip = $zip; $global:realDownload = $realDownload

$certificate = New-SelfSignedCertificate -DnsName $site -CertStoreLocation Cert:\LocalMachine\My
Export-Certificate -Cert $certificate -FilePath "$env:RUNNER_TEMP\site.cer" | Out-Null
Import-Certificate -FilePath "$env:RUNNER_TEMP\site.cer" -CertStoreLocation Cert:\LocalMachine\Root | Out-Null
Add-Content "$env:SystemRoot\System32\drivers\etc\hosts" "`r`n127.0.0.1 $site"

# Stands in for the person at the keyboard. The secret has characters that are easy to get wrong.
$answer = 'S3cret~$1.#_-x'
$global:answers = [ordered]@{
    '^Type AGREE' = 'AGREE'; '^Web address' = $site; '^Your organisation' = 'Test School'; '^Number' = '2'
    '^ENTRA_TENANT_ID' = [guid]::NewGuid().ToString(); '^ENTRA_CLIENT_ID' = [guid]::NewGuid().ToString(); '^ENTRA_CLIENT_SECRET' = $answer
}
function Read-Host {
    param($Prompt, [switch]$AsSecureString)
    $key = $global:answers.Keys | Where-Object { $Prompt -match $_ } | Select-Object -First 1
    if (-not $key) { throw "Setup asked something unexpected: $Prompt" }
    if ($AsSecureString) { ConvertTo-SecureString $global:answers[$key] -AsPlainText -Force } else { $global:answers[$key] }
}
$command = Get-Content "$root\guide\install.ps1" -Raw

$global:digest = "sha256:$('0' * 64)"
$refused = try { $command | Invoke-Expression; '' } catch { "$_" }
Assert ($refused -match 'does not match' -and -not (Test-Path $folder)) 'a changed download is refused, and nothing is installed'
$global:digest = $digest
$global:answers.'^Type AGREE' = 'no'
$command | Invoke-Expression
Assert (-not (Test-Path $folder)) 'nothing is installed without accepting the terms'
$global:answers.'^Type AGREE' = 'AGREE'
# GitHub's servers come with IIS loosened. Make this one as strict as a new Windows Server.
$appcmd = "$env:SystemRoot\System32\inetsrv\appcmd.exe"
Install-WindowsFeature Web-Server, Web-Mgmt-Console, Web-Scripting-Tools | Out-Null
& $appcmd lock config /section:system.webServer/handlers /commit:apphost
$command | Invoke-Expression
[xml]$iis = Get-Content "$env:SystemRoot\System32\inetsrv\config\applicationHost.config" -Raw
$unlocked = @($iis.configuration.location | Where-Object { $_.overrideMode -eq 'Allow' -and $_.'system.webServer'.handlers -ne $null } | ForEach-Object { "[$($_.path)]" })
Write-Host "Handlers may be changed by: $($unlocked -join ' ')"
Assert (($unlocked -join '') -eq '[AssetDesk]') 'only this site may choose its handler, and other sites stay locked'
Assert (-not (Get-ChildItem $env:ProgramFiles -Filter 'AssetDeskSetup-*')) 'the installer cleans up after itself'
Assert ((& "$folder\node\node.exe" -p "require('tls').getCACertificates('system').some(c => new (require('crypto').X509Certificate)(c).fingerprint.replaceAll(':', '') === '$($certificate.Thumbprint)')") -eq 'true') 'the app trusts the certificates that Windows trusts'

function Get-Page([string]$Path, [string]$Cookie, [string]$Method = 'GET') {
    $request = [Net.HttpWebRequest]::Create("https://$site$Path")
    $request.AllowAutoRedirect = $false
    $request.Method = $Method
    $request.Timeout = 60000
    if ($Method -ne 'GET') { $request.ContentLength = 0 }
    if ($Cookie) { $request.Headers.Add('Cookie', $Cookie) }
    try { $response = $request.GetResponse() }
    catch [Net.WebException] { $response = $_.Exception.Response; if (-not $response) { throw } }
    $body = (New-Object IO.StreamReader $response.GetResponseStream()).ReadToEnd()
    $result = [pscustomobject]@{ Status = [int]$response.StatusCode; Location = $response.Headers['Location']; Headers = $response.Headers; Body = $body }
    $response.Close()
    $result
}
function Show-Logs {
    Get-ChildItem "$folder\logs" -ErrorAction SilentlyContinue | ForEach-Object { Write-Host "--- $($_.Name)"; Get-Content $_.FullName -Tail 40 }
    Get-WinEvent -LogName Application -MaxEvents 15 -ErrorAction SilentlyContinue | Where-Object LevelDisplayName -ne 'Information' | ForEach-Object { Write-Host $_.ProviderName $_.Message }
}

try {
    $login = Get-Page '/login'
    if ($login.Status -ne 200) { Write-Host $login.Status $login.Body }
    Assert ($login.Status -eq 200 -and $login.Body -match 'Sign in with Microsoft') 'the site opens over HTTPS and offers only Microsoft sign-in'
    Assert ($login.Headers['Content-Security-Policy'] -match "default-src 'none'" -and $login.Headers['Strict-Transport-Security']) 'security headers reach the browser'
    Assert (-not $login.Headers['X-Powered-By']) 'the server does not say what it runs'
    Assert ((Get-Page '/').Location -match '^/login') 'nothing opens without signing in'
    Assert ((Get-Page '/login' -Method POST).Status -in 403, 405) 'password sign-in is off'
    foreach ($path in '/.env', '/web.config', '/data/assets.db', '/package.json', '/logs/', '/dist-iis/server/entry.mjs', '/..%2f.env', '/%2eenv') {
        $page = Get-Page $path
        Assert ($page.Status -ne 200 -and $page.Body -notmatch 'ENTRA_|httpPlatform') "does not serve $path ($($page.Status))"
    }
    # A made-up session makes the app look in its database, as the website's own account.
    Assert ((Get-Page '/' -Cookie '__Host-session=made-up').Status -eq 302) 'the app can use its database'
    Assert (Test-Path "$folder\data\assets.db") 'the database is in the data folder'

    $settings = Get-Content "$folder\.env" -Raw
    Assert ($settings.Contains("ENTRA_CLIENT_SECRET='$answer'") -and $settings.Contains("PUBLIC_URL='https://$site'")) 'the settings are saved exactly'
    $allowed = 'NT AUTHORITY\SYSTEM', 'BUILTIN\Administrators', 'IIS APPPOOL\AssetDesk'
    foreach ($file in "$folder\.env", "$folder\data\assets.db") {
        $others = (Get-Acl $file).Access | Where-Object { $_.IdentityReference.Value -notin $allowed }
        Assert (-not $others) "nobody else can open $(Split-Path $file -Leaf)"
    }
    $write = (Get-Acl "$folder\.env").Access | Where-Object { $_.IdentityReference.Value -eq 'IIS APPPOOL\AssetDesk' -and $_.FileSystemRights -match 'Write|Modify|FullControl' }
    Assert (-not $write) 'the website cannot change its own settings'
    $node = Get-NetTCPConnection -State Listen | Where-Object { (Get-Process -Id $_.OwningProcess).Name -eq 'node' }
    Assert ($node -and -not ($node | Where-Object LocalAddress -ne '127.0.0.1')) 'the app can be reached only through IIS'

    # Running the same command again updates it. It must ask only whether to.
    $global:answers = @{ '^Asset Desk is already installed' = 'y'; '^Type AGREE' = 'AGREE' }
    $command | Invoke-Expression
    Assert ((Get-Page '/login').Status -eq 200) 'the site still opens after an update'
    Assert ((Get-Content "$folder\.env" -Raw) -eq $settings) 'an update keeps the settings'

    # The same from PowerShell 7, typing the answer for real.
    (Get-Item "$folder\version.txt").LastWriteTimeUtc = [datetime]'2020-01-01'
    @"
function Invoke-RestMethod { [pscustomobject]@{ tag_name = 'v-test'; assets = @([pscustomobject]@{ name = 'AssetDesk-Windows.zip'; digest = '$digest'; browser_download_url = 'release' }) } }
function Invoke-WebRequest { param(`$Uri, `$OutFile, [switch]`$UseBasicParsing) Copy-Item '$zip' `$OutFile }
Get-Content '$root\guide\install.ps1' -Raw | Invoke-Expression
"@ | Set-Content "$env:RUNNER_TEMP\seven.ps1"
    & cmd.exe /c "(echo AGREE& echo y)| pwsh.exe -NoProfile -ExecutionPolicy Bypass -File `"$env:RUNNER_TEMP\seven.ps1`""
    Assert ($LASTEXITCODE -eq 0 -and (Get-Item "$folder\version.txt").LastWriteTimeUtc -ne [datetime]'2020-01-01') 'the command also works from PowerShell 7'
    Assert ((Get-Page '/login').Status -eq 200) 'and the site still opens'
}
catch { Show-Logs; throw }

# --- The agent, with stand-ins for Active Directory and the web app ---
$global:answers = @{ 'agent token' = 'A' * 43 }
function Get-Module { $true }
function Import-Module {}
function Get-ADDomain { [pscustomobject]@{ DNSRoot = 'school.test' } }
function Get-ADOrganizationalUnit { param($Filter) }
function Get-ADUser { param($Filter, $Properties) [pscustomobject]@{ ObjectGUID = [guid]::NewGuid(); SamAccountName = 'a'; Enabled = $true } }
function Get-ADComputer { param($Filter, $Properties) [pscustomobject]@{ ObjectGUID = [guid]::NewGuid(); Name = 'PC'; DNSHostName = 'pc.school.test'; Enabled = $true } }
function Invoke-RestMethod { [pscustomobject]@{ people = 1; computers = 1 } }
# The windows are tested in tests/devices.ps1. Nobody is here to click them.
$agentScript = (Get-Content "$root\agent\AssetDeskAgent.ps1" -Raw).Replace("    Set-RegisterOUs `$config`n    Save-Config `$config`n", '').Replace("    Set-RegisterOUs `$config`r`n    Save-Config `$config`r`n", '')
Set-Content "$env:RUNNER_TEMP\AssetDeskAgent.ps1" $agentScript -Encoding UTF8
# This machine is in no domain, so it uses its own account, and these answer for Active Directory.
function Get-ADObject { param($Identity, $LDAPFilter, $Properties) if (-not $LDAPFilter) { [pscustomobject]@{ tokenGroups = @('S-1-5-21-1-2-3-515') } } }
& "$env:RUNNER_TEMP\AssetDeskAgent.ps1" -Install -ServerUrl "https://$site" -ComputerAccount
Remove-Item Function:\Get-Module, Function:\Import-Module, Function:\Invoke-RestMethod, Function:\Invoke-WebRequest

$task = Get-ScheduledTask 'Asset Desk Agent'
Assert ($task.Principal.UserId -match 'NETWORK SERVICE|S-1-5-20' -and $task.Principal.RunLevel -eq 'Limited') "the agent runs with few rights, as $($task.Principal.UserId)"
$log = 'C:\ProgramData\AssetDesk\agent.log'
for ($i = 0; $i -lt 60 -and -not (Test-Path $log); $i++) { Start-Sleep -Seconds 1 }
# The token is made up. This answer shows that it ran, read its settings and reached the web app.
Assert ((Test-Path $log) -and (Get-Content $log -Raw) -match 'Failed: .*token is not valid') 'the scheduled agent runs, and logs what went wrong'
# A service account needs a right to run in the background. Someone else's must stay as it was.
$stand = "Aa1!$([guid]::NewGuid())".Substring(0, 14)
New-LocalUser 'agentstand' -Password (ConvertTo-SecureString $stand -AsPlainText -Force) | Out-Null
$standSid = (Get-LocalUser 'agentstand').SID.Value
function Get-Right { & secedit.exe /export /cfg "$env:RUNNER_TEMP\rights.inf" /areas USER_RIGHTS /quiet | Out-Null; Get-Content "$env:RUNNER_TEMP\rights.inf" }
$rightsBefore = Get-Right
$ast = [Management.Automation.Language.Parser]::ParseFile("$root\agent\AssetDeskAgent.ps1", [ref]$null, [ref]$null)
. ([scriptblock]::Create($ast.Find({ $args[0] -is [Management.Automation.Language.FunctionDefinitionAst] -and $args[0].Name -eq 'Add-LogonRight' }, $true).Extent.Text))
Add-LogonRight $standSid
$rightsAfter = Get-Right
foreach ($right in 'SeBatchLogonRight', 'SeServiceLogonRight') {
    $was = "$($rightsBefore | Where-Object { $_ -match "^$right\s*=" })" -replace '^.*=\s*', '' -split ',' | Where-Object { $_ }
    $is = "$($rightsAfter | Where-Object { $_ -match "^$right\s*=" })" -replace '^.*=\s*', '' -split ','
    Assert ($is.Count -eq @($was).Count + 1 -and -not (Compare-Object @($was) $is | Where-Object SideIndicator -eq '<=')) "$right gains one account and keeps the other $(@($was).Count)"
}
$others = { param($Lines) $Lines | Where-Object { $_ -match '^Se' -and $_ -notmatch '^Se(Batch|Service)LogonRight' } }
Assert (-not (Compare-Object (& $others $rightsBefore) (& $others $rightsAfter))) 'and no other right changes'
Register-ScheduledTask -TaskName 'stand in' -User 'agentstand' -Password $stand -Action (New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -Argument '-NoProfile -NonInteractive -Command "exit 7"') | Out-Null
Start-ScheduledTask 'stand in'
# Its first run makes a profile, which takes a while.
for ($i = 0; $i -lt 40; $i++) { Start-Sleep -Seconds 2; $code = (Get-ScheduledTaskInfo 'stand in').LastTaskResult; if ($code -notin 267009, 267011) { break } }
Assert ($code -eq 7) ('an ordinary account can now run a background task here (0x{0:X8})' -f $code)
Unregister-ScheduledTask 'stand in' -Confirm:$false; Remove-LocalUser 'agentstand'

# Updating it with the one-line command. It must ask nothing.
$global:answers = @{}
$before = Get-Content 'C:\ProgramData\AssetDesk\agent.json' -Raw
$installed = 'C:\Program Files\AssetDesk\AssetDeskAgent.ps1'
$source = "$root\agent\AssetDeskAgent.ps1"
$global:served = $source
$global:digest = "sha256:$((Get-FileHash $source).Hash.ToLower())"
function Invoke-RestMethod { [pscustomobject]@{ tag_name = 'v-test'; assets = @([pscustomobject]@{ name = 'AssetDeskAgent.ps1'; digest = $global:digest; browser_download_url = 'https://github.com/zakfarnworth23/ADAssetManagement/releases/download/v-test/AssetDeskAgent.ps1' }) } }
function Invoke-WebRequest { param($Uri, $OutFile, [switch]$UseBasicParsing) Copy-Item $global:served $OutFile }
function Get-Refusal([scriptblock]$Do) { try { & $Do | Out-Null; '' } catch { "$_" } }
$oneLine = Get-Content "$root\guide\agent.ps1" -Raw

# What a break-in on the app server, or on the way here, would look like.
(Get-Page '/agent.ps1').Body | Invoke-Expression
Assert ((Get-Page '/downloads/AssetDeskAgent.ps1').Status -eq 404) 'the app server does not give out the agent'
$old = (Get-Content $source -Raw) -replace "(?m)^\`$Version = '[\d.]+'", "`$Version = '1.0.0'"
Set-Content $installed $old -Encoding UTF8
$oldHash = (Get-FileHash $installed).Hash
$global:served = "$env:RUNNER_TEMP\evil.ps1"
Set-Content $global:served "Set-Content '$env:RUNNER_TEMP\owned.txt' 'x'" -Encoding UTF8
Assert ((Get-Refusal { & $installed -Update }) -match 'does not match what GitHub published') 'the agent refuses a changed download'
Assert ((Get-Refusal { $oneLine | Invoke-Expression }) -match 'does not match what GitHub published') 'so does the one-line command'
Assert (-not (Test-Path "$env:RUNNER_TEMP\owned.txt") -and (Get-FileHash $installed).Hash -eq $oldHash) 'and nothing in it ran'
Assert (-not (Get-ChildItem 'C:\Program Files' -Filter 'AssetDeskSetup-*')) 'and nothing is left behind'

$global:served = $source
& $installed -Update
Assert ((Get-FileHash $installed).Hash -eq (Get-FileHash $source).Hash) 'the installed agent updates itself from GitHub'
$message = & $installed -Update 6>&1 | Out-String
Assert ($message -match 'which is the latest') 'and says when there is nothing newer'
$global:served = "$env:RUNNER_TEMP\old.ps1"; Set-Content $global:served $old -Encoding UTF8
$global:digest = "sha256:$((Get-FileHash $global:served).Hash.ToLower())"
Assert ((Get-Refusal { & $installed -Update }) -match 'older than this one') 'it never goes back to an older one'
$global:served = $source; $global:digest = "sha256:$((Get-FileHash $source).Hash.ToLower())"
Set-Content $installed '# an old version'
$oneLine | Invoke-Expression
Remove-Item Function:\Invoke-RestMethod, Function:\Invoke-WebRequest
Assert ((Get-FileHash 'C:\Program Files\AssetDesk\AssetDeskAgent.ps1').Hash -eq (Get-FileHash "$root\agent\AssetDeskAgent.ps1").Hash) 'the agent updates itself with one command'
Assert ((Get-Content 'C:\ProgramData\AssetDesk\agent.json' -Raw) -eq $before -and (Get-ScheduledTask 'Asset Desk Agent')) 'and keeps its token and OUs'
$readers = (Get-Acl 'C:\ProgramData\AssetDesk\agent.json').Access.IdentityReference.Value | Sort-Object -Unique
Assert (-not ($readers | Where-Object { $_ -notin 'NT AUTHORITY\SYSTEM', 'BUILTIN\Administrators', 'NT AUTHORITY\NETWORK SERVICE' })) 'nobody else can read the agent token'
& "$root\agent\AssetDeskAgent.ps1" -Uninstall
Assert (-not (Test-Path 'C:\ProgramData\AssetDesk\agent.json') -and -not (Get-ScheduledTask 'Asset Desk Agent' -ErrorAction SilentlyContinue)) 'the agent removes itself and its token'

# --- The remote control helper ---
$helper = "$root\agent\Install-RemoteControl.ps1"
& $helper -Domain school.test -MacHost
$command = (Get-ItemProperty 'HKLM:\SOFTWARE\Classes\assetdesk-remote\shell\open\command').'(default)'
Assert ($command -match 'Open-RemoteControl\.ps1" "%1"$') 'links open the helper'
$app = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Terminal Server\TSAppAllowList\Applications\AssetDeskRemote'
Assert ($app.CommandLineSetting -eq 2 -and $app.RequiredCommandLine -match 'Open-RemoteControl\.ps1"$') 'a Mac can open only the helper'
$refused = '' | & powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$env:ProgramFiles\AssetDeskRemote\Open-RemoteControl.ps1" 'assetdesk-remote://connect/pc.evil.test' 2>&1 | Out-String
Assert ($refused -match 'is not in school\.test') 'the installed helper refuses another domain'
$missing = '' | & powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$env:ProgramFiles\AssetDeskRemote\Open-RemoteControl.ps1" 'assetdesk-remote://connect/pc.school.test' 2>&1 | Out-String
Assert ($missing -match 'No live session was found') 'the installed helper explains when nobody is signed in'
& $helper -Uninstall
Assert (-not (Test-Path 'HKLM:\SOFTWARE\Classes\assetdesk-remote') -and -not (Test-Path "$env:ProgramFiles\AssetDeskRemote\Open-RemoteControl.ps1")) 'the helper removes itself'
Write-Host 'Everything works on this Windows Server.'
exit 0
