'use strict';
const assert = require('assert');
const { hsToXy, xyToHs } = require('../lib/color');

const hueDist = (a, b) => Math.min(Math.abs(a - b), 360 - Math.abs(a - b));
for (const h of [0, 30, 60, 120, 180, 240, 300, 345]) {
  for (const s of [40, 70, 100]) {
    const { x, y } = hsToXy(h, s);
    const back = xyToHs(x, y);
    assert.ok(hueDist(back.h, h) <= 2, `hue ${h}/${s} -> ${back.h}`);
    assert.ok(Math.abs(back.s - s) <= 2, `sat ${h}/${s} -> ${back.s}`);
  }
}
const white = hsToXy(0, 0);
assert.ok(Math.abs(white.x - 0.3127) < 0.002 && Math.abs(white.y - 0.329) < 0.002, 'white point');
console.log('color tests passed');
