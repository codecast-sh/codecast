#!/bin/bash
# Build the patched Convex backend for arm64 (production) and x86-64 (test instances).
#
# Run as root in a fresh Ubuntu 24.04 amd64 container or chroot, never on a
# host directly: it installs packages. Needs about 27 GB of memory and 20 GB
# of disk; 20 cores took 7 minutes for the first target. Output: /out/<arch>/.
set -euo pipefail
REV=157eb19fd30d085cdb5ec785fdb3574f84cabfda # the source of the image docker-compose.yml pins
HERE="$(cd "$(dirname "$0")" && pwd)"
export DEBIAN_FRONTEND=noninteractive PATH=/root/.cargo/bin:/usr/local/bin:$PATH

sed -i 's/^Types: deb$/Types: deb\nArchitectures: amd64/' /etc/apt/sources.list.d/ubuntu.sources
cat > /etc/apt/sources.list.d/arm64.sources <<'APT'
Types: deb
Architectures: arm64
URIs: http://ports.ubuntu.com/ubuntu-ports/
Suites: noble noble-updates noble-security
Components: main universe
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg
APT
dpkg --add-architecture arm64
apt-get update -qq
apt-get install -y -qq --no-install-recommends ca-certificates curl git patch xz-utils unzip build-essential pkg-config cmake clang libclang-dev libssl-dev libssl-dev:arm64 python3 crossbuild-essential-arm64

mkdir -p /convex && cd /convex
curl -sfL "https://codeload.github.com/get-convex/convex-backend/tar.gz/$REV" | tar xz --strip-components=1
for p in "$HERE"/patches/*.patch; do patch -p1 < "$p"; done
git init -q # the JS build asks git for the root

curl -sf "https://nodejs.org/dist/v$(cat .nvmrc)/node-v$(cat .nvmrc)-linux-x64.tar.xz" | tar xJ --strip-components=1 -C /usr/local
curl -sf https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain none
rustup toolchain install
rustup target add x86_64-unknown-linux-gnu aarch64-unknown-linux-gnu wasm32-wasip1
curl -sfL https://mise.run | MISE_VERSION=v2026.8.9 MISE_INSTALL_PATH=/usr/local/bin/mise sh
mise trust && mise install --locked protoc just
PROTOC=$(mise which protoc)
PATH=$(dirname "$(mise which just)"):$PATH
npm ci --prefix scripts/
just install-js

export PROTOC PATH VERGEN_GIT_SHA=$REV VERGEN_GIT_COMMIT_TIMESTAMP=2026-09-11T01:32:22Z
export CARGO_TARGET_AARCH64_UNKNOWN_LINUX_GNU_LINKER=aarch64-linux-gnu-gcc
export CC_aarch64_unknown_linux_gnu=aarch64-linux-gnu-gcc CXX_aarch64_unknown_linux_gnu=aarch64-linux-gnu-g++
export PKG_CONFIG_ALLOW_CROSS=1 PKG_CONFIG_PATH_aarch64_unknown_linux_gnu=/usr/lib/aarch64-linux-gnu/pkgconfig
build() {
  cargo build --release --target "$2" -p local_backend --bin convex-local-backend
  mkdir -p "/out/$1" && cp "target/$2/release/convex-local-backend" "/out/$1/"
}
build amd64 x86_64-unknown-linux-gnu
# jemalloc reads the page size of the machine it builds on, which a cross build
# cannot: 2^12 is the production host's 4 KiB.
JEMALLOC_SYS_WITH_LG_PAGE=12 build arm64 aarch64-unknown-linux-gnu
aarch64-linux-gnu-strip /out/arm64/convex-local-backend
