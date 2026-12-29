# Checks the two Windows scripts with stand-ins for Active Directory. Run: pwsh tests/agent.test.ps1
$ErrorActionPreference = 'Stop'
$scripts = Join-Path $PSScriptRoot '../agent'
function Get-Functions($Text) {
    $errors = $null
    $ast = [Management.Automation.Language.Parser]::ParseInput($Text, [ref]$null, [ref]$errors)
    if ($errors) { throw "Does not parse: $errors" }
    ($ast.FindAll({ $args[0] -is [Management.Automation.Language.FunctionDefinitionAst] }, $true) | ForEach-Object { $_.Extent.Text }) -join "`n"
}
function Assert($Condition, $Name) { if (-not $Condition) { throw "FAILED: $Name" }; Write-Host "ok - $Name" }

. ([scriptblock]::Create((Get-Functions (Get-Content "$scripts/AssetDeskAgent.ps1" -Raw))))
$Version = 'test'
$PolicyName = 'Asset Desk inventory'; $AccountName = 'AssetDeskAgent'
function Test-DomainController { $false }
function Get-ADObject { param($Identity, $LDAPFilter, $Properties) if ($LDAPFilter) { [pscustomobject]@{ Name = '{ABC}' } } else { [pscustomobject]@{ tokenGroups = $script:groups } } }
function Import-Module {}
function Get-ADDomain { [pscustomobject]@{ DNSRoot = 'school.example' } }
function Get-ADOrganizationalUnit { [pscustomobject]@{ DistinguishedName = 'OU=Room 1\, Maths,DC=school,DC=example'; LinkedGroupPolicyObjects = @('cn={ABC},cn=policies,cn=system,DC=school,DC=example') } }
$one = [guid]::NewGuid(); $two = [guid]::NewGuid()
function Get-ADUser {
    param($Filter, $Properties, $SearchBase)
    [pscustomobject]@{ ObjectGUID = $one; SamAccountName = 'b.oneil'; DisplayName = "Bronwen O$([char]0x2019)Neil"; EmailAddress = $null; Department = 'Maths'; Title = $null; Enabled = $true }
    if ($SearchBase -ne 'OU=Staff') { [pscustomobject]@{ ObjectGUID = $two; SamAccountName = 'left'; DisplayName = $null; EmailAddress = $null; Department = $null; Title = $null; Enabled = $false } }
}
function Get-ADComputer {
    param($Filter, $Properties, $SearchBase)
    [pscustomobject]@{ ObjectGUID = $two; Name = 'PC-01'; DistinguishedName = 'CN=PC-01,OU=Room 1\, Maths,DC=school,DC=example'; DNSHostName = 'PC-01.school.example'; OperatingSystem = 'Windows 11'; LastLogonDate = [datetime]'2026-12-01'; Enabled = $true }
}
$config = '{"ServerUrl":"https://x","Token":"t","UserOU":[],"ComputerOU":[],"EveryMinutes":60}' | ConvertFrom-Json
$report = Get-Report $config
Assert ($report.users.Count -eq 2 -and $report.computers.Count -eq 1) 'reads the whole domain by default'
Assert ($report.computers[0].ou -eq 'OU=Room 1\, Maths,DC=school,DC=example' -and $report.ous -contains $report.computers[0].ou) 'knows which OU each computer is in'
foreach ($case in @($null, 'null'), @(@(), '[]'), @(@('OU=A'), '["OU=A"]')) {
    $config | Add-Member RegisterOU $case[0] -Force
    $sent = Get-Report $config | ConvertTo-Json -Depth 8 -Compress
    Assert ($sent.Contains("`"register`":$($case[1])")) "chosen OUs are sent as $($case[1])"
}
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

[void](Get-Functions (Get-Content (Join-Path $PSScriptRoot '../deploy/iis/Inbox.ps1') -Raw))
foreach ($file in 'deploy/iis/Setup.ps1', 'guide/install.ps1', 'guide/agent.ps1') {
    [void](Get-Functions "function Test-Parses {}`n$(Get-Content (Join-Path $PSScriptRoot "../$file") -Raw)")
    Write-Host "ok - $file parses"
}
. ([scriptblock]::Create((Get-Functions (Get-Content (Join-Path $PSScriptRoot '../deploy/iis/Install-Site.ps1') -Raw))))
$settings = Set-Setting (Get-Content (Join-Path $PSScriptRoot '../.env.example') -Raw) 'ENTRA_CLIENT_SECRET' 'a$1~#b'
Assert ($settings -match "(?m)^ENTRA_CLIENT_SECRET='a\`$1~#b'\r?`$") 'the IIS installer saves a secret exactly'

# The Entra ID script, with stand-ins for Microsoft Graph.
$calls = @{}
function Get-Module { $true }
function Connect-MgGraph {}
function Disconnect-MgGraph {}
function Get-MgContext { @{ TenantId = 'tenant' } }
function Get-MgApplication { param($Filter) }
function Get-MgServicePrincipal { param($Filter) @{ Id = 'graph'; AppId = 'graph-app'; Oauth2PermissionScopes = @(@{ Id = '1'; Value = 'openid' }, @{ Id = '2'; Value = 'profile' }, @{ Id = '3'; Value = 'Mail.Read' }) } }
function New-MgApplication { param($DisplayName, $SignInAudience, $AppRoles, $Web, $RequiredResourceAccess) $calls.app = $PSBoundParameters; @{ Id = 'object'; AppId = 'client' } }
function New-MgServicePrincipal { param($AppId, [switch]$AppRoleAssignmentRequired) $calls.required = [bool]$AppRoleAssignmentRequired; @{ Id = 'service' } }
function Invoke-MgGraphRequest { param($Method, $Uri, $Body) if ($Method -eq 'POST') { $calls.grant = $Body } else { @{ id = 'me'; displayName = 'Me' } } }
function New-MgServicePrincipalAppRoleAssignedTo { param($ServicePrincipalId, $PrincipalId, $ResourceId, $AppRoleId) $calls.role = $AppRoleId }
function Add-MgApplicationPassword { param($ApplicationId, $PasswordCredential) @{ SecretText = 'the-secret' } }
$entra = Join-Path $PSScriptRoot '../guide/downloads/New-EntraApp.ps1'
$shown = (& $entra -Address 'https://assets.school.org' 6>&1 | Out-String)
Assert ($calls.app.SignInAudience -eq 'AzureADMyOrg' -and $calls.required) 'only assigned people in one organisation can sign in'
Assert (($calls.app.Web.RedirectUris -join ' ') -eq 'https://assets.school.org/auth/callback https://assets.school.org/login') 'the redirect addresses match the app'
Assert (@($calls.app.RequiredResourceAccess[0].ResourceAccess).Count -eq 2 -and $calls.grant.scope -eq 'openid profile') 'it asks only to read who signed in'
Assert ($calls.role -eq ($calls.app.AppRoles | Where-Object { $_.Value -eq 'Admin' }).Id) 'the person who runs it is Admin'
Assert ($shown -match 'the-secret') 'it prints the values'
foreach ($bad in 'http://assets.school.org', 'https://assets.school.org/path') {
    $refused = try { & $entra -Address $bad 6>$null; $false } catch { $true }
    Assert $refused "refuses $bad"
}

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
foreach ($case in @('pc-01.school.example', ''), @('pc-02.evil.example', 'pc-01.school.example'), @('', 'PC-01.school.example')) {
    function Get-Clipboard { $case[0] }
    function Read-Host { $case[1] }
    Assert ((Read-Computer) -eq 'pc-01.school.example') "from a Mac: copied '$($case[0])', typed '$($case[1])'"
}
function Get-Clipboard { 'pc-02.evil.example' }
function Read-Host { 'pc-02.evil.example' }
Assert $(try { [void](Read-Computer); $false } catch { $true }) 'from a Mac: refuses a computer outside the domain'
$quser = @(' USERNAME              SESSIONNAME        ID  STATE   IDLE TIME  LOGON TIME',
    ' b.oneil               console             2  Active      none   28/12/2026 08:41',
    ' t.ward                                    3  Disc            1  28/12/2026 07:10',
    '>a.tech                rdp-tcp#12          4  Active          .  28/12/2026 09:00')
$live = @(Get-LiveSession $quser)
Assert ($live.Count -eq 2 -and $live[0].User -eq 'b.oneil' -and $live[0].Id -eq 2 -and $live[1].User -eq 'a.tech' -and $live[1].Id -eq 4) 'finds only live sessions'
Assert (-not ($handler -match '(?i)/noConsentPrompt')) 'never asks Windows to skip permission'

# If the app names other groups later, someone has to say yes here first.
$facts = [pscustomobject]@{ Groups = [pscustomobject]@{ Admin = 'CN=Real'; Technician = 'CN=T'; Viewer = '' }; Share = '' }
$script:named = 'CN=Real'
function Send-ToApp { [pscustomobject]@{ share = ''; groups = [pscustomobject]@{ Admin = $script:named; Technician = 'CN=T'; Viewer = '' } } }
function Read-Host { $script:asked++; $script:reply }
$script:asked = 0
Update-AppFacts $facts
Assert ($script:asked -eq 0) 'the same groups need no question'
$script:named = 'CN=Domain Admins'; $script:reply = 'n'
Update-AppFacts $facts
Assert ($script:asked -eq 1 -and $facts.Groups.Admin -eq 'CN=Real') 'the app cannot change which groups are watched'
$script:reply = 'y'
Update-AppFacts $facts
Assert ($facts.Groups.Admin -eq 'CN=Domain Admins') 'unless an administrator here agrees'

# --- An account that can only read ---
$plain = 'S-1-5-21-1-2-3-515'
$script:groups = @($plain, 'S-1-5-32-554')
Assert-OrdinaryAccount 'CN=AssetDeskAgent'
foreach ($strong in 'S-1-5-21-1-2-3-512', 'S-1-5-21-1-2-3-519', 'S-1-5-32-544', 'S-1-5-32-548', 'S-1-5-32-551', 'S-1-5-9', 'S-1-5-21-1-2-3-516') {
    $script:groups = @($plain, $strong)
    Assert $(try { Assert-OrdinaryAccount 'CN=x'; $false } catch { "$_" -match 'administrator rights' }) "refuses an account in $strong"
}
$script:groups = @()
Assert $(try { Assert-OrdinaryAccount 'CN=x'; $false } catch { "$_" -match 'Could not check' }) 'and one it can not check'

# A hardened domain that hides who is disabled must not look like everyone left.
function Get-ADUser { param($Filter, $LDAPFilter, $Properties, $SearchBase) [pscustomobject]@{ ObjectGUID = $one; SamAccountName = 'hidden'; Enabled = $null } }
function Get-ADGroup {}
$config.UserOU = @()
Assert $(try { [void](Get-Report $config); $false } catch { "$_" -match "can't see which people are disabled" }) 'sends nothing if it can not see who is disabled'
Assert $(try { [void](Get-Roles ([pscustomobject]@{ Admin = 'CN=A' })); $false } catch { "$_" -match "can't see which people are disabled" }) 'and takes away nobody''s role'
function Get-ADUser { param($Filter, $LDAPFilter, $Properties, $SearchBase) foreach ($on in $true, $false) { [pscustomobject]@{ ObjectGUID = [guid]::NewGuid(); SamAccountName = "on-$on"; Enabled = $on } } }
Assert ("$((Get-Roles ([pscustomobject]@{ Admin = 'CN=A' })).Admin)" -eq 'on-True') 'a disabled person has no role'
Assert ("$(Get-PolicyOUs ([pscustomobject]@{ PolicyOU = @() }))" -eq 'OU=Room 1\, Maths,DC=school,DC=example') 'finds where the Group Policy is linked by reading'

# --- The whole journey on a domain controller, with stand-ins ---
$DataFolder = Join-Path ([IO.Path]::GetTempPath()) "asset-desk-$([guid]::NewGuid())"
$ConfigFile = Join-Path $DataFolder 'agent.json'; $PolicyFile = Join-Path $DataFolder 'policy.json'
$did = New-Object Collections.Generic.List[string]
$script:groups = @($plain); $script:account = $null; $script:keys = @(); $script:controllers = 1
function Get-Module { $true }
function Set-FolderAccess {}
function New-Rule {}
function Get-ADDomain { [pscustomobject]@{ DNSRoot = 'school.example'; NetBIOSName = 'SCHOOL' } }
function Get-ADForest { [pscustomobject]@{ Domains = @('school.example') } }
function Get-ADDomainController { param($Filter) 1..$script:controllers }
function Get-ADComputer { param($Filter, $Properties) if ($Filter -cmatch "'(APP|app|DC2)'") { [pscustomobject]@{ Name = $Matches[1].ToUpper(); DistinguishedName = "CN=$($Matches[1].ToUpper()),DC=school,DC=example"; PrimaryGroupID = $(if ($Matches[1] -eq 'DC2') { 516 } else { 515 }) } } }
function Get-KdsRootKey { $script:keys }
function Add-KdsRootKey { param($EffectiveTime, [switch]$EffectiveImmediately) $did.Add($(if ($EffectiveImmediately) { 'key later' } else { 'key now' })) }
function Get-ADServiceAccount { param($Filter) $script:account }
function New-ADServiceAccount { param($Name, $DNSHostName, $PrincipalsAllowedToRetrieveManagedPassword, $KerberosEncryptionType, $Description) $did.Add("new $Name for $PrincipalsAllowedToRetrieveManagedPassword"); $script:account = [pscustomobject]@{ DistinguishedName = 'CN=AssetDeskAgent' } }
function Set-ADServiceAccount { param([Parameter(Position = 0)]$Identity, $PrincipalsAllowedToRetrieveManagedPassword, $Description) $did.Add("move to $PrincipalsAllowedToRetrieveManagedPassword") }
function Select-OUs { 'OU=Rooms,DC=school,DC=example' }
function Publish-Policy($OUs, $Before, $Share, $Users) { $did.Add("policy $OUs to $Share, users $Users") }
function Uninstall-Agent { $did.Add('removed'); Remove-Item $ConfigFile }
function Read-Host($Ask) { foreach ($key in $script:replies.Keys) { if ($Ask -match $key) { return $script:replies[$key] } }; throw "Unexpected question: $Ask" }
function Get-Run([hashtable]$Replies) { $script:replies = $Replies; $did.Clear(); $why = try { Set-UpDomainController | Out-Null; '' } catch { "$_" }; "$($did -join '; ')$why" }

Assert ((Get-Run @{ 'Which server\?' = 'NOPE' }) -match '^There is no computer called NOPE') 'a wrong name changes nothing'
Assert ((Get-Run @{ 'Which server\?' = "x' -or Name -like '*" }) -match '^There is no computer') 'nor does a trick in the name'
Assert ((Get-Run @{ 'Which server\?' = 'DC2' }) -match '^DC2 is a domain controller') 'it will not use another domain controller'
$script:controllers = 2
Assert ((Get-Run @{ 'Which server\?' = 'APP'; 'Create it\?' = 'y' }) -eq 'key later') 'with two domain controllers it waits for the key'
$script:controllers = 1
$fresh = Get-Run @{ 'Which server\?' = 'app.school.example'; 'Create it\?' = 'y'; 'hand in their own' = 'y'; 'runs Asset Desk' = 'APP'; 'Show who' = 'n' }
Assert ($fresh -eq 'key now; new AssetDeskAgent for CN=APP,DC=school,DC=example; policy OU=Rooms,DC=school,DC=example to \\app.school.example\AssetDesk$, users False') "a fresh start: $fresh"
$script:keys = @([pscustomobject]@{ EffectiveTime = (Get-Date).AddDays(-1) })
$again = Get-Run @{ 'or nothing for APP' = '' }
Assert ($again -eq 'move to CN=APP,DC=school,DC=example; policy OU=Rooms,DC=school,DC=example to \\app.school.example\AssetDesk$, users False') 'running it again only renews things, and asks nothing else'
Remove-Item $PolicyFile
'{"Token":"secret","Share":"\\\\app.school.example\\AssetDesk$","Users":true,"PolicyOU":["OU=Old"]}' | Set-Content $ConfigFile
$move = Get-Run @{ 'Which server\?' = 'APP'; 'remove this one' = 'n' }
Assert ($move -match 'policy OU=Old .*users True$' -and (Test-Path $ConfigFile)) 'moving keeps the policy, and the old agent until the new one works'
Assert ((Get-Content $PolicyFile -Raw) -notmatch 'secret') 'and the domain controller keeps no token'
Assert ((Get-Run @{ 'Which server\?' = 'APP'; 'remove this one' = 'y' }) -match 'removed$') 'then removes the old one'
$script:groups = @('S-1-5-21-1-2-3-512')
Assert ((Get-Run @{ 'Which server\?' = 'APP' }) -match 'administrator rights') 'a service account that someone made an administrator is refused'
Remove-Item $DataFolder -Recurse -Force
