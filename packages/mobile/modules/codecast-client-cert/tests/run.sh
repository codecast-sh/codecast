#!/bin/sh
# Runs the module's native logic tests with a stand-in keychain and folders of
# their own: nothing here reads or writes the real keychain, the real tmp or the
# real Caches. No pod, no simulator: the sources under test are compiled with the
# tests into one command-line tool. The file viewer's download and its link to
# this module are compiled in too, to see the rule work in a real session.
set -eu
here="$(cd "$(dirname "$0")" && pwd)"
ios="$here/../ios"
viewer="$here/../../codecast-file-viewer/ios"
work="$(mktemp -d "${TMPDIR:-/tmp}/clientcert-tests.XXXXXX")"
trap 'rm -rf "$work"' EXIT
# A throwaway identity for the rule tests: files in the test's own folder, imported into memory only.
/usr/bin/openssl req -x509 -newkey rsa:2048 -nodes -keyout "$work/key.pem" -out "$work/cert.pem" -subj "/CN=Test Phone" -days 2 >/dev/null 2>&1
/usr/bin/openssl pkcs12 -export -inkey "$work/key.pem" -in "$work/cert.pem" -out "$work/id.p12" -passout pass:test
swiftc -swift-version 5 -o "$work/tests" \
  "$ios/ClientCertStore.swift" "$ios/ClientCertDER.swift" "$ios/ClientCertState.swift" "$ios/ClientCertPicked.swift" "$ios/ClientCertChallenge.swift" "$ios/ClientCertHooks.swift" "$ios/AccessHeaderGuard.swift" \
  "$viewer/FileViewerDownload.swift" "$viewer/FileViewerFiles.swift" "$viewer/FileViewerCertificateLink.swift" \
  "$here/main.swift" "$here/StoreTests.swift" "$here/PickedTests.swift" "$here/ChallengeTests.swift" "$here/ViewerDownloadTests.swift" "$here/HooksTests.swift"
# TMPDIR is the folder the tests build their stand-in tmp under.
CLIENT_CERT_TEST_P12="$work/id.p12" TMPDIR="$work" "$work/tests"
