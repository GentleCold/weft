#!/usr/bin/env bash
# Inputs are unsigned artifacts from this run. Execute none of them.
set -euo pipefail
umask 077
signer="$PWD/app/node_modules/.bin/tauri"
pub="$RUNNER_TEMP/weft.pub"
trial="$RUNNER_TEMP/throwaway"
export TAURI_SIGNING_PRIVATE_KEY_PASSWORD=""
if [[ "$TRIAL" == true ]]; then
  trap 'rm -f "$trial" "$trial.pub"' EXIT
  "$signer" signer generate --ci --password "" -w "$trial" >/dev/null
  unset TAURI_SIGNING_PRIVATE_KEY
  export TAURI_SIGNING_PRIVATE_KEY_PATH="$trial"
  base64 -d < "$trial.pub" > "$pub"
else
  test -n "$TAURI_SIGNING_PRIVATE_KEY"
  jq -r .plugins.updater.pubkey app/src-tauri/tauri.conf.json | base64 -d > "$pub"
fi

cd assets
windows="Weft_${RELEASE_VERSION}_x64-setup.exe"
mac="Weft_${RELEASE_VERSION}_aarch64.app.tar.gz"
sign() {
  local file=$1 signature="$RUNNER_TEMP/current.sig"
  "$signer" signer sign --app-version "$RELEASE_VERSION" "$file" >/dev/null
  base64 -d < "$file.sig" > "$signature"
  minisign -Vm "$file" -x "$signature" -p "$pub" -q
  grep -Fq $'\tfile:'"$file"$'\tversion:'"$RELEASE_VERSION" "$signature"
}
for file in "$windows" "$mac" "weft-server-$TAG-aarch64-apple-darwin.tar.gz" \
    "weft-server-$TAG-x86_64-unknown-linux-gnu.tar.gz" "weft-server-$TAG-x86_64-pc-windows-msvc.zip"; do
  sign "$file"
done

base="$GITHUB_SERVER_URL/$GITHUB_REPOSITORY/releases/download/$TAG"
jq -n --arg version "$RELEASE_VERSION" --arg date "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  --arg win "$base/$windows" --rawfile ws "$windows.sig" --arg mac "$base/$mac" --rawfile ms "$mac.sig" \
  '{version: $version, pub_date: $date, platforms: {
    "windows-x86_64": {url: $win, signature: ($ws | rtrimstr("\n"))},
    "darwin-aarch64": {url: $mac, signature: ($ms | rtrimstr("\n"))}
  }}' > latest.json
test -s "Weft_${RELEASE_VERSION}_aarch64.dmg"
test -s "Weft-$TAG-ios-arm64-unsigned.ipa"
test -s "Weft-$TAG-android-arm64.apk"
# Eight packages, five signatures and the update manifest.
[[ $(find . -type f | wc -l) -eq 14 ]]
sha256sum -- * > "$RUNNER_TEMP/sums"
mv "$RUNNER_TEMP/sums" SHA256SUMS.txt
sign SHA256SUMS.txt
sha256sum -c SHA256SUMS.txt
