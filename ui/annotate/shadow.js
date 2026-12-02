// The shadow a player casts on the pitch (Move player, O3): grass that is darker than the grass round it, joined
// to the player's feet. It is not the player's pixels, but it belongs to the spot they stood on, so it is taken
// out with them and the patch left behind is lit grass. Pure and framework-free.

const SHADOW_FROM = 0.42; // darker than this share of the surrounding grass's brightness: not a shadow (a hole, dark kit)
const SHADOW_TO = 0.9; // brighter than this: the grass's own stripes and noise, not a shadow
const MAX_AREA = 4; // a shadow bigger than this many times the player is a shaded half of the pitch, not their shadow
const MIN_RING = 40; // grass pixels needed in the ring round the player to know how bright the pitch is there
const lum = (r, g, b) => 0.299 * r + 0.587 * g + 0.114 * b;

/**
 * The shadow of the player `body` (0/1 mask of `image`, {data, width, height}), as {mask, lit}: `mask` is 1 on each
 * shadow pixel and `lit` the brightness the grass would have there without it (one number: the pitch's round the
 * player). `isGrass(r, g, b)` says which pixels are pitch. `reach` is how far from the player a shadow may run
 * (pixels). Null when there is no shadow to speak of.
 */
export const findShadow = (image, body, isGrass, reach) => {
  const { data, width, height } = image;
  let [x0, y0, x1, y1] = [width, height, -1, -1];
  let area = 0;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (!body[y * width + x]) continue;
      area += 1;
      x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y);
    }
  }
  if (x1 < 0) return null;
  const inBox = (x, y, pad) => x >= x0 - pad && x <= x1 + pad && y >= y0 - pad && y <= y1 + pad;
  // How bright the pitch is round the player: the median of the grass in a ring just past where a shadow reaches.
  const [near, far] = [Math.round(reach), Math.round(reach) + 10];
  const ring = [];
  for (let y = Math.max(0, y0 - far); y <= Math.min(height - 1, y1 + far); y += 1) {
    for (let x = Math.max(0, x0 - far); x <= Math.min(width - 1, x1 + far); x += 1) {
      if (inBox(x, y, near) || !inBox(x, y, far)) continue;
      const i = (y * width + x) * 4;
      if (isGrass(data[i], data[i + 1], data[i + 2])) ring.push(lum(data[i], data[i + 1], data[i + 2]));
    }
  }
  if (ring.length < MIN_RING) return null;
  ring.sort((a, b) => a - b);
  const lit = ring[Math.floor(ring.length / 2)];
  // Dark grass within reach, joined to the player: grown outwards from the pixels touching them.
  const dark = new Uint8Array(width * height);
  for (let y = Math.max(0, y0 - near); y <= Math.min(height - 1, y1 + near); y += 1) {
    for (let x = Math.max(0, x0 - near); x <= Math.min(width - 1, x1 + near); x += 1) {
      const i = y * width + x;
      if (body[i]) continue;
      const [r, g, b] = [data[i * 4], data[i * 4 + 1], data[i * 4 + 2]];
      // Judged on the brightness averaged over 5x5 pixels, so the grass's own grain is not taken for shade.
      let [sum, n] = [0, 0];
      for (let dy = -2; dy <= 2; dy += 1) {
        for (let dx = -2; dx <= 2; dx += 1) {
          const [nx, ny] = [x + dx, y + dy];
          if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
          const j = (ny * width + nx) * 4;
          sum += lum(data[j], data[j + 1], data[j + 2]);
          n += 1;
        }
      }
      const share = sum / n / lit;
      if (isGrass(r, g, b) && share >= SHADOW_FROM && share <= SHADOW_TO) dark[i] = 1;
    }
  }
  const mask = new Uint8Array(width * height);
  const stack = [];
  const touch = (x, y) => {
    for (let dy = -1; dy <= 1; dy += 1) {
      for (let dx = -1; dx <= 1; dx += 1) {
        const [nx, ny] = [x + dx, y + dy];
        if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
        const n = ny * width + nx;
        if (dark[n] && !mask[n]) { mask[n] = 1; stack.push(n); }
      }
    }
  };
  for (let y = y0; y <= y1; y += 1) for (let x = x0; x <= x1; x += 1) if (body[y * width + x]) touch(x, y);
  while (stack.length) {
    const index = stack.pop();
    const x = index % width;
    touch(x, (index - x) / width);
  }
  let size = 0;
  for (let i = 0; i < mask.length; i += 1) size += mask[i];
  if (size < 12 || size > MAX_AREA * area) return null;
  return { mask, lit };
};
