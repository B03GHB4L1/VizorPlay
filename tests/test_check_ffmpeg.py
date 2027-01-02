"""The packaging check refuses an ffmpeg program that may not be redistributed."""
from pathlib import Path
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "packaging" / "ffmpeg"))
import check_ffmpeg  # noqa: E402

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


if __name__ == "__main__":
    unittest.main()
