$ErrorActionPreference = 'Stop'
# Silently removes the install that install-check.ps1 created, and records what is left.
# It refuses to touch an install that was on the machine before install-check.ps1 ran.
$root = Split-Path -Parent $PSScriptRoot
$desktopVersion = (Get-Content (Join-Path $root 'package.json') -Raw | ConvertFrom-Json).version
$marker = Join-Path $root ".tmp\install-created-$desktopVersion.txt"
if (-not (Test-Path $marker)) { throw 'No install created by install-check.ps1: an existing install is never removed by this script' }
$target = (Get-Content $marker -Raw).Trim()
$un = Join-Path $target 'Uninstall LumiTV.exe'
if (-not (Test-Path $un)) { throw "LumiTV is not installed at $target" }
$log = @()
$started = Get-Date
$process = Start-Process -FilePath $un -ArgumentList '/S' -WindowStyle Hidden -Wait -PassThru
$deadline = (Get-Date).AddSeconds(60)
while ((Test-Path $target) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 500 }
$log += "uninstall exit code: $($process.ExitCode) in $([int]((Get-Date) - $started).TotalSeconds)s"
$log += "program directory left: $(Test-Path $target)"
$entry = Get-ChildItem 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall' | ForEach-Object { Get-ItemProperty $_.PSPath } | Where-Object { $_.DisplayName -like 'LumiTV*' }
$log += "uninstall entry left: $([bool]$entry)"
$log += "start menu shortcut left: $(Test-Path (Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\LumiTV.lnk'))"
$log += "desktop shortcut left: $(Test-Path (Join-Path ([Environment]::GetFolderPath('Desktop')) 'LumiTV.lnk'))"
$log += "%APPDATA%\LumiTV exists after uninstall: $(Test-Path (Join-Path $env:APPDATA 'LumiTV')) (the uninstaller keeps user data; the E2E runs use temporary LUMI_USER_DATA_DIR profiles)"
Remove-Item $marker
$log | Add-Content -Encoding utf8 (Join-Path $root "docs\evidence\install-$desktopVersion.txt")
$log
