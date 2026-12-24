#!/usr/bin/env bash
# Linux x86_64 -> macOS. Keep the host linker for build scripts and proc macros.
set -euo pipefail
mode=${1:?expected build, check or test}
target=${2:?expected Rust target}
case "$target" in
  aarch64-apple-darwin) arch=arm64; goarch=arm64 ;;
  x86_64-apple-darwin) arch=x86_64; goarch=amd64 ;;
  *) echo "Unsupported macOS target: $target" >&2; exit 1 ;;
esac
export PATH="/usr/lib/llvm-19/bin:$PATH"
if [[ -z "${SDKROOT:-}" ]]; then
  # Go's x509 implementation needs SecTrustCopyCertificateChain (absent in SDK 11.3).
  sdk=MacOSX15.5.sdk
  archive="$RUNNER_TEMP/$sdk.tar.xz"
  curl -fsSL --retry 3 -o "$archive" "https://github.com/joseluisq/macosx-sdks/releases/download/15.5/$sdk.tar.xz"
  echo "c15cf0f3f17d714d1aa5a642da8e118db53d79429eb015771ba816aa7c6c1cbd  $archive" | sha256sum -c -
  tar -xJf "$archive" -C "$RUNNER_TEMP"
  export SDKROOT="$RUNNER_TEMP/$sdk"
fi
test -s "$SDKROOT/usr/lib/libSystem.tbd"
export MACOSX_DEPLOYMENT_TARGET=11.0
triple=${target//-/_}
export "CC_$triple=clang" "CXX_$triple=clang++" "AR_$triple=llvm-ar" "RANLIB_$triple=llvm-ranlib"
export "CARGO_TARGET_${triple^^}_LINKER=clang"
export "CARGO_TARGET_${triple^^}_RUSTFLAGS=-C link-arg=--target=$target -C link-arg=-fuse-ld=lld -C link-arg=-isysroot -C link-arg=$SDKROOT"
args=(--locked --manifest-path src-tauri/Cargo.toml --target "$target")
case "$mode" in
  check) exec cargo check "${args[@]}" ;;
  test) exec cargo test --no-run "${args[@]}" ;;
  build) ;;
  *) echo "Unknown action: $mode" >&2; exit 1 ;;
esac

test -s dist/index.html
TAURI_CONFIG="$(cat src-tauri/tauri.release.conf.json)"
export TAURI_CONFIG
cargo build --release "${args[@]}" --bin SideX --features tauri/custom-protocol --timings
mkdir -p slice
install -m755 "target/$target/release/SideX" slice/SideX
(
  cd sidexai/sidex-server
  export GOOS=darwin GOARCH="$goarch" CGO_ENABLED=1
  export CC="clang --target=$arch-apple-darwin -isysroot $SDKROOT"
  export CXX="clang++ --target=$arch-apple-darwin -isysroot $SDKROOT"
  export CGO_LDFLAGS=-fuse-ld=lld
  # Avoid Go's Darwin DWARF pass, which invokes the host ELF strip.
  go build -tags fts5 -trimpath -buildvcs=false -ldflags='-s -w' -o ../../slice/sidex-server ./cmd/server
)
for binary in slice/SideX slice/sidex-server; do
  file -b "$binary" | grep -F "Mach-O 64-bit $arch executable"
done
