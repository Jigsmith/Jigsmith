#!/usr/bin/env sh
# Install the Pi Bolt release Jigsmith ships. This file is the only place its
# version and archive hashes are pinned: the Dockerfile builds the image with
# this script, and `make pi` installs the same release for local servers and
# tests (internal/pitest finds it there).
#
#   install-pi-bolt.sh             install into the per-version cache directory
#   install-pi-bolt.sh --to DIR    install into DIR, which must not exist yet
#   install-pi-bolt.sh --path      print that cache directory, installing nothing
#
# Pi Bolt 1.6.0 contains Pi 1.10.0. Update the version and both hashes together,
# then follow "Pi runtime compatibility" in docs/agent.md before committing. amd64 uses the baseline build so
# it does not require AVX2. Both builds have JIT off.
set -eu

version=1.6.0
sha256_amd64=33fed8b00ac3873043ae61c4f743e3fc5c4e9394324e1e283d377cedcde87bf8
sha256_arm64=a417657b95679aa54d923b97a1a9ac2829a8f04ffeda954c8f0f8abd5dd54fa7

# One directory per version, so checkouts that pin different releases coexist.
destination=${XDG_CACHE_HOME:-$HOME/.cache}/jigsmith/pi-bolt/$version

case "${1:-}" in
	'') ;;
	--path) echo "$destination"; exit ;;
	--to) destination=${2:?--to needs a directory} ;;
	*) echo "install-pi-bolt: unknown option $1" >&2; exit 2 ;;
esac

if [ -x "$destination/pi" ]; then
	echo "Pi Bolt $version is already installed in $destination"
	exit
fi

case "$(uname -s)-$(uname -m)" in
	Linux-x86_64) archive=pi-bolt-linux-x64-baseline sha256=$sha256_amd64 ;;
	Linux-aarch64) archive=pi-bolt-linux-arm64 sha256=$sha256_arm64 ;;
	*) echo "install-pi-bolt: no pinned build for $(uname -sm); set PI_BIN to a matching Pi" >&2; exit 1 ;;
esac

# Unpack beside the destination and rename, so an interrupted or concurrent
# install never leaves a partial release where others look for it.
mkdir -p "$(dirname -- "$destination")"
scratch=$(mktemp -d "$destination.XXXXXX")
trap 'rm -rf "$scratch"' EXIT
trap 'exit 1' HUP INT TERM

curl --fail --silent --show-error --location --retry 3 \
	"https://github.com/opensec-git/Pi-Bolt/releases/download/pi-bolt-v$version/$archive.tar.xz" \
	-o "$scratch/archive.tar.xz"
echo "$sha256  $scratch/archive.tar.xz" | sha256sum --check --strict --quiet
mkdir "$scratch/release"
tar -xJf "$scratch/archive.tar.xz" -C "$scratch/release" --strip-components=1

if ! mv -T "$scratch/release" "$destination" 2>/dev/null; then
	# Another install may have finished first; anything else is a failure.
	[ -x "$destination/pi" ] || { echo "install-pi-bolt: cannot install into $destination" >&2; exit 1; }
fi
echo "Installed Pi Bolt $version in $destination"
