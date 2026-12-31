$ErrorActionPreference = "Stop"
$root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$ps1 = Join-Path $root "scripts\openbuild.ps1"
$ws = if ($args[0]) { $args[0] } else { $root }

if (-not (Test-Path -LiteralPath $ws)) {
  $fallback = Join-Path $env:USERPROFILE "Projects"
  if (Test-Path -LiteralPath $fallback) { $ws = $fallback }
}

$shell = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe"
$argList = @(
    "new-tab", "--title", "OpenBuild",
    $shell,
    "-NoExit", "-ExecutionPolicy", "Bypass", "-File", $ps1
)
if ($ws) { $argList += $ws }

Start-Process wt.exe -ArgumentList $argList