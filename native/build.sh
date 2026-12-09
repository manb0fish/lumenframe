# Builds public/wasm/{hevc,lut}.{mjs,wasm} inside the portable MSYS2 of the test toolchain (tools/mpv-probe):
#   <toolchain>/ms.sh 'bash <this repository>/native/build.sh'
# Needs Emscripten in MSYS2 UCRT64 and, in the toolchain folder, FFmpeg n9.1 at web/ref/ffmpeg and libplacebo 01097db3 at base/libplacebo.
# FFmpeg gets native/ffmpeg-wasm-simd.patch first (WebAssembly SIMD for the HEVC decoder; applied once, git checkout).
# WP_TOOLCHAIN: the toolchain folder (default: the folder that holds this MSYS2). WP_WASM_OUT: output folder (default public/wasm).
set -e
export BINARYEN_CORES=1 # wasm-opt hangs on some machines otherwise
T=${WP_TOOLCHAIN:-$(dirname "$(cygpath -m /)" | sed -E "s#^([A-Za-z]):#/\L\1#")}
W=$T/web/wasm
FF=$T/web/ref/ffmpeg          # FFmpeg n9.1
LP=$T/base/libplacebo/src     # libplacebo 01097db3
P=$(cd "$(dirname "$0")/.." && pwd)
OUT=${WP_WASM_OUT:-$P/public/wasm}
git -C $FF apply --reverse --check $P/native/ffmpeg-wasm-simd.patch 2>/dev/null || git -C $FF apply $P/native/ffmpeg-wasm-simd.patch
export EM_CACHE=$W/emcache PATH=$PATH:/ucrt64/lib/emscripten
F="-O3 -pthread -msimd128 -mrelaxed-simd"
# Source paths end up in the binaries (assertions): map the local folders to neutral names.
MAP="-ffile-prefix-map=$(cygpath -m "$T")=/toolchain -ffile-prefix-map=$T=/toolchain -ffile-prefix-map=$(cygpath -m "$P")=/lumenframe -ffile-prefix-map=$P=/lumenframe"
O=$W/obj-simd
mkdir -p $O $OUT
cd $O
if [ ! -f config.h ] || [ "$(cat cflags.txt 2>/dev/null)" != "$F $MAP" ]; then
  $FF/configure --target-os=none --arch=wasm32 --enable-cross-compile --cc=emcc --cxx=em++ --ar=emar --ranlib=emranlib --nm=emnm \
    --disable-everything --disable-programs --disable-doc --disable-avformat --disable-avfilter --disable-swscale --disable-swresample \
    --disable-avdevice --disable-network --disable-autodetect --disable-debug --disable-stripping --enable-pthreads \
    --enable-decoder=hevc --enable-parser=hevc --extra-cflags="$F $MAP" --extra-ldflags="$F"
  echo "$F $MAP" > cflags.txt
fi
make -j6 > mk.log 2>&1 || { grep -iE "error" mk.log | head; exit 1; }
emcc $F $MAP -I$FF -I. $P/native/hevc.c libavcodec/libavcodec.a libavutil/libavutil.a -o $OUT/hevc.mjs \
  -sMODULARIZE=1 -sEXPORT_ES6=1 -sENVIRONMENT=web,worker -sINITIAL_MEMORY=134217728 -sALLOW_MEMORY_GROWTH=1 -sMAXIMUM_MEMORY=2147483648 \
  -Wno-pthreads-mem-growth -sPTHREAD_POOL_SIZE='Module["threads"]||8' -sEXPORTED_FUNCTIONS=_malloc,_free,_main \
  -sEXPORTED_RUNTIME_METHODS=HEAPU8,HEAPF32,HEAPF64,wasmMemory -sSTACK_SIZE=1048576 -sDEFAULT_PTHREAD_STACK_SIZE=1048576
G=$(dirname $(find $T/obj -name config_internal.h | head -1))
cd $W/lp
emcc -O3 -msimd128 $MAP -D_GNU_SOURCE -DPL_HAVE_PTHREAD=1 -I$LP/include -I$LP -I$G -I$G/include -Iinc $P/native/lut.c $LP/tone_mapping.c \
  $LP/gamut_mapping.c $LP/colorspace.c $LP/common.c -o $OUT/lut.mjs -sMODULARIZE=1 -sEXPORT_ES6=1 -sENVIRONMENT=web,worker,node \
  -sINITIAL_MEMORY=33554432 -sEXPORTED_FUNCTIONS=_malloc,_free -sEXPORTED_RUNTIME_METHODS=HEAPF32 -sERROR_ON_UNDEFINED_SYMBOLS=0 --no-entry 2>&1 | grep -E "error" || true
ls -la $OUT
