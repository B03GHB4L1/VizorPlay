"""Every place that names VizorPlay's version agrees with src-tauri/tauri.conf.json."""
import json
import re
import unittest
from pathlib import Path

from packaging import set_version

ROOT = Path(__file__).resolve().parents[1]


class VersionTests(unittest.TestCase):
    def test_app_installers_feed_and_checks_name_one_version(self):
        version = set_version.current()
        self.assertEqual(json.loads((ROOT / "package.json").read_text(encoding="utf-8"))["version"], version)
        self.assertIn(f'version = "{version}"', (ROOT / "src-tauri/Cargo.toml").read_text(encoding="utf-8"))
        self.assertIn(f'CURRENT_VERSION = "{version}"', (ROOT / "packaging/update_check.py").read_text(encoding="utf-8"))
        self.assertIn(f'"version": "{version}"', (ROOT / "packaging/clipmaker_api_server.py").read_text(encoding="utf-8"))
        self.assertIn(f"refs/tags/v{version}'", (ROOT / ".github/workflows/release.yml").read_text(encoding="utf-8"))
        for page in ("index", "filters", "analysis", "annotate", "code"):
            self.assertIn(f"<span>Version {version}</span>", (ROOT / f"ui/{page}.html").read_text(encoding="utf-8"), page)
        notes = ROOT / "docs/release-notes" / f"v{version}.md"
        self.assertTrue(notes.is_file(), f"{notes.name} is missing")

    def test_no_build_or_check_file_still_names_an_older_version(self):
        version = tuple(map(int, set_version.current().split(".")))
        builds = [name for name in set_version.FILES if not name.endswith((".md", ".html", "-lock.json", "Cargo.lock"))]
        for name in builds:
            path = ROOT / name
            if not path.is_file():
                continue
            for line in path.read_text(encoding="utf-8").splitlines():
                if set_version.KEEP.search(line):
                    continue
                for found in re.findall(r"(?<![\d.])(1\.\d+\.\d+)(?![\d])", line):
                    with self.subTest(file=name, line=line.strip()[:80]):
                        self.assertGreaterEqual(tuple(map(int, found.split("."))), version)

    def test_the_rust_lockfile_names_this_version_for_the_app_itself(self):
        # Dependencies in the lockfile have their own numbers; only VizorPlay's entry follows the release.
        lock = ROOT / "src-tauri/Cargo.lock"
        if lock.is_file():
            found = re.search(r'name = "vizorplay"\r?\nversion = "([^"]+)"', lock.read_text(encoding="utf-8"))
            self.assertEqual(found.group(1), set_version.current())

    def test_the_website_download_buttons_name_this_version(self):
        site = (ROOT / "site/index.html").read_text(encoding="utf-8")
        files = re.findall(r"releases/download/v([\d.]+)/", site)
        self.assertTrue(files)
        self.assertEqual(set(files), {set_version.current()})

    def test_only_a_newer_version_is_accepted(self):
        current = set_version.current()
        self.assertEqual(set_version.main([current]), 1)
        self.assertEqual(set_version.main(["not-a-version"]), 2)

    def test_licence_lines_and_dependencies_are_left_alone(self):
        text = 'version = "1.0.0"\nLicense: PolyForm Strict 1.0.0\nother = "11.0.0"\n'
        self.assertEqual(set_version.replace_in(text, "1.0.0", "1.0.1", "x.toml"),
                         'version = "1.0.1"\nLicense: PolyForm Strict 1.0.0\nother = "11.0.0"\n')

    def test_the_readme_history_keeps_each_release_heading(self):
        text = "Download `VizorPlay_1.0.1_x64-setup.exe`\n### VizorPlay 1.0.1\n- Mac playback\n"
        self.assertEqual(set_version.replace_in(text, "1.0.1", "1.0.2", "README.md"),
                         "Download `VizorPlay_1.0.2_x64-setup.exe`\n### VizorPlay 1.0.1\n- Mac playback\n")


if __name__ == "__main__":
    unittest.main()
