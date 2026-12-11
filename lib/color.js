'use strict';

// Conversions between HomeKit's hue/saturation and Hue's CIE 1931 xy colour space.
// The bridge clamps xy values to each light's gamut itself, so we don't need to.

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

function hsvToRgb(h, s, v) {
  h = ((h % 360) + 360) % 360;
  const c = v * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = v - c;
  let r, g, b;
  if (h < 60) [r, g, b] = [c, x, 0];
  else if (h < 120) [r, g, b] = [x, c, 0];
  else if (h < 180) [r, g, b] = [0, c, x];
  else if (h < 240) [r, g, b] = [0, x, c];
  else if (h < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  return [r + m, g + m, b + m];
}

function rgbToHsv(r, g, b) {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  let h = 0;
  if (d !== 0) {
    if (max === r) h = 60 * (((g - b) / d) % 6);
    else if (max === g) h = 60 * ((b - r) / d + 2);
    else h = 60 * ((r - g) / d + 4);
  }
  if (h < 0) h += 360;
  return [h, max === 0 ? 0 : d / max, max];
}

const toLinear = (v) => (v > 0.04045 ? Math.pow((v + 0.055) / 1.055, 2.4) : v / 12.92);
const fromLinear = (v) => (v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055);

function rgbToXy(r, g, b) {
  r = toLinear(r);
  g = toLinear(g);
  b = toLinear(b);
  const X = r * 0.4124 + g * 0.3576 + b * 0.1805;
  const Y = r * 0.2126 + g * 0.7152 + b * 0.0722;
  const Z = r * 0.0193 + g * 0.1192 + b * 0.9505;
  const sum = X + Y + Z;
  if (sum === 0) return { x: 0.3127, y: 0.329 }; // D65 white point
  return { x: round4(X / sum), y: round4(Y / sum) };
}

function xyToRgb(x, y) {
  if (!y) return [1, 1, 1];
  const Y = 1;
  const X = (x / y) * Y;
  const Z = ((1 - x - y) / y) * Y;
  let r = X * 3.2406 - Y * 1.5372 - Z * 0.4986;
  let g = -X * 0.9689 + Y * 1.8758 + Z * 0.0415;
  let b = X * 0.0557 - Y * 0.204 + Z * 1.057;
  r = Math.max(0, r);
  g = Math.max(0, g);
  b = Math.max(0, b);
  const max = Math.max(r, g, b) || 1;
  return [fromLinear(r / max), fromLinear(g / max), fromLinear(b / max)].map((v) => clamp(v, 0, 1));
}

const round4 = (v) => Math.round(v * 10000) / 10000;

/** HomeKit hue (0-360) + saturation (0-100) -> Hue xy */
function hsToXy(hue, sat) {
  const [r, g, b] = hsvToRgb(hue, clamp(sat, 0, 100) / 100, 1);
  return rgbToXy(r, g, b);
}

/** Hue xy -> HomeKit { h: 0-360, s: 0-100 } */
function xyToHs(x, y) {
  const [h, s] = rgbToHsv(...xyToRgb(x, y));
  return { h: clamp(Math.round(h), 0, 360), s: clamp(Math.round(s * 100), 0, 100) };
}

module.exports = { hsToXy, xyToHs, clamp };
