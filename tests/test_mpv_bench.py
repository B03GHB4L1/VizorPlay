"""The libmpv benchmark harness matches the PoC app's test (tests/mpv_bench.py)."""

import json
import shutil
import subprocess
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import mpv_bench  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent


class DemuxerOffsetTest(unittest.TestCase):
    def test_only_mpeg_ts_seeks_the_demuxer_early(self):
        self.assertEqual(mpv_bench.demuxer_offset_for("mpegts"), "3")
        for fmt in ("mkv", "mov,mp4,m4a,3gp,3g2,mj2", ""):
            self.assertEqual(mpv_bench.demuxer_offset_for(fmt), "0")

    def test_same_rule_as_the_app(self):
        rust = (ROOT / "src-tauri" / "src" / "mpv_poc.rs").read_text(encoding="utf-8")
        self.assertIn('"mpegts" => "3"', rust)


class BackStepTest(unittest.TestCase):
    def test_targets_just_past_one_then_one_and_a_half_and_two_and_a_half_frames_back(self):
        near, mid, far = mpv_bench.back_step_targets(100.0, 50.0)
        self.assertAlmostEqual(near, 99.983)
        self.assertAlmostEqual(mid, 99.97)
        self.assertAlmostEqual(far, 99.95)
        self.assertEqual(mpv_bench.back_step_targets(0.01, 25.0), (0.0, 0.0, 0.0))
        self.assertAlmostEqual(mpv_bench.back_step_targets(10.0, 0.0)[0], 9.963)

    def test_same_rule_as_the_app(self):
        rust = (ROOT / "src-tauri" / "src" / "mpv_poc.rs").read_text(encoding="utf-8")
        self.assertIn("(pos - 1.0 / fps + BACK_STEP_SLACK_S).max(0.0)", rust)
        self.assertIn("(pos - 1.5 / fps).max(0.0)", rust)
        self.assertIn("(pos - 2.5 / fps).max(0.0)", rust)
        self.assertIn("const BACK_STEP_SLACK_S: f64 = 0.003;", rust)
        self.assertIn("(6.0 / fps).max(0.25)", rust)

    def test_retry_starts_six_frames_or_a_quarter_second_early(self):
        self.assertAlmostEqual(mpv_bench.back_step_retry_offset(50.0), 0.25)
        self.assertAlmostEqual(mpv_bench.back_step_retry_offset(12.0), 0.5)


class SlowStepsTest(unittest.TestCase):
    def test_longest_pauses_first(self):
        log = [(0.0, "a"), (20.0, "b"), (420.0, "c"), (560.0, "d"), (3400.0, "(first picture shown)")]
        steps = mpv_bench.slow_steps(log, 100.0, 8)
        self.assertEqual(len(steps), 3)
        self.assertTrue(steps[0].startswith('2840 ms at 560 ms, after "d"'), steps[0])
        self.assertTrue(steps[1].startswith("400 ms at 20 ms"), steps[1])
        self.assertEqual(len(mpv_bench.slow_steps(log, 100.0, 1)), 1)
        self.assertEqual(mpv_bench.slow_steps(log[:2]), [])


class SeekTargetsTest(unittest.TestCase):
    def test_same_positions_as_the_app(self):
        # Values from seekTargets(3, 1000) in ui/mpv-poc-report.js.
        expected = [519.7922135749832, 236.20479335077104, 745.5560866883025]
        for got, want in zip(mpv_bench.seek_targets(3, 1000), expected):
            self.assertAlmostEqual(got, want, places=9)

    def test_positions_stay_inside_the_file(self):
        for t in mpv_bench.seek_targets(50, 5400):
            self.assertTrue(0.03 * 5400 <= t <= 0.97 * 5400)


@unittest.skipUnless(shutil.which("node"), "node is not installed")
class ReportTest(unittest.TestCase):
    def test_harness_results_become_the_app_report(self):
        tmp = ROOT / "tests" / "_mpv_bench_tmp"
        tmp.mkdir(exist_ok=True)
        try:
            open_report = {
                "lean": True, "first_frame_ms": 900.0, "file_loaded_ms": 100.0, "video_ready_ms": 400.0,
                "audio_ready_ms": 410.0, "slow_steps": [], "option_errors": [],
            }
            raw = {
                "when": "now", "fileName": "long-gop-h264-1080p50.mkv", "system": "darwin", "errors": [],
                "openFirst": open_report,
                "reopens": [dict(open_report, lean=False, first_frame_ms=700.0), dict(open_report, first_frame_ms=500.0)],
                "status": {"duration": 5760.0, "width": 1920, "height": 1080, "hwdec": "videotoolbox-copy", "video_codec": "h264"},
                "kf": [{"target": 100.0, "ms": 40.0, "landed": 96.0}, {"target": 300.0, "ms": 50.0, "landed": 290.0}],
                "ex": [{"target": 100.0, "ms": 250.0, "landed": 100.0}, {"target": 300.0, "ms": None, "landed": None}],
                "fwd": [20.0, 30.0], "back": [300.0, 320.0],
                "playback": {"wall": 15.0, "advanced": 15.0, "worstAvsync": 0.01, "drops": 0, "decoderDrops": 0},
            }
            (tmp / "long-gop-h264-1080p50.mkv.json").write_text(json.dumps(raw), encoding="utf-8")
            out = subprocess.run(
                ["node", str(ROOT / "tests" / "mpv_bench_report.mjs"), str(tmp), "macOS arm64"],
                capture_output=True, text=True, check=True,
            )
            self.assertIn("| long-gop-h264-1080p50.mkv | videotoolbox-copy | 900 | 700 / 500 | 40 / 50 | 250 / 250 | 300 | FAIL |", out.stdout)
            report = (tmp / "long-gop-h264-1080p50.mkv.txt").read_text(encoding="utf-8")
            self.assertIn("1 exact seeks did not finish", report)
            self.assertIn("1 TIMED OUT", report)
        finally:
            shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    unittest.main()
