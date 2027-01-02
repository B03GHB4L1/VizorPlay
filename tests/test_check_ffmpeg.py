"""The packaging check refuses an ffmpeg program that may not be redistributed."""
from pathlib import Path
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "packaging" / "ffmpeg"))
import check_ffmpeg  # noqa: E402
import stage_ffmpeg  # noqa: E402

GPL = b"\0libavcodec license: GPL version 3 or later\0--enable-gpl --enable-libx264\0"
NONFREE = b"\0libavcodec license: nonfree and unredistributable\0--enable-gpl --enable-nonfree\0"


class CheckFfmpegTests(unittest.TestCase):
    def test_gpl_and_lgpl_builds_pass(self):
        self.assertEqual(check_ffmpeg.problems(GPL), [])
        self.assertEqual(check_ffmpeg.problems(b"libavcodec license: LGPL version 2.1 or later\0"), [])

    def test_a_nonfree_build_is_refused(self):
        self.assertEqual(len(check_ffmpeg.problems(NONFREE)), 2)
        with tempfile.TemporaryDirectory() as folder:
            program = Path(folder) / "ffmpeg"
            program.write_bytes(NONFREE)
            with self.assertRaisesRegex(SystemExit, "may not be redistributed"):
                check_ffmpeg.check(program)

    def test_a_build_that_states_no_licence_is_refused(self):
        self.assertEqual(check_ffmpeg.problems(b"something else"), ["it does not state a licence"])

    def test_the_engine_is_not_frozen_without_the_check(self):
        spec = (ROOT / "packaging/pyinstaller/clipmaker_server.spec").read_text(encoding="utf-8")
        self.assertLess(spec.index("check_ffmpeg.check("), spec.index("Analysis("))

    def test_every_intel_package_gets_vizorplays_own_build_before_it_is_frozen(self):
        for name in ("mac-dmg-intel.yml", "mac-intel-test.yml"):
            workflow = (ROOT / ".github/workflows" / name).read_text(encoding="utf-8")
            self.assertIn("uses: ./.github/workflows/ffmpeg-intel.yml", workflow)
            self.assertLess(workflow.index("packaging/ffmpeg/stage_ffmpeg.py"), workflow.index("PyInstaller --noconfirm"))


class StageTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.build, self.binaries = Path(folder.name) / "build", Path(folder.name) / "binaries"
        self.binaries.mkdir()
        (self.binaries / "ffmpeg-old").write_bytes(NONFREE)
        for name in ("freetype", "harfbuzz", "zimg", "dav1d", "x264", "ffmpeg"):
            (self.build / "licences" / name).mkdir(parents=True)
            (self.build / "licences" / name / "COPYING").write_text("terms")
        (self.build / "ffmpeg").write_bytes(GPL)
        (self.build / "ffmpeg-build.txt").write_text("sources")

    def test_the_build_replaces_the_program_and_brings_its_licences(self):
        stage_ffmpeg.stage(self.build, self.binaries, "ffmpeg-old")
        self.assertEqual((self.binaries / "ffmpeg-old").read_bytes(), GPL)
        self.assertTrue((self.binaries / "licences/x264/COPYING").is_file())
        self.assertTrue((self.binaries / "ffmpeg-build.txt").is_file())

    def test_a_missing_licence_a_nonfree_build_or_a_renamed_program_stops_it(self):
        with self.assertRaisesRegex(SystemExit, "no ffmpeg-new to replace"):
            stage_ffmpeg.stage(self.build, self.binaries, "ffmpeg-new")
        (self.build / "licences/zimg/COPYING").unlink()
        with self.assertRaisesRegex(SystemExit, "expected"):
            stage_ffmpeg.stage(self.build, self.binaries, "ffmpeg-old")
        (self.build / "ffmpeg").write_bytes(NONFREE)
        with self.assertRaisesRegex(SystemExit, "may not be redistributed"):
            stage_ffmpeg.stage(self.build, self.binaries, "ffmpeg-old")
        self.assertEqual((self.binaries / "ffmpeg-old").read_bytes(), NONFREE)


if __name__ == "__main__":
    unittest.main()
