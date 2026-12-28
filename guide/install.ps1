# Installs or updates Asset Desk on this Windows server. In PowerShell, as administrator:
#
#   irm https://<this site>/install.ps1 | iex
#
# It downloads the latest release from GitHub, checks it, and starts its setup.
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
    $file = $release.assets | Where-Object { $_.name -eq 'AssetDesk-Windows.zip' }
    if (-not $file -or $file.digest -notmatch '^sha256:[0-9a-f]{64}$') { throw 'The latest release has no Windows download.' }

    # Only administrators can write here, so nobody can swap the files before they run.
    $folder = Join-Path $env:ProgramFiles "AssetDeskSetup-$([guid]::NewGuid().ToString('N'))"
    New-Item -ItemType Directory -Path $folder | Out-Null
    try {
        Write-Host "Downloading $($release.tag_name)..."
        $zip = Join-Path $folder 'AssetDesk-Windows.zip'
        Invoke-WebRequest $file.browser_download_url -OutFile $zip -UseBasicParsing
        if ("sha256:$((Get-FileHash $zip -Algorithm SHA256).Hash.ToLower())" -ne $file.digest) {
            throw 'The download does not match what GitHub published. Nothing was installed.'
        }
        Expand-Archive $zip (Join-Path $folder 'files')
        $setup = Join-Path $folder 'files\Setup.ps1'
        if ($PSVersionTable.PSEdition -eq 'Core') {
            # The IIS tools need the Windows PowerShell that comes with Windows, not PowerShell 7.
            & "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File $setup
            if ($LASTEXITCODE) { throw 'Setup did not finish. The reason is above.' }
        }
        else {
            Set-ExecutionPolicy Bypass -Scope Process -Force
            & $setup
        }
    }
    finally { Remove-Item $folder -Recurse -Force -ErrorAction SilentlyContinue }
}
