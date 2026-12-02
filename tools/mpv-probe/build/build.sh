#!/bin/bash
# Usage (inside MSYS2 UCRT64): build.sh [baseline|probe]
# Builds libplacebo (static, so it never clashes with FFmpeg's libplacebo DLL) and mpv into out/<name>.
set -e
# The toolchain folder: WP_TOOLCHAIN, else the folder that holds this MSYS2.
R=${WP_TOOLCHAIN:-$(dirname "$(cygpath -m /)" | sed -E "s#^([A-Za-z]):#/\L\1#")}
export CCACHE_DIR=$(cygpath -m "$R/ccache")
N=${1:-probe}; B=$R/obj/$N; PFX=$R/prefix/$N
export PKG_CONFIG_PATH=$PFX/lib/pkgconfig
PLSRC=$R/libplacebo; MPVSRC=$R/mpv
[ "$N" = baseline ] && { PLSRC=$R/base/libplacebo; MPVSRC=$R/base/mpv; }
[ -f $B/pl/build.ninja ] || meson setup $B/pl $PLSRC --prefix=$PFX --libdir=lib --buildtype=release -Db_ndebug=true \
  -Ddefault_library=static -Ddemos=false -Dtests=false -Dvulkan=enabled -Dd3d11=enabled -Dopengl=enabled \
  -Dshaderc=enabled -Dlibdovi=enabled -Dlcms=enabled
ninja -C $B/pl install
sed -i 's/-lplacebo -lm/-lplacebo -lstdc++ -lm/' $PFX/lib/pkgconfig/libplacebo.pc
[ -f $B/mpv/build.ninja ] || meson setup $B/mpv $MPVSRC --buildtype=release -Dlibmpv=true \
  -Dlua=luajit -Dd3d11=enabled -Dvulkan=enabled -Dshaderc=enabled -Dspirv-cross=enabled -Dlcms2=enabled \
  -Djavascript=disabled -Dmanpage-build=disabled
ninja -C $B/mpv
