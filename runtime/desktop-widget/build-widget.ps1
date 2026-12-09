param(
    [string]$OutDir = '',
    [string]$Configuration = 'Release',
    [switch]$SelfContained,
    [string]$PackageZip = ''
)

$ErrorActionPreference = 'Stop'
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $OutDir) {
    $OutDir = Join-Path $scriptDir 'dist'
}
$OutDir = [System.IO.Path]::GetFullPath($OutDir)
New-Item -ItemType Directory -Path $OutDir -Force | Out-Null

$dotnetCmd = Get-Command dotnet -ErrorAction SilentlyContinue
$builtWith = ''
if ($dotnetCmd) {
    $csproj = Join-Path $scriptDir 'DaylineWidget.csproj'
    $pubArgs = @(
        'publish', $csproj,
        '-c', $Configuration,
        '-r', 'win-x64',
        '-o', $OutDir
    )
    if ($SelfContained) {
        $pubArgs += @('--self-contained', 'true', '-p:PublishSingleFile=true', '-p:IncludeNativeLibrariesForSelfExtract=true')
    } else {
        $pubArgs += @('--self-contained', 'false')
    }
    & $dotnetCmd.Source @pubArgs
    if ($LASTEXITCODE -ne 0) {
        throw "dotnet publish failed with exit code $LASTEXITCODE"
    }
    $builtWith = 'dotnet-webview2'
} else {
    $fxDir = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319'
    $csc = Join-Path $fxDir 'csc.exe'
    if (-not (Test-Path -LiteralPath $csc)) {
        throw 'Neither dotnet SDK nor .NET Framework csc.exe was found on this Windows host.'
    }
    $src = Join-Path $scriptDir 'FallbackTrayWidget.cs'
    $ico = Join-Path $scriptDir 'dayline-widget.ico'
    $exeOut = Join-Path $OutDir 'DaylineWidget.exe'
    $cscArgs = @('/nologo', '/target:winexe', "/out:$exeOut", '/r:System.Windows.Forms.dll', '/r:System.Drawing.dll')
    if (Test-Path -LiteralPath $ico) { $cscArgs += "/win32icon:$ico" }
    $cscArgs += $src
    & $csc @cscArgs
    if ($LASTEXITCODE -ne 0) {
        throw "csc.exe fallback build failed with exit code $LASTEXITCODE"
    }
    $builtWith = 'csc-fallback'
}

$exePath = Join-Path $OutDir 'DaylineWidget.exe'
if (-not (Test-Path -LiteralPath $exePath)) {
    throw "Expected DaylineWidget.exe was not produced at $exePath"
}

if ($PackageZip) {
    $zipFull = [System.IO.Path]::GetFullPath($PackageZip)
    $zipParent = Split-Path -Parent $zipFull
    if ($zipParent) { New-Item -ItemType Directory -Path $zipParent -Force | Out-Null }
    if (Test-Path -LiteralPath $zipFull) { Remove-Item -LiteralPath $zipFull -Force }
    Compress-Archive -Path (Join-Path $OutDir '*') -DestinationPath $zipFull -CompressionLevel Optimal
}

$result = [ordered]@{
    ok = $true
    builtWith = $builtWith
    outDir = $OutDir
    exePath = $exePath
    packageZip = $PackageZip
}
$result | ConvertTo-Json -Compress
