#!/bin/sh
# Runs the module's native logic tests with a stand-in keychain and folders of
# their own: nothing here reads or writes the real keychain, the real tmp or the
# real Caches. No pod, no simulator: the sources under test are compiled with the
# tests into one command-line tool.
set -eu
here="$(cd "$(dirname "$0")" && pwd)"
ios="$here/../ios"
work="$(mktemp -d "${TMPDIR:-/tmp}/clientcert-tests.XXXXXX")"
trap 'rm -rf "$work"' EXIT
swiftc -o "$work/tests" \
  "$ios/ClientCertStore.swift" "$ios/ClientCertDER.swift" "$ios/ClientCertState.swift" "$ios/ClientCertPicked.swift" \
  "$here/main.swift" "$here/StoreTests.swift" "$here/PickedTests.swift"
# TMPDIR is the folder the tests build their stand-in tmp under.
TMPDIR="$work" "$work/tests"
