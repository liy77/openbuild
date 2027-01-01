#!/bin/sh
# dist/openbuild-linux: one compressed file under 2 MiB, runtime included.
# Needs the Mikasa repository beside this one.
set -e
root=$(cd "$(dirname "$0")/.." && pwd)
repo=$(cd "$root/../mikasa" && pwd)
out=$repo/target/x86_64-unknown-linux-gnu
host=x86_64-unknown-linux-gnu
export CARGO_PROFILE_COMPACT_SDK_CGU1_OPT_LEVEL=z CARGO_PROFILE_COMPACT_SDK_CGU1_LTO=fat
lean="--profile compact-sdk-cgu1 --locked -p astra-vm --no-default-features --features lean"
cargo build --release --locked --manifest-path "$repo/Cargo.toml" --target-dir "$out" -p mikasa
# A fixed load address leaves out the relocation table.
RUSTFLAGS="-C relocation-model=static" cargo build $lean --manifest-path "$repo/Cargo.toml" \
    --target $host --target-dir "$out/static" --bin mikasa-rt
CARGO_PROFILE_COMPACT_SDK_CGU1_PANIC=abort cargo build $lean --manifest-path "$repo/Cargo.toml" \
    --target-dir "$out/unpack" --bin mikasa-unpack
export MIKASA_RT="$out/static/$host/compact-sdk-cgu1/mikasa-rt"
export MIKASA_UNPACK="$out/unpack/compact-sdk-cgu1/mikasa-unpack"
cd "$root"
mkdir -p dist
rm -f dist/openbuild-linux.new
"$out/release/mikasa" build -r --services --compress --target linux-x86_64 \
    -o dist/openbuild-linux.new src/main.mika
mv -f dist/openbuild-linux.new dist/openbuild-linux
ls -l dist/openbuild-linux
