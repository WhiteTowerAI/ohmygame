#!/bin/sh
# Installs OhMyGame's `omg` for you alone, no admin rights, macOS or Linux:
#
#   curl -fsSL <where this file is>/install.sh | sh
#   curl -fsSL <where this file is>/install.sh | sh -s -- --uninstall
#
# The package (from `bun run package`) goes to ~/.local/share/omg, with `omg` and `ohmygame` linked in
# ~/.local/bin, and on macOS its desktop app (if built with --desktop) linked in ~/Applications. Uninstalling
# removes those and leaves your games and ~/.ohmygame alone.
#
# OMG_DOWNLOAD_URL  where omg-<os>-<arch>.tar.gz and its .sha256 are: a URL, or a folder on this computer;
#                   without it, OhMyGame's mirror, else the latest GitHub release
# OMG_INSTALL_DIR   instead of ~/.local/share/omg
# OMG_BIN_DIR       instead of ~/.local/bin
# OMG_APPS_DIR      instead of ~/Applications, for the desktop app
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

platform() {
  case $(uname -s) in
    Darwin) os=darwin ;;
    Linux) os=linux ;;
    *) fail "omg runs on macOS and Linux, not $(uname -s)." ;;
  esac
  case $(uname -m) in
    arm64 | aarch64) arch=arm64 ;;
    x86_64 | amd64) arch=x64 ;;
    *) fail "omg runs on arm64 and x64, not $(uname -m)." ;;
  esac
  echo "omg-$os-$arch"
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
  if [ -x "$DATA/bin/omg" ]; then
    "$DATA/bin/omg" stop --no-start >/dev/null 2>&1 || true
  fi
}

# Only links that point into this install are ours to replace or remove.
ours() {
  [ -L "$1" ] && [ "$(readlink "$1")" = "${2:-$DATA/bin/omg}" ]
}

uninstall() {
  if [ ! -d "$DATA" ]; then
    say "omg is not installed in $DATA."
    return
  fi
  stop_engine
  for name in omg ohmygame; do
    if ours "$BIN/$name"; then rm -f "$BIN/$name"; fi
  done
  if ours "$APPS/$APP" "$DATA/$APP"; then rm -f "$APPS/$APP"; fi
  rm -rf "$DATA"
  say "Removed omg. Your games, and its settings and sign-in in ~/.ohmygame, are still there."
}

install() {
  name=$(platform)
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
  mkdir -p "$(dirname "$DATA")" "$BIN"
  rm -rf "$DATA.old"
  if [ -e "$DATA" ]; then mv "$DATA" "$DATA.old"; fi
  mv "$work/$name" "$DATA"
  rm -rf "$DATA.old"

  for link in omg ohmygame; do
    if [ ! -e "$BIN/$link" ] && [ ! -L "$BIN/$link" ] || ours "$BIN/$link"; then
      ln -sf "$DATA/bin/omg" "$BIN/$link"
    else
      say "Left $BIN/$link alone: it is another program."
    fi
  done

  if [ -d "$DATA/$APP" ]; then
    mkdir -p "$APPS"
    if [ ! -e "$APPS/$APP" ] && [ ! -L "$APPS/$APP" ] || ours "$APPS/$APP" "$DATA/$APP"; then
      rm -f "$APPS/$APP"
      ln -s "$DATA/$APP" "$APPS/$APP"
      say "The desktop app is in $APPS."
    else
      say "Left $APPS/$APP alone: it is another copy."
    fi
  fi

  say "Installed $("$DATA/bin/omg" --version) in $DATA."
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

case ${1:-} in
  "") install ;;
  --uninstall) uninstall ;;
  -h | --help) sed -n '2,14p' "$0" 2>/dev/null | sed 's/^# \{0,1\}//' || say "install.sh [--uninstall]" ;;
  *) fail "Unknown option $1. Use --uninstall to remove omg." ;;
esac
