#!/bin/sh
set -e

DOWNLOAD_HOST="https://dl.codecast.sh"
TOKEN="${1:-}"
ORIGINAL_PATH="${PATH}"
# Where WSL mounts the Windows drives. Tests point it at a temp dir.
WINDOWS_MOUNT="${CAST_INSTALLER_WINDOWS_MOUNT:-/mnt}"

echo "Installing cast..."

# Detect platform
OS="$(uname -s)"
ARCH="$(uname -m)"

case "${OS}" in
  Darwin*)
    PLATFORM="darwin"
    ;;
  Linux*)
    PLATFORM="linux"
    ;;
  MINGW*|MSYS*|CYGWIN*)
    echo "This looks like Windows running a POSIX shell."
    echo "codecast on Windows runs inside WSL. Run the Windows installer in PowerShell:"
    echo '  irm codecast.sh/install.ps1 | iex'
    echo "It sets up WSL if needed and installs codecast inside it."
    echo "To link a device with a token:"
    echo '  $env:CODECAST_SETUP_TOKEN="<token>"; irm codecast.sh/install.ps1 | iex'
    exit 1
    ;;
  *)
    echo "Error: Unsupported operating system: ${OS}"
    echo "Supported: macOS, Linux"
    exit 1
    ;;
esac

case "${ARCH}" in
  x86_64|amd64)
    ARCH_NAME="x64"
    ;;
  arm64|aarch64)
    ARCH_NAME="arm64"
    ;;
  *)
    echo "Error: Unsupported architecture: ${ARCH}"
    echo "Supported: x86_64, arm64"
    exit 1
    ;;
esac

PLATFORM_KEY="${PLATFORM}-${ARCH_NAME}"
INSTALL_DIR="${HOME}/.local/bin"

echo "Platform: ${PLATFORM_KEY}"
echo "Install directory: ${INSTALL_DIR}"

# One download tool for the manifest and the binary. curl is held to https on
# every hop; wget follows only https too (--https-only).
if command -v curl >/dev/null 2>&1; then
  fetch_text() { curl -fsSL --proto '=https' --proto-redir '=https' --max-redirs 3 "$1"; }
  # --progress-bar (instead of -s) so the ~70MB binary shows download movement
  # rather than looking frozen; -f still fails on HTTP errors, -L still follows
  # redirects. The bar goes to stderr, which is the user's terminal under `| sh`.
  fetch_file() { curl -fL --proto '=https' --proto-redir '=https' --max-redirs 3 --progress-bar "$1" -o "$2"; }
elif command -v wget >/dev/null 2>&1; then
  fetch_text() { wget -q --https-only --max-redirect=3 -O - "$1"; }
  # --show-progress keeps the bar while -q silences wget's other chatter.
  fetch_file() { wget -q --https-only --max-redirect=3 --show-progress "$1" -O "$2"; }
else
  echo "Error: curl or wget is required"
  exit 1
fi

if command -v sha256sum >/dev/null 2>&1; then
  digest_of() { sha256sum "$1" | awk '{print $1}'; }
elif command -v shasum >/dev/null 2>&1; then
  digest_of() { shasum -a 256 "$1" | awk '{print $1}'; }
else
  echo "Error: sha256sum or shasum is required to verify the download"
  exit 1
fi

WORK="$(mktemp -d)"
trap 'rm -rf "${WORK}"' EXIT

# The checks a cast already on the machine holds an update to. The two
# functions are releaseTrust.ts's own text, compared by installerTerminal.test.ts.
b64decode() { base64 -d 2>/dev/null || base64 -D; }

# Is DIR/latest.json signed by a pinned key, per DIR/latest.json.sig? Needs an
# openssl that speaks Ed25519 (OpenSSL 3; macOS's LibreSSL does not).
manifest_signed() {
  for ENTRY in 'cli-release-2026=4f1kzY89/uJGGB+hvoONtVag56qy1gOkVxhMzLdEc5M='; do
    KEY_ID="$(printf '%s' "$ENTRY" | cut -d= -f1)"; KEY_B64="$(printf '%s' "$ENTRY" | cut -d= -f2-)"
    SIG_B64="$(tr -d ' \t\r\n' < "$1/latest.json.sig" | tr '}' '\n' | grep -F "\"keyId\":\"$KEY_ID\"" | sed -n 's|.*"sig":"\([A-Za-z0-9+/=]*\)".*|\1|p' | head -n 1)"
    [ -n "$SIG_B64" ] || continue
    printf '%s' "$SIG_B64" | b64decode > "$1/sig.bin" 2>/dev/null || continue
    # The DER prefix of an Ed25519 public key, then its 32 raw bytes.
    { printf '\060\052\060\005\006\003\053\145\160\003\041\000'; printf '%s' "$KEY_B64" | b64decode; } > "$1/key.der" 2>/dev/null || continue
    openssl pkeyutl -verify -pubin -keyform DER -inkey "$1/key.der" -rawin -in "$1/latest.json" -sigfile "$1/sig.bin" >/dev/null 2>&1 && return 0
  done
  return 1
}

not_older_than() {
  printf '%s' "$1" | grep -Eq '^[0-9]+(\.[0-9]+)*$' || return 1
  awk -v a="$1" -v b="$2" 'BEGIN { n = split(a, x, "."); m = split(b, y, "."); k = n > m ? n : m; for (i = 1; i <= k; i++) { p = x[i] + 0; q = y[i] + 0; if (p > q) exit 0; if (p < q) exit 1 } exit 0 }'
}

# Is the file a valid darwin binary signed by our Apple team?
team_signed() {
  codesign --verify --strict -R '=anchor apple generic and identifier "sh.codecast.cli" and certificate leaf[subject.OU] = "WRG9THCK9Q"' -- "$1" >/dev/null 2>&1
}

# Whether this machine can check the release key's signature.
case "$(openssl version 2>/dev/null)" in
  "OpenSSL "[3-9]*|"OpenSSL "[1-9][0-9]*) CAN_VERIFY=1 ;;
  *) CAN_VERIFY="" ;;
esac

if [ "${PLATFORM}" = linux ] && [ -z "${CAN_VERIFY}" ]; then
  echo "Error: install OpenSSL 3 or newer to verify the release signature on Linux, then run the installer again."
  exit 1
fi

# The release manifest names the exact binary for this platform and its
# SHA-256. The installer takes the binary only from the release host and
# refuses to install bytes whose digest does not match, so a wrong or altered
# download never lands in PATH. The release key signs the manifest's exact
# bytes, which are kept in a file for that.
echo "Reading release manifest..."
TRY=1
while :; do
  fetch_text "${DOWNLOAD_HOST}/latest.json" > "${WORK}/latest.json" || {
    echo "Error: could not read ${DOWNLOAD_HOST}/latest.json"
    exit 1
  }
  [ -n "${CAN_VERIFY}" ] || break
  if fetch_text "${DOWNLOAD_HOST}/latest.json.sig" > "${WORK}/latest.json.sig" && manifest_signed "${WORK}"; then
    echo "Verified the release signature."
    break
  fi
  # A release publishes the two files one after the other, so look again.
  if [ "${TRY}" -ge 3 ]; then
    echo "Error: the release manifest carries no valid signature by codecast's release key; refusing to install"
    exit 1
  fi
  TRY=$((TRY + 1))
  sleep "${CAST_INSTALLER_RETRY_SECONDS:-5}"
done
MANIFEST="$(cat "${WORK}/latest.json")"
# Compact the JSON (no field of interest contains whitespace), cut this
# platform's entry, then read its url and sha256 whatever their order.
ENTRY="$(printf '%s' "${MANIFEST}" | tr -d ' \n\r\t' | sed -n "s/.*\"${PLATFORM_KEY}\":{\([^}]*\)}.*/\1/p")"
DOWNLOAD_URL="$(printf '%s' "${ENTRY}" | sed -n 's/.*"url":"\([^"]*\)".*/\1/p')"
EXPECTED_SHA="$(printf '%s' "${ENTRY}" | sed -n 's/.*"sha256":"\([^"]*\)".*/\1/p' | tr 'A-F' 'a-f')"
RELEASE_VERSION="$(printf '%s' "${MANIFEST}" | tr -d ' \n\r\t' | sed -n 's/.*"version":"\([^"]*\)".*/\1/p')"

if [ -z "${ENTRY}" ]; then
  echo "Error: manifest has no binary for ${PLATFORM_KEY}; refusing to install"
  exit 1
fi
case "${DOWNLOAD_URL}" in
  "${DOWNLOAD_HOST}"/*) ;;
  *)
    echo "Error: manifest names a binary outside ${DOWNLOAD_HOST}; refusing to install"
    exit 1
    ;;
esac
if printf '%s' "${DOWNLOAD_URL}" | LC_ALL=C grep -q '[^A-Za-z0-9._~/:-]'; then
  echo "Error: manifest binary URL contains characters the installer does not accept; refusing to install"
  exit 1
fi
if ! printf '%s' "${EXPECTED_SHA}" | LC_ALL=C grep -Eq '^[0-9a-f]{64}$'; then
  echo "Error: manifest has no SHA-256 for ${PLATFORM_KEY}; refusing to install"
  exit 1
fi

# Never put an older cast over a newer one: an old manifest keeps its signature.
INSTALLED_VERSION=""
if [ -x "${INSTALL_DIR}/codecast" ]; then
  INSTALLED_VERSION="$(CODECAST_NO_AUTO_UPDATE=1 "${INSTALL_DIR}/codecast" --version 2>/dev/null </dev/null | tail -n 1 | tr -d ' \r')" || true
fi
if printf '%s' "${INSTALLED_VERSION}" | grep -Eq '^[0-9]+(\.[0-9]+)+$' && ! not_older_than "${RELEASE_VERSION}" "${INSTALLED_VERSION}"; then
  echo "Error: the release manifest names v${RELEASE_VERSION}, older than the installed v${INSTALLED_VERSION}; refusing to install"
  exit 1
fi

mkdir -p "${INSTALL_DIR}"

echo "Downloading cast${RELEASE_VERSION:+ v${RELEASE_VERSION}}..."
TEMP_FILE="${WORK}/codecast"
fetch_file "${DOWNLOAD_URL}" "${TEMP_FILE}"

ACTUAL_SHA="$(digest_of "${TEMP_FILE}")"
if [ "${ACTUAL_SHA}" != "${EXPECTED_SHA}" ]; then
  rm -f "${TEMP_FILE}"
  echo "Error: downloaded binary does not match the release manifest (expected ${EXPECTED_SHA}, got ${ACTUAL_SHA}); refusing to install"
  exit 1
fi
echo "Verified SHA-256."
# Every Mac can check Apple's signature, also where its openssl cannot check the
# manifest's.
if [ "${PLATFORM}" = "darwin" ]; then
  if ! team_signed "${TEMP_FILE}"; then
    echo "Error: the downloaded binary is not signed by codecast's Apple team; refusing to install"
    exit 1
  fi
  echo "Verified the Apple signature."
  # On stock Macs the manifest is unverified. Only the signed CLI can say
  # which version we downloaded. Check it before touching the daemon.
  chmod +x "${TEMP_FILE}"
  if ! BINARY_VERSION="$(CODECAST_NO_AUTO_UPDATE=1 "${TEMP_FILE}" --version </dev/null 2>/dev/null)" ||
     [ "${BINARY_VERSION}" != "${RELEASE_VERSION}" ] ||
     ! not_older_than "${BINARY_VERSION}" 0; then
    echo "Error: signed CLI version does not match the release manifest; refusing to install"
    exit 1
  fi
fi

# Stop running daemon before replacing binary
PID_FILE="${HOME}/.codecast/daemon.pid"
if [ -f "${PID_FILE}" ]; then
  OLD_PID=$(cat "${PID_FILE}" 2>/dev/null)
  if [ -n "${OLD_PID}" ] && kill -0 "${OLD_PID}" 2>/dev/null; then
    echo "Stopping running daemon (PID: ${OLD_PID})..."
    kill "${OLD_PID}" 2>/dev/null || true
    sleep 1
  fi
fi

echo "Installing to ${INSTALL_DIR}/codecast..."
mv "${TEMP_FILE}" "${INSTALL_DIR}/codecast"
chmod +x "${INSTALL_DIR}/codecast"
ln -sf "${INSTALL_DIR}/codecast" "${INSTALL_DIR}/cast"

# Append a PATH line to a shell profile, idempotently. Sets CONFIGURED_PROFILE on
# success. An unwritable profile (e.g. root-owned ~/.zshrc on EC2 Mac hosts) must
# not abort the install under set -e — record it in PROFILE_SKIPPED instead so the
# wrap-up prints manual instructions.
add_to_path() {
  profile="$1"
  line="$2"
  # Only touch a profile whose parent directory exists (so we don't create stray dirs)
  [ -d "$(dirname "${profile}")" ] || return 0
  # Skip if this profile already references the install dir
  if [ -f "${profile}" ] && grep -qs '\.local/bin' "${profile}"; then
    return 0
  fi
  # 2>/dev/null before >> : redirections apply left to right, so the shell's own
  # "Permission denied" message for a failed append lands in /dev/null, not the terminal
  if printf '\n# Added by codecast installer\n%s\n' "${line}" 2>/dev/null >> "${profile}"; then
    echo "  Added ${INSTALL_DIR} to PATH in ${profile}"
    CONFIGURED_PROFILE="${profile}"
  else
    echo "  Skipped ${profile} (not writable)"
    PROFILE_SKIPPED="${profile}"
    PROFILE_SKIPPED_LINE="${line}"
  fi
}

CONFIGURED_PROFILE=""
PROFILE_SKIPPED=""
PROFILE_SKIPPED_LINE=""
case ":${PATH}:" in
  *":${INSTALL_DIR}:"*)
    : # already on PATH, nothing to do
    ;;
  *)
    echo ""
    echo "Adding ${INSTALL_DIR} to your PATH..."
    POSIX_LINE="export PATH=\"\$HOME/.local/bin:\$PATH\""
    case "$(basename "${SHELL:-/bin/sh}")" in
      zsh)
        add_to_path "${ZDOTDIR:-$HOME}/.zshrc" "${POSIX_LINE}"
        ;;
      bash)
        add_to_path "${HOME}/.bashrc" "${POSIX_LINE}"
        if [ -f "${HOME}/.bash_profile" ]; then
          add_to_path "${HOME}/.bash_profile" "${POSIX_LINE}"
        else
          add_to_path "${HOME}/.profile" "${POSIX_LINE}"
        fi
        ;;
      fish)
        add_to_path "${HOME}/.config/fish/config.fish" "fish_add_path \"\$HOME/.local/bin\""
        ;;
      *)
        add_to_path "${HOME}/.profile" "${POSIX_LINE}"
        ;;
    esac
    # Make cast usable for the rest of THIS script run (does not affect the parent shell)
    export PATH="${INSTALL_DIR}:${PATH}"
    ;;
esac

# A command under WINDOWS_MOUNT is a Windows program seen from WSL, which appends the
# Windows PATH to its own. It is never ours to delete: name it and say how to
# remove it from Windows instead.
warn_windows_shadow() {
  echo ""
  echo "Warning: Windows has its own cast in ${1%/*}."
  echo "A WSL shell that has not picked up ~/.local/bin (one opened before this"
  echo "install, or 'wsl -- cast') runs that Windows copy instead of this one."
  if grep -qs '@codecast-sh/cli' "${1}"; then
    echo "It is the npm package, which does not work on Windows. In PowerShell, run:"
    echo "  npm uninstall -g @codecast-sh/cli"
  else
    echo "Remove it from Windows, or open a new WSL terminal before using cast."
  fi
  echo ""
}

# Check for stale installs that might shadow the new binary: the PATH a new
# shell gets (the profile line puts INSTALL_DIR first), and the PATH this
# install started with, which is what a shell that never reads the profile
# still searches.
for CMD_NAME in codecast cast; do
  for SEARCH_PATH in "${PATH}" "${ORIGINAL_PATH}"; do
    RESOLVED="$(PATH="${SEARCH_PATH}" command -v ${CMD_NAME} 2>/dev/null || true)"
    [ -n "${RESOLVED}" ] || continue
    [ "${RESOLVED}" -ef "${INSTALL_DIR}/codecast" ] && continue
    case "${RESOLVED}" in
      "${WINDOWS_MOUNT}"/*)
        # npm writes both names into one folder: one warning per folder.
        [ "${RESOLVED%/*}" = "${WARNED_WINDOWS:-}" ] && continue
        WARNED_WINDOWS="${RESOLVED%/*}"
        warn_windows_shadow "${RESOLVED}"
        ;;
      *)
        # Only a copy that beats INSTALL_DIR in a new shell is stale.
        [ "${SEARCH_PATH}" = "${PATH}" ] || continue
        echo "Warning: found another ${CMD_NAME} at ${RESOLVED}"
        echo "Removing stale install to avoid conflicts..."
        rm -f "${RESOLVED}" 2>/dev/null || echo "  Could not remove ${RESOLVED} (permission denied). Please remove it manually."
        ;;
    esac
  done
done

if ! command -v cast >/dev/null 2>&1 && ! command -v codecast >/dev/null 2>&1; then
  echo "Error: cast command not found after installation"
  echo "Try running: export PATH=\"\${HOME}/.local/bin:\${PATH}\""
  exit 1
fi

echo "cast installed successfully! (also available as codecast)"
echo ""

if [ -n "${CONFIGURED_PROFILE}" ]; then
  echo "PATH updated in ${CONFIGURED_PROFILE}."
  echo "To use 'cast' in this shell right now, run:"
  echo "  source \"${CONFIGURED_PROFILE}\""
  echo "Otherwise just open a new terminal."
  echo ""
elif [ -n "${PROFILE_SKIPPED}" ]; then
  echo "PATH not updated: ${PROFILE_SKIPPED} is not writable by you."
  echo "Fix its ownership (sudo chown \"\$(whoami)\" \"${PROFILE_SKIPPED}\") or add this"
  echo "line to your shell profile yourself:"
  echo "  ${PROFILE_SKIPPED_LINE}"
  echo ""
fi

INSTALL_TTY=""
exec 3<&1
for INSTALL_FD in 0 3 2; do
  INSTALL_TTY_CANDIDATE="$(tty <&"${INSTALL_FD}" 2>/dev/null)" || continue
  case "${INSTALL_TTY_CANDIDATE}" in
    /dev/tty) continue ;;
    /dev/*)
      if ( : < "${INSTALL_TTY_CANDIDATE}" ) 2>/dev/null; then
        INSTALL_TTY="${INSTALL_TTY_CANDIDATE}"
        break
      fi
      ;;
  esac
done
exec 3<&-

if [ -n "${TOKEN}" ]; then
  echo "Linking device..."
  if [ -n "${INSTALL_TTY}" ]; then
    "${INSTALL_DIR}/codecast" login "${TOKEN}" < "${INSTALL_TTY}"
  else
    "${INSTALL_DIR}/codecast" login "${TOKEN}" < /dev/null
  fi
else
  if [ -f "${HOME}/.codecast/config.json" ]; then
    # Already authenticated (fresh install or update) — make sure the daemon runs
    echo "Existing login found. Starting daemon..."
    "${INSTALL_DIR}/codecast" start 2>/dev/null || true
  elif [ -n "${INSTALL_TTY}" ]; then
    echo "Next: sign in to link this machine (opens your browser)."
    echo ""
    if ! "${INSTALL_DIR}/codecast" auth < "${INSTALL_TTY}"; then
      echo ""
      echo "Sign-in did not complete. Run 'cast auth' anytime to finish setup."
    fi
  else
    # Headless/CI install with no terminal to prompt from
    echo "Run 'cast auth' to authenticate and start syncing."
  fi
fi
