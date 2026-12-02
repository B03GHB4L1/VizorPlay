// "Move player" on a freeze (docs/CODING_AND_PITCH_PLAN.md, O3): lift a player off the frozen frame and fill
// the place they stood with grass, so they can glide to where they should have been.
//
// The player's pixels come from the same grass mask that fits boxes (fit.js): whatever is not the pitch's
// colour, joined up, on the middle of the analyst's box. Where that cannot be told cleanly (two players
// touching, a line or the stands attached) nothing is cut and the reason is given; half a player is never moved.
//
// The empty spot is filled from the grass round it. Each missing pixel is estimated across the gap along its
// row and along its column; the direction whose two ends agree counts most, and a direction whose two ends are
// the same pitch line (both pale, not grass) wins outright, so a line crossing the gap carries straight on. The grass's grain is copied from the mirror image just outside the gap, so
// the patch is not a smooth smear. Pure and framework-free; the editor feeds it pixels cut from the video.

import { isGrass, playerBlob } from "./fit.js";
import { findShadow } from "./shadow.js";

const EDGE = 1; // the player's outline is grown by this many pixels for the blurred edge of the video
const HOLE = 3; // the gap to fill reaches this far past the player: compression rings round their outline
const MARGIN = 4; // the cut-out reaches this far past the hole, so the patch's soft edge has room

const grow = (mask, width, height, radius) => {
  let out = mask;
  for (let r = 0; r < radius; r += 1) {
    const next = new Uint8Array(out.length);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const i = y * width + x;
        next[i] = out[i] || (x > 0 && out[i - 1]) || (x < width - 1 && out[i + 1])
          || (y > 0 && out[i - width]) || (y < height - 1 && out[i + width]) ? 1 : 0;
      }
    }
    out = next;
  }
  return out;
};

/** A 3x3 average of a 0/1 mask, as 0-255: a soft edge one pixel wide. */
const feather = (mask, width, height) => {
  const out = new Uint8ClampedArray(mask.length);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let sum = 0;
      let count = 0;
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
          sum += mask[ny * width + nx];
          count += 1;
        }
      }
      out[y * width + x] = Math.round((sum / count) * 255);
    }
  }
  return out;
};

/**
 * Fill the pixels of `data` (RGBA, `width` x `height`) where `hole` is 1, from what is round them, in place.
 * Pixels outside the hole are never changed.
 */
export const fillHole = (data, hole, width, height, hue = undefined) => {
  const source = new Uint8ClampedArray(data); // estimates read the untouched picture
  const at = (x, y, c) => source[(y * width + x) * 4 + c];
  // The colour just past the gap's end, averaged over two pixels to steady the video's noise.
  const end = (x, y, dx, dy) => {
    let nx = x;
    let ny = y;
    while (nx >= 0 && ny >= 0 && nx < width && ny < height && hole[ny * width + nx]) { nx += dx; ny += dy; }
    if (nx < 0 || ny < 0 || nx >= width || ny >= height) return null;
    const fx = Math.min(width - 1, Math.max(0, nx + dx));
    const fy = Math.min(height - 1, Math.max(0, ny + dy));
    const far = hole[fy * width + fx] ? [nx, ny] : [fx, fy];
    return { x: nx, y: ny, colour: [0, 1, 2].map((c) => (at(nx, ny, c) + at(far[0], far[1], c)) / 2) };
  };
  const gap = (a, b) => Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2]);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (!hole[y * width + x]) continue;
      const left = end(x, y, -1, 0);
      const right = end(x, y, 1, 0);
      const up = end(x, y, 0, -1);
      const down = end(x, y, 0, 1);
      const guesses = [];
      for (const [a, b, along] of [[left, right, x], [up, down, y]]) {
        if (a && b) {
          const span = Math.max(1, Math.abs(b.x - a.x) + Math.abs(b.y - a.y));
          const t = (along - (a.x === b.x ? a.y : a.x)) / span;
          const colour = a.colour.map((v, c) => v + (b.colour[c] - v) * t);
          const agree = gap(a.colour, b.colour);
          const line = agree < 60 && !isGrass(...a.colour, hue) && !isGrass(...b.colour, hue);
          guesses.push({ colour, weight: (line ? 50 : 1) / ((agree + 12) * span) });
        } else if (a || b) {
          const one = a || b;
          guesses.push({ colour: one.colour, weight: 1 / ((60 + 12) * (Math.abs(one.x - x) + Math.abs(one.y - y) + 1)) });
        }
      }
      if (!guesses.length) continue;
      const total = guesses.reduce((sum, g) => sum + g.weight, 0);
      const colour = [0, 1, 2].map((c) => guesses.reduce((sum, g) => sum + g.colour[c] * g.weight, 0) / total);
      // Grain: the detail of the mirror pixel beyond the nearer side of the gap on this row (its difference
      // from its neighbours' average), so the patch has the same texture as the grass beside it.
      const side = left && right ? (x - left.x <= right.x - x ? left : right) : left || right;
      if (side) {
        const mx = side.x + (side.x - x);
        if (mx > 0 && mx < width - 1 && !hole[y * width + mx] && !hole[y * width + mx - 1] && !hole[y * width + mx + 1]) {
          for (let c = 0; c < 3; c += 1) colour[c] += 0.8 * (at(mx, y, c) - (at(mx - 1, y, c) + at(mx + 1, y, c)) / 2);
        }
      }
      const index = (y * width + x) * 4;
      data[index] = colour[0];
      data[index + 1] = colour[1];
      data[index + 2] = colour[2];
      data[index + 3] = 255;
    }
  }
  return data;
};

/**
 * Cut the player inside `rect` ([x0, y0, x1, y1] in `image`'s pixels) out of `image` ({data, width, height},
 * the frozen frame or a piece of it). `edges` names the sides of `image` that are the video's own edge.
 * Returns {box, feet, player, patch}: `box` the [x0, y0, x1, y1] both pictures cover in `image`'s pixels,
 * `feet` the [x, y] of the bottom of the player there, `player` the player on a see-through background and
 * `patch` the grass that covers the old spot (see-through away from it), each {data, width, height}.
 * Or {reason} when the player cannot be cut cleanly.
 */
export const cutOut = (image, rect, edges = {}, hues = null, cuts = []) => {
  const why = {};
  const blob = playerBlob(image, rect, edges, why, hues, cuts);
  if (!blob) return { reason: why.reason || "no player found" };
  const { data, width, height } = image;
  const body = grow(blob.member, width, height, EDGE);
  let hole = grow(body, width, height, HOLE);
  // The shadow they cast on the grass is part of the spot too: it is filled with lit grass, not left behind.
  let bodyHeight = 0;
  for (let y = 0, top = -1; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) if (body[y * width + x]) { if (top < 0) top = y; bodyHeight = y - top + 1; break; }
  }
  const shadow = findShadow(image, body, (r, g, b) => isGrass(r, g, b, blob.hue), Math.max(6, Math.round(bodyHeight * 0.5)));
  if (shadow) {
    const wide = grow(shadow.mask, width, height, 3);
    hole = hole.map((v, i) => (v || wide[i] ? 1 : 0));
  }
  let [x0, y0, x1, y1] = [width, height, -1, -1];
  let feetY = -1;
  let feetSum = 0;
  let feetCount = 0;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = y * width + x;
      if (hole[i]) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
      if (blob.member[i] && y >= feetY) {
        if (y > feetY) { feetY = y; feetSum = 0; feetCount = 0; }
        feetSum += x;
        feetCount += 1;
      }
    }
  }
  if (x1 < 0) return { reason: "no player found" };
  [x0, y0] = [Math.max(0, x0 - MARGIN), Math.max(0, y0 - MARGIN)];
  [x1, y1] = [Math.min(width, x1 + 1 + MARGIN), Math.min(height, y1 + 1 + MARGIN)];
  const cw = x1 - x0;
  const ch = y1 - y0;
  // The grass patch is worked out on the whole picture (it reads grass beyond the box), then cut to the box.
  const filled = fillHole(new Uint8ClampedArray(data), hole, width, height, blob.hue);
  const alpha = feather(body, width, height);
  const holeSoft = feather(hole, width, height);
  const player = new Uint8ClampedArray(cw * ch * 4);
  const patch = new Uint8ClampedArray(cw * ch * 4);
  for (let y = 0; y < ch; y += 1) {
    for (let x = 0; x < cw; x += 1) {
      const from = (y0 + y) * width + (x0 + x);
      const to = (y * cw + x) * 4;
      player.set([data[from * 4], data[from * 4 + 1], data[from * 4 + 2], alpha[from]], to);
      // Inside the gap the patch is solid; its last pixel fades into the frame so no seam shows.
      patch.set([filled[from * 4], filled[from * 4 + 1], filled[from * 4 + 2], hole[from] ? Math.max(holeSoft[from], 170) : 0], to);
    }
  }
  return {
    box: [x0, y0, x1, y1],
    feet: [feetCount ? feetSum / feetCount + 0.5 : (x0 + x1) / 2, feetY + 1],
    player: { data: player, width: cw, height: ch },
    patch: { data: patch, width: cw, height: ch },
  };
};

/** Why a player could not be cut, in words for the analyst. */
export const cutReason = (reason = "") => {
  if (/^shape/.test(reason)) return "Another player or a pitch line is touching them, so the outline is not clean.";
  if (/^thin/.test(reason)) return "A pitch line runs into them, so the outline is not clean.";
  if (/runs past the box/.test(reason)) return "Another player is touching them above or below, so the outline is not clean.";
  if (/runs on past|bigger than the box/.test(reason)) return "They run into the background or the crowd; draw the box tighter round them.";
  if (/not on the pitch|no pitch colour/.test(reason)) return "There is not enough grass round them to tell them apart.";
  if (/too small/.test(reason)) return "The player is too small to cut out; draw a bigger box round them.";
  return "No single player was found in the middle of the box; draw it round one player.";
};
