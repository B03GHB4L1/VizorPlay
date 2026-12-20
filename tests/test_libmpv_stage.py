"""packaging/libmpv/stage.py: a libmpv build is packaged only with its notices and licences."""

import importlib.util
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("stage", ROOT / "packaging/libmpv/stage.py")
stage = importlib.util.module_from_spec(spec)
spec.loader.exec_module(stage)


def complete_build(folder: Path, platform: str) -> Path:
    folder.mkdir(parents=True, exist_ok=True)
    (folder / stage.LIBRARY[platform]).write_bytes(b"library")
    for name in stage.NOTICES:
        (folder / name).write_text(name, encoding="utf-8")
    for name in stage.sources():
        (folder / "licences" / name).mkdir(parents=True)
        (folder / "licences" / name / "COPYING").write_text("licence", encoding="utf-8")
    (folder / "patches").mkdir()
    (folder / "patches" / "mpv-0001.patch").write_text("patch", encoding="utf-8")
    return folder


class StageTests(unittest.TestCase):
    def test_a_complete_build_has_no_problems(self):
        with tempfile.TemporaryDirectory() as directory:
            for platform in stage.LIBRARY:
                with self.subTest(platform=platform):
                    build = complete_build(Path(directory) / platform, platform)
                    self.assertEqual(stage.problems(build, platform), [])

    def test_missing_notices_licences_or_library_stop_packaging(self):
        with tempfile.TemporaryDirectory() as directory:
            build = complete_build(Path(directory), "windows")
            (build / "NOTICE.txt").unlink()
            for child in (build / "licences" / "ffmpeg").iterdir():
                child.unlink()
            (build / "libgcc_s_seh-1.dll").write_bytes(b"dll")  # an extra DLL whose licence is not there
            found = stage.problems(build, "windows")
            self.assertIn("NOTICE.txt is missing", found)
            self.assertIn("no licence for ffmpeg", found)
            self.assertTrue(any("extra DLLs" in problem for problem in found), found)
            self.assertIn("libmpv.2.dylib is missing", stage.problems(build, "macos"))

    def test_macos_puts_the_library_in_frameworks_and_the_notices_in_resources(self):
        with tempfile.TemporaryDirectory() as directory:
            build = complete_build(Path(directory) / "build", "macos")
            tauri = Path(directory) / "src-tauri"
            stale = tauri / "resources" / "libmpv" / "old.dylib"
            stale.parent.mkdir(parents=True)
            stale.write_bytes(b"old")
            stage.stage(build, "macos", tauri)
            self.assertTrue((tauri / "resources/libmpv-framework/libmpv.2.dylib").is_file())
            self.assertFalse((tauri / "resources/libmpv/libmpv.2.dylib").exists())  # not twice in the app
            self.assertTrue((tauri / "resources/libmpv/NOTICE.txt").is_file())
            self.assertTrue((tauri / "resources/libmpv/licences/mpv/COPYING").is_file())
            self.assertFalse(stale.exists())  # an earlier staging is replaced, not mixed in

    def test_the_bundle_configs_point_at_the_staged_files(self):
        import json
        windows = json.loads((ROOT / "src-tauri/libmpv-windows.json").read_text(encoding="utf-8"))
        macos = json.loads((ROOT / "src-tauri/libmpv-macos.json").read_text(encoding="utf-8"))
        self.assertEqual(windows["bundle"]["resources"], {"resources/libmpv/": "libmpv/"})
        self.assertEqual(macos["bundle"]["macOS"]["frameworks"], ["resources/libmpv-framework/libmpv.2.dylib"])
        # The app looks for libmpv where these put it (src-tauri/src/player.rs).
        player = (ROOT / "src-tauri/src/player.rs").read_text(encoding="utf-8")
        self.assertIn('dir.join("libmpv").join(name)', player)
        self.assertIn('dir.join("../Frameworks").join(name)', player)


if __name__ == "__main__":
    unittest.main()
