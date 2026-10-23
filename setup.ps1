param([switch]$SkipNpm)

$ErrorActionPreference = "Stop"
$env:Path += ";" + [Environment]::GetEnvironmentVariable("Path", "User") + ";" + [Environment]::GetEnvironmentVariable("Path", "Machine")

$vswhere = Join-Path ${env:ProgramFiles(x86)} "Microsoft Visual Studio\Installer\vswhere.exe"
if (-not (Test-Path $vswhere)) { throw "Install Visual Studio 2022 Build Tools with the C++ workload." }
$vs = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 Microsoft.VisualStudio.Component.VC.CMake.Project -property installationPath
if (-not $vs) { throw "Install the Visual Studio C++ and CMake components." }
$vsdev = Join-Path $vs "Common7\Tools\VsDevCmd.bat"
$cmake = Join-Path $vs "Common7\IDE\CommonExtensions\Microsoft\CMake\CMake\bin"
if (-not (Test-Path $vsdev) -or -not (Test-Path (Join-Path $cmake "cmake.exe"))) { throw "Visual Studio build tools are incomplete." }

if (-not $env:VULKAN_SDK) { $env:VULKAN_SDK = [Environment]::GetEnvironmentVariable("VULKAN_SDK", "Machine") }
if (-not $env:VULKAN_SDK -or -not (Test-Path (Join-Path $env:VULKAN_SDK "Bin\glslc.exe")) -or -not (Test-Path (Join-Path $env:VULKAN_SDK "Lib\vulkan-1.lib"))) {
    throw "Install the Vulkan SDK and set VULKAN_SDK."
}
$cargoBin = if ($env:CARGO_HOME) { Join-Path $env:CARGO_HOME "bin" } else { Join-Path $env:USERPROFILE ".cargo\bin" }
$env:Path = "$cargoBin;$cmake;$env:VULKAN_SDK\Bin;$env:Path"
foreach ($tool in @("cargo", "rustup", "node", "npm.cmd")) {
    if (-not (Get-Command $tool -ErrorAction SilentlyContinue)) { throw "$tool is missing from PATH." }
}
if (-not (rustup target list --installed | Select-String -SimpleMatch "x86_64-pc-windows-msvc")) {
    throw "Install the Rust target: rustup target add x86_64-pc-windows-msvc"
}

if (-not $SkipNpm) {
    Push-Location $PSScriptRoot
    try {
        & npm.cmd ci
        if ($LASTEXITCODE -ne 0) { throw "npm ci failed." }
    } finally {
        Pop-Location
    }
}
$vsdev
