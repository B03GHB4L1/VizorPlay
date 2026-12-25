"""Exporting clips as GIFs: quality options, the length limit, and real reels and separate files as GIF."""
from __future__ import annotations

import queue
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "app"))
sys.path.insert(0, str(ROOT))

import clipmaker_core as core  # noqa: E402
import gif_export as gif  # noqa: E402
import video_encoder as ve  # noqa: E402
from packaging.clipmaker_api_server import JobManager, build_clip_config  # noqa: E402


class OptionTests(unittest.TestCase):
    def test_presets_and_default(self):
        self.assertEqual(gif.clean_gif_options(None), {"quality": "standard", "width": 480, "fps": 12, "colors": 128,
                                                       "loop": True})
        self.assertEqual(gif.clean_gif_options({"quality": "small", "loop": False})["width"], 360)
        self.assertEqual(gif.clean_gif_options({"quality": "high"})["colors"], 256)

    def test_custom_is_checked_and_width_made_even(self):
        custom = gif.clean_gif_options({"quality": "custom", "width": 641, "fps": 8, "colors": 32})
        self.assertEqual((custom["width"], custom["fps"], custom["colors"]), (640, 8, 32))
        for bad in ({"width": 100, "fps": 8, "colors": 32}, {"width": 640, "fps": 60, "colors": 32},
                    {"width": 640, "fps": 8, "colors": 300}, {"width": "wide", "fps": 8, "colors": 32},
                    {"width": 640.5, "fps": 8, "colors": 32}):
            with self.assertRaises(ValueError):
                gif.clean_gif_options({"quality": "custom", **bad})
        with self.assertRaises(ValueError):
            gif.clean_gif_options({"quality": "huge"})
        with self.assertRaises(ValueError):
            gif.clean_gif_options({"loop": "yes"})

    def test_command_never_scales_up_and_sets_looping(self):
        options = gif.clean_gif_options({"quality": "standard", "loop": False})
        command = gif.gif_command("ffmpeg", "in.mp4", "out.gif", options)
        self.assertIn("scale='min(480,iw)':-2", command[command.index("-vf") + 1])
        self.assertIn("palettegen=max_colors=128", command[command.index("-vf") + 1])
        self.assertEqual(command[command.index("-loop") + 1], "-1")
        self.assertIn("-an", command)

    def test_estimate_grows_with_quality_and_length(self):
        small = gif.estimate(10, gif.PRESETS["small"])
        high = gif.estimate(10, gif.PRESETS["high"])
        self.assertLess(small["bytes"], high["bytes"])
        self.assertLess(small["make_seconds"], high["make_seconds"])
        self.assertAlmostEqual(gif.estimate(20, gif.PRESETS["standard"])["bytes"],
                               2 * gif.estimate(10, gif.PRESETS["standard"])["bytes"])
        # Measured on match footage: 10 s at 480 px, 12 fps, 128 colours was about 3 MB.
        self.assertAlmostEqual(gif.estimate(10, gif.PRESETS["standard"])["bytes"] / 1e6, 3.1, delta=0.6)

    def test_length_limit(self):
        gif.check_length(gif.MAX_SECONDS, "Clip 01")
        with self.assertRaisesRegex(ValueError, "export it as MP4"):
            gif.check_length(gif.MAX_SECONDS + 1, "Clip 01")

    def test_api_takes_gif_only_with_valid_options(self):
        with tempfile.TemporaryDirectory() as name:
            root = Path(name)
            csv = root / "m.csv"
            csv.write_text("minute,second,type,period,team\n0,2,Goal,1,Home\n", encoding="utf-8")
            match = {"id": "m", "csv_path": str(csv), "video_path": "", "markers": {"1H": "0:00", "2H": "0:00"}}
            config = build_clip_config(match, {"output_format": "gif", "gif": {"quality": "small"},
                                               "output_filename": "Goals"}, root)
            self.assertEqual(config["output_format"], ".gif")
            self.assertEqual(config["output_filename"], "Goals.gif")
            self.assertEqual(config["gif"]["width"], 360)
            self.assertIsNone(build_clip_config(match, {"output_format": "mp4"}, root)["gif"])
            with self.assertRaises(ValueError):
                build_clip_config(match, {"output_format": "gif", "gif": {"quality": "custom", "width": 4000}}, root)
            with self.assertRaises(ValueError):
                build_clip_config(match, {"output_format": "webm"}, root)


class RenderTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temporary = tempfile.TemporaryDirectory()
        cls.root = Path(cls.temporary.name)
        cls.ffmpeg = ve.find_ffmpeg()
        cls.video = cls.root / "match.mp4"
        subprocess.run([cls.ffmpeg, "-y", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=25:duration=12",
                        "-f", "lavfi", "-i", "sine=frequency=440:duration=12", "-c:v", "libx264", "-pix_fmt", "yuv420p",
                        "-c:a", "aac", "-shortest", str(cls.video)], check=True, capture_output=True, timeout=60)
        cls.csv = cls.root / "match.csv"
        cls.csv.write_text("minute,second,type,period,team\n0,2,Goal,1,Home\n", encoding="utf-8")

    @classmethod
    def tearDownClass(cls):
        cls.temporary.cleanup()

    def export(self, windows, name, individual=False, expect="done", **options):
        out = self.root / name
        match = {"id": "m", "csv_path": str(self.csv), "video_path": str(self.video),
                 "markers": {"1H": "00:00:00", "2H": "00:00:00"}}
        config = build_clip_config(match, {
            "dry_run": False, "individual_clips": individual, "video_encoder": "software",
            "output_dir": str(out), "output_filename": "Reel", "encoder_preset": "ultrafast",
            "output_format": ".gif", "clip_windows": windows, **options}, self.root)
        messages, progress = queue.Queue(), queue.Queue()
        core.run_clip_maker(config, messages, progress)
        logs = "\n".join(str(m.get("msg", "")) for m in messages.queue)
        kinds = [m.get("type") for m in messages.queue if m.get("type") in {"done", "error"}]
        self.assertEqual(kinds, [expect], logs)
        done = [m for m in messages.queue if m.get("type") == "done"]
        return (done[0]["files"] if done else []), out, logs, list(progress.queue)

    def probe(self, path):
        text = subprocess.run([self.ffmpeg, "-i", str(path), "-f", "null", "-"], capture_output=True, text=True,
                              timeout=60).stderr
        size = tuple(int(x) for x in __import__("re").search(r"Video: gif\b[^\n]*?(\d{2,4})x(\d{2,4})", text).groups())
        frames = int(__import__("re").findall(r"frame=\s*(\d+)", text)[-1])
        return size, frames

    def test_reel_as_one_gif_with_effects_and_no_mp4_left(self):
        files, out, logs, progress = self.export(
            [{"start": 2, "end": 4, "period": 1}, {"start": 6, "end": 7, "period": 1, "speed": 0.5}],
            "reel", gif={"quality": "small"})
        self.assertEqual([Path(f).name for f in files], ["Reel.gif"])
        path = Path(files[0])
        self.assertEqual(path.read_bytes()[:6], b"GIF89a")
        size, frames = self.probe(path)
        self.assertEqual(size, (360, 202))  # 640x360 scaled to 360 wide, even height
        self.assertAlmostEqual(frames, (2 + 2) * 10, delta=3)  # 2 s + 1 s at half speed, at 10 fps
        self.assertEqual(sorted(p.name for p in out.iterdir()), ["Reel.gif"])  # no MP4, no partial file
        self.assertIn("no sound", logs)
        self.assertTrue(any(p.get("phase") == "gif" for p in progress))

    def test_separate_files_become_separate_gifs_never_scaled_up(self):
        files, out, _logs, _ = self.export(
            [{"start": 2, "end": 3, "period": 1, "number": 1}, {"start": 5, "end": 6, "period": 1, "number": 2}],
            "files", individual=True, gif={"quality": "custom", "width": 1000, "fps": 8, "colors": 32, "loop": False})
        self.assertEqual(sorted(Path(f).suffix for f in files), [".gif", ".gif"])
        for path in files:
            size, frames = self.probe(path)
            self.assertEqual(size, (640, 360))  # the source is smaller than 1000 px: kept as is
            self.assertAlmostEqual(frames, 8, delta=2)
        self.assertFalse(list(out.rglob("*.mp4")))

    def job_config(self, name, windows, **options):
        match = {"id": "m", "csv_path": str(self.csv), "video_path": str(self.video),
                 "markers": {"1H": "00:00:00", "2H": "00:00:00"}}
        return build_clip_config(match, {
            "dry_run": False, "video_encoder": "software", "encoder_preset": "ultrafast",
            "output_dir": str(self.root / name), "output_filename": "Reel", "output_format": "gif",
            "clip_windows": windows, **options}, self.root)

    def wait(self, jobs, job_id, until=("complete", "failed", "cancelled"), seconds=90):
        deadline = time.time() + seconds
        job = jobs.get(job_id)
        while job["status"] not in until and time.time() < deadline:
            time.sleep(0.05)
            job = jobs.get(job_id)
        return job

    def test_a_gif_job_finishes_and_lists_the_gif(self):
        jobs = JobManager()
        self.addCleanup(jobs.close)
        job = jobs.start(self.job_config("job", [{"start": 2, "end": 4, "period": 1}], gif={"quality": "small"}))
        job = self.wait(jobs, job["id"])
        self.assertEqual(job["status"], "complete", "\n".join(job["logs"]))
        self.assertEqual([item["name"] for item in job["files"]], ["Reel.gif"])
        self.assertGreater(job["files"][0]["size"], 1000)

    def test_a_gif_job_can_be_cancelled_and_leaves_no_partial_gif(self):
        jobs = JobManager()
        self.addCleanup(jobs.close)
        # Long and large enough that cancelling lands while it is still working.
        windows = [{"start": 0, "end": 12, "period": 1, "speed": 0.25}]
        job = jobs.start(self.job_config("cancelled", windows, gif={"quality": "high"}))
        self.wait(jobs, job["id"], until=("running", "complete", "failed", "cancelled"), seconds=20)
        time.sleep(0.4)
        self.assertTrue(jobs.cancel(job["id"]))
        job = self.wait(jobs, job["id"])
        self.assertEqual(job["status"], "cancelled", "\n".join(job["logs"]))
        out = self.root / "cancelled"
        self.assertFalse([p.name for p in out.glob("*.gif*")] if out.exists() else [])

    def test_too_long_gif_is_refused_before_cutting(self):
        long_clip = [{"start": 0, "end": 12, "period": 1, "speed": 0.25, "freeze_at": 1, "freeze_hold": 10}]
        # 12 s at quarter speed plus a 10 s hold is 58 s; with the limit lowered to 40 s for the test it is refused.
        original = gif.MAX_SECONDS
        gif.MAX_SECONDS = 40.0
        self.addCleanup(setattr, gif, "MAX_SECONDS", original)
        files, out, logs, _ = self.export(long_clip, "long", expect="error")
        self.assertIn("export it as MP4", logs)
        self.assertFalse(out.exists() and any(out.iterdir()))


if __name__ == "__main__":
    unittest.main()
