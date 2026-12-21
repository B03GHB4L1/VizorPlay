"""Cover boxes: rectangles that hide part of a match's picture (a broadcaster's logo, a scoreboard) in every clip
VizorPlay cuts from that match's footage.

A box is saved on the match as fractions of the picture ({"x", "y", "w", "h"} from 0 to 1, top left first), so it
fits the footage at any size, and has a style: "blur" (smudged with a strong Gaussian blur) or "black" (filled).
The filter is applied to the upright, progressive, SDR picture before it is scaled to a reel's size, so a box sits
where it was drawn on the player whatever happens to the clip afterwards.
"""
from __future__ import annotations

import math
from typing import Any

MAX_BOXES = 12
STYLES = ("blur", "black")
MIN_SIDE = 0.01  # a box is at least 1% of the picture each way


def _fraction(value: Any) -> float:
    number = float(value)
    if not math.isfinite(number):
        raise ValueError
    return min(1.0, max(0.0, number))


def clean_boxes(value: Any, strict: bool = True) -> list[dict[str, Any]]:
    """The boxes in `value`, each kept inside the picture. `strict` (a request) refuses anything malformed;
    otherwise (a saved file) bad boxes are dropped."""
    if value in (None, ""):
        return []
    if not isinstance(value, list):
        if strict:
            raise ValueError("Cover boxes must be a list.")
        return []
    if strict and len(value) > MAX_BOXES:
        raise ValueError(f"A match can have at most {MAX_BOXES} cover boxes.")
    boxes = []
    for item in value[:MAX_BOXES]:
        try:
            if not isinstance(item, dict) or item.get("style", "black") not in STYLES:
                raise ValueError
            x, y = _fraction(item["x"]), _fraction(item["y"])
            w = min(_fraction(item["w"]), 1.0 - x)
            h = min(_fraction(item["h"]), 1.0 - y)
            if w < MIN_SIDE or h < MIN_SIDE:
                raise ValueError
        except (KeyError, TypeError, ValueError):
            if strict:
                raise ValueError("Each cover box needs a position and size inside the picture, and a style of "
                                 "blur or black.") from None
            continue
        boxes.append({"x": round(x, 5), "y": round(y, 5), "w": round(w, 5), "h": round(h, 5),
                      "style": item.get("style", "black")})
    return boxes


def _even(expression: str) -> str:
    return f"trunc({expression}/2)*2"


def cover_filter(boxes: list[dict[str, Any]], height: int = 1080) -> str:
    """One filter chain (for -vf or a -filter_complex chain) covering `boxes`; "" for none.

    Positions and sizes are rounded to even pixels so the blurred piece goes back exactly where it was cut from
    on 4:2:0 footage. Blur strength follows the picture's height, so a 4K logo is as hidden as a 720p one."""
    parts = []
    sigma = max(6, round((height or 1080) / 40))
    for index, box in enumerate(box for box in boxes if box["style"] == "blur"):
        x, y, w, h = (f"{box[key]:.5f}" for key in ("x", "y", "w", "h"))
        a, b, c = (f"cv{index}{letter}" for letter in "abc")
        parts.append(
            f"split=2[{a}][{b}];"
            f"[{b}]crop=w='max(2,{_even(f'iw*{w}')})':h='max(2,{_even(f'ih*{h}')})'"
            f":x='{_even(f'iw*{x}')}':y='{_even(f'ih*{y}')}',"
            f"gblur=sigma={sigma}:steps=3,gblur=sigma={sigma}:steps=3[{c}];"
            f"[{a}][{c}]overlay=x='{_even(f'main_w*{x}')}':y='{_even(f'main_h*{y}')}'")
    for box in (box for box in boxes if box["style"] == "black"):
        x, y, w, h = (f"{box[key]:.5f}" for key in ("x", "y", "w", "h"))
        parts.append(f"drawbox=x='{_even(f'iw*{x}')}':y='{_even(f'ih*{y}')}'"
                     f":w='max(2,{_even(f'iw*{w}')})':h='max(2,{_even(f'ih*{h}')})':color=black:t=fill")
    return ",".join(parts)
