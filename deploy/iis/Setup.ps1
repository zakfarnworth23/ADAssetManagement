#Requires -Version 5.1
#Requires -PSEdition Desktop
<#
.SYNOPSIS
  Asks a few questions, then installs or updates Asset Desk on this Windows server.
.DESCRIPTION
  This is what the one-line install command runs. It turns on IIS, finds a certificate,
  sets up sign-in with Active Directory or Entra ID, and installs the site.
#>
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$siteName = 'AssetDesk'
$siteFolder = 'C:\inetpub\AssetDesk'

function Read-Answer([string]$Question, [string]$Default, [string]$Pattern, [string]$Hint) {
    while ($true) {
        $answer = Read-Host $(if ($Default) { "$Question [$Default]" } else { $Question })
        if (-not $answer) { $answer = $Default }
        if ("$answer".Trim() -match $Pattern) { return "$answer".Trim() }
        Write-Host $Hint -ForegroundColor Yellow
    }
}

function Read-YesNo([string]$Question) { (Read-Answer "$Question (y/n)" 'y' '^(y|yes|n|no)$' 'Type y or n.') -match '^y' }

function Read-Choice([string]$Question, [string[]]$Choices) {
    Write-Host "`n$Question"
    for ($i = 0; $i -lt $Choices.Count; $i++) { Write-Host "  $($i + 1). $($Choices[$i])" }
    [int](Read-Answer 'Number' '1' "^[1-$($Choices.Count)]$" "Type a number from 1 to $($Choices.Count).")
}

function Install-Prerequisites {
    Write-Host "`nTurning on IIS..."
    Install-WindowsFeature Web-Server, Web-Mgmt-Console, Web-Scripting-Tools | Out-Null
    Import-Module WebAdministration
    if (Get-WebGlobalModule -Name httpPlatformHandler) { return }
    Write-Host 'Installing Microsoft HttpPlatformHandler...'
    $msi = Join-Path $PSScriptRoot 'httpplatformhandler.msi'
    Invoke-WebRequest 'https://go.microsoft.com/fwlink/?LinkId=690721' -OutFile $msi -UseBasicParsing
    $signature = Get-AuthenticodeSignature $msi
    if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch 'O=Microsoft Corporation') {
        throw 'The HttpPlatformHandler download is not signed by Microsoft. Nothing was installed.'
    }
    $setup = Start-Process msiexec.exe -ArgumentList '/i', "`"$msi`"", '/quiet', '/norestart' -Wait -PassThru
    if ($setup.ExitCode -notin 0, 3010) { throw "HttpPlatformHandler did not install (code $($setup.ExitCode))." }
}

function Select-Certificate([string]$HostName) {
    $parent = $HostName.Substring($HostName.IndexOf('.') + 1)
    $found = Get-ChildItem Cert:\LocalMachine\My | Where-Object {
        $_.HasPrivateKey -and $_.NotAfter -gt (Get-Date).AddDays(1) -and
        ($_.DnsNameList.Unicode -contains $HostName -or $_.DnsNameList.Unicode -contains "*.$parent")
    } | Sort-Object NotAfter -Descending | Select-Object -First 1
    if ($found) {
        Write-Host "Using the certificate for $HostName from $($found.Issuer), valid until $($found.NotAfter.ToString('d MMMM yyyy'))."
        return $found.Thumbprint
    }
    $choice = Read-Choice "This server has no certificate for $HostName." @(
        'Ask our own certificate authority (AD CS) for one',
        'Make one now. It works straight away, but each computer that opens the site has to be told to trust it',
        'Stop, so I can add one to the computer''s Personal store')
    if ($choice -eq 1) {
        try { $request = Get-Certificate -Template WebServer -DnsName $HostName -CertStoreLocation Cert:\LocalMachine\My }
        catch { throw "The certificate authority said no: $($_.Exception.Message) Ask whoever runs it for a certificate for $HostName, then run setup again." }
        if (-not $request.Certificate) { throw "The certificate request is $($request.Status). When it is approved and installed, run setup again." }
        return $request.Certificate.Thumbprint
    }
    if ($choice -eq 2) {
        $made = New-SelfSignedCertificate -DnsName $HostName -CertStoreLocation Cert:\LocalMachine\My -NotAfter (Get-Date).AddYears(2)
        $store = New-Object Security.Cryptography.X509Certificates.X509Store 'Root', 'LocalMachine'
        $store.Open('ReadWrite')
        $store.Add((New-Object Security.Cryptography.X509Certificates.X509Certificate2 (, $made.RawData)))
        $store.Close()
        return $made.Thumbprint
    }
    throw 'Stopped. Run setup again when the certificate is in place.'
}

function Test-Ldaps([string]$Server) {
    # Windows itself checks the certificate, as the app will.
    $tcp = New-Object Net.Sockets.TcpClient
    try {
        if (-not $tcp.ConnectAsync($Server, 636).Wait(5000)) { return $false }
        $stream = New-Object Net.Security.SslStream $tcp.GetStream()
        $stream.AuthenticateAsClient($Server, $null, [Security.Authentication.SslProtocols]::Tls12, $false)
        return $true
    }
    catch { return $false }
    finally { $tcp.Close() }
}

function Find-Group([string]$BaseDN, [string]$Name) {
    $searcher = New-Object DirectoryServices.DirectorySearcher ([ADSI]"LDAP://$BaseDN"), "(&(objectCategory=group)(sAMAccountName=$Name))"
    $result = $searcher.FindOne()
    if ($result) { [string]$result.Properties['distinguishedname'][0] }
}

function Get-OrNewGroup([string]$BaseDN, [string]$Role, [bool]$AddMe) {
    $name = Read-Answer "AD group for $Role" "Asset Desk $Role" '^[A-Za-z0-9 ._-]{1,64}$' 'Use letters, numbers, spaces, dots, dashes and underscores.'
    $group = Find-Group $BaseDN $name
    if ($group) { return $group }
    if (-not (Read-YesNo "There is no group called '$name'. Create it?")) { throw "Create the group '$name', then run setup again." }
    try {
        $new = ([ADSI]"LDAP://CN=Users,$BaseDN").Create('group', "CN=$name")
        $new.Put('sAMAccountName', $name)
        $new.Put('groupType', -2147483646) # A global security group
        $new.SetInfo()
        $group = [string]$new.Properties['distinguishedName'][0]
        if ($AddMe) {
            $me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
            $new.Add("LDAP://<SID=$me>")
            Write-Host "Created '$name' and added you to it."
        }
        else { Write-Host "Created '$name'. Add people to it when you are ready." }
    }
    catch { throw "Could not create '$name': $($_.Exception.Message) Ask a domain administrator to create it, then run setup again." }
    $group
}

function Get-DirectorySettings {
    if (-not (Get-CimInstance Win32_ComputerSystem).PartOfDomain) { throw 'This server is not joined to a domain. Join it first, or choose Entra ID.' }
    $domain = [DirectoryServices.ActiveDirectory.Domain]::GetComputerDomain()
    $root = [ADSI]"LDAP://$($domain.Name)/RootDSE"
    $base = [string]$root.defaultNamingContext
    $partitions = New-Object DirectoryServices.DirectorySearcher ([ADSI]"LDAP://CN=Partitions,$($root.configurationNamingContext)"), "(&(objectCategory=crossRef)(nCName=$base)(nETBIOSName=*))"
    $netbios = [string]$partitions.FindOne().Properties['netbiosname'][0]

    Write-Host "Found the domain $($domain.Name). Checking for encrypted sign-in (LDAPS)..."
    $servers = @($domain.DomainControllers | ForEach-Object { $_.Name } | Where-Object { Test-Ldaps $_ } | Select-Object -First 3)
    if (-not $servers) {
        throw 'No domain controller answered on LDAPS with a certificate this server trusts. Passwords must be encrypted, so setup stopped. Give your domain controllers a certificate (installing AD CS does this), or choose Entra ID.'
    }
    Write-Host "Using $($servers -join ', ')."
    @{
        SIGN_IN             = 'ad'
        AD_SERVERS          = $servers -join ' '
        AD_NETBIOS          = $netbios
        AD_BASE_DN          = $base
        AD_ADMIN_GROUP      = Get-OrNewGroup $base 'Admins' $true
        AD_TECHNICIAN_GROUP = Get-OrNewGroup $base 'Technicians' $false
        AD_VIEWER_GROUP     = Get-OrNewGroup $base 'Viewers' $false
    }
}

function Get-EntraSettings {
    $id = '^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$'
    $hint = 'It looks like 01234567-89ab-cdef-0123-456789abcdef.'
    $settings = @{
        SIGN_IN         = 'entra'
        ENTRA_TENANT_ID = Read-Answer 'ENTRA_TENANT_ID' '' $id $hint
        ENTRA_CLIENT_ID = Read-Answer 'ENTRA_CLIENT_ID' '' $id $hint
    }
    $secure = Read-Host 'ENTRA_CLIENT_SECRET' -AsSecureString
    $settings.ENTRA_CLIENT_SECRET = (New-Object Net.NetworkCredential('', $secure)).Password.Trim()
    if (-not $settings.ENTRA_CLIENT_SECRET) { throw 'The client secret is needed. Run setup again.' }
    $settings
}

function Test-Site([string]$HostName) {
    # Asks this server directly, so it works before the DNS name exists.
    for ($try = 0; $try -lt 20; $try++) {
        $code = & curl.exe --silent --output NUL --max-time 30 --insecure --resolve "${HostName}:443:127.0.0.1" --write-out '%{http_code}' "https://$HostName/login"
        if ($code -eq '200') { return $true }
        Start-Sleep -Seconds 2
    }
    $false
}

Write-Host "`nAsset Desk setup" -ForegroundColor Cyan
Write-Host 'Asset Desk is free and comes with no warranty. Whoever installs it is responsible for it: for its'
Write-Host 'security, its data and how it is used. The full terms are in TERMS.txt beside this script, and at'
Write-Host 'https://github.com/zakfarnworth23/ADAssetManagement/blob/prod/TERMS.md'
if ("$(Read-Host 'Type AGREE to accept them for your organisation')".Trim() -ne 'AGREE') { Write-Host 'Nothing was installed.'; return }
$computer = Get-CimInstance Win32_ComputerSystem
if ($computer.DomainRole -ge 4) { throw 'This is a domain controller. Run setup on another server. Only the agent goes on the domain controller.' }
if ($computer.DomainRole -lt 2) { throw 'Setup needs Windows Server.' }

$settings = @{}
if (Test-Path "$siteFolder\.env") {
    Import-Module WebAdministration
    $address = ([regex]::Match((Get-Content "$siteFolder\.env" -Raw), '(?m)^PUBLIC_URL=[''"]?https://([^''"\s/]+)')).Groups[1].Value
    $binding = Get-WebBinding -Name $siteName -Protocol https -HostHeader $address
    if (-not $address -or -not $binding) { throw "Asset Desk is in $siteFolder, but its website or PUBLIC_URL is missing. See docs/iis.md." }
    $thumbprint = $binding.certificateHash
    if (-not (Read-YesNo "Asset Desk is already installed at https://$address. Update it? Your settings and data are kept")) { return }
}
else {
    $suffix = if ($computer.PartOfDomain) { $computer.Domain } else { '' }
    $address = (Read-Answer 'Web address for the app' $(if ($suffix) { "assets.$suffix" }) '^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$' 'Type a full name, such as assets.school.local.').ToLower()
    $settings.ORG_NAME = Read-Answer 'Your organisation''s name, for labels' '' '^[^''"\r\n]{1,60}$' 'Type a name without quote marks.'
    $method = Read-Choice 'How should people sign in?' @(
        'Active Directory: their school username and password. For use on your own network or VPN',
        'Microsoft Entra ID: single sign-on, with your MFA rules')
    $signIn = if ($method -eq 1) { Get-DirectorySettings } else { Get-EntraSettings }
    foreach ($name in $signIn.Keys) { $settings[$name] = $signIn[$name] }
    Install-Prerequisites
    $thumbprint = Select-Certificate $address
}

# Hardware details: computers hand them in to a share on this server.
$inboxToken = ''
if ($computer.PartOfDomain) {
    $bytes = New-Object byte[] 32
    [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    $inboxToken = [Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_')
    $settings.INBOX_TOKEN = $inboxToken
    $settings.INVENTORY_SHARE = "\\$($computer.DNSHostName).$($computer.Domain)\AssetDesk$".ToLower().Replace('assetdesk$', 'AssetDesk$')
}
& (Join-Path $PSScriptRoot 'Install-Site.ps1') -HostName $address -CertificateThumbprint $thumbprint -Settings $settings
if (-not (Test-Site $address)) { throw "The site was installed but is not answering properly. Look in $siteFolder\logs." }

$inboxProblem = ''
if ($inboxToken) {
    try { & (Join-Path $PSScriptRoot 'Inbox.ps1') -Install -ServerUrl "https://$address" -Token $inboxToken }
    catch { $inboxProblem = "$($_.Exception.Message)" }
}

Write-Host "`nAsset Desk is running at https://$address" -ForegroundColor Green
if (-not (Resolve-DnsName $address -ErrorAction SilentlyContinue)) {
    $ip = (Get-NetIPConfiguration | Where-Object IPv4DefaultGateway | Select-Object -First 1).IPv4Address.IPAddress
    Write-Host "Next: create a DNS record so people can find it: $address -> $ip"
}
Write-Host "Certificate fingerprint, which the agent asks you to check: $thumbprint"
Write-Host "Then sign in, and open https://$address/agent to connect your domain controller."
if ($inboxProblem) {
    Write-Host "`nOne thing is not ready: computers can't hand in their hardware details yet. Everything else works." -ForegroundColor Yellow
    Write-Host $inboxProblem -ForegroundColor Yellow
    Write-Host 'Restart this server when it suits you, then run the same install command again.' -ForegroundColor Yellow
}
