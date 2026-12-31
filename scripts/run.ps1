$ErrorActionPreference = "Stop"
$root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
Set-Location $root
$env:OPENBUILD_ROOT = $root
$ws = $args[0]
$mikasaArgs = @("run", "-r", "src/main.mika")
if ($ws) {
    mikasa @mikasaArgs -- $ws
} else {
    mikasa @mikasaArgs
}