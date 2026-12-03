"""Change VizorPlay's version everywhere it is written down.

    python packaging/set_version.py 1.0.1

The version in src-tauri/tauri.conf.json is the current one. Each file below names that version for the
app itself, its installers, its update feed or its release checks; every copy is replaced. Lines about the
PolyForm Strict License 1.0.0 are left alone, and so is the 0.9.0 predecessor used by the upgrade tests.
Afterwards, move docs/release-notes/next.md to v<version>.md and fill in X.Y.Z, and add the new version's
entry to the README's version history (its older headings are left as they are).
"""
from __future__ import annotations

import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
FILES = (
    "src-tauri/tauri.conf.json",
    "src-tauri/Cargo.toml",
    "src-tauri/Cargo.lock",
    "package.json",
    "package-lock.json",
    "packaging/update_check.py",
    "packaging/clipmaker_api_server.py",
    "packaging/release_candidate.py",
    "packaging/macos/make_dmg.py",
    ".github/workflows/e2e.yml",
    ".github/workflows/release.yml",
    "ui/index.html",
    "ui/filters.html",
    "ui/analysis.html",
    "ui/annotate.html",
    "ui/code.html",
    "tests/native_smoke.py",
    "tests/homebrew_upgrade.py",
    "tests/test_ui.py",
    "tests/test_e2e_contracts.py",
    "tests/test_release_candidate.py",
    "README.md",
    "site/index.html",
    "docs/INSTALLATION.md",
    "docs/RELEASES.md",
)
# Licence lines, and the README's version history headings: each names the release it describes.
KEEP = re.compile(r"License 1\.0\.0|Strict 1\.0\.0|PolyForm|^### VizorPlay \d")
VERSION = re.compile(r"^\d+\.\d+\.\d+$")


def current() -> str:
    return json.loads((ROOT / "src-tauri/tauri.conf.json").read_text(encoding="utf-8"))["version"]


def replace_in(text: str, old: str, new: str, path: str) -> str:
    if path.endswith(("Cargo.lock", "package-lock.json")):
        # Only VizorPlay's own entry, never a dependency that happens to share the number.
        if path.endswith("Cargo.lock"):
            return re.sub(rf'(name = "vizorplay"\nversion = "){re.escape(old)}"', rf'\g<1>{new}"', text)
        data = json.loads(text)
        data["version"] = new
        if "" in data.get("packages", {}):
            data["packages"][""]["version"] = new
        return json.dumps(data, indent=2, ensure_ascii=False) + "\n"
    pattern = re.compile(rf"(?<![\d.]){re.escape(old)}(?![\d])")
    return "".join(line if KEEP.search(line) else pattern.sub(new, line) for line in text.splitlines(keepends=True))


def main(argv: list[str]) -> int:
    if len(argv) != 1 or not VERSION.match(argv[0]):
        print(__doc__)
        return 2
    old, new = current(), argv[0]
    if tuple(map(int, new.split("."))) <= tuple(map(int, old.split("."))):
        print(f"{new} is not newer than {old}: installed copies would not see it as an update.")
        return 1
    import os
    import tempfile

    for name in FILES:
        path = ROOT / name
        if not path.is_file():
            print(f"Warning: {name} is missing and was skipped.", file=sys.stderr)
            continue
        raw = path.read_bytes()
        newline = "\r\n" if b"\r\n" in raw else "\n"
        text = raw.decode("utf-8").replace("\r\n", "\n")
        changed = replace_in(text, old, new, name)
        if changed != text:
            fd, tmp_name = tempfile.mkstemp(prefix=".ver-", suffix=".tmp", dir=str(path.parent))
            try:
                with os.fdopen(fd, "wb") as handle:
                    handle.write(changed.replace("\n", newline).encode("utf-8"))
                    handle.flush()
                    os.fsync(handle.fileno())
                os.replace(tmp_name, path)
            except Exception:
                try:
                    os.unlink(tmp_name)
                except OSError:
                    pass
                raise
            print(f"{name}: {old} -> {new}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
