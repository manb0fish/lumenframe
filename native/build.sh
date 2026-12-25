# Builds public/wasm/{hevc,h264,lut}.{mjs,wasm} inside the portable MSYS2 of the test toolchain (tools/mpv-probe):
#   <toolchain>/ms.sh 'bash <this repository>/native/build.sh'
# Needs Emscripten in MSYS2 UCRT64 and, in the toolchain folder, FFmpeg n9.1 at web/ref/ffmpeg and libplacebo 01097db3 at base/libplacebo.
# FFmpeg gets native/ffmpeg-wasm-simd.patch first (WebAssembly SIMD and faster parsing for the HEVC decoder), native/ffmpeg-wasm-mem.patch
# (memory: shared motion-field pools, 16x16 motion fields for finished pictures, two allocation sizes; and references left out on purpose
# on the way to a seek target, src/io/hevc-plan.ts) and native/ffmpeg-wasm-h264.patch (WebAssembly SIMD for 10-bit H.264); each applied
# once, git checkout undoes them. The two decoders are modules of their own:
# a file needs one of them. native/hevc-post.js: the thread pool grows on demand and the worker can wait for threads to return to it.
# WP_TOOLCHAIN: the toolchain folder (default: the folder that holds this MSYS2). WP_WASM_OUT: output folder (default public/wasm).
set -e
export BINARYEN_CORES=1 # wasm-opt hangs on some machines otherwise
T=${WP_TOOLCHAIN:-$(dirname "$(cygpath -m /)" | sed -E "s#^([A-Za-z]):#/\L\1#")}
W=$T/web/wasm
FF=$T/web/ref/ffmpeg          # FFmpeg n9.1
LP=$T/base/libplacebo/src     # libplacebo 01097db3
P=$(cd "$(dirname "$0")/.." && pwd)
OUT=${WP_WASM_OUT:-$P/public/wasm}
for x in simd mem h264; do git -C $FF apply --reverse --check $P/native/ffmpeg-wasm-$x.patch 2>/dev/null || git -C $FF apply $P/native/ffmpeg-wasm-$x.patch; done
export EM_CACHE=$W/emcache PATH=$PATH:/ucrt64/lib/emscripten
F="-O3 -pthread -msimd128 -mrelaxed-simd"
# Source paths end up in the binaries (assertions): map the local folders to neutral names.
MAP="-ffile-prefix-map=$(cygpath -m "$T")=/toolchain -ffile-prefix-map=$T=/toolchain -ffile-prefix-map=$(cygpath -m "$P")=/lumenframe -ffile-prefix-map=$P=/lumenframe"
# The heap grows by at most 16 MiB beyond what is asked for (Emscripten: 20%, up to 96 MiB). Grown pages count as the tab's
# memory before they are used, and the heap never shrinks: 4K at 8 threads held 37 MB unused, at 12 threads 75 (now 7 to 20).
# It starts at 32 MiB, what small videos need (480p at 12 threads: 34 MB). Stacks: decoding 4K and 1080p streams at 1 and 12
# threads passed Emscripten's stack checks (STACK_OVERFLOW_CHECK=2) with 24 KiB stacks; 256 KiB leaves ten times that
# (H.264: 27 clips with 64 KiB, 1 and 6 threads).
# decoder <hevc|h264> <object folder>: FFmpeg with that decoder only, and its module
decoder() {
  mkdir -p $2 $OUT
  cd $2
  if [ ! -f config.h ] || [ "$(cat cflags.txt 2>/dev/null)" != "$F $MAP" ]; then
    $FF/configure --target-os=none --arch=wasm32 --enable-cross-compile --cc=emcc --cxx=em++ --ar=emar --ranlib=emranlib --nm=emnm \
      --disable-everything --disable-programs --disable-doc --disable-avformat --disable-avfilter --disable-swscale --disable-swresample \
      --disable-avdevice --disable-network --disable-autodetect --disable-debug --disable-stripping --enable-pthreads \
      --enable-decoder=$1 --enable-parser=$1 --extra-cflags="$F $MAP" --extra-ldflags="$F"
    echo "$F $MAP" > cflags.txt
  fi
  make -j6 > mk.log 2>&1 || { grep -iE "error" mk.log | head; exit 1; }
  emcc $F $MAP -DCODEC=AV_CODEC_ID_${1^^} -I$FF -I. $P/native/hevc.c libavcodec/libavcodec.a libavutil/libavutil.a -o $OUT/$1.mjs \
    -sMODULARIZE=1 -sEXPORT_ES6=1 -sENVIRONMENT=web,worker -sINITIAL_MEMORY=33554432 -sALLOW_MEMORY_GROWTH=1 -sMAXIMUM_MEMORY=2147483648 \
    -Wno-pthreads-mem-growth -sPTHREAD_POOL_SIZE='Module["threads"]||8' -sEXPORTED_FUNCTIONS=_malloc,_free,_main \
    -sEXPORTED_RUNTIME_METHODS=HEAPU8,HEAPF32,HEAPF64,wasmMemory -sSTACK_SIZE=262144 -sDEFAULT_PTHREAD_STACK_SIZE=262144 -sMEMORY_GROWTH_GEOMETRIC_CAP=16777216 \
    --post-js $P/native/hevc-post.js
}
decoder hevc $W/obj-simd
decoder h264 $W/obj-h264
G=$(dirname $(find $T/obj -name config_internal.h | head -1))
# The gamut table, the most the LUT module holds, is 4.5 MiB (48 x 32 x 256 x 3 floats).
cd $W/lp
emcc -O3 -msimd128 $MAP -D_GNU_SOURCE -DPL_HAVE_PTHREAD=1 -I$LP/include -I$LP -I$G -I$G/include -Iinc $P/native/lut.c $LP/tone_mapping.c \
  $LP/gamut_mapping.c $LP/colorspace.c $LP/common.c -o $OUT/lut.mjs -sMODULARIZE=1 -sEXPORT_ES6=1 -sENVIRONMENT=web,worker,node \
  -sINITIAL_MEMORY=8388608 -sALLOW_MEMORY_GROWTH=1 -sEXPORTED_FUNCTIONS=_malloc,_free -sEXPORTED_RUNTIME_METHODS=HEAPF32 -sERROR_ON_UNDEFINED_SYMBOLS=0 --no-entry 2>&1 | grep -E "error" || true
ls -la $OUT
