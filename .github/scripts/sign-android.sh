#!/usr/bin/env bash
# Runs on a clean Linux runner, separately from Gradle and the Rust build.
set -euo pipefail
umask 077
tools=$(find "$ANDROID_HOME/build-tools" -mindepth 1 -maxdepth 1 -type d | sort -V | tail -1)
keystore="$RUNNER_TEMP/weft.jks"
trap 'rm -f "$keystore"' EXIT
if [[ "$TRIAL" == true ]]; then
  export KEYSTORE_PASSWORD=trial-build
  keytool -genkeypair -keystore "$keystore" -storepass:env KEYSTORE_PASSWORD -alias weft \
    -keyalg RSA -keysize 2048 -validity 3 -dname "CN=Weft trial"
  expected=$(keytool -exportcert -keystore "$keystore" -storepass:env KEYSTORE_PASSWORD -alias weft | sha256sum)
else
  # Keep upgrades installable over the original release.
  expected=b0859ccf6fdcb075f6d9142c0e59a2d36470428418e8c408e359f2431311f9ff
  base64 -d <<<"$KEYSTORE_BASE64" > "$keystore"
fi
unset KEYSTORE_BASE64
apk="assets/Weft-$TAG-android-arm64.apk"
"$tools/zipalign" -P 16 -f 4 assets/unsigned.apk "$RUNNER_TEMP/aligned.apk"
"$tools/apksigner" sign --v4-signing-enabled false --ks "$keystore" --ks-pass env:KEYSTORE_PASSWORD --out "$apk" "$RUNNER_TEMP/aligned.apk"
unset KEYSTORE_PASSWORD
rm assets/unsigned.apk
# SDK 37 changed the signer labels. Hash the verified certificate itself.
certs="$RUNNER_TEMP/certs.pem"
"$tools/apksigner" verify --print-certs-pem "$apk" > "$certs"
if [[ $(grep -Fxc -- '-----BEGIN CERTIFICATE-----' "$certs") != 1 ]]; then
  echo "::error::Expected exactly one Android signing certificate"
  exit 1
fi
actual=$(openssl x509 -in "$certs" -outform DER | sha256sum)
if [[ ${actual%% *} != "${expected%% *}" ]]; then
  echo "::error::Unexpected Android signing certificate"
  exit 1
fi
IFS=. read -r major minor patch <<< "$RELEASE_VERSION"
code=$((major * 1000000 + minor * 1000 + patch))
"$tools/aapt" dump badging "$apk" > "$RUNNER_TEMP/apk.txt"
grep -F "name='app.weft.client' versionCode='$code' versionName='$RELEASE_VERSION'" "$RUNNER_TEMP/apk.txt"
grep -Fq android.permission.CAMERA "$RUNNER_TEMP/apk.txt"
grep -Fq android.permission.REQUEST_INSTALL_PACKAGES "$RUNNER_TEMP/apk.txt"
"$tools/aapt" dump xmltree "$apk" AndroidManifest.xml > "$RUNNER_TEMP/manifest.txt"
grep -Eq 'android:allowBackup.*0x0$' "$RUNNER_TEMP/manifest.txt"
grep -Eq 'android:fullBackupContent.*0x0$' "$RUNNER_TEMP/manifest.txt"
grep -Fxq "native-code: 'arm64-v8a'" "$RUNNER_TEMP/apk.txt"
# Release builds shorten resource paths. Follow the application's actual
# manifest reference to the default XML file in the packaged resource table.
id=$(sed -nE 's/.*android:dataExtractionRules[^=]*=@(0x[0-9a-f]+)$/\1/p' "$RUNNER_TEMP/manifest.txt")
[[ "$id" =~ ^0x[0-9a-f]{8}$ ]]
"$tools/aapt2" dump resources "$apk" > "$RUNNER_TEMP/resources.txt"
rules=$(awk -v id="$id" '
  $1 == "resource" { selected = $2 == id && $3 == "xml/weft_data_rules" }
  selected && $1 == "()" && $2 == "(file)" && $4 == "type=XML" { print $3 }
' "$RUNNER_TEMP/resources.txt")
[[ "$rules" =~ ^res/[a-zA-Z0-9_/-]+\.xml$ ]]
"$tools/aapt" dump xmltree "$apk" "$rules" > "$RUNNER_TEMP/rules.txt"
# Compare the tree including its indentation. A domain under an include or
# in the wrong section must fail even when the total counts still match.
{
  echo 'E: data-extraction-rules'
  for section in cloud-backup device-transfer; do
    printf '  E: %s\n' "$section"
    for domain in root file database sharedpref external device_root device_file device_database device_sharedpref; do
      printf '    E: exclude\n      A: domain="%s"\n      A: path="."\n' "$domain"
    done
  done
} > "$RUNNER_TEMP/expected.txt"
sed -E 's/^( *[EA]: [^ ]+).*/\1/' "$RUNNER_TEMP/rules.txt" | diff -u "$RUNNER_TEMP/expected.txt" -
