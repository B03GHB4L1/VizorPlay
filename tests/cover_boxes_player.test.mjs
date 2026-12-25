// Cover boxes over the app's own player (ui/player.js): it draws them on the picture, and while they are
// edited a still of the frame stands in for it under the page's boxes.
import test from "node:test";
import assert from "node:assert/strict";

const element = (tag) => {
  const node = new EventTarget();
  const classes = new Set();
  Object.assign(node, {
    tagName: tag.toUpperCase(), children: [], dataset: {}, hidden: false, parent: null,
    style: { setProperty() {} },
    classList: { add: (name) => classes.add(name), toggle: (name, on) => (on ? classes.add(name) : classes.delete(name)),
      contains: (name) => classes.has(name) },
    setAttribute() {}, focus() {},
    append(...items) { items.forEach((item) => { item.parent = this; this.children.push(item); }); },
    insertBefore(item, before) { item.parent = this; this.children.splice(Math.max(0, this.children.indexOf(before)), 0, item); },
    replaceChildren(...items) { this.children = []; this.append(...items); },
    remove() { if (this.parent) this.parent.children = this.parent.children.filter((item) => item !== this); this.parent = null; },
    querySelector() { return null; }, querySelectorAll() { return []; },
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 640, height: 360 }),
  });
  if (tag === "canvas") node.getContext = () => ({ drawImage: (...args) => node.drawn.push(args) }), node.drawn = [];
  return node;
};

const setup = () => {
  globalThis.document = { createElement: element };
  globalThis.ResizeObserver = class { observe() {} };
  globalThis.CustomEvent ??= class extends Event { constructor(type, init) { super(type); this.detail = init?.detail; } };
  const calls = [];
  const frame = element("div");
  const video = Object.assign(element("video"), {
    clientWidth: 640, clientHeight: 360, videoWidth: 1920, videoHeight: 1080, paused: false,
    pause() { calls.push(["pause"]); this.paused = true; },
  });
  video.player = {
    native: true, web: false,
    setCover: async (boxes) => calls.push(["setCover", boxes]),
    cover: (on) => calls.push(["cover", on]),
    grabFrame: async () => { calls.push(["grabFrame"]); return { width: 1920, height: 1080, close() {} }; },
  };
  return { calls, frame, video };
};

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test("the app's player draws the boxes, and a still of the frame stands in while they are edited", async () => {
  const { calls, frame, video } = setup();
  const { coverLayer } = await import("../ui/cover-boxes.js?native");
  const cover = coverLayer(frame, video);
  const boxes = [{ x: 0.1, y: 0.2, w: 0.3, h: 0.25, style: "black" }];
  cover.setBoxes(boxes);
  assert.deepEqual(calls.at(-1), ["setCover", boxes]);

  calls.length = 0;
  cover.edit(true);
  await settle();
  assert.deepEqual(calls.map(([name]) => name), ["pause", "grabFrame", "cover"]);
  assert.deepEqual(calls.at(-1), ["cover", true]);
  const still = frame.children.find((item) => item.className === "cover-still");
  assert.ok(still, "a still of the frame is shown");
  assert.equal(frame.children.indexOf(still) < frame.children.findIndex((item) => item.className === "cover-layer"), true,
    "the still sits under the boxes");
  assert.equal([still.width, still.height].join("x"), "1920x1080");

  // Playing ends the editing: the still goes and the player shows its own picture (with the boxes) again.
  calls.length = 0;
  video.dispatchEvent(new Event("play"));
  await settle();
  assert.equal(cover.editing, false);
  assert.deepEqual(calls.at(-1), ["cover", false]);
  assert.equal(frame.children.includes(still), false);
});

test("the web view's own player draws nothing itself: the page's boxes are over its picture", async () => {
  const { calls, frame, video } = setup();
  video.player.web = true;
  const { coverLayer } = await import("../ui/cover-boxes.js?web");
  const cover = coverLayer(frame, video);
  cover.setBoxes([{ x: 0.1, y: 0.2, w: 0.3, h: 0.25, style: "blur" }]);
  cover.edit(true);
  await settle();
  assert.deepEqual(calls, []);
  assert.equal(frame.children.some((item) => item.className === "cover-still"), false);
});
