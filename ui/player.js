// The app's own video player (libmpv, src-tauri/src/player.rs) on Windows and macOS, behind the
// <video> element's own interface. createPlayer(video) keeps the element in the page as the
// placeholder the picture is drawn over, and points its media properties, methods and events at
// libmpv, so screen code that reads video.currentTime or listens for "timeupdate" is unchanged.
//
// Linux keeps the web view's <video>: createPlayer returns the element as it is. Where libmpv
// should work but cannot start, a message says so and the element plays as before.
//
// One native player per window, shown for one element at a time.

const core = () => window.__TAURI__?.core;
const call = (command, args) => core().invoke(command, args);

// The window's player, opened once per page. Events go to the element it is bound to.
let opened = null;
let bound = null;
// Linux has no app player (src-tauri/src/player.rs), so its pages do not ask.
const linux = () => /Linux/.test(navigator.userAgent) && !/Android/.test(navigator.userAgent);
// Pages wait for the answer before they start, so a player that never answers must not stop them.
export const OPEN_TIMEOUT_MS = 10000;
const open = () => {
  if (!opened) {
    if (!core()?.invoke || !core()?.Channel || linux()) {
      opened = Promise.resolve({ available: false, reason: "" });
    } else {
      const channel = new (core().Channel)();
      channel.onmessage = (event) => bound?.receive(event);
      let timer;
      const late = new Promise((resolve) => {
        timer = setTimeout(() => resolve({ available: false, reason: "The video player did not answer in time." }),
          OPEN_TIMEOUT_MS);
      });
      opened = Promise.race([call("player_open", { events: channel }), late])
        .catch((error) => ({ available: false, reason: String(error) }))
        .finally(() => clearTimeout(timer));
    }
  }
  return opened;
};

/** Whether this window plays with the app's own player: {available, reason, library}. */
export const nativePlayer = open;

const failureNotice = (video, reason) => {
  if (!reason || document.querySelector("[data-player-failure]")) return;
  const bar = document.createElement("div");
  bar.className = "codec-advice";
  bar.setAttribute("role", "alert");
  bar.dataset.playerFailure = "";
  const message = document.createElement("p");
  message.textContent = `VizorPlay's video player could not start, so videos play in the slower built-in player. ${reason}`;
  const close = document.createElement("button");
  close.type = "button";
  close.textContent = "Hide";
  close.addEventListener("click", () => bar.remove());
  bar.append(message, close);
  document.body.prepend(bar);
};

/** Is this media link one the app's player opens (the engine's own video links)? */
const engineLink = (url) => {
  try {
    const parsed = new URL(url, location.href);
    return parsed.origin === location.origin && /^\/api\/(media\/[0-9a-f]{32}$|hls\/[0-9a-f]{32}\/)/i.test(parsed.pathname);
  } catch {
    return false;
  }
};

// Page content that opens over a video. The app's picture is drawn above the page and would hide it, so while
// one of these is over the video a copy of the picture in the page stands in for it (NativeVideo.standIn).
// Anything new that can open over a player belongs in one of these lists.
const OVER_PAGE = "dialog[open], .drawer-open .drawer-overlay"; // these dim the whole page behind them
const MENUS = ".annotate-target, .project-menu:not([hidden]), .matches-menu[open] .matches-panel";
const NOTES = ".toast.is-visible, .saved-popup.is-visible"; // under the player in full screen, so nothing to show there
const COPY_WAIT_MS = 400; // the menu shows by then, with or without a copy
const RETRY_MS = 200; // before asking again for a picture that could not be read
const SETTLE_MS = 120; // a paused picture is copied, ready for use, once it has stood still this long
const MOVING_MS = 150; // the page has stopped moving the picture when it has not for this long
const WARM_MS = 600; // copies are kept coming this long after a press or a turn of the wheel while playing
const STALE_MS = 250; // the oldest copy that stands in for a playing picture
const PAINT_FRAMES = 2; // page frames until a new copy is sure to be on screen

/** Is something the page opened over this box? */
const pageOver = (video, box) => {
  if (document.querySelector(OVER_PAGE)) return true;
  const full = Boolean(video.closest(".is-player-fullscreen"));
  return [...document.querySelectorAll(full ? MENUS : `${MENUS}, ${NOTES}`)].some((element) => {
    const over = element.getBoundingClientRect();
    return over.width > 0 && over.height > 0 && over.left < box.left + box.width && over.left + over.width > box.left
      && over.top < box.top + box.height && over.top + over.height > box.top;
  });
};

// The page's fixed bars: a video scrolled under one is cut off at its edge.
const BARS = ".topbar, .filter-topbar, .app-footer, .codec-advice";

/** How much of the box's top and bottom is under the page's bars (none in full screen, which is over them). */
const underBars = (video, box) => {
  const cut = { top: 0, bottom: 0 };
  if (video.closest(".is-player-fullscreen")) return cut;
  for (const element of document.querySelectorAll(BARS)) {
    const bar = element.getBoundingClientRect();
    const [boxBottom, barBottom] = [box.top + box.height, bar.top + bar.height];
    if (!bar.width || !bar.height || bar.left >= box.left + box.width || bar.left + bar.width <= box.left
      || bar.top >= boxBottom || barBottom <= box.top) continue;
    if (bar.top + barBottom < window.innerHeight) cut.top = Math.max(cut.top, barBottom - box.top);
    else cut.bottom = Math.max(cut.bottom, boxBottom - bar.top);
  }
  return cut;
};

/** Will this turn of the mouse wheel scroll something that has the video in it? */
const wheelMoves = (event, video) => {
  if (event.ctrlKey || !event.deltaY) return false; // zoom, or sideways
  for (let element = event.target; element; element = element.parentElement) {
    const root = element === document.scrollingElement;
    if (!root && !/auto|scroll/.test(getComputedStyle(element).overflowY)) continue;
    const room = event.deltaY > 0 ? element.scrollHeight - element.clientHeight - element.scrollTop : element.scrollTop;
    if (room > 1) return root || element.contains(video);
  }
  return false;
};

// Every video opened gets its own number, never used again (a new page starts from the clock), and the app's
// player says which one an event belongs to: what the video before it still had to say is then left out.
let lastLoad = Date.now();
const PLAYER_WIDE = new Set(["pause", "speed", "mute", "volume"]); // about the player, whichever video is open

const ranges = (end) => ({ length: end > 0 ? 1 : 0, start: () => 0, end: () => end });

class NativeVideo {
  constructor(video) {
    this.video = video;
    this.src = "";
    this.state = { time: 0, stamp: 0, duration: NaN, paused: true, speed: 1, muted: false, volume: 1,
      ended: false, seeking: false, width: 0, height: 0, fps: 0, readyState: 0, error: null };
    this.defaultRate = 1;
    this.autoplay = video.autoplay;
    this.frameCallbacks = new Map();
    this.nextCallback = 1;
    this.lastTimeupdate = 0;
    this.loadId = 0; // the number of the video asked for last; 0 for none
    this.asked = null; // the newest load or stop not sent yet
    this.sending = null; // resolves when the app's player has taken every load and stop asked for
    this.playAsked = false;
    this.startAt = null; // a seek asked for before the video was open
    this.covered = false;
    this.web = false;
    this.placed = "";
    this.ready = false; // there is a picture to show and a place for it
    this.standing = false; // the copy in the page (or, without one, the empty element) shows instead of the picture
    this.still = null; // that copy, a canvas over the element
    this.copy = { of: "", at: 0, sure: false }; // what it shows, and when that was read
    this.copyFrames = 0; // page frames it has been up to date for
    this.copying = false;
    this.retryAt = 0;
    this.shows = ""; // what the picture shows now: which video, frame, covers and texts, and its size
    this.changedAt = 0;
    this.drawing = 0; // counts changes to the covers and texts on the picture
    this.spot = null; // where the picture was a frame ago
    this.movingUntil = 0;
    this.warmUntil = 0;
    this.neededAt = 0;
    this.grabbing = Promise.resolve();
    this.place = this.place.bind(this);
    for (const type of ["wheel", "pointerdown"]) {
      window.addEventListener(type, (event) => this.expect(event), { capture: true, passive: true });
    }
  }

  /** The decoded picture on show, as an ImageBitmap. One grab at a time: they share a file on the native side. */
  grab() {
    const next = this.grabbing.then(async () => {
      const bytes = await call("player_frame");
      return createImageBitmap(new Blob([bytes instanceof ArrayBuffer ? bytes : new Uint8Array(bytes)]));
    });
    this.grabbing = next.catch(() => {});
    return next;
  }

  /** The picture as it is on screen, covers and texts included, painted on `canvas` at that size. */
  copyTo(canvas, width, height) {
    const next = this.grabbing.then(async () => {
      const reply = await call("player_shown", { width, height });
      const bytes = reply instanceof ArrayBuffer ? new Uint8Array(reply) : Uint8Array.from(reply);
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const [w, h] = [view.getUint32(0, true), view.getUint32(4, true)];
      const pixels = new Uint8ClampedArray(bytes.buffer, bytes.byteOffset + 8, w * h * 4);
      return () => {
        if (canvas.width !== w || canvas.height !== h) Object.assign(canvas, { width: w, height: h });
        canvas.getContext("2d").putImageData(new ImageData(pixels, w, h), 0, 0);
      };
    });
    this.grabbing = next.catch(() => {});
    return next;
  }

  /** Is the copy in the page the picture on screen (or, while that plays, one from a moment ago)? */
  copied(now) {
    if (!this.still) return false;
    return this.state.paused ? this.copy.of === this.shows : now - this.copy.at < STALE_MS;
  }

  async makeCopy(box) {
    this.copying = true;
    const { shows, state } = this;
    const scale = window.devicePixelRatio || 1;
    const canvas = this.still || Object.assign(document.createElement("canvas"), { className: "player-still" });
    // Read this soon after a change, the player may not have drawn that change yet: read again later.
    const sure = performance.now() - this.changedAt >= SETTLE_MS;
    try {
      const paint = await this.copyTo(canvas, box.width * scale, box.height * scale);
      // Hidden or on another video meanwhile; or it moved on while paused, so this is the picture before.
      if (!this.ready || (state.paused && shows !== this.shows)) return;
      paint();
      if (!this.still) this.video.after(canvas);
      this.still = canvas;
      this.copy = { of: shows, at: performance.now(), sure };
      this.placeStill();
    } catch {
      this.retryAt = performance.now() + RETRY_MS; // no picture to be had just now
    } finally {
      this.copying = false;
    }
  }

  /** Directly over the element, under what the page lays on it (cover boxes, the clip's title). */
  placeStill() {
    const { video, still } = this;
    const where = [video.offsetLeft, video.offsetTop, video.offsetWidth, video.offsetHeight, getComputedStyle(video).zIndex];
    if (still.placedAt === where.join()) return;
    still.placedAt = where.join();
    Object.assign(still.style, { left: `${where[0]}px`, top: `${where[1]}px`, width: `${where[2]}px`, height: `${where[3]}px`,
      zIndex: where[4] });
  }

  dropStill() {
    this.still?.remove();
    this.still = null;
    this.copyFrames = 0;
    this.standing = false;
  }

  /** The user is about to scroll or press something: have a copy ready by then if the picture is playing. */
  expect(event) {
    if (bound !== this || !this.ready) return;
    const now = performance.now();
    this.warmUntil = now + WARM_MS;
    if (event.type === "wheel" && wheelMoves(event, this.video)) this.movingUntil = now + MOVING_MS;
    this.arrange();
  }

  /**
   * Page or player: which one shows the picture now. The app's picture is a layer of its own above the page. It
   * cannot move in step with the page and hides what opens over it, so while the page moves it, or something is
   * open over it, a copy of the picture in the page itself stands in. The copy is live while the video plays;
   * while it is paused one is kept ready under the picture, so the change happens at once and cannot be seen.
   */
  standIn(box) {
    const now = performance.now();
    const { state } = this;
    const spot = { left: box.left, top: box.top, width: box.width, height: box.height };
    const was = this.spot;
    this.spot = spot;
    if (was && Math.abs(was.width - spot.width) < 0.5 && Math.abs(was.height - spot.height) < 0.5
      && (Math.abs(was.left - spot.left) >= 0.5 || Math.abs(was.top - spot.top) >= 0.5)) this.movingUntil = now + MOVING_MS;
    const shows = [this.loadId, state.time, this.drawing, Math.round(box.width), Math.round(box.height)].join();
    if (shows !== this.shows) {
      this.shows = shows;
      this.changedAt = now;
    }
    const over = pageOver(this.video, box);
    const needed = over || now < this.movingUntil;
    const copied = this.copied(now);
    const settled = now - this.changedAt >= SETTLE_MS;
    const due = state.paused ? (needed || settled) && (!copied || (settled && !this.copy.sure)) : needed || now < this.warmUntil;
    if (due && !this.copying && !state.seeking && now >= this.retryAt) this.makeCopy(box);
    if (this.still) this.placeStill();
    this.copyFrames = copied ? this.copyFrames + 1 : 0;
    if (!needed) {
      this.neededAt = 0;
      this.standing = false;
      return;
    }
    this.neededAt ||= now;
    // A menu shows by the end of the wait, with or without a copy; a moving picture just follows the page then.
    if (this.copyFrames > PAINT_FRAMES || (over && now - this.neededAt >= COPY_WAIT_MS)) this.standing = true;
  }

  /** Change what the player draws on the picture. The copy is out of date from when that is done. */
  async draw(name, value) {
    try {
      return await call("player_set", { name, value });
    } finally {
      this.drawing += 1;
    }
  }

  emit(type) {
    this.video.dispatchEvent(new Event(type));
  }

  /** Where the picture is now: the last reported time, moved on by the time since while playing. */
  get currentTime() {
    const s = this.state;
    if (s.paused || s.seeking || s.ended || !s.stamp) return s.time;
    const ahead = Math.min(0.25, ((performance.now() - s.stamp) / 1000) * s.speed);
    return Number.isFinite(s.duration) ? Math.min(s.time + ahead, s.duration) : s.time + ahead;
  }

  seek(seconds, exact = true) {
    const target = Math.max(0, Number(seconds) || 0);
    if (this.state.readyState === 0) {
      // Nothing is open to seek in yet: the video starts there once it is, as in the web view's player.
      this.startAt = { target, exact };
      this.state.time = target;
      return;
    }
    this.startAt = null;
    Object.assign(this.state, { time: target, stamp: performance.now(), seeking: true, ended: false });
    this.emit("seeking");
    call("player_seek", { seconds: target, exact }).catch((error) => this.fail(error));
  }

  setSource(url) {
    const value = String(url || "");
    this.src = value ? new URL(value, location.href).href : "";
    Object.assign(this.state, { time: 0, stamp: 0, duration: NaN, ended: false, seeking: false, readyState: 0,
      width: 0, height: 0, error: null });
    this.loaded = false;
    this.placed = "";
    this.startAt = null;
    this.playAsked = false;
    if (!this.src) {
      this.loadId = 0;
      this.ask({ stop: true });
      this.emit("emptied");
      return;
    }
    this.loadId = ++lastLoad;
    this.ask({ url: this.src, start: null, paused: !this.autoplay, load: this.loadId });
    this.emit("loadstart");
  }

  /** Send a load or stop: at once, or, while an earlier one is on its way, after it. They can finish out of
   * order on the native side, so only one goes at a time, and of those waiting only the newest is sent. */
  ask(request) {
    this.asked = request;
    if (!this.sending) this.sending = this.sendAsked();
  }

  async sendAsked() {
    while (this.asked) {
      const request = this.asked;
      this.asked = null;
      try {
        await (request.stop ? call("player_stop") : call("player_load", request));
      } catch (error) {
        if (!request.stop && request.load === this.loadId) this.fail(error);
      }
    }
    this.sending = null;
  }

  /** Play. Opening a video sets it paused, so a play asked for meanwhile waits until that is done. */
  async play() {
    const start = () => call("player_set", { name: "pause", value: false });
    if (!this.sending) {
      await start();
      return;
    }
    this.playAsked = true;
    await this.sending;
    if (!this.playAsked) return; // paused, or another video chosen, in the meantime
    this.playAsked = false;
    await start();
  }

  pause() {
    this.playAsked = false;
    call("player_set", { name: "pause", value: true }).catch(() => {});
  }

  /** Playback stopped: "pause", then "pausepoint" when it was the pause point that stopped it. */
  stopped() {
    this.state.paused = true;
    this.emit("pause");
    if (this.pausePoint) this.emit("pausepoint");
    this.pausePoint = false;
  }

  fail(error) {
    this.state.error = { code: 4, message: String(error?.message || error) };
    this.emit("error");
  }

  receive(event) {
    if (this.web) return; // the web view's player has the element (a live recording)
    const s = this.state;
    if ("load" in event && event.load !== this.loadId && !(event.type === "property" && PLAYER_WIDE.has(event.name))) return;
    if (event.type === "property") {
      const { name, value } = event;
      if (name === "time-pos" && typeof value === "number") {
        s.time = value;
        s.stamp = performance.now();
        this.frame(value);
        const now = performance.now();
        if (now - this.lastTimeupdate > 200 || s.paused) {
          this.lastTimeupdate = now;
          this.emit("timeupdate");
        }
      } else if (name === "duration") {
        s.duration = typeof value === "number" ? value : NaN;
        this.emit("durationchange");
        this.metadata();
      } else if (name === "pause") {
        if (s.paused === Boolean(value)) return;
        s.stamp = performance.now();
        if (value) {
          this.stopped();
        } else {
          s.paused = false;
          this.pausePoint = false;
          this.emit("play");
          this.emit("playing");
        }
      } else if (name === "speed" && typeof value === "number") {
        s.speed = value;
        this.emit("ratechange");
      } else if (name === "mute" || name === "volume") {
        if (name === "mute") s.muted = Boolean(value);
        else if (typeof value === "number") s.volume = value / 100;
        this.emit("volumechange");
      } else if (name === "eof-reached") {
        s.ended = Boolean(value);
        if (s.ended) {
          if (!s.paused) this.stopped(); // mpv reports its pause at the end too, before or after this
          this.emit("ended");
        }
      } else if (name === "width" || name === "height") {
        s[name] = Number(value) || 0;
        if (s.width && s.height) this.emit("resize");
      } else if (name === "container-fps") {
        s.fps = Number(value) || 0;
      }
    } else if (event.type === "loaded") {
      this.loaded = true;
      this.metadata();
    } else if (event.type === "seeking") {
      if (!s.seeking && s.readyState >= 2) {
        s.seeking = true;
        this.emit("seeking");
      }
    } else if (event.type === "seeked") {
      if (s.readyState < 2) {
        // The first picture of a newly opened video (a file without a duration has none to wait for).
        if (s.readyState === 0) this.opened();
        s.readyState = 4;
        s.seeking = false;
        for (const type of ["loadeddata", "canplay", "canplaythrough"]) this.emit(type);
        return;
      }
      s.seeking = false;
      this.emit("seeked");
      this.emit("timeupdate");
    } else if (event.type === "paused-at") {
      // Playback stopped by itself on the frame at the pause point (player.pauseAt).
      // mpv's own "pause" change follows: "pause", then "pausepoint", fire when it arrives.
      if (typeof event.time === "number") {
        s.time = event.time;
        s.stamp = performance.now();
      }
      this.pausePoint = true;
    } else if (event.type === "error") {
      this.fail(event.message);
    }
  }

  /** "loadedmetadata" once the file is open and its duration known (mpv can report them in either order). */
  metadata() {
    const s = this.state;
    if (s.readyState === 0 && this.loaded && Number.isFinite(s.duration)) this.opened();
  }

  opened() {
    const { startAt } = this;
    this.startAt = null;
    this.state.readyState = 1;
    // Before the event, so a page that seeks when it hears it has the last word.
    if (startAt) this.seek(startAt.target, startAt.exact);
    this.emit("loadedmetadata");
  }

  frame(mediaTime) {
    if (!this.frameCallbacks.size) return;
    const callbacks = [...this.frameCallbacks.values()];
    this.frameCallbacks.clear();
    const now = performance.now();
    // Frame numbers from the frame rate, so neighbouring frames differ by exactly one (as in the web view).
    const fps = this.state.fps > 1 ? this.state.fps : 25;
    const metadata = { mediaTime, presentationTime: now, expectedDisplayTime: now, width: this.state.width,
      height: this.state.height, presentedFrames: Math.round(mediaTime * fps) };
    for (const callback of callbacks) {
      try {
        callback(now, metadata);
      } catch (error) {
        console.error(error);
      }
    }
  }

  /** Keep the native picture over the element, every frame (layout can change at any time). */
  place() {
    if (bound !== this) return;
    requestAnimationFrame(this.place);
    this.arrange();
  }

  arrange() {
    const box = this.video.getBoundingClientRect();
    // Shown from the first picture on: until then the page's loading note shows in its place.
    this.ready = !this.web && Boolean(this.src) && this.state.readyState >= 2 && !this.covered && this.video.isConnected && document.visibilityState === "visible"
      && box.width >= 1 && box.height >= 1 && this.video.offsetParent !== null
      && getComputedStyle(this.video).visibility !== "hidden";
    if (this.ready) {
      this.standIn(box);
    } else {
      this.dropStill();
      this.spot = null;
    }
    const cut = this.ready ? underBars(this.video, box) : { top: 0, bottom: 0 };
    const shown = this.ready && !this.standing && box.height - cut.top - cut.bottom >= 1;
    const scale = window.devicePixelRatio || 1;
    const key = shown ? [box.left, box.top, box.width, box.height, cut.top, cut.bottom, scale, window.innerWidth || 0].map((v) => v.toFixed(1)).join() // the last: the page may be shown larger or smaller (fit_page in lib.rs)
      : `hidden ${this.standing ? `${Math.round(box.width)}x${Math.round(box.height)}` : ""}`; // copies are made at the size it would have
    if (key === this.placed) return;
    this.placed = key;
    call("player_bounds", { x: box.left, y: box.top, width: box.width, height: box.height, ...cut, scale, visible: shown })
      .catch(() => {});
  }
}

// The element's own properties and methods that stand in for its prototype's while libmpv plays.
const OVERRIDES = ["src", "currentSrc", "currentTime", "duration", "paused", "ended", "seeking", "readyState",
  "networkState", "error", "videoWidth", "videoHeight", "buffered", "seekable", "autoplay", "playbackRate",
  "defaultPlaybackRate", "muted", "volume", "play", "pause", "load", "fastSeek", "canPlayType",
  "requestVideoFrameCallback", "cancelVideoFrameCallback", "removeAttribute", "setAttribute", "getAttribute",
  "hasAttribute"];

const define = (video, native) => {
  const s = native.state;
  const property = (name, get, set) =>
    Object.defineProperty(video, name, { configurable: true, get, ...(set ? { set } : {}) });
  property("src", () => native.src, (url) => native.setSource(url));
  property("currentSrc", () => native.src);
  property("currentTime", () => native.currentTime, (seconds) => native.seek(seconds, true));
  property("duration", () => s.duration);
  property("paused", () => s.paused);
  property("ended", () => s.ended);
  property("seeking", () => s.seeking);
  property("readyState", () => s.readyState);
  property("networkState", () => (native.src ? 1 : 0));
  property("error", () => s.error);
  property("videoWidth", () => s.width);
  property("videoHeight", () => s.height);
  property("buffered", () => ranges(s.duration));
  property("seekable", () => ranges(s.duration));
  property("autoplay", () => native.autoplay, (value) => { native.autoplay = Boolean(value); });
  property("playbackRate", () => s.speed, (rate) => {
    if (Number.isFinite(Number(rate))) call("player_set", { name: "speed", value: Number(rate) }).catch(() => {});
  });
  property("defaultPlaybackRate", () => native.defaultRate, (rate) => { native.defaultRate = Number(rate) || 1; });
  property("muted", () => s.muted, (value) => { call("player_set", { name: "mute", value: Boolean(value) }).catch(() => {}); });
  property("volume", () => s.volume, (value) => {
    if (Number.isFinite(Number(value))) call("player_set", { name: "volume", value: Number(value) }).catch(() => {});
  });
  video.play = () => {
    if (s.ended) native.seek(0);
    return native.play();
  };
  video.pause = () => native.pause();
  video.load = () => native.setSource(native.src);
  video.fastSeek = (seconds) => native.seek(seconds, false);
  video.canPlayType = () => "probably"; // libmpv decodes every format the engine hands it
  video.requestVideoFrameCallback = (callback) => {
    const id = native.nextCallback++;
    native.frameCallbacks.set(id, callback);
    return id;
  };
  video.cancelVideoFrameCallback = (id) => native.frameCallbacks.delete(id);
  const removeAttribute = video.removeAttribute.bind(video);
  video.removeAttribute = (name) => (String(name).toLowerCase() === "src" ? native.setSource("") : removeAttribute(name));
  const setAttribute = video.setAttribute.bind(video);
  video.setAttribute = (name, value) => (String(name).toLowerCase() === "src" ? native.setSource(value) : setAttribute(name, value));
  const getAttribute = video.getAttribute.bind(video);
  video.getAttribute = (name) => (String(name).toLowerCase() === "src" ? native.src || null : getAttribute(name));
  video.hasAttribute = ((has) => (name) => (String(name).toLowerCase() === "src" ? Boolean(native.src) : has(name)))(
    video.hasAttribute.bind(video));
};

/**
 * Play `video` with the app's own player where there is one. Returns the same element; on the app
 * player it also has `player`: {native: true, step(forward), pauseAt(seconds), grabFrame(), cover(on)}.
 */
export const createPlayer = async (video) => {
  if (video.player) return video;
  const status = await open();
  if (!status.available) {
    failureNotice(video, status.reason);
    video.player = { native: false };
    return video;
  }
  if (bound && bound.video !== video && bound.video.isConnected) {
    throw new Error("This window's video player is already showing another video.");
  }
  const existing = video.getAttribute("src");
  video.removeAttribute("src"); // the element stays empty: it only holds the place
  video.load();
  const native = new NativeVideo(video);
  define(video, native);
  bound = native;
  video.player = {
    native: true,
    /** One frame forward or back, paused; resolves when the new frame is shown. */
    step: (forward) => {
      const stepped = call("player_step", { forward: Boolean(forward) });
      native.playAsked = false;
      if (!native.state.paused) native.stopped();
      return stepped;
    },
    /** Pause by itself on the frame at `seconds` (the end of a clip), without waiting for the page;
     * the element then fires "pausepoint". null clears it; opening another video clears it too. */
    pauseAt: (seconds) => call("player_set", {
      name: "pauseAt", value: Number.isFinite(seconds) ? Math.max(0, seconds) : null,
    }),
    /** Draw the match's cover boxes ({x, y, w, h, style} fractions of the picture) on the picture itself,
     * as the export does: page content over the video would be hidden under the app's picture. [] clears. */
    setCover: (boxes) => native.draw("cover", Array.isArray(boxes) ? boxes : []),
    /** Show a short text on the picture: id "caption" (the clip's name) or "badge" ("Freeze frame"); null hides it. */
    setText: (id, text) => native.draw("text", { id, text: text || null }),
    /** The decoded picture on show, without covers or texts, as an ImageBitmap (for drawing, colours or a still). */
    grabFrame: () => native.grab(),
    /** Hide the native picture (true) for a page that puts its own still or message there, or show it again.
     * Menus, dialogs and notes need no call: the picture gives way to them by itself (standIn). */
    cover: (on) => {
      native.covered = Boolean(on);
      native.placed = "";
    },
    /** Hand the element to the web view's player (true), for what libmpv cannot open such as a live
     * recording played from MediaSource, or take it back (false). Either way it starts with no video. */
    useWeb: (on) => {
      if (Boolean(on) === native.web) return;
      if (on) {
        native.setSource("");
        native.web = true;
        native.placed = "";
        for (const name of OVERRIDES) delete video[name];
      } else {
        video.removeAttribute("src");
        video.load();
        native.web = false;
        native.placed = "";
        define(video, native);
      }
    },
    get web() { return native.web; },
    engineLink,
  };
  native.place();
  if (existing) native.setSource(existing);
  return video;
};
