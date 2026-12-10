#!/usr/bin/env bash
set -euo pipefail

# Use the official universal binary instead of compiling Homebrew's formula.
version=2.49.0
sha256=ae5598b33a19ad1e23e775d6648f97375c3529c970905f489358a21055b65e53
: "${RUNNER_TEMP:?RUNNER_TEMP must be set}"
: "${GITHUB_PATH:?GITHUB_PATH must be set}"

install_dir="$(mktemp -d "$RUNNER_TEMP/panda-xcodegen-$version.XXXXXX")"
archive="$install_dir/xcodegen.zip"
curl --fail --location --retry 3 --proto '=https' --tlsv1.2 \
  "https://github.com/yonaskolb/XcodeGen/releases/download/$version/xcodegen.zip" \
  --output "$archive"
printf '%s  %s\n' "$sha256" "$archive" | shasum -a 256 --check

# Keep bin/ and share/ together so XcodeGen can find its setting presets.
unzip -q "$archive" -d "$install_dir"
binary="$install_dir/xcodegen/bin/xcodegen"
chmod +x "$binary"
"$binary" --version
printf '%s\n' "$install_dir/xcodegen/bin" >> "$GITHUB_PATH"
