"""Fail if the ffmpeg program about to be packaged may not be redistributed.

    python check_ffmpeg.py [FFMPEG_FILE]    (default: the one imageio-ffmpeg supplies)

FFmpeg writes its licence and its configure options into the program. A build made with
--enable-nonfree says "nonfree and unredistributable": no notice makes that one legal to ship.
The text is read from the file, so any system's build can be checked anywhere. The engine's
PyInstaller spec runs this check, so a build like that cannot reach an installer.
"""
import re
import sys
from pathlib import Path

LICENCE = re.compile(rb"lib(?:avcodec|avutil|avformat|avfilter) license: ([ -~]+)")


def problems(data: bytes) -> list[str]:
    licences = sorted({found.decode() for found in LICENCE.findall(data)})
    found = [f"its licence is '{text}'" for text in licences if not re.match(r"L?GPL version ", text)]
    if b"--enable-nonfree" in data:
        found.append("it was built with --enable-nonfree")
    if not licences:
        found.append("it does not state a licence")
    return found


def check(path) -> None:
    found = problems(Path(path).read_bytes())
    if found:
        raise SystemExit(f"{Path(path).name} may not be redistributed: {'; '.join(found)}")
    print(f"check_ffmpeg: {Path(path).name} may be redistributed under the GPL or LGPL")


if __name__ == "__main__":
    if len(sys.argv) > 1:
        check(sys.argv[1])
    else:
        import imageio_ffmpeg
        check(imageio_ffmpeg.get_ffmpeg_exe())
