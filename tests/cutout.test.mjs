// "Move player": cutting a player off a frozen frame and filling their spot with grass (ui/annotate/cutout.js).
import assert from "node:assert/strict";
import { test } from "node:test";
import { cutOut, cutReason, fillHole } from "../ui/annotate/cutout.js";
import { isGrass, pitchHue } from "../ui/annotate/fit.js";

// A grass-coloured picture with noise, to which players and lines are added (as in fit.test.mjs).
const picture = (width, height) => {
  const data = new Uint8ClampedArray(width * height * 4);
  let seed = 7;
  const noise = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >> 8) % 40; };
  for (let i = 0; i < width * height; i += 1) {
    const n = noise();
    data.set([60 + n, 140 + n, 40 + (n >> 1), 255], i * 4);
  }
  const rect = (x, y, w, h, colour) => {
    for (let yy = y; yy < y + h; yy += 1) for (let xx = x; xx < x + w; xx += 1) data.set([...colour, 255], (yy * width + xx) * 4);
  };
  return { data, width, height, rect };
};
const player = (image, x, y, shirt = [30, 50, 170]) => {
  image.rect(x + 4, y, 8, 8, [225, 180, 150]); // head
  image.rect(x, y + 8, 16, 14, shirt);
  image.rect(x + 2, y + 24, 12, 8, [20, 20, 30]); // shorts
  image.rect(x + 3, y + 34, 4, 10, [240, 240, 240]); // socks
  image.rect(x + 9, y + 34, 4, 10, [240, 240, 240]);
  return [x, y, x + 16, y + 44];
};
const pixel = (data, width, x, y) => Array.from(data.slice((y * width + x) * 4, (y * width + x) * 4 + 4));

test("a lone player on grass is cut out whole, within a few pixels of their body", () => {
  const image = picture(120, 120);
  const [px0, py0, px1, py1] = player(image, 50, 40);
  const cut = cutOut(image, [42, 32, 74, 92]);
  assert.ok(!cut.reason, cut.reason);
  const [x0, y0, x1, y1] = cut.box;
  assert.ok(x0 <= px0 && y0 <= py0 && x1 >= px1 && y1 >= py1, `box ${cut.box} holds the player`);
  assert.ok(x0 >= px0 - 10 && y0 >= py0 - 10 && x1 <= px1 + 10 && y1 <= py1 + 10, `box ${cut.box} is tight`);
  // The shirt, head and socks are solid in the cut-out; grass well away from the body is see-through.
  const at = (x, y) => pixel(cut.player.data, cut.player.width, x - x0, y - y0);
  assert.equal(at(58, 50)[3], 255); // shirt
  assert.equal(at(58, 43)[3], 255); // head
  assert.equal(at(55, 80)[3], 255); // sock
  assert.equal(at(x0 + 1, y0 + 1)[3], 0); // grass in the corner
  // The feet are at the bottom of the socks, in the middle between them.
  assert.ok(Math.abs(cut.feet[1] - py1) <= 1, `feet at ${cut.feet}`);
  assert.ok(Math.abs(cut.feet[0] - (px0 + px1) / 2) <= 3, `feet at ${cut.feet}`);
});

test("the patch over the old spot is grass: no player-coloured pixels are left", () => {
  const image = picture(120, 120);
  player(image, 50, 40);
  const cut = cutOut(image, [42, 32, 74, 92]);
  const { data, width, height } = cut.patch;
  const hue = pitchHue(image.data);
  let covered = 0;
  for (let i = 0; i < width * height; i += 1) {
    const [r, g, b, a] = data.slice(i * 4, i * 4 + 4);
    if (a === 0) continue;
    covered += 1;
    assert.ok(isGrass(r, g, b, hue), `patch pixel ${[r, g, b]} at ${i % width},${Math.floor(i / width)} is grass`);
  }
  assert.ok(covered >= 16 * 44, `the patch covers the whole player (${covered} pixels)`);
});

test("a pitch line through the gap carries straight on in the patch", () => {
  const image = picture(80, 40);
  image.rect(0, 18, 80, 3, [235, 235, 235]); // a line across
  const hole = new Uint8Array(80 * 40);
  for (let y = 10; y < 30; y += 1) for (let x = 30; x < 46; x += 1) hole[y * 80 + x] = 1;
  const before = new Uint8ClampedArray(image.data);
  const hue = pitchHue(image.data);
  fillHole(image.data, hole, 80, 40, hue);
  for (let x = 30; x < 46; x += 1) {
    const [r, g, b] = pixel(image.data, 80, x, 19);
    assert.ok(r > 180 && g > 180 && b > 180, `line pixel at ${x} is ${[r, g, b]}`);
    const [gr, gg, gb] = pixel(image.data, 80, x, 13);
    assert.ok(isGrass(gr, gg, gb, hue), `grass above the line at ${x} is ${[gr, gg, gb]}`);
  }
  // Nothing outside the hole is touched.
  for (let i = 0; i < 80 * 40; i += 1) if (!hole[i]) assert.deepEqual(pixel(image.data, 80, i % 80, Math.floor(i / 80)), pixel(before, 80, i % 80, Math.floor(i / 80)));
});

test("two players touching are reported, not cut", () => {
  const image = picture(140, 120);
  player(image, 50, 40);
  player(image, 64, 42, [200, 30, 30]);
  const cut = cutOut(image, [44, 32, 76, 92]);
  assert.ok(cut.reason, "refused");
  assert.match(cutReason(cut.reason), /not clean|one player/);
  assert.equal(cut.player, undefined);
});

test("a box on bare grass finds no player", () => {
  const image = picture(100, 100);
  const cut = cutOut(image, [30, 20, 60, 80]);
  assert.ok(cut.reason);
  assert.match(cutReason(cut.reason), /one player|too small/);
});
