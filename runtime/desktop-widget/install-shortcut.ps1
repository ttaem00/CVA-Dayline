param(
    [Parameter(Mandatory = $true)][string]$ExePath,
    [int]$Port = 18791,
    [string]$Workspace = '',
    [string]$CliEntry = '',
    [string]$NodeExe = '',
    [string]$WorkingDir = '',
    [string]$IconLocation = '',
    [Parameter(Mandatory = $true)][string]$ScopedLinkName,
    [string]$ShortcutsDir = ''
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$shell = New-Object -ComObject WScript.Shell
$primaryName = -join @('Dayline ', [char]0xB2EC, [char]0xB825, '.lnk')
$descText = -join @('Dayline ', [char]0xBC14, [char]0xD0D5, [char]0xD654, [char]0xBA74, ' ', [char]0xB2EC, [char]0xB825, ' ', [char]0xC704, [char]0xC82F, ' ', [char]0xC2E4, [char]0xD589)

$argParts = @("--port $Port")
if ($Workspace) { $argParts += "--workspace `"$Workspace`"" }
if ($CliEntry) { $argParts += "--cli-entry `"$CliEntry`"" }
if ($NodeExe) { $argParts += "--node-exe `"$NodeExe`"" }
$ShortcutArgs = $argParts -join ' '
$OwnerWorkspace = $Workspace

$targets = @()
if ($ShortcutsDir) {
    $targets += (Join-Path $ShortcutsDir $primaryName)
} else {
    $desktop = [Environment]::GetFolderPath('Desktop')
    $programs = [Environment]::GetFolderPath('Programs')
    if ($desktop) { $targets += (Join-Path $desktop $primaryName) }
    if ($programs) { $targets += (Join-Path $programs $primaryName) }
}

function Resolve-DaylineShortcut([string]$primary, [string]$scoped) {
    $available = $null
    foreach ($candidate in @($primary, $scoped)) {
        if (-not (Test-Path -LiteralPath $candidate)) {
            if (-not $available) { $available = $candidate }
            continue
        }
        $existing = $shell.CreateShortcut($candidate)
        if ($existing.TargetPath -ne $ExePath) { continue }
        if ($existing.Arguments -match '(?:^| )--workspace "([^"]+)"(?: |$)') {
            if ($OwnerWorkspace -and $Matches[1] -eq $OwnerWorkspace) { return $candidate }
        } elseif (-not $OwnerWorkspace -and $existing.Arguments -notmatch '--workspace') {
            return $candidate
        }
    }
    if (-not $available) { throw 'WIDGET_SHORTCUT_SCOPE_CONFLICT' }
    return $available
}

$created = @()
foreach ($primary in $targets) {
    $dir = Split-Path -Parent $primary
    $scoped = Join-Path $dir $ScopedLinkName
    $lnkPath = Resolve-DaylineShortcut $primary $scoped
    if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    $sc = $shell.CreateShortcut($lnkPath)
    $sc.TargetPath = $ExePath
    $sc.Arguments = $ShortcutArgs
    $sc.WorkingDirectory = $WorkingDir
    $sc.Description = $descText
    $sc.IconLocation = $IconLocation
    $sc.Save()
    $created += $lnkPath
}

[pscustomobject]@{ ok = $true; shortcuts = $created; iconLocation = $IconLocation; exePath = $ExePath } | ConvertTo-Json -Compress
