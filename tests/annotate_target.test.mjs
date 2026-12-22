// Where an Annotate button sends its clip (ui/annotate-target.js): every session with something in it is offered,
// whatever it holds, and with none to join (or no list to read) the clip goes to a new session without asking.
import assert from "node:assert/strict";
import { test } from "node:test";
import { chooseSession, sessionChoices, sessionContents } from "../ui/annotate-target.js";

const session = (id, name, videos, pictures = 0) => ({ id, name, clips: [
  ...Array.from({ length: videos }, (_, i) => ({ id: `${id}v${i}`, media: "video" })),
  ...Array.from({ length: pictures }, (_, i) => ({ id: `${id}p${i}`, media: "picture" })),
] });

test("every session with clips or pictures is offered, in the engine's order, saying what it holds", () => {
  const choices = sessionChoices([
    session("s1", "Pressing", 3),
    session("s2", "Boards", 0, 2),
    session("s3", "", 1),
    session("s4", "Talk", 2, 1),
    session("s5", "Empty", 0),
    null,
  ]);
  assert.deepEqual(choices, [
    { id: "s1", name: "Pressing", detail: "3 clips" },
    { id: "s2", name: "Boards", detail: "2 pictures" },
    { id: "s3", name: "Session", detail: "1 clip" },
    { id: "s4", name: "Talk", detail: "2 clips, 1 picture" },
  ]);
  assert.deepEqual(sessionChoices(undefined), []);
  assert.equal(sessionContents([{ media: "picture" }]), "1 picture");
});

test("with no session to join, or no list to read, the clip goes to a new session unasked", async () => {
  const asked = [];
  globalThis.fetch = async (path) => {
    asked.push(path);
    return { ok: true, json: async () => ({ sessions: [session("s5", "Empty", 0)] }) };
  };
  assert.deepEqual(await chooseSession("p 1", null), { sessionId: null, unasked: true });
  assert.deepEqual(asked, ["/api/editor-sessions/p%201"]);
  globalThis.fetch = async () => ({ ok: false, json: async () => ({ error: "broken" }) });
  assert.deepEqual(await chooseSession("p1", null, { count: 3 }), { sessionId: null, unasked: true });
  globalThis.fetch = async () => { throw new TypeError("Failed to fetch"); };
  assert.deepEqual(await chooseSession("p1", null), { sessionId: null, unasked: true });
});

test("a second press while the sessions are being read does nothing, so one clip is not sent twice", async () => {
  let answer;
  let reads = 0;
  globalThis.fetch = () => {
    reads += 1;
    return new Promise((resolve) => { answer = resolve; });
  };
  const first = chooseSession("p1", null);
  assert.equal(await chooseSession("p1", null), null);
  answer({ ok: true, json: async () => ({ sessions: [] }) });
  assert.deepEqual(await first, { sessionId: null, unasked: true });
  assert.equal(reads, 1);
});
