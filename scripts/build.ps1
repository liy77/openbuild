# -Llvm builds with Mikasa's experimental LLVM backend instead (Windows x64, needs clang).
param([switch]$Dynamic)
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
Set-Location $root

New-Item -ItemType Directory -Force -Path "$root\dist" | Out-Null

if (-not (Test-Path "$root\node_modules\tsx")) {
    npm install --no-fund --no-audit
}

$mk = $env:MIKASA_BIN
if (-not $mk -or -not (Test-Path -LiteralPath $mk)) {
    $dev = Join-Path (Split-Path -Parent $root) "mikasa\target\release\mikasa.exe"
    if (Test-Path -LiteralPath $dev) { $mk = $dev }
}
if ($mk) { $env:MIKASA_BIN = $mk }

if (-not $mk) { $mk = "mikasa" }

# Runtime enxuto: so os servicos de @std, @fs, @terminal e processos que o app usa, ligado dentro do
# proprio executavel. O cargo so recompila o que mudou.
$repo = Join-Path (Split-Path -Parent $root) "mikasa"
if (Test-Path -LiteralPath "$repo\Cargo.toml") {
    $env:CARGO_PROFILE_COMPACT_SDK_CGU1_OPT_LEVEL = "s"
    $env:CARGO_PROFILE_COMPACT_SDK_CGU1_LTO = "fat"
    cargo build --quiet --manifest-path "$repo\Cargo.toml" --profile compact-sdk-cgu1 --locked -p astra-vm --bin mikasa-rt --bin mikasa-unpack --no-default-features --features lean
    if ($LASTEXITCODE -eq 0) {
        $env:MIKASA_RT = "$repo\target\compact-sdk-cgu1\mikasa-rt.exe"
        # O icone vai no lancador antes de empacotar: gravar depois apagaria o programa.
        $env:MIKASA_UNPACK = "$root\dist\launcher.exe"
        Copy-Item -Force "$repo\target\compact-sdk-cgu1\mikasa-unpack.exe" $env:MIKASA_UNPACK
        & "$root\scripts\set-icon.ps1" -Exe $env:MIKASA_UNPACK -Ico "$root\assets\openbuild.ico"
    }
}

$out = "$root\dist\openbuild.exe"

if (-not $Dynamic) {
    # The compiler and its runtime library must come from the same sources.
    $env:CARGO_PROFILE_COMPACT_SDK_CGU1_OPT_LEVEL = "z"
    cargo build --quiet --manifest-path "$repo\Cargo.toml" --release -p mikasa-managed
    if ($LASTEXITCODE -ne 0) { exit 1 }
    cargo rustc --quiet --manifest-path "$repo\Cargo.toml" --profile compact-sdk-cgu1 -p mikasa-managed --lib --no-default-features --features lean --crate-type staticlib
    if ($LASTEXITCODE -ne 0) { exit 1 }
    $env:MIKASA_RT_LIB = "$repo\target\compact-sdk-cgu1\mikasa_managed.lib"
    $new = "$root\dist\openbuild.new.exe"
    & "$repo\target\release\mikasa-managed.exe" build-llvm src/main.mika $new
    if ($LASTEXITCODE -ne 0) { exit 1 }
    & "$root\scripts\set-icon.ps1" -Exe $new -Ico "$root\assets\openbuild.ico"
    if (Test-Path -LiteralPath $out) { Rename-Item -LiteralPath $out -NewName "openbuild.old-$(Get-Random).exe" }
    Move-Item $new $out
    Remove-Item -Force "$root\dist\openbuild.new.lib" -ErrorAction SilentlyContinue
    Remove-Item -Force "$root\dist\openbuild.old*.exe" -ErrorAction SilentlyContinue
    Write-Host "OK: $out ($([int]((Get-Item $out).Length / 1KB)) KB, LLVM)" -ForegroundColor Green
    exit 0
}
$built = $false
try {
    # --services: o PE leva o host de @fs/@terminal/proc; sem isso ele recusa ao abrir.
    # O build nativo não sobrescreve a saída: compila ao lado e substitui só se der certo.
    $new = "$root\dist\openbuild.new.exe"
    if (Test-Path -LiteralPath $new) { Remove-Item -Force $new }
    # Sobras de outras versoes; o que estiver em uso fica.
    Remove-Item -Force "$root\dist\mikasa-rt-*.exe" -ErrorAction SilentlyContinue
    & $mk build -r --services --compress -o $new src/main.mika
    $built = $LASTEXITCODE -eq 0
    if ($built) {
        # Um openbuild aberto trava o executável, mas deixa renomeá-lo.
        Remove-Item -Force "$root\dist\openbuild.old*.exe" -ErrorAction SilentlyContinue
        if (Test-Path -LiteralPath $out) {
            Rename-Item -LiteralPath $out -NewName "openbuild.old-$(Get-Random).exe"
        }
        Move-Item $new $out
    Remove-Item -Force "$root\dist\openbuild.new.lib" -ErrorAction SilentlyContinue
        Remove-Item -Force "$root\dist\launcher.exe" -ErrorAction SilentlyContinue
        Remove-Item -Force "$root\dist\openbuild.old*.exe" -ErrorAction SilentlyContinue
    }
} catch {
    Write-Warning $_
}

if ($built -and (Test-Path -LiteralPath $out)) {
    $item = Get-Item -LiteralPath $out
    if ($item.PSIsContainer) {
        Write-Warning "Saída em $out é uma pasta (ex.: --backend rust). Para PE use: mikasa build -r -o dist/openbuild.exe ."
        exit 0
    }
    $bytes = [System.IO.File]::ReadAllBytes($out)[0..1]
    if ($bytes[0] -eq 0x4D -and $bytes[1] -eq 0x5A) {
        Write-Host "OK: $out ($([int]((Get-Item $out).Length / 1KB)) KB)" -ForegroundColor Green
        exit 0
    }
    $tag = [System.Text.Encoding]::ASCII.GetString([System.IO.File]::ReadAllBytes($out)[0..3])
    if ($tag -eq "ASTR") {
        $vmBundle = "$root\dist\openbuild.vm.exe"
        if (Test-Path $vmBundle) { Remove-Item -Force $out }
        else { Move-Item -Force $out $vmBundle }
        Write-Warning "Saída VM (ASTR) em dist/openbuild.vm.exe — build AOT nativo ainda não gerou PE."
    }
}

Write-Host "Build AOT nativo não produziu PE; o launcher usa: mikasa run -r (ver properties.kson)." -ForegroundColor Yellow