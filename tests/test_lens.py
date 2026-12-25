"""Vignette and magnifier drawings (annotate tools): the schema, and the engine's magnifier in an export."""
import subprocess
import tempfile
import unittest
from pathlib import Path

import numpy as np

from app.telestration import annotations, export
from app.telestration.tracker import read_frames
from packaging.clipmaker_api_server import _find_ffmpeg
from tests.test_export import FPS, H, RECORD, W
from tests.test_moving_board import patch_batch, square


def document(*items, tracks=None):
    value = {"version": 1, "items": list(items), "freezes": []}
    if tracks is not None:
        value["tracks"] = tracks
    return value


VIGNETTE = {"id": "v1", "kind": "vignette", "points": [[0.4, 0.5]], "geometry": {"rx": 0.1, "ry": 0.25},
            "style": {"fill": "#000000", "fillOpacity": 0.6, "softness": 0.5}, "show": {"from": 0, "to": 1}}
MAGNIFIER = {"id": "m1", "kind": "magnifier", "points": [[0.4, 0.5]], "geometry": {"rx": 0.08, "ry": 0.14},
             "style": {"stroke": "#ffffff", "width": 4, "zoom": 2.5}, "show": {"from": 0, "to": 1}}
PLAYER = {"id": "t1", "keyframes": {"0": [0.3, 0.8, 0.05, 0.2]}, "from": 0, "boxes": []}


def clean(value):
    return annotations.clean_document(value, duration=2, frames=50)


class LensSchemaTests(unittest.TestCase):
    def test_both_round_trip_with_their_settings(self):
        items = clean(document(VIGNETTE, MAGNIFIER))["items"]
        self.assertEqual(items[0]["style"], {"fill": "#000000", "fillOpacity": 0.6, "softness": 0.5})
        self.assertEqual(items[1]["style"]["zoom"], 2.5)
        self.assertEqual(items[1]["geometry"], {"rx": 0.08, "ry": 0.14})

    def test_they_can_follow_a_player(self):
        linked = [{"track": "t1", "dx": 0.0, "dy": -0.1}]
        kept = clean(document({**VIGNETTE, "points": linked}, {**MAGNIFIER, "id": "m2", "points": linked}, tracks=[PLAYER]))
        self.assertEqual([item["points"] for item in kept["items"]], [linked, linked])

    def test_a_magnifier_has_a_shape_and_an_area_can_magnify(self):
        square_glass = {**MAGNIFIER, "geometry": {"rx": 0.08, "ry": 0.14, "shape": "rect"}}
        area = {"id": "s1", "kind": "shape", "points": [[0.1, 0.1], [0.4, 0.5]], "geometry": {"shape": "star"},
                "style": {"magnify": True, "zoom": 3}, "show": {"from": 0, "to": 1}}
        kept = clean(document(square_glass, area))["items"]
        self.assertEqual(kept[0]["geometry"], square_glass["geometry"])
        self.assertEqual(kept[1]["style"], {"magnify": True, "zoom": 3})
        for bad in ({**MAGNIFIER, "geometry": {"rx": 0.08, "ry": 0.14, "shape": "blob"}},
                    {**VIGNETTE, "geometry": {"rx": 0.1, "ry": 0.25, "shape": "rect"}},
                    {**MAGNIFIER, "style": {"magnify": True}}, {**area, "style": {"magnify": 1}}):
            with self.subTest(bad=str(bad)[:60]), self.assertRaises(ValueError):
                clean(document(bad))

    def test_bad_ones_are_refused(self):
        cases = {
            "zoom too small": {**MAGNIFIER, "style": {**MAGNIFIER["style"], "zoom": 1}},
            "zoom too large": {**MAGNIFIER, "style": {**MAGNIFIER["style"], "zoom": 20}},
            "softness": {**VIGNETTE, "style": {**VIGNETTE["style"], "softness": 2}},
            "no size": {**MAGNIFIER, "geometry": None},
            "two points": {**VIGNETTE, "points": [[0.1, 0.1], [0.2, 0.2]]},
            "pulse": {**MAGNIFIER, "show": {"from": 0, "to": 1, "pulse": True}},
            "flat": {**MAGNIFIER, "style": {**MAGNIFIER["style"], "flat": True}},
            "unknown setting": {**VIGNETTE, "geometry": {"rx": 0.1, "ry": 0.2, "h": 0.3}},
        }
        for name, item in cases.items():
            with self.subTest(name), self.assertRaises(ValueError):
                clean(document(item))


def detailed(width=W, height=H):
    """A frame whose every pixel is different, so an enlargement can be told from the original."""
    x = np.arange(width, dtype=np.float32)[None, :]
    y = np.arange(height, dtype=np.float32)[:, None]
    blue = (x * 255 / width) + 0 * y
    green = (y * 255 / height) + 0 * x
    red = (x + y) * 0.8
    return np.dstack([blue, green, red]).astype(np.uint8)


class ApplyLensTests(unittest.TestCase):
    def test_the_oval_shows_the_picture_enlarged_about_its_centre_and_nothing_else_changes(self):
        frame = detailed()
        out = export.apply_lenses(frame, [[80.0, 60.0, 30.0, 20.0, 2.0, 1.0]])
        self.assertTrue(np.array_equal(out[:, :40], frame[:, :40]), "outside the oval is untouched")
        self.assertTrue(np.array_equal(out[:30], frame[:30]))
        # The centre pixel is the same point; one step right of it reads half a step right in the original.
        self.assertTrue(np.allclose(out[60, 80].astype(int), frame[60, 80].astype(int), atol=2))
        inside = out[60, 100].astype(int)
        expected = (frame[60, 90].astype(int) + frame[60, 91].astype(int)) / 2
        self.assertTrue(np.allclose(inside, expected, atol=3), (inside, expected))
        self.assertFalse(np.array_equal(out[60, 100], frame[60, 100]))

    def test_an_outline_enlarges_inside_it_only(self):
        frame = detailed()
        square_lens = [80.0, 60.0, 30.0, 20.0, 2.0, 1.0, [[50, 40], [110, 40], [110, 80], [50, 80]]]
        out = export.apply_lenses(frame, [square_lens])
        oval = export.apply_lenses(frame, [square_lens[:6]])
        self.assertTrue(np.array_equal(out[60, 100], oval[60, 100]), "enlarged as the oval does")
        self.assertTrue(np.array_equal(oval[42, 53], frame[42, 53]))
        self.assertFalse(np.array_equal(out[42, 53], frame[42, 53]), "its corners are part of it")
        self.assertTrue(np.array_equal(out[:39], frame[:39]) and np.array_equal(out[:, 112:], frame[:, 112:]))

    def test_a_lens_over_another_enlarges_what_that_one_shows(self):
        frame = detailed()
        below = [80.0, 60.0, 30.0, 20.0, 2.0, 1.0]
        both = export.apply_lenses(frame, [below, [80.0, 60.0, 10.0, 10.0, 2.0, 1.0]])
        expected = frame[60, 81].astype(int)  # four pixels right of the middle, at 2 x 2: one pixel right of it
        self.assertTrue(np.allclose(both[60, 84].astype(int), expected, atol=3), (both[60, 84], expected))

    def test_strength_blends_and_a_lens_off_the_picture_is_skipped(self):
        frame = detailed()
        faded = export.apply_lenses(frame, [[80.0, 60.0, 30.0, 20.0, 2.0, 0.5]])
        full = export.apply_lenses(frame, [[80.0, 60.0, 30.0, 20.0, 2.0, 1.0]])
        middle = (frame[60, 100].astype(int) + full[60, 100].astype(int)) / 2
        self.assertTrue(np.allclose(faded[60, 100].astype(int), middle, atol=2))
        self.assertTrue(np.array_equal(export.apply_lenses(frame, [[-500.0, -500.0, 30.0, 20.0, 2.0, 1.0]]), frame))

    def test_lens_specs_are_checked(self):
        self.assertEqual(export.clean_lenses([[10, 20, 30, 40, 2, 1]]), [[10.0, 20.0, 30.0, 40.0, 2.0, 1.0]])
        for bad in ("x", [[1, 2, 3]], [[1, 2, 0, 5, 2, 1]], [[1, 2, 3, 4, 9, 1]], [[1, 2, 3, 4, 2, 2]],
                    [[True, 2, 3, 4, 2, 1]], [[1, 2, 3, 4, 2, 1, [[0, 0], [1, 1]]]], [[1, 2, 3, 4, 2, 1, [[0, 0], [1, 1], [2, "x"]]]], [[1, 2, 3, 4, 2, 1, None]], [[1, 2, 3, 4, 2, 1]] * 9):
            with self.subTest(bad=str(bad)[:40]), self.assertRaises(ValueError):
                export.clean_lenses(bad)


def busy_clip(path: Path) -> Path:
    command = [_find_ffmpeg(), "-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi",
               "-i", f"testsrc2=s={W}x{H}:r={FPS}:d=2", "-c:v", "libx264", "-pix_fmt", "yuv420p", str(path)]
    subprocess.run(command, check=True, creationflags=export._flags())
    return path


class LensExportTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name)
        self.clip = busy_clip(self.root / "clip.mp4")
        self.sessions = export.ExportSessions(self.root / "sessions")

    def tearDown(self):
        self.temporary.cleanup()

    def test_an_export_enlarges_the_video_under_a_lens_from_its_frame_until_it_goes(self):
        session = self.sessions.create("p", "c", RECORD, self.clip, {"freezes": []})
        sid = session["id"]
        import json
        rim = square((255, 255, 255))
        lens = [[80, 60, 30, 20, 2.5, 1.0]]
        header = json.dumps([{"frame": 4, "box": [40, 30, 40, 40], "lenses": lens}]).encode()
        self.sessions.add_batch(sid, len(header).to_bytes(4, "big") + header + rim)
        self.sessions.add_overlay(sid, 10, b"", None, None, [])  # gone from frame 10
        folder = self.sessions.get(sid)["folder"]
        self.assertEqual(export.lens_schedule(folder), {4: [[80.0, 60.0, 30.0, 20.0, 2.5, 1.0]], 10: []})
        target = self.root / "out.mp4"
        export.render(_find_ffmpeg(), self.clip, RECORD, [], 14, export.overlay_schedule(folder), str(target), "libx264",
                      lenses=export.lens_schedule(folder))
        plain = self.root / "plain.mp4"
        export.render(_find_ffmpeg(), self.clip, RECORD, [], 14, {}, str(plain), "libx264")
        read = lambda path: list(read_frames(_find_ffmpeg(), path, FPS, 0, 16, (W, H)))
        made, original = read(target), read(plain)
        changed = lambda n: np.abs(made[n].astype(int) - original[n].astype(int)).sum(axis=2)
        inside = (slice(45, 75), slice(60, 100))
        noise = float(changed(2)[inside].mean())  # two lossy encodes of the same picture are not identical
        self.assertGreater(float(changed(6)[inside].mean()), noise + 15, "inside the lens the picture is enlarged")
        self.assertLess(float(changed(6)[:, :40].mean()), noise + 3, "away from the lens the picture is as it was")
        self.assertLess(float(changed(12)[inside].mean()), noise + 3, "after the lens has gone")

    def test_bad_lens_specs_are_refused_on_arrival(self):
        session = self.sessions.create("p", "c", RECORD, self.clip, {"freezes": []})
        with self.assertRaises(ValueError):
            self.sessions.add_overlay(session["id"], 0, b"", None, None, [[1, 2, 3, 4, 99, 1]])


if __name__ == "__main__":
    unittest.main()
