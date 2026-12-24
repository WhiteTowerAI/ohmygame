#!/bin/sh
# Installs OhMyGame's `omg` for you alone, no admin rights, macOS or Linux:
#
#   curl -fsSL <where this file is>/install.sh | sh
#   curl -fsSL <where this file is>/install.sh | sh -s -- --uninstall
#
# On Linux the package goes to ~/.local/share/omg, with `omg` and `ohmygame` linked in ~/.local/bin. On macOS the
# self-contained OhMyGame.app goes to ~/Applications (or OMG_APPS_DIR), with `omg` and `ohmygame` linked in ~/.local/bin.
# Uninstalling removes those and leaves your games and ~/.ohmygame alone.
#
# OMG_DOWNLOAD_URL  where the release files are: a URL, or a folder on this computer;
#                   without it, OhMyGame's mirror, else the latest GitHub release
# OMG_INSTALL_DIR   instead of ~/.local/share/omg (Linux, and legacy macOS cleanup)
# OMG_BIN_DIR       instead of ~/.local/bin
# OMG_APPS_DIR      instead of ~/Applications, for OhMyGame.app on macOS
set -eu

MIRROR=https://updates.ohmygame.ai/desktop/omg/latest
GITHUB=https://github.com/WhiteTowerAI/ohmygame/releases/latest/download
DOWNLOAD=${OMG_DOWNLOAD_URL:-$MIRROR}
DATA=${OMG_INSTALL_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/omg}
BIN=${OMG_BIN_DIR:-$HOME/.local/bin}
APP="OhMyGame.app"
APPS=${OMG_APPS_DIR:-$HOME/Applications}

say() { printf '%s\n' "$*"; }
fail() {
  printf 'omg install: %s\n' "$*" >&2
  exit 1
}

detect_os() {
  case $(uname -s) in
    Darwin) echo darwin ;;
    Linux) echo linux ;;
    *) fail "omg runs on macOS and Linux, not $(uname -s)." ;;
  esac
}

detect_arch() {
  case $(uname -m) in
    arm64 | aarch64) echo arm64 ;;
    x86_64 | amd64) echo x64 ;;
    *) fail "omg runs on arm64 and x64, not $(uname -m)." ;;
  esac
}

get() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --connect-timeout 15 --speed-time 30 --speed-limit 1 "$1" -o "$2"
  elif command -v wget >/dev/null 2>&1; then
    if wget --help 2>&1 | grep -q -- '--tries'; then
      wget -q --timeout=30 --tries=1 "$1" -O "$2"
    else
      wget -q -T 30 "$1" -O "$2"
    fi
  else
    fail "Needs curl or wget."
  fi
}

try_fetch() {
  case $1 in
    http://* | https://*) get "$1/$2" "$3" ;;
    *) cp "$1/$2" "$3" 2>/dev/null ;;
  esac
}

fetch_error() {
  case $1 in
    http://* | https://*) printf 'Could not download %s/%s.' "$1" "$2" ;;
    *) printf 'No %s in %s.' "$2" "$1" ;;
  esac
}

valid_version() {
  case $1 in
    "" | *..* | *[!0-9A-Za-z._-]*) return 1 ;;
  esac
}

verify_sha256() {
  expected=$(cut -d ' ' -f 1 <"$2" | tr -d '\r\n' | tr 'A-F' 'a-f')
  [ -n "$expected" ] && [ "$(sha256 "$1")" = "$expected" ]
}

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d ' ' -f 1
  else
    shasum -a 256 "$1" | cut -d ' ' -f 1
  fi
}

# An engine started from the copy being replaced or removed keeps its files open.
stop_engine() {
  if [ -x "$APPS/$APP/Contents/MacOS/omg" ]; then
    "$APPS/$APP/Contents/MacOS/omg" stop --no-start --maintenance >/dev/null 2>&1 || "$APPS/$APP/Contents/MacOS/omg" stop --no-start >/dev/null 2>&1 || true
  fi
  if [ -x "$DATA/bin/omg" ]; then
    "$DATA/bin/omg" stop --no-start --maintenance >/dev/null 2>&1 || "$DATA/bin/omg" stop --no-start >/dev/null 2>&1 || true
  fi
}

# Only links that point into our install are ours to replace or remove.
ours() {
  [ -L "$1" ] || return 1
  target=$(readlink "$1")
  if [ -n "${2:-}" ]; then
    [ "$target" = "$2" ]
  else
    [ "$target" = "$DATA/bin/omg" ] || [ "$target" = "$APPS/$APP/Contents/MacOS/omg" ]
  fi
}

# Only an OhMyGame app bundle (not an unrelated app of the same name) is ours to replace or remove.
our_app() {
  [ -d "$1" ] && [ ! -L "$1" ] && [ -f "$1/Contents/Info.plist" ] && grep -q 'ai\.ohmygame\.desktop' "$1/Contents/Info.plist"
}

link_cli() {
  cli=$1
  mkdir -p "$BIN"
  for link in omg ohmygame; do
    if [ ! -e "$BIN/$link" ] && [ ! -L "$BIN/$link" ] || ours "$BIN/$link"; then
      ln -sf "$cli" "$BIN/$link"
    else
      say "Left $BIN/$link alone: it is another program."
    fi
  done
}

path_hint() {
  case ":$PATH:" in
    *":$BIN:"*) say "Next: omg open" ;;
    *)
      case ${SHELL:-} in
        */fish) hint="fish_add_path $BIN" ;;
        */zsh) hint="echo 'export PATH=\"$BIN:\$PATH\"' >> ~/.zshrc" ;;
        *) hint="echo 'export PATH=\"$BIN:\$PATH\"' >> ~/.bashrc" ;;
      esac
      say "$BIN is not on your PATH. Add it, then open a new terminal:"
      say "  $hint"
      say "Next: omg open"
      ;;
  esac
}

uninstall() {
  removed=0
  stop_engine
  for name in omg ohmygame; do
    if ours "$BIN/$name"; then
      rm -f "$BIN/$name"
      removed=1
    fi
  done
  if ours "$APPS/$APP" "$DATA/$APP"; then
    rm -f "$APPS/$APP"
    removed=1
  elif our_app "$APPS/$APP"; then
    rm -rf "$APPS/$APP"
    removed=1
  fi
  if [ -d "$DATA" ]; then
    rm -rf "$DATA"
    removed=1
  fi
  if [ "$removed" = 0 ]; then
    say "omg is not installed in $DATA."
    return
  fi
  say "Removed omg. Your games, and its settings and sign-in in ~/.ohmygame, are still there."
}

fetch_mac_from() {
  src=$1
  arch=$2
  name=$3
  work=$4
  rm -f "$work/$name.version" "$work/archive.tar.gz" "$work/archive.tar.gz.sha256"
  if ! try_fetch "$src" "$name.version" "$work/$name.version"; then
    FETCH_ERR=$(fetch_error "$src" "$name.version")
    return 1
  fi
  version=$(tr -d ' \t\r\n' <"$work/$name.version")
  if ! valid_version "$version"; then
    FETCH_ERR="Invalid version in $name.version."
    return 1
  fi
  archive="OhMyGame-$version-$arch.app.tar.gz"
  if ! try_fetch "$src" "$archive" "$work/archive.tar.gz"; then
    FETCH_ERR=$(fetch_error "$src" "$archive")
    return 1
  fi
  if ! try_fetch "$src" "$archive.sha256" "$work/archive.tar.gz.sha256"; then
    FETCH_ERR=$(fetch_error "$src" "$archive.sha256")
    return 1
  fi
  if ! verify_sha256 "$work/archive.tar.gz" "$work/archive.tar.gz.sha256"; then
    FETCH_ERR="The download is damaged (its SHA-256 doesn't match). Nothing was changed."
    return 1
  fi
}

install_mac() {
  arch=$1
  name="omg-darwin-$arch"
  work=$(mktemp -d "${TMPDIR:-/tmp}/omg-install.XXXXXX")
  trap 'rm -rf "$work"' EXIT
  trap 'rm -rf "$work"; exit 1' INT TERM

  say "Downloading OhMyGame for macOS ($arch)..."
  if ! fetch_mac_from "$DOWNLOAD" "$arch" "$name" "$work"; then
    if [ -z "${OMG_DOWNLOAD_URL:-}" ] && [ "$DOWNLOAD" = "$MIRROR" ]; then
      # Re-fetch version, archive, and checksum together from GitHub so artifacts are never mixed across sources.
      say "Could not reach $MIRROR; trying GitHub."
      fetch_mac_from "$GITHUB" "$arch" "$name" "$work" || fail "$FETCH_ERR"
    else
      fail "$FETCH_ERR"
    fi
  fi
  tar -xzf "$work/archive.tar.gz" -C "$work"
  [ -x "$work/$APP/Contents/MacOS/omg" ] || fail "The download has no $APP/Contents/MacOS/omg. Nothing was changed."

  stop_engine
  mkdir -p "$APPS"
  if [ -L "$APPS/$APP" ]; then
    if ours "$APPS/$APP" "$DATA/$APP"; then
      rm -f "$APPS/$APP"
    else
      fail "Left $APPS/$APP alone: it is another copy."
    fi
  elif [ -e "$APPS/$APP" ] && ! our_app "$APPS/$APP"; then
    fail "Left $APPS/$APP alone: it is another copy."
  fi
  rm -rf "$APPS/$APP.old"
  if [ -e "$APPS/$APP" ]; then mv "$APPS/$APP" "$APPS/$APP.old"; fi
  mv "$work/$APP" "$APPS/$APP"
  rm -rf "$APPS/$APP.old"

  # Remove any previous archive-layout install migrated into the self-contained app bundle.
  if [ -d "$DATA" ] && [ -x "$DATA/bin/omg" ]; then rm -rf "$DATA"; fi

  link_cli "$APPS/$APP/Contents/MacOS/omg"
  say "The desktop app is in $APPS."
  say "Installed $("$APPS/$APP/Contents/MacOS/omg" --version) in $APPS/$APP."
  path_hint
}

fetch_linux_from() {
  src=$1
  name=$2
  work=$3
  rm -f "$work/$name.tar.gz" "$work/$name.tar.gz.sha256"
  if ! try_fetch "$src" "$name.tar.gz" "$work/$name.tar.gz"; then
    FETCH_ERR=$(fetch_error "$src" "$name.tar.gz")
    return 1
  fi
  if ! try_fetch "$src" "$name.tar.gz.sha256" "$work/$name.tar.gz.sha256"; then
    FETCH_ERR=$(fetch_error "$src" "$name.tar.gz.sha256")
    return 1
  fi
  if ! verify_sha256 "$work/$name.tar.gz" "$work/$name.tar.gz.sha256"; then
    FETCH_ERR="The download is damaged (its SHA-256 doesn't match). Nothing was changed."
    return 1
  fi
}

install_linux() {
  arch=$1
  name="omg-linux-$arch"
  work=$(mktemp -d "${TMPDIR:-/tmp}/omg-install.XXXXXX")
  trap 'rm -rf "$work"' EXIT
  trap 'rm -rf "$work"; exit 1' INT TERM

  say "Downloading $name..."
  if ! fetch_linux_from "$DOWNLOAD" "$name" "$work"; then
    if [ -z "${OMG_DOWNLOAD_URL:-}" ] && [ "$DOWNLOAD" = "$MIRROR" ]; then
      # Re-fetch archive and checksum together from GitHub so artifacts are never mixed across sources.
      say "Could not reach $MIRROR; trying GitHub."
      fetch_linux_from "$GITHUB" "$name" "$work" || fail "$FETCH_ERR"
    else
      fail "$FETCH_ERR"
    fi
  fi
  tar -xzf "$work/$name.tar.gz" -C "$work"
  [ -x "$work/$name/bin/omg" ] || fail "The download has no bin/omg. Nothing was changed."

  stop_engine
  mkdir -p "$(dirname "$DATA")"
  rm -rf "$DATA.old"
  if [ -e "$DATA" ]; then mv "$DATA" "$DATA.old"; fi
  mv "$work/$name" "$DATA"
  rm -rf "$DATA.old"

  link_cli "$DATA/bin/omg"
  say "Installed $("$DATA/bin/omg" --version) in $DATA."
  path_hint
}

install() {
  os=$(detect_os)
  arch=$(detect_arch)
  if [ "$os" = darwin ]; then
    install_mac "$arch"
  else
    install_linux "$arch"
  fi
}

case ${1:-} in
  "") install ;;
  --uninstall) uninstall ;;
  -h | --help) sed -n '2,15p' "$0" 2>/dev/null | sed 's/^# \{0,1\}//' || say "install.sh [--uninstall]" ;;
  *) fail "Unknown option $1. Use --uninstall to remove omg." ;;
esac
