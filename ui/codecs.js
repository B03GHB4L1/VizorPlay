// What this computer's video player can decode, asked once per page and told to the engine
// (/api/playback/support). Windows and Linux then convert, as the Mac does, a video whose picture
// or sound the player lacks (HEVC without Microsoft's extension, AC-3 sound in WebView2, H.264 on
// a Linux without GStreamer's codecs). When even H.264 or AAC is missing nothing can play, so
// every page says what to install instead of showing a blank player.

const TYPES = {
  h264: 'video/mp4; codecs="avc1.640028"',
  hevc: 'video/mp4; codecs="hvc1.1.6.L120.90"',
  vp9: 'video/mp4; codecs="vp09.00.10.08"',
  av1: 'video/mp4; codecs="av01.0.05M.08"',
  vp8: 'video/webm; codecs="vp8"',
  mpeg2: 'video/mp4; codecs="mp4v.61"', // MPEG-2 video (broadcast recordings)
  mpeg4: 'video/mp4; codecs="mp4v.20.8"', // MPEG-4 Part 2 (older cameras, DivX/Xvid)
  wmv: "video/x-ms-wmv",
  aac: 'audio/mp4; codecs="mp4a.40.2"',
  mp3: "audio/mpeg",
  ac3: 'audio/mp4; codecs="ac-3"',
  eac3: 'audio/mp4; codecs="ec-3"',
  opus: 'audio/mp4; codecs="opus"',
  flac: 'audio/mp4; codecs="flac"',
  hls: "application/vnd.apple.mpegurl",
};

/** {h264: true, hevc: false, ...} from the player's own answers ("probably"/"maybe" count as yes). */
export const detect = (video = document.createElement("video")) =>
  Object.fromEntries(Object.entries(TYPES).map(([key, type]) => [key, Boolean(video.canPlayType?.(type))]));

const system = () => {
  const platform = navigator.userAgentData?.platform || navigator.platform || "";
  return /Win/i.test(platform) ? "windows" : /Mac/i.test(platform) ? "mac" : "linux";
};

/** What to install when the player cannot decode H.264 or AAC; "" when it can. */
export const missingAdvice = (support, os = system()) => {
  const missing = [!support.h264 && "H.264 video", !support.aac && "AAC sound"].filter(Boolean);
  if (!missing.length) return "";
  const what = `This computer's video player cannot play ${missing.join(" or ")}, so match videos and clips will not show.`;
  if (os === "windows") {
    return `${what} On Windows N or KN, install the Media Feature Pack (Settings, Apps, Optional features, Add a feature), then restart VizorPlay.`;
  }
  if (os === "mac") return `${what} Update macOS, then restart VizorPlay.`;
  return `${what} Install your system's GStreamer codecs, then restart VizorPlay. Debian or Ubuntu: sudo apt install gstreamer1.0-libav gstreamer1.0-plugins-good gstreamer1.0-plugins-bad. Fedora: sudo dnf install gstreamer1-plugin-libav gstreamer1-plugins-good gstreamer1-plugins-bad-free gstreamer1-plugin-openh264. Arch: sudo pacman -S gst-libav gst-plugins-good gst-plugins-bad.`;
};

export const showAdvice = (text) => {
  if (!text || document.querySelector("[data-codec-advice]")) return;
  const bar = document.createElement("div");
  bar.className = "codec-advice";
  bar.setAttribute("role", "alert");
  bar.dataset.codecAdvice = "";
  const message = document.createElement("p");
  message.textContent = text;
  const close = document.createElement("button");
  close.type = "button";
  close.textContent = "Hide";
  close.addEventListener("click", () => bar.remove());
  bar.append(message, close);
  document.body.prepend(bar);
};

let reported = null;
/** Ask the player once and tell the engine; resolves when the engine has the answer (or could not be reached).
 * With the app's own player (ui/player.js) every video opens as it is: the engine converts nothing. */
export const report = () => {
  if (!reported) {
    reported = import("./player.js?v=1")
      .then((module) => module.nativePlayer())
      .catch(() => ({ available: false }))
      .then((status) => {
        const support = { ...detect(), native: Boolean(status.available) };
        const advise = () => showAdvice(support.native ? "" : missingAdvice(support));
        if (document.body) advise();
        else document.addEventListener("DOMContentLoaded", advise, { once: true });
        return fetch("/api/playback/support", {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(support),
        }).catch(() => {}).then(() => support);
      });
  }
  return reported;
};
