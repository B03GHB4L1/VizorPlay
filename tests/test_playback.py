"""Mac playback of any video (app/playback.py, 2026-11-28).

The Mac player (WebKit) only opens MP4/MOV with H.264 or HEVC and AAC, MP3 or
ALAC sound; Windows opens far more. On a Mac the engine now serves other
formats as HLS: the picture copied when WebKit can decode it, re-encoded when
it cannot, and the sound always converted to AAC when it is anything else, so
no video plays silent. Windows and Linux play the file directly unless their
player reported (ui/codecs.js) that it lacks the picture or sound codec; then
the same HLS forms are used (2026-11-30).

These tests run the real bundled FFmpeg on every platform's CI, so the Mac
runner also exercises VideoToolbox when the runner allows it.
"""
import json
from pathlib import Path
import re
import subprocess
import tempfile
import threading
import unittest
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from app import playback
from app.video_encoder import find_ffmpeg
from packaging.clipmaker_api_server import create_server
from tests.sample_ffmpeg import sample_ffmpeg

FFMPEG = find_ffmpeg()
SECONDS = 12


def ffmpeg(*args: str) -> None:
    subprocess.run([sample_ffmpeg(FFMPEG, args), "-v", "error", "-y", *args], check=True, timeout=120)


def picture(seconds: int = SECONDS) -> list[str]:
    return ["-f", "lavfi", "-i", f"testsrc2=size=160x90:rate=25:duration={seconds}"]


def tone(seconds: int = SECONDS, frequency: int = 440) -> list[str]:
    return ["-f", "lavfi", "-i", f"sine=f={frequency}:duration={seconds}"]


def encoder_exists(name: str) -> bool:
    listing = subprocess.run([sample_ffmpeg(FFMPEG, [name]), "-hide_banner", "-encoders"], capture_output=True, text=True).stdout
    return re.search(rf"^\s*\S+\s+{re.escape(name)}\s", listing, re.M) is not None


def opener(path: Path) -> list[str]:
    """Input arguments; the HLS demuxer needs telling that .m4s pieces are allowed."""
    return (["-allowed_extensions", "ALL"] if path.suffix == ".m3u8" else []) + ["-i", str(path)]


def frame_hashes(path: Path) -> list[str]:
    output = subprocess.run([FFMPEG, "-v", "error", *opener(path),
                             "-map", "0:v", "-f", "framemd5", "-"], capture_output=True, text=True, check=True).stdout
    return [line.split(",")[-1].strip() for line in output.splitlines() if line and not line.startswith("#")]


def frame_steps(path: Path) -> list[int]:
    output = subprocess.run([FFMPEG, "-v", "error", *opener(path),
                             "-map", "0:v", "-f", "framecrc", "-"], capture_output=True, text=True, check=True).stdout
    times = [int(line.split(",")[2]) for line in output.splitlines() if line and not line.startswith("#")]
    return [b - a for a, b in zip(times, times[1:])]


def loudness(path: Path) -> float | None:
    """Mean volume (dB) of the first sound track, or None when there is no sound."""
    result = subprocess.run([FFMPEG, "-hide_banner", *opener(path),
                             "-map", "0:a:0?", "-af", "volumedetect", "-f", "null", "-"],
                            capture_output=True, text=True)
    found = re.search(r"mean_volume: (-?[\d.]+) dB", result.stderr)
    return float(found.group(1)) if found else None


def has_sound(path: Path) -> bool:
    result = subprocess.run([FFMPEG, "-hide_banner", "-allowed_extensions", "ALL", "-i", str(path)],
                            capture_output=True, text=True)
    return re.search(r"Stream #0:\d+.*: Audio: aac", result.stderr) is not None


class ProbeTests(unittest.TestCase):
    """Reading `ffmpeg -i` and choosing how the Mac player gets each video."""

    MKV = """Input #0, matroska,webm, from 'match.mkv':
  Duration: 00:47:12.48, start: 0.000000, bitrate: 6021 kb/s
  Stream #0:0: Video: mjpeg (Baseline), yuvj420p(pc, bt470bg/unknown/unknown), 600x600 [SAR 1:1 DAR 1:1], 90k tbr, 90k tbn (attached pic)
  Stream #0:1(eng): Video: h264 (High), yuv420p(tv, bt709, progressive), 1920x1080 [SAR 1:1 DAR 16:9], 50 fps, 50 tbr, 1k tbn
  Stream #0:2(eng): Audio: ac3, 48000 Hz, 5.1(side), fltp, 384 kb/s
  Stream #0:3(spa): Audio: aac (LC), 48000 Hz, stereo, fltp (default)
"""
    HEV1 = """Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'phone.mp4':
  Duration: 00:00:31.20, start: 0.000000, bitrate: 9000 kb/s
  Stream #0:0[0x1](und): Video: hevc (Main 10) (hev1 / 0x31766568), yuv420p10le(tv, bt2020nc/bt2020/arib-std-b67), 3840x2160, 8800 kb/s, 29.97 fps, 29.97 tbr, 600 tbn (default)
  Stream #0:1[0x2](und): Audio: aac (LC) (mp4a / 0x6134706D), 44100 Hz, stereo, fltp, 96 kb/s (default)
"""
    TS = """Input #0, mpegts, from 'broadcast.ts':
  Duration: N/A, start: 1.400000, bitrate: N/A
  Program 1
  Stream #0:0[0x100]: Video: mpeg2video (Main) ([2][0][0][0] / 0x0002), yuv420p(tv, top first), 1920x1080 [SAR 1:1 DAR 16:9], 25 fps, 25 tbr, 90k tbn
  Stream #0:1[0x101](eng): Audio: mp2 ([3][0][0][0] / 0x0003), 48000 Hz, stereo, fltp, 192 kb/s
"""

    def test_parse_skips_cover_art_and_takes_the_default_sound(self):
        info = playback.parse_probe(self.MKV)
        self.assertEqual(info["format"], "matroska,webm")
        self.assertAlmostEqual(info["duration"], 47 * 60 + 12.48)
        self.assertEqual((info["video"]["index"], info["video"]["codec"], info["video"]["pix_fmt"]), (1, "h264", "yuv420p"))
        self.assertEqual((info["audio"]["index"], info["audio"]["codec"]), (3, "aac"))

    def test_parse_reads_tags_bit_depth_and_unknown_length(self):
        phone = playback.parse_probe(self.HEV1)
        self.assertEqual((phone["video"]["tag"], phone["video"]["pix_fmt"]), ("hev1", "yuv420p10le"))
        broadcast = playback.parse_probe(self.TS)
        self.assertIsNone(broadcast["duration"])
        self.assertEqual(broadcast["start"], 1.4)
        self.assertEqual(broadcast["video"]["codec"], "mpeg2video")

    def test_tiers(self):
        def info(fmt, video, audio=None, duration=60.0, pix="yuv420p", tag="", profile="High"):
            return {"format": fmt, "duration": duration, "start": 0.0,
                    "video": {"index": 0, "codec": video, "pix_fmt": pix, "tag": tag, "profile": profile},
                    "audio": {"index": 1, "codec": audio} if audio else None}
        mp4 = playback.MP4_FORMAT
        cases = [
            (info(mp4, "h264", "aac"), ".mp4", "direct"),
            (info(mp4, "h264", "mp3"), ".mov", "direct"),
            (info(mp4, "h264"), ".m4v", "direct"),
            (info(mp4, "hevc", "aac", tag="hvc1", pix="yuv420p10le", profile="Main 10"), ".mov", "direct"),
            (info(mp4, "hevc", "aac", tag="hev1"), ".mp4", "transcode"),   # failed to decode in Safari when retagged
            (info(mp4, "h264", "ac3"), ".mp4", "remux"),                    # sound WebKit may not play
            (info("matroska,webm", "h264", "aac"), ".mkv", "remux"),
            (info("mpegts", "h264", "mp2"), ".ts", "remux"),
            (info("avi", "h264", "mp3"), ".avi", "remux"),
            (info("avi", "mpeg4", "mp3"), ".avi", "transcode"),
            (info("matroska,webm", "vp9", "opus"), ".webm", "transcode"),
            (info("mpegts", "mpeg2video", "mp2"), ".ts", "transcode"),
            (info(mp4, "h264", "aac", pix="yuv420p10le", profile="High 10"), ".mp4", "transcode"),
            (info(mp4, "h264", "aac", pix="yuv422p", profile="High 4:2:2"), ".mp4", "transcode"),
            (info("mpegts", "mpeg2video", "mp2", duration=None), ".ts", "direct"),  # no grid without a length
        ]
        for details, suffix, expected in cases:
            with self.subTest(video=details["video"]["codec"], suffix=suffix, audio=details["audio"]):
                self.assertEqual(playback.choose_tier(details, suffix), expected)

    def test_windows_and_linux_keep_playing_the_file_directly(self):
        with tempfile.TemporaryDirectory() as folder:
            video = Path(folder) / "match.mkv"
            video.write_bytes(b"not read")
            for platform in ("win32", "linux"):
                manager = playback.Playback(Path(folder) / "cache", lambda: self.fail("FFmpeg must not run"), platform)
                with patch.object(playback, "probe", side_effect=AssertionError("no probing off a Mac")):
                    self.assertEqual(manager.url("a" * 32, video), f"/api/media/{'a' * 32}")

    def test_windows_and_linux_convert_only_what_their_player_said_it_lacks(self):
        def info(video, audio=None, tag=""):
            return {"format": "matroska,webm", "duration": 60.0, "start": 0.0,
                    "video": {"index": 0, "codec": video, "pix_fmt": "yuv420p", "tag": tag, "profile": ""},
                    "audio": {"index": 1, "codec": audio, "layout": "stereo"} if audio else None}
        chromium = playback.clean_support({"h264": True, "hevc": False, "vp9": True, "av1": True, "aac": True,
                                           "mp3": True, "opus": True, "hls": True, "junk": True})
        self.assertNotIn("junk", chromium)
        cases = [
            (info("h264", "aac"), "direct"),
            (info("h264", "ac3"), "remux"),          # AC-3 sound is silent in Chromium: converted to AAC
            (info("h264", "dts"), "remux"),          # no WebView plays DTS
            (info("hevc", "aac"), "transcode"),      # no HEVC extension
            (info("mpeg2video", "mp2"), "transcode"),  # broadcast recordings
            (info("vp9", "eac3"), "transcode"),      # sound missing and a picture HLS cannot carry as it is
            (info("prores", "pcm_s16le"), "direct"),  # never asked about: as before, the player tries it
        ]
        for details, expected in cases:
            with self.subTest(video=details["video"]["codec"], audio=details["audio"]):
                self.assertEqual(playback.tier_for_support(details, chromium), expected)

    def test_a_player_report_switches_conversion_on_and_its_absence_explains(self):
        with tempfile.TemporaryDirectory() as folder:
            video = Path(folder) / "match.mkv"
            video.write_bytes(b"not read")
            probed = {"format": "matroska,webm", "duration": 60.0, "start": 0.0, "audio": None,
                      "video": {"index": 0, "codec": "hevc", "pix_fmt": "yuv420p", "tag": "", "profile": ""}}
            manager = playback.Playback(Path(folder) / "cache", lambda: "ffmpeg", "win32")
            self.assertFalse(manager.enabled)
            with patch.object(playback, "probe", return_value=probed):
                manager.set_support({"h264": True, "aac": True, "hls": False})
                self.assertEqual(manager.url("a" * 32, video), f"/api/media/{'a' * 32}")
                self.assertIn("HEVC Video Extensions", manager.problem(video))
                manager.set_support({"h264": True, "aac": True, "hls": True})
                self.assertTrue(manager.enabled)
                self.assertEqual(manager.url("a" * 32, video), f"/api/hls/{'a' * 32}/index.m3u8")
                self.assertEqual(manager.problem(video), "")
            mac = playback.Playback(Path(folder) / "mac", lambda: "ffmpeg", "darwin")
            mac.set_support({"h264": True})
            with patch.object(playback, "choose_tier", return_value="direct") as rules:
                with patch.object(playback, "probe", return_value=probed):
                    mac.plan(video)
            rules.assert_called_once()  # the Mac keeps its own rules

    def test_the_app_player_opens_every_video_directly_on_every_system(self):
        with tempfile.TemporaryDirectory() as folder:
            video = Path(folder) / "match.mkv"
            video.write_bytes(b"not read")
            probed = {"format": "matroska,webm", "duration": 60.0, "start": 0.0, "audio": None,
                      "video": {"index": 0, "codec": "hevc", "pix_fmt": "yuv420p", "tag": "", "profile": ""}}
            for system in ("win32", "darwin"):
                with self.subTest(system=system), patch.object(playback, "probe", return_value=probed):
                    manager = playback.Playback(Path(folder) / system, lambda: "ffmpeg", system)
                    manager.set_support({"h264": True, "aac": True, "hls": True})
                    self.assertTrue(manager.enabled)
                    manager.set_support({"native": True})
                    self.assertTrue(manager.native)
                    self.assertFalse(manager.enabled)
                    self.assertEqual(manager.url("a" * 32, video), f"/api/media/{'a' * 32}")
                    self.assertEqual(manager.problem(video), "")

    def test_missing_codec_advice_names_what_to_install(self):
        h264 = {"video": {"codec": "h264"}, "audio": {"codec": "ac3"}}
        self.assertIn("Media Feature Pack", playback.missing_codecs_message(h264, {"h264": False}, "win32"))
        self.assertIn("WebView2", playback.missing_codecs_message(h264, {"h264": True}, "win32"))
        self.assertIn("gstreamer1.0-libav", playback.missing_codecs_message(h264, {"h264": False}, "linux"))
        linux = playback.missing_codecs_message(h264, {"h264": True}, "linux")
        self.assertIn("AC3 sound", linux.replace("AC-3", "AC3"))
        self.assertIn("gstreamer1.0-libav", linux)  # its decoders play the file directly
        self.assertNotIn("HLS", linux)  # WebKitGTK 2.40+ plays no HLS, whatever is installed
        eac3 = {"video": {"codec": "h264"}, "audio": {"codec": "eac3"}}
        self.assertIn("E-AC-3 sound", playback.missing_codecs_message(eac3, {"h264": True}, "linux"))

    def test_linux_plays_every_file_directly_and_never_offers_an_mp4_copy(self):
        # WebKitGTK 2.40 and later answer "" for HLS, so an MKV with AC-3 sound is never converted as it plays:
        # with GStreamer's AC-3 decoder it plays directly; without it the page says what to install.
        with tempfile.TemporaryDirectory() as folder:
            video = Path(folder) / "match.mkv"
            video.write_bytes(b"not read")
            probed = {"format": "matroska,webm", "duration": 60.0, "start": 0.0,
                      "audio": {"index": 1, "codec": "ac3", "layout": "stereo"},
                      "video": {"index": 0, "codec": "h264", "pix_fmt": "yuv420p", "tag": "", "profile": "High"}}
            manager = playback.Playback(Path(folder) / "cache", lambda: "ffmpeg", "linux")
            with patch.object(playback, "probe", return_value=probed):
                manager.set_support({"h264": True, "aac": True, "ac3": True, "hls": False})
                self.assertFalse(manager.enabled)
                self.assertEqual(manager.url("a" * 32, video), f"/api/media/{'a' * 32}")
                self.assertEqual(manager.problem(video), "")
                manager.set_support({"h264": True, "aac": True, "ac3": False, "hls": False})
                self.assertEqual(manager.url("a" * 32, video), f"/api/media/{'a' * 32}")
                self.assertIn("gstreamer1.0-libav", manager.problem(video))

    def test_only_stereo_aac_is_copied_into_hls(self):
        self.assertEqual(playback.Session._sound({"codec": "aac", "layout": "stereo"}), ["-c:a", "copy"])
        self.assertIn("-ac", playback.Session._sound({"codec": "aac", "layout": "5.1"}))  # silent on a Mac otherwise

    def test_longest_gap_counts_the_tail(self):
        self.assertEqual(playback.longest_gap([0.0, 2.0, 4.0], {"duration": 30.0, "start": 0.0}), 26.0)
        self.assertEqual(playback.longest_gap([0.0, 2.0, 5.0], {"duration": None}), 3.0)


class SessionTests(unittest.TestCase):
    """Real files through the Mac path: every piece made, in any order, with sound."""

    @classmethod
    def setUpClass(cls):
        cls.temporary = tempfile.TemporaryDirectory()
        cls.root = Path(cls.temporary.name)

    @classmethod
    def tearDownClass(cls):
        cls.temporary.cleanup()

    def setUp(self):
        self.manager = playback.Playback(self.root / f"cache-{self.id().rsplit('.', 1)[-1]}", find_ffmpeg, "darwin")

    def tearDown(self):
        self.manager.close()

    def play(self, video: Path, order: str = "scattered") -> tuple[playback.Session, Path]:
        """Fetch every piece (out of order by default, forcing restarts) and write the HLS out."""
        session = self.manager.session(video)
        out = self.root / f"out-{video.stem}"
        out.mkdir(exist_ok=True)
        (out / "index.m3u8").write_text(session.playlist(), encoding="utf-8")
        count = len(session.segments)
        numbers = list(range(count))
        if order == "scattered":
            numbers = [count - 1, count // 2, 0] + [n for n in numbers if n not in (count - 1, count // 2, 0)]
        for number in numbers:
            (out / f"s{number}.{session.extension}").write_bytes(session.segment(number))
        if session.tier == "remux":  # after the pieces, so the first request starts the producer mid-video
            (out / "init.mp4").write_bytes(session.init_segment())
        return session, out / "index.m3u8"

    def make(self, name: str, *args: str) -> Path:
        path = self.root / name
        ffmpeg(*args, str(path))
        return path

    def test_mkv_with_ac3_copies_the_picture_exactly_and_keeps_the_sound(self):
        video = self.make("ac3.mkv", *picture(), *tone(), "-pix_fmt", "yuv420p", "-c:v", "libx264", "-preset", "ultrafast",
                          "-bf", "2", "-g", "30", "-keyint_min", "8", "-c:a", "ac3")
        self.assertTrue(self.manager.url("b" * 32, video).endswith("/index.m3u8"))
        session, hls = self.play(video)
        self.assertEqual(session.tier, "remux")
        self.assertGreater(session.runs, 1, "scattered requests should restart the producer")
        self.assertEqual(frame_hashes(hls), frame_hashes(video))
        self.assertTrue(has_sound(hls))
        self.assertGreater(loudness(hls), -40)

    def test_broadcast_ts_with_mp2_sound_and_late_start(self):
        raw = self.make("raw.ts", *picture(), *tone(SECONDS + 1), "-pix_fmt", "yuv420p", "-c:v", "libx264",
                        "-preset", "ultrafast", "-bf", "3", "-g", "50", "-sc_threshold", "0", "-c:a", "mp2", "-f", "mpegts")
        video = self.make("late.ts", "-itsoffset", "0.37", "-i", str(raw), "-i", str(raw), "-map", "0:v", "-map", "1:a",
                          "-c", "copy", "-f", "mpegts")
        session, hls = self.play(video)
        self.assertEqual(session.tier, "remux")
        self.assertEqual(frame_hashes(hls), frame_hashes(video))
        self.assertGreater(loudness(hls), -40)

    def test_default_sound_track_is_the_one_played(self):
        video = self.make("two.mkv", *picture(), *tone(frequency=300), *tone(frequency=3000), "-map", "0", "-map", "1",
                          "-map", "2", "-pix_fmt", "yuv420p", "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "ac3",
                          "-disposition:a:0", "0", "-disposition:a:1", "default")
        info, _ = self.manager.plan(video)
        self.assertEqual(info["audio"]["index"], 2)
        session, hls = self.play(video)
        self.assertIn("-map", session.command(0, self.root))
        self.assertIn("0:2", session.command(0, self.root))
        self.assertGreater(loudness(hls), -40)

    def test_video_without_sound_still_plays(self):
        video = self.make("silent.mkv", *picture(), "-pix_fmt", "yuv420p", "-c:v", "libx264", "-preset", "ultrafast", "-an")
        session, hls = self.play(video)
        self.assertEqual(frame_hashes(hls), frame_hashes(video))
        self.assertIsNone(loudness(hls))

    @unittest.skipUnless(encoder_exists("libx265"), "this FFmpeg has no HEVC encoder")
    def test_hevc_tagged_hev1_is_converted_with_sound(self):
        video = self.make("hev1.mp4", *picture(), *tone(), "-pix_fmt", "yuv420p", "-c:v", "libx265", "-preset", "ultrafast",
                          "-tag:v", "hev1", "-c:a", "aac", "-x265-params", "log-level=error")
        session, hls = self.play(video)
        self.assertEqual(session.tier, "transcode")
        self.assertGreater(loudness(hls), -40)

    def test_broadcast_ts_with_aac_sound_is_copied_whole(self):
        # AAC in MPEG-TS has ADTS headers; copied into MP4 pieces unchanged, the producer stopped after one.
        video = self.make("iptv.ts", *picture(), *tone(), "-pix_fmt", "yuv420p", "-c:v", "libx264", "-preset",
                          "ultrafast", "-g", "50", "-c:a", "aac")
        session, hls = self.play(video)
        self.assertEqual(session.tier, "remux")
        self.assertEqual(frame_hashes(hls), frame_hashes(video))
        self.assertGreater(loudness(hls), -40)

    @unittest.skipUnless(encoder_exists("libx265"), "this FFmpeg has no HEVC encoder")
    def test_hevc_from_mkv_is_copied_and_from_broadcast_ts_converted(self):
        hevc = ["-pix_fmt", "yuv420p", "-c:v", "libx265", "-preset", "ultrafast", "-c:a", "aac", "-x265-params", "log-level=error"]
        mkv = self.make("hevc.mkv", *picture(), *tone(), *hevc)
        session, hls = self.play(mkv)
        self.assertEqual(session.tier, "remux")
        self.assertIn("hvc1", session.command(0, self.root))
        self.assertEqual(frame_hashes(hls), frame_hashes(mkv))
        self.assertGreater(loudness(hls), -40)
        ts = self.make("hevc.ts", *picture(), *tone(), *hevc)
        session, hls = self.play(ts)
        self.assertEqual(session.tier, "transcode")
        self.assertEqual(len(frame_steps(hls)) + 1, SECONDS * 25, "every frame once")
        self.assertGreater(loudness(hls), -40)

    def test_codecs_webkit_cannot_decode_are_converted_with_sound(self):
        avi = self.make("xvid.avi", *picture(), *tone(), "-c:v", "mpeg4", "-vtag", "xvid", "-q:v", "5", "-c:a", "mp3")
        ten_bit = self.make("tenbit.mp4", *picture(), *tone(), "-pix_fmt", "yuv420p10le", "-c:v", "libx264",
                            "-preset", "ultrafast", "-c:a", "aac")
        for video in (avi, ten_bit):
            with self.subTest(video=video.name):
                session, hls = self.play(video)
                self.assertEqual(session.tier, "transcode")
                steps = frame_steps(hls)
                self.assertEqual(len(steps) + 1, SECONDS * 25, "every frame once, none lost or repeated")
                self.assertEqual(set(steps), {steps[0]}, "evenly spaced across restarted runs")
                self.assertGreater(loudness(hls), -40)

    def test_far_apart_keyframes_get_a_fixed_grid(self):
        video = self.make("onekey.mkv", *picture(), *tone(), "-pix_fmt", "yuv420p", "-c:v", "libx264", "-preset",
                          "ultrafast", "-g", "1000", "-keyint_min", "1000", "-sc_threshold", "0", "-c:a", "aac")
        session, hls = self.play(video, order="in order")
        self.assertEqual(session.tier, "transcode")
        self.assertEqual(len(session.segments), 3)
        self.assertGreater(loudness(hls), -40)

    def test_keyframe_index_is_cached_on_disk(self):
        video = self.make("cached.mkv", *picture(), "-pix_fmt", "yuv420p", "-c:v", "libx264", "-preset", "ultrafast")
        info, _ = self.manager.plan(video)
        first = self.manager.keyframes(video, info)
        again = playback.Playback(self.manager.folder, lambda: self.fail("the index should come from disk"), "darwin")
        with patch.object(playback, "keyframes", side_effect=AssertionError("re-read")):
            self.assertEqual(again.keyframes(video, info), first)

    def test_mkv_cues_reader_matches_ffmpeg_scan_without_scanning_full_file(self):
        video = self.make("cues.mkv", *picture(), *tone(), "-pix_fmt", "yuv420p", "-c:v", "libx264",
                          "-preset", "ultrafast", "-bf", "2", "-g", "25", "-c:a", "ac3")
        info, tier = self.manager.plan(video)
        self.assertEqual(tier, "remux")
        from_cues = playback.mkv_keyframes(video, info)
        from_ffmpeg = playback.keyframes(find_ffmpeg(), video, info["video"]["index"])
        self.assertIsNotNone(from_cues)
        self.assertEqual(len(from_cues), len(from_ffmpeg))
        for cue_t, ff_t in zip(from_cues, from_ffmpeg):
            self.assertAlmostEqual(cue_t, ff_t, delta=0.02)
        # Playback.keyframes() uses the fast Cues reader directly without running FFmpeg's full-file scan.
        fresh = playback.Playback(self.root / "cues-cache", find_ffmpeg, "darwin")
        with patch.object(playback, "keyframes", side_effect=AssertionError("should not run full FFmpeg scan")):
            self.assertEqual(fresh.keyframes(video, info), from_cues)

    def test_mkv_cues_reader_falls_back_gracefully_for_non_mkv_or_corrupt_files(self):
        ts = self.make("nocues.ts", *picture(), *tone(), "-pix_fmt", "yuv420p", "-c:v", "libx264",
                       "-preset", "ultrafast", "-g", "25", "-c:a", "aac")
        info, _ = self.manager.plan(ts)
        self.assertIsNone(playback.mkv_keyframes(ts, info))
        bad = self.root / "corrupt.mkv"
        bad.write_bytes(b"not-an-ebml-file")
        self.assertIsNone(playback.mkv_keyframes(bad, {"format": "matroska,webm", "duration": 10.0}))

    def test_playlist_is_a_complete_vod_list(self):
        video = self.make("list.mkv", *picture(), *tone(), "-pix_fmt", "yuv420p", "-c:v", "libx264", "-preset",
                          "ultrafast", "-g", "25", "-c:a", "aac")
        session = self.manager.session(video)
        text = session.playlist()
        self.assertTrue(text.startswith("#EXTM3U\n"))
        self.assertIn("#EXT-X-PLAYLIST-TYPE:VOD", text)
        self.assertTrue(text.rstrip().endswith("#EXT-X-ENDLIST"))
        lengths = [float(value) for value in re.findall(r"#EXTINF:([\d.]+),", text)]
        self.assertAlmostEqual(sum(lengths), SECONDS, delta=0.05)
        target = int(re.search(r"#EXT-X-TARGETDURATION:(\d+)", text).group(1))
        self.assertLessEqual(max(round(length) for length in lengths), target)


class HlsApiTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name)
        self.server = create_server("127.0.0.1", 0, self.root / "data")
        self.server.playback.platform = "darwin"  # the Mac path, on every runner
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.url = f"http://127.0.0.1:{self.server.server_port}"
        self.video = self.root / "match.mkv"
        ffmpeg(*picture(), *tone(), "-pix_fmt", "yuv420p", "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "ac3",
               str(self.video))
        self.server.approved_videos.add(self.video.resolve())

    def tearDown(self):
        self.server.shutdown()
        self.server.playback.close()
        self.server.server_close()
        self.thread.join(timeout=2)
        self.temporary.cleanup()

    def get(self, path):
        with urlopen(Request(self.url + path), timeout=60) as response:
            return response.status, response.headers.get("Content-Type"), response.read()

    def status(self, path):
        with self.assertRaises(HTTPError) as raised:
            self.get(path)
        raised.exception.close()
        return raised.exception.code

    def test_reopen_gives_the_mac_player_an_hls_link_and_serves_it(self):
        project = json.loads(urlopen(Request(self.url + "/api/projects", data=b"{}",
                                             headers={"Content-Type": "application/json"}), timeout=10).read())["project"]
        urlopen(Request(self.url + f"/api/projects/{project['id']}", data=json.dumps({"video_path": str(self.video)}).encode(),
                        headers={"Content-Type": "application/json"}), timeout=10).read()
        opened = json.loads(urlopen(Request(self.url + "/api/files/reopen", data=json.dumps({"match_id": project["id"]}).encode(),
                                            headers={"Content-Type": "application/json"}), timeout=10).read())["file"]
        self.assertEqual(opened["playback"], "hls")
        self.assertRegex(opened["url"], r"^/api/hls/[0-9a-f]{32}/index\.m3u8$")
        status, kind, body = self.get(opened["url"])
        self.assertEqual((status, kind), (200, "application/vnd.apple.mpegurl"))
        self.assertIn(b"#EXT-X-ENDLIST", body)
        base = opened["url"].rsplit("/", 1)[0]
        _, kind, init = self.get(base + "/init.mp4")
        self.assertEqual(kind, "video/mp4")
        self.assertIn(b"moov", init)
        _, kind, piece = self.get(base + "/s0.m4s")
        self.assertEqual(kind, "video/mp4")
        self.assertIn(b"moof", piece)
        self.assertEqual(self.status(base + "/s99999.m4s"), 404)
        self.assertEqual(self.status(base + "/s0.ts"), 404)            # wrong kind of piece for this video
        self.assertEqual(self.status(base + "/../media"), 404)
        self.assertEqual(self.status(base + "/index.m3u8.bak"), 404)
        self.assertEqual(self.status("/api/hls/" + "0" * 32 + "/index.m3u8"), 404)  # not a video the user chose

    def test_off_a_mac_the_link_stays_direct(self):
        self.server.playback.platform = "linux"
        project = json.loads(urlopen(Request(self.url + "/api/projects", data=b"{}",
                                             headers={"Content-Type": "application/json"}), timeout=10).read())["project"]
        urlopen(Request(self.url + f"/api/projects/{project['id']}", data=json.dumps({"video_path": str(self.video)}).encode(),
                        headers={"Content-Type": "application/json"}), timeout=10).read()
        opened = json.loads(urlopen(Request(self.url + "/api/files/reopen", data=json.dumps({"match_id": project["id"]}).encode(),
                                            headers={"Content-Type": "application/json"}), timeout=10).read())["file"]
        self.assertEqual(opened["playback"], "direct")
        self.assertRegex(opened["url"], r"^/api/media/[0-9a-f]{32}$")


if __name__ == "__main__":
    unittest.main()
