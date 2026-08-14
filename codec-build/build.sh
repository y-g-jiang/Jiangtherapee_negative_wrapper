#!/usr/bin/env bash
# Build public/codecs/joraw.{js,wasm} from unmodified upstream LibRaw.
#
#   LIBRAW_SRC=/path/to/LibRaw EMSDK=/path/to/emsdk ./build.sh
#
# Unlike LibRaw-Wasm's compileLibraw.sh this skips autotools and lcms2 entirely
# (neither is available on Windows and neither is needed: the wrapper never
# calls dcraw_process). LibRaw's sources are compiled directly with emcc.
#
# Path handling note: under Git Bash the emsdk ships native em++.exe/emar.exe,
# which want Windows paths, while find/xargs want MSYS paths. Compilation runs
# from inside the LibRaw checkout so source paths stay relative and valid for
# both; only absolute output paths are converted with cygpath.

set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LIBRAW_SRC="${LIBRAW_SRC:?set LIBRAW_SRC to a LibRaw checkout}"
EMSDK="${EMSDK:?set EMSDK to an emsdk checkout}"
OUT_DIR="${OUT_DIR:-$HERE/../public/codecs}"
OBJ_DIR="${OBJ_DIR:-$HERE/obj}"

topath() { if command -v cygpath >/dev/null 2>&1; then cygpath "$1" "$2"; else echo "$2"; fi; }

mkdir -p "$OBJ_DIR" "$OUT_DIR"

EM_BIN="$(topath -u "$EMSDK")/upstream/emscripten"
export PATH="$EM_BIN:$PATH"
command -v em++ >/dev/null || { echo "em++ not found under $EM_BIN"; exit 1; }

OBJ_W="$(topath -w "$OBJ_DIR")"
OUT_W="$(topath -w "$OUT_DIR")"
WRAPPER_W="$(topath -w "$HERE/joraw_wrapper.cpp")"

# Half of the available logical cores, per project convention.
CORES="$(node -e 'console.log(Math.max(1, Math.floor(require("os").cpus().length / 2)))')"

# LibRaw throws C++ exceptions for every unsupported file, so exception support
# is mandatory rather than optional.
FLAGS=(
  -O3
  -std=c++17
  -fexceptions
  -I.
  -DNDEBUG
  -DLIBRAW_NOTHREADS
  -DUSE_ZLIB
  -sUSE_ZLIB=1
  -sUSE_LIBJPEG=1
)

cd "$(topath -u "$LIBRAW_SRC")"

echo "==> compiling LibRaw sources with $CORES jobs"
export OBJ_W
export OBJ_U="$(topath -u "$OBJ_DIR")"
# *_ph.cpp are LibRaw's placeholder implementations, used only in builds that
# leave out the real ones; upstream's Makefile.am lists neither. Compiling both
# gives duplicate symbols at link time.
find src -name '*.cpp' -not -name '*_ph.cpp' | sort | xargs -P "$CORES" -I {} bash -c '
  set -e
  src="$1"; shift
  name="$(echo "${src#src/}" | tr "/" "_").o"
  obj="$OBJ_W\\$name"
  # Skip sources already compiled by an earlier run of this script.
  if [ -f "$OBJ_U/$name" ] && [ "$OBJ_U/$name" -nt "$src" ]; then exit 0; fi
  em++ "$@" -c "$src" -o "$obj"
' _ {} "${FLAGS[@]}"

echo "==> archiving"
emar rcs "$OBJ_W\\libraw.a" "$OBJ_W"\\*.o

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
  ${EXTRA_FLAGS:-} \
  "$WRAPPER_W" \
  "$OBJ_W\\libraw.a" \
  -o "$OUT_W\\joraw.js"

echo "==> done"
ls -la "$OUT_DIR/joraw.js" "$OUT_DIR/joraw.wasm"
