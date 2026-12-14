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
  t.mock.method(globalThis, "fetch", async () => ({ ok: false, status: 400, json: async () => ({ error: "Pictures and videos go in separate sessions." }) }));
  await assert.rejects(sendPicture("p1", new Blob([]), "x.png"), /separate sessions/);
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
