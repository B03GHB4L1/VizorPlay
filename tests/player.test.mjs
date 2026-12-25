import assert from "node:assert/strict";
import { test } from "node:test";

// ui/player.js against a fake Tauri bridge and a fake <video> element.

const TOKEN = "0123456789abcdef0123456789abcdef";

const fakePage = (openAnswer) => {
  const calls = [];
  let channel = null;
  const notices = [];
  const frames = [];
  const overlays = { dialog: null, menus: [], still: null, shade: 0, painted: 0, full: null, unreadable: false }; // what the page has open
  globalThis.location = { href: "http://127.0.0.1:5000/index.html", origin: "http://127.0.0.1:5000" };
  globalThis.requestAnimationFrame = (callback) => frames.push(callback);
  globalThis.getComputedStyle = () => ({ visibility: "visible", zIndex: "2" });
  globalThis.createImageBitmap = async () => ({ width: 1920, height: 1080, close() {} });
  globalThis.ImageData = class { constructor(data, width, height) { Object.assign(this, { data, width, height }); } };
  const listeners = {};
  const spot = { left: 10, top: 20, width: 640, height: 360 };
  globalThis.window = {
    addEventListener: (type, listener) => { listeners[type] = listener; },
    devicePixelRatio: 1.5,
    innerHeight: 400,
    __TAURI__: {
      core: {
        Channel: class { constructor() { channel = this; } },
        invoke: async (command, args) => {
          calls.push([command, args]);
          if (command === "player_open") return openAnswer;
          if (command === "player_frame") return new ArrayBuffer(4);
          if (command === "player_shown") {
            if (overlays.unreadable) throw new Error("no picture");
            const bytes = new Uint8Array(8 + 2 * 1 * 4); // a picture of 2 by 1 pixels
            new Uint32Array(bytes.buffer, 0, 2).set([2, 1]);
            bytes.fill(++overlays.shade, 8);
            return bytes.buffer;
          }
          return null;
        },
      },
    },
  };
  globalThis.document = {
    visibilityState: "visible",
    querySelector: (selector) => (selector.startsWith("dialog") ? overlays.dialog : null),
    querySelectorAll: (selector) => overlays.menus.filter((menu) => selector.includes(menu.selector)),
    scrollingElement: { scrollHeight: 2000, clientHeight: 400, scrollTop: 0, parentElement: null },
    createElement: () => ({ dataset: {}, style: {}, children: [], setAttribute() {}, append(...children) { this.children.push(...children); },
      addEventListener() {}, getContext: () => ({ putImageData: (image) => { overlays.painted = image.data[0]; } }), remove() { overlays.still = null; } }),
    body: { prepend: (element) => notices.push(element) },
  };
  // The web view's own player: what the element does when libmpv is not driving it.
  class WebVideo extends EventTarget {
    get currentTime() { return this.webTime ?? 0; }
    set currentTime(value) { this.webTime = value; }
    get src() { return this.webSrc ?? ""; }
    set src(value) { this.webSrc = value; }
    play() { return Promise.resolve("web"); }
    load() {}
    getAttribute(name) { return attributes.get(name) ?? null; }
    setAttribute(name, value) { attributes.set(name, String(value)); }
    removeAttribute(name) { attributes.delete(name); }
    hasAttribute(name) { return attributes.has(name); }
  }
  const attributes = new Map();
  const video = new WebVideo();
  Object.assign(video, {
    autoplay: false,
    isConnected: true,
    offsetParent: {},
    closest: () => overlays.full,
    after: (still) => { overlays.still = still; },
    getBoundingClientRect: () => ({ ...spot }),
  });
  const events = [];
  for (const type of ["loadstart", "loadedmetadata", "loadeddata", "canplay", "timeupdate", "play", "pause", "pausepoint",
    "seeking", "seeked", "emptied", "ended", "error", "durationchange", "volumechange"]) {
    video.addEventListener(type, () => events.push(type));
  }
  const send = (event) => channel.onmessage(event);
  const drawFrame = () => frames.splice(0).forEach((callback) => callback());
  const user = (type, more = {}) => listeners[type]({ type, target: document.scrollingElement, ...more });
  return { calls, video, events, send, notices, drawFrame, overlays, spot, user };
};

let fresh = 0;
const load = () => import(`../ui/player.js?case=${fresh++}`);
const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

test("Linux keeps the web view's player, with no message", async () => {
  const page = fakePage({ available: false, reason: "" });
  const { createPlayer } = await load();
  const video = await createPlayer(page.video);
  assert.equal(video, page.video);
  assert.equal(video.player.native, false);
  assert.equal(page.notices.length, 0);
  assert.equal(Object.getOwnPropertyDescriptor(video, "currentTime"), undefined); // the element is untouched
});

test("a player that cannot start says so instead of falling back silently", async () => {
  const page = fakePage({ available: false, reason: "The video player library (libmpv) is not installed with VizorPlay." });
  const { createPlayer } = await load();
  const video = await createPlayer(page.video);
  assert.equal(video.player.native, false);
  assert.equal(page.notices.length, 1);
});

test("the element's media interface drives libmpv and libmpv's events reach the page", async () => {
  const page = fakePage({ available: true, library: "libmpv-2.dll" });
  const { createPlayer } = await load();
  const video = await createPlayer(page.video);
  assert.equal(video.player.native, true);

  video.src = `/api/media/${TOKEN}`;
  const { load: number, ...asked } = page.calls.at(-1)[1];
  assert.equal(page.calls.at(-1)[0], "player_load");
  assert.deepEqual(asked, { url: `http://127.0.0.1:5000/api/media/${TOKEN}`, start: null, paused: true });
  assert.ok(Number.isSafeInteger(number) && number > 0);
  assert.equal(video.src, `http://127.0.0.1:5000/api/media/${TOKEN}`);
  assert.equal(video.readyState, 0);

  page.send({ type: "loaded" });
  page.send({ type: "property", name: "duration", value: 5400 });
  page.send({ type: "seeked" }); // the first picture of the opened file, not a seek
  assert.equal(video.readyState, 4);
  assert.equal(video.duration, 5400);
  assert.deepEqual(page.events.slice(0, 5), ["loadstart", "durationchange", "loadedmetadata", "loadeddata", "canplay"]);
  assert.ok(!page.events.includes("seeked"));

  page.send({ type: "property", name: "time-pos", value: 12.5 });
  assert.equal(video.currentTime, 12.5);
  assert.ok(page.events.includes("timeupdate"));

  page.send({ type: "property", name: "pause", value: false });
  assert.equal(video.paused, false);
  assert.ok(page.events.includes("play"));
  assert.ok(video.currentTime >= 12.5 && video.currentTime <= 12.75); // moves on between reports, at most 0.25 s

  video.currentTime = 600;
  assert.deepEqual(page.calls.at(-1), ["player_seek", { seconds: 600, exact: true }]);
  assert.equal(video.seeking, true);
  assert.equal(video.currentTime, 600);
  page.send({ type: "seeked" });
  assert.equal(video.seeking, false);
  assert.equal(page.events.at(-2), "seeked");

  video.fastSeek(30);
  assert.deepEqual(page.calls.at(-1), ["player_seek", { seconds: 30, exact: false }]);
  video.volume = 0.5;
  assert.deepEqual(page.calls.at(-1), ["player_set", { name: "volume", value: 0.5 }]);
  video.playbackRate = 2;
  assert.deepEqual(page.calls.at(-1), ["player_set", { name: "speed", value: 2 }]);
  video.muted = true;
  assert.deepEqual(page.calls.at(-1), ["player_set", { name: "mute", value: true }]);
  page.send({ type: "property", name: "volume", value: 50 });
  assert.equal(video.volume, 0.5);
  video.pause();
  assert.deepEqual(page.calls.at(-1), ["player_set", { name: "pause", value: true }]);
  await video.player.step(false);
  assert.deepEqual(page.calls.at(-1), ["player_step", { forward: false }]);

  page.send({ type: "property", name: "eof-reached", value: true });
  assert.equal(video.ended, true);
  assert.ok(page.events.includes("ended"));

  video.removeAttribute("src");
  assert.equal(page.calls.at(-1)[0], "player_stop");
  assert.equal(page.events.at(-1), "emptied");
  assert.equal(video.src, "");
});

test("the picture is placed over the element once it has a first frame, and hidden when covered", async () => {
  const page = fakePage({ available: true });
  const { createPlayer } = await load();
  const video = await createPlayer(page.video);
  const bounds = () => page.calls.filter(([command]) => command === "player_bounds").map(([, args]) => args);
  page.drawFrame();
  assert.equal(bounds().at(-1).visible, false); // no video yet
  video.src = `/api/media/${TOKEN}`;
  page.drawFrame();
  assert.equal(bounds().at(-1).visible, false); // opening: the page's loading note shows instead
  page.send({ type: "loaded" });
  page.send({ type: "seeked" });
  page.drawFrame();
  assert.deepEqual(bounds().at(-1), { x: 10, y: 20, width: 640, height: 360, top: 0, bottom: 0, scale: 1.5, visible: true });
  const count = bounds().length;
  page.drawFrame();
  assert.equal(bounds().length, count); // unchanged placement is not sent again
  video.player.cover(true);
  page.drawFrame();
  assert.equal(bounds().at(-1).visible, false);
});

const settle = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const box = (left, top, width, height) => ({ getBoundingClientRect: () => ({ left, top, width, height }) });
const playing = async (page) => {
  const { createPlayer } = await load();
  const video = await createPlayer(page.video);
  video.src = `/api/media/${TOKEN}`;
  page.send({ type: "loaded" });
  page.send({ type: "seeked" });
  page.drawFrame();
  return { video, visible: () => page.calls.filter(([c]) => c === "player_bounds").at(-1)[1].visible,
    copies: () => page.calls.filter(([c]) => c === "player_shown").length,
    // Page frames, as the browser runs them, for this long.
    run: async (ms) => { for (const end = performance.now() + ms; performance.now() < end;) { page.drawFrame(); await settle(5); } } };
};

test("while paused a copy of the picture is kept ready, so a menu over the video shows at once", async () => {
  const page = fakePage({ available: true });
  const { visible, copies, run } = await playing(page);
  await run(200);
  assert.equal(visible(), true); // the picture is over its copy
  assert.equal(copies(), 1); // read once: nothing changed
  assert.equal(page.overlays.still.className, "player-still");
  assert.equal(page.overlays.still.style.zIndex, "2"); // over the element, under the boxes laid on it
  assert.deepEqual([page.overlays.still.width, page.overlays.still.height], [2, 1]);

  page.overlays.menus = [{ selector: ".annotate-target", ...box(600, 300, 320, 200) }];
  page.drawFrame();
  assert.equal(visible(), false); // in the frame that shows the menu

  page.send({ type: "property", name: "time-pos", value: 3 }); // a step under the open menu
  await run(200);
  assert.equal(visible(), false);
  assert.equal(page.overlays.painted, page.overlays.shade); // the copy is of the new frame
  assert.ok(copies() >= 2);
  const before = copies();
  await run(150);
  assert.equal(copies(), before);

  page.overlays.menus = [];
  page.drawFrame();
  assert.equal(visible(), true);
});

test("scrolling a paused video shows the copy, which moves with the page, until the page stands still", async () => {
  const page = fakePage({ available: true });
  const { visible, copies, run } = await playing(page);
  await run(200);
  const { spot } = page;
  page.user("wheel", { deltaY: 100 });
  assert.equal(visible(), false); // before the page moves at all
  for (let step = 0; step < 6; step += 1) {
    spot.top -= 20;
    await run(40);
    assert.equal(visible(), false);
  }
  await run(200);
  assert.equal(visible(), true);
  assert.equal(page.calls.filter(([c]) => c === "player_bounds").at(-1)[1].y, -100);
  assert.equal(copies(), 1); // the same picture all along

  spot.top += 5; // the scroll bar or keyboard: no wheel to announce it
  page.drawFrame();
  assert.equal(visible(), false);
  await run(200);
  assert.equal(visible(), true);

  page.user("wheel", { deltaY: -100 }); // the page is at its top: nothing will move
  assert.equal(visible(), true);
  page.user("wheel", { deltaY: 100, ctrlKey: true }); // zoom
  assert.equal(visible(), true);
});

test("while the video plays the copy is live, and there is none when nothing needs it", async () => {
  const page = fakePage({ available: true });
  const { visible, copies, run } = await playing(page);
  page.send({ type: "property", name: "pause", value: false });
  await run(300);
  assert.equal(copies(), 0); // playing costs nothing extra
  page.user("pointerdown"); // may open a menu
  await run(60);
  assert.ok(copies() > 1);
  assert.equal(visible(), true);
  page.overlays.menus = [{ selector: ".annotate-target", ...box(600, 300, 320, 200) }];
  page.drawFrame();
  assert.equal(visible(), false);
  const before = copies();
  await run(100);
  assert.ok(copies() > before + 2);
  page.overlays.menus = [];
  page.drawFrame();
  assert.equal(visible(), true);
});

test("a copy that is not on screen yet does not replace the picture, so nothing flashes", async () => {
  const page = fakePage({ available: true });
  const { visible } = await playing(page);
  page.send({ type: "property", name: "pause", value: false });
  page.overlays.dialog = {};
  page.drawFrame(); // asks for the copy
  await settle(5);
  assert.ok(page.overlays.still);
  page.drawFrame();
  page.drawFrame();
  assert.equal(visible(), true);
  page.drawFrame();
  assert.equal(visible(), false);
  page.overlays.dialog = null;
  page.drawFrame();
});

test("changed covers or texts make a new copy; a resize is not a move", async () => {
  const page = fakePage({ available: true });
  const { video, visible, copies, run } = await playing(page);
  await run(200);
  await video.player.setText("caption", "Goal");
  await run(200);
  assert.equal(copies(), 2);
  Object.assign(page.spot, { left: 0, width: 800, height: 450 });
  page.drawFrame();
  assert.equal(visible(), true);
  await run(200);
  assert.equal(copies(), 3);
  video.player.cover(true); // the page shows its own still there
  page.drawFrame();
  assert.equal(page.overlays.still, null);
  assert.equal(visible(), false);
});

test("menus beside the video leave the picture alone; a dialog dims the whole page, so it does not", async () => {
  const page = fakePage({ available: true });
  const { visible, run } = await playing(page);
  page.overlays.menus = [{ selector: ".annotate-target", ...box(700, 20, 320, 200) }, // to its right
    { selector: ".project-menu", ...box(0, 0, 0, 0) }];
  await run(200);
  assert.equal(visible(), true);
  page.overlays.dialog = {};
  page.drawFrame();
  assert.equal(visible(), false);
  page.overlays.dialog = null;
  page.drawFrame();
});

test("in full screen a note is under the player, so only menus and dialogs replace the picture", async () => {
  const page = fakePage({ available: true });
  const { visible, run } = await playing(page);
  page.overlays.menus = [{ selector: ".toast.is-visible", ...box(400, 300, 200, 40) }];
  page.overlays.full = {};
  await run(200);
  assert.equal(visible(), true);
  page.overlays.full = null;
  page.drawFrame();
  assert.equal(visible(), false);
  page.overlays.menus = [];
  page.drawFrame();
});

test("a video scrolled under the page's bars is cut off at them, and is whole again in full screen", async () => {
  const page = fakePage({ available: true }); // the video: 10,20 640x360 in a page 400 high
  await playing(page);
  const cut = () => {
    page.drawFrame();
    const { top, bottom, visible, height } = page.calls.filter(([c]) => c === "player_bounds").at(-1)[1];
    return { top, bottom, visible, height };
  };
  page.overlays.menus = [{ selector: ".topbar", ...box(24, 16, 900, 42) }, { selector: ".app-footer", ...box(0, 367, 1000, 33) }];
  assert.deepEqual(cut(), { top: 38, bottom: 13, visible: true, height: 360 }); // the picture keeps its size
  page.overlays.full = {}; // full screen is over the bars
  assert.deepEqual(cut(), { top: 0, bottom: 0, visible: true, height: 360 });
  page.overlays.full = null;
  page.overlays.menus = [{ selector: ".app-footer", ...box(0, 380, 1000, 20) }, { selector: ".topbar", ...box(700, 0, 300, 60) }];
  assert.deepEqual(cut(), { top: 0, bottom: 0, visible: true, height: 360 }); // touching or beside it cuts nothing
  page.overlays.menus = [{ selector: ".topbar", ...box(0, 0, 1000, 380) }, { selector: ".app-footer", ...box(0, 380, 1000, 20) }];
  window.innerHeight = 1000;
  assert.equal(cut().visible, false); // all of it under a bar
});

test("a menu still shows when no picture can be read; scrolling then just takes the picture along", async () => {
  const page = fakePage({ available: true });
  page.overlays.unreadable = true;
  const { visible, copies, run } = await playing(page);
  page.spot.top -= 50;
  await run(100);
  assert.equal(visible(), true);
  await run(200);
  page.overlays.dialog = {};
  await run(200);
  assert.equal(visible(), true); // still hoping for a copy
  await run(300);
  assert.equal(visible(), false);
  assert.equal(page.overlays.still, null);
  assert.ok(copies() < 8, `${copies()} tries`);
  page.overlays.dialog = null;
  page.drawFrame();
});

test("frame callbacks fire with the shown frame's time", async () => {
  const page = fakePage({ available: true });
  const { createPlayer } = await load();
  const video = await createPlayer(page.video);
  const seen = [];
  video.requestVideoFrameCallback((_now, metadata) => seen.push(metadata.mediaTime));
  const dropped = video.requestVideoFrameCallback(() => seen.push("cancelled"));
  video.cancelVideoFrameCallback(dropped);
  page.send({ type: "property", name: "time-pos", value: 1.04 });
  page.send({ type: "property", name: "time-pos", value: 1.08 }); // one call per request
  assert.deepEqual(seen, [1.04]);
});

test("only the engine's own video links count as playable by the app player", async () => {
  const page = fakePage({ available: true });
  const { createPlayer } = await load();
  const { player } = await createPlayer(page.video);
  assert.equal(player.engineLink(`/api/media/${TOKEN}`), true);
  assert.equal(player.engineLink(`/api/hls/${TOKEN}/index.m3u8`), true);
  assert.equal(player.engineLink("blob:http://127.0.0.1:5000/x"), false);
  assert.equal(player.engineLink(`http://example.com/api/media/${TOKEN}`), false);
  assert.equal(player.engineLink("/api/media/../secret"), false);
});

test("loadedmetadata waits for the duration, whichever mpv reports first", async () => {
  const page = fakePage({ available: true });
  const { createPlayer } = await load();
  const video = await createPlayer(page.video);
  let durationThen = null;
  video.addEventListener("loadedmetadata", () => { durationThen = video.duration; });
  video.src = `/api/media/${TOKEN}`;
  page.send({ type: "loaded" });
  assert.equal(durationThen, null); // not yet: no duration
  page.send({ type: "property", name: "duration", value: 3000 });
  assert.equal(durationThen, 3000);
  assert.equal(page.events.filter((type) => type === "loadedmetadata").length, 1);
});

test("frame numbers count up by one per frame, so frame lengths can be measured", async () => {
  const page = fakePage({ available: true });
  const { createPlayer } = await load();
  const video = await createPlayer(page.video);
  page.send({ type: "property", name: "container-fps", value: 50 });
  const seen = [];
  video.requestVideoFrameCallback((_now, meta) => seen.push(meta));
  page.send({ type: "property", name: "time-pos", value: 10.0 });
  video.requestVideoFrameCallback((_now, meta) => seen.push(meta));
  page.send({ type: "property", name: "time-pos", value: 10.02 });
  assert.equal(seen[1].presentedFrames - seen[0].presentedFrames, 1);
});

test("a live recording hands the element to the web view's player and back", async () => {
  const page = fakePage({ available: true });
  const { createPlayer } = await load();
  const video = await createPlayer(page.video);
  video.src = `/api/media/${TOKEN}`;
  page.send({ type: "loaded" });
  page.send({ type: "property", name: "duration", value: 60 });
  page.send({ type: "seeked" });
  await settled();

  video.player.useWeb(true);
  assert.equal(page.calls.at(-1)[0], "player_stop");
  assert.equal(video.player.web, true);
  video.src = "blob:http://127.0.0.1:5000/live"; // MediaSource, which libmpv cannot open
  assert.equal(video.webSrc, "blob:http://127.0.0.1:5000/live");
  assert.equal(page.calls.at(-1)[0], "player_stop"); // nothing sent to libmpv
  video.currentTime = 7;
  assert.equal(video.webTime, 7);
  assert.equal(await video.play(), "web");
  const before = page.events.length;
  page.send({ type: "property", name: "time-pos", value: 50 }); // a late libmpv event
  assert.equal(page.events.length, before);
  page.drawFrame();
  assert.equal(page.calls.filter(([c]) => c === "player_bounds").at(-1)[1].visible, false);

  video.player.useWeb(false);
  assert.equal(video.player.web, false);
  video.src = `/api/media/${TOKEN}`;
  assert.equal(page.calls.at(-1)[0], "player_load");
  assert.equal(video.readyState, 0);
});

test("a pause point stops playback by itself and fires pausepoint after pause", async () => {
  const page = fakePage({ available: true });
  const { createPlayer } = await load();
  const video = await createPlayer(page.video);
  video.src = `/api/media/${TOKEN}`;
  page.send({ type: "loaded" });
  page.send({ type: "property", name: "duration", value: 600 });
  page.send({ type: "seeked" });

  await video.player.pauseAt(42.5);
  assert.deepEqual(page.calls.at(-1), ["player_set", { name: "pauseAt", value: 42.5 }]);
  await video.player.pauseAt(null);
  assert.deepEqual(page.calls.at(-1), ["player_set", { name: "pauseAt", value: null }]);
  await video.player.pauseAt(-3);
  assert.deepEqual(page.calls.at(-1), ["player_set", { name: "pauseAt", value: 0 }]);

  page.send({ type: "property", name: "pause", value: false });
  page.events.length = 0;
  page.send({ type: "paused-at", time: 42.5 }); // libmpv paused on the frame at the point...
  assert.deepEqual(page.events, []); // ...and its own pause change has not arrived yet
  page.send({ type: "property", name: "pause", value: true });
  assert.deepEqual(page.events, ["pause", "pausepoint"]);
  assert.equal(video.paused, true);
  assert.equal(video.currentTime, 42.5);

  // An ordinary pause later is not a pause point.
  page.send({ type: "property", name: "pause", value: false });
  page.events.length = 0;
  page.send({ type: "property", name: "pause", value: true });
  assert.deepEqual(page.events, ["pause"]);
});

test("Linux pages do not ask for the app player, so nothing there can hold them up", async () => {
  const page = fakePage({ available: true });
  const real = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { configurable: true,
    value: { userAgent: "Mozilla/5.0 (X11; Ubuntu; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko)" } });
  try {
    const { createPlayer } = await load();
    const video = await createPlayer(page.video);
    assert.deepEqual(video.player, { native: false });
    assert.equal(page.calls.length, 0);
    assert.equal(page.notices.length, 0);
  } finally {
    if (real) Object.defineProperty(globalThis, "navigator", real);
    else delete globalThis.navigator;
  }
});

test("a player that never answers lets the page start with the built-in player, and says so", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const page = fakePage(new Promise(() => {})); // player_open never answers
  const { createPlayer, OPEN_TIMEOUT_MS } = await load();
  const ready = createPlayer(page.video);
  await Promise.resolve();
  t.mock.timers.tick(OPEN_TIMEOUT_MS);
  const video = await ready;
  assert.deepEqual(video.player, { native: false });
  assert.equal(page.notices.length, 1);
  assert.match(page.notices[0].children[0].textContent, /did not answer in time/);
});

test("the player draws cover boxes and texts on the picture when the page asks", async () => {
  const page = fakePage({ available: true });
  const { createPlayer } = await load();
  const video = await createPlayer(page.video);
  const boxes = [{ x: 0.1, y: 0.2, w: 0.3, h: 0.25, style: "blur" }];
  await video.player.setCover(boxes);
  assert.deepEqual(page.calls.at(-1), ["player_set", { name: "cover", value: boxes }]);
  await video.player.setCover(null);
  assert.deepEqual(page.calls.at(-1), ["player_set", { name: "cover", value: [] }]);
  await video.player.setText("caption", "Saka - Pass @ 34:10");
  assert.deepEqual(page.calls.at(-1), ["player_set", { name: "text", value: { id: "caption", text: "Saka - Pass @ 34:10" } }]);
  await video.player.setText("badge", "");
  assert.deepEqual(page.calls.at(-1), ["player_set", { name: "text", value: { id: "badge", text: null } }]);
});

// A page whose native loads take until the test says so, as on a slow disk.
const slowLoads = (page) => {
  const { core } = globalThis.window.__TAURI__;
  const answer = core.invoke;
  const waiting = [];
  core.invoke = async (command, args) => {
    const result = await answer(command, args);
    if (command === "player_load") await new Promise((resolve, reject) => waiting.push({ resolve, reject }));
    return result;
  };
  const loads = () => page.calls.filter(([command]) => command === "player_load" || command === "player_stop")
    .map(([command, args]) => (command === "player_load" ? args.url.slice(-1) : "stop"));
  return { waiting, loads };
};
const link = (last) => `/api/media/${TOKEN.slice(0, -1)}${last}`;

test("videos chosen quickly one after another are opened one at a time, ending on the last one", async () => {
  const page = fakePage({ available: true });
  const { waiting, loads } = slowLoads(page);
  const { createPlayer } = await load();
  const video = await createPlayer(page.video);
  video.src = link("a");
  video.src = link("b");
  video.src = link("c");
  await settled();
  assert.deepEqual(loads(), ["a"]); // sent at once; the others wait for it
  waiting.shift().reject("a could not be opened"); // nobody is waiting for a any more
  await settled();
  assert.deepEqual(loads(), ["a", "c"]); // b was replaced before it was sent
  assert.ok(!page.events.includes("error"));
  video.removeAttribute("src");
  await settled();
  assert.deepEqual(loads(), ["a", "c"]);
  waiting.shift().resolve();
  await settled();
  assert.deepEqual(loads(), ["a", "c", "stop"]); // closed while c was opening: c is stopped, not left playing
});

test("what the video before still reports is not taken for the new one", async () => {
  const page = fakePage({ available: true });
  const { createPlayer } = await load();
  const video = await createPlayer(page.video);
  const number = () => page.calls.filter(([command]) => command === "player_load").at(-1)[1].load;
  video.src = link("a");
  await settled();
  const first = number();
  page.send({ type: "loaded", load: first });
  page.send({ type: "property", name: "duration", value: 100, load: first });
  page.send({ type: "seeked", load: first });
  assert.equal(video.readyState, 4);

  video.src = link("b");
  await settled();
  const second = number();
  assert.notEqual(second, first);
  page.events.length = 0;
  page.send({ type: "property", name: "time-pos", value: 55, load: first });
  page.send({ type: "property", name: "duration", value: 100, load: first });
  page.send({ type: "seeked", load: first });
  page.send({ type: "error", message: "a", load: first });
  page.send({ type: "loaded", load: 0 }); // a file that was replaced before it opened
  assert.deepEqual(page.events, []);
  assert.equal(video.readyState, 0);
  assert.equal(video.currentTime, 0);
  page.send({ type: "property", name: "volume", value: 40, load: first }); // the player's own, whichever video is open
  assert.equal(video.volume, 0.4);
  page.send({ type: "loaded", load: second });
  page.send({ type: "property", name: "duration", value: 200, load: second });
  page.send({ type: "seeked", load: second });
  assert.equal(video.duration, 200);
  assert.equal(video.readyState, 4);
});

test("a seek or play asked for while the video is opening happens once it is open", async () => {
  const page = fakePage({ available: true });
  const { waiting } = slowLoads(page);
  const { createPlayer } = await load();
  const video = await createPlayer(page.video);
  const sent = (command) => page.calls.filter(([name]) => name === command).map(([, args]) => args);
  video.src = link("a");
  video.currentTime = 30;
  assert.equal(video.currentTime, 30);
  const playing = video.play();
  await settled();
  assert.deepEqual(sent("player_seek"), []); // mpv refuses a seek with nothing open
  assert.deepEqual(sent("player_set"), []); // the load would pause it again
  waiting.shift().resolve();
  await playing;
  assert.deepEqual(sent("player_set"), [{ name: "pause", value: false }]);
  page.send({ type: "loaded" });
  page.send({ type: "property", name: "duration", value: 100 });
  assert.deepEqual(sent("player_seek"), [{ seconds: 30, exact: true }]);
  assert.ok(!page.events.includes("error"));

  video.src = link("b"); // a video chosen after it does not inherit either
  video.play();
  video.pause();
  await settled();
  waiting.shift().resolve();
  await settled();
  assert.deepEqual(sent("player_set").at(-1), { name: "pause", value: true });
  page.send({ type: "loaded" });
  page.send({ type: "property", name: "duration", value: 100 });
  assert.equal(sent("player_seek").length, 1);
});

test("stepping a frame while playing reports the pause, once; so does the end of the video", async () => {
  const page = fakePage({ available: true });
  const { createPlayer } = await load();
  const video = await createPlayer(page.video);
  video.src = link("a");
  page.send({ type: "loaded" });
  page.send({ type: "property", name: "duration", value: 100 });
  page.send({ type: "seeked" });
  const pauses = () => page.events.filter((type) => type === "pause").length;
  page.send({ type: "property", name: "pause", value: false });
  await video.player.step(true);
  assert.equal(video.paused, true);
  page.send({ type: "property", name: "pause", value: true });
  assert.equal(pauses(), 1);
  await video.player.step(true); // already paused
  assert.equal(pauses(), 1);

  page.send({ type: "property", name: "pause", value: false });
  page.send({ type: "property", name: "pause", value: true });
  page.send({ type: "property", name: "eof-reached", value: true });
  assert.equal(pauses(), 2);
  assert.equal(page.events.filter((type) => type === "ended").length, 1);
});
