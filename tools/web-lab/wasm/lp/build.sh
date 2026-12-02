set -e
T=${WP_TOOLCHAIN:-$(dirname "$(cygpath -m /)" | sed -E "s#^([A-Za-z]):#/\L\1#")} # the toolchain folder
export BINARYEN_CORES=1 EM_CACHE=$T/web/wasm/emcache PATH=$PATH:/ucrt64/lib/emscripten
S=$T/base/libplacebo/src; G=$(dirname $(find $T/obj -name config_internal.h | head -1)); cd $T/web/wasm/lp
emcc -O3 -msimd128 -D_GNU_SOURCE -DPL_HAVE_PTHREAD=1 -I$S/include -I$S -I$G -I$G/include -Iinc lp.c $S/tone_mapping.c $S/gamut_mapping.c $S/colorspace.c $S/common.c -o lp.mjs -sMODULARIZE=1 -sEXPORT_ES6=1 -sENVIRONMENT=web,worker,node -sINITIAL_MEMORY=67108864 -sEXPORTED_FUNCTIONS=_malloc,_free -sEXPORTED_RUNTIME_METHODS=HEAPF32 -sERROR_ON_UNDEFINED_SYMBOLS=0 --no-entry 2>&1 | grep -E "error|undefined" | head -20
ls -la
