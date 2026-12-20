#!/usr/bin/env bash
# Make the worst-case match videos for the libmpv playback test.
#
#   tests/make_worst_case_videos.sh OUT_DIR [MINUTES]
#
# Each file copies the trait of a real recording that makes seeking slow or fragile:
#
#   long-gop-h264-1080p50.mkv  H.264 1080p50 with a keyframe only every 10 s, two audio
#                              tracks and a subtitle track. Exact seeks must decode up to
#                              500 frames forward.
#   broadcast-1080i50.ts       Interlaced H.264 in MPEG-TS, the way TV recorders save it.
#                              TS has no index, the clock starts near 25.8 h and wraps
#                              past its 33-bit limit 40 minutes in.
#   hevc-main10-2160p50.mp4    10-bit HEVC 4K at 50 fps, like a phone or action camera.
#
# The picture is a synthetic test pattern, so the files are much smaller than real
# recordings of the same length. Seek cost depends mostly on resolution, codec and keyframe
# spacing, which match real files; disk reads are lighter than with a real 6 GB file.
#
# To keep the run short, one segment is encoded and copied end to end (no re-encoding).
set -euo pipefail

OUT="${1:?usage: make_worst_case_videos.sh OUT_DIR [MINUTES]}"
MINUTES="${2:-96}"
mkdir -p "$OUT"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

FF=(ffmpeg -hide_banner -loglevel error -y)

# Copy one segment end to end until the file reaches MINUTES.
repeat_segment() {
  local seg="$1" seg_seconds="$2" out="$3"
  shift 3
  local copies=$(( (MINUTES * 60 + seg_seconds - 1) / seg_seconds ))
  local list="$WORK/list.txt"
  : > "$list"
  for _ in $(seq "$copies"); do
    printf "file '%s'\n" "$seg" >> "$list"
  done
  "${FF[@]}" -f concat -safe 0 -i "$list" -map 0 -c copy "$@" "$out"
}

# One subtitle line a minute for the whole file.
write_srt() {
  local out="$1" n=1
  : > "$out"
  for m in $(seq 0 $((MINUTES - 1))); do
    printf "%d\n%02d:%02d:01,000 --> %02d:%02d:04,000\nMinute %d\n\n" \
      "$n" $((m / 60)) $((m % 60)) $((m / 60)) $((m % 60)) "$m" >> "$out"
    n=$((n + 1))
  done
}

echo "Making ${MINUTES}-minute worst-case videos in $OUT"

# 1. Long-GOP H.264 MKV, 120 s segment.
SEG=120
"${FF[@]}" \
  -f lavfi -i "testsrc2=size=1920x1080:rate=50:duration=$SEG" \
  -f lavfi -i "sine=frequency=440:sample_rate=48000:duration=$SEG" \
  -f lavfi -i "sine=frequency=660:sample_rate=48000:duration=$SEG" \
  -map 0:v -map 1:a -map 2:a \
  -c:v libx264 -preset veryfast -crf 34 -profile:v high -pix_fmt yuv420p \
  -x264-params "keyint=500:min-keyint=500:scenecut=0" \
  -c:a:0 aac -b:a:0 128k -c:a:1 ac3 -b:a:1 192k -ac:a:1 2 \
  "$WORK/gop.mkv"
write_srt "$WORK/subs.srt"
repeat_segment "$WORK/gop.mkv" "$SEG" "$WORK/gop-long.mkv"
"${FF[@]}" -i "$WORK/gop-long.mkv" -i "$WORK/subs.srt" -map 0 -map 1 -c copy \
  -metadata:s:a:0 language=eng -metadata:s:a:1 language=spa -metadata:s:s:0 language=eng \
  "$OUT/long-gop-h264-1080p50.mkv"

# 2. Broadcast MPEG-TS: interlaced 1080i50, open GOP, MP2 audio, clock that wraps.
# The 33-bit 90 kHz clock wraps after 95443.7 s; start 40 minutes before that
# (halfway through, in a short test run).
SEG=60
WRAP_AFTER=$(( MINUTES >= 80 ? 40 * 60 : MINUTES * 30 ))
TS_START=$(( 95443 - WRAP_AFTER ))
"${FF[@]}" \
  -f lavfi -i "testsrc2=size=1920x1080:rate=25:duration=$SEG" \
  -f lavfi -i "sine=frequency=440:sample_rate=48000:duration=$SEG" \
  -c:v libx264 -preset veryfast -crf 32 -pix_fmt yuv420p \
  -flags +ilme+ildct -x264-params "tff=1:keyint=12:min-keyint=12:open-gop=1:scenecut=0" \
  -c:a mp2 -b:a 192k \
  -f mpegts "$WORK/bc.ts"
repeat_segment "$WORK/bc.ts" "$SEG" "$OUT/broadcast-1080i50.ts" \
  -output_ts_offset "$TS_START" -mpegts_flags +resend_headers -f mpegts

# 3. 10-bit HEVC 4K50 MP4, 30 s segment.
SEG=30
"${FF[@]}" \
  -f lavfi -i "testsrc2=size=3840x2160:rate=50:duration=$SEG" \
  -f lavfi -i "sine=frequency=440:sample_rate=48000:duration=$SEG" \
  -c:v libx265 -preset ultrafast -crf 38 -pix_fmt yuv420p10le -tag:v hvc1 \
  -x265-params "keyint=100:min-keyint=100:scenecut=0:log-level=error" \
  -c:a aac -b:a 128k \
  "$WORK/hevc.mp4"
repeat_segment "$WORK/hevc.mp4" "$SEG" "$OUT/hevc-main10-2160p50.mp4" -movflags +faststart

ls -l "$OUT"
