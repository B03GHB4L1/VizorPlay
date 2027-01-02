# -*- mode: python ; coding: utf-8 -*-

import sys
from pathlib import Path
from PyInstaller.utils.hooks import collect_all

ROOT = Path(SPECPATH).parents[1]

# Stops here if the ffmpeg program about to be bundled may not be redistributed.
sys.path.insert(0, str(ROOT / "packaging" / "ffmpeg"))
import check_ffmpeg
import imageio_ffmpeg
check_ffmpeg.check(imageio_ffmpeg.get_ffmpeg_exe())

datas = [(str(ROOT / "app"), "app"), (str(ROOT / "ui"), "ui")]
binaries = []
hiddenimports = [
    "clipmaker_core",
    "video_encoder",
    "gif_export",
    "cover_boxes",
    "reel_effects",
    "browser_capture",
    "scoresway_scraper",
    "whoscored_scraper",
    "xg_model",
    "team_names",
    "analysis_core",
    "analysis_core.frames",
    "analysis_core.registry",
    "analysis_core.common",
    "analysis_core.project",
    "analysis_core.shot_map",
    "analysis_core.video",
    "analysis_core.views",
    "analysis_core.event_maps",
    "analysis_core.pressing",
    "analysis_core.build_up",
    "analysis_core.comparison",
    "analysis_core.comparison_helpers",
    "analysis_core.st_shim",
    "analysis_core.plotly_theme",
    "analysis_core.tactical",
    "analysis_core.tactical_page",
    "analysis_core.tactical_fast",
    "process_owner",
    "update_check",
    "user_folders",
    "telestration.annotations",
    "telestration.clips",
    "telestration.timeline",
    "telestration.segments",
    "telestration.tracker",
    "telestration.camera",
    "coding",
    "coding.store",
    "coding.to_events",
    "coding.templates",
    "live",
    "playback",
    "live.recorder",
    "live.devices",
    "cv2",
    "tkinter",
    "tkinter.filedialog",
]
for package in ("imageio_ffmpeg",):
    package_datas, package_binaries, package_hidden = collect_all(package)
    datas += package_datas
    binaries += package_binaries
    hiddenimports += package_hidden

a = Analysis(
    [str(ROOT / "packaging" / "clipmaker_api_server.py")],
    pathex=[str(ROOT), str(ROOT / "app"), str(ROOT / "packaging")],
    binaries=binaries,
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=[
        "IPython",
        "jupyter",
        "langchain",
        "lxml",
        "matplotlib",
        "nbformat",
        "notebook",
        "pytest",
        "scipy",
        "sklearn",
        "playwright",
        "PIL",
        "imageio",
        "moviepy",
        "pyarrow",
        "streamlit",
        "sympy",
        "tensorflow",
        "torch",
        "zmq",
    ],
    noarchive=False,
)
pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name="vizorplay-engine",
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=True,
    console=True,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
)

coll = COLLECT(
    exe,
    a.binaries,
    a.datas,
    strip=False,
    upx=True,
    upx_exclude=[],
    name="vizorplay-engine",
)
