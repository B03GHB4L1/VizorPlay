"""Cut-out players for "Move player" on a freeze (docs/CODING_AND_PITCH_PLAN.md, section O3).

    projects/<project>/cutouts/<id>.png

Each file is one picture made by the editor from the frozen frame, two halves side by side and
the same size: on the left the patch of grass that covers the player's old spot, on the right the
player with a see-through background. The editor draws the patch where the player stood and the
player wherever they glide to, so the export (which lays the editor's drawings over the video)
shows the same thing as the screen.

The browser never names a path: ids are checked against a strict pattern, the file is
re-encoded here so it is always a clean PNG with transparency, and writes are atomic.
"""
from __future__ import annotations

import re
import uuid
from pathlib import Path

from . import pictures

CUTOUT_ID = re.compile(r"^[a-f0-9]{32}$")
MAX_BYTES = 4_000_000
MAX_SIDE = 2048  # two halves side by side, each up to 1024 px wide
MAX_CUTOUTS = 1000


def path_of(folder: Path, cutout_id: str) -> Path:
    if not CUTOUT_ID.match(cutout_id or ""):
        raise ValueError("Invalid cut-out id.")
    return folder / f"{cutout_id}.png"


def add(folder: Path, data: bytes) -> str:
    """Save a cut-out and return its id. Anything but a PNG with transparency, two equal halves wide, is refused."""
    if not 0 < len(data) <= MAX_BYTES:
        raise ValueError("A cut-out must be under 4 MB.")
    kind, width, height = pictures._size(data)
    if kind != "PNG":
        raise ValueError("A cut-out must be a PNG.")
    if not (2 <= width <= MAX_SIDE and 1 <= height <= MAX_SIDE // 2) or width % 2:
        raise ValueError("A cut-out is two equal halves side by side, each at most 1024 pixels.")
    import cv2
    import numpy as np
    image = cv2.imdecode(np.frombuffer(data, dtype=np.uint8), cv2.IMREAD_UNCHANGED)
    if image is None or image.ndim != 3 or image.shape[2] != 4 or image.dtype != np.uint8:
        raise ValueError("A cut-out must be a PNG with transparency.")
    if folder.is_dir() and len(list(folder.glob("*.png"))) >= MAX_CUTOUTS:
        raise ValueError(f"A project can keep up to {MAX_CUTOUTS} moved players.")
    ok, encoded = cv2.imencode(".png", image)
    if not ok:
        raise ValueError("The cut-out could not be saved.")
    cutout_id = uuid.uuid4().hex
    pictures._atomic(path_of(folder, cutout_id), encoded.tobytes())
    return cutout_id


def file_of(folder: Path, cutout_id: str) -> Path | None:
    path = path_of(folder, cutout_id)
    return path if path.is_file() else None
