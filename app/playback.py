"""Play any match video in the Mac app's player straight away.

The Windows player (WebView2) opens MKV, TS and most codecs by itself. The Mac
player (WebKit) only opens MP4/MOV holding H.264 or HEVC with AAC, MP3 or ALAC
sound. For anything else the engine serves the video as HLS, which WebKit
plays natively:

* remux: the picture is H.264 or HEVC and only the container (MKV, TS, AVI...)
  or the sound (AC-3, DTS, Opus...) is the problem. The picture is copied
  untouched; the sound is converted to AAC unless it already is AAC, so a
  video never plays without its sound.
* transcode: the picture itself cannot be decoded by WebKit (MPEG-2, MPEG-4
  Part 2, VP9, WMV, 10-bit H.264...). It is re-encoded to H.264 with the Mac's
  hardware encoder (VideoToolbox), or x264 where that is unavailable.

Nothing is converted ahead of time. A producer FFmpeg writes small pieces into
a temporary folder a little ahead of what the player asks for, starts again
from wherever the player seeks, and pieces far behind or ahead are deleted.
The playlist is known before the first piece exists: for a remux it comes from
the video's keyframes (one quick read of the file, cached), for a transcode it
is a fixed 4-second grid with forced keyframes. So the player knows the full
duration and can seek anywhere at once.

Pieces from different producer runs line up exactly because every run keeps
the source timestamps (-copyts) shifted by the same TS_OFFSET, and cuts at
every keyframe; tests/test_playback.py checks this on real files.

Windows and Linux are unchanged: they keep playing the file directly.
"""
from __future__ import annotations

from collections import deque
import hashlib
import json
import math
import uuid
import os
from pathlib import Path
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import threading
import time
from fractions import Fraction
from typing import Callable

SEGMENT = 4.0          # target length of a playlist segment, seconds
TS_OFFSET = 10.0       # added to every timestamp so no run ever writes a negative one
LOOKAHEAD = 30.0       # a request at most this far past the producer waits for it
MAX_AHEAD = 120.0      # the producer stops once this far ahead of the player
KEEP_BEHIND = 300.0    # pieces further behind the player than this are deleted
WAIT = 45.0            # longest a request waits for its piece
LONGEST_GOP = 10.0     # keyframes further apart than this are re-encoded instead
IDLE = 600.0           # a video nobody has asked about for this long is closed
READRATE = "8"         # the producer reads at most 8x faster than real time

MP4_FORMAT = "mov,mp4,m4a,3gp,3g2,mj2"
DIRECT_SUFFIXES = {".mp4", ".m4v", ".mov"}
DIRECT_AUDIO = {"aac", "mp3", "alac"}
COPY_AUDIO = {"aac"}
H264_PIXELS = {"yuv420p", "yuvj420p"}
HEVC_PIXELS = {"yuv420p", "yuvj420p", "yuv420p10le"}
VIDEOTOOLBOX = "h264_videotoolbox"
X264 = "libx264"
NO_WINDOW = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0

_STREAM = re.compile(r"^\s*Stream #0:(\d+)(?:\[[^\]]*\])?(?:\([^)]*\))?: (Video|Audio): (.*)$")
_PIXELS = re.compile(r", ((?:yuvj?|nv|p0|gray|rgb|bgr|gbr|ya|pal)[0-9a-z]*)(?:\(|,|$)")


# ---------------------------------------------------------------------------
# What the file holds, and how the Mac player can show it
# ---------------------------------------------------------------------------

def parse_probe(text: str) -> dict:
    """Containers, streams and timing from `ffmpeg -i` output (no ffprobe is bundled)."""
    info: dict = {"format": "", "duration": None, "start": 0.0, "video": None, "audio": None}
    found = re.search(r"^Input #0, (.+?), from '", text, re.M)
    if found:
        info["format"] = found.group(1)
    timing = re.search(r"Duration: (?:(\d+):(\d+):(\d+(?:\.\d+)?)|N/A)(?:, start: (-?\d+(?:\.\d+)?))?", text)
    if timing:
        if timing.group(1) is not None:
            info["duration"] = int(timing.group(1)) * 3600 + int(timing.group(2)) * 60 + float(timing.group(3))
        if timing.group(4) is not None:
            info["start"] = float(timing.group(4))
    audio_streams = []
    for line in text.splitlines():
        match = _STREAM.match(line)
        if not match:
            continue
        index, kind, details = int(match.group(1)), match.group(2), match.group(3)
        codec = re.match(r"([0-9a-z_]+)", details)
        profile = re.match(r"[0-9a-z_]+ \(([^)/]*)\)", details)
        tag = re.search(r"\(([0-9a-zA-Z]{4}) / 0x[0-9A-Fa-f]+\)", details)
        pixels = _PIXELS.search(details)
        stream = {
            "index": index,
            "codec": codec.group(1) if codec else "",
            "profile": profile.group(1).strip() if profile else "",
            "tag": tag.group(1) if tag else "",
            "pix_fmt": pixels.group(1) if pixels else "",
            "default": "(default)" in details,
            # Audio only: "stereo", "mono", "5.1(side)", "6 channels" (no layout stated)...
            "layout": (re.search(r"\d+ Hz, ([^,]+)", details) or [None, ""])[1].strip() if kind == "Audio" else "",
        }
        if kind == "Video":
            if "(attached pic)" not in details and info["video"] is None:
                info["video"] = stream
        else:
            audio_streams.append(stream)
    if audio_streams:
        info["audio"] = next((stream for stream in audio_streams if stream["default"]), audio_streams[0])
    return info


def picture_copies(video: dict) -> bool:
    """WebKit on a Mac decodes this picture as it is (8-bit 4:2:0 H.264, 4:2:0 HEVC)."""
    profile = video.get("profile", "")
    if video.get("codec") == "h264":
        return video.get("pix_fmt") in H264_PIXELS and not re.search(r"10|4:2:2|4:4:4", profile)
    if video.get("codec") == "hevc":
        return video.get("pix_fmt") in HEVC_PIXELS and not re.search(r"4:2:2|4:4:4", profile)
    return False


def choose_tier(info: dict, suffix: str) -> str:
    """'direct' (the player opens the file), 'remux' (copy the picture into HLS) or 'transcode'."""
    video = info.get("video")
    if video is None:
        return "direct"  # nothing to show: leave it to the player, as before
    # HEVC tagged hev1 (parameter sets allowed in the picture data): copied into HLS with the hvc1
    # tag it failed to decode in Safari ("Media failed to decode"), while the same HEVC from an MKV
    # streamed fine, so it is converted. Most HEVC from phones and cameras is hvc1 and plays as is.
    # HEVC in MPEG-TS lost the end of each restarted run at its open-GOP keyframes: converted too.
    if not picture_copies(video) or video.get("tag") == "hev1" or (video.get("codec") == "hevc" and info.get("format") == "mpegts"):
        return "transcode" if info.get("duration") else "direct"
    audio = info.get("audio")
    sound_plays = audio is None or audio.get("codec") in DIRECT_AUDIO
    if suffix.lower() in DIRECT_SUFFIXES and info.get("format") == MP4_FORMAT and sound_plays:
        return "direct"
    return "remux"


# What ui/codecs.js asks the player (canPlayType) and reports to the engine. Codecs FFmpeg names one way and the
# report another are mapped here.
SUPPORT_KEYS = ("h264", "hevc", "vp9", "av1", "vp8", "mpeg2", "mpeg4", "wmv",
                "aac", "mp3", "ac3", "eac3", "opus", "flac", "hls", "native")
_REPORTED_PICTURE = {"h264": "h264", "hevc": "hevc", "vp9": "vp9", "av1": "av1", "vp8": "vp8",
                     "mpeg2video": "mpeg2", "mpeg1video": "mpeg2", "mpeg4": "mpeg4", "msmpeg4v3": "wmv",
                     "wmv1": "wmv", "wmv2": "wmv", "wmv3": "wmv", "vc1": "wmv"}
_REPORTED_SOUND = {"aac": "aac", "mp3": "mp3", "ac3": "ac3", "eac3": "eac3", "opus": "opus", "flac": "flac"}
# Sound no WebView decodes, so never worth asking about.
_SILENT_SOUND = {"dts", "truehd", "mlp"}


def clean_support(value: object) -> dict:
    """The player's report, reduced to known codecs and true/false."""
    if not isinstance(value, dict):
        raise ValueError("The player's codec report must be an object.")
    return {key: value.get(key) is True for key in SUPPORT_KEYS}


def tier_for_support(info: dict, support: dict) -> str:
    """Windows and Linux: play directly unless the player said it cannot decode the picture or the sound.

    Only codecs the player was asked about (and DTS/TrueHD, which no WebView decodes) change anything, so a file
    that played directly before still does. A picture it lacks (HEVC without the Windows extension, H.264 on a
    Linux without GStreamer's codecs) is converted; sound it lacks (AC-3 in Chromium) is converted to AAC with the
    picture copied when that picture is H.264 or HEVC."""
    video, audio = info.get("video"), info.get("audio")
    if video is None:
        return "direct"
    picture = _REPORTED_PICTURE.get(video.get("codec", ""))
    if picture and not support.get(picture):
        return "transcode" if info.get("duration") else "direct"
    sound = (audio or {}).get("codec", "")
    sound_plays = audio is None or (sound not in _SILENT_SOUND and support.get(_REPORTED_SOUND[sound], True)
                                    if sound in _REPORTED_SOUND else sound not in _SILENT_SOUND)
    if sound_plays:
        return "direct"
    if picture in ("h264", "hevc") and video.get("tag") != "hev1":
        return "remux"
    return "transcode" if info.get("duration") else "direct"


def missing_codecs_message(info: dict, support: dict, platform: str = sys.platform) -> str:
    """What to install so this computer's player can show the video. Called when the player lacks a codec the video
    needs and cannot play the converted form (HLS) either."""
    video, audio = info.get("video") or {}, info.get("audio") or {}
    picture = _REPORTED_PICTURE.get(video.get("codec", ""))
    names = {"mpeg2": "MPEG-2", "mpeg4": "MPEG-4 Part 2", "wmv": "Windows Media", "hevc": "HEVC (H.265)", "h264": "H.264"}
    lacks_picture = bool(picture) and not support.get(picture)
    what = (f"{names.get(picture, picture.upper())} video" if lacks_picture
            else f"{(audio.get('codec') or 'its').upper().replace('EAC3', 'E-AC-3').replace('AC3', 'AC-3')} sound")
    windows = platform.startswith("win")
    if lacks_picture and picture == "h264":  # the base codec itself: nothing would play
        if windows:
            return (f"This computer cannot play {what}. On Windows N or KN, install the Media Feature Pack (Settings, "
                    "Apps, Optional features, Add a feature), restart, then open the video again.")
        return (f"This computer cannot play {what}. Install your system's GStreamer codecs, then restart VizorPlay: "
                "Debian or Ubuntu: sudo apt install gstreamer1.0-libav gstreamer1.0-plugins-good gstreamer1.0-plugins-bad. "
                "Fedora: sudo dnf install gstreamer1-plugin-libav gstreamer1-plugins-good gstreamer1-plugins-bad-free "
                "gstreamer1-plugin-openh264. Arch: sudo pacman -S gst-libav gst-plugins-good gst-plugins-bad.")
    if windows and picture == "hevc" and lacks_picture:
        return (f"This computer cannot play {what}. Install \"HEVC Video Extensions\" from the Microsoft Store, "
                "or update Microsoft Edge WebView2 Runtime so VizorPlay can convert it as it plays, then open it again.")
    # Anything else is converted as it plays, which needs a player that opens HLS.
    if windows:
        return (f"This computer cannot play {what}, and its player is too old to play the converted form. Update "
                "Microsoft Edge WebView2 Runtime (it updates with Microsoft Edge), restart VizorPlay, then open the video again.")
    # Linux: WebKitGTK 2.40 and later do not play HLS (only with WEBKIT_GST_ENABLE_HLS_SUPPORT=1), so nothing is
    # converted there; GStreamer's own decoders play the file directly once installed.
    return (f"This computer cannot play {what}. Install GStreamer's decoders, then restart VizorPlay: Debian or Ubuntu: "
            "sudo apt install gstreamer1.0-libav gstreamer1.0-plugins-bad. Fedora: sudo dnf install "
            "gstreamer1-plugin-libav gstreamer1-plugins-bad-free. Arch: sudo pacman -S gst-libav gst-plugins-bad.")


def probe(ffmpeg: str, path: Path) -> dict:
    try:
        result = subprocess.run([ffmpeg, "-hide_banner", "-nostdin", "-i", str(path)], stdin=subprocess.DEVNULL,
                                capture_output=True, text=True, errors="replace", timeout=60, creationflags=NO_WINDOW)
    except subprocess.SubprocessError as error:
        raise ValueError(f"Could not read {path.name}: {error}") from error
    return parse_probe(result.stderr)


def _ebml_vint(data: bytes, pos: int, keep_marker: bool = False) -> tuple[int | None, int]:
    """Read an EBML variable-length integer at `pos`; returns (value_or_None_if_unknown, next_pos)."""
    if pos >= len(data):
        return None, pos
    first = data[pos]
    if first == 0:
        return None, pos
    length = 1
    mask = 0x80
    while not (first & mask):
        mask >>= 1
        length += 1
        if length > 8 or pos + length > len(data):
            return None, pos
    value = first if keep_marker else (first & ~mask)
    for byte in data[pos + 1:pos + length]:
        value = (value << 8) | byte
    if not keep_marker and value == (1 << (7 * length)) - 1:
        return None, pos + length  # unknown/indeterminate EBML size
    return value, pos + length


def _ebml_read_header(handle, limit: int) -> tuple[int | None, int | None, int]:
    """Read one EBML (element_id, payload_size_or_None, payload_offset) from `handle`."""
    pos = handle.tell()
    if pos >= limit:
        return None, None, pos
    raw = handle.read(min(16, limit - pos))
    if not raw:
        return None, None, pos
    elem_id, next_off = _ebml_vint(raw, 0, keep_marker=True)
    if elem_id is None:
        return None, None, pos
    size, payload_off = _ebml_vint(raw, next_off, keep_marker=False)
    if payload_off == next_off:
        return None, None, pos
    handle.seek(pos + payload_off)
    return elem_id, size, pos + payload_off


def _ebml_children(data: bytes):
    """Yield (element_id, payload_bytes) for every direct child inside `data`."""
    pos, end = 0, len(data)
    while pos < end:
        elem_id, next_pos = _ebml_vint(data, pos, keep_marker=True)
        if elem_id is None:
            return
        size, payload_start = _ebml_vint(data, next_pos, keep_marker=False)
        if payload_start == next_pos or size is None or payload_start + size > end:
            return
        yield elem_id, data[payload_start:payload_start + size]
        pos = payload_start + size


def _ebml_uint(data: bytes) -> int:
    return int.from_bytes(data, "big") if data else 0


def mkv_keyframes(path: Path, info: dict) -> list[float] | None:
    """Read keyframe timestamps from a Matroska/MKV file's built-in Cues table in milliseconds.

    Returns None whenever the file is not Matroska, has no Cues table, or the Cues look
    incomplete so the caller falls back to the full FFmpeg packet scan."""
    if "matroska" not in (info.get("format") or "").lower():
        return None
    MAX_CUES_BYTES = 16 * 1024 * 1024
    try:
        file_size = path.stat().st_size
        with path.open("rb") as handle:
            if handle.read(4) != b"\x1a\x45\xdf\xa3":
                return None
            handle.seek(0)
            ebml_id, ebml_size, ebml_body = _ebml_read_header(handle, file_size)
            if ebml_id != 0x1A45DFA3 or ebml_size is None:
                return None
            handle.seek(ebml_body + ebml_size)
            seg_id, seg_size, seg_start = _ebml_read_header(handle, file_size)
            if seg_id != 0x18538067:
                return None
            seg_end = min(file_size, seg_start + seg_size) if seg_size is not None else file_size

            seek_targets: dict[int, list[int]] = {}
            timestamp_scale = 1_000_000  # Matroska default: 1 ms per tick
            video_track_num: int | None = None
            cues_offset: int | None = None

            def parse_seek_head(payload: bytes) -> None:
                for child_id, child in _ebml_children(payload):
                    if child_id != 0x4DBB:  # Seek
                        continue
                    target_id = target_pos = None
                    for field_id, field in _ebml_children(child):
                        if field_id == 0x53AB:  # SeekID
                            target_id = _ebml_uint(field)
                        elif field_id == 0x53AC:  # SeekPosition
                            target_pos = _ebml_uint(field)
                    if target_id is not None and target_pos is not None:
                        seek_targets.setdefault(target_id, []).append(seg_start + target_pos)

            def parse_info(payload: bytes) -> None:
                nonlocal timestamp_scale
                for child_id, child in _ebml_children(payload):
                    if child_id == 0x2AD7B1 and child:  # TimestampScale
                        timestamp_scale = _ebml_uint(child)

            def parse_tracks(payload: bytes) -> None:
                nonlocal video_track_num
                for child_id, child in _ebml_children(payload):
                    if child_id != 0xAE:  # TrackEntry
                        continue
                    track_num = track_type = None
                    for field_id, field in _ebml_children(child):
                        if field_id == 0xD7:  # TrackNumber
                            track_num = _ebml_uint(field)
                        elif field_id == 0x83:  # TrackType (1 = video)
                            track_type = _ebml_uint(field)
                    if track_type == 1 and track_num is not None and video_track_num is None:
                        video_track_num = track_num

            def read_element_at(offset: int, expected_id: int, max_bytes: int) -> bytes | None:
                if not (seg_start <= offset < seg_end):
                    return None
                handle.seek(offset)
                elem_id, elem_size, _ = _ebml_read_header(handle, seg_end)
                if elem_id != expected_id or elem_size is None or elem_size > max_bytes:
                    return None
                data = handle.read(elem_size)
                return data if len(data) == elem_size else None

            # Walk top-level header elements before the first Cluster.
            for _ in range(256):
                elem_pos = handle.tell()
                elem_id, elem_size, payload_pos = _ebml_read_header(handle, seg_end)
                if elem_id is None or elem_id == 0x1F43B675:  # Cluster
                    break
                if elem_size is None:
                    break
                if elem_id == 0x114D9B74 and elem_size <= 256 * 1024:  # SeekHead
                    parse_seek_head(handle.read(elem_size))
                elif elem_id == 0x1549A966 and elem_size <= 256 * 1024:  # Info
                    parse_info(handle.read(elem_size))
                elif elem_id == 0x1654AE6B and elem_size <= 1024 * 1024:  # Tracks
                    parse_tracks(handle.read(elem_size))
                elif elem_id == 0x1C53BB6B:  # Cues
                    cues_offset = elem_pos
                handle.seek(payload_pos + elem_size)

            # Follow a secondary SeekHead (often at the end of the file) if Cues wasn't listed in the first.
            if cues_offset is None and 0x1C53BB6B not in seek_targets:
                for secondary in list(seek_targets.get(0x114D9B74, []))[:2]:
                    data = read_element_at(secondary, 0x114D9B74, 256 * 1024)
                    if data:
                        parse_seek_head(data)

            if 0x1549A966 in seek_targets and timestamp_scale == 1_000_000:
                data = read_element_at(seek_targets[0x1549A966][0], 0x1549A966, 256 * 1024)
                if data:
                    parse_info(data)
            if video_track_num is None and 0x1654AE6B in seek_targets:
                data = read_element_at(seek_targets[0x1654AE6B][0], 0x1654AE6B, 1024 * 1024)
                if data:
                    parse_tracks(data)
            if cues_offset is None and 0x1C53BB6B in seek_targets:
                cues_offset = seek_targets[0x1C53BB6B][0]
            if cues_offset is None:
                return None

            cues_data = read_element_at(cues_offset, 0x1C53BB6B, MAX_CUES_BYTES)
            if not cues_data:
                return None

            found: set[float] = set()
            for child_id, child in _ebml_children(cues_data):
                if child_id != 0xBB:  # CuePoint
                    continue
                cue_time = None
                tracks: list[int] = []
                for field_id, field in _ebml_children(child):
                    if field_id == 0xB3:  # CueTime
                        cue_time = _ebml_uint(field)
                    elif field_id == 0xB7:  # CueTrackPositions
                        for pos_id, pos_val in _ebml_children(field):
                            if pos_id == 0xF7:  # CueTrack
                                tracks.append(_ebml_uint(pos_val))
                if cue_time is None:
                    continue
                if video_track_num is not None and tracks and video_track_num not in tracks:
                    continue
                found.add(round(cue_time * timestamp_scale / 1_000_000_000.0, 6))
    except OSError:
        return None

    frames = sorted(found)
    if not frames:
        return None
    duration = info.get("duration") or 0.0
    if duration > LONGEST_GOP and len(frames) < 2:
        return None
    # Sparse or incomplete Cues table: fall back to the full FFmpeg keyframe scan.
    if longest_gap(frames, info) > LONGEST_GOP:
        return None
    return frames


def keyframes(ffmpeg: str, path: Path, stream: int) -> list[float]:
    """Source timestamps (seconds) of every keyframe of `stream`. Reads packets only, no decoding."""
    command = [ffmpeg, "-hide_banner", "-nostdin", "-loglevel", "error", "-copyts", "-i", str(path),
               "-map", f"0:{stream}", "-c", "copy", "-bsf:v", "noise=drop=not(key)",
               "-avoid_negative_ts", "disabled", "-f", "framecrc", "-"]
    try:
        result = subprocess.run(command, stdin=subprocess.DEVNULL, capture_output=True, text=True, errors="replace",
                                timeout=1800, creationflags=NO_WINDOW)
    except subprocess.SubprocessError as error:
        raise ValueError(f"Could not read the keyframes of {path.name}: {error}") from error
    base = None
    found = set()
    for line in result.stdout.splitlines():
        if line.startswith("#tb 0:"):
            numerator, denominator = line.split(":", 1)[1].strip().split("/")
            base = Fraction(int(numerator), int(denominator))
        elif line and not line.startswith("#") and base is not None:
            fields = [field.strip() for field in line.split(",")]
            if len(fields) >= 3 and fields[2].lstrip("-").isdigit():
                found.add(int(fields[2]))
    if base is None or not found:
        raise ValueError(f"Could not read the keyframes of {path.name}: {result.stderr.strip()[-300:]}")
    return [round(float(value * base), 6) for value in sorted(found)]


def longest_gap(frames: list[float], info: dict) -> float:
    """The longest stretch without a keyframe, counting the stretch from the last one to the end."""
    gaps = [b - a for a, b in zip(frames, frames[1:])]
    if info.get("duration"):
        gaps.append(info["duration"] + info.get("start", 0.0) - frames[-1])
    return max(gaps, default=0.0)


# ---------------------------------------------------------------------------
# Reading timestamps back out of the fragmented MP4 pieces
# ---------------------------------------------------------------------------

def _boxes(data: bytes, start: int, end: int):
    position = start
    while position + 8 <= end:
        size, kind = struct.unpack(">I4s", data[position:position + 8])
        header = 8
        if size == 1:
            size = struct.unpack(">Q", data[position + 8:position + 16])[0]
            header = 16
        elif size == 0:
            size = end - position
        if size < header:
            return
        yield kind.decode("latin-1"), position, size, header
        position += size


def video_track(init: bytes) -> tuple[int, int] | None:
    """(track id, timescale) of the picture track in an MP4 init segment."""
    for kind, position, size, header in _boxes(init, 0, len(init)):
        if kind != "moov":
            continue
        for kind2, position2, size2, header2 in _boxes(init, position + header, position + size):
            if kind2 != "trak":
                continue
            track_id = timescale = handler = None
            for kind3, position3, size3, header3 in _boxes(init, position2 + header2, position2 + size2):
                body = position3 + header3
                if kind3 == "tkhd":
                    track_id = struct.unpack(">I", init[body + (20 if init[body] == 1 else 12):][:4])[0]
                elif kind3 == "mdia":
                    for kind4, position4, size4, header4 in _boxes(init, body, position3 + size3):
                        inner = position4 + header4
                        if kind4 == "mdhd":
                            timescale = struct.unpack(">I", init[inner + (20 if init[inner] == 1 else 12):][:4])[0]
                        elif kind4 == "hdlr":
                            handler = init[inner + 8:inner + 12].decode("latin-1")
            if handler == "vide" and track_id and timescale:
                return track_id, timescale
    return None


def first_picture_time(piece: bytes, track: tuple[int, int]) -> float | None:
    """When the piece's first picture (its keyframe) is shown, in source seconds.

    That is the fragment's decode time less TS_OFFSET: the MP4 muxer shifts decode times by the
    keyframe's reordering delay, which makes them equal the keyframe's presentation time."""
    track_id, timescale = track
    for kind, position, size, header in _boxes(piece, 0, len(piece)):
        if kind != "moof":
            continue
        for kind2, position2, size2, header2 in _boxes(piece, position + header, position + size):
            if kind2 != "traf":
                continue
            this_track = decode_time = None
            for kind3, position3, size3, header3 in _boxes(piece, position2 + header2, position2 + size2):
                body = position3 + header3
                version = piece[body]
                if kind3 == "tfhd":
                    this_track = struct.unpack(">I", piece[body + 4:body + 8])[0]
                elif kind3 == "tfdt":
                    decode_time = struct.unpack(">Q" if version else ">I",
                                                piece[body + 4:body + (12 if version else 8)])[0]
            if this_track == track_id and decode_time is not None:
                return decode_time / timescale - TS_OFFSET
    return None


# ---------------------------------------------------------------------------
# One video being played
# ---------------------------------------------------------------------------

class Session:
    """The HLS form of one video: its playlist, and pieces made on demand."""

    def __init__(self, path: Path, info: dict, tier: str, ffmpeg: str, folder: Path,
                 encoder: str = X264, frames: list[float] | None = None, readrate: list[str] | None = None):
        self.path, self.info, self.tier, self.ffmpeg, self.encoder = path, info, tier, ffmpeg, encoder
        self.folder = folder
        self.readrate = readrate if readrate is not None else ["-readrate", READRATE]
        folder.mkdir(parents=True, exist_ok=True)
        self.cond = threading.Condition()
        self.done: dict[int, Path] = {}
        self.producer: dict | None = None
        self.failures: dict[int, int] = {}
        self.seek_back = 0  # keyframes to seek before the one wanted; grows when a seek lands late (MPEG-TS)
        self.runs = 0
        self.requested = 0.0
        self.last_used = time.monotonic()
        self.init: bytes | None = None
        self.track: tuple[int, int] | None = None
        self.closed = False
        duration = info.get("duration")
        if tier == "remux":
            if not frames:
                raise ValueError("A remux needs the video's keyframes.")
            self.frames = frames
            starts = [value - frames[0] for value in frames]
            longest = max((b - a for a, b in zip(starts, starts[1:])), default=SEGMENT)
            end = (duration + info.get("start", 0.0) - frames[0]) if duration else starts[-1] + longest
            self.starts, self.end = starts, max(end, starts[-1] + 0.04)
            groups, first = [], 0
            for index in range(1, len(starts)):
                if starts[index] - starts[first] >= SEGMENT - 1e-6:
                    groups.append((first, index))
                    first = index
            groups.append((first, len(starts)))
            self.groups = groups
            self.segments = [(starts[a], (starts[b] if b < len(starts) else self.end) - starts[a]) for a, b in groups]
            self.extension = "m4s"
        elif tier == "transcode":
            if not duration:
                raise ValueError("A video without a known length cannot be converted while it plays.")
            count = max(1, math.ceil((duration - 0.1) / SEGMENT))
            self.segments = [(k * SEGMENT, (duration - k * SEGMENT) if k == count - 1 else SEGMENT) for k in range(count)]
            self.starts = [start for start, _ in self.segments]
            self.groups = [(k, k + 1) for k in range(count)]
            self.extension = "ts"
        else:
            raise ValueError(f"Unknown playback tier {tier}")

    # -- the playlist -------------------------------------------------------
    def playlist(self) -> str:
        longest = max(length for _, length in self.segments)
        lines = ["#EXTM3U", f"#EXT-X-VERSION:{7 if self.tier == 'remux' else 3}",
                 f"#EXT-X-TARGETDURATION:{max(1, math.ceil(longest))}", "#EXT-X-MEDIA-SEQUENCE:0",
                 "#EXT-X-PLAYLIST-TYPE:VOD", "#EXT-X-INDEPENDENT-SEGMENTS"]
        if self.tier == "remux":
            lines.append('#EXT-X-MAP:URI="init.mp4"')
        for index, (_, length) in enumerate(self.segments):
            lines += [f"#EXTINF:{length:.6f},", f"s{index}.{self.extension}"]
        lines.append("#EXT-X-ENDLIST")
        return "\n".join(lines) + "\n"

    # -- pieces -------------------------------------------------------------
    def init_segment(self) -> bytes:
        if self.tier != "remux":
            raise LookupError("This video has no init segment.")
        deadline = time.monotonic() + WAIT
        with self.cond:
            self.last_used = time.monotonic()
            while self.init is None:
                self._ensure_producer(self._first_missing(range(len(self.starts))) or 0)
                self._wait(deadline)
            return self.init

    def segment(self, number: int) -> bytes:
        if not 0 <= number < len(self.segments):
            raise LookupError("No such piece of this video.")
        pieces = range(*self.groups[number])
        deadline = time.monotonic() + WAIT
        with self.cond:
            self.last_used = time.monotonic()
            self.requested = self.segments[number][0]
            while True:
                missing = self._first_missing(pieces)
                if missing is None:
                    break
                self._ensure_producer(missing)
                self._wait(deadline)
            data = b"".join(self.done[piece].read_bytes() for piece in pieces)
            self._prune()
            return data

    def close(self) -> None:
        with self.cond:
            self.closed = True
            producer = self.producer
            self._stop_producer()
            self.cond.notify_all()
        if producer is not None:
            try:  # Windows cannot delete the pieces while FFmpeg still has them open
                producer["process"].wait(timeout=5)
            except subprocess.TimeoutExpired:
                producer["process"].kill()
                try:
                    producer["process"].wait(timeout=2)
                except subprocess.TimeoutExpired:
                    pass
        shutil.rmtree(self.folder, ignore_errors=True)

    # -- inside the lock ----------------------------------------------------
    def _first_missing(self, pieces) -> int | None:
        return next((piece for piece in pieces if piece not in self.done or not self.done[piece].is_file()), None)

    def _wait(self, deadline: float) -> None:
        if self.closed:
            raise LookupError("This video was closed.")
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError("The video took too long to prepare for playback.")
        self.cond.wait(min(0.25, remaining))

    def _ensure_producer(self, piece: int) -> None:
        producer = self.producer
        if producer and producer["process"].poll() is None and not producer["stopping"]:
            ahead = self.starts[piece] - self.starts[min(producer["next"], len(self.starts) - 1)]
            first = producer["first"] if producer["first"] is not None else producer["start"]
            if first <= piece and ahead <= LOOKAHEAD:
                return
        if producer and producer["start"] == piece and producer["process"].poll() not in (None, 0) \
                and not producer["stopping"]:
            self.failures[piece] = self.failures.get(piece, 0) + 1
            producer["stopping"] = True  # counted once
            if self.failures[piece] >= 2:
                raise RuntimeError("FFmpeg could not prepare this video: " + " ".join(producer["errors"])[-400:])
        self._start(piece)

    def _start(self, piece: int) -> None:
        self._stop_producer()
        self.runs += 1
        run = self.folder / f"run{self.runs}"
        shutil.rmtree(run, ignore_errors=True)
        run.mkdir(parents=True)
        # Run inside the folder with relative names: FFmpeg puts init.mp4 next to the playlist only when it can
        # split the playlist path, which it cannot with Windows separators.
        process = subprocess.Popen(self.command(piece, run), cwd=run, stdin=subprocess.DEVNULL,
                                   stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, creationflags=NO_WINDOW)
        producer = {"start": piece, "first": None, "next": piece, "process": process, "run": run,
                    "stopping": False, "errors": deque(maxlen=12)}
        self.producer = producer
        threading.Thread(target=self._read_errors, args=(producer,), daemon=True, name="playback-errors").start()
        threading.Thread(target=self._collect, args=(producer,), daemon=True, name="playback-collect").start()

    def _stop_producer(self) -> None:
        producer, self.producer = self.producer, None
        if producer is None:
            return
        producer["stopping"] = True
        if producer["process"].poll() is None:
            producer["process"].terminate()

    def _prune(self) -> None:
        low, high = self.requested - KEEP_BEHIND, self.requested + MAX_AHEAD + LOOKAHEAD
        for piece in [piece for piece in self.done if not low <= self.starts[piece] <= high]:
            self.done.pop(piece).unlink(missing_ok=True)

    # -- the producer -------------------------------------------------------
    def command(self, piece: int, run: Path) -> list[str]:
        """The producer FFmpeg for a run starting at `piece`; it runs inside `run`."""
        video, audio = self.info["video"], self.info.get("audio")
        command = [self.ffmpeg, "-hide_banner", "-nostdin", "-loglevel", "error"]
        if self.tier == "remux":
            command += ["-copyts", *self.readrate]
            # Pieces are placed by their own timestamps (_take), so landing a keyframe early only
            # makes one extra piece; landing late is detected and retried from further back.
            piece = max(0, piece - self.seek_back)
            if piece > 0:
                # Halfway to the next keyframe: with an index (MKV, MP4) the demuxer lands on this one.
                after = self.frames[piece + 1] if piece + 1 < len(self.frames) else self.frames[piece] + 0.5
                command += ["-ss", f"{(self.frames[piece] + after) / 2 - self.info.get('start', 0.0):.6f}"]
            command += ["-i", str(self.path), "-map", f"0:{video['index']}"]
            if audio:
                command += ["-map", f"0:{audio['index']}"]
            command += ["-c:v", "copy"]
            if video["codec"] == "hevc":
                command += ["-tag:v", "hvc1"]
            command += self._sound(audio, mp4_pieces=True)
            command += ["-sn", "-dn", "-output_ts_offset", f"{TS_OFFSET}", "-avoid_negative_ts", "disabled",
                        "-f", "hls", "-hls_time", "0.001", "-hls_segment_type", "fmp4",
                        "-hls_segment_options", "movflags=+frag_discont", "-hls_flags", "temp_file",
                        "-hls_list_size", "0", "-hls_fmp4_init_filename", "init.mp4", "-start_number", str(piece),
                        "-hls_segment_filename", "g%d.m4s", "index.m3u8"]
            return command
        start = self.starts[piece]
        command += [*self.readrate]
        if start > 0:
            command += ["-ss", f"{start:.3f}"]
        command += ["-i", str(self.path), "-map", f"0:{video['index']}"]
        if audio:
            command += ["-map", f"0:{audio['index']}"]
        scale = "scale=-2:'min(ih,1080)'"
        # Deinterlaced and tone-mapped to SDR first (video_encoder.picture_filters), like every export.
        try:
            import video_encoder
            prepare = [item for item in video_encoder.picture_filters(self.ffmpeg, video_encoder.describe(self.ffmpeg, self.path))
                       if item != "format=yuv420p"]
        except (OSError, subprocess.SubprocessError, ValueError, ImportError):
            prepare = []
        scale = ",".join([*prepare, scale])
        if self.encoder == VIDEOTOOLBOX:
            command += ["-vf", f"{scale},format=nv12", "-c:v", VIDEOTOOLBOX, "-b:v", "8M", "-maxrate", "12M",
                        "-bufsize", "16M", "-profile:v", "high", "-g", "100000"]
        else:
            command += ["-vf", f"{scale},format=yuv420p", "-c:v", X264, "-preset", "veryfast", "-crf", "21",
                        "-forced-idr", "1", "-x264-params", "keyint=infinite:scenecut=0"]
        command += ["-force_key_frames", f"expr:gte(t,n_forced*{SEGMENT:g})", *self._sound(audio),
                    "-sn", "-dn", "-output_ts_offset", f"{TS_OFFSET + start:.3f}", "-avoid_negative_ts", "disabled",
                    "-f", "hls", "-hls_time", "0.001", "-hls_segment_type", "mpegts", "-hls_flags", "temp_file",
                    "-hls_list_size", "0", "-start_number", str(piece),
                    "-hls_segment_filename", "s%d.ts", "index.m3u8"]
        return command

    @staticmethod
    def _sound(audio: dict | None, mp4_pieces: bool = False) -> list[str]:
        if not audio:
            return []
        # Only stereo or mono AAC is copied: 5.1 AAC (a channel-layout block in its header) played silent on a
        # MacBook and in Windows Media Player, so it is converted like any other sound.
        if audio.get("codec") in COPY_AUDIO and audio.get("layout") in ("mono", "stereo"):
            # AAC from MPEG-TS carries ADTS headers, which MP4 pieces cannot hold: without this the
            # producer stops at the first piece. AAC already in MP4/MKV form passes through untouched.
            if mp4_pieces and audio.get("codec") == "aac":
                return ["-c:a", "copy", "-bsf:a", "aac_adtstoasc"]
            return ["-c:a", "copy"]
        return ["-c:a", "aac", "-b:a", "192k", "-ac", "2"]

    def _read_errors(self, producer: dict) -> None:
        for line in iter(producer["process"].stderr.readline, b""):
            producer["errors"].append(line.decode("utf-8", "replace").strip())
        producer["process"].stderr.close()

    def _collect(self, producer: dict) -> None:
        """Move finished pieces out of the run folder under their place in the video."""
        run, process = producer["run"], producer["process"]
        pattern = re.compile(r"[gs](\d+)\.(m4s|ts)$")
        try:
            while True:
                ended = process.poll() is not None
                names = sorted((int(match.group(1)), entry) for entry in run.iterdir()
                               if (match := pattern.match(entry.name)))
                for label, entry in names:
                    self._take(producer, label, entry)
                if ended or producer["stopping"]:
                    if ended:
                        # Pieces written just before it exited.
                        for label, entry in sorted((int(match.group(1)), entry) for entry in run.iterdir()
                                                   if (match := pattern.match(entry.name))):
                            self._take(producer, label, entry)
                    break
                with self.cond:
                    if self.producer is producer and \
                            self.starts[min(producer["next"], len(self.starts) - 1)] - self.requested > MAX_AHEAD:
                        self._stop_producer()  # far enough ahead: started again when the player gets closer
                time.sleep(0.1)
        except OSError:
            pass
        finally:
            if process.poll() is None:
                process.terminate()
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
                try:
                    process.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    pass
            with self.cond:
                self.cond.notify_all()
            shutil.rmtree(run, ignore_errors=True)

    def _take(self, producer: dict, label: int, entry: Path) -> None:
        if self.tier == "remux" and self.track is None:
            init = run_init = producer["run"] / "init.mp4"
            if not run_init.is_file():
                return
            data = init.read_bytes()
            track = video_track(data)
            if track is None:
                return
            with self.cond:
                self.init, self.track = data, track
        piece = label
        if self.tier == "remux":
            seen = first_picture_time(entry.read_bytes(), self.track)
            if seen is not None:
                nearest = min(range(len(self.frames)), key=lambda index: abs(self.frames[index] - seen))
                if abs(self.frames[nearest] - seen) <= 0.02:
                    piece = nearest
        with self.cond:
            if producer["first"] is None:
                producer["first"] = piece
                if piece > producer["start"]:
                    # The seek overshot (MPEG-TS has no index): seek further back from now on.
                    self.seek_back = min(self.seek_back + piece - producer["start"], 16)
                    self.cond.notify_all()
            keep = not self.closed and piece < len(self.starts) and not (
                piece in self.done and self.done[piece].is_file())
        if not keep:
            entry.unlink(missing_ok=True)
            return
        target = self.folder / f"p{piece}.{self.extension}"
        os.replace(entry, target)
        with self.cond:
            if self.closed:
                target.unlink(missing_ok=True)
                return
            self.done[piece] = target
            producer["next"] = max(producer["next"], piece + 1)
            self.failures.pop(piece, None)
            self.cond.notify_all()


# ---------------------------------------------------------------------------
# Every video the engine plays
# ---------------------------------------------------------------------------

class Playback:
    """Decides, per video, whether the player opens it directly or as HLS, and runs the HLS sessions."""

    def __init__(self, folder: Path, find_ffmpeg: Callable[[], str], platform: str = sys.platform):
        self.folder, self.find_ffmpeg, self.platform = folder, find_ffmpeg, platform
        self.lock = threading.Lock()
        self.plans: dict[str, tuple[tuple, dict, str]] = {}
        self.frames: dict[str, tuple[tuple, list[float]]] = {}
        self.indexing: dict[str, threading.Event] = {}
        self.sessions: dict[str, tuple[tuple, Session]] = {}
        self.encoder: str | None = None
        self.readrate: list[str] | None = None
        self.support: dict | None = None  # what the player reported it decodes (ui/codecs.js)
        # Videos the player froze or stalled on although they looked playable: always converted, remembered across runs.
        # Only macOS WebKit needs this safety net; Windows (WebView2) and Linux (WebKitGTK/GStreamer) play files
        # directly and a temporary seek hiccup must never blacklist a file for permanent conversion. Remove any stale
        # list left behind by earlier versions.
        self._reloads: dict[str, float] = {}
        if self.platform != "darwin":
            self.unsafe: dict[str, list] = {}
            try:
                (folder / "unsafe_videos.json").unlink(missing_ok=True)
            except OSError:
                pass
        else:
            self.unsafe = self._load_unsafe()
        shutil.rmtree(folder / "sessions", ignore_errors=True)  # left over from a crash

    @property
    def native(self) -> bool:
        """The page plays with the app's own player (libmpv), which opens every video as it is."""
        return bool(self.support and self.support.get("native"))

    @property
    def enabled(self) -> bool:
        """The Mac always converts what WebKit cannot open. Windows and Linux do once their player has said which
        codecs it lacks, and only when it plays HLS: Chromium in WebView2 does; WebKitGTK 2.40 and later do not
        (WebKit turned its HLS off, ui/codecs.js asks), so Linux plays every file directly and says what to install
        when it cannot. Nothing is converted for the app's own player."""
        if self.native:
            return False
        return self.platform == "darwin" or bool(self.support and self.support.get("hls"))

    def set_support(self, value: object) -> dict:
        support = clean_support(value)
        with self.lock:
            if support != self.support:
                self.support = support
                self.plans.clear()  # decided with the old report
        return support

    def problem(self, path: Path) -> str:
        """Why this video cannot play on this computer, when the player lacks a codec and HLS too ("" otherwise)."""
        if self.platform == "darwin" or not self.support or self.support.get("hls") or self.native:
            return ""
        try:
            info = probe(self.find_ffmpeg(), path)
        except (OSError, subprocess.SubprocessError, ValueError):
            return ""
        if tier_for_support(info, self.support) == "direct":
            return ""
        return missing_codecs_message(info, self.support, self.platform)

    @staticmethod
    def _key(path: Path) -> tuple[str, tuple]:
        stat = path.stat()
        return os.path.normcase(str(path.resolve())), (stat.st_size, stat.st_mtime_ns)

    def _load_unsafe(self) -> dict[str, list]:
        try:
            data = json.loads((self.folder / "unsafe_videos.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}
        return {key: list(value) for key, value in data.items() if isinstance(value, list)} if isinstance(data, dict) else {}

    def mark_unsafe(self, path: Path) -> None:
        """The player showed this video wrongly (frozen picture, a seek that never finished): convert it from now on.

        The container and codecs said it would play, so no rule on them can catch it; the player's own behaviour did.
        Windows and Linux never blacklist files for conversion (they reload the original instead)."""
        if self.platform != "darwin":
            return
        key, signature = self._key(path)
        with self.lock:
            self.unsafe[key] = list(signature)
            self.plans.pop(key, None)
            snapshot = dict(self.unsafe)
        try:
            self.folder.mkdir(parents=True, exist_ok=True)
            target = self.folder / "unsafe_videos.json"
            part = self.folder / f".unsafe-{uuid.uuid4().hex[:8]}.part"
            part.write_text(json.dumps(snapshot), encoding="utf-8")
            os.replace(part, target)
        except OSError:
            pass  # still converted for this run

    def escalate(self, path: Path) -> bool:
        """The player stalled on this video: switch it to the safest form. False when it already is in that form
        (converted picture in classic HLS pieces), or on Windows/Linux where direct files are reloaded instead."""
        if self.platform != "darwin":
            return False
        try:
            _, tier = self.plan(path)
        except (OSError, subprocess.SubprocessError, ValueError):
            tier = "direct"
        if tier == "transcode":
            return False
        self.mark_unsafe(path)
        return True

    def should_reload(self, path: Path, cooldown: float = 30.0) -> bool:
        """Windows and Linux stall recovery: allow reloading the original file at the same spot, with a cooldown so a
        truly unreadable file cannot loop."""
        if self.platform == "darwin":
            return False
        key, _ = self._key(path)
        now = time.monotonic()
        with self.lock:
            last = self._reloads.get(key)
            if last is not None and now - last < cooldown:
                return False
            self._reloads[key] = now
            return True

    def is_unsafe(self, path: Path) -> bool:
        if self.platform != "darwin":
            return False
        key, signature = self._key(path)
        with self.lock:
            return self.unsafe.get(key) == list(signature)

    def plan(self, path: Path) -> tuple[dict, str]:
        key, signature = self._key(path)
        with self.lock:
            cached = self.plans.get(key)
        if cached and cached[0] == signature:
            return cached[1], cached[2]
        info = probe(self.find_ffmpeg(), path)
        support = self.support
        tier = choose_tier(info, path.suffix) if self.platform == "darwin" else tier_for_support(info, support or {})
        if self.is_unsafe(path) and info.get("video") and info.get("duration"):
            tier = "transcode"
        with self.lock:
            if support is self.support:
                self.plans[key] = (signature, info, tier)
        return info, tier

    def url(self, token: str, path: Path) -> str:
        """The link the player opens for this video."""
        direct = f"/api/media/{token}"
        if not self.enabled:
            return direct
        try:
            info, tier = self.plan(path)
        except (OSError, subprocess.SubprocessError, ValueError):
            return direct  # the player tries it, and says so if it cannot
        if tier == "direct":
            return direct
        if tier == "remux":  # read the keyframes now, so the playlist is ready when the player asks
            threading.Thread(target=self._prepare_frames, args=(path, info), daemon=True, name="playback-index").start()
        return f"/api/hls/{token}/index.m3u8"

    def _prepare_frames(self, path: Path, info: dict) -> None:
        try:
            self.keyframes(path, info)
        except (OSError, subprocess.SubprocessError, ValueError):
            pass  # the request that needs them reports it

    def keyframes(self, path: Path, info: dict) -> list[float]:
        key, signature = self._key(path)
        while True:
            with self.lock:
                cached = self.frames.get(key)
                if cached and cached[0] == signature:
                    return cached[1]
                running = self.indexing.get(key)
                if running is None:
                    running = self.indexing[key] = threading.Event()
                    owner = True
                else:
                    owner = False
            if not owner:
                running.wait(timeout=1800)
                continue
            try:
                frames = self._load_index(key, signature)
                if frames is None:
                    frames = mkv_keyframes(path, info)
                    if frames is None:
                        frames = keyframes(self.find_ffmpeg(), path, info["video"]["index"])
                    self._save_index(key, signature, frames)
                with self.lock:
                    self.frames[key] = (signature, frames)
                return frames
            finally:
                with self.lock:
                    self.indexing.pop(key, None)
                running.set()

    def _index_file(self, key: str) -> Path:
        return self.folder / "index" / f"{hashlib.sha1(key.encode('utf-8')).hexdigest()}.json"

    def _load_index(self, key: str, signature: tuple) -> list[float] | None:
        try:
            saved = json.loads(self._index_file(key).read_text(encoding="utf-8"))
            if saved.get("signature") == list(signature) and saved.get("frames"):
                return [float(value) for value in saved["frames"]]
        except (OSError, ValueError, TypeError):
            pass
        return None

    def _save_index(self, key: str, signature: tuple, frames: list[float]) -> None:
        target = self._index_file(key)
        try:
            target.parent.mkdir(parents=True, exist_ok=True)
            fd, temporary = tempfile.mkstemp(dir=target.parent, suffix=".tmp")
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                json.dump({"signature": list(signature), "frames": frames}, handle)
            os.replace(temporary, target)
            saved = sorted(target.parent.glob("*.json"), key=lambda entry: entry.stat().st_mtime)
            for old in saved[:-100]:
                old.unlink(missing_ok=True)
        except OSError:
            pass

    def _encoder(self, ffmpeg: str) -> str:
        if self.encoder is None:
            command = [ffmpeg, "-hide_banner", "-nostdin", "-loglevel", "error", "-f", "lavfi",
                       "-i", "testsrc2=size=320x240:rate=25:duration=0.4", "-c:v", VIDEOTOOLBOX, "-f", "null", "-"]
            works = False
            if self.platform == "darwin":
                try:
                    works = subprocess.run(command, stdin=subprocess.DEVNULL, capture_output=True, timeout=30,
                                           creationflags=NO_WINDOW).returncode == 0
                except (OSError, subprocess.SubprocessError):
                    works = False
            self.encoder = VIDEOTOOLBOX if works else X264
        return self.encoder

    def _readrate(self, ffmpeg: str) -> list[str]:
        if self.readrate is None:
            command = [ffmpeg, "-hide_banner", "-nostdin", "-loglevel", "error", "-readrate", READRATE,
                       "-readrate_initial_burst", "10", "-f", "lavfi", "-i", "nullsrc=d=0.1", "-f", "null", "-"]
            try:
                burst = subprocess.run(command, stdin=subprocess.DEVNULL, capture_output=True, timeout=30,
                                       creationflags=NO_WINDOW).returncode == 0
            except (OSError, subprocess.SubprocessError):
                burst = False
            self.readrate = ["-readrate", READRATE] + (["-readrate_initial_burst", "10"] if burst else [])
        return self.readrate

    def session(self, path: Path) -> Session:
        key, signature = self._key(path)
        self._close_idle()
        with self.lock:
            cached = self.sessions.get(key)
        if cached and cached[0] == signature:
            return cached[1]
        info, tier = self.plan(path)
        if tier == "direct":
            raise LookupError("This video plays directly.")
        ffmpeg = self.find_ffmpeg()
        frames = self.keyframes(path, info) if tier == "remux" else None
        if frames and longest_gap(frames, info) > LONGEST_GOP:
            tier, frames = "transcode", None  # keyframes too far apart to seek in: give it a fixed grid
        folder = self.folder / "sessions" / hashlib.sha1(key.encode("utf-8")).hexdigest()[:16]
        session = Session(path, info, tier, ffmpeg, folder, self._encoder(ffmpeg) if tier == "transcode" else X264,
                          frames, self._readrate(ffmpeg))
        with self.lock:
            existing = self.sessions.get(key)
            if existing and existing[0] == signature:
                session.close()
                return existing[1]
            self.sessions[key] = (signature, session)
        if existing:
            existing[1].close()
        return session

    def _close_idle(self) -> None:
        now = time.monotonic()
        with self.lock:
            idle = [key for key, (_, session) in self.sessions.items() if now - session.last_used > IDLE]
            closing = [self.sessions.pop(key)[1] for key in idle]
        for session in closing:
            session.close()

    def forget(self, path: Path) -> None:
        """Stop any session reading this video, before something rewrites it in place."""
        key = os.path.normcase(str(path.resolve()))
        with self.lock:
            cached = self.sessions.pop(key, None)
        if cached:
            cached[1].close()

    def close(self) -> None:
        with self.lock:
            closing = [session for _, session in self.sessions.values()]
            self.sessions.clear()
        for session in closing:
            session.close()
