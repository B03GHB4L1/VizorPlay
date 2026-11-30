"""Encoder choice for clips: graphics card when it works, x264 otherwise.

docs/EXPORT_SPEED_PLAN.md. CI runners have no GPU, so the hardware path is
simulated by an encoder that always fails: the fallback must finish the
export in software, say so, and never mix encoders inside one reel.
"""
import queue
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "app"))
sys.path.insert(0, str(ROOT))

import video_encoder as ve  # noqa: E402
from packaging.clipmaker_api_server import build_clip_config, render_preview_clip  # noqa: E402
import clipmaker_core as core  # noqa: E402

real_video_args = ve.video_args


def broken_hardware(encoder, ffmpeg, crf, preset):
    """NVENC that fails on every source, like a card without H.264 support."""
    if encoder == ve.NVENC:
        return [], ["-c:v", "vizorplay_missing_encoder"]
    return real_video_args(encoder, ffmpeg, crf, preset)


class EncoderChoiceTests(unittest.TestCase):
    def setUp(self):
        ve._cache.clear()
        self.addCleanup(ve._cache.clear)

    def test_software_setting_and_override_never_use_the_card(self):
        with patch.object(ve, "probe", return_value={"encoder": ve.NVENC, "cuda_decode": True}):
            self.assertEqual(ve.resolve("auto", "ffmpeg"), ve.NVENC)
            self.assertEqual(ve.resolve("software", "ffmpeg"), ve.SOFTWARE)
            with patch.dict("os.environ", {"VIZORPLAY_VIDEO_ENCODER": "software"}):
                self.assertEqual(ve.resolve("auto", "ffmpeg"), ve.SOFTWARE)
        with patch.object(ve, "probe", return_value={"encoder": None, "cuda_decode": False}):
            self.assertEqual(ve.resolve("auto", "ffmpeg"), ve.SOFTWARE)

    def test_quality_setting_maps_to_measured_nvenc_level(self):
        with patch.object(ve, "probe", return_value={"encoder": ve.NVENC, "cuda_decode": True}):
            before, video = ve.video_args(ve.NVENC, "ffmpeg", 20, "veryfast")
            self.assertEqual(before, ["-hwaccel", "cuda", "-hwaccel_output_format", "cuda"])
            self.assertEqual(video[video.index("-cq") + 1], "27")
            self.assertEqual(ve.video_args(ve.NVENC, "ffmpeg", 99, "veryfast")[1][video.index("-cq") + 1], "37")
        with patch.object(ve, "probe", return_value={"encoder": ve.NVENC, "cuda_decode": False}):
            self.assertEqual(ve.video_args(ve.NVENC, "ffmpeg", 20, "veryfast")[0], [])
        self.assertEqual(ve.video_args(ve.SOFTWARE, "ffmpeg", 22, "fast"),
                         ([], ["-c:v", "libx264", "-preset", "fast", "-crf", "22", "-threads", "0"]))
        self.assertEqual((ve.workers(ve.NVENC), ve.workers(ve.SOFTWARE)), (2, 1))

    def test_detection_runs_once_per_binary(self):
        with patch.object(ve, "_quiet", return_value=False) as quiet:
            self.assertIsNone(ve.probe("ffmpeg-a")["encoder"])
            ve.probe("ffmpeg-a")
            self.assertEqual(quiet.call_count, 1)  # sample creation failed: no hardware tests
            ve.probe("ffmpeg-b")
            self.assertEqual(quiet.call_count, 2)

    def test_failed_detection_is_retried_later_but_success_is_kept(self):
        with patch.object(ve, "_quiet", return_value=False) as quiet, patch.object(ve.time, "monotonic", return_value=1000.0):
            ve.probe("ffmpeg-c")
            ve.probe("ffmpeg-c")
            self.assertEqual(quiet.call_count, 1)
        with patch.object(ve, "_quiet", return_value=True) as quiet,                 patch.object(ve.time, "monotonic", return_value=1000.0 + ve.RETRY_AFTER + 1):
            self.assertEqual(ve.probe("ffmpeg-c")["encoder"], ve.NVENC)
            ve.probe("ffmpeg-c")
            self.assertEqual(quiet.call_count, 3)  # sample, NVENC, CUDA decode; then cached

    def test_real_ffmpeg_detection_reports_a_supported_answer(self):
        result = ve.probe(ve.find_ffmpeg())
        self.assertIn(result["encoder"], {None, ve.NVENC})
        self.assertIsInstance(result["cuda_decode"], bool)

    def test_setting_is_validated_and_defaults_to_automatic(self):
        with tempfile.TemporaryDirectory() as name:
            csv = Path(name) / "match.csv"
            csv.write_text("minute,second,type,period,team\n0,1,Goal,1,Home\n", encoding="utf-8")
            match = {"id": "m", "csv_path": str(csv), "markers": {"1H": "00:00:00", "2H": "00:00:00"}}
            self.assertEqual(build_clip_config(match, {}, Path(name))["video_encoder"], "auto")
            self.assertEqual(build_clip_config(match, {"video_encoder": "software"}, Path(name))["video_encoder"],
                             "software")
            with self.assertRaisesRegex(ValueError, "automatic or software"):
                build_clip_config(match, {"video_encoder": "h264_nvenc"}, Path(name))


class FallbackMediaTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temporary = tempfile.TemporaryDirectory()
        cls.root = Path(cls.temporary.name)
        cls.ffmpeg = ve.find_ffmpeg()
        cls.video = cls.root / "match.mp4"
        subprocess.run([cls.ffmpeg, "-y", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=320x240:rate=25:duration=12",
                        "-f", "lavfi", "-i", "sine=frequency=440:duration=12", "-c:v", "libx264", "-pix_fmt", "yuv420p",
                        "-c:a", "aac", "-shortest", str(cls.video)], check=True, capture_output=True, timeout=60)
        cls.csv = cls.root / "match.csv"
        cls.csv.write_text("minute,second,type,period,team\n0,2,Goal,1,Home\n0,8,Goal,1,Away\n", encoding="utf-8")

    @classmethod
    def tearDownClass(cls):
        cls.temporary.cleanup()

    def duration(self, path):
        probe = subprocess.run([self.ffmpeg, "-i", str(path), "-f", "null", "-"], capture_output=True, text=True, timeout=60)
        self.assertEqual(probe.returncode, 0, probe.stderr)
        hours, minutes, seconds = re.search(r"Duration: (\d+):(\d+):([\d.]+)", probe.stderr).groups()
        self.assertIn("Audio", probe.stderr)
        return int(hours) * 3600 + int(minutes) * 60 + float(seconds)

    def export(self, individual, encoder_setting="auto", windows=None, name=None):
        out = self.root / (name or f"out-{individual}-{encoder_setting}")
        match = {"id": "m", "csv_path": str(self.csv), "video_path": str(self.video),
                 "markers": {"1H": "00:00:00", "2H": "00:00:00"}}
        config = build_clip_config(match, {
            "dry_run": False, "individual_clips": individual, "video_encoder": encoder_setting,
            "output_dir": str(out), "output_filename": "Reel", "encoder_preset": "ultrafast",
            "clip_windows": windows or [{"start": 1, "end": 3, "period": 1}, {"start": 6, "end": 9, "period": 1}]},
            self.root)
        messages, progress = queue.Queue(), queue.Queue()
        core.run_clip_maker(config, messages, progress)
        self.messages = list(messages.queue)
        logs = [str(m.get("msg", "")) for m in self.messages]
        kinds = [m.get("type") for m in self.messages if m.get("type") in {"done", "error"}]
        return sorted(out.glob("*.mp4")), logs, kinds

    def test_a_chosen_set_saved_as_files_keeps_timeline_numbers(self):
        # Clips 3 and 7 of the timeline, one trimmed to 1.5 seconds.
        windows = [{"start": 1, "end": 2.5, "period": 1, "number": 3, "label": "Ana - Goal @ 0:02 (P1)"},
                   {"start": 6, "end": 9, "period": 1, "number": 7, "label": "Bo - Pass @ 0:08 (P1)"}]
        files, logs, kinds = self.export(True, "software", windows, name="chosen-set")
        self.assertEqual(kinds, ["done"], logs)
        self.assertEqual([path.name for path in files], ["03_Ana_-_Goal.mp4", "07_Bo_-_Pass.mp4"])
        self.assertAlmostEqual(self.duration(files[0]), 1.5, delta=0.3)
        done = next(message for message in self.messages if message.get("type") == "done")
        self.assertEqual([Path(item).resolve() for item in sorted(done["files"])],
                         [path.resolve() for path in files])

    def test_a_reel_reports_the_file_it_wrote(self):
        files, logs, kinds = self.export(False, "software", name="reported-reel")
        done = next(message for message in self.messages if message.get("type") == "done")
        self.assertEqual([Path(item).resolve() for item in done["files"]], [files[0].resolve()])

    def test_reel_redoes_every_part_in_software_when_the_card_fails(self):
        with patch.object(ve, "resolve", return_value=ve.NVENC), patch.object(ve, "video_args", side_effect=broken_hardware):
            files, logs, kinds = self.export(individual=False)
        self.assertEqual(kinds, ["done"], logs)
        self.assertTrue(any("Encoding with graphics card" in line for line in logs), logs)
        self.assertTrue(any("continuing with software encoding" in line for line in logs), logs)
        self.assertEqual(len(files), 1)
        self.assertAlmostEqual(self.duration(files[0]), 5.0, delta=0.3)

    def test_individual_clips_finish_in_software_when_the_card_fails(self):
        with patch.object(ve, "resolve", return_value=ve.NVENC), patch.object(ve, "video_args", side_effect=broken_hardware):
            files, logs, kinds = self.export(individual=True)
        self.assertEqual(kinds, ["done"], logs)
        self.assertEqual([round(self.duration(path)) for path in files], [2, 3])

    def test_software_setting_exports_and_says_so(self):
        files, logs, kinds = self.export(individual=False, encoder_setting="software")
        self.assertEqual(kinds, ["done"], logs)
        self.assertTrue(any("Encoding with software (x264)" in line for line in logs), logs)
        self.assertAlmostEqual(self.duration(files[0]), 5.0, delta=0.3)

    def test_one_failed_individual_clip_fails_the_export(self):
        calls = []

        def second_clip_breaks(encoder, ffmpeg, crf, preset):
            calls.append(encoder)
            if len(calls) == 2:
                return [], ["-c:v", "vizorplay_missing_encoder"]
            return real_video_args(encoder, ffmpeg, crf, preset)
        with patch.object(ve, "video_args", side_effect=second_clip_breaks):
            files, logs, kinds = self.export(individual=True, encoder_setting="software")
        self.assertEqual(kinds, ["error"], logs)  # never "done" with a clip missing
        self.assertTrue(any("1 of 2 clips failed (clip 02)" in line for line in logs), logs)
        self.assertEqual(len(files), 1)

    def test_bundled_ffmpeg_is_preferred_over_path(self):
        import imageio_ffmpeg
        with patch("shutil.which", return_value="/usr/bin/old-ffmpeg"):
            self.assertEqual(ve.find_ffmpeg(), imageio_ffmpeg.get_ffmpeg_exe())
        with patch.object(imageio_ffmpeg, "get_ffmpeg_exe", side_effect=RuntimeError("missing")),                 patch("shutil.which", return_value="/usr/bin/ffmpeg"):
            self.assertEqual(ve.find_ffmpeg(), "/usr/bin/ffmpeg")

    def test_previews_are_pruned_but_recent_ones_kept(self):
        import os
        import time
        from packaging.clipmaker_api_server import prune_files
        folder = self.root / "prune"
        folder.mkdir()
        old = time.time() - 4000
        for index in range(25):
            path = folder / f"preview-{index:02d}.mp4"
            path.write_bytes(b"x")
            os.utime(path, (old + index, old + index) if index < 22 else None)
        prune_files(folder, keep=20)
        left = sorted(path.name for path in folder.glob("*.mp4"))
        # Newest 20 kept; of the 5 older ones, only those older than 30 minutes go.
        self.assertEqual(len(left), 20)
        self.assertNotIn("preview-00.mp4", left)
        self.assertIn("preview-24.mp4", left)
        recent = self.root / "prune-recent"
        recent.mkdir()
        for index in range(25):
            (recent / f"clip-{index:02d}.mp4").write_bytes(b"x")
        prune_files(recent, keep=20)
        self.assertEqual(len(list(recent.glob("*.mp4"))), 25)  # may still be open in the app

    def test_preview_falls_back_but_an_exact_encoder_does_not(self):
        with patch.object(ve, "resolve", return_value=ve.NVENC), patch.object(ve, "video_args", side_effect=broken_hardware):
            preview = render_preview_clip(str(self.video), 1, 3, self.root / "previews", 20, "ultrafast", "128k", "auto")
            self.assertAlmostEqual(self.duration(preview), 2.0, delta=0.3)
            with self.assertRaises(ve.HardwareEncodeError):
                render_preview_clip(str(self.video), 1, 3, self.root / "previews", 20, "ultrafast", "128k", ve.NVENC)

    def test_analysis_reel_never_mixes_encoders(self):
        from packaging import clipmaker_api_server as server
        calls = []
        original = server.render_preview_clip

        def record(*args, **options):
            calls.append(args[-1])
            self.assertIsNotNone(options.get("target"))  # every piece made in one format
            return original(*args, **options)
        events = [{"minute": 0, "second": 2, "period": "FirstHalf"}, {"minute": 0, "second": 8, "period": "FirstHalf"}]
        windows = iter([(1, 1.0, 2.0), (1, 6.0, 2.0)] * 2)
        with patch.object(ve, "resolve", return_value=ve.NVENC), patch.object(ve, "video_args", side_effect=broken_hardware), \
                patch.object(server, "render_preview_clip", side_effect=record), \
                patch("analysis_core.video.clip_window", side_effect=lambda *a: next(windows)):
            folder = self.root / "analysis-clips"
            folder.mkdir(exist_ok=True)
            reel = server.analysis_reel({"video_path": str(self.video)}, SimpleNamespace(df_all=None, timing_frame=None), events,
                                        {}, [], 1, 1, folder)
        self.assertEqual(calls, [ve.NVENC, ve.SOFTWARE, ve.SOFTWARE])
        self.assertAlmostEqual(self.duration(reel), 4.0, delta=0.3)


class SoundTrackTests(unittest.TestCase):
    """An MKV with a silent first track and the commentary flagged default (common in recordings): the app plays
    the default track, so every export must take that one, not the first."""

    @classmethod
    def setUpClass(cls):
        cls.temporary = tempfile.TemporaryDirectory()
        cls.root = Path(cls.temporary.name)
        cls.ffmpeg = ve.find_ffmpeg()
        picture = ["-f", "lavfi", "-i", "testsrc2=size=320x240:rate=25:duration=12"]
        silence = ["-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo"]
        tone = ["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=12"]

        def make(name, inputs, extra):
            path = cls.root / name
            subprocess.run([cls.ffmpeg, "-y", "-v", "error", *inputs, *extra, "-t", "12", "-c:v", "libx264",
                            "-preset", "ultrafast", "-pix_fmt", "yuv420p", str(path)],
                           check=True, capture_output=True, timeout=60)
            return path
        cls.two = make("two-tracks.mkv", picture + silence + tone,
                       ["-map", "0", "-map", "1", "-map", "2", "-c:a", "ac3",
                        "-disposition:a:0", "0", "-disposition:a:1", "default"])
        cls.unflagged = make("unflagged.mkv", picture + tone + silence,
                             ["-map", "0", "-map", "1", "-map", "2", "-c:a", "ac3",
                              "-disposition:a:0", "0", "-disposition:a:1", "0"])
        cls.mute = make("no-sound.mkv", picture, [])
        surround = ["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=12,"
                    "pan=5.1(side)|FL=c0|FR=c0|FC=c0|LFE=c0|SL=c0|SR=c0"]
        cls.surround = make("surround.mkv", picture + surround, ["-map", "0", "-map", "1", "-c:a", "ac3"])
        cls.csv = cls.root / "match.csv"
        cls.csv.write_text("minute,second,type,period,team\n0,2,Goal,1,Home\n0,8,Goal,1,Away\n", encoding="utf-8")

    @classmethod
    def tearDownClass(cls):
        cls.temporary.cleanup()

    def setUp(self):
        ve._sound_cache.clear()

    def loudness(self, path):
        probe = subprocess.run([self.ffmpeg, "-hide_banner", "-i", str(path), "-af", "volumedetect", "-f", "null", "-"],
                               capture_output=True, text=True, timeout=60)
        found = re.search(r"mean_volume: (-?[\d.]+) dB", probe.stderr)
        self.assertIsNotNone(found, f"{path.name} has no sound: {probe.stderr[-400:]}")
        return float(found.group(1))

    def test_the_default_track_is_chosen_else_the_first(self):
        self.assertEqual(ve.sound_map(self.ffmpeg, self.two), ["-map", "0:2"])
        self.assertEqual(ve.sound_map(self.ffmpeg, self.unflagged), ["-map", "0:1"])
        self.assertEqual(ve.sound_map(self.ffmpeg, self.mute), [])

    def test_a_replaced_file_is_probed_again(self):
        import os
        copy = self.root / "replaced.mkv"
        copy.write_bytes(self.two.read_bytes())
        self.assertEqual(ve.sound_map(self.ffmpeg, copy), ["-map", "0:2"])
        copy.write_bytes(self.unflagged.read_bytes())
        os.utime(copy, (1, 1))
        self.assertEqual(ve.sound_map(self.ffmpeg, copy), ["-map", "0:1"])

    def test_a_watched_clip_keeps_the_sound_the_app_plays(self):
        preview = render_preview_clip(str(self.two), 2, 6, self.root / "previews", 20, "ultrafast", "128k", ve.SOFTWARE)
        self.assertGreater(self.loudness(preview), -40)

    def test_reel_and_individual_clips_keep_the_sound_the_app_plays(self):
        for individual in (False, True):
            out = self.root / f"export-{individual}"
            match = {"id": "m", "csv_path": str(self.csv), "video_path": str(self.two),
                     "markers": {"1H": "00:00:00", "2H": "00:00:00"}}
            config = build_clip_config(match, {
                "dry_run": False, "individual_clips": individual, "video_encoder": "software",
                "output_dir": str(out), "output_filename": "Reel", "encoder_preset": "ultrafast",
                "clip_windows": [{"start": 1, "end": 3, "period": 1}, {"start": 6, "end": 9, "period": 1}]},
                self.root)
            messages = queue.Queue()
            core.run_clip_maker(config, messages, queue.Queue())
            files = sorted(out.glob("*.mp4"))
            self.assertTrue(files, [m.get("msg") for m in messages.queue])
            for path in files:
                self.assertGreater(self.loudness(path), -40, path.name)

    def test_surround_sound_is_exported_as_stereo(self):
        """A 5.1 track (its AAC header then carries a channel-layout block) played silent on a MacBook."""
        for individual in (False, True):
            out = self.root / f"surround-{individual}"
            match = {"id": "m", "csv_path": str(self.csv), "video_path": str(self.surround),
                     "markers": {"1H": "00:00:00", "2H": "00:00:00"}}
            config = build_clip_config(match, {
                "dry_run": False, "individual_clips": individual, "video_encoder": "software",
                "output_dir": str(out), "output_filename": "Reel", "encoder_preset": "ultrafast",
                "clip_windows": [{"start": 1, "end": 3, "period": 1}, {"start": 6, "end": 9, "period": 1}]},
                self.root)
            core.run_clip_maker(config, queue.Queue(), queue.Queue())
            for path in sorted(out.glob("*.mp4")):
                self.assertGreater(self.loudness(path), -40, path.name)
                text = subprocess.run([self.ffmpeg, "-hide_banner", "-i", str(path)], capture_output=True, text=True).stderr
                self.assertIn("stereo", text, path.name)
        preview = render_preview_clip(str(self.surround), 2, 6, self.root / "previews", 20, "ultrafast", "128k", ve.SOFTWARE)
        self.assertIn("stereo", subprocess.run([self.ffmpeg, "-hide_banner", "-i", str(preview)], capture_output=True, text=True).stderr)

    def test_annotate_reads_the_sound_the_app_plays(self):
        from telestration import export
        wav = self.root / "annotate.wav"
        export.write_audio(self.ffmpeg, self.two, {"fps": 25.0, "frames": 300}, [], wav)
        self.assertGreater(self.loudness(wav), -40)


class PictureTests(unittest.TestCase):
    """Every cut plays everywhere and the parts of one reel share one format (2026-11-30): 10-bit and HDR sources
    exported as High 10 H.264 that Windows Media Player, QuickTime and phones cannot show; a separate second-half
    file recorded at another size, rate or sample rate changed format part-way through a reel."""

    LINES = {
        "broadcast": "  Stream #0:0[0x100]: Video: h264 (High) ([27][0][0][0] / 0x001B), yuv420p(tv, bt709, top coded first (swapped)), "
                     "1920x1080 [SAR 1:1 DAR 16:9], 25 fps, 50 tbr, 90k tbn\n  Stream #0:1: Audio: ac3, 48000 Hz, 5.1(side), fltp",
        "hdr": "  Stream #0:0: Video: hevc (Main 10), yuv420p10le(tv, bt2020nc/bt2020/smpte2084, progressive), 3840x2160, "
               "59.94 fps, 59.94 tbr, 1k tbn",
        "phone": "  Stream #0:0: Video: h264 (High), yuv420p(tv, bt709, progressive), 1920x1080, 22.69 fps, 30 tbr, 600 tbn\n"
                 "      Side data:\n        displaymatrix: rotation of -90.00 degrees",
    }

    def describe(self, name):
        with patch.object(ve, "_probe_text", return_value=self.LINES[name]):
            return ve.describe("ffmpeg", "x")

    def test_description_reads_fields_hdr_rotation_and_rates(self):
        broadcast = self.describe("broadcast")
        self.assertEqual((broadcast["pix_fmt"], broadcast["interlaced"], broadcast["play_rate"], broadcast["sample_rate"]),
                         ("yuv420p", True, "25", 48000))  # 50 tbr counts fields
        hdr = self.describe("hdr")
        self.assertEqual((hdr["hdr"], hdr["rate"], hdr["pix_fmt"]), ("pq", "60000/1001", "yuv420p10le"))
        phone = self.describe("phone")
        self.assertEqual((phone["width"], phone["height"], phone["rotation"], phone["play_rate"]), (1080, 1920, 270, "30"))

    def test_filters_only_for_pictures_that_need_them(self):
        with patch.object(ve, "has_filter", return_value=True):
            self.assertEqual(ve.picture_filters("ffmpeg", {"pix_fmt": "yuv420p", "width": 1920, "height": 1080}), [])
            self.assertEqual(ve.picture_filters("ffmpeg", {"pix_fmt": "yuv420p10le"}), ["format=yuv420p"])
            chain = ",".join(ve.picture_filters("ffmpeg", self.describe("broadcast")))
            self.assertTrue(chain.startswith("bwdif"), chain)
            self.assertIn("tonemap", ",".join(ve.picture_filters("ffmpeg", self.describe("hdr"))))
            fitted = ",".join(ve.picture_filters("ffmpeg", {"pix_fmt": "yuv420p", "width": 1280, "height": 720},
                                                 {"width": 1920, "height": 1080}))
            self.assertIn("pad=1920:1080", fitted)
        with patch.object(ve, "has_filter", return_value=False):  # an FFmpeg without zimg still makes SDR
            self.assertIn("colorspace", ",".join(ve.picture_filters("ffmpeg", self.describe("hdr"))))

    def test_filters_bring_cuda_frames_back_and_every_cut_is_constant_rate_stereo(self):
        with patch.object(ve, "_probe_text", return_value=self.LINES["hdr"]),                 patch.object(ve, "probe", return_value={"encoder": ve.NVENC, "cuda_decode": True}),                 patch.object(ve, "has_filter", return_value=True):
            before, output = ve.cut_args(ve.NVENC, "ffmpeg", 20, "veryfast", "x")
        self.assertEqual(before, ["-hwaccel", "cuda"])  # filters run on the processor
        self.assertEqual(output[output.index("-r") + 1], "60000/1001")
        self.assertEqual(output[-4:], ["-ac", "2", "-ar", "48000"])

    @classmethod
    def setUpClass(cls):
        cls.temporary = tempfile.TemporaryDirectory()
        cls.root = Path(cls.temporary.name)
        cls.ffmpeg = ve.find_ffmpeg()

        def make(name, size, rate, sample_rate, extra):
            path = cls.root / name
            subprocess.run([cls.ffmpeg, "-y", "-v", "error", "-f", "lavfi", "-i", f"testsrc2=size={size}:rate={rate}:duration=6",
                            "-f", "lavfi", "-i", f"sine=frequency=440:sample_rate={sample_rate}:duration=6",
                            *extra, "-c:a", "aac", str(path)], check=True, capture_output=True, timeout=120)
            return path
        cls.first = make("first.mp4", "640x360", 25, 48000, ["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p"])
        cls.second = make("second.mkv", "1280x720", 30, 44100, ["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p10le"])
        cls.csv = cls.root / "match.csv"
        cls.csv.write_text("minute,second,type,period,team\n0,2,Goal,1,Home\n0,3,Goal,2,Away\n", encoding="utf-8")

    @classmethod
    def tearDownClass(cls):
        cls.temporary.cleanup()

    def frames(self, path):
        result = subprocess.run([self.ffmpeg, "-hide_banner", "-i", str(path), "-vf", "showinfo", "-f", "null", "-"],
                                capture_output=True, text=True, timeout=120)
        return set(re.findall(r" s:(\d+x\d+)", result.stderr)), result.stderr

    def test_a_reel_from_two_differently_recorded_halves_keeps_one_format(self):
        out = self.root / "reel"
        match = {"id": "m", "csv_path": str(self.csv), "video_path": str(self.first),
                 "period_videos": {"1H": str(self.first), "2H": str(self.second)},
                 "markers": {"1H": "00:00:00", "2H": "00:00:00"}}
        config = build_clip_config(match, {
            "dry_run": False, "individual_clips": False, "video_encoder": "software", "output_dir": str(out),
            "output_filename": "Reel", "encoder_preset": "ultrafast",
            "clip_windows": [{"start": 0.5, "end": 2.5, "period": 1}, {"start": 1, "end": 3.5, "period": 2}]}, self.root)
        core.run_clip_maker(config, queue.Queue(), queue.Queue())
        reel = out / "Reel.mp4"
        sizes, text = self.frames(reel)
        self.assertEqual(sizes, {"640x360"})  # the 720p half is fitted, not switched to
        header = subprocess.run([self.ffmpeg, "-hide_banner", "-i", str(reel)], capture_output=True, text=True).stderr
        self.assertIn("yuv420p(", header)
        self.assertNotIn("High 10", header)
        self.assertIn("48000 Hz, stereo", header)
        self.assertRegex(header, r", 25 fps")
        self.assertAlmostEqual(self.duration(reel), 4.5, delta=0.3)

    def duration(self, path):
        text = subprocess.run([self.ffmpeg, "-hide_banner", "-i", str(path)], capture_output=True, text=True).stderr
        hours, minutes, seconds = re.search(r"Duration: (\d+):(\d+):([\d.]+)", text).groups()
        return int(hours) * 3600 + int(minutes) * 60 + float(seconds)

    def test_a_ten_bit_watched_clip_comes_out_eight_bit(self):
        preview = render_preview_clip(str(self.second), 1, 3, self.root / "previews", 20, "ultrafast", "128k", ve.SOFTWARE)
        header = subprocess.run([self.ffmpeg, "-hide_banner", "-i", str(preview)], capture_output=True, text=True).stderr
        self.assertNotIn("10le", header)
        self.assertNotIn("High 10", header)


if __name__ == "__main__":
    unittest.main()
