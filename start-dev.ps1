$ErrorActionPreference = "Stop"
$vsdev = & "$PSScriptRoot\setup.ps1" -SkipNpm
if (-not (Test-Path (Join-Path $PSScriptRoot "node_modules"))) { throw "Run .\setup.ps1 first." }
$env:TRANSCRIBE_CMAKE_ARGS = "-DCMAKE_CXX_FLAGS=/utf-8"

Push-Location $PSScriptRoot
try {
    $command = 'call "{0}" -arch=x64 -host_arch=x64 >nul && npm run tauri dev' -f $vsdev
    & cmd.exe /d /c $command
    if ($LASTEXITCODE -ne 0) { throw "Tauri dev failed with exit code $LASTEXITCODE." }
} finally {
    Pop-Location
}
