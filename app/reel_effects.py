"""What a reel adds to its clips: slow motion, a held (frozen) frame, a caption, fades, and title cards.

Each part of a reel is still cut on its own (clipmaker_core.cut_clip_ffmpeg) and the parts are joined by stream
copy, so every effect is made inside the part: a slowed clip is longer, a freeze adds its hold, a fade goes to and
from black within the part. Text is drawn by FFmpeg's drawtext from files in the job's working folder ("font.ttf",
"cap_0001.txt"), so no path or caption text has to be escaped inside a filter graph.
"""
from __future__ import annotations

import math
import re
import textwrap
from fractions import Fraction
from typing import Any, Optional

SPEEDS = (0.25, 0.5, 0.75, 1.0)
MIN_HOLD, MAX_HOLD = 0.5, 10.0
MAX_CAPTION = 160
MAX_CARD_TITLE, MAX_CARD_SUBTITLE = 80, 120
CARD_SECONDS = (1.0, 10.0)
FADES = (0.0, 0.25, 0.5, 1.0)
FONT_FILE = "font.ttf"
CARD_INK = "0x11130f"   # the brand's ink
CARD_ACCENT = "0xbdf51e"  # the brand's lime

_CONTROL = re.compile(r"[\x00-\x08\x0b-\x1f\x7f]")


def clean_text(value: Any, limit: int) -> str:
    """One line of plain text: control characters dropped, spaces collapsed, at most `limit` characters."""
    text = _CONTROL.sub(" ", str(value or ""))
    return re.sub(r"\s+", " ", text).strip()[:limit]


def clean_window_effects(item: dict[str, Any], start: float, end: float) -> dict[str, Any]:
    """The effects of one requested clip window, checked. Raises ValueError for a value out of range."""
    effects: dict[str, Any] = {}
    caption = clean_text(item.get("caption"), MAX_CAPTION)
    if caption:
        effects["caption"] = caption
    if item.get("speed") not in (None, ""):
        try:
            speed = float(item["speed"])
        except (TypeError, ValueError):
            raise ValueError("Clip speed must be 1, 0.75, 0.5 or 0.25.") from None
        if not any(abs(speed - allowed) < 1e-9 for allowed in SPEEDS):
            raise ValueError("Clip speed must be 1, 0.75, 0.5 or 0.25.")
        if speed < 1:
            effects["speed"] = speed
    if item.get("freeze_at") not in (None, "") or item.get("freeze_hold") not in (None, ""):
        try:
            at = float(item.get("freeze_at"))
            hold = float(item.get("freeze_hold"))
        except (TypeError, ValueError):
            raise ValueError("A freeze frame needs a time inside the clip and a hold of 0.5 to 10 seconds.") from None
        if not (math.isfinite(at) and math.isfinite(hold)) or not MIN_HOLD <= hold <= MAX_HOLD:
            raise ValueError("A freeze frame needs a time inside the clip and a hold of 0.5 to 10 seconds.")
        if not start <= at <= end:
            raise ValueError("A clip's freeze frame must be inside the clip.")
        effects["freeze_at"] = at
        effects["freeze_hold"] = hold
    return effects


def clean_card(value: Any) -> Optional[dict[str, str]]:
    """A title card ({"title", "subtitle"}) or None when it has no title."""
    if not isinstance(value, dict):
        return None
    title = clean_text(value.get("title"), MAX_CARD_TITLE)
    if not title:
        return None
    return {"title": title, "subtitle": clean_text(value.get("subtitle"), MAX_CARD_SUBTITLE)}


def clean_card_seconds(value: Any) -> float:
    try:
        seconds = float(value)
    except (TypeError, ValueError):
        return 3.0
    if not math.isfinite(seconds):
        return 3.0
    return max(CARD_SECONDS[0], min(CARD_SECONDS[1], seconds))


def clean_fade(value: Any) -> float:
    try:
        fade = float(value)
    except (TypeError, ValueError):
        return 0.0
    return fade if any(abs(fade - allowed) < 1e-9 for allowed in FADES) else 0.0


def frame_rate(rate: str) -> Fraction:
    """The reel's frame rate ("30000/1001", "25"); 25 when it is not known."""
    try:
        value = Fraction(str(rate))
    except (ValueError, ZeroDivisionError):
        value = Fraction(0)
    return value if value > 0 else Fraction(25)


def tempo_filters(speed: float) -> list[str]:
    """atempo takes 0.5 to 100, so a quarter speed is two halvings."""
    if speed >= 1:
        return []
    if abs(speed - 0.25) < 1e-9:
        return ["atempo=0.5", "atempo=0.5"]
    return [f"atempo={speed:g}"]


def output_seconds(duration: float, effects: dict[str, Any]) -> float:
    """How long the part plays: slowed, plus the freeze's hold."""
    return duration / float(effects.get("speed") or 1.0) + float(effects.get("freeze_hold") or 0.0)


def write_text(path: str, text: str) -> None:
    """A text file for drawtext. Line ends stay "\n": Windows' "\r\n" is drawn as two line breaks."""
    with open(path, "w", encoding="utf-8", newline="\n") as handle:
        handle.write(text)


def wrap_caption(text: str, width: int, font_size: int) -> str:
    """At most two lines that fit the picture (Geist Mono is 0.6 em wide); longer text ends in an ellipsis."""
    per_line = max(12, int(width * 0.86 / (font_size * 0.6)))
    lines = textwrap.wrap(text, per_line) or [""]
    if len(lines) > 2:
        lines = [lines[0], textwrap.shorten(" ".join(lines[1:]), per_line, placeholder="…")]
    return "\n".join(lines)


def caption_size(height: int) -> int:
    return max(16, round((height or 1080) * 0.042))


def _fades(kind: str, seconds: float, fade: float) -> list[str]:
    if fade <= 0 or seconds <= fade * 2:
        return []
    name = "fade" if kind == "video" else "afade"
    return [f"{name}=t=in:st=0:d={fade:g}", f"{name}=t=out:st={seconds - fade:.3f}:d={fade:g}"]


def part_graph(picture: list[str], duration: float, rate: str, effects: dict[str, Any], *, start: float,
               caption_file: str = "", fade: float = 0.0, height: int = 1080, sound: bool = True) -> tuple[str, float]:
    """(-filter_complex graph making [v] and [a], seconds the part plays) for one clip with effects.

    `picture` is the clip's own picture chain (video_encoder.picture_filters); `start` is where the clip begins
    in the source, so the freeze time (source seconds) becomes a frame of the part. The input is cut to the
    clip with -ss/-t before -i, so the graph sees the clip only."""
    speed = float(effects.get("speed") or 1.0)
    hold = float(effects.get("freeze_hold") or 0.0)
    fps = frame_rate(rate)
    rate_text = f"{fps.numerator}/{fps.denominator}"
    seconds = output_seconds(duration, effects)

    video = list(picture)
    if speed < 1:
        video.append(f"setpts=PTS/{speed:g}")
    freeze_out = None
    if hold > 0 and "freeze_at" in effects:
        freeze_out = max(0.0, min(duration, float(effects["freeze_at"]) - start)) / speed
        first = round(freeze_out * fps)
        frames = max(1, round(hold * fps))
        # Even frames first, so the held frame is a frame number; then one frame repeated, then fresh times.
        video += [f"fps={rate_text}", f"loop=loop={frames}:size=1:start={first}", f"setpts=N/({rate_text})/TB"]
    if caption_file:
        size = caption_size(height)
        video.append(
            f"drawtext=fontfile={FONT_FILE}:textfile={caption_file}:expansion=none:fontcolor=white:fontsize={size}"
            f":line_spacing={round(size * 0.25)}:box=1:boxcolor=black@0.62:boxborderw={round(size * 0.45)}"
            f":x=(w-text_w)/2:y=h-text_h-h*0.08")
    video += _fades("video", seconds, fade)
    video += [f"trim=end={seconds:.3f}", "format=yuv420p"]

    if sound:
        audio = ["aresample=48000", "aformat=sample_fmts=fltp:channel_layouts=stereo", *tempo_filters(speed)]
        head = "[0:a:0]" + ",".join(audio)
        if freeze_out is not None:
            # The sound stops for the hold: the part before, silence, the part after.
            head += (f",asplit=2[s1][s2];[s1]atrim=end={freeze_out:.3f},asetpts=PTS-STARTPTS[p1];"
                     f"[s2]atrim=start={freeze_out:.3f},asetpts=PTS-STARTPTS[p2];"
                     f"aevalsrc=0:c=stereo:s=48000:d={hold:.3f},aformat=sample_fmts=fltp:channel_layouts=stereo[z];"
                     f"[p1][z][p2]concat=n=3:v=0:a=1")
    else:
        head = f"aevalsrc=0:c=stereo:s=48000:d={seconds:.3f}"
    tail = [*_fades("audio", seconds, fade), "apad", f"atrim=end={seconds:.3f}"]
    graph = f"[0:v:0]{','.join(video)}[v];{head},{','.join(tail)}[a]"
    return graph, seconds


def card_sizes(height: int) -> tuple[int, int]:
    """The title's and the subtitle's font size."""
    return max(24, round(height * 0.075)), max(16, round(height * 0.04))


def card_texts(card: dict[str, str], width: int, height: int) -> tuple[str, str]:
    """The card's title and subtitle, each on at most two lines that fit the picture."""
    def centred(text: str, size: int) -> str:
        lines = wrap_caption(text, width, size).split("\n")  # one width for every character, so spaces centre a line
        return "\n".join(line.center(max(map(len, lines))).rstrip() for line in lines)

    title, sub = card_sizes(height)
    return centred(card["title"], title), centred(card["subtitle"], sub) if card.get("subtitle") else ""


def card_graph(card: dict[str, str], seconds: float, width: int, height: int, fade: float,
               title_file: str, subtitle_file: str = "") -> str:
    """A title card from a plain colour input [0:v]: title in white, subtitle in the brand lime, a short lime bar."""
    title, sub = card_sizes(height)
    # A second title line moves the bar up and the subtitle down by half a line each (Geist Mono's is 1.3 em).
    title_text, _subtitle = card_texts(card, width, height)
    spacing = round(title * 0.2)
    extra = round(title_text.count("\n") * (title * 1.3 + spacing) / 2)
    bar_w, bar_h = round(width * 0.06), max(4, round(height * 0.008))
    parts = [
        f"drawbox=x=(iw-{bar_w})/2:y=ih/2-{title + extra}-{bar_h * 4}:w={bar_w}:h={bar_h}:color={CARD_ACCENT}:t=fill",
        f"drawtext=fontfile={FONT_FILE}:textfile={title_file}:expansion=none:fontcolor=white:fontsize={title}"
        f":line_spacing={spacing}:x=(w-text_w)/2:y=h/2-text_h/2-{round(sub * 0.5) if subtitle_file else 0}",
    ]
    if subtitle_file:
        parts.append(f"drawtext=fontfile={FONT_FILE}:textfile={subtitle_file}:expansion=none:fontcolor={CARD_ACCENT}"
                     f":fontsize={sub}:line_spacing={round(sub * 0.25)}:x=(w-text_w)/2:y=h/2+{round(title * 0.6) + extra}")
    parts += _fades("video", seconds, fade)
    parts.append("format=yuv420p")
    return f"[0:v]{','.join(parts)}[v]"


def needs_text(windows_effects: list[dict[str, Any]], cards: list[Optional[dict[str, str]]]) -> bool:
    return any(effects.get("caption") for effects in windows_effects) or any(cards)
