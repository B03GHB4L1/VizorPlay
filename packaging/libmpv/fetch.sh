#!/usr/bin/env bash
# Fetch one source listed in sources.txt at its pinned commit: fetch.sh NAME DEST
# SOURCES names another list (packaging/ffmpeg/build.sh).
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
name="$1"; dest="$2"
list="${SOURCES:-$HERE/sources.txt}"
read -r _ url tag sha < <(grep -E "^$name[[:space:]]" "$list")
[ -n "${sha:-}" ] || { echo "no source called $name in $list" >&2; exit 1; }
rm -rf "$dest"; mkdir -p "$dest"
git -C "$dest" init -q
git -C "$dest" fetch -q --depth 1 "$url" "$sha"
git -C "$dest" -c advice.detachedHead=false checkout -q FETCH_HEAD
got="$(git -C "$dest" rev-parse HEAD)"
[ "$got" = "$sha" ] || { echo "$name: got $got, expected $sha ($tag)" >&2; exit 1; }
# Submodules (libplacebo's glad, jinja, markupsafe, fast_float) are pinned by the commit above.
if [ -f "$dest/.gitmodules" ]; then git -C "$dest" submodule -q update --init --depth 1 --recursive; fi
echo "$name $tag $sha"
