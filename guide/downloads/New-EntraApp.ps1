#Requires -Version 5.1
<#
.SYNOPSIS
  Sets up Entra ID single sign-on for Asset Desk.
.DESCRIPTION
  Run it once for each address, signed in as an administrator who can create apps
  and grant consent, such as a Privileged Role Administrator:

    .\New-EntraApp.ps1 -Address https://assets.school.org

  It creates an app for your organisation only, with the roles Viewer, Technician
  and Admin. It makes you the first Admin and lets in nobody else. The app can read
  a person's name when they sign in, and nothing more.

  It needs Microsoft's Graph module:
    Install-Module Microsoft.Graph.Applications -Scope CurrentUser
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)][uri]$Address,
    [string]$Name = 'Asset Desk',
    [ValidateRange(1, 24)][int]$SecretMonths = 12
)

$ErrorActionPreference = 'Stop'

function Invoke-WithRetry([scriptblock]$Action) {
    # A new app takes a few seconds to reach all of Microsoft's servers.
    for ($try = 1; ; $try++) {
        try { return & $Action }
        catch {
            if ($try -ge 8) { throw }
            Start-Sleep -Seconds 5
        }
    }
}

function New-Role([string]$Value, [string]$Description) {
    @{
        Id = [guid]::NewGuid().ToString(); Value = $Value; DisplayName = $Value; Description = $Description
        AllowedMemberTypes = @('User'); IsEnabled = $true
    }
}

if ($Address.Scheme -ne 'https' -or $Address.AbsolutePath -ne '/' -or $Address.Query) {
    throw 'Address must be only the https:// address, such as https://assets.school.org'
}
if (-not (Get-Module -ListAvailable Microsoft.Graph.Applications)) {
    throw 'First run: Install-Module Microsoft.Graph.Applications -Scope CurrentUser'
}
Import-Module Microsoft.Graph.Applications
$site = $Address.GetLeftPart([UriPartial]::Authority)

Connect-MgGraph -NoWelcome -Scopes 'Application.ReadWrite.All', 'AppRoleAssignment.ReadWrite.All', 'DelegatedPermissionGrant.ReadWrite.All', 'User.Read'
try {
    $tenant = (Get-MgContext).TenantId
    if (Get-MgApplication -Filter "displayName eq '$($Name.Replace("'", "''"))'") {
        throw "An app called '$Name' already exists. Use -Name to choose another, such as -Name 'Asset Desk (stage)'."
    }

    $graph = Get-MgServicePrincipal -Filter "appId eq '00000003-0000-0000-c000-000000000000'"
    $scopes = @($graph.Oauth2PermissionScopes | Where-Object { $_.Value -in 'openid', 'profile' } | ForEach-Object { @{ Id = $_.Id; Type = 'Scope' } })
    $roles = @(
        (New-Role 'Viewer' 'Look up assets and who has them'),
        (New-Role 'Technician' 'Manage assets, print labels and start remote control'),
        (New-Role 'Admin' 'Also manage the agent and read the audit log')
    )
    $app = New-MgApplication -DisplayName $Name -SignInAudience 'AzureADMyOrg' -AppRoles $roles `
        -Web @{ RedirectUris = @("$site/auth/callback", "$site/login") } `
        -RequiredResourceAccess @(@{ ResourceAppId = $graph.AppId; ResourceAccess = $scopes })
    $service = Invoke-WithRetry { New-MgServicePrincipal -AppId $app.AppId -AppRoleAssignmentRequired:$true }

    Invoke-WithRetry {
        Invoke-MgGraphRequest -Method POST -Uri 'https://graph.microsoft.com/v1.0/oauth2PermissionGrants' -Body @{
            clientId = $service.Id; consentType = 'AllPrincipals'; resourceId = $graph.Id; scope = 'openid profile'
        }
    } | Out-Null
    $me = Invoke-MgGraphRequest -Method GET -Uri 'https://graph.microsoft.com/v1.0/me'
    $admin = ($roles | Where-Object { $_.Value -eq 'Admin' }).Id
    Invoke-WithRetry {
        New-MgServicePrincipalAppRoleAssignedTo -ServicePrincipalId $service.Id -PrincipalId $me.id -ResourceId $service.Id -AppRoleId $admin
    } | Out-Null
    $expires = (Get-Date).AddMonths($SecretMonths)
    $secret = Invoke-WithRetry { Add-MgApplicationPassword -ApplicationId $app.Id -PasswordCredential @{ DisplayName = 'Asset Desk sign-in'; EndDateTime = $expires } }

    Write-Host ''
    Write-Host "Done. $($me.displayName) is the first Admin."
    Write-Host ''
    Write-Host "ENTRA_TENANT_ID      $tenant"
    Write-Host "ENTRA_CLIENT_ID      $($app.AppId)"
    Write-Host "ENTRA_CLIENT_SECRET  $($secret.SecretText)"
    Write-Host ''
    Write-Host 'The secret is shown only now. Paste it straight into Vercel or the IIS installer, then close this window.'
    Write-Host "It stops working on $($expires.ToString('d MMMM yyyy')). Put a reminder in your calendar to replace it."
}
finally { Disconnect-MgGraph | Out-Null }
