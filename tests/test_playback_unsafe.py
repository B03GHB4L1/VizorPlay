"""A video the player froze on is converted from then on, even when its codecs look playable."""
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from app import playback

DIRECT = {"format": playback.MP4_FORMAT, "duration": 5400.0, "start": 0.0,
          "video": {"index": 0, "codec": "h264", "pix_fmt": "yuv420p", "tag": "avc1", "profile": "High"},
          "audio": {"index": 1, "codec": "aac", "layout": "stereo"}}


class UnsafeVideoTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.video = Path(self.temp.name) / "match.mp4"
        self.video.write_bytes(b"x" * 100)
        self.cache = Path(self.temp.name) / "cache"

    def manager(self):
        return playback.Playback(self.cache, lambda: "ffmpeg", "darwin")

    def test_a_good_looking_mp4_plays_directly_until_it_freezes(self):
        manager = self.manager()
        with patch.object(playback, "probe", return_value=DIRECT):
            self.assertEqual(manager.plan(self.video)[1], "direct")
            manager.mark_unsafe(self.video)
            self.assertEqual(manager.plan(self.video)[1], "transcode")
            self.assertEqual(manager.url("a" * 32, self.video), f"/api/hls/{'a' * 32}/index.m3u8")

    def test_a_remuxed_video_escalates_once_to_the_safest_form(self):
        remuxable = {**DIRECT, "format": "matroska,webm"}
        manager = self.manager()
        with patch.object(playback, "probe", return_value=remuxable):
            self.assertEqual(manager.plan(self.video)[1], "remux")  # an MKV renamed .mp4 is still Matroska inside
            self.assertTrue(manager.escalate(self.video))
            self.assertEqual(manager.plan(self.video)[1], "transcode")
            self.assertFalse(manager.escalate(self.video))  # already the safest: asking again cannot loop

    def test_the_decision_is_remembered_across_runs(self):
        self.manager().mark_unsafe(self.video)
        with patch.object(playback, "probe", return_value=DIRECT):
            self.assertEqual(self.manager().plan(self.video)[1], "transcode")

    def test_a_replaced_file_is_judged_again(self):
        self.manager().mark_unsafe(self.video)
        self.video.write_bytes(b"y" * 200)
        with patch.object(playback, "probe", return_value=DIRECT):
            self.assertEqual(self.manager().plan(self.video)[1], "direct")

    def test_a_damaged_memory_file_is_ignored(self):
        self.cache.mkdir(parents=True)
        (self.cache / "unsafe_videos.json").write_text("{not json", encoding="utf-8")
        with patch.object(playback, "probe", return_value=DIRECT):
            self.assertEqual(self.manager().plan(self.video)[1], "direct")

    def test_windows_and_linux_never_blacklist_videos_and_clear_stale_list(self):
        for plat in ("win32", "linux"):
            with self.subTest(platform=plat):
                self.cache.mkdir(parents=True, exist_ok=True)
                stale = self.cache / "unsafe_videos.json"
                stale.write_text('{"match.mp4": [100, 1]}', encoding="utf-8")
                manager = playback.Playback(self.cache, lambda: "ffmpeg", plat)
                manager.set_support({"h264": True, "aac": True, "hls": True})
                self.assertFalse(stale.exists())
                with patch.object(playback, "probe", return_value=DIRECT):
                    self.assertEqual(manager.plan(self.video)[1], "direct")
                    manager.mark_unsafe(self.video)
                    self.assertFalse(manager.escalate(self.video))
                    self.assertFalse(manager.is_unsafe(self.video))
                    self.assertFalse(stale.exists())
                    self.assertEqual(manager.plan(self.video)[1], "direct")

    def test_windows_and_linux_reload_allow_recovery_with_cooldown(self):
        for plat in ("win32", "linux"):
            with self.subTest(platform=plat):
                mgr = playback.Playback(self.cache, lambda: "ffmpeg", plat)
                self.assertTrue(mgr.should_reload(self.video, cooldown=30.0))
                self.assertFalse(mgr.should_reload(self.video, cooldown=30.0))
                self.assertTrue(mgr.should_reload(self.video, cooldown=0.0))
        self.assertFalse(self.manager().should_reload(self.video, cooldown=30.0))

    def test_the_page_watches_both_players_and_converts_through_the_engine(self):
        ui = Path(__file__).resolve().parents[1] / "ui"
        for name in ("app.js", "code.js", "filters.js", "annotate.js"):
            text = (ui / name).read_text(encoding="utf-8")
            self.assertIn('from "./playback-guard.js"', text, name)
            self.assertIn("/api/files/convert", text, name)
            self.assertIn('action !== "reload"', text, name)
            self.assertIn("showProgress(", text, name)
        self.assertIn(".play-status", (ui / "compact.css").read_text(encoding="utf-8"))
        server = (Path(__file__).resolve().parents[1] / "packaging" / "clipmaker_api_server.py").read_text(encoding="utf-8")
        self.assertIn('path == "/api/files/convert"', server)


if __name__ == "__main__":
    unittest.main()
