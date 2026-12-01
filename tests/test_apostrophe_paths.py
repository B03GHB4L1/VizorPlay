"""Clips stored under a folder with an apostrophe in its name (a user called O'Brien) still join."""
import sys
import tempfile
import unittest
from pathlib import Path

from app.telestration import export
from packaging.clipmaker_api_server import _find_ffmpeg
from tests.test_annotations import make_clip


class ApostrophePathTests(unittest.TestCase):
    def test_joining_clips_in_a_folder_with_an_apostrophe_copies_them_together(self):
        with tempfile.TemporaryDirectory() as root:
            folder = Path(root) / "O'Brien's clips"
            first = make_clip(folder / "one.mp4", seconds=1, fps=25, size="64x64")
            second = make_clip(folder / "two.mp4", seconds=1, fps=25, size="64x64")
            pieces = [{"path": str(path), "width": 64, "height": 64, "fps": 25, "seconds": 1, "sound": False}
                      for path in (first, second)]
            target = folder / "joined.mp4"
            export.join(_find_ffmpeg(), pieces, str(target), "software", folder)
            self.assertTrue(target.is_file())
            self.assertGreater(target.stat().st_size, 0)
            self.assertNotIn("O'Brien", (folder / "pieces.txt").read_text(encoding="utf-8"))  # the quote is escaped


class DamagedProjectTests(unittest.TestCase):
    def test_one_damaged_project_file_does_not_hide_the_others(self):
        from packaging.clipmaker_api_server import MatchStore

        with tempfile.TemporaryDirectory() as root:
            store = MatchStore(Path(root))
            store.create("Everton v Chelsea")
            broken = Path(root) / "projects" / "broken" / "project.json"
            broken.parent.mkdir(parents=True)
            broken.write_text("{ cut off", encoding="utf-8")
            self.assertEqual([p["project_name"] for p in store.list()], ["Everton v Chelsea"])
            self.assertEqual(store.matches(), store.matches())  # matches() copes too
            self.assertEqual(broken.read_text(encoding="utf-8"), "{ cut off")  # never rewritten or deleted
            self.assertEqual(list(store.damaged.values()), ["project"])


if __name__ == "__main__":
    unittest.main()
