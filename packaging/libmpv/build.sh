#!/usr/bin/env bash
# Build an LGPL libmpv for the app from the pinned sources in sources.txt:
#   macOS:   libmpv.2.dylib with every library linked in, needing only macOS itself.
#   Windows: libmpv-2.dll with every library linked in, plus the few DLLs it still needs
#            (shaderc, SPIRV-Cross and the MinGW runtime, all permissively licensed).
#
#   build.sh OUT_DIR
#
# macOS needs Xcode command line tools, meson, ninja, nasm and pkgconf (Homebrew is used for
# these tools only: pkg-config is pointed at the libraries built here, never Homebrew's).
# MACOSX_DEPLOYMENT_TARGET defaults to the app's: 14.0 on Apple Silicon, 12.0 on Intel.
# Windows runs in an MSYS2 UCRT64 shell with gcc, meson, ninja, nasm, pkgconf, shaderc and
# spirv-cross installed.
#
# FFmpeg is configured without --enable-gpl/--enable-nonfree and mpv with -Dgpl=false; both are
# checked (check_lgpl.py) and the build stops if either is not LGPL.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
OUT="$(mkdir -p "${1:?usage: build.sh OUT_DIR}" && cd "$1" && pwd)"
case "$(uname -s)" in
  Darwin) OS=macos ;;
  MINGW*|MSYS*) OS=windows ;;
  *) echo "unsupported system $(uname -s)" >&2; exit 1 ;;
esac

WORK="${LIBMPV_WORK:-$(mktemp -d)}"
# On Windows the paths written into .pc files reach the MinGW linker, which cannot read MSYS
# paths such as /tmp/...: use the Windows form (D:/...) everywhere.
if [ "$OS" = windows ]; then WORK="$(cygpath -m "$WORK")"; fi
PREFIX="$WORK/prefix"
SRC="$WORK/src"
mkdir -p "$PREFIX/lib/pkgconfig" "$SRC"
ARCH="$(uname -m)"
JOBS="$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 4)"

# Only libraries built here are found by pkg-config.
export PKG_CONFIG_LIBDIR="$PREFIX/lib/pkgconfig"
unset PKG_CONFIG_PATH

if [ "$OS" = macos ]; then
  case "$ARCH" in
    arm64) : "${MACOSX_DEPLOYMENT_TARGET:=14.0}" ;;
    x86_64) : "${MACOSX_DEPLOYMENT_TARGET:=12.0}" ;;
    *) echo "unsupported architecture $ARCH" >&2; exit 1 ;;
  esac
  export MACOSX_DEPLOYMENT_TARGET
  export CFLAGS="-mmacosx-version-min=$MACOSX_DEPLOYMENT_TARGET -O2"
  export LDFLAGS="-mmacosx-version-min=$MACOSX_DEPLOYMENT_TARGET"
else
  export CFLAGS="-O2"
  export LDFLAGS="-static-libgcc -static-libstdc++"
  # shaderc and SPIRV-Cross (Apache 2.0) come from MSYS2: mpv's Direct3D 11 output needs them.
  # pkgconf on Windows takes each prefix from where the .pc file sits; the copies must keep
  # pointing at MSYS2, so their prefix is written out and that guess is turned off.
  export PKG_CONFIG_DONT_DEFINE_PREFIX=1
  MINGW_WIN="$(cygpath -m "$MINGW_PREFIX")"
  for pc in shaderc spirv-cross-c-shared; do
    sed "s|^prefix=.*|prefix=$MINGW_WIN|" "$MINGW_PREFIX/lib/pkgconfig/$pc.pc" > "$PREFIX/lib/pkgconfig/$pc.pc"
    grep -q "^prefix=$MINGW_WIN$" "$PREFIX/lib/pkgconfig/$pc.pc" || { echo "$pc.pc has no prefix line" >&2; exit 1; }
  done
fi
export CXXFLAGS="$CFLAGS"

STATIC=(--prefix="$PREFIX" --libdir=lib --buildtype=release -Ddefault_library=static -Db_ndebug=true)

meson_build() { # name, then meson options
  local name="$1"; shift
  bash "$HERE/fetch.sh" "$name" "$SRC/$name"
  meson setup "$SRC/$name/build" "$SRC/$name" "$@"
  meson install -C "$SRC/$name/build" --quiet
}

if [ "$OS" = macos ]; then
  FONTS=(-Dcoretext=enabled -Ddirectwrite=disabled)
else
  FONTS=(-Dcoretext=disabled -Ddirectwrite=enabled)
fi

meson_build freetype "${STATIC[@]}" \
  -Dbrotli=disabled -Dbzip2=disabled -Dharfbuzz=disabled -Dpng=disabled -Dzlib=internal -Dtests=disabled

meson_build fribidi "${STATIC[@]}" -Ddocs=false -Dbin=false -Dtests=false

meson_build harfbuzz "${STATIC[@]}" \
  -Dfreetype=enabled -Dglib=disabled -Dgobject=disabled -Dcairo=disabled -Dchafa=disabled \
  -Dicu=disabled -Dgraphite=disabled -Dgraphite2=disabled -Dcoretext=disabled -Dgdi=disabled \
  -Ddirectwrite=disabled -Dpng=disabled -Dzlib=disabled -Dtests=disabled -Dintrospection=disabled \
  -Ddocs=disabled -Dutilities=disabled -Dbenchmark=disabled -Dsubset=disabled -Draster=disabled \
  -Dvector=disabled -Dgpu=disabled -Dwasm=disabled

meson_build libass "${STATIC[@]}" "${FONTS[@]}" \
  -Dfontconfig=disabled -Dlibunibreak=disabled -Drequire-system-font-provider=false \
  -Dtest=disabled -Dcompare=disabled -Dprofile=disabled -Dfuzz=disabled -Dcheckasm=disabled

meson_build libplacebo "${STATIC[@]}" \
  -Dvulkan=disabled -Dopengl=enabled -Dd3d11=disabled -Dglslang=disabled -Dshaderc=disabled \
  -Dlcms=disabled -Ddovi=disabled -Dlibdovi=disabled -Ddemos=false -Dtests=false -Dbench=false \
  -Dfuzz=false -Dunwind=disabled -Dxxhash=disabled

# FFmpeg: LGPL 2.1+. Autodetection is off so nothing from the build machine slips in; what
# playback needs is switched on by name (threads, zlib, the system's hardware decoders).
bash "$HERE/fetch.sh" ffmpeg "$SRC/ffmpeg"
if [ "$OS" = macos ]; then
  FF_SYSTEM=(--cc=clang --arch="$ARCH" --enable-pthreads --enable-zlib --enable-bzlib --enable-iconv
             --enable-videotoolbox --enable-audiotoolbox)
else
  FF_SYSTEM=(--enable-w32threads --enable-zlib --enable-d3d11va --enable-dxva2)
fi
(
  cd "$SRC/ffmpeg"
  ./configure --prefix="$PREFIX" --libdir="$PREFIX/lib" --enable-static --disable-shared --enable-pic \
    --extra-cflags="$CFLAGS" --extra-ldflags="$LDFLAGS" "${FF_SYSTEM[@]}" \
    --disable-autodetect --disable-programs --disable-doc --disable-network --disable-devices \
    --disable-encoders --enable-encoder=mjpeg,png
  python3 "$HERE/check_lgpl.py" --ffmpeg-config config.h
  make -j"$JOBS"
  make install
)

# mpv as libmpv only, -Dgpl=false: LGPL 2.1+. Everything the app does not use is off.
if [ "$OS" = macos ]; then
  MPV_SYSTEM=(-Dcoreaudio=enabled -Daudiounit=disabled -Davfoundation=disabled
              -Dgl=enabled -Dplain-gl=enabled -Dgl-cocoa=enabled -Dcocoa=enabled
              -Dvideotoolbox-gl=enabled -Dvideotoolbox-pl=disabled -Diconv=enabled
              -Dmacos-cocoa-cb=disabled -Dmacos-media-player=disabled -Dmacos-touchbar=disabled
              -Dswift-build=enabled)
else
  MPV_SYSTEM=(-Dwasapi=enabled -Dd3d11=enabled -Dd3d-hwaccel=enabled -Dshaderc=enabled
              -Dspirv-cross=enabled -Dgl=enabled -Dgl-win32=enabled -Dgl-dxinterop=disabled
              -Ddirect3d=disabled -Degl-angle=disabled -Diconv=disabled -Dwin32-smtc=disabled)
fi
bash "$HERE/fetch.sh" mpv "$SRC/mpv"
# Our changes to mpv (LGPL: listed in libmpv-build.txt and shipped with the library).
for patch in "$HERE"/patches/mpv-*.patch; do
  git -C "$SRC/mpv" apply --verbose "$patch"
done
meson setup "$SRC/mpv/build" "$SRC/mpv" \
  --prefix="$PREFIX" --libdir=lib --buildtype=release -Ddefault_library=shared \
  -Db_ndebug=true -Dgpl=false -Dlibmpv=true -Dcplayer=false -Dtests=false -Dbuild-date=false \
  -Dlua=disabled -Djavascript=disabled -Dcplugins=disabled \
  -Dcdda=disabled -Ddvbin=disabled -Ddvdnav=disabled -Dlibarchive=disabled -Dlibbluray=disabled \
  -Dlibcurl=disabled -Drubberband=disabled -Duchardet=disabled -Dvapoursynth=disabled -Dzimg=disabled \
  -Dlcms2=disabled -Djpeg=disabled -Dlibavdevice=disabled -Dsdl2-gamepad=disabled -Dsdl2-audio=disabled \
  -Dsdl2-video=disabled -Dsubrandr=disabled -Dvulkan=disabled \
  -Dmanpage-build=disabled -Dhtml-build=disabled -Dpdf-build=disabled \
  "${MPV_SYSTEM[@]}"
meson compile -C "$SRC/mpv/build"

if [ "$OS" = macos ]; then
  LIB=libmpv.2.dylib
  cp -L "$SRC/mpv/build/$LIB" "$OUT/$LIB"
  chmod u+w "$OUT/$LIB"
  install_name_tool -id "@loader_path/$LIB" "$OUT/$LIB"
  strip -x "$OUT/$LIB"
  # Nothing outside macOS itself may be linked dynamically.
  if otool -L "$OUT/$LIB" | tail -n +2 | grep -vE "^\s+(/usr/lib/|/System/Library/|@loader_path/$LIB)"; then
    echo "$LIB links libraries that are not part of macOS (above)" >&2
    exit 1
  fi
else
  LIB=libmpv-2.dll
  cp "$SRC/mpv/build/$LIB" "$OUT/$LIB"
  strip --strip-unneeded "$OUT/$LIB"
  # Copy the DLLs it still needs from MSYS2 (never anything from Windows itself), then theirs,
  # until nothing new turns up. A DLL with no MSYS2 dependencies is not an error.
  msys_deps() { ldd "$1" | awk '{print $3}' | { grep -i "^$MINGW_PREFIX/bin/" || true; }; }
  added=1
  while [ "$added" = 1 ]; do
    added=0
    for dll in "$OUT"/*.dll; do
      for dep in $(msys_deps "$dll"); do
        if [ ! -f "$OUT/$(basename "$dep")" ]; then cp "$dep" "$OUT/"; added=1; fi
      done
    done
  done
fi

{
  echo "libmpv for $OS $ARCH${MACOSX_DEPLOYMENT_TARGET:+, minimum macOS $MACOSX_DEPLOYMENT_TARGET}"
  grep -vE '^\s*(#|$)' "$HERE/sources.txt" | awk '{print "  " $1 " " $3 " (" $4 ")"}'
  for patch in "$HERE"/patches/*.patch; do echo "  patch: $(basename "$patch")"; done
  if [ "$OS" = windows ]; then
    echo "  DLLs from MSYS2 (shaderc, SPIRV-Cross, MinGW runtime): $(cd "$OUT" && ls -- *.dll | grep -vx "$LIB" | tr '\n' ' ')"
  fi
} > "$OUT/libmpv-build.txt"
cp "$SRC/ffmpeg/COPYING.LGPLv2.1" "$OUT/LICENSE-LGPL-2.1.txt"
mkdir -p "$OUT/patches" && cp "$HERE"/patches/*.patch "$OUT/patches/"
cp "$HERE/NOTICE.txt" "$OUT/NOTICE.txt"

# Every bundled library's own licence, from its source (and, on Windows, from the MSYS2 package
# each extra DLL came from). A library without one stops the build: it must not ship unlisted.
mkdir -p "$OUT/licences"
for name in $(grep -vE '^\s*(#|$)' "$HERE/sources.txt" | awk '{print $1}'); do
  mkdir -p "$OUT/licences/$name"
  found=0
  for file in "$SRC/$name"/COPYING* "$SRC/$name"/LICENSE* "$SRC/$name"/Copyright* "$SRC/$name"/docs/FTL.TXT; do
    if [ -f "$file" ]; then cp "$file" "$OUT/licences/$name/"; found=1; fi
  done
  [ "$found" = 1 ] || { echo "no licence file found in the $name source" >&2; exit 1; }
done
if [ "$OS" = windows ]; then
  for dll in "$OUT"/*.dll; do
    [ "$(basename "$dll")" = "$LIB" ] && continue
    package="$(pacman -Qqo "$MINGW_PREFIX/bin/$(basename "$dll")")"
    mkdir -p "$OUT/licences/$package"
    files="$(pacman -Qlq "$package" | grep -E '/share/licenses/.+[^/]$' || true)"
    [ -n "$files" ] || { echo "the MSYS2 package $package ($(basename "$dll")) lists no licence file" >&2; exit 1; }
    for file in $files; do cp "$file" "$OUT/licences/$package/"; done
  done
fi
python3 "$HERE/check_lgpl.py" "$OUT/$LIB"
cat "$OUT/libmpv-build.txt"
ls -l "$OUT"
