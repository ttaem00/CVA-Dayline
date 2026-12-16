# Read only the current user's Dayline login entry. Preserve non-ASCII paths.
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$command = [Microsoft.Win32.Registry]::GetValue(
    'HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Run',
    'CVADaylineWidget',
    $null
)
[pscustomobject]@{ command = $command } | ConvertTo-Json -Compress
