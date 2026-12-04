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

test("a tall player with a thin neck keeps their entire head in the cut-out", () => {
  // Real broadcast players (>= 50 px tall) trigger morphological opening (radius 1-2), which
  // erodes a 2 px neck and previously chopped the head off right above the shoulders.
  const image = picture(160, 160);
  image.rect(74, 30, 10, 11, [225, 180, 150]); // head (y 30..40)
  image.rect(78, 41, 2, 4, [215, 170, 140]);   // 2 px thin neck (y 41..44)
  image.rect(68, 45, 22, 24, [30, 50, 170]);   // shirt (y 45..68)
  image.rect(70, 69, 18, 12, [20, 20, 30]);    // shorts (y 69..80)
  image.rect(72, 81, 5, 16, [240, 240, 240]);  // left sock (y 81..96)
  image.rect(81, 81, 5, 16, [240, 240, 240]);  // right sock (y 81..96)
  const cut = cutOut(image, [60, 24, 98, 102]);
  assert.ok(!cut.reason, cut.reason);
  assert.ok(cut.box[1] <= 30, `box top ${cut.box[1]} reaches the top of the head (30)`);
  assert.equal(opaque(cut, 79, 32), 255, "top of head is solid");
  assert.equal(opaque(cut, 79, 36), 255, "middle of head is solid");
  assert.equal(opaque(cut, 79, 55), 255, "shirt is solid");
});

test("a player whose head is slightly detached by a collar/shadow gap keeps their head", () => {
  const image = picture(160, 160);
  image.rect(74, 30, 10, 10, [225, 180, 150]); // head (y 30..39), 4 px gap above shirt
  image.rect(68, 44, 22, 24, [30, 50, 170]);   // shirt (y 44..67)
  image.rect(70, 68, 18, 12, [20, 20, 30]);    // shorts
  image.rect(72, 80, 5, 16, [240, 240, 240]);  // left sock
  image.rect(81, 80, 5, 16, [240, 240, 240]);  // right sock
  const cut = cutOut(image, [60, 24, 98, 102]);
  assert.ok(!cut.reason, cut.reason);
  assert.ok(cut.box[1] <= 30, `box top ${cut.box[1]} reaches the detached head (30)`);
  assert.equal(opaque(cut, 79, 34), 255, "detached head is re-attached");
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

// Players on pitch lines (asked 2026-12-02): the line is taken out of the player, not the player refused.
const line = (image, y0, y1, thickness = 3, colour = [235, 235, 235]) => {
  // A straight line from (0, y0) to (width, y1).
  for (let x = 0; x < image.width; x += 1) {
    const y = Math.round(y0 + ((y1 - y0) * x) / image.width);
    for (let k = 0; k < thickness; k += 1) image.rect(x, y + k, 1, 1, colour);
  }
};
const opaque = (cut, x, y) => pixel(cut.player.data, cut.player.width, x - cut.box[0], y - cut.box[1])[3];

test("a player standing on a line is cut out without the line", () => {
  const image = picture(140, 120);
  line(image, 82, 82);
  player(image, 60, 40); // socks end at y = 84, on the line
  const cut = cutOut(image, [52, 32, 84, 92]);
  assert.ok(!cut.reason, cut.reason);
  assert.equal(opaque(cut, 66, 60), 255); // shirt
  assert.ok(opaque(cut, 64, 78) >= 128, "the sock is kept"); // its edge is softened
  // The line beside them is not part of the player, and goes on straight through the patch.
  const [x0, , x1] = cut.box;
  assert.ok(x0 >= 50 && x1 <= 90, `box ${cut.box} stops at the player, not along the line`);
  const patch = (x, y) => pixel(cut.patch.data, cut.patch.width, x - cut.box[0], y - cut.box[1]);
  const [r, g, b] = patch(68, 83);
  assert.ok(r > 170 && g > 170 && b > 170, `the line carries on under where they stood: ${[r, g, b]}`);
});

test("a white-shirted player a line runs through keeps all of their shirt", () => {
  const image = picture(140, 120);
  player(image, 60, 40, [238, 238, 238]); // white shirt, y 48 to 61
  line(image, 53, 53, 3, [232, 232, 232]); // across the shirt
  const cut = cutOut(image, [52, 32, 84, 92]);
  assert.ok(!cut.reason, cut.reason);
  for (let x = 62; x < 74; x += 1) assert.equal(opaque(cut, x, 54), 255, `shirt at ${x},54 is kept`);
  assert.equal(opaque(cut, 66, 70), 255); // shorts: the legs were not split off
  assert.ok(cut.box[0] >= 48 && cut.box[2] <= 92, `box ${cut.box} stops at the player`);
});

test("a slanted line under a player is taken out too", () => {
  const image = picture(140, 120);
  line(image, 70, 95);
  player(image, 60, 38);
  const cut = cutOut(image, [52, 30, 84, 90]);
  assert.ok(!cut.reason, cut.reason);
  assert.ok(cut.box[0] >= 48 && cut.box[2] <= 92, `box ${cut.box} stops at the player`);
});

test("two players touching on a line are still refused", () => {
  const image = picture(140, 120);
  line(image, 82, 82);
  player(image, 50, 40);
  player(image, 64, 42, [200, 30, 30]);
  assert.ok(cutOut(image, [44, 32, 76, 92]).reason);
});

// From the halfway line of a real broadcast (2026-12-02): half the pitch in sun, half in shade.
const sunAndShade = (width, height, sunTo) => {
  const image = picture(width, height);
  let seed = 11;
  const noise = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >> 8) % 20; };
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const n = noise();
      // Sunlit grass is yellow-green; the shade, which covers most of the frame, is a darker blue-green.
      const colour = y < sunTo ? [150 + n, 190 + n, 95 + (n >> 1)] : [40 + (n >> 1), 68 + n, 48 + (n >> 1)];
      image.data.set([...colour, 255], (y * width + x) * 4);
    }
  }
  return image;
};
const column = (image, x, thickness = 3, colour = [200, 215, 190]) => {
  for (let y = 0; y < image.height; y += 1) for (let k = 0; k < thickness; k += 1) image.rect(x + k, y, 1, 1, colour);
};

test("a player in the sun on a line, with most of the pitch in shade, is cut out", () => {
  const image = sunAndShade(160, 200, 90);
  column(image, 64);
  player(image, 62, 30); // stands on the line, all of them in the sun
  const cut = cutOut(image, [52, 20, 88, 82]);
  assert.ok(!cut.reason, cut.reason && cutReason(cut.reason));
  assert.equal(opaque(cut, 70, 40), 255); // shirt
  assert.ok(cut.box[3] <= 82, `box ${cut.box} stays out of the shade`);
});

test("a box that would run on into the next player down is refused, not stretched", () => {
  const image = picture(140, 160);
  player(image, 60, 30);
  player(image, 61, 74, [200, 30, 30]); // their head just under the first player's boots
  image.rect(66, 73, 4, 2, [240, 240, 240]); // a boot on the head: the two are joined
  const cut = cutOut(image, [54, 24, 82, 80]);
  assert.ok(cut.reason, `refused, not ${cut.box}`);
  assert.match(cutReason(cut.reason), /touching/);
});

// Splitting overlapping players by hand (asked 2026-12-02): a line drawn where they meet is a wall.
test("two overlapping players are refused, and cut apart along a line drawn where they meet", () => {
  const image = picture(160, 120);
  player(image, 50, 40);
  player(image, 67, 40, [200, 30, 30]); // shoulder to shoulder with the first
  const rect = [44, 32, 72, 92]; // round the blue one
  assert.ok(cutOut(image, rect).reason, "refused without a divider");
  const cut = cutOut(image, rect, {}, null, [[66.5, 28, 66.5, 92]]);
  assert.ok(!cut.reason, cut.reason && cutReason(cut.reason));
  assert.equal(opaque(cut, 55, 60), 255); // the blue shirt
  assert.equal(opaque(cut, 70, 60), 0); // nothing of the red player came with them
  assert.equal(opaque(cut, 55, 34), 0); // nor the grass above them
});

test("a divider that does not separate anything changes nothing, and a slanted one cuts a slanted join", () => {
  const image = picture(140, 120);
  player(image, 60, 40);
  const alone = cutOut(image, [52, 32, 84, 92]);
  const far = cutOut(image, [52, 32, 84, 92], {}, null, [[20, 10, 20, 110]]); // well away from them
  assert.deepEqual(far.box, alone.box);
  const two = picture(160, 120);
  player(two, 50, 40);
  player(two, 66, 40, [200, 30, 30]);
  assert.ok(cutOut(two, [44, 32, 72, 92]).reason);
  const slanted = cutOut(two, [44, 32, 72, 92], {}, null, [[69, 28, 64, 92]]);
  assert.ok(!slanted.reason, slanted.reason && cutReason(slanted.reason));
});

test("the shadow a player casts is cleared from the patch, lit grass in its place", () => {
  const image = picture(130, 120);
  player(image, 50, 40);
  const dark = (x, y, w, h) => {
    for (let yy = y; yy < y + h; yy += 1) {
      for (let xx = x; xx < x + w; xx += 1) {
        const i = (yy * 130 + xx) * 4;
        for (let c = 0; c < 3; c += 1) image.data[i + c] = Math.round(image.data[i + c] * 0.65);
      }
    }
  };
  dark(63, 80, 24, 8); // a shadow running out from their boots
  const cut = cutOut(image, [42, 32, 74, 92]);
  assert.ok(!cut.reason, cut.reason);
  const [x0, y0, x1, y1] = cut.box;
  assert.ok(x1 >= 87 && y1 >= 88, `the cut reaches the shadow (${cut.box})`);
  const patch = (x, y) => pixel(cut.patch.data, cut.patch.width, x - x0, y - y0);
  for (const [x, y] of [[70, 84], [80, 84], [84, 82]]) {
    const [, g, , a] = patch(x, y);
    assert.ok(a >= 170 && g >= 125, `shadow pixel ${x},${y} is lit grass in the patch (g ${g}, alpha ${a})`);
  }
});

test("a darker stripe of pitch that is not joined to the player is left alone", () => {
  const image = picture(130, 120);
  player(image, 50, 40);
  for (let y = 100; y < 112; y += 1) for (let x = 20; x < 110; x += 1) {
    const i = (y * 130 + x) * 4;
    for (let c = 0; c < 3; c += 1) image.data[i + c] = Math.round(image.data[i + c] * 0.7);
  }
  const cut = cutOut(image, [42, 32, 74, 92]);
  assert.ok(cut.box[3] < 100, `the stripe is not taken for a shadow (${cut.box})`);
});
