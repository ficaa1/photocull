const test = require('node:test');
const assert = require('node:assert/strict');
const G = require('../src/renderer/crop-geometry.js');

const rect = (x0, y0, x1, y1) => ({ x0, y0, x1, y1 });
function near(actual, expected) { assert.ok(Math.abs(actual - expected) < 1e-7, `${actual} ≠ ${expected}`); }
function nearRect(actual, expected) { for (const key of Object.keys(expected)) near(actual[key], expected[key]); }

test('normalized crop coordinates use independent horizontal and vertical pixel dimensions', () => {
  const pixels = rect(240, 80, 540, 300), normalized = rect(.4, .2, .9, .75);
  nearRect(G.toPixels(normalized, 600, 400), pixels);
  nearRect(G.toNormalized(pixels, 600, 400), normalized);
});

test('locked handles resize to 4:5 from the opposite corner or edge', () => {
  const w = 400, h = 300, start = { angle: 0, rect: rect(.25, 1 / 3, .45, 2 / 3) };
  const cases = {
    nw: [-16, -20, rect(84, 80, 180, 200)],
    ne: [16, -20, rect(100, 80, 196, 200)],
    se: [16, 20, rect(100, 100, 196, 220)],
    sw: [-16, 20, rect(84, 100, 180, 220)],
    n: [0, -20, rect(92, 80, 188, 200)],
    e: [16, 0, rect(100, 90, 196, 210)],
    s: [0, 20, rect(92, 100, 188, 220)],
    w: [-16, 0, rect(84, 90, 180, 210)],
  };
  for (const [handle, [dx, dy, expected]] of Object.entries(cases)) {
    nearRect(G.toPixels(G.drag(start, handle, dx, dy, w, h, 4 / 5).rect, w, h), expected);
  }
  nearRect(G.toPixels(G.drag(start, 'nw', 200, 200, w, h, 4 / 5).rect, w, h), rect(174, 192.5, 180, 200));
  nearRect(G.toPixels(G.drag(start, 'ne', 15, -15, w, h, null).rect, w, h), rect(100, 85, 195, 200));
});

test('straightening shrinks to the rotated image and returns a full crop to its original size', () => {
  const half = 50 / Math.SQRT2, initial = { rect: G.unit, angle: 0 };
  const turned = G.withAngle(initial, 45, 100, 100);
  nearRect(G.toPixels(turned.rect, 100, 100), rect(50 - half, 50 - half, 50 + half, 50 + half));
  nearRect(G.withAngle(turned, 0, 100, 100).rect, G.unit);
  const nearCorner = G.withAngle({ rect: rect(.1, .1, .7, .7), angle: 0 }, 45, 100, 100);
  const shrunk = (50 * Math.SQRT2 - 20) / 2;
  nearRect(G.toPixels(nearCorner.rect, 100, 100), rect(40 - shrunk, 40 - shrunk, 40 + shrunk, 40 + shrunk));
  const dragged = G.drag({ angle: 45, rect: rect(.4, .4, .6, .6) }, 'move', 300, 0, 100, 100);
  const x = 30 + 50 * Math.SQRT2;
  nearRect(G.toPixels(dragged.rect, 100, 100), rect(x - 10, 40, x + 10, 60));
  const stretched = G.drag({ angle: 45, rect: rect(.4, .4, .6, .6) }, 'nw', -300, -300, 100, 100, 1);
  const bound = (100 - 50 * Math.SQRT2) / 2;
  nearRect(G.toPixels(stretched.rect, 100, 100), rect(bound, bound, 60, 60));
});

test('a horizon line levels against the closest axis in either drawing direction', () => {
  assert.equal(G.horizonAngle(100, 10), -5.71);
  assert.equal(G.horizonAngle(-100, -10), -5.71);
  assert.equal(G.horizonAngle(10, 100), 5.71);
  assert.equal(G.horizonAngle(-10, -100, 3), 8.71);
  assert.equal(G.horizonAngle(100, -10, 44), 45);
});

test('a quarter turn composes with EXIF transforms, output flips and the crop frame', () => {
  const turns = ['FlipH', 'Transverse', 'FlipV', 'Transpose'];
  for (let i = 0; i < turns.length; i++) {
    assert.equal(G.turnOrientation(turns[i], 1), turns[(i + 1) % 4]);
    assert.equal(G.turnOrientation(turns[i], -1), turns[(i + 3) % 4]);
  }
  const settings = { orientation: 'Rotate90', crop: { geometry: { angle: 3, rect: rect(.25, .125, .625, .5) },
    aspect: [4, 5], flip_h: true, flip_v: false } };
  const turned = G.turnCrop(settings, 1);
  assert.deepEqual(turned, { orientation: 'Rotate180', crop: { geometry: { angle: 3, rect: rect(.5, .25, .875, .625) },
    aspect: [5, 4], flip_h: false, flip_v: true } });
  assert.deepEqual(G.turnCrop(turned, -1), settings);
  assert.deepEqual(G.orientedSize('Rotate90', 600, 400), [400, 600]);
  assert.deepEqual(G.sourceSize(6000, 4000, 1067, 1600), [4000, 6000]);
  assert.deepEqual(G.sourceSize(6000, 4000, 1600, 1067), [6000, 4000]);
  assert.deepEqual(G.mirrorCrop(settings.crop.geometry, true, false), { angle: -3, rect: rect(.375, .125, .75, .5) });
});

test('Review places a turned and flipped crop on the camera image or across the developed image', () => {
  const display = { x: 10, y: 20, width: 400, height: 200 };
  const settings = { orientation: 'Rotate90', crop: { geometry: { rect: rect(.25, .125, .75, .5), angle: 0 }, flip_h: true } };
  const camera = G.reviewCrop(display, settings, false);
  assert.deepEqual(camera.frame, { x: 50, y: 50, width: 100, height: 150 });
  camera.transform.forEach((x, i) => near(x, [0, 1, 1, 0, 10, 20][i]));
  const developed = G.reviewCrop(display, settings, true);
  assert.deepEqual(developed.frame, display);
  assert.deepEqual(developed.full, { x: -190, y: 20 - 200 / 3, width: 800, height: 1600 / 3 });
  assert.equal(G.reviewCrop(display, { crop: { geometry: { rect: G.unit, angle: 0 } } }, false), null);
});
