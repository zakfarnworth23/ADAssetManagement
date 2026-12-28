import type { APIRoute } from 'astro';
import { publicUrl } from '../lib/env.ts';

/**
 * Installs or updates the agent, for: irm https://<this site>/agent.ps1 | iex
 * Anyone can read it. It holds no secrets, only this site's own address.
 */
export const GET: APIRoute = () => {
  const site = publicUrl().origin;
  const script = `# Installs or updates the Asset Desk agent on this domain controller.
& {
    $ErrorActionPreference = 'Stop'
    $ProgressPreference = 'SilentlyContinue'
    $me = New-Object Security.Principal.WindowsPrincipal ([Security.Principal.WindowsIdentity]::GetCurrent())
    if (-not $me.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        throw 'Open PowerShell with "Run as administrator", then paste the command again.'
    }
    # Only administrators can write here, so nobody can swap the file before it runs.
    $folder = Join-Path $env:ProgramFiles "AssetDeskSetup-$([guid]::NewGuid().ToString('N'))"
    New-Item -ItemType Directory -Path $folder | Out-Null
    try {
        $agent = Join-Path $folder 'AssetDeskAgent.ps1'
        Invoke-WebRequest '${site}/downloads/AssetDeskAgent.ps1' -OutFile $agent -UseBasicParsing
        $do = if (Test-Path "$env:ProgramData\\AssetDesk\\agent.json") { @{ Update = $true } } else { @{ Install = $true; ServerUrl = '${site}' } }
        if ($PSVersionTable.PSEdition -eq 'Core') {
            # The tools it needs come with Windows PowerShell, not PowerShell 7.
            $words = if ($do.Update) { @('-Update') } else { @('-Install', '-ServerUrl', $do.ServerUrl) }
            & "$env:SystemRoot\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File $agent @words
            if ($LASTEXITCODE) { throw 'The agent was not installed. The reason is above.' }
        }
        else {
            Set-ExecutionPolicy Bypass -Scope Process -Force
            & $agent @do
        }
    }
    finally { Remove-Item $folder -Recurse -Force -ErrorAction SilentlyContinue }
}
`;
  return new Response(script, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
};
