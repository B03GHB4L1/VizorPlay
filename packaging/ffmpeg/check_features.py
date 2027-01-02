"""Fail if an ffmpeg program built for a Mac lacks something VizorPlay uses.

    python check_features.py FFMPEG_FILE

A missing filter or codec would otherwise show up only when a user exports or records.
"""
import re
import subprocess
import sys

NEEDED = {
    "encoders": "libx264 h264_videotoolbox aac ac3 gif png mjpeg rawvideo pcm_s16le",
    "decoders": "h264 hevc libdav1d vp8 vp9 mpeg1video mpeg2video mpeg4 msmpeg4 wmv3 vc1 prores dnxhd mjpeg png gif "
                "aac ac3 eac3 dca mp2 mp3 opus vorbis flac alac wmav2 pcm_s16le",
    "filters": "drawtext zscale tonemap bwdif scale format color anullsrc nullsrc testsrc2 sine atempo setpts asetpts "
               "trim atrim loop split asplit aevalsrc concat overlay crop pad fade afade drawbox boxblur gblur fps palettegen paletteuse "
               "xfade acrossfade tpad apad aresample aformat setsar",
    "muxers": "mp4 mov matroska hls mpegts gif rawvideo framecrc null s16le image2 segment",
    "demuxers": "mov,mp4,m4a,3gp,3g2,mj2 matroska,webm mpegts avi flv asf hls rtsp concat rawvideo",
    "protocols": "file pipe http https tcp tls udp rtp rtmp rtmps",
    "devices": "avfoundation lavfi",
    "hwaccels": "videotoolbox",
}


def listed(kind: str, text: str) -> set[str]:
    """The names in one of ffmpeg's lists (-filters, -encoders, ...)."""
    if kind in ("protocols", "hwaccels"):
        return {line.strip() for line in text.splitlines()}
    return set(re.findall(r"^ [A-Z.| ]{1,7} ([\w,]+)(?: |$)", text, re.M))


def missing(ffmpeg: str) -> list[str]:
    found = []
    for kind, names in NEEDED.items():
        text = subprocess.run([ffmpeg, "-hide_banner", f"-{kind}"], capture_output=True, text=True, timeout=60,
                              check=True).stdout
        found += [f"{kind}: {name}" for name in names.split() if name not in listed(kind, text)]
    return found


if __name__ == "__main__":
    problems = missing(sys.argv[1])
    if problems:
        raise SystemExit("This ffmpeg lacks what VizorPlay needs:\n  " + "\n  ".join(problems))
    print("check_features: this ffmpeg has everything VizorPlay uses")
