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
    curl -fsSL "$1" -o "$2"
  elif command -v wget >/dev/null 2>&1; then
    wget -q "$1" -O "$2"
  else
    fail "Needs curl or wget."
  fi
}

fetch() {
  case $DOWNLOAD in
    http://* | https://*)
      get "$DOWNLOAD/$1" "$2" && return
      [ "$DOWNLOAD" = "$MIRROR" ] || fail "Could not download $DOWNLOAD/$1."
      # The latest GitHub release has the same files.
      say "Could not reach $MIRROR; trying GitHub."
      DOWNLOAD=https://github.com/WhiteTowerAI/ohmygame/releases/latest/download
      fetch "$1" "$2"
      ;;
    *) cp "$DOWNLOAD/$1" "$2" 2>/dev/null || fail "No $1 in $DOWNLOAD." ;;
  esac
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
    "$APPS/$APP/Contents/MacOS/omg" stop --no-start >/dev/null 2>&1 || true
  fi
  if [ -x "$DATA/bin/omg" ]; then
    "$DATA/bin/omg" stop --no-start >/dev/null 2>&1 || true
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

install_mac() {
  arch=$1
  name="omg-darwin-$arch"
  work=$(mktemp -d "${TMPDIR:-/tmp}/omg-install.XXXXXX")
  trap 'rm -rf "$work"' EXIT
  trap 'rm -rf "$work"; exit 1' INT TERM

  say "Downloading OhMyGame for macOS ($arch)..."
  fetch "$name.version" "$work/$name.version"
  version=$(tr -d ' \t\r\n' <"$work/$name.version")
  [ -n "$version" ] || fail "Empty $name.version."
  archive="OhMyGame-$version-$arch.app.tar.gz"
  fetch "$archive" "$work/$archive"
  fetch "$archive.sha256" "$work/$archive.sha256"
  expected=$(cut -d ' ' -f 1 <"$work/$archive.sha256")
  [ "$(sha256 "$work/$archive")" = "$expected" ] || fail "The download is damaged (its SHA-256 doesn't match). Nothing was changed."
  tar -xzf "$work/$archive" -C "$work"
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

install_linux() {
  arch=$1
  name="omg-linux-$arch"
  work=$(mktemp -d "${TMPDIR:-/tmp}/omg-install.XXXXXX")
  trap 'rm -rf "$work"' EXIT
  trap 'rm -rf "$work"; exit 1' INT TERM

  say "Downloading $name..."
  fetch "$name.tar.gz" "$work/$name.tar.gz"
  fetch "$name.tar.gz.sha256" "$work/$name.tar.gz.sha256"
  expected=$(cut -d ' ' -f 1 <"$work/$name.tar.gz.sha256")
  [ "$(sha256 "$work/$name.tar.gz")" = "$expected" ] || fail "The download is damaged (its SHA-256 doesn't match). Nothing was changed."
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
