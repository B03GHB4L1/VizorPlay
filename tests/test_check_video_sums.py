"""Downloaded test videos are checked before the benchmark uses them (tests/check_video_sums.py)."""

import hashlib
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import check_video_sums  # noqa: E402


class CheckVideoSumsTest(unittest.TestCase):
    def setUp(self):
        self.dir = Path(tempfile.mkdtemp())
        (self.dir / "a.mp4").write_bytes(b"full video")
        (self.dir / "b.ts").write_bytes(b"other video")
        self.sums = "".join(
            f"{hashlib.sha256((self.dir / n).read_bytes()).hexdigest()}  {n}\n" for n in ("a.mp4", "b.ts")
        )

    def test_complete_download_passes(self):
        self.assertEqual(check_video_sums.problems(self.sums, self.dir), [])

    def test_short_missing_and_extra_files_are_named(self):
        (self.dir / "a.mp4").write_bytes(b"full")
        (self.dir / "b.ts").unlink()
        (self.dir / "c.mkv").write_bytes(b"x")
        found = check_video_sums.problems(self.sums, self.dir)
        self.assertEqual(len(found), 3, found)
        self.assertIn("a.mp4: checksum does not match (4 bytes)", found)
        self.assertIn("b.ts: missing", found)
        self.assertIn("c.mkv: not in the sums file", found)

    def test_empty_sums_fail(self):
        self.assertEqual(check_video_sums.problems("\n", self.dir), ["the sums file lists no videos"])


if __name__ == "__main__":
    unittest.main()
