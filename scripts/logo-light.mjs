/**
 * Making a dark title logo readable on a dark screen.
 *
 * The apps draw a title's logo (its name as artwork) over the dark side of the
 * highlighted card. Most logos are drawn for that. Some are not: black or
 * near-black lettering made for a white poster, which on a TV is a shape you
 * can barely see. scripts/build-logos.mjs finds those and saves a lighter
 * copy; this file is the part that decides what to change and to what.
 *
 * The rules lean towards leaving a logo alone:
 *   - Only parts that are dim all through are lifted. A dark outline around
 *     light letters, or a dark plate behind them, is there to set the letters
 *     off, and lifting it would erase them.
 *   - A vivid red or blue is low in luminance but reads fine on black, so it
 *     does not count as dim.
 *   - A logo is changed only when nearly all of its dim area can be lifted.
 *     Half a word turned white next to half left dark is worse than before.
 *
 * Works on raw RGBA pixels and touches no file or network, so the tests run
 * it offline.
 */

const LINEAR = Array.from({ length: 256 }, (_, i) => {
  const v = i / 255;
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
});

/** Relative luminance of an sRGB colour, 0 (black) to 1 (white). */
export function luminance(r, g, b) {
  return 0.2126 * LINEAR[r] + 0.7152 * LINEAR[g] + 0.0722 * LINEAR[b];
}

const clamp01 = v => Math.max(0, Math.min(1, v));

// Hard to see on a near-black screen: low in luminance and in its strongest channel.
const isDim = (r, g, b, y) => y < 0.16 && Math.max(r, g, b) < 140;
// Plainly dark. A logo is only worth changing when a real share of it is this.
const isDark = (r, g, b, y) => y < 0.10 && Math.max(r, g, b) < 128;
const isLight = y => y >= 0.30;

const VISIBLE_ALPHA = 24;            // of 255; fainter pixels are fringe, not shape
const MIN_DARK_SHARE = 0.05;         // of the logo's area: less is not worth a copy
const MIN_DIM_COVERED = 0.6;         // of the logo's dim area must be liftable
const PART_DIM_SHARE = 0.85;         // a part is "dim all through" from here
const PART_LIGHT_SHARE = 0.03;       // more light than this inside a part: leave it

/**
 * The colour a pixel of a lifted part becomes. Continuous in its input, so a
 * gradient stays a gradient.
 *   greys and near-blacks -> near-white, keeping a little of the shading
 *   colours               -> the same hue at full strength, then towards
 *                            white until it reads
 */
export function liftedColour(r, g, b) {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const grey = Math.round(228 + ((r + g + b) / 3 / 255) * 27);

  let cr = r, cg = g, cb = b;
  if (max > 0 && max < 235) {
    const k = 235 / max;
    cr = Math.min(255, r * k); cg = Math.min(255, g * k); cb = Math.min(255, b * k);
  }
  for (let i = 0; i < 12 && luminance(Math.round(cr), Math.round(cg), Math.round(cb)) < 0.22; i++) {
    cr += (255 - cr) * 0.15; cg += (255 - cg) * 0.15; cb += (255 - cb) * 0.15;
  }

  // How much real colour the pixel has. A near-black pixel has no usable hue,
  // whatever its channels say.
  const saturation = max === 0 ? 0 : (max - min) / max;
  const t = clamp01((saturation - 0.15) / 0.20) * clamp01((max - 28) / 40);
  return [
    Math.round(grey + (cr - grey) * t),
    Math.round(grey + (cg - grey) * t),
    Math.round(grey + (cb - grey) * t),
  ];
}

/**
 * Split the logo into its separate parts (letters, marks) and decide which to
 * lift.
 *
 * @param {Uint8Array} data   RGBA, 4 bytes a pixel, straight alpha
 * @returns {{ label: Int32Array, lift: boolean[], worthIt: boolean, stats: object }}
 */
export function planLift(data, width, height) {
  const n = width * height;
  const label = new Int32Array(n).fill(-1);
  const parts = [];
  const stack = [];

  for (let start = 0; start < n; start++) {
    if (label[start] !== -1 || data[start * 4 + 3] < VISIBLE_ALPHA) continue;
    const id = parts.length;
    const part = { area: 0, dim: 0, dark: 0, light: 0 };
    label[start] = id;
    stack.push(start);
    while (stack.length) {
      const p = stack.pop();
      const x = p % width;
      const y = (p - x) / width;
      const o = p * 4;
      const alpha = data[o + 3] / 255;
      const r = data[o], g = data[o + 1], b = data[o + 2];
      const lum = luminance(r, g, b);
      part.area += alpha;
      if (isDim(r, g, b, lum)) part.dim += alpha;
      if (isDark(r, g, b, lum)) part.dark += alpha;
      if (isLight(lum)) part.light += alpha;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx, ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
          const q = ny * width + nx;
          if (label[q] === -1 && data[q * 4 + 3] >= VISIBLE_ALPHA) { label[q] = id; stack.push(q); }
        }
      }
    }
    parts.push(part);
  }

  const lift = parts.map(p => p.dim / p.area >= PART_DIM_SHARE && p.light / p.area <= PART_LIGHT_SHARE);
  const sum = pick => parts.reduce((total, p, i) => total + pick(p, i), 0);
  const area = sum(p => p.area) || 1;
  const dimAll = sum(p => p.dim);
  const dimLifted = sum((p, i) => (lift[i] ? p.dim : 0));
  const darkLifted = sum((p, i) => (lift[i] ? p.dark : 0));

  const stats = {
    parts: parts.length,
    dim: +(dimAll / area).toFixed(3),
    darkLifted: +(darkLifted / area).toFixed(3),
    dimCovered: +(dimAll ? dimLifted / dimAll : 0).toFixed(3),
  };
  const worthIt = darkLifted / area >= MIN_DARK_SHARE && dimLifted / (dimAll || 1) >= MIN_DIM_COVERED;
  return { label, lift, worthIt, stats };
}

/**
 * A lighter copy of the logo's pixels, or null when it should be left as it is.
 *
 * @param {Uint8Array} data   RGBA, straight alpha
 * @returns {{ pixels: Uint8Array|null, stats: object }}
 */
export function lightenLogo(data, width, height) {
  const { label, lift, worthIt, stats } = planLift(data, width, height);
  if (!worthIt) return { pixels: null, stats };

  const out = Uint8Array.from(data);
  const n = width * height;
  for (let p = 0; p < n; p++) {
    let id = label[p];
    if (id === -1) {
      // The faint fringe around a lifted part belongs to it.
      if (data[p * 4 + 3] === 0) continue;
      const x = p % width;
      const y = (p - x) / width;
      for (let dy = -1; dy <= 1 && id === -1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx, ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
          const q = label[ny * width + nx];
          if (q !== -1 && lift[q]) { id = q; break; }
        }
      }
      if (id === -1) continue;
    }
    if (!lift[id]) continue;
    const o = p * 4;
    const [r, g, b] = liftedColour(data[o], data[o + 1], data[o + 2]);
    out[o] = r; out[o + 1] = g; out[o + 2] = b;
  }
  return { pixels: out, stats };
}
