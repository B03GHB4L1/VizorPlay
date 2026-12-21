// Adding videos from this computer to Annotate (ui/annotate/library.js addLocalClips): one call for one or several
// files, into the open session or a new one, with progress, and nothing kept when it is cancelled.
import assert from "node:assert/strict";
import { test } from "node:test";

const element = () => ({ textContent: "", hidden: true, disabled: false, value: 0, removeAttribute() {}, onclick: null });

const engine = (answers) => {
  const calls = [];
  globalThis.window.vizorCodecsReady = Promise.resolve();
  globalThis.fetch = async (path, options = {}) => {
    calls.push([path, options.body ? JSON.parse(options.body) : undefined]);
    const answer = answers.shift();
    return { ok: !answer.error, json: async () => answer };
  };
  return calls;
};

globalThis.window ??= { addEventListener() {} };
globalThis.document ??= { addEventListener() {}, querySelector: () => null, querySelectorAll: () => [] }; // projects.js listens for clicks
const { addLocalClips } = await import("../ui/annotate/library.js");

test("videos chosen on this computer join the open session, and the bar follows the copy", async () => {
  const clips = [{ id: "c1", name: "Goal" }, { id: "c2", name: "Run" }];
  const calls = engine([
    { job: { id: "j1", status: "running", progress: 0 }, file: "2 videos", count: 2 },
    { job: { id: "j1", status: "running", progress: 0.5 } },
    { job: { id: "j1", status: "done", progress: 1, result: { clip: clips[0], clips, session: { id: "s1" } } } },
  ]);
  const ui = { status: element(), bar: element(), stop: element() };
  const seen = [];
  const watch = setInterval(() => seen.push([ui.status.textContent, ui.bar.hidden, ui.stop.hidden]), 50);
  const result = await addLocalClips("p1", "s0123456789abcdef", ui);
  clearInterval(watch);
  assert.deepEqual(calls[0], ["/api/editor/clips/local", { project_id: "p1", session_id: "s0123456789abcdef" }]);
  assert.deepEqual(result.clips.map((clip) => clip.id), ["c1", "c2"]);
  assert.ok(seen.some(([text, barHidden, stopHidden]) => text.startsWith("Adding 2 videos") && !barHidden && !stopHidden));
  assert.ok(ui.bar.hidden && ui.stop.hidden, "the bar and Cancel go when it ends");
});

test("a new session when no session is named; a closed dialog or a cancel adds nothing", async () => {
  let calls = engine([{ cancelled: true }]);
  const ui = { status: element(), bar: element(), stop: element() };
  assert.equal(await addLocalClips("p1", null, ui), null);
  assert.deepEqual(calls[0], ["/api/editor/clips/local", { project_id: "p1" }]);
  calls = engine([{ job: { id: "j2", status: "running", progress: 0 }, file: "a.mp4" }, { job: { id: "j2", status: "cancelled" } }]);
  assert.equal(await addLocalClips("p1", null, ui), null);
  assert.equal(ui.status.textContent, "Cancelled. Nothing was added.");
  engine([{ job: { id: "j3", status: "running", progress: 0 }, file: "a.mp4" }, { job: { id: "j3", status: "failed", error: "broken.mp4 is not a video" } }]);
  await assert.rejects(addLocalClips("p1", null, ui), /broken.mp4 is not a video/);
  assert.ok(ui.bar.hidden && ui.stop.hidden);
});
