"""Which ffmpeg makes a test's sample video.

Normally the one under test. VizorPlay's own Intel Mac build (packaging/ffmpeg) has no MP3 or HEVC software
encoder, because the app only ever reads those, so its CI job names another ffmpeg in VIZORPLAY_SAMPLE_FFMPEG
to make those samples. The build under test still has to read them."""
import os

READ_ONLY_IN_THE_APP = {"libx265", "libmp3lame", "mp3"}


def sample_ffmpeg(tested: str, arguments) -> str:
    other = os.environ.get("VIZORPLAY_SAMPLE_FFMPEG")
    return other if other and READ_ONLY_IN_THE_APP & set(arguments) else tested
