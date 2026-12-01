#!/bin/sh
# Installs nowplayingd and the Sunbird plugin from the latest GitHub release.
#
#   curl -fsSL https://raw.githubusercontent.com/daotheone/sunbird-nowplaying/main/install.sh | sh
#
# Options after `sh -s --` go to `nowplayingd install`, e.g. `--plugin-dir DIR`, `--no-plugin`.
# NOWPLAYING_VERSION=0.1.0 picks a release other than the latest.
set -eu

repo="daotheone/sunbird-nowplaying"

die() {
  echo "install.sh: $*" >&2
  exit 1
}

[ "$(uname -s)" = "Linux" ] || die "Linux only for now: the daemon reads MPRIS, which is a Linux desktop interface."

case "$(uname -m)" in
  x86_64 | amd64) arch="x86_64" ;;
  aarch64 | arm64) arch="aarch64" ;;
  *) die "no build for $(uname -m) yet" ;;
esac

command -v curl >/dev/null 2>&1 || die "curl is needed"
command -v sha256sum >/dev/null 2>&1 || die "sha256sum is needed"

asset="nowplayingd-${arch}-unknown-linux-musl.tar.gz"
if [ -n "${NOWPLAYING_VERSION:-}" ]; then
  base="https://github.com/${repo}/releases/download/v${NOWPLAYING_VERSION#v}"
else
  base="https://github.com/${repo}/releases/latest/download"
fi

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

echo "Downloading ${asset}..."
curl -fsSL "${base}/${asset}" -o "${tmp}/${asset}" || die "couldn't download ${base}/${asset}"
curl -fsSL "${base}/${asset}.sha256" -o "${tmp}/${asset}.sha256" || die "couldn't download the checksum"
(cd "$tmp" && sha256sum -c "${asset}.sha256" >/dev/null) || die "the download doesn't match its checksum"

tar -xzf "${tmp}/${asset}" -C "$tmp" nowplayingd
"${tmp}/nowplayingd" install "$@"
