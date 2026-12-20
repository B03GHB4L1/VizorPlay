"""Check downloaded test videos against the SHA-256 sums the video job recorded.

    python tests/check_video_sums.py SUMS_FILE VIDEO_DIR

SUMS_FILE has lines "<sha256>  <file name>". Exits 1, naming each problem, if a file is
missing, has the wrong checksum, or VIDEO_DIR holds a file the sums do not list. A download
that stops partway can otherwise leave a short file that still opens, and the benchmark then
reports seeks past its end as landing at the end of the file.
"""

import hashlib
import sys
from pathlib import Path


def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def problems(sums_text: str, video_dir: Path) -> list[str]:
    expected = {}
    for line in sums_text.splitlines():
        if line.strip():
            digest, name = line.split(None, 1)
            expected[name.strip().lstrip("*")] = digest.lower()
    if not expected:
        return ["the sums file lists no videos"]
    found = {p.name for p in video_dir.iterdir() if p.is_file()} if video_dir.is_dir() else set()
    out = []
    for name, digest in sorted(expected.items()):
        path = video_dir / name
        if name not in found:
            out.append(f"{name}: missing")
        elif sha256(path) != digest:
            out.append(f"{name}: checksum does not match ({path.stat().st_size} bytes)")
    out += [f"{name}: not in the sums file" for name in sorted(found - set(expected))]
    return out


def main(argv: list[str]) -> int:
    if len(argv) != 3:
        print(__doc__)
        return 2
    found = problems(Path(argv[1]).read_text(encoding="utf-8"), Path(argv[2]))
    for p in found:
        print(f"check_video_sums: {p}")
    if not found:
        print("check_video_sums: all videos complete")
    return 1 if found else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
