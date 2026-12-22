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


spec_archive = importlib.util.spec_from_file_location("archive", ROOT / "packaging/libmpv/archive.py")
archive = importlib.util.module_from_spec(spec_archive)
spec_archive.loader.exec_module(archive)


class HomebrewArchiveTests(unittest.TestCase):
    """packaging/libmpv/archive.py: the same build, packed for the formula."""

    def test_the_library_is_renamed_signed_checked_and_packed_with_its_notices(self):
        import tarfile
        from unittest.mock import patch
        with tempfile.TemporaryDirectory() as directory:
            build = Path(directory) / "build"
            complete_build(build, "macos")
            outputs = [Path(directory) / name for name in ("a.tar.gz", "b.tar.gz")]
            with patch.object(archive.subprocess, "run") as run:
                for output in outputs:
                    self.assertEqual(archive.main([str(build), "--output", str(output)]), 0)
            steps = [" ".join(map(str, call.args[0])) for call in run.call_args_list[:4]]
            for step, words in zip(steps, ("-id @rpath/libmpv.2.dylib", "codesign --force --sign -", "check_lgpl.py", "check_options.py")):
                self.assertIn(words, step)
            self.assertTrue(all(call.kwargs["check"] for call in run.call_args_list))
            self.assertEqual(*[output.read_bytes() for output in outputs])
            with tarfile.open(outputs[0]) as packed:
                names = packed.getnames()
            self.assertEqual({name.split("/")[0] for name in names}, {"libmpv"})  # Homebrew enters the one folder
            for name in ("libmpv.2.dylib", *stage.NOTICES):
                self.assertIn(f"libmpv/{name}", names)

    def test_a_build_without_its_notices_is_not_packed(self):
        with tempfile.TemporaryDirectory() as directory:
            build = Path(directory) / "build"
            complete_build(build, "macos")
            (build / "NOTICE.txt").unlink()
            output = Path(directory) / "a.tar.gz"
            self.assertEqual(archive.main([str(build), "--output", str(output)]), 1)
            self.assertFalse(output.exists())

if __name__ == "__main__":
    unittest.main()


spec_options = importlib.util.spec_from_file_location("check_options", ROOT / "packaging/libmpv/check_options.py")
check_options = importlib.util.module_from_spec(spec_options)
spec_options.loader.exec_module(check_options)


class PlayerOptionTests(unittest.TestCase):
    def test_every_option_the_player_needs_is_read_from_player_rs(self):
        options = dict(check_options.player_options((ROOT / "src-tauri/src/player.rs").read_text(encoding="utf-8")))
        self.assertEqual(options["keep-open"], "yes")
        self.assertEqual(options["hr-seek"], "yes")
        # osc belongs to mpv's scripting, which the LGPL build leaves out: requiring it stopped the
        # player from starting in the packaged app (December 2026).
        self.assertNotIn("osc", options)

    def test_a_miscounted_list_is_refused(self):
        source = 'const PLAYER_OPTIONS: [(&str, &str); 2] = [\n    ("idle", "yes"),\n];'
        with self.assertRaises(ValueError):
            check_options.player_options(source)

    def test_staging_checks_the_options(self):
        self.assertIn("check_options.py", (ROOT / "packaging/libmpv/stage.py").read_text(encoding="utf-8"))
