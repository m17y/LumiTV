#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
output="$1"
mkdir -p "$output"
output="$(cd "$output" && pwd)"

if [[ ! -f "App/WebBundle/index.html" ]]; then
  echo "Missing ios/App/WebBundle/index.html — run 'npm run build:mobile' and copy dist-mobile first." >&2
  exit 1
fi

stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT

xcodebuild -project Lumi.xcodeproj -scheme Lumi -configuration Release \
  -sdk iphoneos -destination 'generic/platform=iOS' -derivedDataPath "$stage/build" \
  CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO CODE_SIGN_IDENTITY= \
  COMPILER_INDEX_STORE_ENABLE=NO \
  DEBUG_INFORMATION_FORMAT=dwarf \
  CURRENT_PROJECT_VERSION="${GITHUB_RUN_NUMBER:-1}" build

app="$stage/build/Build/Products/Release-iphoneos/LumiTV.app"
test "$(lipo -archs "$app/LumiTV")" = "arm64"
xcrun vtool -show-build "$app/LumiTV" | tee "$stage/platform.txt"
grep -Eq 'platform IOS$' "$stage/platform.txt"
test -f "$app/WebBundle/index.html"
cmp "$app/WebBundle/resources/play-sources.json" ../resources/play-sources.json
test -s "$app/WebBundle/resources/LICENSE"
test -s "$app/WebBundle/resources/THIRD_PARTY_NOTICES.md"
test -s "$app/WebBundle/resources/dependency-licenses.json"
test -s "$app/WebBundle/resources/licenses/AGPL-3.0.txt"
test -s "$app/WebBundle/resources/third-party-sources.txt"
test ! -e "$app/embedded.mobileprovision"
test ! -d "$app/_CodeSignature"
if codesign -d "$app/LumiTV" 2>/dev/null; then
  echo "Expected an unsigned device executable" >&2
  exit 1
fi

python3 - "$app/Info.plist" <<'PY'
import plistlib, sys
with open(sys.argv[1], "rb") as file:
    info = plistlib.load(file)
assert info["UIDeviceFamily"] == [1, 2], f"Expected universal [1, 2], got {info.get('UIDeviceFamily')}"
assert info["MinimumOSVersion"] == "15.0", f"Expected MinimumOSVersion 15.0, got {info.get('MinimumOSVersion')}"
assert info["CFBundleSupportedPlatforms"] == ["iPhoneOS"]
assert len(set(info["UISupportedInterfaceOrientations"])) == 3
assert len(set(info["UISupportedInterfaceOrientations~ipad"])) == 4
assert info.get("UIRequiresFullScreen") is True, "iPadOS needs full-screen compatibility to honor the player orientation"
PY

version="$(/usr/libexec/PlistBuddy -c 'Print CFBundleShortVersionString' "$app/Info.plist")"
name="LumiTV-iOS-$version-unsigned.ipa"
mkdir "$stage/Payload"
ditto "$app" "$stage/Payload/LumiTV.app"
(cd "$stage" && /usr/bin/zip -qry "$output/$name" Payload)
unzip -tq "$output/$name"
(cd "$output" && shasum -a 256 "$name" > "$name.sha256")
