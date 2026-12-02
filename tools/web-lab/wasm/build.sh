set -e; export BINARYEN_CORES=1
T=${WP_TOOLCHAIN:-$(dirname "$(cygpath -m /)" | sed -E "s#^([A-Za-z]):#/\L\1#")} # the toolchain folder
export EM_CACHE=$T/web/wasm/emcache PATH=$PATH:/ucrt64/lib/emscripten
W=$T/web/wasm; S=$T/web/ref/ffmpeg
mode=${1:-simd}; mkdir -p $W/obj-$mode; cd $W/obj-$mode
F="-O3 -pthread"; [ $mode = simd ] && F="$F -msimd128 -mrelaxed-simd"; [ $mode = simd ] || F="$F"
if [ ! -f config.h ]; then
$S/configure --target-os=none --arch=wasm32 --enable-cross-compile --cc=emcc --cxx=em++ --ar=emar --ranlib=emranlib --nm=emnm --disable-everything --disable-programs --disable-doc --disable-avformat --disable-avfilter --disable-swscale --disable-swresample --disable-avdevice --disable-network --disable-autodetect --disable-debug --disable-stripping --enable-pthreads --enable-decoder=hevc --enable-parser=hevc --extra-cflags="$F" --extra-ldflags="$F" > cfg.log 2>&1 || { tail -20 ffbuild/config.log cfg.log; exit 1; }
grep -E "SIMD128|HAVE_THREADS|HAVE_PTHREADS|HAVE_INLINE_ASM|CONFIG_HEVC_DECODER " config.h || true
fi
make -j6 > mk.log 2>&1 || { grep -E "error|Error" mk.log | head; exit 1; }
emcc $F -I$S -I. $W/dec.c libavcodec/libavcodec.a libavutil/libavutil.a -o $W/ff-$mode.mjs -sMODULARIZE=1 -sEXPORT_ES6=1 -sENVIRONMENT=web,worker -sINITIAL_MEMORY=1610612736 -sPTHREAD_POOL_SIZE=8 -sEXPORTED_FUNCTIONS=_malloc,_free,_main -sEXPORTED_RUNTIME_METHODS=HEAPU8,HEAPU16,HEAP32,HEAPF64 -sSTACK_SIZE=1048576 -sDEFAULT_PTHREAD_STACK_SIZE=1048576
ls -la $W/ff-$mode.*
