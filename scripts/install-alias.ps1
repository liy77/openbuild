# Instala o comando `openbuild` no PowerShell e no PATH do utilizador.
param(
    [string]$InstallRoot = ""
)

$ErrorActionPreference = "Stop"
$Repo = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
if ($InstallRoot -ne "") { $Repo = (Resolve-Path $InstallRoot).Path }

$ps1 = Join-Path $Repo "scripts\openbuild.ps1"
$Bin = Join-Path $env:USERPROFILE ".local\bin"
New-Item -ItemType Directory -Force -Path $Bin | Out-Null

# O PowerShell prefere o .ps1 ao .cmd: assim o comando nao passa pelo cmd.exe
# (nem pelo AutoRun dele).
@(
    "`$env:OPENBUILD_ROOT = '$Repo'",
    "& '$ps1' @args"
) | Set-Content -Encoding ASCII (Join-Path $Bin "openbuild.ps1")

$cmdDest = Join-Path $Bin "openbuild.cmd"
@(
    "@echo off",
    "set OPENBUILD_ROOT=$Repo",
    "powershell -NoProfile -ExecutionPolicy Bypass -File `"$ps1`" %*"
) | Set-Content -Encoding ASCII $cmdDest

# PATH utilizador (persistente)
$userPath = [Environment]::GetEnvironmentVariable("Path", "User")
if ($userPath -notlike "*$Bin*") {
    [Environment]::SetEnvironmentVariable("Path", "$userPath;$Bin", "User")
    $env:Path = "$env:Path;$Bin"
}

$devMk = Join-Path (Split-Path -Parent $Repo) "mikasa\target\release\mikasa.exe"
$mikasaLine = ""
if (Test-Path -LiteralPath $devMk) {
    $mikasaLine = "`$env:MIKASA_BIN = '$devMk'"
}

$marker = "# OpenBuild launcher"
$block = @"

$marker
`$env:OPENBUILD_ROOT = '$Repo'
$mikasaLine
function global:openbuild {
    & '$ps1' @args
}
"@

function Install-OpenBuildProfileBlock {
    param([string]$ProfilePath)
    if (-not $ProfilePath) { return }
    $dir = Split-Path $ProfilePath
    if ($dir -and -not (Test-Path $dir)) {
        New-Item -ItemType Directory -Force -Path $dir | Out-Null
    }
    if (-not (Test-Path $ProfilePath)) {
        New-Item -ItemType File -Force -Path $ProfilePath | Out-Null
    }
    $content = Get-Content $ProfilePath -Raw -ErrorAction SilentlyContinue
    if ($null -eq $content) { $content = "" }
    if ($content -match "(?ms)$([regex]::Escape($marker)).*?(?=\r?\n# |\z)") {
        $content = [regex]::Replace($content, "(?ms)$([regex]::Escape($marker)).*?(?=\r?\n# |\z)", $block.TrimEnd())
        Set-Content -Path $ProfilePath -Value $content -Encoding UTF8 -NoNewline
    } elseif ($content -notmatch [regex]::Escape($marker)) {
        Add-Content -Path $ProfilePath -Value $block -Encoding UTF8
    }
}

$profilePaths = @(
    $PROFILE.CurrentUserAllHosts,
    (Join-Path $env:USERPROFILE "Documents\WindowsPowerShell\profile.ps1"),
    (Join-Path $env:USERPROFILE "Documents\PowerShell\Microsoft.PowerShell_profile.ps1")
) | Select-Object -Unique

foreach ($p in $profilePaths) {
    Install-OpenBuildProfileBlock -ProfilePath $p
}

$env:OPENBUILD_ROOT = $Repo
& (Join-Path $Repo "scripts\build.ps1")

Write-Host ""
Write-Host "openbuild instalado:" -ForegroundColor Green
Write-Host "  Comando: openbuild [pasta-workspace]"
Write-Host "  Bin:     $Bin\openbuild.cmd"
Write-Host "  Script:  $ps1"
Write-Host "  Raiz:    $Repo"
Write-Host "  Abra um terminal novo ou execute: . `$PROFILE" -ForegroundColor Yellow