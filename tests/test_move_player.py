"""Move player on a freeze (docs/CODING_AND_PITCH_PLAN.md, O3): the saved drawing and the cut-out pictures."""
import json
import tempfile
import threading
import unittest
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen

import cv2
import numpy as np

from app.telestration import annotations, cutouts

CUT_ID = "a" * 32


def moved(**overrides):
    item = {"id": "p1", "kind": "player", "points": [[0.52, 0.61]],
            "cut": {"id": CUT_ID, "box": [0.48, 0.42, 0.53, 0.62], "at": [0.505, 0.61]},
            "style": {"stroke": "#2FE0C4", "fillOpacity": 0.7, "size": 26},
            "show": {"from": 0.4, "to": 2.4}, "name": "Diomande",
            "moves": [[1.5, 0.7, 0.66]]}
    item.update(overrides)
    return item


def document(*items):
    # One 2 s freeze at frame 10, so the clip plays for 2 s plus the freeze.
    return {"version": 1, "items": list(items), "freezes": [{"atFrame": 10, "seconds": 2}]}


def clean(*items):
    return annotations.clean_document(document(*items), duration=2, frames=50)


def png(width, height, channels=4):
    image = np.zeros((height, width, channels), dtype=np.uint8)
    image[..., 1] = 140
    if channels == 4:
        image[..., 3] = 255
    return cv2.imencode(".png", image)[1].tobytes()


class MovedPlayerDocumentTests(unittest.TestCase):
    def test_a_moved_player_round_trips_with_its_cut_name_and_glide(self):
        item = clean(moved())["items"][0]
        self.assertEqual(item["kind"], "player")
        self.assertEqual(item["cut"], {"id": CUT_ID, "box": [0.48, 0.42, 0.53, 0.62], "at": [0.505, 0.61]})
        self.assertEqual(item["name"], "Diomande")
        self.assertEqual(item["moves"], [[1.5, 0.7, 0.66]])
        self.assertEqual(item["style"]["stroke"], "#2fe0c4")

    def test_an_empty_name_is_dropped(self):
        self.assertNotIn("name", clean(moved(name="  "))["items"][0])

    def test_a_moved_player_needs_a_proper_cut(self):
        bad = [
            None,
            {"id": CUT_ID, "box": [0.4, 0.4, 0.5, 0.6]},  # where the feet were is missing
            {"id": "../../etc", "box": [0.4, 0.4, 0.5, 0.6], "at": [0.45, 0.6]},
            {"id": CUT_ID, "box": [0.5, 0.4, 0.4, 0.6], "at": [0.45, 0.6]},  # no width
            {"id": CUT_ID, "box": [0.4, 0.4, 0.5, 1.6], "at": [0.45, 0.6]},  # off the frame
            {"id": CUT_ID, "box": [0.4, 0.4, 0.5, 0.6], "at": [0.45, 0.6], "path": "x"},
        ]
        for cut in bad:
            with self.subTest(cut=cut), self.assertRaises(ValueError):
                clean(moved(cut=cut))

    def test_only_a_moved_player_has_a_cut_and_it_is_never_on_a_board_or_linked(self):
        ring = {"id": "r1", "kind": "ring", "points": [[0.4, 0.7]], "geometry": {"rx": 0.03, "ry": 0.01},
                "show": {"from": 0, "to": 1}, "cut": moved()["cut"]}
        with self.assertRaises(ValueError):
            clean(ring)
        with self.assertRaises(ValueError):
            clean(moved(team="home"))
        with self.assertRaises(ValueError):
            annotations.clean_document({**document(moved(on=10)), "freezes": [
                {"atFrame": 10, "seconds": 2, "background": {"kind": "board", "view": "full", "theme": "grass"}}]},
                duration=2, frames=50)


class FollowedPlayerTests(unittest.TestCase):
    """A followed player is their own tracking box (never exported), on their feet, on the video."""

    def setUp(self):
        self.track = {"id": "t1", "keyframes": {"0": [0.5, 0.6, 0.04, 0.12]}, "from": 0, "boxes": []}

    def doc(self, *items, **extra):
        return annotations.clean_document({"version": 1, "items": list(items), "tracks": [self.track], **extra}, duration=2, frames=50)

    def follow(self, **overrides):
        item = {"id": "f1", "kind": "follow", "points": [{"track": "t1", "dx": 0, "dy": 0}], "style": {}, "show": {"from": 0, "to": 2}}
        item.update(overrides)
        return item

    def test_a_followed_player_is_kept(self):
        self.assertEqual(self.doc(self.follow())["items"][0]["kind"], "follow")

    def test_it_sits_on_the_feet_of_a_followed_player_only(self):
        for points in ([[0.5, 0.6]], [{"track": "t1", "dx": 0.1, "dy": 0}], [{"track": "t9", "dx": 0, "dy": 0}],
                       [{"track": "t1", "dx": 0, "dy": 0, "on": "body", "h": 0.1}]):
            with self.subTest(points=points), self.assertRaises(ValueError):
                self.doc(self.follow(points=points))
        with self.assertRaises(ValueError):
            self.doc(self.follow(moves=[[1, 0.5, 0.5]]))


class RouteAndTrailTests(unittest.TestCase):
    """A move can carry the route drawn by hand to reach it, and a marker's trail can be turned off."""

    def test_a_route_and_a_hidden_trail_are_kept(self):
        item = clean(moved(moves=[[1.5, 0.7, 0.66, [[0.6, 0.5], [0.65, 0.55]]]], trail=False, route="hand"))["items"][0]
        self.assertEqual(item["moves"], [[1.5, 0.7, 0.66, [[0.6, 0.5], [0.65, 0.55]]]])
        self.assertIs(item["trail"], False)
        self.assertEqual(item["route"], "hand")

    def test_an_empty_route_is_a_straight_move(self):
        self.assertEqual(clean(moved(moves=[[1.5, 0.7, 0.66, []]]))["items"][0]["moves"], [[1.5, 0.7, 0.66]])

    def test_bad_routes_and_settings_are_refused(self):
        for overrides in ({"moves": [[1.5, 0.7, 0.66, [[0.6]]]]}, {"moves": [[1.5, 0.7, 0.66, [[0.6, 9]]]]},
                          {"moves": [[1.5, 0.7, 0.66, [[0.5, 0.5]] * 61]]}, {"moves": [[1.5, 0.7, 0.66, "x"]]},
                          {"trail": True}, {"route": "curvy"}):
            with self.subTest(overrides=overrides), self.assertRaises(ValueError):
                clean(moved(**overrides))
        arrow = {"id": "a1", "kind": "arrow", "points": [[0.1, 0.1], [0.2, 0.2]], "show": {"from": 0, "to": 1}, "trail": False}
        with self.assertRaises(ValueError):
            clean(arrow)


class CutoutStoreTests(unittest.TestCase):
    def setUp(self):
        self.folder = Path(tempfile.mkdtemp()) / "cutouts"

    def test_a_cutout_with_transparency_is_kept_and_found_by_its_id(self):
        cutout_id = cutouts.add(self.folder, png(40, 30))
        path = cutouts.file_of(self.folder, cutout_id)
        self.assertIsNotNone(path)
        image = cv2.imdecode(np.frombuffer(path.read_bytes(), dtype=np.uint8), cv2.IMREAD_UNCHANGED)
        self.assertEqual(image.shape, (30, 40, 4))

    def test_pictures_that_are_not_cutouts_are_refused(self):
        for data in (b"", b"not a picture", png(40, 30, channels=3), png(41, 30),
                     cv2.imencode(".jpg", np.zeros((30, 40, 3), dtype=np.uint8))[1].tobytes()):
            with self.subTest(size=len(data)), self.assertRaises(ValueError):
                cutouts.add(self.folder, data)
        self.assertFalse(self.folder.exists() and any(self.folder.iterdir()))

    def test_ids_never_reach_outside_the_folder(self):
        for bad in ("", "../x", "A" * 32, "a" * 31):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                cutouts.file_of(self.folder, bad)
        self.assertIsNone(cutouts.file_of(self.folder, "b" * 32))


class CutoutCleanUpTests(unittest.TestCase):
    """A moved player's picture goes when no saved drawing uses it, but an undo within the hour still finds it."""

    def setUp(self):
        self.project = Path(tempfile.mkdtemp())
        self.folder = self.project / "cutouts"
        (self.project / "annotations").mkdir()
        self.first = cutouts.add(self.folder, png(40, 30))
        self.second = cutouts.add(self.folder, png(40, 30))

    def save(self, clip, *cut_ids):
        """Save clip `clip` showing `cut_ids`, as the clip store does, and return the file."""
        path = self.project / "annotations" / f"{clip}.json"
        before = cutouts.cutout_ids(cutouts.read_document(path)) if path.is_file() else set()
        document = {"items": [moved(cut={"id": c, "box": [0.4, 0.4, 0.5, 0.6], "at": [0.45, 0.6]}) for c in cut_ids]}
        path.write_text(json.dumps(document), encoding="utf-8")
        cutouts.settle(self.project, before, cutouts.cutout_ids(document), path)
        return path

    def test_a_removed_player_sets_its_picture_aside_and_an_undo_takes_it_back(self):
        self.save("a", self.first, self.second)
        self.save("a", self.second)  # the first moved player deleted
        self.assertFalse((self.folder / f"{self.first}.png").exists())
        self.assertTrue((self.folder / "removed" / f"{self.first}.png").is_file())
        self.assertIsNotNone(cutouts.file_of(self.folder, self.first))  # still drawn while it waits
        self.save("a", self.first, self.second)  # undo, saved
        self.assertTrue((self.folder / f"{self.first}.png").is_file())

    def test_after_an_hour_set_aside_and_never_used_pictures_are_deleted(self):
        self.save("a", self.first)
        self.save("a")  # deleted
        stray = cutouts.add(self.folder, png(40, 30))  # cut, but the page closed before saving
        now = __import__("time").time()
        self.assertEqual(cutouts.sweep(self.project, now), 0)  # all still within the hour
        self.assertEqual(cutouts.sweep(self.project, now + cutouts.GRACE_SECONDS + 5), 3)
        for cut_id in (self.first, self.second, stray):
            self.assertIsNone(cutouts.file_of(self.folder, cut_id))

    def test_a_picture_another_clip_still_uses_is_kept(self):
        self.save("b", self.first)
        self.save("a", self.first)
        self.save("a")
        self.assertTrue((self.folder / f"{self.first}.png").is_file())
        self.assertEqual(cutouts.sweep(self.project, __import__("time").time() + 2 * cutouts.GRACE_SECONDS), 1)
        self.assertIsNotNone(cutouts.file_of(self.folder, self.first))

    def test_a_clip_sent_to_the_trash_takes_its_own_pictures(self):
        path = self.save("a", self.first, self.second)
        self.save("b", self.second)
        trash = self.project / "editor-trash" / "x"
        cutouts.to_trash(self.project, cutouts.read_document(path), trash, path)
        self.assertTrue((trash / "cutouts" / f"{self.first}.png").is_file())
        self.assertTrue((self.folder / f"{self.second}.png").is_file())  # clip b still shows it


class CutoutRouteTests(unittest.TestCase):
    """The editor sends the cut-out and draws it back from the engine."""

    def setUp(self):
        from packaging.clipmaker_api_server import create_server
        self.data = Path(tempfile.mkdtemp())
        self.server = create_server("127.0.0.1", 0, self.data)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.base = f"http://127.0.0.1:{self.server.server_address[1]}"
        self.project = self.server.match_store.create("Moves")["id"]

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()

    def request(self, path, body=None, raw=None):
        data = raw if raw is not None else (json.dumps(body).encode() if body is not None else None)
        headers = {"Content-Type": "application/octet-stream" if raw is not None else "application/json"}
        with urlopen(Request(self.base + path, data=data, headers=headers), timeout=10) as response:
            return json.loads(response.read()) if response.headers.get_content_type() == "application/json" else response.read()

    def test_a_cutout_is_saved_and_served_back(self):
        sent = png(40, 30)
        cutout_id = self.request(f"/api/projects/{self.project}/cutouts", raw=sent)["id"]
        self.assertRegex(cutout_id, r"^[a-f0-9]{32}$")
        served = self.request(f"/api/projects/{self.project}/cutouts/{cutout_id}")
        image = cv2.imdecode(np.frombuffer(served, dtype=np.uint8), cv2.IMREAD_UNCHANGED)
        self.assertEqual(image.shape, (30, 40, 4))

    def test_a_bad_cutout_or_a_missing_one_is_an_error(self):
        with self.assertRaises(HTTPError) as caught:
            self.request(f"/api/projects/{self.project}/cutouts", raw=png(40, 30, channels=3))
        self.assertEqual(caught.exception.code, 400)
        with self.assertRaises(HTTPError) as caught:
            self.request(f"/api/projects/{self.project}/cutouts/{'c' * 32}")
        self.assertEqual(caught.exception.code, 404)


if __name__ == "__main__":
    unittest.main()


class NameTagTests(unittest.TestCase):
    """A followed player's name tag in the video (2026-12-02)."""

    track = {"id": "t1", "label": "Saka", "keyframes": {"0": [0.5, 0.6, 0.04, 0.12]}, "from": 0, "boxes": []}

    def clean(self, *items):
        return annotations.clean_document({"version": 1, "items": list(items), "tracks": [self.track]}, duration=2, frames=50)

    def follow(self, style):
        return {"id": "p1", "kind": "follow", "points": [{"track": "t1", "dx": 0, "dy": 0}], "style": style,
                "show": {"from": 0, "to": 2}}

    def test_a_followed_player_keeps_their_name_tag(self):
        saved = self.clean(self.follow({"tag": True, "fill": "#FF3355", "size": 18}))
        self.assertEqual(saved["items"][0]["style"], {"tag": True, "fill": "#ff3355", "size": 18})
        with self.assertRaises(ValueError):
            self.clean(self.follow({"tag": "yes"}))

    def test_only_a_followed_player_has_a_name_tag(self):
        ring = {"id": "r1", "kind": "ring", "points": [[0.5, 0.5]], "geometry": {"rx": 0.03, "ry": 0.01},
                "style": {"tag": True}, "show": {"from": 0, "to": 2}}
        with self.assertRaisesRegex(ValueError, "name tag"):
            self.clean(ring)
