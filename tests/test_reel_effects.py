"""Reel effects: slow motion, freeze frames, captions, fades and title cards (app/reel_effects.py).

The checks render real (small) videos with the bundled FFmpeg and read back what came out: lengths, the
frozen picture, silence during a hold, text on the picture, and that the parts of a reel still join by copy.
"""
import json
import queue
import re
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from urllib.error import HTTPError
from types import SimpleNamespace
from unittest.mock import patch
from urllib.request import Request, urlopen

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "app"))
sys.path.insert(0, str(ROOT))

import clipmaker_core as core  # noqa: E402
import reel_effects as fx  # noqa: E402
import video_encoder as ve  # noqa: E402
from packaging.clipmaker_api_server import (  # noqa: E402
    MatchStore, build_clip_config, clean_clip_windows, clip_at_match_time, create_server, reel_settings)


class CheckingTests(unittest.TestCase):
    def window(self, **extra):
        return clean_clip_windows({"clip_windows": [{"start": 10, "end": 20, "period": 1, **extra}]})[0]

    def test_plain_window_has_no_effects(self):
        self.assertEqual(set(self.window()), {"start", "end", "label", "period", "number"})
        self.assertNotIn("speed", self.window(speed=1))

    def test_speeds_are_the_offered_ones(self):
        self.assertEqual(self.window(speed=0.5)["speed"], 0.5)
        self.assertEqual(self.window(speed="0.25")["speed"], 0.25)
        for bad in (0.3, 2, "fast", -1, float("nan")):
            with self.assertRaisesRegex(ValueError, "speed"):
                self.window(speed=bad)

    def test_freeze_must_be_inside_the_clip_with_a_sensible_hold(self):
        window = self.window(freeze_at=12.5, freeze_hold=2)
        self.assertEqual((window["freeze_at"], window["freeze_hold"]), (12.5, 2.0))
        for at, hold in ((9, 2), (21, 2), (12, 0.1), (12, 11), (12, None), ("x", 2)):
            with self.assertRaises(ValueError):
                self.window(freeze_at=at, freeze_hold=hold)

    def test_caption_is_one_clean_line(self):
        self.assertEqual(self.window(caption="  Rice\n\tscores  ")["caption"], "Rice scores")
        self.assertEqual(len(self.window(caption="x" * 500)["caption"]), fx.MAX_CAPTION)
        self.assertNotIn("caption", self.window(caption="   "))

    def test_reel_settings_are_checked(self):
        settings = reel_settings({"intro_card": {"title": " Chelsea 2 Liverpool 1 ", "subtitle": "Highlights"},
                                  "outro_card": {"title": ""}, "card_seconds": 99, "fade_seconds": 0.7})
        self.assertEqual(settings["intro_card"], {"title": "Chelsea 2 Liverpool 1", "subtitle": "Highlights"})
        self.assertIsNone(settings["outro_card"])
        self.assertEqual(settings["card_seconds"], 10.0)
        self.assertEqual(settings["fade_seconds"], 0.0)  # only the offered fades
        self.assertEqual(reel_settings({"fade_seconds": "0.5"})["fade_seconds"], 0.5)
        self.assertTrue(Path(settings["caption_font"]).is_file())

    def test_output_length(self):
        self.assertAlmostEqual(fx.output_seconds(4, {}), 4)
        self.assertAlmostEqual(fx.output_seconds(4, {"speed": 0.5}), 8)
        self.assertAlmostEqual(fx.output_seconds(4, {"speed": 0.25, "freeze_hold": 1.5}), 17.5)

    def test_long_captions_wrap_to_two_lines(self):
        text = fx.wrap_caption("word " * 80, 640, 27)
        self.assertEqual(len(text.splitlines()), 2)
        self.assertTrue(text.endswith("…"))


class MatchClockTests(unittest.TestCase):
    def test_match_time_uses_the_kick_off_and_corrections(self):
        view = {"markers": {"1H": "00:05:00", "2H": "01:02:00"}}
        self.assertEqual(clip_at_match_time(view, 1, 10, 30, []), 300 + 630)
        self.assertEqual(clip_at_match_time(view, 2, 67, 0, []), 3720 + 22 * 60)
        corrections = [{"period": 2, "clock": "60:00", "seconds": 12}]
        self.assertEqual(clip_at_match_time(view, 2, 67, 0, corrections), 3720 + 22 * 60 + 12)

    def test_match_time_errors_are_plain(self):
        view = {"markers": {"1H": "00:05:00"}}
        with self.assertRaisesRegex(ValueError, "second-half kick-off"):
            clip_at_match_time(view, 2, 50, 0, [])
        with self.assertRaisesRegex(ValueError, "starts at 45:00"):
            clip_at_match_time({"markers": {"2H": "01:00:00"}}, 2, 40, 0, [])
        with self.assertRaisesRegex(ValueError, "minutes and seconds"):
            clip_at_match_time(view, 1, 10, 75, [])


class RenderTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temporary = tempfile.TemporaryDirectory()
        cls.root = Path(cls.temporary.name)
        cls.ffmpeg = ve.find_ffmpeg()
        cls.video = cls.root / "match.mp4"
        # A picture that changes every frame (a moving test pattern with a frame counter) and a steady tone.
        subprocess.run([cls.ffmpeg, "-y", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=320x240:rate=25:duration=12",
                        "-f", "lavfi", "-i", "sine=frequency=440:duration=12", "-c:v", "libx264", "-pix_fmt", "yuv420p",
                        "-c:a", "aac", "-shortest", str(cls.video)], check=True, capture_output=True, timeout=60)
        cls.csv = cls.root / "match.csv"
        cls.csv.write_text("minute,second,type,period,team\n0,2,Goal,1,Home\n", encoding="utf-8")

    @classmethod
    def tearDownClass(cls):
        cls.temporary.cleanup()

    def export(self, windows, name, individual=False, **options):
        out = self.root / name
        match = {"id": "m", "csv_path": str(self.csv), "video_path": str(self.video),
                 "markers": {"1H": "00:00:00", "2H": "00:00:00"}}
        config = build_clip_config(match, {
            "dry_run": False, "individual_clips": individual, "video_encoder": "software",
            "output_dir": str(out), "output_filename": "Reel", "encoder_preset": "ultrafast",
            "clip_windows": windows, **options}, self.root)
        messages, progress = queue.Queue(), queue.Queue()
        core.run_clip_maker(config, messages, progress)
        logs = [str(m.get("msg", "")) for m in messages.queue]
        kinds = [m.get("type") for m in messages.queue if m.get("type") in {"done", "error"}]
        self.assertEqual(kinds, ["done"], "\n".join(logs))
        return sorted(out.glob("*.mp4"))

    def probe(self, path):
        result = subprocess.run([self.ffmpeg, "-i", str(path), "-f", "null", "-"], capture_output=True, text=True,
                                timeout=60)
        self.assertEqual(result.returncode, 0, result.stderr)
        hours, minutes, seconds = re.search(r"Duration: (\d+):(\d+):([\d.]+)", result.stderr).groups()
        self.assertIn("Audio", result.stderr)
        return int(hours) * 3600 + int(minutes) * 60 + float(seconds), result.stderr

    def frame(self, path, at):
        raw = subprocess.run([self.ffmpeg, "-v", "error", "-ss", str(at), "-i", str(path), "-frames:v", "1",
                              "-f", "rawvideo", "-pix_fmt", "gray", "-"], capture_output=True, timeout=60).stdout
        return np.frombuffer(raw, dtype=np.uint8).astype(float)

    def loudness(self, path, start, end):
        raw = subprocess.run([self.ffmpeg, "-v", "error", "-ss", str(start), "-t", str(end - start), "-i", str(path),
                              "-vn", "-ac", "1", "-ar", "8000", "-f", "s16le", "-"], capture_output=True, timeout=60).stdout
        samples = np.frombuffer(raw, dtype=np.int16).astype(float)
        return float(np.sqrt(np.mean(samples ** 2))) if samples.size else 0.0

    def test_slow_motion_doubles_the_length_and_keeps_sound(self):
        files = self.export([{"start": 2, "end": 4, "period": 1, "speed": 0.5}], "slow")
        seconds, _ = self.probe(files[0])
        self.assertAlmostEqual(seconds, 4.0, delta=0.15)
        self.assertGreater(self.loudness(files[0], 0.5, 3.5), 1000)

    def test_quarter_speed(self):
        files = self.export([{"start": 2, "end": 3, "period": 1, "speed": 0.25}], "quarter")
        self.assertAlmostEqual(self.probe(files[0])[0], 4.0, delta=0.15)

    def test_freeze_holds_one_picture_in_silence_then_plays_on(self):
        files = self.export([{"start": 2, "end": 5, "period": 1, "freeze_at": 3, "freeze_hold": 2}], "freeze")
        seconds, _ = self.probe(files[0])
        self.assertAlmostEqual(seconds, 5.0, delta=0.15)
        held = [self.frame(files[0], at) for at in (1.2, 2.0, 2.8)]
        self.assertLess(np.abs(held[0] - held[1]).mean(), 1.0)  # the same picture all through the hold
        self.assertLess(np.abs(held[1] - held[2]).mean(), 1.0)
        self.assertGreater(np.abs(self.frame(files[0], 0.3) - held[0]).mean(), 1.0)  # it was moving before
        self.assertGreater(np.abs(self.frame(files[0], 4.5) - held[0]).mean(), 1.0)  # and moves again after
        self.assertGreater(self.loudness(files[0], 0.1, 0.9), 1000)
        self.assertLess(self.loudness(files[0], 1.2, 2.8), 50)
        self.assertGreater(self.loudness(files[0], 3.3, 4.8), 1000)

    def test_slow_motion_and_freeze_together(self):
        files = self.export([{"start": 2, "end": 4, "period": 1, "speed": 0.5, "freeze_at": 3, "freeze_hold": 1}],
                            "slow-freeze")
        self.assertAlmostEqual(self.probe(files[0])[0], 5.0, delta=0.15)
        self.assertLess(self.loudness(files[0], 2.15, 2.85), 50)  # the hold starts 2 s in (1 s of clip, slowed)

    def test_caption_is_drawn_on_the_picture(self):
        plain = self.export([{"start": 2, "end": 4, "period": 1}], "plain")
        captioned = self.export([{"start": 2, "end": 4, "period": 1, "caption": "Rice: what a goal"}], "caption")
        a, b = self.frame(plain[0], 1).reshape(240, 320), self.frame(captioned[0], 1).reshape(240, 320)
        lower, upper = np.abs(a[170:230] - b[170:230]).mean(), np.abs(a[10:120] - b[10:120]).mean()
        self.assertGreater(lower, 5)  # a dark box with white text near the bottom
        self.assertLess(upper, 1.5)   # the rest of the picture untouched

    def test_title_cards_and_fades_join_the_reel(self):
        files = self.export([{"start": 2, "end": 4, "period": 1}, {"start": 6, "end": 8, "period": 1, "speed": 0.5}],
                            "cards", intro_card={"title": "Chelsea 2 Liverpool 1", "subtitle": "Stamford Bridge"},
                            outro_card={"title": "Full time"}, card_seconds=2, fade_seconds=0.5)
        seconds, text = self.probe(files[0])
        self.assertAlmostEqual(seconds, 2 + 2 + 4 + 2, delta=0.3)
        self.assertNotIn("Non-monotonous", text)
        self.assertLess(self.frame(files[0], 2.02).mean(), 40)  # a clip starts from black
        card = self.frame(files[0], 1.0).reshape(240, 320)
        self.assertGreater(card.max(), 200)  # white title text on the dark card
        self.assertLess(np.median(card), 40)
        self.assertLess(self.loudness(files[0], 0.2, 1.8), 50)  # cards are silent

    def test_long_card_texts_fit_the_picture_without_running_into_each_other(self):
        width, height = 640, 360
        card = {"title": "Wolverhampton Wanderers 2-1 Brighton & Hove Albion",
                "subtitle": "Second-half pressing sequences and transitions, analysed for the Tuesday review meeting"}
        ffmpeg = ve.find_text_ffmpeg(__import__("imageio_ffmpeg").get_ffmpeg_exe())
        if ffmpeg is None:
            self.skipTest("no FFmpeg here draws text")
        folder = self.root / "longcard"
        folder.mkdir()
        (folder / fx.FONT_FILE).write_bytes((ROOT / "ui" / "assets" / "fonts" / "GeistMono-Variable.ttf").read_bytes())
        for name, text in zip(("title.txt", "sub.txt"), fx.card_texts(card, width, height)):
            self.assertEqual(text.count("\n"), 1)
            fx.write_text(str(folder / name), text)
            self.assertNotIn(b"\r", (folder / name).read_bytes())  # drawtext draws "\r\n" as two line breaks
        done = subprocess.run(
            [ffmpeg, "-v", "error", "-f", "lavfi", "-i", f"color=c={fx.CARD_INK}:s={width}x{height}:r=5:d=1",
             "-filter_complex", fx.card_graph(card, 1, width, height, 0, "title.txt", "sub.txt"), "-map", "[v]",
             "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], cwd=folder, capture_output=True, timeout=60)
        self.assertEqual(done.returncode, 0, done.stderr)
        picture = np.frombuffer(done.stdout, np.uint8).reshape(height, width, 3).astype(int)
        white = picture[..., 2] > 200  # only the title has much blue in it
        lime = (picture[..., 1] > 150) & (picture[..., 2] < 90)
        title = np.flatnonzero(white.any(axis=1))
        green = np.flatnonzero(lime.sum(axis=1) > 3)  # a row or two of stray colour is the letters' soft edges
        bar, subtitle = green[green < title[0]], green[green > title[-1]]
        self.assertTrue(len(bar) and len(subtitle))
        self.assertEqual(len(bar) + len(subtitle), len(green))  # nothing lime among the title's rows
        columns = np.flatnonzero((white | lime).any(axis=0))
        self.assertGreater(columns[0], 10)
        self.assertLess(columns[-1], width - 10)

    def test_separate_files_keep_their_effects_without_cards(self):
        files = self.export([{"start": 2, "end": 4, "period": 1, "number": 1, "speed": 0.5},
                             {"start": 6, "end": 8, "period": 1, "number": 2}],
                            "files", individual=True, intro_card={"title": "Ignored for files"})
        self.assertEqual([round(self.probe(path)[0]) for path in files], [4, 2])

    def test_caption_job_without_an_ffmpeg_that_draws_text_is_refused_plainly(self):
        config = build_clip_config(
            {"id": "m", "csv_path": str(self.csv), "video_path": str(self.video), "markers": {"1H": "00:00:00", "2H": "00:00:00"}},
            {"dry_run": False, "individual_clips": False, "video_encoder": "software", "output_dir": str(self.root / "notext"),
             "output_filename": "Reel", "clip_windows": [{"start": 2, "end": 4, "period": 1, "caption": "Hi"}]}, self.root)
        messages, progress = queue.Queue(), queue.Queue()
        with patch.object(ve, "find_text_ffmpeg", return_value=None), patch.object(ve.sys, "platform", "linux"):
            core.run_clip_maker(config, messages, progress)
        kinds = [m.get("type") for m in messages.queue if m.get("type") in {"done", "error"}]
        logs = "\n".join(str(m.get("msg", "")) for m in messages.queue)
        self.assertEqual(kinds, ["error"], logs)
        self.assertIn("sudo apt install ffmpeg", logs)

    def test_working_folder_is_removed(self):
        before = set(Path(tempfile.gettempdir()).glob("vizorplay-reel-*"))
        self.export([{"start": 2, "end": 4, "period": 1, "caption": "Gone after"}], "cleanup")
        self.assertEqual(set(Path(tempfile.gettempdir()).glob("vizorplay-reel-*")), before)


class TextFfmpegTests(unittest.TestCase):
    """Captions and title cards need drawtext; the Linux build of the bundled FFmpeg has none."""

    def filters(self, table):
        return lambda path, name: table.get(path, set()) >= {name}

    def test_bundled_ffmpeg_that_draws_text_is_kept(self):
        with patch.object(ve, "has_filter", self.filters({"bundled": {"drawtext"}, "/usr/bin/ffmpeg": {"drawtext"}})), \
                patch.object(ve.shutil, "which", return_value="/usr/bin/ffmpeg"):
            self.assertEqual(ve.find_text_ffmpeg("bundled"), "bundled")

    def test_system_ffmpeg_is_used_when_the_bundled_one_cannot_draw_text(self):
        with patch.object(ve, "has_filter", self.filters({"bundled": set(), "/usr/bin/ffmpeg": {"drawtext"}})), \
                patch.object(ve.shutil, "which", return_value="/usr/bin/ffmpeg"):
            self.assertEqual(ve.find_text_ffmpeg("bundled"), "/usr/bin/ffmpeg")

    def test_no_ffmpeg_that_draws_text_is_none_with_a_clear_message(self):
        with patch.object(ve, "has_filter", self.filters({})), patch.object(ve.shutil, "which", return_value=None):
            self.assertIsNone(ve.find_text_ffmpeg("bundled"))
        with patch.object(ve.sys, "platform", "linux"):
            self.assertIn("sudo apt install ffmpeg", ve.no_text_ffmpeg_message())
        with patch.object(ve.sys, "platform", "win32"):
            self.assertIn("reinstall VizorPlay", ve.no_text_ffmpeg_message())


class ConstantRateTests(unittest.TestCase):
    """FFmpeg 5.1 renamed -vsync to -fps_mode; Ubuntu 22.04's FFmpeg 4.4 (used on Linux for text) knows only -vsync."""

    def args_for(self, help_text):
        ve._fps_mode_cache.clear()
        self.addCleanup(ve._fps_mode_cache.clear)
        with patch.object(ve.subprocess, "run", return_value=SimpleNamespace(stdout=help_text)):
            return ve.constant_rate_args("ffmpeg-under-test", "25/1")

    def test_current_ffmpeg_gets_fps_mode(self):
        self.assertEqual(self.args_for("-fps_mode    set framerate mode\n-vsync  deprecated"),
                         ["-fps_mode", "cfr", "-r", "25/1"])

    def test_ffmpeg_4_gets_vsync(self):
        self.assertEqual(self.args_for("-vsync  video sync method\n"), ["-vsync", "cfr", "-r", "25/1"])

    def test_real_ffmpeg_accepts_its_own_answer(self):
        ve._fps_mode_cache.clear()
        ffmpeg = ve.find_ffmpeg()
        result = subprocess.run([ffmpeg, "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=64x48:rate=30:duration=0.2",
                                 *ve.constant_rate_args(ffmpeg, "25"), "-f", "null", "-"], capture_output=True, timeout=60)
        self.assertEqual(result.returncode, 0, result.stderr)


class SavedTimelineTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name)
        self.store = MatchStore(self.root)

    def tearDown(self):
        self.temporary.cleanup()

    def test_saved_timelines_are_kept_with_the_project(self):
        project = self.store.create("Reels")
        clips = [{"id": 1, "start": 10, "end": 20, "period": 1, "title": "Winner", "speed": 0.5}]
        saved = self.store.upsert({"id": project["id"], "saved_timelines": [
            {"name": "  Rogers   reel ", "clips": clips, "selected": [1]},
            {"name": "ROGERS REEL", "clips": []},  # the same name again: dropped
            {"name": "", "clips": clips},  # no name: dropped
            {"name": "Set pieces", "clips": "not a list"},
            "not a timeline",
        ]})
        self.assertEqual([(item["name"], item["clips"], item["selected"]) for item in saved["saved_timelines"]],
                         [("Rogers reel", clips, [1])])
        reopened = MatchStore(self.root).get(project["id"])
        self.assertEqual(reopened["saved_timelines"][0]["name"], "Rogers reel")
        self.assertTrue(reopened["saved_timelines"][0]["id"])

    def test_saved_timelines_survive_a_kick_off_change_and_other_saves(self):
        project = self.store.create()
        self.store.upsert({"id": project["id"], "markers": {"1H": "00:01:00"}})
        timeline = [{"name": "Kept", "clips": [{"id": 1, "start": 1, "end": 5, "period": 1}]}]
        self.store.upsert({"id": project["id"], "saved_timelines": timeline,
                           "preview_windows": [{"start": 1, "end": 5, "period": 1}]})
        moved = self.store.upsert({"id": project["id"], "markers": {"1H": "00:02:00"}})
        self.assertEqual(moved["preview_windows"], [])  # the working timeline follows the alignment, as before
        self.assertEqual([item["name"] for item in moved["saved_timelines"]], ["Kept"])
        other = self.store.upsert({"id": project["id"], "project_name": "Renamed"})
        self.assertEqual([item["name"] for item in other["saved_timelines"]], ["Kept"])

    def test_at_most_forty_timelines(self):
        project = self.store.create()
        many = [{"name": f"Reel {index}", "clips": []} for index in range(60)]
        saved = self.store.upsert({"id": project["id"], "saved_timelines": many})
        self.assertEqual(len(saved["saved_timelines"]), 40)


class TimelineApiTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name)
        self.server = create_server("127.0.0.1", 0, self.root)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.url = f"http://127.0.0.1:{self.server.server_port}"

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)
        self.temporary.cleanup()

    def request(self, path, body=None):
        request = Request(self.url + path, data=None if body is None else json.dumps(body).encode(),
                          headers={"Content-Type": "application/json"})
        with urlopen(request, timeout=10) as response:
            return json.loads(response.read())

    def refused(self, path, body):
        with self.assertRaises(HTTPError) as error:
            self.request(path, body)
        message = json.loads(error.exception.read()).get("error", "")
        error.exception.close()
        return message

    def test_clip_at_a_match_time(self):
        project = self.request("/api/projects", {})["project"]
        self.request(f"/api/projects/{project['id']}", {"markers": {"1H": "00:02:00", "2H": "01:00:00"}})
        result = self.request("/api/clip-at", {"match_id": project["id"], "period": 2, "minute": 50, "second": 15,
                                                "timeline_corrections": [{"period": 2, "clock": "48:00", "seconds": -3}]})
        self.assertEqual(result["at"], 3600 + 5 * 60 + 15 - 3)
        self.assertIn("minutes and seconds", self.refused("/api/clip-at", {"match_id": project["id"], "period": 1,
                                                                             "minute": "x", "second": 0}))
        self.assertIn("extra-time first-half kick-off", self.refused(
            "/api/clip-at", {"match_id": project["id"], "period": 3, "minute": 95, "second": 0}))
        self.assertIn("saved match", self.refused("/api/clip-at", {"match_id": "missing", "period": 1, "minute": 1, "second": 0}))

    def test_clip_list_is_saved_as_a_new_file_and_checked(self):
        text = "number,selected,period,start,end,label\r\n1,,1,10,20,\"Saka, again\"\r\n"
        first = self.request("/api/timelines/csv", {"name": "Rogers/../reel", "text": text})["saved"]
        second = self.request("/api/timelines/csv", {"name": "Rogers/../reel", "text": text})["saved"]
        self.assertNotEqual(first["name"], second["name"])  # never replaces a file
        for saved in (first, second):
            path = Path(saved["folder"]) / saved["name"]
            # Resolve both sides: the temp folder has two spellings (Windows short names, macOS /var -> /private/var).
            self.assertEqual(path.parent.resolve(), (self.root / "exports").resolve())
            self.assertTrue(path.name.endswith(".csv"))
            self.assertEqual(path.read_bytes(), b"\xef\xbb\xbf" + text.encode())
        self.assertIn("not a VizorPlay clip list", self.refused("/api/timelines/csv", {"name": "x", "text": "hello"}))
        self.assertIn("under 900 KB", self.refused("/api/timelines/csv", {"name": "x", "text": "number," + "x" * 950_000}))
        self.assertIn("under 900 KB", self.refused("/api/timelines/csv", {"name": "x", "text": 5}))


if __name__ == "__main__":
    unittest.main()
