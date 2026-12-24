#!/usr/bin/env bash
set -euo pipefail
sudo apt-get update
sudo apt-get install -y --no-install-recommends genisoimage dmg2img cmake zlib1g-dev llvm-19
cd "$RUNNER_TEMP"
archive=apple-codesign-0.29.0-x86_64-unknown-linux-musl
curl -fsSL --retry 3 -o rcodesign.tar.gz "https://github.com/indygreg/apple-platform-rs/releases/download/apple-codesign%2F0.29.0/$archive.tar.gz"
echo "dbe85cedd8ee4217b64e9a0e4c2aef92ab8bcaaa41f20bde99781ff02e600002  rcodesign.tar.gz" | sha256sum -c -
mkdir -p mac-tools libdmg
tar -xzf rcodesign.tar.gz --strip-components=1 -C mac-tools "$archive/rcodesign"
curl -fsSL --retry 3 -o dmg.tar.gz https://codeload.github.com/fanquake/libdmg-hfsplus/tar.gz/1cc791e4173da9cb0b0cc16c5a1aaa25d5eb5efa
echo "06e0c8800e4a6f5d53ac32ab7e39ce92f5e73a3ae3556cf524b597512e5c8743  dmg.tar.gz" | sha256sum -c -
tar -xzf dmg.tar.gz --strip-components=1 -C libdmg
cmake -S libdmg -B build-dmg -DCMAKE_BUILD_TYPE=Release
cmake --build build-dmg --target dmg-bin --parallel
install -m755 build-dmg/dmg/dmg mac-tools/dmg
echo "$RUNNER_TEMP/mac-tools" >> "$GITHUB_PATH"
echo /usr/lib/llvm-19/bin >> "$GITHUB_PATH"
