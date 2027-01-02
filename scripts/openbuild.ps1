# Launcher OpenBuild — ACP bridge + TUI (PE AOT nativo ou mikasa run).
param(
    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]]$Rest
)

$ErrorActionPreference = "Stop"
$Root = $env:OPENBUILD_ROOT
if (-not $Root -or -not (Test-Path "$Root\src\main.mika")) {
    $Root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
}
$env:OPENBUILD_ROOT = $Root

# Windows terminals usually leave TERM unset. The TUI still needs ANSI, and a
# missing TERM made redirected stderr look like a dumb terminal.
if (-not $env:TERM -or $env:TERM -eq "dumb") {
    $env:TERM = "xterm-256color"
}

$callerDir = (Get-Location).ProviderPath
Push-Location $Root
try {
# Limpa o que o shell mostrou ao abrir (fastfetch e afins).
Clear-Host
. "$Root\scripts\loader.ps1"
$loader = Start-OpenBuildLoader

function Test-WindowsPeExecutable {
    param([Parameter(Mandatory)][string]$Path)
    if (-not (Test-Path -LiteralPath $Path)) { return $false }
    $item = Get-Item -LiteralPath $Path -ErrorAction SilentlyContinue
    if ($null -eq $item -or $item.PSIsContainer) { return $false }
    try {
        $stream = [System.IO.File]::OpenRead($Path)
        try {
            $buf = New-Object byte[] 2
            if ($stream.Read($buf, 0, 2) -lt 2) { return $false }
            return ($buf[0] -eq 0x4D -and $buf[1] -eq 0x5A)
        } finally {
            $stream.Close()
        }
    } catch {
        return $false
    }
}

function Get-MikasaExecutable {
    param([string]$ProjectRoot)
    if ($env:MIKASA_BIN -and (Test-Path -LiteralPath $env:MIKASA_BIN)) {
        return (Resolve-Path -LiteralPath $env:MIKASA_BIN).Path
    }
    $devMikasa = Join-Path (Split-Path -Parent $ProjectRoot) "mikasa\target\release\mikasa.exe"
    if ((Test-Path -LiteralPath $devMikasa) -and -not $env:OPENBUILD_PREFER_PATH_MIKASA) {
        return (Resolve-Path -LiteralPath $devMikasa).Path
    }
    $cmd = Get-Command mikasa -ErrorAction SilentlyContinue
    if (-not $cmd) {
        throw "mikasa não está no PATH. Atualize o toolchain ou defina `$env:MIKASA_BIN."
    }
    return $cmd.Source
}

function Find-OpenBuildNativeExe {
    param([string]$ProjectRoot)
    $candidates = @(
        (Join-Path $ProjectRoot "dist\openbuild.exe"),
        (Join-Path $ProjectRoot "dist\openbuild-native.exe")
    )
    foreach ($c in $candidates) {
        if (Test-WindowsPeExecutable -Path $c) { return $c }
    }
    return $null
}

function Invoke-OpenBuildMikasaRun {
    param(
        [string]$Mikasa,
        [string]$Workspace,
        [ValidateSet("native", "vm")]
        [string]$Backend = "native"
    )
  if ($Backend -eq "vm") {
        $mikasaArgs = @("run", "-r", "--backend", "vm", "src/main.mika")
    } else {
        # `properties.kson`: backend native, services true (@fs is_dir, proc_spawn, terminal, …)
        $mikasaArgs = @("run", "-r", "src/main.mika")
    }
    if ($Workspace -ne "") {
        & $Mikasa @mikasaArgs -- $Workspace
    } else {
        & $Mikasa @mikasaArgs
    }
}

Set-OpenBuildLoader $loader "toolchain" 10
$mikasa = Get-MikasaExecutable -ProjectRoot $Root

if (-not (Test-Path "$Root\node_modules\tsx")) {
    npm install --no-fund --no-audit 2>&1 | Out-Null
}

Set-OpenBuildLoader $loader "agent bridge" 40
# ACP bridge (uma instância)
$acpPort = if ($env:OPENBUILD_ACP_PORT) { [int]$env:OPENBUILD_ACP_PORT } else { 19765 }
$portUp = $false
try {
    $tcp = New-Object System.Net.Sockets.TcpClient
    # Uma porta fechada leva dois segundos para recusar: espera no máximo 150 ms.
    $portUp = $tcp.ConnectAsync("127.0.0.1", $acpPort).Wait(150) -and $tcp.Connected
    $tcp.Close()
} catch { $portUp = $false }

if (-not $portUp) {
    Start-Process -WindowStyle Hidden -WorkingDirectory $Root -FilePath "npm.cmd" -ArgumentList @("run", "acp") | Out-Null
}

$runBackend = "native"
if ($env:OPENBUILD_BACKEND -eq "vm") { $runBackend = "vm" }

$pathArgs = New-Object System.Collections.Generic.List[string]
$i = 0
while ($i -lt $Rest.Count) {
    $a = $Rest[$i]
    if ($a -eq "--backend" -and $i + 1 -lt $Rest.Count) {
        $b = $Rest[$i + 1].ToLowerInvariant()
        if ($b -eq "vm" -or $b -eq "native" -or $b -eq "rust") { $runBackend = $b }
        $i += 2
        continue
    }
    if ($a -like "--backend=*") {
        $b = $a.Substring("--backend=".Length).ToLowerInvariant()
        if ($b -eq "vm" -or $b -eq "native" -or $b -eq "rust") { $runBackend = $b }
        $i += 1
        continue
    }
    if ($a -ne "--services") { $pathArgs.Add($a) | Out-Null }
    $i += 1
}

# Sem pasta nos argumentos, o workspace é a pasta de onde o comando foi chamado.
$ws = $callerDir
if ($pathArgs.Count -gt 0) {
    $p = $pathArgs[0]
    if (-not [System.IO.Path]::IsPathRooted($p)) { $p = Join-Path $callerDir $p }
    if (Test-Path -LiteralPath $p) { $ws = (Resolve-Path -LiteralPath $p).Path }
}

Set-OpenBuildLoader $loader "app" 80
$nativeExe = Find-OpenBuildNativeExe -ProjectRoot $Root
$useNativeExe = $null -ne $nativeExe -and $runBackend -eq "native"
Stop-OpenBuildLoader $loader
$loader = $null
if ($useNativeExe) {
    # Keep stderr on the console. Redirecting it makes the TUI drop every frame
    # when TERM is unset, and the window stays black.
    $ErrorActionPreference = "Continue"
    if ($ws -ne "") { & $nativeExe $ws } else { & $nativeExe }
    $code = $LASTEXITCODE
    $e = [char]27
    [Console]::Write("$e[?1049l")
    if ($code -ne 0) {
        Write-Host "OpenBuild fechou com erro (codigo $code)." -ForegroundColor Red
    }
} else {
    Invoke-OpenBuildMikasaRun -Mikasa $mikasa -Workspace $ws -Backend $(if ($runBackend -eq "vm") { "vm" } else { "native" })
}
} finally {
    Stop-OpenBuildLoader $loader
    # Se o app morrer no meio, devolve a tela, o cursor e o mouse ao terminal.
    $e = [char]27
    [Console]::Write("$e[?1003l$e[?1006l$e[?1049l$e[?25h")
    Pop-Location
}
