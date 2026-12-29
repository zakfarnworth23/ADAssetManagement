# Looks for security problems and mistakes in every PowerShell script that people run, with two free
# tools: Microsoft's PSScriptAnalyzer, and InjectionHunter, which looks for ways to slip commands in.
# Anything new fails. Run it with PowerShell 7: pwsh tests/lint.ps1
param([string[]]$Path)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

# Exact versions, checked against their fingerprints, so a changed download is refused.
$tools = @{
    PSScriptAnalyzer = '1.25.0', '14e634c828eb98efb9f40b2918ba90f139ed5eccdf663a2a747736d996995d60'
    InjectionHunter  = '1.0.0', 'feb24c5c3e98f4741f3967a558983e5e23303e6fd9ed4f34e4b96cbe72a8f650'
}
$folder = Join-Path ([IO.Path]::GetTempPath()) 'asset-desk-lint'
foreach ($name in $tools.Keys) {
    $version, $hash = $tools[$name]
    $place = Join-Path $folder "$name-$version"
    if (Test-Path "$place/$name.psd1") { continue }
    New-Item -ItemType Directory $folder -Force | Out-Null
    $file = "$place.zip"
    Invoke-WebRequest "https://www.powershellgallery.com/api/v2/package/$name/$version" -OutFile $file -MaximumRetryCount 4 -RetryIntervalSec 5
    if ((Get-FileHash $file).Hash -ne $hash) { throw "$name $version is not the file we expect." }
    Expand-Archive $file $place -Force
}
Import-Module (Join-Path $folder "PSScriptAnalyzer-$($tools.PSScriptAnalyzer[0])/PSScriptAnalyzer.psd1")

$settings = @{
    Severity            = 'Error', 'Warning'
    IncludeDefaultRules = $true
    CustomRulePath      = [string](Join-Path $folder "InjectionHunter-$($tools.InjectionHunter[0])/InjectionHunter.psm1")
    # Servers have Windows PowerShell 5.1, so newer syntax would not run there.
    Rules               = @{ PSUseCompatibleSyntax = @{ Enable = $true; TargetVersions = @('5.1') } }
    ExcludeRules        = @(
        'PSAvoidUsingWriteHost'                         # These scripts talk to the person running them.
        'PSUseShouldProcessForStateChangingFunctions'   # Private functions, not commands for others to use.
        'PSUseSingularNouns'                            # Only about naming.
        'PSReviewUnusedParameter'                       # Wrong here: it misses use inside functions.
        'PSUseBOMForUnicodeEncodedFile'                 # The tests insist on plain ASCII instead.
    )
}
# Read by a person and found safe. Each is one exact piece of one file, so a new one still fails.
$reviewed = @(
    # The names come from a fixed list in the script: Admin, Technician and Viewer.
    'AssetDeskAgent.ps1|InjectionRisk.StaticPropertyInjection|$Groups.$role'
    'AssetDeskAgent.ps1|InjectionRisk.StaticPropertyInjection|$config.Groups.$_'
    'AssetDeskAgent.ps1|InjectionRisk.StaticPropertyInjection|$before.$_'
    # A fixed part of Windows, not code from anywhere else.
    'AssetDeskAgent.ps1|InjectionRisk.AddType|Add-Type -AssemblyName System.Windows.Forms'
    # Takes the first part off an OU path. The result is compared, and never run.
    'AssetDeskAgent.ps1|InjectionRisk.UnsafeEscaping|$DN -replace ''^(?:\\.|[^,\\])+,'', '''''
    # Windows calls this back outside the script's own scope, so only a global can carry the answer.
    'AssetDeskAgent.ps1|PSAvoidGlobalVars|$global:AssetDeskProblem'
    # The usual name for the sender of a window's event.
    'AssetDeskAgent.ps1|PSAvoidAssignmentToAutomaticVariable|$sender'
)

$root = Split-Path $PSScriptRoot
if (-not $Path) { $Path = git -C $root ls-files '*.ps1' | Where-Object { $_ -notlike 'tests/*' } | ForEach-Object { Join-Path $root $_ } }
if (-not $Path) { throw 'There are no scripts to check.' }
$found = foreach ($file in $Path) {
    foreach ($problem in Invoke-ScriptAnalyzer -Path $file -Settings $settings) {
        $text = "$($problem.Extent.Text)".Split("`n")[0].Trim()
        $name = Split-Path $file -Leaf
        if ($reviewed -contains "$name|$($problem.RuleName)|$text") { continue }
        # Our own Write-Log is not a Windows command, whatever this rule thinks.
        if ($problem.RuleName -eq 'PSAvoidOverwritingBuiltInCmdlets' -and $text -like 'function Write-Log(*') { continue }
        "${name}:$($problem.Line) $($problem.RuleName): $($problem.Message) [$text]"
    }
}
if ($found) {
    $found
    Write-Host "$(@($found).Count) problems in $(@($Path).Count) scripts."
    exit 1
}
Write-Host "ok - no problems in $(@($Path).Count) PowerShell scripts"
