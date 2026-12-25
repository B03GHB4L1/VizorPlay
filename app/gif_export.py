"""Exporting clips as animated GIFs: quality presets, checks, the FFmpeg command, and a size and time estimate.

A GIF is made from the finished MP4 part (so slow motion, freeze frames, captions, title cards and fades all
carry over) in one FFmpeg pass: the frames are thinned to the GIF's frame rate, scaled down (never up), given a
palette made for that clip (stats_mode=diff favours what moves) and dithered with it. GIFs have no sound.

The estimate comes from GIFs of broadcast match footage (1080p, 60 fps): about 0.175 bytes per pixel per frame
at 64 colours, 0.2 at 128 and 0.225 at 256; making one took 0.124 s per second of clip plus 0.063 s per million
output pixels, on a four-core laptop. ui/gif-estimate.js uses the same numbers.
"""
from __future__ import annotations

import math
from typing import Any

PRESETS: dict[str, dict[str, int]] = {
    "small": {"width": 360, "fps": 10, "colors": 64},
    "standard": {"width": 480, "fps": 12, "colors": 128},
    "high": {"width": 720, "fps": 15, "colors": 256},
}
WIDTH_RANGE = (160, 1280)
FPS_RANGE = (5, 25)
COLOR_RANGE = (16, 256)
MAX_SECONDS = 180.0  # one GIF; past this, export MP4


def _whole(value: Any, low: int, high: int, name: str) -> int:
    try:
        number = float(value)
    except (TypeError, ValueError):
        raise ValueError(f"Choose a GIF {name} from {low} to {high}.") from None
    if not math.isfinite(number) or number != int(number) or not low <= number <= high:
        raise ValueError(f"Choose a GIF {name} from {low} to {high}.")
    return int(number)


def clean_gif_options(value: Any) -> dict[str, Any]:
    """{"quality", "width", "fps", "colors", "loop"}: a preset, or a custom width, frame rate and colour count."""
    options = value if isinstance(value, dict) else {}
    quality = str(options.get("quality") or "standard")
    if quality in PRESETS:
        chosen = dict(PRESETS[quality])
    elif quality == "custom":
        chosen = {
            "width": _whole(options.get("width"), *WIDTH_RANGE, "width"),
            "fps": _whole(options.get("fps"), *FPS_RANGE, "frame rate"),
            "colors": _whole(options.get("colors"), *COLOR_RANGE, "number of colours"),
        }
        chosen["width"] -= chosen["width"] % 2
    else:
        raise ValueError("Choose a GIF quality: small, standard, high or custom.")
    loop = options.get("loop", True)
    if not isinstance(loop, bool):
        raise ValueError("Choose whether the GIF loops.")
    return {"quality": quality, **chosen, "loop": loop}


def gif_filter(options: dict[str, Any]) -> str:
    width, fps, colors = int(options["width"]), int(options["fps"]), int(options["colors"])
    return (f"fps={fps},scale='min({width},iw)':-2:flags=lanczos,split[a][b];"
            f"[a]palettegen=max_colors={colors}:stats_mode=diff[p];"
            f"[b][p]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle")


def gif_command(ffmpeg: str, source: str, target: str, options: dict[str, Any]) -> list[str]:
    """FFmpeg arguments that turn one finished clip into a GIF (-loop 0 plays forever, -1 plays once)."""
    return [ffmpeg, "-y", "-hide_banner", "-loglevel", "error", "-nostdin", "-i", source, "-an",
            "-vf", gif_filter(options), "-loop", "0" if options.get("loop", True) else "-1", "-f", "gif", target]


def bytes_per_pixel(colors: int) -> float:
    return 0.175 + (math.log2(max(2, colors)) - 6) * 0.025


def estimate(seconds: float, options: dict[str, Any], aspect: float = 16 / 9) -> dict[str, float]:
    """{"bytes", "make_seconds"} for one GIF of `seconds` of match footage. A rough guide, not a promise."""
    width = int(options["width"])
    height = max(2, round(width / aspect))
    pixels_per_second = width * height * int(options["fps"])
    return {
        "bytes": seconds * pixels_per_second * bytes_per_pixel(int(options["colors"])),
        "make_seconds": seconds * (0.124 + pixels_per_second * 0.063e-6),
    }


def check_length(seconds: float, what: str) -> None:
    if seconds > MAX_SECONDS:
        raise ValueError(f"{what} would be a {seconds / 60:.1f}-minute GIF. GIFs are limited to "
                         f"{MAX_SECONDS / 60:.0f} minutes: export it as MP4, or split it into shorter GIFs.")
