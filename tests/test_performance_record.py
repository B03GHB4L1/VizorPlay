"""The smoothness record ui/perf.js keeps in the engine (/api/performance, performance.json)."""
from __future__ import annotations

import json
from pathlib import Path
import tempfile
import threading
import unittest
from urllib.request import Request, urlopen

from packaging.clipmaker_api_server import PERFORMANCE_LOG, clean_performance, create_server


class CleanTests(unittest.TestCase):
    def test_empty_and_wrong_values_become_the_default(self):
        self.assertEqual(clean_performance({}), {"choice": "auto", "slow": False, "ball": False, "windows": [], "log": []})
        cleaned = clean_performance({"choice": "turbo", "slow": "yes", "ball": 1, "windows": [1, 2, "1", True], "log": "x"})
        self.assertEqual(cleaned, {"choice": "auto", "slow": False, "ball": False, "windows": [1, 0, 0, 0], "log": []})
        with self.assertRaises(ValueError):
            clean_performance([])

    def test_visits_keep_known_fields_bounded(self):
        cleaned = clean_performance({"log": [
            {"page": "../etc", "at": 1},
            {"page": "filters", "at": 5, "ready": 120.25, "worst": float("inf"), "checks": -2, "stutters": 3,
             "extra": "dropped", "frame": True},
        ]})
        self.assertEqual(cleaned["log"], [{"page": "filters", "at": 5, "ready": 120.2, "loaded": 0, "worst": 0, "frame": 0,
                                           "checks": 0, "stutters": 3, "slow_frames": 0,
                                           "video_frames": 0, "video_dropped": 0, "video_mode": ""}])

    def test_video_playback_is_kept_with_a_known_mode(self):
        cleaned = clean_performance({"log": [
            {"page": "index", "at": 1, "video_frames": 9000, "video_dropped": 12, "video_mode": "hls"},
            {"page": "index", "at": 2, "video_frames": -5, "video_dropped": "x", "video_mode": "<script>"},
        ]})["log"]
        self.assertEqual([(v["video_frames"], v["video_dropped"], v["video_mode"]) for v in cleaned],
                         [(9000, 12, "hls"), (0, 0, "")])

    def test_only_the_latest_entries_are_kept(self):
        cleaned = clean_performance({"windows": [1] * 50 + [0] * 5,
                                     "log": [{"page": "index", "at": index} for index in range(60)]})
        self.assertEqual(len(cleaned["windows"]), PERFORMANCE_LOG)
        self.assertEqual(cleaned["windows"][-5:], [0] * 5)
        self.assertEqual([visit["at"] for visit in cleaned["log"]], list(range(20, 60)))


class RouteTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.data = Path(self.temporary.name) / "data"
        self.server = create_server("127.0.0.1", 0, self.data)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.url = f"http://127.0.0.1:{self.server.server_port}/api/performance"

    def tearDown(self):
        self.server.shutdown()
        self.server.playback.close()
        self.server.server_close()
        self.thread.join(timeout=2)
        self.temporary.cleanup()

    def call(self, body=None):
        request = Request(self.url, data=None if body is None else json.dumps(body).encode(),
                          headers={"Content-Type": "application/json"})
        with urlopen(request, timeout=10) as response:
            return json.loads(response.read())

    def test_record_survives_a_new_engine(self):
        self.assertEqual(self.call()["choice"], "auto")
        saved = self.call({"choice": "reduced", "slow": True, "windows": [1, 0], "secret": "dropped"})
        self.assertEqual(saved["choice"], "reduced")
        self.assertNotIn("secret", json.loads((self.data / "performance.json").read_text(encoding="utf-8")))
        self.assertEqual(self.call(), saved)

    def test_the_report_gets_the_system_and_export_encoder(self):
        with urlopen(self.url.replace("/performance", "/system"), timeout=60) as response:
            facts = json.loads(response.read())
        self.assertTrue(facts["system"] and facts["machine"])
        self.assertRegex(facts["encoder"], r"software|NVENC|unknown")
        with urlopen(self.url.replace("/performance", "/health"), timeout=10) as response:
            self.assertRegex(json.loads(response.read())["version"], r"^\d+\.\d+\.\d+$")

    def test_the_report_gets_the_system_and_export_encoder(self):
        with urlopen(self.url.replace("/performance", "/system"), timeout=60) as response:
            facts = json.loads(response.read())
        self.assertTrue(facts["system"] and facts["machine"])
        self.assertRegex(facts["encoder"], r"software|NVENC|unknown")
        with urlopen(self.url.replace("/performance", "/health"), timeout=10) as response:
            self.assertRegex(json.loads(response.read())["version"], r"^[0-9]+[.][0-9]+[.][0-9]+$")

    def test_the_player_reports_what_it_decodes(self):
        request = Request(self.url.replace("/performance", "/playback/support"),
                          data=json.dumps({"h264": True, "ac3": False, "hls": "yes", "extra": True}).encode(),
                          headers={"Content-Type": "application/json"})
        with urlopen(request, timeout=10) as response:
            support = json.loads(response.read())["support"]
        self.assertEqual((support["h264"], support["ac3"], support["hls"]), (True, False, False))
        self.assertNotIn("extra", support)
        self.assertEqual(self.server.playback.support, support)

    def test_damaged_file_reads_as_default(self):
        self.data.mkdir(parents=True, exist_ok=True)
        (self.data / "performance.json").write_text("{not json", encoding="utf-8")
        self.assertEqual(self.call()["slow"], False)


if __name__ == "__main__":
    unittest.main()
