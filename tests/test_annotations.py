"""Analyst editor (docs/TELESTRATION_PLAN.md, M1): drawing documents, copying a
watched clip into a project, opening it, saving and reopening its drawings."""
import json
import subprocess
import tempfile
import threading
import time
import unittest
from pathlib import Path
from urllib.error import HTTPError
from unittest.mock import patch
from urllib.request import Request, urlopen

from app.telestration import annotations, timeline
from app.telestration.clips import probe_video
from packaging.clipmaker_api_server import create_server, _find_ffmpeg
from tests.sample_ffmpeg import sample_ffmpeg


def ring(item_id="r1", **overrides):
    item = {"id": item_id, "kind": "ring", "points": [[0.4, 0.7]], "geometry": {"rx": 0.03, "ry": 0.01},
            "style": {"stroke": "#FFD400", "width": 3}, "show": {"from": 0, "to": 1.5}}
    item.update(overrides)
    return item


def document(*items):
    return {"version": 1, "items": list(items), "freezes": []}


class DocumentTests(unittest.TestCase):
    def test_every_drawing_kind_round_trips(self):
        items = [
            ring(),
            {"id": "s1", "kind": "spotlight", "points": [[0.5, 0.8]], "geometry": {"rx": 0.04, "ry": 0.012, "h": 0.4},
             "style": {"fill": "#ffffff", "fillOpacity": 0.3}, "show": {"from": 0, "to": 2}},
            {"id": "a1", "kind": "arrow", "points": [[0.1, 0.1], [0.5, 0.5]], "style": {"dashed": True},
             "show": {"from": 0.2, "to": 0.4}},
            {"id": "l1", "kind": "line", "points": [[0, 0], [1, 1]], "show": {"from": 0, "to": 2}},
            {"id": "f1", "kind": "freehand", "points": [[0.1, 0.1], [0.2, 0.15], [0.3, 0.1]], "show": {"from": 0, "to": 2}},
            {"id": "t1", "kind": "text", "points": [[0.05, 0.05]], "text": "Line breaks here",
             "style": {"color": "#111111", "background": None, "size": 36}, "show": {"from": 0, "to": 2}},
            {"id": "z1", "kind": "zone", "points": [[0.1, 0.5], [0.4, 0.5], [0.4, 0.8]],
             "style": {"fill": "#2f80ed", "fillOpacity": 0.25}, "show": {"from": 0, "to": 2}},
        ]
        clean = annotations.clean_document(document(*items), duration=2, frames=50)
        self.assertEqual([item["kind"] for item in clean["items"]],
                         ["ring", "spotlight", "arrow", "line", "freehand", "text", "zone"])
        self.assertEqual(clean["items"][0]["style"]["stroke"], "#ffd400")  # colours are lower-cased
        self.assertIsNone(clean["items"][5]["style"]["background"])  # transparent text background kept
        self.assertEqual(clean["items"][0]["show"]["animate"], "none")

    def test_lines_and_arrows_can_bend_through_one_point(self):
        for kind in ("line", "arrow"):
            bent = {"id": "b", "kind": kind, "points": [[0.2, 0.5], [0.8, 0.5]], "geometry": {"bend": [0.5, -0.3]},
                    "show": {"from": 0, "to": 1}}
            clean = annotations.clean_document(document(bent), duration=2, frames=50)
            self.assertEqual(clean["items"][0]["geometry"], {"bend": [0.5, -0.3]})
            flat = annotations.clean_document(document({**bent, "geometry": {"bend": [0.5, 0]}}), duration=2, frames=50)
            self.assertNotIn("geometry", flat["items"][0])  # no bend: a straight line, nothing stored
        refused = [{"bend": [0.5]}, {"bend": [0.5, 2.5]}, {"bend": [0, 0.3]}, {"bend": ["0.5", 0.3]},
                   {"bend": [0.5, float("nan")]}, {"bend": [0.5, 0.3], "rx": 0.1}, {"rx": 0.1}]
        for geometry in refused:
            item = {"id": "b", "kind": "line", "points": [[0.2, 0.5], [0.8, 0.5]], "geometry": geometry,
                    "show": {"from": 0, "to": 1}}
            with self.subTest(geometry=geometry), self.assertRaises(ValueError):
                annotations.clean_document(document(item), duration=2, frames=50)
        freehand = {"id": "f", "kind": "freehand", "points": [[0.1, 0.1], [0.2, 0.2]], "geometry": {"bend": [0.5, 0.3]},
                    "show": {"from": 0, "to": 1}}
        with self.assertRaises(ValueError):  # only lines and arrows bend
            annotations.clean_document(document(freehand), duration=2, frames=50)

    def test_zones_can_be_shaded_with_lines(self):
        for pattern in ("solid", "lines", "cross"):
            zone = {"id": "z", "kind": "zone", "points": [[0.1, 0.1], [0.5, 0.1], [0.4, 0.6]],
                    "style": {"fill": "#2F80ED", "pattern": pattern}, "show": {"from": 0, "to": 1}}
            clean = annotations.clean_document(document(zone), duration=2, frames=50)
            self.assertEqual(clean["items"][0]["style"], {"fill": "#2f80ed", "pattern": pattern})

    def test_bad_documents_are_refused_not_repaired(self):
        cases = {
            "wrong version": {"version": 2, "items": []},
            "unknown kind": document(ring(kind="laser")),
            "point far off frame": document(ring(points=[[3, 0.5]])),
            "bad colour": document(ring(style={"stroke": "red"})),
            "unknown style": document(ring(style={"glow": 3})),
            "ends before it starts": document(ring(show={"from": 1, "to": 0.5})),
            "past the clip": document(ring(show={"from": 0, "to": 9})),
            "zone with two corners": document({"id": "z", "kind": "zone", "points": [[0, 0], [1, 1]],
                                               "show": {"from": 0, "to": 1}}),
            "empty text": document({"id": "t", "kind": "text", "points": [[0, 0]], "text": " ",
                                    "show": {"from": 0, "to": 1}}),
            "duplicate ids": document(ring("same"), ring("same")),
            "not a number": document(ring(geometry={"rx": "wide", "ry": 0.01})),
            "infinite": document(ring(points=[[float("inf"), 0.5]])),
            "unknown animation": document(ring(show={"from": 0, "to": 1, "animate": "spin"})),
            "unknown zone fill": document({"id": "z", "kind": "zone", "points": [[0, 0], [1, 0], [1, 1]],
                                           "style": {"pattern": "dots"}, "show": {"from": 0, "to": 1}}),
            "freeze off the clip": {"version": 1, "items": [], "freezes": [{"atFrame": 50, "seconds": 2}]},
            "freeze too long": {"version": 1, "items": [], "freezes": [{"atFrame": 3, "seconds": 61}]},
            "freeze too short": {"version": 1, "items": [], "freezes": [{"atFrame": 3, "seconds": 0}]},
            "two freezes on a frame": {"version": 1, "items": [], "freezes": [{"atFrame": 3, "seconds": 1},
                                                                              {"atFrame": 3, "seconds": 2}]},
            "freeze with extras": {"version": 1, "items": [], "freezes": [{"atFrame": 3, "seconds": 1, "audio": True}]},
            "fractional freeze frame": {"version": 1, "items": [], "freezes": [{"atFrame": 3.5, "seconds": 1}]},
            "arrow cannot pulse": document({"id": "a", "kind": "arrow", "points": [[0, 0], [1, 1]],
                                            "show": {"from": 0, "to": 1, "pulse": True}}),
            "unknown easing": document(ring(show={"from": 0, "to": 1, "animate": "fade", "ease": "bounce"})),
            "unknown exit": document(ring(show={"from": 0, "to": 1, "animateOut": "spin"})),
            "animation too long": document(ring(show={"from": 0, "to": 1, "animate": "fade", "animSeconds": 9})),
            "unknown timing setting": document(ring(show={"from": 0, "to": 1, "loop": True})),
            "path-like id": document(ring("../x")),
        }
        for name, value in cases.items():
            with self.subTest(name), self.assertRaises(ValueError):
                annotations.clean_document(value, duration=2, frames=50)

    def test_freezes_lengthen_the_time_drawings_may_use(self):
        late = ring(show={"from": 2.5, "to": 5.4, "animate": "draw", "animateOut": "fade", "animSeconds": 0.4,
                          "ease": "linear", "pulse": True})
        value = {"version": 1, "items": [late], "freezes": [{"atFrame": 30, "seconds": 1.5}, {"atFrame": 0, "seconds": 1.5}]}
        clean = annotations.clean_document(value, duration=2, frames=50)
        self.assertEqual([f["atFrame"] for f in clean["freezes"]], [0, 30])  # stored in order
        self.assertEqual(clean["items"][0]["show"], late["show"])
        with self.assertRaises(ValueError):  # without the freezes it would run past the clip
            annotations.clean_document({**value, "freezes": []}, duration=2, frames=50)

    def test_the_pitch_is_kept_on_one_frame_and_rings_and_arrows_can_lie_flat(self):
        # P1 (docs/CODING_AND_PITCH_PLAN.md section P): the clip's pitch marks and flat drawings.
        marks = [{"id": "half-far", "at": [0.3, 0.22]}, {"id": "circle-right", "at": [0.1756, 0.5733]},
                 {"id": "box-r-far", "at": [0.8774, 0.3636]}, {"id": "box-r-near", "at": [0.6291, 0.9506]}]
        pitch = {"keys": [{"frame": 40, "pairs": marks}]}
        flat = [ring(style={"stroke": "#ffd400", "width": 4, "flat": True}),
                {"id": "a1", "kind": "arrow", "points": [[0.1, 0.1], [0.5, 0.5]], "style": {"flat": True},
                 "show": {"from": 0, "to": 1}}]
        clean = annotations.clean_document({**document(*flat), "pitch": pitch}, duration=2, frames=50)
        self.assertEqual(clean["pitch"], pitch)
        self.assertTrue(all(item["style"]["flat"] for item in clean["items"]))
        self.assertNotIn("pitch", annotations.clean_document(document(ring()), duration=2, frames=50))
        zone = {"id": "z1", "kind": "zone", "points": [[0.1, 0.5], [0.4, 0.5], [0.4, 0.8]], "style": {"flat": True},
                "show": {"from": 0, "to": 2}}
        for bad, message in (
                ({"keys": []}, "1 to 50 calibrated frames"),
                ({"keys": [{"frame": 40, "pairs": marks}, {"frame": 40, "pairs": marks}]}, "calibrated twice"),
                ({"keys": [{"frame": f, "pairs": marks} for f in range(51)]}, "1 to 50 calibrated frames"),
                ({"keys": [{"frame": 50, "pairs": marks}]}, "not in the clip"),  # frame 51 of 50
                ({"keys": [{"frame": True, "pairs": marks}]}, "not in the clip"),
                ({"keys": [{"frame": 1, "pairs": marks[:3]}]}, "4 to 40"),
                ({"keys": [{"frame": 1, "pairs": marks + [marks[0]]}]}, "placed twice"),
                ({"keys": [{"frame": 1, "pairs": [{"id": "../x", "at": [0, 0]}] + marks[1:]}]}, "its name"),
                ({"keys": [{"frame": 1, "pairs": [{"id": "centre", "at": [9, 0]}] + marks[1:]}]}, "between"),
                ({"keys": [{"frame": 1, "pairs": marks, "note": "x"}]}, "frame and its pitch marks"),
                ({"keys": [], "extra": 1}, "list its calibrated frames")):
            with self.subTest(bad=bad), self.assertRaisesRegex(ValueError, message):
                annotations.clean_document({**document(ring()), "pitch": bad}, duration=2, frames=50)
        with self.assertRaisesRegex(ValueError, "cannot lie flat"):
            annotations.clean_document(document({"id": "sp", "kind": "spotlight", "points": [[0.4, 0.8]], "geometry": {"rx": 0.05, "ry": 0.02, "h": 0.3}, "style": {"flat": True}, "show": {"from": 0, "to": 1}}), duration=2, frames=50)
        with self.assertRaisesRegex(ValueError, "true or false"):
            annotations.clean_document(document(ring(style={"flat": "yes"})), duration=2, frames=50)

    def test_lines_strokes_zones_shapes_and_text_can_lie_flat_but_spotlights_and_tokens_cannot(self):
        flat = {"flat": True}
        show = {"from": 0, "to": 1}
        kept = [
            {"id": "l1", "kind": "line", "points": [[0.1, 0.2], [0.5, 0.2]], "style": flat, "show": show},
            {"id": "f1", "kind": "freehand", "points": [[0.1, 0.2], [0.2, 0.3], [0.3, 0.2]], "style": flat, "show": show},
            {"id": "z1", "kind": "zone", "points": [[0.1, 0.5], [0.4, 0.5], [0.4, 0.8]], "style": flat, "show": show, "at": 3},
            {"id": "s1", "kind": "shape", "points": [[0.1, 0.1], [0.3, 0.3]], "geometry": {"shape": "star", "angle": 30}, "style": flat, "show": show, "at": 3},
            {"id": "t1", "kind": "text", "points": [[0.2, 0.6]], "text": "Space here", "style": flat, "show": show, "at": 3},
        ]
        clean = annotations.clean_document(document(*kept), duration=2, frames=50)
        self.assertEqual([item["kind"] for item in clean["items"]], ["line", "freehand", "zone", "shape", "text"])
        self.assertTrue(all(item["style"]["flat"] for item in clean["items"]))
        self.assertEqual([item.get("at") for item in clean["items"]], [None, None, 3, 3, 3])
        refused = [
            {"id": "sp", "kind": "spotlight", "points": [[0.4, 0.8]], "geometry": {"rx": 0.05, "ry": 0.02, "h": 0.3}},
            {"id": "tk", "kind": "token", "points": [[0.4, 0.8]], "team": "home", "label": "9"},
            {"id": "v1", "kind": "vignette", "points": [[0.4, 0.8]], "geometry": {"rx": 0.05, "ry": 0.1}},
        ]
        for bad in refused:
            with self.subTest(kind=bad["kind"]), self.assertRaisesRegex(ValueError, "cannot lie flat"):
                annotations.clean_document(document({**bad, "style": flat, "show": show}), duration=2, frames=50)

    def test_several_marked_frames_and_the_cameras_path_are_kept(self):
        # P2: a key per camera move, and the engine's path of the camera between them.
        marks = [{"id": "half-far", "at": [0.3, 0.22]}, {"id": "circle-right", "at": [0.1756, 0.5733]},
                 {"id": "box-r-far", "at": [0.8774, 0.3636]}, {"id": "box-r-near", "at": [0.6291, 0.9506]}]
        identity = [1, 0, 0, 0, 1, 0, 0, 0]
        camera = {"from": 5, "rows": [identity + [1], [1.001, 0, -0.012, 0, 1.001, 0.001, 0, 0, 0.82], identity + [1]],
                  "starts": [5, 7]}
        pitch = {"keys": [{"frame": 40, "pairs": marks}, {"frame": 6, "pairs": marks}], "camera": camera}
        clean = annotations.clean_document({**document(ring()), "pitch": pitch}, duration=2, frames=50)
        self.assertEqual([key["frame"] for key in clean["pitch"]["keys"]], [6, 40], "kept in frame order")
        self.assertEqual(clean["pitch"]["camera"], camera)
        key = {"frame": 6, "pairs": marks}
        for bad, message in (
                ({**camera, "from": 50}, "start on a frame"),
                ({**camera, "from": 48}, "covers 1 to"),  # 3 rows from frame 48 run past frame 50
                ({**camera, "rows": []}, "covers 1 to"),
                ({**camera, "rows": [identity]}, "8 numbers and how sure"),
                ({**camera, "rows": [identity + [1.5]]}, "between 0 and 1"),
                ({**camera, "rows": [[float("nan")] + identity[1:] + [1]]}, "must be a number"),
                ({**camera, "starts": []}, "where each stretch starts"),
                ({**camera, "starts": [6]}, "where each stretch starts"),
                ({**camera, "starts": [5, 9]}, "later frame it covers"),
                ({**camera, "starts": [5, 7, 7]}, "later frame it covers"),
                ({**camera, "extra": 1}, "its first frame, its rows"),
                ({"from": 0, "rows": [identity + [1]] * 4501, "starts": [0]}, "covers 1 to 4500")):
            with self.subTest(bad=str(bad)[:60]), self.assertRaisesRegex(ValueError, message):
                annotations.clean_document({**document(ring()), "pitch": {"keys": [key], "camera": bad}},
                                           duration=2, frames=5000 if len(bad.get("rows", [])) > 50 else 50)
        with self.assertRaisesRegex(ValueError, "list its calibrated frames"):
            annotations.clean_document({**document(ring()), "pitch": {"keys": [key], "other": 1}}, duration=2, frames=50)

    def test_a_flat_drawing_keeps_the_frame_it_was_drawn_on(self):
        flat = {**ring(style={"flat": True}), "at": 12}
        clean = annotations.clean_document(document(flat), duration=2, frames=50)
        self.assertEqual(clean["items"][0]["at"], 12)
        for bad, message in (({**ring(), "at": 12}, "Only a drawing flat on the pitch"),
                             ({**flat, "at": 50}, "not in the clip"),
                             ({**flat, "at": True}, "not in the clip"),
                             ({**flat, "at": -1}, "not in the clip")):
            with self.subTest(bad=bad), self.assertRaisesRegex(ValueError, message):
                annotations.clean_document(document(bad), duration=2, frames=50)

    def test_offside_lines_and_measures_lie_on_the_pitch(self):
        # P3: always flat, always on the video, fixed on the grass, kept with the frame they were placed on.
        style = {"stroke": "#ffd400", "width": 4, "flat": True}
        offside = {"id": "o1", "kind": "offside", "points": [[0.4, 0.6]], "style": style,
                   "show": {"from": 0, "to": 1, "animate": "draw"}, "at": 12}
        measure = {"id": "m1", "kind": "measure", "points": [[0.2, 0.5], [0.6, 0.7]], "style": style,
                   "show": {"from": 0, "to": 1}, "at": 3}
        clean = annotations.clean_document(document(offside, measure), duration=2, frames=50)
        self.assertEqual([(item["kind"], item["at"], item["style"]["flat"]) for item in clean["items"]],
                         [("offside", 12, True), ("measure", 3, True)])
        for bad, message in (({**offside, "style": {"stroke": "#ffd400"}}, "lies on the pitch"),
                             ({**offside, "style": {"flat": False}}, "lies on the pitch"),
                             ({**measure, "style": {}}, "lies on the pitch"),
                             ({**offside, "points": [[0.4, 0.6], [0.5, 0.6]]}, "1 to 1 points"),
                             ({**measure, "points": [[0.2, 0.5]]}, "2 to 2 points"),
                             ({**offside, "on": 0}, "not on a board"),
                             ({**measure, "on": 0}, "not on a board"),
                             ({**offside, "show": {"from": 0, "to": 1, "pulse": True}}, "cannot pulse"),
                             ({**offside, "geometry": {"rx": 0.1, "ry": 0.1}}, "no geometry"),
                             ({**measure, "text": "12 m"}, "has no text")):
            with self.subTest(bad=str(bad)[:70]), self.assertRaisesRegex(ValueError, message):
                annotations.clean_document(document(bad), duration=2, frames=50)
        with self.assertRaises(ValueError):  # an offside line is a spot of grass: it does not follow a player
            annotations.clean_document({**document({**offside, "points": [{"track": "t1", "dx": 0, "dy": 0}]}),
                                        "tracks": []}, duration=2, frames=50)

    def test_a_vignette_or_magnifier_can_follow_the_middle_of_a_player(self):
        track = {"id": "t1", "keyframes": {"0": [0.3, 0.8, 0.05, 0.2]}, "from": 0, "boxes": []}
        for kind, style in (("vignette", {"fill": "#000000", "fillOpacity": 0.6, "softness": 0.5}),
                            ("magnifier", {"stroke": "#ffffff", "width": 4, "zoom": 2})):
            item = {"id": kind, "kind": kind, "points": [{"track": "t1", "dx": 0.01, "dy": -0.02, "on": "body", "h": 0.2}],
                    "style": style, "show": {"from": 0, "to": 1}, "geometry": {"rx": 0.05, "ry": 0.09}}
            with self.subTest(kind=kind):
                cleaned = annotations.clean_document({**document(item), "tracks": [track]}, duration=2, frames=50)
                self.assertEqual(cleaned["items"][0]["points"][0], {"track": "t1", "dx": 0.01, "dy": -0.02, "on": "body", "h": 0.2})
                for bad in ({"track": "t1", "dx": 0, "dy": 0, "on": "head"}, {"track": "t1", "dx": 0, "dy": 0, "at": "body"},
                            {"track": "t1", "dx": 0, "dy": 0, "h": 0.2}, {"track": "t1", "dx": 0, "dy": 0, "on": "body", "h": 0}):
                    with self.assertRaises(ValueError):
                        annotations.clean_document({**document({**item, "points": [bad]}), "tracks": [track]}, duration=2, frames=50)

    def test_a_vignette_is_an_oval_or_a_box(self):
        item = {"id": "v", "kind": "vignette", "points": [[0.5, 0.5]], "show": {"from": 0, "to": 1},
                "geometry": {"rx": 0.05, "ry": 0.2}, "style": {"fill": "#000000", "fillOpacity": 0.6, "outline": "box"}}
        cleaned = annotations.clean_document(document(item), duration=2, frames=50)
        self.assertEqual(cleaned["items"][0]["style"]["outline"], "box")
        with self.assertRaisesRegex(ValueError, "outline"):
            annotations.clean_document(document({**item, "style": {"outline": "star"}}), duration=2, frames=50)

    def test_a_measure_can_follow_players(self):
        # Its ends dropped on followed players' feet are links; the distance is read again on every frame.
        track = {"id": "t1", "keyframes": {"0": [0.3, 0.8, 0.05, 0.2]}, "from": 0, "boxes": []}
        style = {"stroke": "#ffd400", "width": 4, "flat": True}
        measure = {"id": "m2", "kind": "measure", "points": [{"track": "t1", "dx": 0, "dy": 0}, [0.6, 0.7]],
                   "style": style, "show": {"from": 0, "to": 1}, "at": 3}
        clean = annotations.clean_document({**document(measure), "tracks": [track]}, duration=2, frames=50)
        self.assertEqual(clean["items"][0]["points"][0]["track"], "t1")

    def test_a_minimap_stays_where_it_is_put_on_the_video(self):
        # P3b: a small pitch in the picture; its players come from the followed tracks, not from the document.
        style = {"stroke": "#ffffff", "width": 2, "fill": "#1f6f3a", "fillOpacity": 0.85, "color": "#ffd400", "size": 60}
        minimap = {"id": "n1", "kind": "minimap", "points": [[0.7, 0.05]], "style": style, "show": {"from": 0, "to": 1}}
        clean = annotations.clean_document(document(minimap), duration=2, frames=50)
        self.assertEqual((clean["items"][0]["kind"], clean["items"][0]["points"], clean["items"][0]["style"]["size"]),
                         ("minimap", [[0.7, 0.05]], 60))
        for bad, message in (({**minimap, "points": [[0.7, 0.05], [0.8, 0.1]]}, "1 to 1 points"),
                             ({**minimap, "on": 0}, "not on a board"),
                             ({**minimap, "style": {**style, "flat": True}}, "cannot lie flat"),
                             ({**minimap, "style": {**style, "size": 500}}, "size"),
                             ({**minimap, "at": 3}, "Only a drawing flat"),
                             ({**minimap, "show": {"from": 0, "to": 1, "pulse": True}}, "cannot pulse"),
                             ({**minimap, "geometry": {"rx": 0.1, "ry": 0.1}}, "no geometry")):
            with self.subTest(bad=str(bad)[:70]), self.assertRaisesRegex(ValueError, message):
                annotations.clean_document(document(bad), duration=2, frames=50)
        with self.assertRaises(ValueError):  # a corner linked to a player
            annotations.clean_document({**document({**minimap, "points": [{"track": "t1", "dx": 0, "dy": 0}]}), "tracks": []},
                                       duration=2, frames=50)

    def test_a_minimap_colours_each_team_and_a_player_knows_their_side(self):
        style = {"stroke": "#ffffff", "width": 2, "fill": "#1f6f3a", "fillOpacity": 0.85, "color": "#ffd400",
                 "home": "#D6262E", "away": "#1f5fd1", "size": 60}
        minimap = {"id": "n2", "kind": "minimap", "points": [[0.7, 0.05]], "style": style, "show": {"from": 0, "to": 1}}
        clean = annotations.clean_document(document(minimap), duration=2, frames=50)
        self.assertEqual((clean["items"][0]["style"]["home"], clean["items"][0]["style"]["away"]), ("#d6262e", "#1f5fd1"))
        with self.assertRaises(ValueError):
            annotations.clean_document(document({**minimap, "style": {**style, "home": "red"}}), duration=2, frames=50)
        player = {"id": "t1", "team": "away", "keyframes": {"0": [0.3, 0.8, 0.05, 0.2]}, "from": 0, "boxes": []}
        kept = annotations.clean_document({**document(minimap), "tracks": [player]}, duration=2, frames=50)
        self.assertEqual(kept["tracks"][0]["team"], "away")
        with self.assertRaisesRegex(ValueError, "home, away or other"):
            annotations.clean_document({**document(minimap), "tracks": [{**player, "team": "ref"}]}, duration=2, frames=50)

    def test_shapes_keep_which_shape_they_are(self):
        shape = {"id": "s1", "kind": "shape", "points": [[0.1, 0.2], [0.4, 0.5]], "geometry": {"shape": "star"},
                 "style": {"stroke": "#ffffff", "fill": "#2f80ed", "fillOpacity": 0.2, "pattern": "cross", "dashed": True},
                 "show": {"from": 0, "to": 1, "animate": "draw", "pulse": True}}
        clean = annotations.clean_document(document(shape), duration=2, frames=50)
        self.assertEqual(clean["items"][0]["geometry"], {"shape": "star"})
        turned = annotations.clean_document(document({**shape, "geometry": {"shape": "star", "angle": 33.333}}),
                                            duration=2, frames=50)
        self.assertEqual(turned["items"][0]["geometry"], {"shape": "star", "angle": 33.33})
        straight = annotations.clean_document(document({**shape, "geometry": {"shape": "star", "angle": 0}}),
                                              duration=2, frames=50)
        self.assertEqual(straight["items"][0]["geometry"], {"shape": "star"})
        with self.assertRaises(ValueError):
            annotations.clean_document(document({**shape, "geometry": {"shape": "star", "angle": 400}}), duration=2, frames=50)
        for bad, message in (({**shape, "geometry": {"shape": "circle"}}, "must be one of"),
                             ({**shape, "geometry": None}, "must be one of"),
                             ({**shape, "geometry": {"shape": "rect", "rx": 1}}, "must be one of"),
                             ({**shape, "points": [[0.1, 0.2]]}, "2 to 2 points")):
            with self.subTest(bad=bad), self.assertRaisesRegex(ValueError, message):
                annotations.clean_document(document(bad), duration=2, frames=50)

    def test_pop_shrink_slide_out_blink_bounce_and_the_loop_speed_are_kept(self):
        show = {"from": 0, "to": 1, "animate": "pop", "animateOut": "shrink", "animSeconds": 0.4, "loop": "bounce", "loopSeconds": 0.8}
        clean = annotations.clean_document(document(ring(show=show)), duration=2, frames=50)
        self.assertEqual(clean["items"][0]["show"], {**show, "ease": "ease-out"})
        slide_out = {"from": 0, "to": 1, "animateOut": "slide", "pulse": True, "loopSeconds": 2}
        clean = annotations.clean_document(document(ring(show=slide_out)), duration=2, frames=50)
        self.assertEqual(clean["items"][0]["show"]["animateOut"], "slide")
        self.assertEqual(clean["items"][0]["show"]["loopSeconds"], 2)
        for bad, message in (
            ({"loop": "spin"}, "Unknown looping effect"),
            ({"loop": "blink", "loopSeconds": 0.1}, "Loop length"),
            ({"loop": "blink", "loopSeconds": 9}, "Loop length"),
            ({"loopSeconds": 1}, "needs a pulse, blink or bounce"),
            ({"animateOut": "spin"}, "Unknown exit animation"),
        ):
            with self.subTest(bad=bad), self.assertRaisesRegex(ValueError, message):
                annotations.clean_document(document(ring(show={"from": 0, "to": 1, **bad})), duration=2, frames=50)

    def test_no_animation_stores_no_animation_settings(self):
        clean = annotations.clean_document(document(ring(show={"from": 0, "to": 1, "animSeconds": 2, "ease": "linear"})),
                                           duration=2, frames=50)
        self.assertEqual(clean["items"][0]["show"], {"from": 0, "to": 1, "animate": "none"})

    def test_too_many_drawings_are_refused(self):
        many = [ring(f"r{i}") for i in range(annotations.MAX_ITEMS + 1)]
        with self.assertRaises(ValueError):
            annotations.clean_document(document(*many), duration=2, frames=50)


def make_clip(path: Path, seconds=2, fps=25, size="320x240", codec="libx264", pix_fmt="yuv420p", audio=None, extra=()):
    path.parent.mkdir(parents=True, exist_ok=True)
    command = [sample_ffmpeg(_find_ffmpeg(), [codec, audio]), "-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i",
               f"testsrc2=size={size}:rate={fps}:duration={seconds}"]
    if audio:
        command += ["-f", "lavfi", "-i", f"sine=duration={seconds}"]
    command += ["-pix_fmt", pix_fmt, "-c:v", codec]
    if codec == "libx264":
        command += ["-preset", "ultrafast"]
    if audio:
        command += ["-c:a", audio]
    subprocess.run(command + list(extra) + [str(path)], check=True)
    return path


def playback_info(path: Path) -> dict:
    import playback
    return playback.probe(_find_ffmpeg(), path)


def frame_hashes(path: Path) -> list[str]:
    """MD5 of every encoded video packet: equal lists mean the picture was copied, not re-encoded."""
    result = subprocess.run([_find_ffmpeg(), "-hide_banner", "-loglevel", "error", "-i", str(path), "-map", "0:v:0",
                             "-c", "copy", "-f", "framemd5", "-"], capture_output=True, text=True, check=True)
    return [line.split(",")[-1].strip() for line in result.stdout.splitlines() if line and not line.startswith("#")]


class EditorApiTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.data = Path(self.temporary.name)
        self.server = create_server("127.0.0.1", 0, self.data)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.base = f"http://127.0.0.1:{self.server.server_port}"
        self.project = self.server.match_store.create("Editor test")
        self.preview = make_clip(self.data / "previews" / "preview-1.mp4")
        self.server.media_files["previewtoken"] = self.preview

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)
        self.temporary.cleanup()

    def call(self, path, payload=None):
        data = None if payload is None else json.dumps(payload).encode("utf-8")
        request = Request(self.base + path, data=data, method="POST" if data else "GET",
                          headers={"Content-Type": "application/json"})
        try:
            with urlopen(request, timeout=20) as response:
                return response.status, json.loads(response.read())
        except HTTPError as error:
            return error.code, json.loads(error.read())

    def annotate(self):
        status, result = self.call("/api/editor/clips", {"project_id": self.project["id"], "media": "previewtoken",
                                                          "name": "Saka 34'.mp4"})
        self.assertEqual(status, 201, result)
        return result["clip"]

    def test_annotate_copies_the_clip_into_the_project_and_describes_it(self):
        clip = self.annotate()
        self.assertEqual(clip["name"], "Saka 34'")
        self.assertEqual((clip["fps"], clip["width"], clip["height"], clip["frames"]), (25, 320, 240, 50))
        copied = self.data / "projects" / self.project["id"] / "clips" / f"{clip['id']}.mp4"
        self.assertEqual(copied.read_bytes(), self.preview.read_bytes())
        self.preview.unlink()  # the scratch clip may be pruned; the copy stays
        status, opened = self.call(f"/api/editor/{self.project['id']}/{clip['id']}")
        self.assertEqual(status, 200)
        self.assertEqual(opened["annotations"], annotations.empty_document())
        self.assertFalse(opened["changed"])
        with urlopen(self.base + opened["url"], timeout=5) as response:
            self.assertEqual(response.read(), copied.read_bytes())

    def test_drawings_save_and_reopen(self):
        clip = self.annotate()
        path = f"/api/editor/{self.project['id']}/{clip['id']}"
        status, saved = self.call(path, {"annotations": document(ring())})
        self.assertEqual(status, 200, saved)
        status, opened = self.call(path)
        self.assertEqual(opened["annotations"]["items"][0]["id"], "r1")
        on_disk = self.data / "projects" / self.project["id"] / "annotations" / f"{clip['id']}.json"
        self.assertEqual(json.loads(on_disk.read_text())["items"][0]["kind"], "ring")
        self.assertFalse(list(on_disk.parent.glob("saving-*")))  # atomic write left nothing behind

    def test_freezes_save_and_reopen(self):
        clip = self.annotate()
        path = f"/api/editor/{self.project['id']}/{clip['id']}"
        value = {"version": 1, "items": [ring(show={"from": 0.5, "to": 4.5, "animate": "grow", "animSeconds": 0.3,
                                                     "ease": "ease-out"})],
                 "freezes": [{"atFrame": 12, "seconds": 2.75}]}
        status, saved = self.call(path, {"annotations": value})
        self.assertEqual(status, 200, saved)
        opened = self.call(path)[1]["annotations"]
        self.assertEqual(opened["freezes"], [{"atFrame": 12, "seconds": 2.75}])
        self.assertEqual(opened["items"][0]["show"]["animate"], "grow")
        status, _ = self.call(path, {"annotations": {**value, "freezes": [{"atFrame": 50, "seconds": 1}]}})  # frame 51 of 50
        self.assertEqual(status, 400)

    def test_the_pitch_saves_and_reopens(self):
        clip = self.annotate()
        path = f"/api/editor/{self.project['id']}/{clip['id']}"
        marks = [{"id": mark, "at": at} for mark, at in
                 (("half-far", [0.1, 0.3]), ("box-r-far", [0.3, 0.4]), ("box-r-near", [0.5, 0.3]), ("spot-r", [0.7, 0.4]))]
        value = {**document(ring(style={"flat": True})), "pitch": {"keys": [{"frame": 3, "pairs": marks}]}}
        status, saved = self.call(path, {"annotations": value})
        self.assertEqual(status, 200, saved)
        opened = self.call(path)[1]["annotations"]
        self.assertEqual(opened["pitch"], value["pitch"])
        self.assertTrue(opened["items"][0]["style"]["flat"])

    def test_bad_drawings_leave_the_saved_ones_untouched(self):
        clip = self.annotate()
        path = f"/api/editor/{self.project['id']}/{clip['id']}"
        self.call(path, {"annotations": document(ring())})
        status, result = self.call(path, {"annotations": document(ring(kind="laser"))})
        self.assertEqual(status, 400)
        self.assertIn("Unknown drawing type", result["error"])
        self.assertEqual(self.call(path)[1]["annotations"]["items"][0]["kind"], "ring")

    def test_a_changed_video_is_reported(self):
        clip = self.annotate()
        copied = self.data / "projects" / self.project["id"] / "clips" / f"{clip['id']}.mp4"
        with copied.open("ab") as handle:
            handle.write(b"\0")
        self.assertTrue(self.call(f"/api/editor/{self.project['id']}/{clip['id']}")[1]["changed"])

    def test_only_watched_clips_can_be_annotated(self):
        outside = make_clip(self.data / "elsewhere" / "private.mp4")
        self.server.media_files["outside"] = outside
        for media in ("outside", "missing", ""):
            status, result = self.call("/api/editor/clips", {"project_id": self.project["id"], "media": media})
            self.assertEqual(status, 404, media)
        self.assertFalse((self.data / "projects" / self.project["id"] / "clips").exists())

    def pick(self, source):
        """Make the system file dialog answer with `source` (or cancel, for None)."""
        choice = self.data / "pick.txt"
        choice.write_text("" if source is None else str(source), encoding="utf-8")
        return patch.dict("os.environ", {"VIZORPLAY_TEST_VIDEO_PICK": str(choice)})

    def add_local(self, source, project_id=None, session_id=None):
        """Choose `source` (a path, or a list of paths for several) in the (stand-in) file dialog and wait for the
        background copy. Returns (status, body)."""
        # The environment stays patched until the job ends: restoring os.environ while the background
        # thread starts ffmpeg races the exec on Linux ("[Errno 14] Bad address").
        body = {"project_id": project_id or self.project["id"]}
        if session_id is not None:
            body["session_id"] = session_id
        with self.pick("\n".join(map(str, source)) if isinstance(source, list) else source):
            status, started = self.call("/api/editor/clips/local", body)
            if status != 202:
                return status, started
            for _ in range(200):
                job = self.call(f"/api/editor-jobs/{started['job']['id']}")[1]["job"]
                if job["status"] != "running":
                    return (201, job["result"]) if job["status"] == "done" else (400, job)
                time.sleep(0.1)
        self.fail("the clip never finished being added")

    def test_a_clip_from_this_computer_is_added_as_its_own_session(self):
        mine = make_clip(self.data / "Downloads" / "Rice goal.mp4", seconds=2)
        status, result = self.add_local(mine)
        self.assertEqual(status, 201, result)
        clip = result["clip"]
        self.assertEqual((clip["name"], clip["frames"]), ("Rice goal", 50))
        copied = self.data / "projects" / self.project["id"] / "clips" / f"{clip['id']}.mp4"
        self.assertEqual(copied.read_bytes(), mine.read_bytes())  # an H.264 MP4 is copied untouched
        self.assertTrue(mine.is_file())  # the original is never changed or moved
        self.assertEqual([s["name"] for s in self.sessions()], ["Rice goal"])
        self.assertEqual(self.call(f"/api/editor/{self.project['id']}/{clip['id']}")[0], 200)

    def test_several_clips_from_this_computer_share_one_new_session_in_the_order_chosen(self):
        first = make_clip(self.data / "Downloads" / "Rice goal.mp4", seconds=1)
        second = make_clip(self.data / "Downloads" / "Saka run.mkv", seconds=1)
        status, result = self.add_local([first, second])
        self.assertEqual(status, 201, result)
        self.assertEqual([clip["name"] for clip in result["clips"]], ["Rice goal", "Saka run"])
        self.assertEqual(result["clip"]["id"], result["clips"][0]["id"])  # the editor opens the first
        [session] = self.sessions()
        self.assertEqual(session["name"], "Rice goal and 1 more")
        self.assertEqual([item["name"] for item in session["items"]], ["Rice goal", "Saka run"])

    def test_clips_from_this_computer_join_the_open_session(self):
        status, result = self.add_local(make_clip(self.data / "Downloads" / "Opener.mp4", seconds=1))
        self.assertEqual(status, 201, result)
        session_id = result["session"]["id"]
        more = [make_clip(self.data / "Downloads" / f"Extra {n}.mp4", seconds=1) for n in (1, 2)]
        status, result = self.add_local(more, session_id=session_id)
        self.assertEqual(status, 201, result)
        self.assertEqual(result["session"]["id"], session_id)
        [session] = self.sessions()
        self.assertEqual([item["name"] for item in session["items"]], ["Opener", "Extra 1", "Extra 2"])
        self.assertEqual(session["name"], "Opener")  # an existing session keeps its name

    def test_a_file_that_cannot_be_added_keeps_none_of_the_files_chosen_with_it(self):
        good = make_clip(self.data / "Downloads" / "Good.mp4", seconds=1)
        broken = self.data / "Downloads" / "broken.mp4"
        broken.write_bytes(b"not really a video")
        status, _ = self.add_local([good, broken])
        self.assertEqual(status, 400)
        self.assertEqual(self.sessions(), [])
        folder = self.data / "projects" / self.project["id"] / "clips"
        self.assertFalse(folder.exists() and any(path.suffix == ".mp4" for path in folder.iterdir()))

    def test_a_clip_from_the_app_and_videos_from_this_computer_share_one_saved_session(self):
        # A clip sent from a player inside the app starts the session...
        status, sent = self.call("/api/editor/clips", {"project_id": self.project["id"], "media": "previewtoken",
                                                        "name": "Saka 34'.mp4"})
        self.assertEqual(status, 201, sent)
        session_id = sent["session"]["id"]
        # ...videos from this computer join it later, after it was saved...
        sources = [make_clip(self.data / "Downloads" / f"{name}.mp4", seconds=1) for name in ("Press", "Turnover")]
        status, result = self.add_local(sources, session_id=session_id)
        self.assertEqual(status, 201, result)
        self.assertEqual(result["session"]["id"], session_id)
        # ...and another clip from the app joins the same session too.
        status, again = self.call("/api/editor/clips", {"project_id": self.project["id"], "media": "previewtoken",
                                                         "name": "Rice 61'.mp4", "session_id": session_id})
        self.assertEqual(status, 201, again)
        sessions = self.sessions()
        self.assertEqual(len(sessions), 1)
        self.assertEqual([clip["name"] for clip in sessions[0]["clips"]], ["Saka 34'", "Press", "Turnover", "Rice 61'"])
        self.assertEqual([item["name"] for item in sessions[0]["items"]], ["Saka 34'", "Press", "Turnover", "Rice 61'"])

    def png(self, colour="green", size=(64, 36)):
        from io import BytesIO
        from PIL import Image
        data = BytesIO()
        Image.new("RGB", size, colour).save(data, "PNG")
        return data.getvalue()

    def test_one_session_holds_pictures_and_videos_from_every_path_in_any_order(self):
        # A picture first, then a clip from the app, then a video and a picture from this computer, then a frame-style
        # picture from the page: all in one session, in the order they came, nothing refused.
        picture = self.server.editor_clips.import_picture(self.project["id"], self.png(), "board.png")
        session = self.server.editor_clips.add_to_session(self.project["id"], picture["id"], None, "Mixed")
        status, result = self.call("/api/editor/clips", {"project_id": self.project["id"], "media": "previewtoken",
                                                          "name": "Saka 34'.mp4", "session_id": session["id"]})
        self.assertEqual(status, 201, result)
        video = make_clip(self.data / "Downloads" / "Press.mp4", seconds=1)
        still = self.data / "Downloads" / "Shape.png"
        still.write_bytes(self.png("blue", (80, 45)))
        status, result = self.add_local([video, still], session_id=session["id"])
        self.assertEqual(status, 201, result)
        self.assertEqual([clip.get("kind", "video") for clip in result["clips"]], ["video", "picture"])
        request = Request(f"{self.base}/api/editor-pictures/{self.project['id']}?to={session['id']}", data=self.png("red"),
                          method="POST", headers={"Content-Type": "application/octet-stream", "X-File-Name": "Late.png"})
        with urlopen(request, timeout=10) as response:
            self.assertEqual(json.loads(response.read())["session"]["id"], session["id"])
        [mixed] = self.sessions()
        self.assertEqual([(clip["name"], clip["media"]) for clip in mixed["clips"]],
                         [("board", "picture"), ("Saka 34'", "video"), ("Press", "video"), ("Shape", "picture"), ("Late", "picture")])
        self.assertNotIn("pictures", mixed)  # no kind of session any more
        # A picture is held for five seconds until it is changed; a video plays for its own length.
        self.assertEqual([clip["seconds"] for clip in mixed["clips"] if clip["media"] == "picture"], [5.0, 5.0, 5.0])
        # Moving a video into a session that began with a picture, and a picture into one of videos, both work.
        other = self.server.editor_clips.add_to_session(self.project["id"], picture["id"], None, "Elsewhere")
        status, _ = self.call(f"/api/editor-sessions/{self.project['id']}/move-clip",
                              {"session_id": other["id"], "clip_id": result["clips"][0]["id"]})
        self.assertEqual(status, 200)
        moved = next(each for each in self.sessions() if each["id"] == other["id"])
        self.assertEqual([clip["media"] for clip in moved["clips"]], ["picture", "video"])

    def test_a_picture_is_held_for_the_seconds_set_in_its_session(self):
        picture = self.server.editor_clips.import_picture(self.project["id"], self.png(), "board.png")
        session = self.server.editor_clips.add_to_session(self.project["id"], picture["id"], None, "Talk")
        status, result = self.call("/api/editor/clips", {"project_id": self.project["id"], "media": "previewtoken",
                                                          "name": "Saka 34'.mp4", "session_id": session["id"]})
        self.assertEqual(status, 201, result)
        hold = f"/api/editor-sessions/{self.project['id']}/hold"
        status, answer = self.call(hold, {"session_id": session["id"], "clip_id": picture["id"], "seconds": 7.5})
        self.assertEqual(status, 200, answer)
        [held] = answer["sessions"]
        self.assertEqual(held["items"][0]["seconds"], 7.5)
        self.assertEqual(held["clips"][1]["media"], "video")
        for refused in (0.2, 31, True, "5", None):
            status, _ = self.call(hold, {"session_id": session["id"], "clip_id": picture["id"], "seconds": refused})
            self.assertEqual(status, 400, refused)
        status, answer = self.call(hold, {"session_id": session["id"], "clip_id": result["clip"]["id"], "seconds": 3})
        self.assertEqual(status, 400)
        self.assertIn("video plays for its own length", answer["error"])
        status, _ = self.call(hold, {"session_id": "s" + "b" * 16, "clip_id": picture["id"], "seconds": 3})
        self.assertEqual(status, 404)
        # The hold goes with the picture: moved to another session, it starts again at five seconds.
        other = self.server.editor_clips.add_to_session(self.project["id"], result["clip"]["id"], None, "Other")
        self.server.editor_clips.add_to_session(self.project["id"], picture["id"], other["id"])
        moved = next(each for each in self.sessions() if each["id"] == other["id"])
        self.assertEqual(moved["clips"][1]["seconds"], 5.0)

    def test_clips_from_this_computer_are_refused_where_they_cannot_go(self):
        clip = make_clip(self.data / "Downloads" / "One.mp4", seconds=1)
        notes = self.data / "Downloads" / "notes.txt"
        notes.write_text("not a video", encoding="utf-8")
        with patch("packaging.clipmaker_api_server.choose_video_files") as dialog:
            status, _ = self.call("/api/editor/clips/local", {"project_id": self.project["id"], "session_id": "s" + "a" * 16})
            self.assertEqual(status, 404)
            status, _ = self.call("/api/editor/clips/local", {"project_id": self.project["id"], "session_id": "../x"})
            self.assertEqual(status, 400)
            status, _ = self.call("/api/editor/clips/local", {"project_id": self.project["id"], "path": "C:/x.mp4"})
            self.assertEqual(status, 400)  # the page never names a file
            dialog.assert_not_called()
        status, result = self.add_local([clip] * 21)
        self.assertEqual(status, 400, result)
        self.assertIn("up to 20", result["error"])
        status, result = self.add_local([clip, notes])
        self.assertEqual(status, 400, result)
        self.assertIn("not a video or a picture", result["error"])
        self.assertEqual(self.sessions(), [], "nothing was kept from a refused choice")
        status, _ = self.call(f"/api/editor-pictures/{self.project['id']}?to=s{'c' * 16}", {"x": 1})
        self.assertEqual(status, 404)

    def test_a_clip_the_player_cannot_open_is_converted(self):
        mine = self.data / "Downloads" / "Odegaard.mkv"
        make_clip(mine)
        status, result = self.add_local(mine)
        self.assertEqual(status, 201, result)
        copied = self.data / "projects" / self.project["id"] / "clips" / f"{result['clip']['id']}.mp4"
        self.assertEqual(probe_video(copied, _find_ffmpeg())["frames"], result["clip"]["frames"])
        self.assertIn(b"ftyp", copied.read_bytes()[:16])  # a real MP4, not the MKV renamed
        self.assertEqual(result["clip"]["name"], "Odegaard")

    def test_cancelling_the_dialog_or_choosing_a_non_video_adds_nothing(self):
        with self.pick(None):
            status, result = self.call("/api/editor/clips/local", {"project_id": self.project["id"]})
        self.assertEqual((status, result), (200, {"cancelled": True}))
        notes = self.data / "Downloads" / "notes.txt"
        notes.parent.mkdir(exist_ok=True)
        notes.write_text("not a video")
        broken = self.data / "Downloads" / "broken.mp4"
        broken.write_bytes(b"not really a video")
        for bad in (notes, broken):
            status, _ = self.add_local(bad)
            self.assertEqual(status, 400, bad.name)
        status, _ = self.add_local(make_clip(self.data / "Downloads" / "ok.mp4"), "no-such-project")
        self.assertEqual(status, 400)
        self.assertEqual(self.sessions(), [])
        folder = self.data / "projects" / self.project["id"] / "clips"
        self.assertFalse(folder.exists() and any(folder.iterdir()))  # no half-copied file left behind

    def test_converting_a_clip_reports_progress_and_can_be_cancelled(self):
        mine = self.data / "Downloads" / "Long.mkv"
        make_clip(mine, seconds=2)
        with self.pick(mine):  # kept patched until the job ends (see add_local)
            status, started = self.call("/api/editor/clips/local", {"project_id": self.project["id"]})
            self.assertEqual(status, 202, started)
            self.assertEqual(started["file"], "Long.mkv")
            job_id = started["job"]["id"]
            self.call(f"/api/editor-jobs/{job_id}/cancel", {})
            for _ in range(100):
                job = self.call(f"/api/editor-jobs/{job_id}")[1]["job"]
                if job["status"] != "running":
                    break
                time.sleep(0.1)
        # Cancelled in time: nothing is kept. (A tiny clip may finish first; then it is a normal session.)
        self.assertIn(job["status"], ("cancelled", "done"))
        if job["status"] == "cancelled":
            self.assertEqual(self.sessions(), [])
            folder = self.data / "projects" / self.project["id"] / "clips"
            self.assertFalse(folder.exists() and any(folder.iterdir()))

    def test_progress_is_reported_while_a_clip_is_converted(self):
        from app.telestration import clips
        seen = []
        target = self.data / "out.mp4"
        mine = make_clip(self.data / "Downloads" / "Old.avi", seconds=2, codec="mpeg4")  # no player opens this picture
        self.assertEqual(clips.make_playable(mine, target, _find_ffmpeg(), 2.0, lambda done, total: seen.append(done / total)), "encode")
        self.assertTrue(seen and seen[-1] > 0.9 and seen == sorted(seen), seen)
        class Stopped:
            def is_set(self):
                return True
        with self.assertRaises(clips.ImportCancelled):
            clips.make_playable(mine, self.data / "never.mp4", _find_ffmpeg(), 2.0, None, Stopped())

    def test_a_picture_that_plays_is_copied_not_re_encoded(self):
        from app.telestration import clips
        ffmpeg = _find_ffmpeg()
        for system in ("windows", "mac", "linux"):
            mine = make_clip(self.data / "Downloads" / f"{system}.mkv", audio="libmp3lame")
            target = self.data / f"{system}.mp4"
            self.assertEqual(clips.make_playable(mine, target, ffmpeg, 2.0, system=system), "remux", system)
            before, after = playback_info(mine), playback_info(target)
            self.assertEqual(after["video"]["codec"], "h264")
            self.assertEqual(after["audio"]["codec"], "aac")  # only the sound was converted
            self.assertEqual(frame_hashes(mine), frame_hashes(target), system)  # the picture is byte for byte the same
        plain = make_clip(self.data / "Downloads" / "plain.mp4", audio="aac")
        self.assertEqual(clips.make_playable(plain, self.data / "plain-out.mp4", ffmpeg, 2.0), "copy")

    def test_each_system_re_encodes_only_what_its_player_cannot_open(self):
        from app.telestration import clips
        def info(codec, pix="yuv420p", audio="aac", tag="", fmt="matroska,webm"):
            return {"format": fmt, "video": {"codec": codec, "profile": "", "tag": tag, "pix_fmt": pix},
                    "audio": {"codec": audio, "layout": "stereo"} if audio else None}
        ten_bit = info("h264", "yuv420p10le")
        self.assertEqual(clips.plan_for(ten_bit, ".mkv", "windows"), "remux")
        self.assertEqual(clips.plan_for(ten_bit, ".mkv", "mac"), "encode")
        self.assertEqual(clips.plan_for(ten_bit, ".mkv", "linux"), "encode")  # Linux follows the Mac
        vp9 = info("vp9", fmt="matroska,webm")
        self.assertEqual(clips.plan_for(vp9, ".webm", "windows"), "remux")
        self.assertEqual(clips.plan_for(vp9, ".webm", "mac"), "encode")
        self.assertEqual(clips.plan_for(vp9, ".webm", "linux"), "encode")
        for system in ("windows", "mac", "linux"):
            self.assertEqual(clips.plan_for(info("mpeg4", fmt="avi"), ".avi", system), "encode")
            self.assertEqual(clips.plan_for(info("wmv3", fmt="asf"), ".wmv", system), "encode")
            self.assertEqual(clips.plan_for(info("h264", fmt="mov,mp4,m4a,3gp,3g2,mj2", audio=None), ".mp4", system), "copy")
            self.assertEqual(clips.plan_for(info("h264", fmt="mov,mp4,m4a,3gp,3g2,mj2", audio="ac3"), ".mp4", system), "remux")
        surround = info("h264", fmt="mov,mp4,m4a,3gp,3g2,mj2")
        surround["audio"]["layout"] = "5.1(side)"
        for system in ("windows", "mac", "linux"):
            self.assertEqual(clips.plan_for(surround, ".mp4", system), "remux", system)  # its sound becomes stereo
        # A codec this computer's player reported it lacks (HEVC without the Windows extension) is converted.
        hevc = info("hevc", fmt="mov,mp4,m4a,3gp,3g2,mj2")
        self.assertEqual(clips.plan_for(hevc, ".mp4", "windows"), "remux")
        self.assertEqual(clips.plan_for(hevc, ".mp4", "windows", playable={"h264", "vp9"}), "encode")
        # Pictures that would play but mislead the editor are re-encoded on every system.
        plain = info("h264", fmt="mov,mp4,m4a,3gp,3g2,mj2")
        for flag in ({"vfr": True}, {"rotation": 90}, {"interlaced": True}, {"hdr": "pq"}):
            for system in ("windows", "mac", "linux"):
                self.assertEqual(clips.plan_for(plain, ".mp4", system, flag), "encode", (flag, system))
        self.assertEqual(clips.plan_for(plain, ".mp4", "windows", {"rotation": 0, "vfr": False}), "copy")
        hev1 = info("hevc", tag="hev1", fmt="mov,mp4,m4a,3gp,3g2,mj2")
        self.assertEqual(clips.plan_for(hev1, ".mp4", "mac"), "encode")
        self.assertEqual(clips.plan_for(hev1, ".mp4", "windows"), "remux")
        self.assertEqual(clips.plan_for(info("hevc", fmt="mpegts"), ".ts", "linux"), "encode")

    def test_phone_and_broadcast_clips_are_made_steady_upright_and_progressive(self):
        """Drawings sit on frame numbers: an uneven frame rate drifts, a rotated picture is drawn sideways, interlaced
        fields comb. Such clips are converted on import, to a constant rate, upright and progressive."""
        from app.telestration import clips
        import video_encoder as ve
        ffmpeg = _find_ffmpeg()
        folder = self.data / "Downloads"
        folder.mkdir(exist_ok=True)
        phone = folder / "phone.mp4"  # 30 fps that drops to 15 fps half-way, as phones do in low light
        subprocess.run([ffmpeg, "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=320x240:rate=30:duration=4",
                        "-vf", "select='lt(t,2)+not(mod(n,2))'", "-fps_mode", "vfr", "-c:v", "libx264", "-preset",
                        "ultrafast", "-pix_fmt", "yuv420p", "-video_track_timescale", "30000", str(phone)], check=True)
        self.assertTrue(ve.frame_rate_varies(ffmpeg, phone))
        steady = self.data / "steady.mp4"
        self.assertEqual(clips.make_playable(phone, steady, ffmpeg, 4.0, system="windows"), "encode")
        self.assertFalse(ve.frame_rate_varies(ffmpeg, steady))
        self.assertEqual(probe_video(steady, ffmpeg)["fps"], 30.0)  # the camera's rate, not the 22.5 average
        upright = make_clip(folder / "upright.mp4", size="320x240")
        turned = folder / "turned.mp4"
        subprocess.run([ffmpeg, "-v", "error", "-y", "-display_rotation", "90", "-i", str(upright), "-c", "copy",
                        str(turned)], check=True)
        out = self.data / "turned-out.mp4"
        self.assertEqual(clips.make_playable(turned, out, ffmpeg, 2.0, system="mac"), "encode")
        made = probe_video(out, ffmpeg)
        self.assertEqual((made["width"], made["height"]), (240, 320))  # what the analyst sees, so drawings line up
        self.assertEqual(ve.describe(ffmpeg, out)["rotation"], 0)
        fields = folder / "broadcast.mkv"
        subprocess.run([ffmpeg, "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=50:duration=2",
                        "-vf", "tinterlace=mode=interleave_top,setfield=tff", "-flags", "+ildct+ilme", "-c:v", "libx264",
                        "-preset", "ultrafast", "-x264-params", "tff=1", str(fields)], check=True)
        self.assertTrue(ve.describe(ffmpeg, fields)["interlaced"])
        out = self.data / "fields-out.mp4"
        self.assertEqual(clips.make_playable(fields, out, ffmpeg, 2.0, system="linux"), "encode")
        self.assertFalse(ve.describe(ffmpeg, out)["interlaced"])

    def sessions(self):
        status, result = self.call(f"/api/editor-sessions/{self.project['id']}")
        self.assertEqual(status, 200, result)
        return result["sessions"]

    def test_one_clip_gets_its_own_session_and_several_can_share_one(self):
        first = self.annotate()
        status, result = self.call("/api/editor/clips", {"project_id": self.project["id"], "media": "previewtoken",
                                                          "name": "Odegaard 51'.mp4", "session_name": "Pressing"})
        self.assertEqual(status, 201, result)
        shared = result["session"]["id"]
        status, again = self.call("/api/editor/clips", {"project_id": self.project["id"], "media": "previewtoken",
                                                         "name": "Rice 70'.mp4", "session_id": shared})
        self.assertEqual(status, 201, again)
        self.assertEqual(again["session"]["id"], shared)
        listed = {session["name"]: session for session in self.sessions()}
        self.assertEqual(set(listed), {"Saka 34'", "Pressing"})
        self.assertEqual([clip["name"] for clip in listed["Pressing"]["clips"]], ["Odegaard 51'", "Rice 70'"])
        self.assertEqual(listed["Saka 34'"]["clips"][0]["id"], first["id"])

    def test_clips_saved_before_sessions_appear_as_their_own_session(self):
        clip = self.annotate()
        (self.data / "projects" / self.project["id"] / "sessions.json").unlink()
        self.call(f"/api/editor/{self.project['id']}/{clip['id']}", {"annotations": document(ring())})
        [session] = self.sessions()
        self.assertEqual(session["clips"][0]["id"], clip["id"])
        self.assertEqual(session["clips"][0]["drawings"], 1)

    def test_sessions_rename_and_remove_clips_to_the_trash(self):
        clip = self.annotate()
        [session] = self.sessions()
        base = f"/api/editor-sessions/{self.project['id']}"
        status, result = self.call(base + "/rename", {"session_id": session["id"], "name": "  Build-up   play "})
        self.assertEqual(status, 200, result)
        self.assertEqual(result["sessions"][0]["name"], "Build-up play")
        self.assertEqual(self.call(base + "/rename", {"session_id": session["id"], "name": " "})[0], 400)
        status, result = self.call(base + "/delete", {"session_id": session["id"]})
        self.assertEqual((status, result["sessions"]), (200, []))
        project = self.data / "projects" / self.project["id"]
        self.assertFalse((project / "clips" / f"{clip['id']}.mp4").exists())
        self.assertEqual(len(list((project / "editor-trash").glob(f"*-{clip['id']}/clip.mp4"))), 1)
        self.assertEqual(self.call(f"/api/editor/{self.project['id']}/{clip['id']}")[0], 404)

    def test_removing_one_clip_keeps_the_rest_of_its_session(self):
        self.annotate()
        status, result = self.call("/api/editor/clips", {"project_id": self.project["id"], "media": "previewtoken",
                                                          "name": "Second.mp4", "session_name": "Pair"})
        second = result["clip"]
        self.call("/api/editor/clips", {"project_id": self.project["id"], "media": "previewtoken",
                                        "name": "Third.mp4", "session_id": result["session"]["id"]})
        status, result = self.call(f"/api/editor-sessions/{self.project['id']}/remove-clip", {"clip_id": second["id"]})
        self.assertEqual(status, 200, result)
        pair = next(session for session in result["sessions"] if session["name"] == "Pair")
        self.assertEqual([clip["name"] for clip in pair["clips"]], ["Third"])

    def test_bad_session_requests_are_refused(self):
        self.annotate()
        base = f"/api/editor-sessions/{self.project['id']}"
        cases = [(base + "/rename", {"session_id": "../x", "name": "A"}, 400),
                 (base + "/delete", {"session_id": "s" + "0" * 16}, 404),
                 (base + "/remove-clip", {"clip_id": "../../x"}, 400),
                 (base + "/remove-clip", {"clip_id": "0" * 32}, 404),
                 (base + "/explode", {"session_id": "s" + "0" * 16}, 400),
                 ("/api/editor-sessions/no-such-project/delete", {"session_id": "s" + "0" * 16}, 404),
                 ("/api/editor/clips", {"project_id": self.project["id"], "media": "previewtoken", "session_id": "nope"}, 400),
                 ("/api/editor/clips", {"project_id": self.project["id"], "media": "previewtoken",
                                        "session_id": "s" + "0" * 16}, 404)]
        for path, payload, expected in cases:
            self.assertEqual(self.call(path, payload)[0], expected, (path, payload))
        self.assertEqual(self.call("/api/editor-sessions/..%2F..%2Fx")[0], 404)
        self.assertEqual(len(self.sessions()), 1)

    def test_requests_cannot_reach_outside_the_project(self):
        clip = self.annotate()
        status, _ = self.call("/api/editor/clips", {"project_id": "no-such-project", "media": "previewtoken"})
        self.assertEqual(status, 400)
        for path in (f"/api/editor/..%2F..%2Fx/{clip['id']}", f"/api/editor/{self.project['id']}/..",
                     f"/api/editor/{self.project['id']}/{'0' * 32}", f"/api/editor/{self.project['id']}"):
            status, _ = self.call(path)
            self.assertIn(status, (400, 404), path)

    def test_editor_screenshots_save_as_jpeg(self):
        folder = self.data / "exports"
        self.server.default_export_dir = folder
        request = Request(self.base + "/api/images/save", data=b"\xff\xd8\xff\xe0fakejpeg", method="POST",
                          headers={"Content-Type": "application/octet-stream", "X-File-Name": "Frame.jpg"})
        with urlopen(request, timeout=5) as response:
            saved = json.loads(response.read())["saved"]
        self.assertEqual(saved["name"], "Frame.jpg")
        self.assertTrue((folder / "Frame.jpg").is_file())


class TimelineTests(unittest.TestCase):
    """The engine's rules match the browser's: both are checked against one fixture."""

    def setUp(self):
        self.cases = json.loads((Path(__file__).parent / "fixtures" / "timeline_cases.json").read_text(encoding="utf-8"))

    def test_output_time_maps_to_source_frames_through_freezes(self):
        clip, freezes = self.cases["clip"], self.cases["freezes"]
        self.assertAlmostEqual(timeline.total_seconds(clip["duration"], freezes), self.cases["total"])
        for case in self.cases["mapping"]:
            with self.subTest(t=case["t"]):
                at = timeline.output_to_source(case["t"], clip["fps"], clip["duration"], clip["frames"], freezes)
                self.assertEqual((at["frame"], at["freeze"]), (case["frame"], case["freeze"]))

    def test_animation_progress(self):
        for case in self.cases["animation"]:
            with self.subTest(item=case["item"], t=case["t"]):
                state = timeline.animation(case["item"], case["t"])
                if case["state"] is None:
                    self.assertIsNone(state)
                    continue
                for key, expected in case["state"].items():
                    if expected is None:
                        self.assertIsNone(state[key])
                    else:
                        self.assertAlmostEqual(state[key], expected, places=6, msg=key)


class ProbeTests(unittest.TestCase):
    def test_reads_fractional_frame_rates(self):
        with tempfile.TemporaryDirectory() as name:
            clip = make_clip(Path(name) / "ntsc.mp4", seconds=1, fps="30000/1001", size="64x48")
            info = probe_video(clip, _find_ffmpeg())
        self.assertAlmostEqual(info["fps"], 29.97, places=2)
        self.assertEqual((info["width"], info["height"]), (64, 48))


if __name__ == "__main__":
    unittest.main()
