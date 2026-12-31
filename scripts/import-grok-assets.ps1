$ErrorActionPreference = "Stop"
$root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$cursor = "$env:LOCALAPPDATA\Programs\cursor\resources\app\extensions\theme-cursor"
New-Item -ItemType Directory -Force "$root\assets\fonts", "$root\config\themes" | Out-Null
Copy-Item "$cursor\file-icons\cursor-file-icons.otf" "$root\assets\fonts\cursor-file-icons.otf" -Force
Copy-Item "$cursor\themes\cursor-dark-midnight-color-theme.json" "$root\config\themes\grok-build-dark-midnight.json" -Force
Push-Location $root; npm run gen-icons; Pop-Location
Write-Host "Grok Build assets imported."