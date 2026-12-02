"""Cut-out players for "Move player" on a freeze (docs/CODING_AND_PITCH_PLAN.md, section O3).

    projects/<project>/cutouts/<id>.png

Each file is one picture made by the editor from the frozen frame, two halves side by side and
the same size: on the left the patch of grass that covers the player's old spot, on the right the
player with a see-through background. The editor draws the patch where the player stood and the
player wherever they glide to, so the export (which lays the editor's drawings over the video)
shows the same thing as the screen.

The browser never names a path: ids are checked against a strict pattern, the file is
re-encoded here so it is always a clean PNG with transparency, and writes are atomic.

Clean-up: when a saved drawing no longer uses a cut-out, its file moves to `cutouts/removed/`, and
back again if an undo brings the drawing back and is saved. Opening the editor deletes what has sat
in `removed/` for an hour, and cut-outs no drawing was ever saved with (the page closed first). A
clip sent to the trash takes its cut-outs with it.
"""
from __future__ import annotations

import json
import os
import re
import time
import uuid
from pathlib import Path
from typing import Any

from . import pictures

CUTOUT_ID = re.compile(r"^[a-f0-9]{32}$")
MAX_BYTES = 4_000_000
MAX_SIDE = 2048  # two halves side by side, each up to 1024 px wide
MAX_CUTOUTS = 1000
GRACE_SECONDS = 3600  # how long a cut-out no drawing uses is kept, so an undo can still bring it back
REMOVED = "removed"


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
    if path.is_file():
        return path
    waiting = folder / REMOVED / path.name  # set aside a moment ago; an undo may still show it
    return waiting if waiting.is_file() else None


def cutout_ids(document: Any) -> set[str]:
    """The cut-outs an annotation document's moved players show."""
    items = document.get("items") if isinstance(document, dict) else None
    found = set()
    for item in items if isinstance(items, list) else []:
        cut = item.get("cut") if isinstance(item, dict) and item.get("kind") == "player" else None
        cutout_id = cut.get("id") if isinstance(cut, dict) else None
        if isinstance(cutout_id, str) and CUTOUT_ID.match(cutout_id):
            found.add(cutout_id)
    return found


def read_document(path: Path) -> Any:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def used(project: Path, skip: Path | None = None) -> set[str]:
    """Every cut-out a saved drawing of the project shows (`skip`: an annotation file left out)."""
    folder = project / "annotations"
    found: set[str] = set()
    for path in folder.glob("*.json") if folder.is_dir() else []:
        if path != skip:
            found |= cutout_ids(read_document(path))
    return found


def settle(project: Path, before: set[str], after: set[str], saved: Path) -> None:
    """After a clip's drawings were saved: set aside the cut-outs it stopped using, take back the ones it uses again."""
    folder = project / "cutouts"
    waiting = folder / REMOVED
    for cutout_id in after:
        source = waiting / f"{cutout_id}.png"
        if source.is_file():
            os.replace(source, folder / source.name)
    dropped = before - after
    if not dropped:
        return
    for cutout_id in dropped - used(project, skip=saved):
        source = folder / f"{cutout_id}.png"
        if source.is_file():
            waiting.mkdir(parents=True, exist_ok=True)
            os.replace(source, waiting / source.name)
            os.utime(waiting / source.name)  # the hour counts from now


def sweep(project: Path, now: float | None = None) -> int:
    """Delete cut-outs set aside over an hour ago, and older ones no saved drawing uses. Returns how many went."""
    folder = project / "cutouts"
    if not folder.is_dir():
        return 0
    now = time.time() if now is None else now
    in_use = used(project)
    waiting = folder / REMOVED
    gone = 0
    for path in [*folder.glob("*.png"), *(waiting.glob("*.png") if waiting.is_dir() else [])]:
        if path.stem not in in_use and now - path.stat().st_mtime > GRACE_SECONDS:
            path.unlink(missing_ok=True)
            gone += 1
    return gone


def to_trash(project: Path, document: Any, trash: Path, annotation: Path) -> None:
    """A clip going to the trash takes the cut-outs only it uses, so it can be put back by hand whole."""
    folder = project / "cutouts"
    for cutout_id in cutout_ids(document) - used(project, skip=annotation):
        path = file_of(folder, cutout_id)
        if path is not None:
            (trash / "cutouts").mkdir(parents=True, exist_ok=True)
            os.replace(path, trash / "cutouts" / path.name)
