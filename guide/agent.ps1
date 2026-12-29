# Sets up or updates the Asset Desk agent: first on a domain controller, then on the server that runs it.
# In PowerShell, as administrator:
#
#   irm https://<this site>/agent.ps1 | iex
#
# It downloads the agent from the latest release on GitHub and checks it. Nothing comes from the app
# server, so that a break-in there can't reach your domain controller.
& {
    $ErrorActionPreference = 'Stop'
    $ProgressPreference = 'SilentlyContinue'
    $repository = 'zakfarnworth23/ADAssetManagement'

    $me = New-Object Security.Principal.WindowsPrincipal ([Security.Principal.WindowsIdentity]::GetCurrent())
    if (-not $me.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        throw 'Open PowerShell with "Run as administrator", then paste the command again.'
    }
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

    Write-Host 'Finding the latest release...'
    $release = Invoke-RestMethod "https://api.github.com/repos/$repository/releases/latest" -UseBasicParsing
    $file = $release.assets | Where-Object { $_.name -eq 'AssetDeskAgent.ps1' }
    if (-not $file -or $file.digest -notmatch '^sha256:[0-9a-f]{64}$') { throw 'The latest release has no agent. Nothing was changed.' }

    # Only administrators can write here, so nobody can swap the file before it runs.
    $folder = Join-Path $env:ProgramFiles "AssetDeskSetup-$([guid]::NewGuid().ToString('N'))"
    New-Item -ItemType Directory -Path $folder | Out-Null
    try {
        $agent = Join-Path $folder 'AssetDeskAgent.ps1'
        Invoke-WebRequest $file.browser_download_url -OutFile $agent -UseBasicParsing
        if ("sha256:$((Get-FileHash $agent -Algorithm SHA256).Hash.ToLower())" -ne $file.digest) {
            throw 'The download does not match what GitHub published. Nothing was changed.'
        }
        Write-Host "The agent from $($release.tag_name) matches what GitHub published."
        $do = @{ Update = $true }
        # From version 1.7.0 the agent works out what this computer needs.
        if ((Get-Content $agent -Raw).Contains('[switch]$Setup')) { $do = @{ Setup = $true } }
        elseif (-not (Test-Path "$env:ProgramData\AssetDesk\agent.json")) {
            $address = (Read-Host 'The address of your Asset Desk, such as https://assets.school.local').Trim()
            if ($address -notmatch '^https?://') { $address = "https://$address" }
            $do = @{ Install = $true; ServerUrl = $address }
        }
        if ($PSVersionTable.PSEdition -eq 'Core') {
            # The tools it needs come with Windows PowerShell, not PowerShell 7.
            $words = if ($do.Setup) { @('-Setup') } elseif ($do.Update) { @('-Update') } else { @('-Install', '-ServerUrl', $do.ServerUrl) }
            & "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File $agent @words
            if ($LASTEXITCODE) { throw 'The agent was not installed. The reason is above.' }
        }
        else {
            Set-ExecutionPolicy Bypass -Scope Process -Force
            & $agent @do
        }
    }
    finally { Remove-Item $folder -Recurse -Force -ErrorAction SilentlyContinue }
}
