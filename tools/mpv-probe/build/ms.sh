#!/bin/bash
# Run a command inside the portable MSYS2 UCRT64 environment, isolated from Git Bash.
# Lives in the toolchain folder (copy it there), next to msys64. Usage from Git Bash: ms.sh 'command'. The command starts in the MSYS2 home folder.
# Scripts inside find the toolchain folder with: dirname "$(cygpath -m /)"
T=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$T/tmp"
exec env -i SYSTEMROOT="$SYSTEMROOT" WINDIR="$WINDIR" SYSTEMDRIVE="$SYSTEMDRIVE" COMSPEC="$COMSPEC" \
  USERPROFILE="$USERPROFILE" APPDATA="$APPDATA" LOCALAPPDATA="$LOCALAPPDATA" CCACHE_DIR="$T/ccache" \
  TEMP="$(cygpath -w "$T/tmp")" TMP="$(cygpath -w "$T/tmp")" MSYSTEM=UCRT64 CHERE_INVOKING=1 \
  "$T/msys64/usr/bin/bash.exe" -lc "$1"
