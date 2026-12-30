#!/usr/bin/env bash
# Builds the fixture app with the Android SDK alone, no Gradle. Usage: build.sh <out.apk>
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
tools=$(ls -d "$ANDROID_HOME"/build-tools/* | sort -V | tail -1)
jar=$(ls "$ANDROID_HOME"/platforms/android-3[4-6]/android.jar | sort -V | tail -1)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir "$work/classes"
"$tools/aapt2" link -o "$work/app.apk" -I "$jar" --manifest "$here/AndroidManifest.xml" --min-sdk-version 26 --target-sdk-version 34
javac -source 11 -target 11 -classpath "$jar" -d "$work/classes" "$here/MainActivity.java"
find "$work/classes" -name '*.class' -print0 | xargs -0 "$tools/d8" --min-api 26 --lib "$jar" --output "$work"
(cd "$work" && zip -q app.apk classes.dex)
"$tools/zipalign" -f 4 "$work/app.apk" "$work/aligned.apk"
keytool -genkeypair -keystore "$work/key.jks" -storepass fixture -keypass fixture -alias fixture -keyalg RSA -validity 30 -dname CN=fixture
"$tools/apksigner" sign --ks "$work/key.jks" --ks-pass pass:fixture --out "$1" "$work/aligned.apk"
