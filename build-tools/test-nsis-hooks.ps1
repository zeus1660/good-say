param(
    [string]$MakeNsis = "$env:LOCALAPPDATA\tauri\NSIS\makensis.exe"
)

$ErrorActionPreference = "Stop"
$root = Split-Path $PSScriptRoot -Parent
$output = Join-Path $root ("build-reports\manual\W0-T4\hooks-" + (Get-Date -Format "yyyyMMdd-HHmmss"))
if (-not (Test-Path $MakeNsis)) { throw "Run baseline bundle first, or provide -MakeNsis." }
New-Item -ItemType Directory -Path $output -Force | Out-Null

# Run the real hooks with special folders redirected into disposable test data.
$hooks = Get-Content (Join-Path $root "src-tauri\hooks\nsis-hooks.nsh") -Raw -Encoding UTF8
$hooks.Replace('$LOCALAPPDATA', '$EXEDIR\data').Replace('$TEMP', '$EXEDIR') |
    Set-Content (Join-Path $output "hooks.nsh") -Encoding UTF8
@'
Unicode true
Name "GoodSay hook test"
OutFile "hooks.exe"
RequestExecutionLevel user
SilentInstall silent
!include "MUI2.nsh"
!include "FileFunc.nsh"
!insertmacro MUI_LANGUAGE "English"
!insertmacro MUI_LANGUAGE "SimpChinese"
Var UpdateMode
Var PassiveMode
Var NoShortcutMode
Var WixMode
Var DeleteAppDataCheckboxState
!include "hooks.nsh"
Section
  ${GetOptions} $CMDLINE "/UPDATE=" $UpdateMode
  ${GetOptions} $CMDLINE "/PASSIVE=" $PassiveMode
  ${GetOptions} $CMDLINE "/DELETE=" $DeleteAppDataCheckboxState
  ${GetOptions} $CMDLINE "/ACTION=" $R9
  !insertmacro NSIS_HOOK_PREINSTALL
  !insertmacro NSIS_HOOK_POSTINSTALL
  StrCmp $R9 "install" finished
  !insertmacro NSIS_HOOK_PREUNINSTALL
  !insertmacro NSIS_HOOK_POSTUNINSTALL
  finished:
SectionEnd
'@ | Set-Content (Join-Path $output "test.nsi") -Encoding UTF8

& $MakeNsis /INPUTCHARSET UTF8 (Join-Path $output "test.nsi") |
    Out-File (Join-Path $output "compile.log") -Encoding UTF8
if ($LASTEXITCODE -ne 0) { throw "NSIS test compilation failed; see $output." }

$goodSayData = Join-Path $output "data\GoodSay\User Data"
$voconlyData = Join-Path $output "data\Voconly\User Data"
$application = Join-Path $output "data\GoodSay\Application"
New-Item -ItemType Directory -Path $voconlyData, $application -Force | Out-Null
Set-Content (Join-Path $voconlyData "sentinel.txt") "keep-voconly"
Set-Content (Join-Path $application "sentinel.txt") "keep-application"
$results = @()
$cases = @(
    @{ Name = "install"; Update = 0; Passive = 0; Delete = 0; Preserve = $true },
    @{ Name = "keep"; Update = 0; Passive = 0; Delete = 0; Preserve = $true },
    @{ Name = "silent"; Update = 0; Passive = 0; Delete = ""; Preserve = $true },
    @{ Name = "delete"; Update = 0; Passive = 0; Delete = 1; Preserve = $false },
    @{ Name = "update"; Update = 1; Passive = 0; Delete = 1; Preserve = $true },
    @{ Name = "passive"; Update = 0; Passive = 1; Delete = 1; Preserve = $true }
)
foreach ($case in $cases) {
    if ($case.Name -ne "install") {
        New-Item -ItemType Directory -Path $goodSayData -Force | Out-Null
        Set-Content (Join-Path $goodSayData "sentinel.txt") "keep-goodsay"
    }
    $arguments = "/ACTION=$($case.Name) /UPDATE=$($case.Update) /PASSIVE=$($case.Passive) /DELETE=$($case.Delete)"
    $process = Start-Process (Join-Path $output "hooks.exe") -ArgumentList $arguments -PassThru
    if (-not $process.WaitForExit(15000)) {
        $process.Kill()
        throw "Hook test timed out: $($case.Name). See $output."
    }
    if ($process.ExitCode -ne 0) { throw "Hook test failed: $($case.Name), exit $($process.ExitCode)." }
    $actual = if ($case.Name -eq "install") {
        Test-Path $goodSayData
    } else {
        Test-Path (Join-Path $goodSayData "sentinel.txt")
    }
    if ($actual -ne $case.Preserve) { throw "Wrong GoodSay data behavior: $($case.Name). See $output." }
    foreach ($sentinel in @((Join-Path $voconlyData "sentinel.txt"), (Join-Path $application "sentinel.txt"))) {
        if (-not (Test-Path $sentinel)) { throw "Hook touched unrelated data: $sentinel" }
    }
    $results += [pscustomobject]@{ Case = $case.Name; Passed = $true; DataPreserved = $actual }
}
$results | ConvertTo-Json | Set-Content (Join-Path $output "results.json") -Encoding UTF8
$results | Format-Table
Write-Output "Evidence: $output"
