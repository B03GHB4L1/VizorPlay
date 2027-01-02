"""Put the Intel Mac ffmpeg built by build.sh where the engine is frozen from.

    python stage_ffmpeg.py BUILD_DIR

It replaces the program inside the installed imageio-ffmpeg package, which the engine finds and
PyInstaller bundles, and adds its build note and every library's licence beside it.
"""
import shutil
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import check_ffmpeg  # noqa: E402


def stage(build: Path, binaries: Path, name: str) -> Path:
    check_ffmpeg.check(build / "ffmpeg")
    target = binaries / name
    if not target.is_file():
        raise SystemExit(f"imageio-ffmpeg has no {name} to replace; was the package updated?")
    licences = sorted(path.name for path in (build / "licences").iterdir() if any(path.iterdir()))
    sources = [line.split()[0] for line in (Path(__file__).parent / "sources.txt").read_text(encoding="utf-8").splitlines()
               if line.strip() and not line.startswith("#")]
    if licences != sorted(sources):
        raise SystemExit(f"Licences for {licences}, expected {sorted(sources)}")
    shutil.copyfile(build / "ffmpeg", target)
    target.chmod(0o755)
    shutil.copyfile(build / "ffmpeg-build.txt", binaries / "ffmpeg-build.txt")
    shutil.copytree(build / "licences", binaries / "licences", dirs_exist_ok=True)
    return target


if __name__ == "__main__":
    import imageio_ffmpeg
    from imageio_ffmpeg._definitions import FNAME_PER_PLATFORM
    program = stage(Path(sys.argv[1]), Path(imageio_ffmpeg.__file__).parent / "binaries", FNAME_PER_PLATFORM["macos-x86_64"])
    if Path(imageio_ffmpeg.get_ffmpeg_exe()).resolve() != program.resolve():
        raise SystemExit(f"The engine would use {imageio_ffmpeg.get_ffmpeg_exe()}, not {program}")
    print(f"staged {program}")
