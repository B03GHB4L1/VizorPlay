"""Unit and FFmpeg integration tests for live hardware encoding (docs/LIVE_HARDWARE_ENCODING.md)."""
from __future__ import annotations

import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from app import video_encoder
from app.live import devices, recorder


class LiveHardwareEncoderTests(unittest.TestCase):
    def setUp(self):
        video_encoder._live_cache.clear()
        video_encoder._ddagrab_cache.clear()

    def test_candidate_order_per_os(self):
        self.assertEqual(video_encoder.live_candidates("win32"),
                         [video_encoder.NVENC, video_encoder.QSV, video_encoder.AMF])
        self.assertEqual(video_encoder.live_candidates("darwin"), [video_encoder.VIDEOTOOLBOX])
        self.assertEqual(video_encoder.live_candidates("linux"),
                         [video_encoder.VAAPI, video_encoder.NVENC])

    def test_probe_live_respects_software_override_and_falls_back(self):
        with patch.dict(os.environ, {"VIZORPLAY_VIDEO_ENCODER": "software"}):
            self.assertEqual(video_encoder.probe_live("ffmpeg", platform="win32"), video_encoder.SOFTWARE)
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop("VIZORPLAY_VIDEO_ENCODER", None)
            with patch.object(video_encoder, "_probe_live_encoder", side_effect=[False, True]):
                self.assertEqual(video_encoder.probe_live("ffmpeg-a", platform="win32"), video_encoder.QSV)
            with patch.object(video_encoder, "_probe_live_encoder", return_value=False):
                self.assertEqual(video_encoder.probe_live("ffmpeg-b", platform="win32"), video_encoder.SOFTWARE)

    def test_live_video_args_include_2s_keyframes_for_every_encoder(self):
        for enc in (video_encoder.NVENC, video_encoder.QSV, video_encoder.AMF,
                    video_encoder.VIDEOTOOLBOX, video_encoder.VAAPI, video_encoder.SOFTWARE):
            args = video_encoder.live_video_args(enc, segment_seconds=2, capture=True)
            self.assertIn(enc, args)
            self.assertIn("-force_key_frames", args)
            self.assertIn("expr:gte(t,n_forced*2)", args)

    def test_live_labels(self):
        self.assertEqual(video_encoder.live_label(video_encoder.SOFTWARE), "processor")
        self.assertEqual(video_encoder.live_label(video_encoder.NVENC), "graphics card")
        self.assertEqual(video_encoder.live_label(video_encoder.VIDEOTOOLBOX), "graphics card")
        self.assertEqual(video_encoder.live_label(video_encoder.QSV), "graphics card")

    def test_windows_screen_uses_ddagrab_when_enabled_and_gdigrab_otherwise(self):
        src = {"kind": "screen", "screen": "Whole desktop", "audio": "", "system": "windows",
               "video_id": "desktop", "audio_id": ""}
        g_in, _ = devices.input_args(src, use_ddagrab=False)
        self.assertIn("gdigrab", g_in)
        d_in, _ = devices.input_args(src, use_ddagrab=True)
        self.assertIn("lavfi", d_in)
        self.assertTrue(any("ddagrab=" in item for item in d_in))
        d_vf = devices.video_filter(src, use_ddagrab=True, encoder=video_encoder.NVENC)
        self.assertIn("hwdownload,format=bgra", d_vf[1])
        self.assertIn("format=nv12", d_vf[1])

    def test_vaapi_args_include_device_and_hwupload(self):
        src = {"kind": "device", "video": "Cam", "audio": "", "system": "linux",
               "video_id": "/dev/video0", "audio_id": ""}
        in_args = recorder.input_args(src, encoder=video_encoder.VAAPI)
        self.assertIn("-vaapi_device", in_args)
        out_args = recorder.output_args(True, src, encoder=video_encoder.VAAPI)
        self.assertIn("h264_vaapi", out_args)
        self.assertTrue(any("hwupload" in item for item in out_args))

    def test_real_ffmpeg_produces_2s_fmp4_segments_with_active_live_encoder(self):
        ffmpeg = video_encoder.find_ffmpeg()
        enc = video_encoder.probe_live(ffmpeg)
        with tempfile.TemporaryDirectory(prefix="vizorplay-live-hw-") as tmp:
            part = Path(tmp)
            cmd = [ffmpeg, "-hide_banner", "-loglevel", "error", "-nostdin",
                   *(["-vaapi_device", video_encoder.VAAPI_DEVICE] if enc == video_encoder.VAAPI else []),
                   "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30:duration=6",
                   "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo:d=6",
                   *(["-vf", "format=nv12,hwupload"] if enc == video_encoder.VAAPI else []),
                   "-map", "0:v:0", "-map", "1:a:0",
                   *video_encoder.live_video_args(enc, segment_seconds=2, capture=True),
                   "-c:a", "aac", "-b:a", "128k",
                   "-f", "hls", "-hls_time", "2", "-hls_list_size", "0", "-hls_segment_type", "fmp4",
                   "-hls_fmp4_init_filename", "init.mp4", "-hls_segment_filename", "seg_%05d.m4s",
                   "-hls_flags", "independent_segments+temp_file", "live.m3u8"]
            res = subprocess.run(cmd, cwd=part, capture_output=True, text=True, timeout=60,
                                 creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0)
            self.assertEqual(res.returncode, 0, f"encoder={enc} stderr={res.stderr}")
            segs = recorder.read_playlist(part)
            self.assertGreaterEqual(len(segs), 3)
            for name, dur in segs[:2]:
                self.assertAlmostEqual(dur, 2.0, delta=0.35, msg=f"{enc} segment {name} duration={dur}")
                self.assertTrue((part / name).is_file())


if __name__ == "__main__":
    unittest.main()
