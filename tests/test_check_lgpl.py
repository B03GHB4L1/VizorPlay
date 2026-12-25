"""The LGPL check refuses GPL, version 3 and non-free builds of FFmpeg and mpv."""

import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "packaging" / "libmpv"))
import check_lgpl  # noqa: E402

LGPL_CONFIG = "#define CONFIG_GPL 0\n#define CONFIG_GPLV3 0\n#define CONFIG_NONFREE 0\n#define CONFIG_VERSION3 0\n"


class FfmpegConfigTest(unittest.TestCase):
    def test_lgpl_configuration_passes(self):
        self.assertEqual(check_lgpl.ffmpeg_config_problems(LGPL_CONFIG), [])

    def test_gpl_or_nonfree_fails(self):
        gpl = LGPL_CONFIG.replace("CONFIG_GPL 0", "CONFIG_GPL 1").replace("CONFIG_NONFREE 0", "CONFIG_NONFREE 1")
        self.assertEqual(check_lgpl.ffmpeg_config_problems(gpl), ["CONFIG_GPL is 1", "CONFIG_NONFREE is 1"])

    def test_missing_switch_fails(self):
        self.assertEqual(
            check_lgpl.ffmpeg_config_problems(LGPL_CONFIG.replace("#define CONFIG_VERSION3 0\n", "")),
            ["CONFIG_VERSION3 missing from config.h"],
        )


class FfmpegLicenceTextTest(unittest.TestCase):
    def test_reads_licence_strings_from_library_files(self):
        tmp = ROOT / "tests" / "_lgpl_tmp.bin"
        tmp.write_bytes(b"\0libavcodec license: LGPL version 2.1 or later\0libswscale license: GPL version 2 or later\0")
        try:
            found = check_lgpl.ffmpeg_licences([tmp])
        finally:
            tmp.unlink()
        self.assertEqual(found, {"avcodec": {"LGPL version 2.1 or later"}, "swscale": {"GPL version 2 or later"}})
        self.assertEqual(check_lgpl.ffmpeg_problems(found), ["libswscale: GPL version 2 or later"])

    def test_no_licence_text_is_not_a_failure(self):
        self.assertEqual(check_lgpl.ffmpeg_problems({}), [])


if __name__ == "__main__":
    unittest.main()
