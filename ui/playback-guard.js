// A safety net for videos the player is given straight from disk.
//
// Container and codec checks (app/playback.py) cannot foresee everything a player does with a file that looks
// fine: an MP4 converted from an MKV can still freeze the picture on a Mac, or leave a seek unfinished. So the
// page watches what the player actually does. When the picture stops changing, the clock stops, or a seek never
// completes, `onStall` is called once for that file and the engine converts it (HLS) from then on.

const CHECK_MS = 1000;
const FROZEN_PICTURE = 4;   // seconds of "playing" with no new picture
const STUCK_CLOCK = 6;      // seconds of "playing" with a clock that does not move
const SEEK_NEVER_ENDS = 8;  // seconds spent seeking
// A video converted as it plays (HLS) legitimately waits for its next piece, up to 45 s on the engine's side,
// so it gets more patience before the safest form is tried.
const HLS_PATIENCE = 3;

const pictures = (video, counted) => {
  if (counted !== null) return counted;
  const quality = video.getVideoPlaybackQuality?.();
  if (quality && quality.totalVideoFrames > 0) return quality.totalVideoFrames;
  return video.webkitDecodedFrameCount ?? null;
};

/** Pure decision, so it can be tested: the next counters and whether the video has stalled. */
export const judge = (state, sample) => {
  const next = { ...state };
  if (sample.skip) return { state: { frozen: 0, stuck: 0, seeking: 0 }, stalled: false };
  next.seeking = sample.seeking ? state.seeking + 1 : 0;
  const playing = !sample.seeking && sample.ready;
  next.frozen = playing && sample.pictureDelta === 0 ? state.frozen + 1 : 0;
  next.stuck = playing && sample.clockDelta < 0.2 ? state.stuck + 1 : 0;
  const patience = sample.hls ? HLS_PATIENCE : 1;
  const stalled = next.seeking >= SEEK_NEVER_ENDS * patience || next.frozen >= FROZEN_PICTURE * patience
    || next.stuck >= STUCK_CLOCK * patience;
  return { state: next, stalled };
};

/** Watch `video`. `onStall(url)` runs at most once per url, for files played as they are (/api/media/) and for
 *  files converted as they play (/api/hls/): the engine then picks the next safer form. */
export const watchStalls = (video, onStall) => {
  const handled = new Set();
  let state = { frozen: 0, stuck: 0, seeking: 0 };
  let counted = 0;
  let lastPictures = null;
  let lastTime = video.currentTime;
  let lastSrc = video.currentSrc;
  const tracking = "requestVideoFrameCallback" in video;
  const onFrame = () => { counted += 1; video.requestVideoFrameCallback(onFrame); };
  if (tracking) video.requestVideoFrameCallback(onFrame);

  setInterval(() => {
    const src = video.currentSrc || video.src || "";
    if (src !== lastSrc) { // a new file: start the measurements again
      lastSrc = src;
      state = { frozen: 0, stuck: 0, seeking: 0 };
      lastPictures = null;
    }
    const total = pictures(video, tracking ? counted : null);
    const hls = /\/api\/hls\/[0-9a-f]{32}/.test(src);
    const known = hls || /\/api\/media\/[0-9a-f]{32}/.test(src);
    const skip = !known || handled.has(src) || video.paused || video.ended || document.hidden || !video.src;
    const sample = {
      skip,
      hls,
      seeking: video.seeking,
      ready: video.readyState >= 2,
      // Unknown picture counters never count as frozen.
      pictureDelta: total === null || lastPictures === null ? 1 : total - lastPictures,
      clockDelta: Math.abs(video.currentTime - lastTime),
    };
    lastPictures = total;
    lastTime = video.currentTime;
    const result = judge(state, sample);
    state = result.state;
    if (result.stalled) {
      handled.add(src);
      state = { frozen: 0, stuck: 0, seeking: 0 };
      onStall(src);
    }
  }, CHECK_MS);
};

// ---------------------------------------------------------------------------
// Say what is happening while the picture is not there yet
// ---------------------------------------------------------------------------

const WAIT_DIRECT = 2000;  // ms before "Loading" appears for a file played as it is
const WAIT_HLS = 700;      // ms before the conversion note appears
const STILL_WORKING = 12000;

/** What to tell the viewer, from how long they have waited and how the file is being played. Pure, so it is tested. */
export const progressText = (converted, waitedMs) => {
  if (!converted) return { title: "Loading the video", detail: "Large match files can take a few seconds to open." };
  if (waitedMs < STILL_WORKING) {
    return { title: "Getting your video ready",
      detail: "This format is converted for this player as it plays. The first picture can take a few seconds." };
  }
  return { title: "Still working on it",
    detail: "Jumping far into a long match takes longer. Nothing is wrong: playback starts by itself." };
};

/** A status note over `host` (the box holding the video) whenever the video is waiting for its picture.
 *  Returns { say(title, detail), clear() } for messages the page itself decides, such as "converting". */
export const showProgress = (video, host, isActive = () => true) => {
  const note = document.createElement("div");
  note.className = "play-status";
  note.setAttribute("role", "status");
  note.setAttribute("aria-live", "polite");
  note.hidden = true;
  note.innerHTML = '<span class="play-status-spinner" aria-hidden="true"></span><span><strong></strong><small></small></span>';
  host.appendChild(note);
  const [title, detail] = [note.querySelector("strong"), note.querySelector("small")];
  let timer = null;
  let since = 0;
  let pinned = false; // a message the page set stays until clear()

  const paint = (heading, text) => { title.textContent = heading; detail.textContent = text; note.hidden = false; };
  const converted = () => /\/api\/hls\//.test(video.currentSrc || video.src || "");
  // Not a paused video that is merely idle: only one that should be playing, or is mid-seek.
  const waiting = () => isActive() && !video.ended && Boolean(video.src) && (video.seeking || (!video.paused && video.readyState < 3));
  const refresh = () => {
    if (pinned) return;
    if (!waiting()) { note.hidden = true; return; }
    const text = progressText(converted(), Date.now() - since);
    paint(text.title, text.detail);
  };
  const arm = () => {
    if (pinned || timer !== null) return;
    since = Date.now();
    timer = setInterval(refresh, 1000);
    setTimeout(refresh, converted() ? WAIT_HLS : WAIT_DIRECT);
  };
  const disarm = () => {
    if (timer !== null) clearInterval(timer);
    timer = null;
    if (!pinned) note.hidden = true;
  };
  ["loadstart", "waiting", "seeking", "stalled"].forEach((name) => video.addEventListener(name, arm));
  ["playing", "canplay", "seeked", "emptied", "error", "ended"].forEach((name) => video.addEventListener(name, () => {
    if (!waiting()) disarm();
  }));
  return {
    say(heading, text) { pinned = true; paint(heading, text); },
    clear() { pinned = false; disarm(); },
  };
};
