// Where an Annotate button sends its clip (ui/annotate-target.js): only sessions of videos are offered, and with
// none to join (or no list to read) the clip goes to a new session without asking.
import assert from "node:assert/strict";
import { test } from "node:test";
import { chooseSession, sessionChoices } from "../ui/annotate-target.js";

const session = (id, name, clips, pictures = false) => ({ id, name, pictures, clips: Array.from({ length: clips }, (_, i) => ({ id: `${id}${i}` })) });

test("only sessions of videos with clips are offered, in the engine's order, with their clip count", () => {
  const choices = sessionChoices([
    session("s1", "Pressing", 3),
    session("s2", "Boards", 2, true), // pictures: a video cannot join it
    session("s3", "", 1),
    session("s4", "Empty", 0),
    null,
  ]);
  assert.deepEqual(choices, [
    { id: "s1", name: "Pressing", detail: "3 clips" },
    { id: "s3", name: "Session", detail: "1 clip" },
  ]);
  assert.deepEqual(sessionChoices(undefined), []);
});

test("with no session of videos to join, or no list to read, the clip goes to a new session unasked", async () => {
  const asked = [];
  globalThis.fetch = async (path) => {
    asked.push(path);
    return { ok: true, json: async () => ({ sessions: [session("s2", "Boards", 2, true)] }) };
  };
  assert.deepEqual(await chooseSession("p 1", null), { sessionId: null });
  assert.deepEqual(asked, ["/api/editor-sessions/p%201"]);
  globalThis.fetch = async () => ({ ok: false, json: async () => ({ error: "broken" }) });
  assert.deepEqual(await chooseSession("p1", null, { count: 3 }), { sessionId: null });
  globalThis.fetch = async () => { throw new TypeError("Failed to fetch"); };
  assert.deepEqual(await chooseSession("p1", null), { sessionId: null });
});
