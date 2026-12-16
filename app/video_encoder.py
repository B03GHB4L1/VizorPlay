"""Choose the H.264 encoder for clips: the graphics card when it works, x264 otherwise.

docs/EXPORT_SPEED_PLAN.md. NVIDIA NVENC measured 3x faster than x264
`veryfast` on a real 1080p50 match with equal or better quality (VMAF 97.8 vs
96.1) when its constant-quality level is the x264 CRF plus 7. Other hardware
encoders (Quick Sync, AMF, VideoToolbox) are not used until their quality
mapping has been measured on real hardware.

Detection runs a tiny test encode once per FFmpeg binary and is cached. A
working hardware encoder can still fail on a particular source (for example
10-bit or 4:2:2 video); callers fall back to x264 and say so in their log.
"""
from __future__ import annotations

import os
import shutil
import subprocess
import sys
import tempfile
import threading
import re
import time
from fractions import Fraction
from pathlib import Path
from typing import Optional

SOFTWARE = "libx264"
NVENC = "h264_nvenc"
QSV = "h264_qsv"
AMF = "h264_amf"
VIDEOTOOLBOX = "h264_videotoolbox"
VAAPI = "h264_vaapi"
VAAPI_DEVICE = "/dev/dri/renderD128"
SETTINGS = ("auto", "software")
CQ_OFFSET = 7  # NVENC CQ = x264 CRF + 7 (measured; see the plan)
RETRY_AFTER = 300  # seconds before a failed probe is tried again (the card may have been busy)
_cache: dict[str, dict] = {}
_live_cache: dict[tuple[str, str], dict] = {}
_ddagrab_cache: dict[str, dict] = {}
_lock = threading.Lock()


class HardwareEncodeError(RuntimeError):
    """A hardware encode failed; the caller should redo the work with x264."""


_probe_cache: dict[tuple, str] = {}
_filter_cache: dict[str, set] = {}
_sound_cache = _probe_cache  # older name, cleared by tests


def _probe_text(ffmpeg: str, source: str | os.PathLike) -> str:
    """FFmpeg's description of the file (no ffprobe is bundled), cached while the file is unchanged."""
    path = os.path.abspath(str(source))
    try:
        stat = os.stat(path)
        key: tuple = (path, stat.st_size, stat.st_mtime_ns)
    except OSError:
        key = (path,)
    with _lock:
        if key in _probe_cache:
            return _probe_cache[key]
    result = subprocess.run([ffmpeg, "-hide_banner", "-nostdin", "-i", path], stdin=subprocess.DEVNULL,
                            capture_output=True, text=True, errors="replace", timeout=60,
                            creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0)
    text = result.stderr or ""
    with _lock:
        _probe_cache[key] = text
    return text


def sound_map(ffmpeg: str, source: str | os.PathLike) -> list[str]:
    """`-map` arguments for the sound track the player plays: the one marked default, else the first.

    MKV files often hold several tracks (a silent or commentary track first, the main one flagged default);
    "0:a:0" would export the first, so a clip the app plays with sound could export silent. Empty when the
    file has no sound."""
    from playback import parse_probe

    audio = parse_probe(_probe_text(ffmpeg, source))["audio"]
    return ["-map", f"0:{audio['index']}"] if audio else []


# Frame rates written as FFmpeg prints them, and the exact rate they stand for.
_NTSC = {"23.98": "24000/1001", "23.976": "24000/1001", "29.97": "30000/1001", "47.95": "48000/1001",
         "59.94": "60000/1001", "119.88": "120000/1001"}
EIGHT_BIT_420 = {"yuv420p", "yuvj420p", "nv12"}


def describe(ffmpeg: str, source: str | os.PathLike) -> dict:
    """The picture as players will show it: size after rotation, frame rate, pixel format, HDR, interlacing.

    Read from `ffmpeg -i`. `rate` is the frame rate as FFmpeg takes it ("30000/1001", "25"); 0 when unknown."""
    text = _probe_text(ffmpeg, source)
    line = next((item for item in text.splitlines() if " Video: " in item and "attached pic" not in item), "")
    size = re.search(r", (\d{2,5})x(\d{2,5})", line)
    width, height = (int(size[1]), int(size[2])) if size else (0, 0)
    fps = re.search(r", (\d+(?:\.\d+)?) fps", line) or re.search(r", (\d+(?:\.\d+)?) tbr", line)
    rate = _NTSC.get(fps[1], fps[1]) if fps else "0"
    # The nominal rate (tbr): for a phone clip whose rate varies, "fps" is an average such as 22.69, while the
    # camera's own rate keeps every frame when the clip is made constant.
    nominal = re.search(r", (\d+(?:\.\d+)?) tbr", line)
    nominal_rate = _NTSC.get(nominal[1], nominal[1]) if nominal else rate
    # "yuv420p(tv, bt709, top coded first (swapped))": the details may hold one level of brackets themselves
    details = r"(?:\(((?:[^()]|\([^()]*\))*)\))?"
    pixels = re.search(r"\), ([a-z0-9]+)" + details + r", \d{2,5}x\d{2,5}", line) or \
        re.search(r", ([a-z0-9]+)" + details + r", \d{2,5}x\d{2,5}", line)
    pix_fmt, colour = (pixels[1], pixels[2] or "") if pixels else ("", "")
    interlaced = bool(re.search(r"(top|bottom) (coded )?first", colour))
    rotation = re.search(r"rotation of (-?\d+(?:\.\d+)?) degrees", text)
    turned = int(round(float(rotation[1]))) % 360 if rotation else 0
    if turned in (90, 270):
        width, height = height, width
    audio = re.search(r"Audio: .*?, (\d{4,6}) Hz", text)
    return {
        "width": width, "height": height, "rate": rate, "fps": float(Fraction(rate)) if rate != "0" else 0.0,
        "nominal_rate": nominal_rate,
        # The constant rate a cut is made at: the nominal one, except for interlaced video, whose nominal rate
        # often counts fields (1080i "25 fps, 50 tbr") while one deinterlaced frame is made per frame.
        "play_rate": rate if interlaced else nominal_rate,
        "pix_fmt": pix_fmt,
        # PQ (HDR10, Dolby Vision base layer) or HLG: shown washed out unless converted to SDR
        "hdr": "pq" if "smpte2084" in colour else ("hlg" if "arib-std-b67" in colour else ""),
        # "top first", "bottom first", "top coded first (swapped)"...: broadcast 1080i/576i
        "interlaced": interlaced,
        "rotation": turned,
        "sample_rate": int(audio[1]) if audio else 0,
    }


def frame_rate_varies(ffmpeg: str, source: str | os.PathLike, timeout: float = 600) -> bool:
    """True when the frames are not evenly spaced (phones record this way): a frame number would not match a time.

    Reads the picture's packet timestamps only (no decoding). More than 2% of gaps 25% away from the usual gap counts
    as varying; a few uneven gaps (a dropped frame) do not."""
    command = [ffmpeg, "-hide_banner", "-nostdin", "-loglevel", "error", "-i", str(source), "-map", "0:v:0",
               "-c", "copy", "-f", "framecrc", "-"]
    result = subprocess.run(command, stdin=subprocess.DEVNULL, capture_output=True, text=True, errors="replace",
                            timeout=timeout, creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0)
    times = []
    for line in result.stdout.splitlines():
        fields = [field.strip() for field in line.split(",")]
        if line and not line.startswith("#") and len(fields) >= 3 and fields[2].lstrip("-").isdigit():
            times.append(int(fields[2]))
    times.sort()
    gaps = [b - a for a, b in zip(times, times[1:]) if b > a]
    if len(gaps) < 10:
        return False
    usual = sorted(gaps)[len(gaps) // 2]
    uneven = sum(1 for gap in gaps if abs(gap - usual) > usual / 4)
    return uneven > len(gaps) * 0.02


_fps_mode_cache: dict[str, bool] = {}


def constant_rate_args(ffmpeg: str, rate: str) -> list[str]:
    """Output options for a constant frame rate. FFmpeg 5.1 renamed -vsync to -fps_mode; the system FFmpeg of
    Ubuntu 22.04 (4.4), used on Linux for captions and title cards, knows only -vsync."""
    key = os.path.abspath(ffmpeg)
    with _lock:
        known = _fps_mode_cache.get(key)
    if known is None:
        try:
            text = subprocess.run([ffmpeg, "-hide_banner", "-h", "long"], capture_output=True, text=True, timeout=30,
                                  errors="replace", creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0).stdout
        except (OSError, subprocess.SubprocessError):
            text = ""
        # An FFmpeg whose help cannot be read is assumed current, as the bundled builds are.
        known = "-fps_mode" in text or not text
        with _lock:
            _fps_mode_cache[key] = known
    return ["-fps_mode" if known else "-vsync", "cfr", "-r", rate]


def has_filter(ffmpeg: str, name: str) -> bool:
    key = os.path.abspath(ffmpeg)
    with _lock:
        found = _filter_cache.get(key)
    if found is None:
        try:
            text = subprocess.run([ffmpeg, "-hide_banner", "-filters"], capture_output=True, text=True, timeout=30,
                                  errors="replace", creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0).stdout
        except (OSError, subprocess.SubprocessError):
            text = ""
        found = {parts[1] for parts in (line.split() for line in text.splitlines()) if len(parts) >= 3}
        with _lock:
            _filter_cache[key] = found
    return name in found


def picture_filters(ffmpeg: str, info: dict, target: Optional[dict] = None,
                    cover: Optional[list] = None) -> list[str]:
    """Filters that turn this picture into one every player shows: progressive, SDR, 8-bit 4:2:0, and (for the parts
    of one reel) the reel's size. Empty for an ordinary 8-bit SDR progressive picture that already fits.
    `cover`: the match's cover boxes (cover_boxes), drawn on the source picture before it is scaled."""
    chain = []
    if info.get("interlaced"):
        chain.append("bwdif=mode=send_frame:deint=interlaced")
    if info.get("hdr"):
        if has_filter(ffmpeg, "zscale") and has_filter(ffmpeg, "tonemap"):
            chain.append("zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=hable:desat=0,"
                         "zscale=t=bt709:m=bt709:r=tv")
        else:  # this FFmpeg cannot tone-map: the picture plays, but looks flat
            chain.append("colorspace=all=bt709:iall=bt2020:fast=1")
    if cover:
        import cover_boxes
        boxes = cover_boxes.cover_filter(cover_boxes.clean_boxes(cover, strict=False), int(info.get("height") or 1080))
        if boxes:
            chain.append(boxes)
    if target and target.get("width") and (info.get("width"), info.get("height")) != (target["width"], target["height"]):
        width, height = target["width"], target["height"]
        chain.append(f"scale={width}:{height}:force_original_aspect_ratio=decrease,"
                     f"pad={width}:{height}:(ow-iw)/2:(oh-ih)/2,setsar=1")
    if chain or info.get("pix_fmt") not in EIGHT_BIT_420:
        chain.append("format=yuv420p")
    return chain


def cut_args(encoder: str, ffmpeg: str, crf: int, preset: str, source: str | os.PathLike,
             target: Optional[dict] = None, cover: Optional[list] = None) -> tuple[list[str], list[str]]:
    """(arguments before -i, picture and sound output arguments) for one cut of `source`.

    Every cut comes out 8-bit 4:2:0 H.264 at a constant frame rate, with 48 kHz stereo sound, so any player opens
    it and the parts of a reel (perhaps from different files) join without a change of format part-way. `target`
    is the reel's picture (`describe` of its main video); without one a cut keeps its own size and rate.
    `cover`: the cover boxes of the match the footage belongs to (cover_boxes)."""
    info = describe(ffmpeg, source)
    before, video = video_args(encoder, ffmpeg, crf, preset)
    chain = picture_filters(ffmpeg, info, target, cover)
    if (chain or info.get("rotation")) and "-hwaccel_output_format" in before:
        before = ["-hwaccel", "cuda"]  # frames come back to the processor for the filters (and rotation)
    rate = (target or {}).get("play_rate") or info.get("play_rate") or "0"
    output = list(video)
    if chain:
        output += ["-vf", ",".join(chain)]
    elif encoder == SOFTWARE:
        output += ["-pix_fmt", "yuv420p"]
    if rate != "0":
        output += constant_rate_args(ffmpeg, rate)
    return before, output + ["-ac", "2", "-ar", "48000"]


def find_ffmpeg() -> str:
    """The FFmpeg every cut uses: the bundled, tested build first, then PATH.

    A system FFmpeg can be old or built without libx264, so it is only a
    fallback when the bundled one is missing."""
    try:
        import imageio_ffmpeg
        bundled = imageio_ffmpeg.get_ffmpeg_exe()
        if bundled and os.path.isfile(bundled):
            return bundled
    except Exception:
        pass
    found = shutil.which("ffmpeg")
    if found:
        return found
    raise ValueError("FFmpeg not found. Reinstall VizorPlay, or install FFmpeg.")


def find_text_ffmpeg(preferred: str) -> Optional[str]:
    """An FFmpeg that can draw captions and title cards (the drawtext filter), or None.

    The bundled build is kept when it can. The Linux build imageio-ffmpeg ships has no drawtext, so there the
    system FFmpeg (a dependency of the .deb) is used for jobs with text."""
    if has_filter(preferred, "drawtext"):
        return preferred
    found = shutil.which("ffmpeg")
    if found and os.path.abspath(found) != os.path.abspath(preferred) and has_filter(found, "drawtext"):
        return found
    return None


def no_text_ffmpeg_message() -> str:
    if sys.platform.startswith("linux"):
        return ("This FFmpeg cannot draw text, so captions and title cards cannot be made. Turn them off, or install "
                "your system's FFmpeg (on Ubuntu: sudo apt install ffmpeg).")
    return "This FFmpeg cannot draw text, so captions and title cards cannot be made. Turn them off, or reinstall VizorPlay."


def _quiet(command: list[str], timeout: float = 30) -> bool:
    flags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
    try:
        return subprocess.run(command, stdin=subprocess.DEVNULL, capture_output=True, timeout=timeout,
                              creationflags=flags).returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


def probe(ffmpeg: str) -> dict:
    """{"encoder": NVENC or None, "cuda_decode": bool}, tested once per binary.

    A working encoder is remembered for the session. A failure is retried after
    RETRY_AFTER seconds, because other software (a game, a streaming app) can
    hold every encoder session for a while."""
    key = os.path.abspath(ffmpeg)
    with _lock:
        cached = _cache.get(key)
        if cached and (cached["encoder"] or time.monotonic() - cached["checked"] < RETRY_AFTER):
            return cached
        result = {"encoder": None, "cuda_decode": False, "checked": time.monotonic()}
        base = [ffmpeg, "-hide_banner", "-loglevel", "error", "-nostdin"]
        with tempfile.TemporaryDirectory(prefix="vizorplay-encoder-") as name:
            sample = Path(name) / "sample.mp4"
            made = _quiet(base + ["-f", "lavfi", "-i", "testsrc2=size=320x240:rate=25:duration=0.4",
                                  "-pix_fmt", "yuv420p", "-c:v", "libx264", "-preset", "ultrafast", str(sample)])
            if made and _quiet(base + ["-i", str(sample), "-c:v", NVENC, "-preset", "p5", "-f", "null", "-"]):
                result["encoder"] = NVENC
                result["cuda_decode"] = _quiet(base + ["-hwaccel", "cuda", "-hwaccel_output_format", "cuda",
                                                       "-i", str(sample), "-c:v", NVENC, "-preset", "p5",
                                                       "-f", "null", "-"])
        _cache[key] = result
        return result


def resolve(setting: str, ffmpeg: str) -> str:
    """The encoder to use for a job: NVENC or libx264."""
    forced = (os.environ.get("VIZORPLAY_VIDEO_ENCODER") or "").strip().lower()
    if forced == "software" or setting == "software":
        return SOFTWARE
    return probe(ffmpeg)["encoder"] or SOFTWARE


def video_args(encoder: str, ffmpeg: str, crf: int, preset: str) -> tuple[list[str], list[str]]:
    """(arguments before -i, video output arguments) for one cut."""
    crf = max(16, min(30, int(crf)))
    if encoder == NVENC:
        before = ["-hwaccel", "cuda", "-hwaccel_output_format", "cuda"] if probe(ffmpeg)["cuda_decode"] else []
        return before, ["-c:v", NVENC, "-preset", "p5", "-rc", "vbr", "-cq", str(crf + CQ_OFFSET), "-b:v", "0",
                        "-spatial-aq", "1"]
    return [], ["-c:v", SOFTWARE, "-preset", preset, "-crf", str(crf), "-threads", "0"]


def label(encoder: str) -> str:
    return {
        NVENC: "graphics card (NVIDIA NVENC)",
        QSV: "graphics card (Intel Quick Sync)",
        AMF: "graphics card (AMD AMF)",
        VIDEOTOOLBOX: "graphics card (Apple VideoToolbox)",
        VAAPI: "graphics card (VA-API)",
    }.get(encoder, "software (x264)")


def live_label(encoder: str) -> str:
    """Short phrase for the live recording bar: graphics card or processor."""
    return "processor" if encoder == SOFTWARE else "graphics card"


def live_candidates(platform: str | None = None) -> list[str]:
    """Hardware H.264 encoders to try for live recording, in preference order for this OS."""
    target = sys.platform if platform is None else platform
    if target.startswith("win"):
        return [NVENC, QSV, AMF]
    if target == "darwin":
        return [VIDEOTOOLBOX]
    return [VAAPI, NVENC]


def live_video_args(encoder: str, segment_seconds: int = 2, capture: bool = True) -> list[str]:
    """Video encoder flags for live 2-second fMP4 HLS recording (docs/LIVE_HARDWARE_ENCODING.md)."""
    keyframes = ["-force_key_frames", f"expr:gte(t,n_forced*{segment_seconds})"]
    if encoder == NVENC:
        return ["-c:v", NVENC, "-preset", "p4", "-tune", "ll", "-rc", "vbr", "-cq", "30", "-b:v", "0",
                "-forced-idr", "1", *keyframes]
    if encoder == QSV:
        return ["-c:v", QSV, "-preset", "veryfast", "-global_quality", "26", "-forced-idr", "1", *keyframes]
    if encoder == AMF:
        return ["-c:v", AMF, "-quality", "speed", "-rc", "cqp", "-qp_i", "24", "-qp_p", "24", *keyframes]
    if encoder == VIDEOTOOLBOX:
        return ["-c:v", VIDEOTOOLBOX, "-realtime", "1", "-q:v", "65", *keyframes]
    if encoder == VAAPI:
        return ["-c:v", VAAPI, "-qp", "25", *keyframes]
    if capture:
        return ["-c:v", SOFTWARE, "-preset", "veryfast", "-tune", "zerolatency", "-crf", "23", *keyframes]
    return ["-c:v", SOFTWARE, "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p", *keyframes]


def _probe_live_encoder(ffmpeg: str, encoder: str) -> bool:
    base = [ffmpeg, "-hide_banner", "-loglevel", "error", "-nostdin"]
    source = ["-f", "lavfi", "-i", "testsrc2=size=320x240:rate=25:duration=0.4"]
    if encoder == VAAPI:
        if not os.path.exists(VAAPI_DEVICE):
            return False
        cmd = base + ["-vaapi_device", VAAPI_DEVICE, *source, "-vf", "format=nv12,hwupload",
                      *live_video_args(encoder), "-f", "null", "-"]
    else:
        cmd = base + [*source, "-pix_fmt", "nv12" if encoder in (NVENC, QSV, AMF) else "yuv420p",
                      *live_video_args(encoder), "-f", "null", "-"]
    return _quiet(cmd, timeout=20)


def probe_live(ffmpeg: str, setting: str = "auto", platform: str | None = None) -> str:
    """First working hardware H.264 encoder for live recording, or libx264 (cached per binary)."""
    forced = (os.environ.get("VIZORPLAY_VIDEO_ENCODER") or "").strip().lower()
    if forced == "software" or setting == "software":
        return SOFTWARE
    target = sys.platform if platform is None else platform
    key = (os.path.abspath(ffmpeg), target)
    with _lock:
        cached = _live_cache.get(key)
        if cached and (cached["encoder"] != SOFTWARE or time.monotonic() - cached["checked"] < RETRY_AFTER):
            return cached["encoder"]
    chosen = SOFTWARE
    for candidate in live_candidates(target):
        if _probe_live_encoder(ffmpeg, candidate):
            chosen = candidate
            break
    with _lock:
        _live_cache[key] = {"encoder": chosen, "checked": time.monotonic()}
    return chosen


def probe_ddagrab(ffmpeg: str, platform: str | None = None) -> bool:
    """True on Windows when GPU desktop duplication (ddagrab) actually captures a frame."""
    target = sys.platform if platform is None else platform
    if not target.startswith("win") or not has_filter(ffmpeg, "ddagrab"):
        return False
    key = os.path.abspath(ffmpeg)
    with _lock:
        cached = _ddagrab_cache.get(key)
        if cached and (cached["ok"] or time.monotonic() - cached["checked"] < RETRY_AFTER):
            return cached["ok"]
    ok = _quiet([ffmpeg, "-hide_banner", "-loglevel", "error", "-nostdin", "-f", "lavfi",
                 "-i", "ddagrab=framerate=30:draw_mouse=1", "-frames:v", "1",
                 "-vf", "hwdownload,format=bgra", "-f", "null", "-"], timeout=10)
    with _lock:
        _ddagrab_cache[key] = {"ok": ok, "checked": time.monotonic()}
    return ok


def workers(encoder: str) -> int:
    """Clips cut at once. x264 already uses every core (more workers measured
    no faster for 13 s clips and slower for long ones); NVENC gains a little
    from two, and consumer cards limit concurrent sessions."""
    return 2 if encoder == NVENC else 1
