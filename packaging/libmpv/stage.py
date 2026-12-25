"""Put a checked LGPL libmpv build where the app's bundle configuration expects it.

    python packaging/libmpv/stage.py BUILD_DIR --platform windows|macos

BUILD_DIR is build.sh's output (the libmpv-lgpl-* artifact). The licence check runs again here,
and the build must carry its notice, the LGPL text and a licence for every library in it, so an
app is never packaged with libmpv but without them. It must also take every option the app's player
sets (check_options.py).

- Windows: everything goes to src-tauri/resources/libmpv/, installed beside the app as libmpv\\
  (src-tauri/libmpv-windows.json). The app loads libmpv-2.dll from there.
- macOS: libmpv.2.dylib goes to src-tauri/resources/libmpv-framework/, which the bundle copies to
  Contents/Frameworks (src-tauri/libmpv-macos.json); the notices go to src-tauri/resources/libmpv/,
  copied to Contents/Resources/libmpv.
"""

from __future__ import annotations

import argparse
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
LIBRARY = {"windows": "libmpv-2.dll", "macos": "libmpv.2.dylib"}
NOTICES = ("NOTICE.txt", "LICENSE-LGPL-2.1.txt", "libmpv-build.txt")


def sources() -> list[str]:
    lines = (Path(__file__).parent / "sources.txt").read_text(encoding="utf-8").splitlines()
    return [line.split()[0] for line in lines if line.strip() and not line.lstrip().startswith("#")]


def problems(build: Path, platform: str) -> list[str]:
    """What the build lacks before it may be packaged (empty when it is complete)."""
    found = []
    if not (build / LIBRARY[platform]).is_file():
        found.append(f"{LIBRARY[platform]} is missing")
    found += [f"{name} is missing" for name in NOTICES if not (build / name).is_file()]
    for name in sources():
        folder = build / "licences" / name
        if not folder.is_dir() or not any(folder.iterdir()):
            found.append(f"no licence for {name}")
    if platform == "windows":
        others = [dll for dll in build.glob("*.dll") if dll.name != LIBRARY[platform]]
        listed = [folder for folder in (build / "licences").iterdir() if folder.name not in sources()] \
            if (build / "licences").is_dir() else []
        if others and not listed:
            found.append(f"no licences for the extra DLLs {sorted(dll.name for dll in others)}")
    return found


def stage(build: Path, platform: str, tauri: Path) -> list[Path]:
    """Copy the build into tauri/resources; returns the files placed."""
    resources = tauri / "resources" / "libmpv"
    framework = tauri / "resources" / "libmpv-framework"
    for folder in (resources, framework):
        if folder.exists():
            shutil.rmtree(folder)
    shutil.copytree(build, resources)
    placed = sorted(path for path in resources.rglob("*") if path.is_file())
    if platform == "macos":
        framework.mkdir(parents=True)
        dylib = framework / LIBRARY[platform]
        shutil.move(str(resources / LIBRARY[platform]), dylib)
        placed = sorted(path for path in resources.rglob("*") if path.is_file()) + [dylib]
    return placed


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("build", type=Path)
    parser.add_argument("--platform", choices=sorted(LIBRARY), required=True)
    parser.add_argument("--tauri", type=Path, default=ROOT / "src-tauri")
    args = parser.parse_args(argv)
    missing = problems(args.build, args.platform)
    if missing:
        print("This libmpv build cannot be packaged:\n  " + "\n  ".join(missing), file=sys.stderr)
        return 1
    check = subprocess.run([sys.executable, str(Path(__file__).parent / "check_lgpl.py"),
                            str(args.build / LIBRARY[args.platform])])
    if check.returncode != 0:
        return check.returncode
    options = subprocess.run([sys.executable, str(Path(__file__).parent / "check_options.py"),
                              str(args.build / LIBRARY[args.platform])])
    if options.returncode != 0:
        return options.returncode
    for path in stage(args.build, args.platform, args.tauri):
        print(path.relative_to(args.tauri))
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
