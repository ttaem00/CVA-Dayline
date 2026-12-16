# Windows entry point. No elevation, system installation or persistent PATH changes.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$cli = Join-Path $PSScriptRoot 'runtime/bin/cva-dayline.mjs'
$manifest = Get-Content -Raw -Encoding utf8 -LiteralPath (Join-Path $PSScriptRoot 'manifest.json') | ConvertFrom-Json
if ($manifest.schema -ne 'cva-dayline.release.v1' -or 'runtime/bin/cva-dayline.mjs' -notin $manifest.files.path) {
    throw 'DAYLINE_BAD_RELEASE_MANIFEST'
}
foreach ($item in $manifest.files) {
    if ($item.path -match '(^[/\\]|:|(^|[/\\])\.\.([/\\]|$))') { throw 'DAYLINE_INVALID_PATH' }
    $file = Join-Path $PSScriptRoot $item.path
    if ((Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash -ne $item.sha256) {
        throw "DAYLINE_CHECKSUM_MISMATCH $($item.path)"
    }
}

function Test-DaylineNodeRuntime([string]$Binary, [bool]$RequireNpm, [string]$PinnedVersion) {
    if (!$Binary -or !(Test-Path -LiteralPath $Binary -PathType Leaf)) { return $false }
    try {
        $version = & $Binary --no-warnings -p "typeof require('node:sqlite').DatabaseSync === 'function' && process.versions.node" 2>$null
        if ($LASTEXITCODE -ne 0 -or [version]$version -lt [version]'22.13.0') { return $false }
        if ($PinnedVersion -and $version -ne $PinnedVersion) { return $false }
        if ($RequireNpm) {
            $npm = Join-Path (Split-Path -Parent $Binary) 'node_modules/npm/bin/npm-cli.js'
            if (!(Test-Path -LiteralPath $npm -PathType Leaf)) { return $false }
            $npmVersion = & $Binary $npm --offline --no-update-notifier --logs-max=0 --version 2>$null
            if ($LASTEXITCODE -ne 0 -or $npmVersion -notmatch '^\d+\.\d+\.\d+') { return $false }
        }
        return $true
    } catch { return $false }
}

function Get-DaylineBootstrapOptions([string[]]$Tokens) {
    # Match parseCliArgs: --key value, --key=value and last value wins.
    [string[]]$safeTokens = if ($null -eq $Tokens) { @() } else { $Tokens }
    $flags = [hashtable]::new([StringComparer]::Ordinal)
    $command = ''
    $hasShortHelp = $false
    for ($i = 0; $i -lt $safeTokens.Length; $i++) {
        $token = [string]$safeTokens[$i]
        if ($token -ceq '-h') { $hasShortHelp = $true; continue }
        if (!$token.StartsWith('--')) {
            if (!$command) { $command = $token }
            continue
        }
        $pair = $token.Substring(2).Split([char[]]'=', 2)
        $value = $true
        if ($pair.Length -eq 2) { $value = $pair[1] }
        elseif ($i+1 -lt $safeTokens.Length -and !$safeTokens[$i+1].StartsWith('--')) { $i++; $value = $safeTokens[$i] }
        $flags[$pair[0]] = $value
    }
    $isHelp = ($safeTokens.Length -eq 0) -or ($command -in @('help', '-h', '--help')) -or $flags.ContainsKey('help') -or $hasShortHelp
    $allow = !$flags.ContainsKey('no-tool-downloads')
    $today = [datetime]::UtcNow.AddHours(9).Date
    $recent = !$flags.year -or ($flags.year -cmatch '^20[0-9]{2}$' -and
        [int]$flags.year -ge $today.AddDays(-89).Year -and [int]$flags.year -le $today.Year)
    $online = [string]$flags.history -cmatch '^(chhez|https://chhez\.org/channel/chzzk/[a-f0-9]{32}\?tab=history)$' -or
        (!$flags.ContainsKey('history') -and $flags.chzzk -and $recent)
    return @{
        Command = $command
        Workspace = $flags.workspace
        IsHelp = $isHelp
        AllowDownload = $allow
        NeedsNpm = $allow -and $command -ceq 'recap' -and $online
    }
}

function Test-DaylineNodeTree($Zip, [string]$Name, [string]$Target) {
    # Inspect each directory before descending. Don't execute even a version
    # probe from an unverified tree, including npm's transitive dependencies.
    $hash = [Security.Cryptography.SHA256]::Create()
    try {
        $directories = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
        $files = 0
        foreach ($entry in $Zip.Entries) {
            if ($entry.Name) { $files++ }
            $path = $entry.FullName
            while ($path.Contains('/')) {
                $path = $path.Substring(0, $path.LastIndexOf('/'))
                if (!$directories.Add($path)) { break }
            }
        }
        $pending = [Collections.Generic.Stack[IO.DirectoryInfo]]::new()
        $root = [IO.DirectoryInfo]::new($Target)
        $pending.Push($root)
        while ($pending.Count) {
            $dir = $pending.Pop()
            if ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint) { return $false }
            foreach ($item in $dir.EnumerateFileSystemInfos()) {
                if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { return $false }
                $key = $Name + $item.FullName.Substring($root.FullName.Length).Replace('\','/')
                if ($item -is [IO.DirectoryInfo]) {
                    if (!$directories.Remove($key)) { return $false }
                    $pending.Push($item)
                    continue
                }
                $entry = $Zip.GetEntry($key)
                if (!$entry -or $entry.Length -ne $item.Length) { return $false }
                $file = $item.OpenRead()
                try { $actual = [Convert]::ToBase64String($hash.ComputeHash($file)) } finally { $file.Dispose() }
                $source = $entry.Open()
                try { $expected = [Convert]::ToBase64String($hash.ComputeHash($source)) } finally { $source.Dispose() }
                if ($actual -cne $expected) { return $false }
                $files--
            }
        }
        return $files -eq 0 -and $directories.Count -eq 1 -and $directories.Contains($Name)
    } catch { return $false } finally { $hash.Dispose() }
}

$node = (Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
# pwsh -File can split a drive path or URL in --key=value at the colon.
# Reconstruct just these two shapes before resolving either cache or CLI paths.
[string[]]$cliArgs = @(for ($i = 0; $i -lt $args.Length; $i++) {
    $token = [string]$args[$i]
    if ($i+1 -lt $args.Length -and $token -match '^--[\w-]+=(?:[a-z]|https?)$' -and
        $args[$i+1] -match '^[/\\]') {
        $i++
        $token = $token + ':' + $args[$i]
    }
    $token
})
$options = Get-DaylineBootstrapOptions $cliArgs
if (!(Test-DaylineNodeRuntime $node $options.NeedsNpm '')) {
    if ($options.IsHelp -and ($options.Workspace -isnot [string] -or [string]::IsNullOrWhiteSpace($options.Workspace))) {
        Write-Output @"
Usage:
  .\dayline.ps1 recap --workspace "<workspace-dir>" --chzzk "<id|url>" [--youtube "<handle|url>"] [--youtube-vod "<handle|url>"] [--youtube-mode fast|login|api|public|instant|trickle] [--review] [--serve] [--auto-resume]
  .\dayline.ps1 recap --workspace "<workspace-dir>" --existing [--serve]
  .\dayline.ps1 export-static --workspace "<workspace-dir>" --out "<dist-dir>"
  .\dayline.ps1 serve --workspace "<workspace-dir>" [--port 18791] [--public]

Windows Note: System Node.js >= 22.13 was not found. Pass --workspace "<dir>" to auto-download and verify portable Node.js next to the workspace, or install Node.js 22.13+ to view the full CLI reference.
"@
        exit 0
    }
    if ($options.Workspace -isnot [string] -or [string]::IsNullOrWhiteSpace($options.Workspace)) { throw 'DAYLINE_WORKSPACE_REQUIRED' }
    $workspace = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($options.Workspace)
    if ($options.Command -ceq 'recap' -and ($workspace -eq $PSScriptRoot -or
        $workspace.StartsWith($PSScriptRoot + '\', [StringComparison]::OrdinalIgnoreCase))) { throw 'RECAP_EXTERNAL_WORKSPACE_REQUIRED' }
    $parent = Split-Path -Parent $workspace
    $arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'x64' }
    $hashes = @{
        x64 = 'd2046d28c2c3dcd211ac5145c0bf30e2047ef9dfb306693c8c6e2eccd8b95fa5'
        arm64 = 'a0c807319fede24c4a0d8f84564c82a619bd313b16b10c007c383c2609e99171'
    }
    $pinned = '24.22.1'
    $name = "node-v$pinned-win-$arch"
    $cache = Join-Path $parent '.dayline-tools'
    $archive = Join-Path $cache "$name.zip"
    foreach ($path in $cache, $archive) {
        if ((Test-Path -LiteralPath $path) -and ([IO.File]::GetAttributes($path) -band [IO.FileAttributes]::ReparsePoint)) {
            throw 'DAYLINE_NODE_INTEGRITY'
        }
    }
    if (!(Test-Path -LiteralPath $archive)) {
        if (!$options.AllowDownload) { throw 'DAYLINE_NODE_REQUIRED' }
        [void][IO.Directory]::CreateDirectory($cache)
        $temp = Join-Path $cache "$([guid]::NewGuid()).zip"
        Invoke-WebRequest -Uri "https://nodejs.org/dist/v24.22.1/$name.zip" -OutFile $temp -UseBasicParsing -TimeoutSec 120
        if ((Get-FileHash -LiteralPath $temp).Hash -ne $hashes[$arch]) { throw 'DAYLINE_NODE_INTEGRITY' }
        Move-Item -LiteralPath $temp -Destination $archive
    }
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $stream = [IO.File]::OpenRead($archive)
    $zip = $null
    try {
        if ((Get-FileHash -InputStream $stream).Hash -ne $hashes[$arch]) { throw 'DAYLINE_NODE_INTEGRITY' }
        $stream.Position = 0
        $zip = [IO.Compression.ZipArchive]::new($stream)
        # Preserve partial installs, including slots shared with a running widget.
        $slot = 0
        $target = Join-Path $cache $name
        while (Test-Path -LiteralPath $target) {
            if ((Test-DaylineNodeTree $zip $name $target) -and
                (Test-DaylineNodeRuntime (Join-Path $target 'node.exe') $options.NeedsNpm $pinned)) { break }
            $slot++
            $target = Join-Path $cache "$name-$slot"
        }
        $node = Join-Path $target 'node.exe'
        if (!(Test-Path -LiteralPath $target)) {
            $stage = Join-Path $cache ([guid]::NewGuid().ToString('N'))
            [IO.Compression.ZipFileExtensions]::ExtractToDirectory($zip, $stage)
            $prepared = Join-Path $stage $name
            if (!(Test-DaylineNodeRuntime (Join-Path $prepared 'node.exe') $true $pinned)) {
                throw 'DAYLINE_NODE_INCOMPLETE'
            }
            try {
                [IO.Directory]::Move($prepared, $target)
                [IO.Directory]::Delete($stage)
            } catch [IO.IOException] {
                if (!(Test-DaylineNodeTree $zip $name $target) -or !(Test-DaylineNodeRuntime $node $true $pinned)) { throw }
            }
        }
    } finally {
        if ($zip) { $zip.Dispose() }
        $stream.Dispose()
    }
}
& $node --no-warnings $cli @cliArgs
exit $LASTEXITCODE
