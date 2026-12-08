#!/usr/bin/env bash
# Fails when a packaged desktop app carries native code built for the wrong CPU.
#
#   scripts/release/check-native-arch.sh <app-dir> <x64|arm64> [mac|win|linux]
#
# <app-dir> is the unpacked app: Gora.app (macOS), the win-unpacked folder, or linux-unpacked. Every Mach-O, PE and ELF
# file in it (the .node addons, dylibs, helper executables, bundled binaries) must be built for the arch of the
# installer. Files that sit in a folder named after the OTHER arch are alternates the package ships on purpose
# (node-pty/prebuilds/darwin-arm64, claude-agent-sdk/vendor/ripgrep/arm64-darwin) and are never loaded on this arch.
# A universal (fat) Mach-O that contains this arch passes: it runs natively here. Verified with real arm64/x86_64 Mach-O files.
# It also insists that the modules the app cannot start without were found and checked. Needs `file`; uses nothing else.
#
# Why: the 0.0.114 Intel Mac build was packaged on an Apple Silicon runner and shipped arm64 better_sqlite3.node
# ("incompatible architecture (have arm64, need x86_64)").
set -euo pipefail

dir="${1:-}"; arch="${2:-}"; os="${3:-}"
[ -d "$dir" ] && { [ "$arch" = x64 ] || [ "$arch" = arm64 ]; } || { echo "usage: $0 <app-dir> <x64|arm64> [mac|win|linux]" >&2; exit 2; }
if [ -z "$os" ]; then
  case "$(uname -s)" in Darwin) os=mac ;; Linux) os=linux ;; *) os=win ;; esac
  [ -d "$dir/Contents" ] && os=mac
fi
command -v file >/dev/null || { echo "the 'file' command is required" >&2; exit 2; }

if [ "$arch" = x64 ]; then
  want='x86[-_]64|x86_64h|i386:x86-64|AMD64'; other='arm64|aarch64'
  # 32-bit x86 Windows helpers (Intel 80386) run on x64 Windows; they are not a wrong-CPU file there.
  [ "$os" = win ] && want="$want|Intel 80386|Intel i386"
else
  want='arm64|aarch64|ARM64'; other='x64|x86[-_]64|amd64'
fi

checked=0; bad=0; skipped=0; required_found=""
while IFS= read -r -d '' f; do
  desc="$(file -b "$f")"
  case "$desc" in
    *Mach-O*|*"PE32"*|*"ELF "*) ;;
    *) continue ;;
  esac
  rel="${f#"$dir"/}"
  if printf '%s' "$desc" | grep -Eqi -- "$want"; then
    checked=$((checked + 1))
    case "$rel" in *better_sqlite3.node) required_found="$required_found sqlite" ;; *node-pty*pty.node|*node-pty*/pty.node) required_found="$required_found pty" ;; esac
    continue
  fi
  # a different CPU: fine only when a FOLDER on its path says it is the other arch's copy (darwin-arm64, arm64-darwin,
  # win32-arm64 ...). The file's own name never counts, so a stray foo-arm64.node cannot hide.
  if printf '%s' "$(dirname "$rel")" | grep -Eqi -- "(^|[/_.-])($other)([/_.-]|$)"; then skipped=$((skipped + 1)); continue; fi
  echo "WRONG ARCH (need $arch): $rel -> $desc" >&2
  bad=$((bad + 1))
done < <(find "$dir" -type f \( -name '*.node' -o -name '*.dylib' -o -name '*.so' -o -name '*.so.*' -o -name '*.dll' -o -name '*.exe' -o -perm -100 \) -print0)

echo "native code check ($os $arch): $checked match, $skipped other-arch alternates ignored, $bad wrong"
missing=""
case "$required_found" in *sqlite*) ;; *) missing="$missing better_sqlite3.node" ;; esac
case "$required_found" in *pty*) ;; *) missing="$missing node-pty/pty.node" ;; esac
if [ -n "$missing" ]; then echo "required native modules not found for $arch in the package:$missing" >&2; exit 1; fi
[ "$bad" -eq 0 ] || { echo "FAILED: $bad native file(s) are not $arch" >&2; exit 1; }
