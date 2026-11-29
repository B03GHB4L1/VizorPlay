**VizorPlay X.Y.Z plays any video on a Mac straight away, runs more smoothly on lighter Macs, and adds animations and freeze-frame glides to Annotate.** Already on 1.0? Click **Update and restart** at the bottom of the app.

[User manual (PDF)](https://b03ghb4l1.github.io/VizorPlay/VizorPlay-User-Manual.pdf) · [Install help](https://github.com/B03GHB4L1/VizorPlay#install) · [Report a problem](https://github.com/B03GHB4L1/VizorPlay/issues)

## Download

| Your computer | Download | Needs |
|---|---|---|
| Windows 10 or 11 (64-bit) | [`VizorPlay_X.Y.Z_x64-setup.exe`](https://github.com/B03GHB4L1/VizorPlay/releases/download/vX.Y.Z/VizorPlay_X.Y.Z_x64-setup.exe) | – |
| Mac with an Apple chip (M1 to M4) | [`VizorPlay_X.Y.Z_aarch64.dmg`](https://github.com/B03GHB4L1/VizorPlay/releases/download/vX.Y.Z/VizorPlay_X.Y.Z_aarch64.dmg) | macOS 14 or newer |
| Mac with an Intel chip | [`VizorPlay_X.Y.Z_x64.dmg`](https://github.com/B03GHB4L1/VizorPlay/releases/download/vX.Y.Z/VizorPlay_X.Y.Z_x64.dmg) | macOS 12 or newer |
| Ubuntu 22.04+, Debian, Linux Mint (64-bit) | [`VizorPlay_X.Y.Z_amd64.deb`](https://github.com/B03GHB4L1/VizorPlay/releases/download/vX.Y.Z/VizorPlay_X.Y.Z_amd64.deb) | – |

**Homebrew (Mac):** `brew update && brew upgrade vizorplay`
**WinGet (Windows):** `winget upgrade --id B4L1.VizorPlay -e`

> [!IMPORTANT]
> **New to VizorPlay on a Mac?** The first launch needs **Open Anyway** in System Settings → Privacy & Security (macOS 15 or newer). On macOS 14 or older, Control-click the app and choose **Open**. The [install guide](https://github.com/B03GHB4L1/VizorPlay#mac) has the details. Updating from inside the app may ask you to do this once more.

## What's new

### Mac: any video plays straight away
- MKV, TS, AVI, WebM, and videos with AC-3 or DTS sound now play as soon as you open them. Before, you had to make a clip first.
- HEVC from MKV and MP4 plays without being re-encoded. Other formats are converted while they play, and seeking works straight away.
- Sound that the Mac can't play is converted, so no video plays silent.

### Smoother on lighter Macs
- The event table now draws only the rows on screen. A full match used to take 1 to 3 seconds to open, and now opens almost instantly.
- VizorPlay notices when the computer is struggling and turns off heavy effects (frosted glass and the moving football). Faster computers keep everything.
- **Ctrl+Shift+P** (Cmd+Shift+P on a Mac) opens a performance report. There you can force effects to Full or Reduced, or copy the report into a bug report.

### Annotate
- **Freeze-frame glides:** on a freeze, drag a marker, ring, spotlight or text to show where a player should have been. It glides there and leaves a trail behind it.
- **Animations panel:** drawings can pop, draw, fade, grow or slide in, fade, shrink or slide out, and pulse, blink or bounce in a loop. One choice applies to everything you've selected.
- **Vignette** (I) darkens everything around one player so the eye goes straight to them. **Magnifier** (E) shows one player larger and can follow them.
- Lines, freehand, zones and shapes can be drawn on a board frame.
- Once the pitch is marked, text, lines, freehand, zones and shapes lie flat on the grass in perspective.

## Fixes
- **Exports from MKV files could be silent** even though the video played with sound in the app. Exports now use the same sound track as the player.
- **IPTV-style `.ts` recordings on a Mac** played only their first few seconds. They now play to the end.
- **Live recordings on Windows** could lose the last 2 seconds at every stream drop and at the end of the recording.
- Annotate: shape rotation, selecting several items on the timeline, measurements that follow tracked players, and the minimap's home and away colours.

<details>
<summary><b>Other files on this page (you don't need these)</b></summary>

| File | What it's for |
|---|---|
| `SHA256SUMS` | Checksums to confirm your download is intact: `sha256sum --check SHA256SUMS` |
| `latest.json` | Tells installed copies of VizorPlay that an update is available |
| `vizorplay.rb` | The Homebrew formula |
| `B4L1.VizorPlay*.yaml` | The WinGet manifest |
| `vizorplay-X.Y.Z-source.tar.gz` | The exact source these installers were built from |
| `receipt-*.json`, `candidate-manifest.json` | Test receipts that tie each installer to the checks it passed |
| `INSTALL.md` | Short install notes |

</details>
