#!/usr/bin/env bash
# Build the ffmpeg program for the Intel Mac app from the pinned sources in sources.txt:
#
#   build.sh OUT_DIR
#
# The Intel Mac program in imageio-ffmpeg 0.6.0 says "nonfree and unredistributable", so it cannot
# ship. This one is GPL 2 or later: x264 for export, drawtext for captions, zimg for HDR video,
# dav1d for AV1, and macOS's own TLS, camera, screen and hardware video support.
#
# OUT_DIR gets ffmpeg, ffmpeg-build.txt, licences/ and the complete source it was built from
# (ffmpeg-<version>-macos-x64-source.tar.gz), which the release publishes next to the app.
# The same archive builds the same program: unpack it and run packaging/ffmpeg/build.sh there.
#
# Needs an Intel Mac with Xcode command line tools, meson, ninja, nasm, pkgconf, autoconf,
# automake and libtool. Only these tools may come from Homebrew, never a library.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
OUT="$(mkdir -p "${1:?usage: build.sh OUT_DIR}" && cd "$1" && pwd)"
[ "$(uname -s) $(uname -m)" = "Darwin x86_64" ] || { echo "this build is for Intel Macs" >&2; exit 1; }

WORK="$(mktemp -d)"
PREFIX="$WORK/prefix"
TREE="$WORK/vizorplay-ffmpeg-source"
SRC="$TREE/sources"
JOBS="$(sysctl -n hw.ncpu)"
NAMES="$(grep -vE '^\s*(#|$)' "$HERE/sources.txt" | awk '{print $1}')"
VERSION="$(awk '$1 == "ffmpeg" {sub(/^n/, "", $3); print $3}' "$HERE/sources.txt")"
mkdir -p "$PREFIX/lib/pkgconfig" "$SRC" "$TREE/packaging/libmpv"

# Git must not tidy up in the background while its folders are removed below.
export GIT_CONFIG_COUNT=2 GIT_CONFIG_KEY_0=gc.auto GIT_CONFIG_VALUE_0=0 GIT_CONFIG_KEY_1=maintenance.auto GIT_CONFIG_VALUE_1=false
# The source archive is packed before anything is built in it.
cp -R "$HERE" "$TREE/packaging/ffmpeg"
cp "$ROOT/packaging/libmpv/fetch.sh" "$TREE/packaging/libmpv/"
for name in $NAMES; do
  if [ -d "$ROOT/sources/$name" ]; then
    cp -R "$ROOT/sources/$name" "$SRC/$name"  # building from that archive: nothing to download
  else
    SOURCES="$HERE/sources.txt" bash "$ROOT/packaging/libmpv/fetch.sh" "$name" "$SRC/$name"
    find "$SRC/$name" -name .git -prune -exec rm -rf {} +
  fi
done
if find "$SRC" -name .git | grep .; then echo "git files were left in the sources (above)" >&2; exit 1; fi
ARCHIVE="$OUT/ffmpeg-$VERSION-macos-x64-source.tar.gz"
tar -czf "$ARCHIVE" -C "$WORK" "$(basename "$TREE")"

export MACOSX_DEPLOYMENT_TARGET="${MACOSX_DEPLOYMENT_TARGET:-12.0}"
export CFLAGS="-mmacosx-version-min=$MACOSX_DEPLOYMENT_TARGET -O2"
export CXXFLAGS="$CFLAGS"
export LDFLAGS="-mmacosx-version-min=$MACOSX_DEPLOYMENT_TARGET"
# Only libraries built here are found by pkg-config.
export PKG_CONFIG_LIBDIR="$PREFIX/lib/pkgconfig"
unset PKG_CONFIG_PATH

meson_build() { # name, then meson options
  local name="$1"; shift
  meson setup "$SRC/$name/build" "$SRC/$name" --prefix="$PREFIX" --libdir=lib --buildtype=release \
    -Ddefault_library=static -Db_ndebug=true "$@"
  meson install -C "$SRC/$name/build" --quiet
}

meson_build freetype \
  -Dbrotli=disabled -Dbzip2=disabled -Dharfbuzz=disabled -Dpng=disabled -Dzlib=internal -Dtests=disabled

meson_build harfbuzz \
  -Dfreetype=enabled -Dglib=disabled -Dgobject=disabled -Dcairo=disabled -Dchafa=disabled \
  -Dicu=disabled -Dgraphite=disabled -Dgraphite2=disabled -Dcoretext=disabled -Dgdi=disabled \
  -Ddirectwrite=disabled -Dpng=disabled -Dzlib=disabled -Dtests=disabled -Dintrospection=disabled \
  -Ddocs=disabled -Dutilities=disabled -Dbenchmark=disabled -Dsubset=disabled -Draster=disabled \
  -Dvector=disabled -Dgpu=disabled -Dwasm=disabled

meson_build dav1d -Denable_tools=false -Denable_tests=false -Denable_examples=false

(
  cd "$SRC/zimg"
  ./autogen.sh
  ./configure --prefix="$PREFIX" --disable-shared --enable-static --with-pic
  make -j"$JOBS"
  make install
)
(
  cd "$SRC/x264"
  ./configure --prefix="$PREFIX" --enable-static --enable-pic --disable-cli --disable-opencl \
    --extra-cflags="$CFLAGS" --extra-ldflags="$LDFLAGS"
  make -j"$JOBS"
  make install
)
# Autodetection is off so nothing from the build machine slips in.
# macOS's own iconv is named here: configure accepts --enable-iconv without linking it.
(
  cd "$SRC/ffmpeg"
  ./configure --prefix="$PREFIX" --cc=clang --arch=x86_64 --enable-static --disable-shared \
    --pkg-config-flags=--static --extra-cflags="$CFLAGS" --extra-ldflags="$LDFLAGS" --extra-libs="-lc++ -liconv" \
    --disable-autodetect --disable-doc --disable-ffplay --disable-ffprobe --enable-gpl \
    --enable-libx264 --enable-libdav1d --enable-libzimg --enable-libfreetype --enable-libharfbuzz \
    --enable-pthreads --enable-zlib --enable-bzlib --enable-iconv --enable-securetransport \
    --enable-videotoolbox --enable-audiotoolbox --enable-avfoundation --enable-coreimage --enable-appkit \
    || { tail -60 ffbuild/config.log; exit 1; }
  make -j"$JOBS"
)

cp "$SRC/ffmpeg/ffmpeg" "$OUT/ffmpeg"
strip "$OUT/ffmpeg"
# Nothing outside macOS itself may be linked.
if otool -L "$OUT/ffmpeg" | tail -n +2 | grep -vE "^\s+(/usr/lib/|/System/Library/)"; then
  echo "ffmpeg links libraries that are not part of macOS (above)" >&2
  exit 1
fi

{
  echo "ffmpeg $VERSION for Intel Macs, minimum macOS $MACOSX_DEPLOYMENT_TARGET, built by VizorPlay"
  echo "Complete source: $(basename "$ARCHIVE"), on the VizorPlay release page"
  grep -vE '^\s*(#|$)' "$HERE/sources.txt" | awk '{print "  " $1 " " $3 " (" $4 ")"}'
} > "$OUT/ffmpeg-build.txt"
# Every library's own licence. A library without one stops the build: it must not ship unlisted.
for name in $NAMES; do
  mkdir -p "$OUT/licences/$name"
  found=0
  for file in "$SRC/$name"/COPYING* "$SRC/$name"/LICENSE* "$SRC/$name"/docs/FTL.TXT; do
    if [ -f "$file" ]; then cp "$file" "$OUT/licences/$name/"; found=1; fi
  done
  [ "$found" = 1 ] || { echo "no licence file found in the $name source" >&2; exit 1; }
done
python3 "$HERE/check_ffmpeg.py" "$OUT/ffmpeg"
python3 "$HERE/check_features.py" "$OUT/ffmpeg"
cat "$OUT/ffmpeg-build.txt"
ls -l "$OUT"
