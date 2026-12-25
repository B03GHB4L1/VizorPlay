"""Render the Homebrew formula after a release tag has been published."""

from __future__ import annotations

import argparse
import re
from pathlib import Path
from urllib.parse import urlparse


# Homebrew's block for each Mac, and the name of the libmpv archive for it (packaging/libmpv/archive.py).
MACS = {"arm64": "on_arm", "x64": "on_intel"}


def libmpv_resource(version: str, builds: dict[str, tuple[str, str | None]]) -> str:
    """The formula's libmpv download for each Mac in BUILDS ({"arm64": (sha256, url or None)})."""
    lines = []
    for arch, (sha256, url) in builds.items():
        url = url or (f"https://github.com/B03GHB4L1/VizorPlay/releases/download/v{version}/"
                      f"vizorplay-{version}-libmpv-macos-{arch}.tar.gz")
        lines += [f"    {MACS[arch]} do", '      resource "libmpv" do', f'        url "{url}"',
                  f'        sha256 "{sha256.lower()}"', "      end", "    end"]
    return "\n".join(["", "  on_macos do", *lines, "  end"])


def safe_url(url: str) -> bool:
    return urlparse(url).scheme in {"file", "https"} and not any(char in url for char in ('"', "\n", "\r", "\\", "#{"))


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--version", required=True)
    parser.add_argument("--sha256", required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--source-url", help="Override the archive URL for a local installation test")
    parser.add_argument("--libmpv-arm64-sha256", required=True, help="The Apple Silicon libmpv archive's checksum")
    parser.add_argument("--libmpv-arm64-url", help="Override its URL (default: this version's release)")
    parser.add_argument("--libmpv-x64-sha256", help="The Intel one; without it, Intel Macs play with the web view's player")
    parser.add_argument("--libmpv-x64-url", help="Override its URL (default: this version's release)")
    args = parser.parse_args()
    version = args.version.lstrip("v")
    if not re.fullmatch(r"[0-9]+(?:\.[0-9]+){1,3}", version):
        parser.error("version must contain two to four numeric components")
    for checksum in (args.sha256, args.libmpv_arm64_sha256, args.libmpv_x64_sha256):
        if checksum is not None and not re.fullmatch(r"[0-9a-fA-F]{64}", checksum):
            parser.error("SHA-256 must contain exactly 64 hexadecimal characters")
    for url in (args.source_url, args.libmpv_arm64_url, args.libmpv_x64_url):
        if url and not safe_url(url):
            parser.error("URLs must be HTTPS or file URLs without Ruby string escapes")
    if args.libmpv_x64_url and not args.libmpv_x64_sha256:
        parser.error("--libmpv-x64-url needs --libmpv-x64-sha256")

    template = Path(__file__).with_name("homebrew") / "vizorplay.rb.in"
    rendered = template.read_text(encoding="utf-8")
    rendered = rendered.replace("@VERSION@", args.version.lstrip("v"))
    rendered = rendered.replace("@SHA256@", args.sha256.lower())
    if args.source_url:
        rendered = rendered.replace(
            f'https://github.com/B03GHB4L1/VizorPlay/archive/refs/tags/v{args.version.lstrip("v")}.tar.gz',
            args.source_url,
        )
        rendered = rendered.replace('  sha256 "', f'  version "{version}"\n  sha256 "', 1)
    builds = {"arm64": (args.libmpv_arm64_sha256, args.libmpv_arm64_url)}
    if args.libmpv_x64_sha256:
        builds["x64"] = (args.libmpv_x64_sha256, args.libmpv_x64_url)
    rendered = rendered.replace("@LIBMPV@", libmpv_resource(version, builds))
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(rendered, encoding="utf-8")


if __name__ == "__main__":
    main()
