"""Every libmpv PoC command the app registers is allowed for its windows.

Tauri refuses a command the page calls unless build.rs lists it and a capability grants it
("Command ... not allowed by ACL"). The app still builds, so only a test catches the gap.
"""

import json
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TAURI = ROOT / "src-tauri"


def registered_poc_commands() -> set[str]:
    lib = (TAURI / "src" / "lib.rs").read_text(encoding="utf-8")
    return set(re.findall(r"mpv_poc::(mpv_\w+),", lib))


class PocPermissionsTest(unittest.TestCase):
    def test_commands_are_registered(self):
        self.assertIn("mpv_open_report", registered_poc_commands())

    def test_build_manifest_lists_every_command(self):
        build = (TAURI / "build.rs").read_text(encoding="utf-8")
        listed = set(re.findall(r'"(mpv_\w+)"', build))
        self.assertEqual(registered_poc_commands() - listed, set())

    def test_default_capability_allows_every_command(self):
        cap = json.loads((TAURI / "capabilities" / "default.json").read_text(encoding="utf-8"))
        allowed = {p for p in cap["permissions"] if isinstance(p, str)}
        missing = {c for c in registered_poc_commands() if "allow-" + c.replace("_", "-") not in allowed}
        self.assertEqual(missing, set())

    def test_page_calls_only_registered_commands(self):
        page = (ROOT / "ui" / "mpv-poc.js").read_text(encoding="utf-8")
        called = set(re.findall(r'invoke\("(mpv_\w+)"', page))
        self.assertEqual(called - registered_poc_commands(), set())


if __name__ == "__main__":
    unittest.main()
