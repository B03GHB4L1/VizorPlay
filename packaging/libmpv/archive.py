"""Pack a checked macOS libmpv build for the Homebrew formula, which bundles it in the app it builds.

    python packaging/libmpv/archive.py BUILD_DIR --output vizorplay-VERSION-libmpv-macos-arm64.tar.gz

BUILD_DIR is build.sh's output, the same build the disk images bundle; the same checks run on it
(stage.py, check_lgpl.py, check_options.py). The archive holds one folder, libmpv/, with the library,
its notice, the LGPL text and each library's licence.

Homebrew rewrites the install name of every library it installs unless the name starts with @rpath
and the formula says preserve_rpath. Rewriting it inside VizorPlay.app would break the app's
signature, so the library is given an @rpath name here and signed again (ad hoc).
"""

from __future__ import annotations

import argparse
import gzip
import shutil
import subprocess
import sys
import tarfile
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from stage import LIBRARY, problems  # noqa: E402

DYLIB = LIBRARY["macos"]


def pack(folder: Path, output: Path) -> None:
    """Tar FOLDER as libmpv/, the same bytes each time for the same files."""
    def plain(entry: tarfile.TarInfo) -> tarfile.TarInfo:
        entry.uid = entry.gid = entry.mtime = 0
        entry.uname = entry.gname = ""
        return entry

    output.parent.mkdir(parents=True, exist_ok=True)
    with output.open("wb") as raw, gzip.GzipFile(filename="", fileobj=raw, mode="wb", mtime=0) as zipped, \
            tarfile.open(fileobj=zipped, mode="w") as archive:
        archive.add(folder, arcname="libmpv", recursive=False, filter=plain)
        for path in sorted(folder.rglob("*")):
            archive.add(path, arcname=f"libmpv/{path.relative_to(folder).as_posix()}", recursive=False, filter=plain)


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("build", type=Path)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args(argv)
    missing = problems(args.build, "macos")
    if missing:
        print("This libmpv build cannot be packaged:\n  " + "\n  ".join(missing), file=sys.stderr)
        return 1
    with tempfile.TemporaryDirectory() as directory:
        folder = Path(directory) / "libmpv"
        shutil.copytree(args.build, folder)
        library = folder / DYLIB
        subprocess.run(["install_name_tool", "-id", f"@rpath/{DYLIB}", str(library)], check=True)
        subprocess.run(["codesign", "--force", "--sign", "-", str(library)], check=True)
        for check in ("check_lgpl.py", "check_options.py"):
            subprocess.run([sys.executable, str(HERE / check), str(library)], check=True)
        pack(folder, args.output)
    print(f"{args.output.name}: {args.output.stat().st_size / 1e6:.1f} MB")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
