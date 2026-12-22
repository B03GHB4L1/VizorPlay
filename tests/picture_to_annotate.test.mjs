// Pictures to annotate: ui/picture-to-annotate.js (the page side of POST /api/editor-pictures/<project>).
import assert from "node:assert/strict";
import { test } from "node:test";
import { annotateUrl, clock, frameToAnnotate, pictureFor, sendPicture } from "../ui/picture-to-annotate.js";

test("clock names the frame's time safely for a file name", () => {
  assert.equal(clock(0), "0m00s");
  assert.equal(clock(12.9), "0m12s");
  assert.equal(clock(724), "12m04s");
  assert.equal(clock(3724), "1h02m04s");
  assert.equal(clock(-5), "0m00s");
  assert.equal(clock(Number.NaN), "0m00s");
});

test("annotateUrl opens the clip in its project", () => {
  assert.equal(annotateUrl("a b", "c"), "/annotate.html?project=a%20b&clip=c");
});

test("sendPicture posts bytes and a name, never a path", async (t) => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push([url, init]);
    return { ok: true, json: async () => ({ clip: { id: "c1" }, session: { id: "s1", name: "Match frames", count: 1 } }) };
  });
  const body = new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" });
  const answer = await sendPicture("p1", body, "Home v Away 0m12s.png", "frames");
  assert.equal(answer.session.name, "Match frames");
  const [url, init] = calls[0];
  assert.equal(url, "/api/editor-pictures/p1?to=frames");
  assert.equal(init.method, "POST");
  assert.equal(init.body, body);
  assert.equal(decodeURIComponent(init.headers["X-File-Name"]), "Home v Away 0m12s.png");
});

test("sendPicture reports the engine's refusal", async (t) => {
  t.mock.method(globalThis, "fetch", async () => ({ ok: false, status: 400, json: async () => ({ error: "A picture must be under 20 MB." }) }));
  await assert.rejects(sendPicture("p1", new Blob([]), "x.png"), /under 20 MB/);
  await assert.rejects(sendPicture("", new Blob([]), "x.png"), /Open a saved project/);
});

test("pictureFor refuses files that are not pictures", async () => {
  await assert.rejects(pictureFor(null), /Choose a picture/);
  await assert.rejects(pictureFor({ name: "notes.txt", type: "text/plain", size: 4 }), /picture file/);
});

test("frameToAnnotate says why it cannot capture, and leaves the button usable", async () => {
  const messages = [];
  const button = { disabled: false, textContent: "Frame to Annotate" };
  const onStatus = (text, failed) => messages.push([text, failed]);
  assert.equal(await frameToAnnotate({ readyState: 1 }, "Filter", { projectId: "p1", button, onStatus }), null);
  assert.equal(await frameToAnnotate({ readyState: 4 }, "Filter", { projectId: "", button, onStatus }), null);
  assert.match(messages[0][0], /no picture on show yet/);
  assert.match(messages[1][0], /Open a saved project/);
  assert.ok(messages.every(([, failed]) => failed === true));
  assert.equal(button.disabled, false);
  assert.equal(button.textContent, "Frame to Annotate");
});

// The app's own player (ui/player.js) draws outside the page: its frame comes from the player, not the element.
const fakeCanvas = (drawn) => {
  t_document.createElement = () => ({
    width: 0, height: 0,
    getContext: () => ({ drawImage: (source, ...rest) => drawn.push([source, ...rest]) }),
    toBlob: (done, type) => done(new Blob([new Uint8Array([1])], { type })),
  });
};
const t_document = {};

test("frameToAnnotate takes the app player's own frame, at its full size", async (t) => {
  const drawn = [];
  fakeCanvas(drawn);
  globalThis.document = t_document;
  t.after(() => { delete globalThis.document; });
  const sent = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    sent.push([url, init]);
    return { ok: false, status: 400, json: async () => ({ error: "stop here" }) };
  });
  const frame = { width: 1920, height: 1080, closed: false, close() { this.closed = true; } };
  let paused = false;
  const video = {
    readyState: 4, currentTime: 12, videoWidth: 1920, videoHeight: 1080, coverBoxes: [],
    pause: () => { paused = true; },
    player: { native: true, web: false, grabFrame: async () => frame },
  };
  const messages = [];
  assert.equal(await frameToAnnotate(video, "Filter", { projectId: "p1", onStatus: (text) => messages.push(text) }), null);
  assert.ok(paused);
  assert.equal(drawn.length, 1);
  assert.equal(drawn[0][0], frame, "the player's frame is drawn, not the page's video element");
  assert.ok(frame.closed);
  // With no session to choose (the list here cannot be read), the frame goes to the project's frames session.
  assert.deepEqual(sent.map(([url]) => url), ["/api/editor-sessions/p1", "/api/editor-pictures/p1?to=frames"]);
  assert.match(messages[0], /stop here/);
});

test("frameToAnnotate draws the element itself while the page's own player has the video", async (t) => {
  const drawn = [];
  fakeCanvas(drawn);
  globalThis.document = t_document;
  t.after(() => { delete globalThis.document; });
  t.mock.method(globalThis, "fetch", async () => ({ ok: false, status: 400, json: async () => ({ error: "stop" }) }));
  let grabbed = false;
  const video = {
    readyState: 4, currentTime: 1, videoWidth: 640, videoHeight: 360, pause() {},
    player: { native: true, web: true, grabFrame: async () => { grabbed = true; } },
  };
  await frameToAnnotate(video, "Code", { projectId: "p1", onStatus() {} });
  assert.equal(grabbed, false);
  assert.equal(drawn[0][0], video);
});

test("sendPicture sends a chosen session's id as where the picture goes", async (t) => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    calls.push(url);
    return { ok: true, json: async () => ({ clip: { id: "c1" }, session: { id: "s0123456789abcdef", name: "Press", count: 3 } }) };
  });
  await sendPicture("p1", new Blob([]), "x.png", "s0123456789abcdef");
  assert.equal(calls[0], "/api/editor-pictures/p1?to=s0123456789abcdef");
});
