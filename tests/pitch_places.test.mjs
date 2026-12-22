import assert from "node:assert/strict";
import { test } from "node:test";
import { keepPlaces } from "../ui/analysis/pitch-places.js";

test("a pitch map drawn taller keeps its title and note the same distance from the pitch", () => {
  const layout = { height: 416, title: { text: "Event Trace", y: 0.91 },
    annotations: [{ text: "ATTACK ->", yref: "y", y: 100 }, { text: "note", yref: "paper", y: -0.08 }] };
  const margin = { t: 118, b: 116 };
  const { title, annotations } = keepPlaces(layout, 1100, margin);
  assert.ok(Math.abs((1 - title.y) * 1100 - 0.09 * 416) < 0.01); // pixels from the top
  assert.ok(Math.abs(annotations[1].y * (1100 - 234) + 0.08 * (416 - 234)) < 0.01); // and under the pitch
  assert.deepEqual(annotations[0], layout.annotations[0]);
  assert.equal(title.text, "Event Trace");
  assert.equal(keepPlaces(layout, 416, margin).title.y, 0.91);
  assert.deepEqual(keepPlaces({ height: 416 }, 1100, margin), {});
});
