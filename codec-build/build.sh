#!/usr/bin/env bash
# Build public/codecs/joraw.{js,wasm} from unmodified upstream LibRaw.
#
#   LIBRAW_SRC=/path/to/LibRaw EMSDK=/path/to/emsdk ./build.sh
#
# Unlike LibRaw-Wasm's compileLibraw.sh this skips autotools and lcms2 entirely
# (neither is available on Windows and neither is needed: the wrapper never
# calls dcraw_process). LibRaw's sources are compiled directly with emcc.

set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LIBRAW_SRC="${LIBRAW_SRC:?set LIBRAW_SRC to a LibRaw checkout}"
EMSDK="${EMSDK:?set EMSDK to an emsdk checkout}"
OUT_DIR="${OUT_DIR:-$HERE/../public/codecs}"
OBJ_DIR="${OBJ_DIR:-$HERE/obj}"

# Half of the available logical cores, per project convention.
CORES="$(node -e 'console.log(Math.max(1, Math.floor(require("os").cpus().length / 2)))')"

# shellcheck disable=SC1091
source "$EMSDK/emsdk_env.sh" >/dev/null 2>&1

# LibRaw throws C++ exceptions for every unsupported file, so exception support
# is mandatory rather than optional.
FLAGS=(
  -O3
  -std=c++17
  -fexceptions
  -I "$LIBRAW_SRC"
  -DNDEBUG
  -DLIBRAW_NOTHREADS
  -DUSE_ZLIB
  -sUSE_ZLIB=1
  -sUSE_LIBJPEG=1
)

mkdir -p "$OBJ_DIR" "$OUT_DIR"

echo "==> compiling LibRaw sources with $CORES jobs"
mapfile -t SOURCES < <(find "$LIBRAW_SRC/src" -name '*.cpp' | sort)
printf '%s\n' "${SOURCES[@]}" | xargs -P "$CORES" -I {} bash -c '
  src="$1"; shift
  obj="$OBJ_DIR/$(echo "${src#$LIBRAW_SRC/src/}" | tr "/" "_").o"
  if [ "$obj" -nt "$src" ]; then exit 0; fi
  em++ "$@" -c "$src" -o "$obj"
' _ {} "${FLAGS[@]}"

echo "==> archiving"
emar rcs "$OBJ_DIR/libraw.a" "$OBJ_DIR"/*.o

echo "==> linking joraw.js"
em++ \
  "${FLAGS[@]}" \
  --bind \
  -sMODULARIZE=1 \
  -sEXPORT_ES6=1 \
  -sALLOW_MEMORY_GROWTH=1 \
  -sMAXIMUM_MEMORY=4GB \
  -sINITIAL_MEMORY=64MB \
  -sENVIRONMENT=web,worker,node \
  -sEXPORT_NAME=createJoRaw \
  "$HERE/joraw_wrapper.cpp" \
  "$OBJ_DIR/libraw.a" \
  -o "$OUT_DIR/joraw.js"

echo "==> done"
ls -la "$OUT_DIR/joraw.js" "$OUT_DIR/joraw.wasm"
