"""Cover boxes: blurred or black parts of a match's picture, saved on the match and drawn into every clip cut from it.

The renders use a red picture with a white "logo" in the top left and a white block in the top right, then read
pixels back: inside a black box it is black, inside a blur box the sharp logo is smudged, outside it is untouched.
"""
from __future__ import annotations

import json
import queue
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "app"))
sys.path.insert(0, str(ROOT))

import clipmaker_core as core  # noqa: E402
import cover_boxes as cover  # noqa: E402
import video_encoder as ve  # noqa: E402
from packaging.clipmaker_api_server import (  # noqa: E402
    MatchStore, build_clip_config, cover_by_video, create_server, render_preview_clip)

LOGO = {"x": 0.05, "y": 0.05, "w": 0.25, "h": 0.2, "style": "blur"}
BLOCK = {"x": 0.7, "y": 0.05, "w": 0.25, "h": 0.2, "style": "black"}


class CleanTests(unittest.TestCase):
    def test_boxes_are_kept_inside_the_picture(self):
        boxes = cover.clean_boxes([{"x": 0.9, "y": -1, "w": 0.5, "h": 0.3, "style": "blur"}])
        self.assertEqual(boxes, [{"x": 0.9, "y": 0.0, "w": 0.1, "h": 0.3, "style": "blur"}])
        self.assertEqual(cover.clean_boxes(None), [])

    def test_a_request_with_a_bad_box_is_refused(self):
        for bad in ("box", [{"x": 0, "y": 0, "w": 0.001, "h": 0.5}], [{"x": "a", "y": 0, "w": 0.2, "h": 0.2}],
                    [{"x": 0, "y": 0, "w": 0.2, "h": 0.2, "style": "pixelate"}], [{"y": 0, "w": 0.2, "h": 0.2}],
                    [{"x": float("nan"), "y": 0, "w": 0.2, "h": 0.2}], [BLOCK] * (cover.MAX_BOXES + 1)):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                cover.clean_boxes(bad)

    def test_a_saved_file_keeps_its_good_boxes(self):
        self.assertEqual(cover.clean_boxes([BLOCK, {"x": "a"}, "box"], strict=False), [BLOCK])

    def test_no_boxes_no_filter(self):
        self.assertEqual(cover.cover_filter([]), "")
        self.assertEqual(ve.picture_filters("ffmpeg", {"pix_fmt": "yuv420p"}, None, []), [])


class RenderTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temporary = tempfile.TemporaryDirectory()
        cls.root = Path(cls.temporary.name)
        cls.ffmpeg = ve.find_ffmpeg()
        cls.video = cls.root / "match.mp4"
        picture = ("color=c=red:s=640x360:r=25:d=10,"
                   # a sharp white-and-black "logo" (stripes) in the top left and a white block in the top right
                   "drawbox=x=40:y=24:w=150:h=60:color=white:t=fill,"
                   + "".join(f"drawbox=x={40 + 20 * i}:y=24:w=10:h=60:color=black:t=fill," for i in range(8))
                   + "drawbox=x=470:y=24:w=150:h=60:color=white:t=fill")
        subprocess.run([cls.ffmpeg, "-y", "-v", "error", "-f", "lavfi", "-i", picture,
                        "-f", "lavfi", "-i", "sine=frequency=440:duration=10", "-c:v", "libx264", "-pix_fmt", "yuv420p",
                        "-c:a", "aac", "-shortest", str(cls.video)], check=True, capture_output=True, timeout=60)
        cls.csv = cls.root / "match.csv"
        cls.csv.write_text("minute,second,type,period,team\n0,2,Goal,1,Home\n", encoding="utf-8")

    @classmethod
    def tearDownClass(cls):
        cls.temporary.cleanup()

    def frame(self, path, seconds=1.0, size=(640, 360)):
        """The frame at `seconds` as rows of (r, g, b), at `size`."""
        out = subprocess.run([self.ffmpeg, "-v", "error", "-ss", str(seconds), "-i", str(path), "-frames:v", "1",
                              "-vf", f"scale={size[0]}:{size[1]}", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"],
                             check=True, capture_output=True, timeout=30).stdout
        width = size[0]
        return [[tuple(out[(y * width + x) * 3:(y * width + x) * 3 + 3]) for x in range(width)] for y in range(size[1])]

    def assert_covered(self, rows, width=640, height=360):
        at = lambda fx, fy: rows[int(fy * height)][int(fx * width)]  # noqa: E731
        # Black box over the block: black inside, still red just outside.
        self.assertTrue(all(value < 30 for value in at(0.82, 0.15)), at(0.82, 0.15))
        red = at(0.82, 0.35)
        self.assertTrue(red[0] > 200 and red[1] < 50, red)
        # Blur over the striped logo: the stripes run together (no pure black or pure white left).
        stripes = [rows[int(0.15 * height)][x] for x in range(int(0.08 * width), int(0.27 * width))]
        brightness = [sum(pixel) / 3 for pixel in stripes]
        self.assertLess(max(brightness) - min(brightness), 90, brightness)
        # The middle of the picture is untouched.
        middle = at(0.5, 0.7)
        self.assertTrue(middle[0] > 200 and middle[1] < 50, middle)

    def test_without_boxes_the_logo_is_sharp(self):
        rows = self.frame(self.video)
        stripes = [sum(rows[54][x]) / 3 for x in range(51, 172)]
        self.assertGreater(max(stripes) - min(stripes), 200)

    def test_a_reel_and_separate_files_are_covered(self):
        match = {"id": "m", "csv_path": str(self.csv), "video_path": str(self.video),
                 "markers": {"1H": "00:00:00", "2H": "00:00:00"}, "cover_boxes": [LOGO, BLOCK]}
        for individual in (False, True):
            with self.subTest(individual=individual):
                out = self.root / ("files" if individual else "reel")
                config = build_clip_config(match, {
                    "dry_run": False, "individual_clips": individual, "video_encoder": "software",
                    "encoder_preset": "ultrafast", "output_dir": str(out), "output_filename": "Reel",
                    "clip_windows": [{"start": 1, "end": 3, "period": 1}, {"start": 5, "end": 6, "period": 1,
                                                                            "speed": 0.5}]}, self.root)
                messages, progress = queue.Queue(), queue.Queue()
                core.run_clip_maker(config, messages, progress)
                logs = "\n".join(str(m.get("msg", "")) for m in messages.queue)
                done = [m for m in messages.queue if m.get("type") == "done"]
                self.assertTrue(done, logs)
                for path in done[0]["files"]:
                    self.assert_covered(self.frame(path, 0.5))

    def test_boxes_follow_the_picture_when_a_reel_scales_it(self):
        # A part from a smaller video, scaled up into a 1280x720 reel: the box is where it was drawn on that video.
        small = self.root / "small.mp4"
        subprocess.run([self.ffmpeg, "-y", "-v", "error", "-i", str(self.video), "-vf", "scale=320:180",
                        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "copy", str(small)],
                       check=True, capture_output=True, timeout=60)
        target = ve.describe(self.ffmpeg, self.video)
        target = {**target, "width": 1280, "height": 720}
        before, output = ve.cut_args(ve.SOFTWARE, self.ffmpeg, 20, "ultrafast", small, target, [LOGO, BLOCK])
        part = self.root / "part.mp4"
        subprocess.run([self.ffmpeg, "-y", "-v", "error", *before, "-ss", "1", "-i", str(small), "-t", "1",
                        *output, str(part)], check=True, capture_output=True, timeout=60)
        self.assert_covered(self.frame(part, 0.3))

    def test_previews_are_covered(self):
        preview = render_preview_clip(str(self.video), 1, 2, self.root / "previews", 23, "ultrafast", "128k",
                                      "software", cover=[LOGO, BLOCK])
        self.assert_covered(self.frame(preview, 0.3))

    def test_cover_by_video_maps_each_of_a_matchs_videos(self):
        mapping = cover_by_video({"video_path": str(self.video), "period_videos": {"2H": str(self.root / "b.mp4")},
                                  "cover_boxes": [BLOCK]})
        self.assertEqual(len(mapping), 2)
        self.assertEqual(cover_by_video({"video_path": str(self.video), "cover_boxes": []}), {})


class ApiTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name)
        self.server = create_server("127.0.0.1", 0, self.root)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.url = f"http://127.0.0.1:{self.server.server_port}"
        self.store: MatchStore = self.server.match_store  # type: ignore[attr-defined]

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)
        self.temporary.cleanup()

    def post(self, path, body):
        request = Request(self.url + path, data=json.dumps(body).encode(), headers={"Content-Type": "application/json"})
        with urlopen(request, timeout=10) as response:
            return json.loads(response.read())

    def refused(self, path, body):
        with self.assertRaises(HTTPError) as error:
            self.post(path, body)
        message = json.loads(error.exception.read()).get("error", "")
        error.exception.close()
        return message

    def test_a_matchs_boxes_are_saved_and_shown_with_it(self):
        project = self.store.upsert({"home_team": "Home", "away_team": "Away", "markers": {"1H": "00:00:10"}})
        self.store.upsert({"id": project["id"], "preview_windows": [{"start": 1, "end": 2}]})
        match_id = project["match_id"]
        saved = self.post(f"/api/matches/{match_id}/cover", {"cover_boxes": [LOGO, BLOCK]})
        self.assertEqual(saved["cover_boxes"], [LOGO, BLOCK])
        again = self.store.get(project["id"])
        self.assertEqual(again["cover_boxes"], [LOGO, BLOCK])
        self.assertEqual(again["matches"][0]["cover_boxes"], [LOGO, BLOCK])
        self.assertEqual(again["markers"], {"1H": "00:00:10"})  # nothing else of the match changed
        self.assertEqual(again["preview_windows"], [{"start": 1, "end": 2}])  # boxes do not move clips
        self.assertEqual(self.post(f"/api/matches/{match_id}/cover", {"cover_boxes": []})["cover_boxes"], [])

    def test_bad_boxes_and_unknown_matches_are_refused(self):
        project = self.store.upsert({"home_team": "Home", "away_team": "Away"})
        self.assertIn("blur or black", self.refused(f"/api/matches/{project['match_id']}/cover",
                                                    {"cover_boxes": [{"x": 0, "y": 0, "w": 0.2, "h": 0.2, "style": "x"}]}))
        self.assertIn("no longer saved", self.refused("/api/matches/nothing-here/cover", {"cover_boxes": []}))
        self.assertIn("list", self.refused("/api/matches", {"id": project["id"], "cover_boxes": "all"}))


if __name__ == "__main__":
    unittest.main()
