const test = require('node:test'), assert = require('node:assert/strict');
const { guidePreviewSettings, guidePoint, displayPoint, setGuide } = require('../src/renderer/perspective-geometry.js');

test('guides use the full, lens-corrected portrait frame after user orientation and before crop flips', () => {
  const settings = { orientation: 'Rotate90', optics: { lens_profile: true }, geometry: { vertical: 30 },
    crop: { geometry: { rect: { x0: .2, y0: .3, x1: .7, y1: .8 }, angle: 9 }, flip_h: true, flip_v: false } };
  const preview = guidePreviewSettings(settings);
  assert.deepEqual(preview, { orientation: 'Rotate90', optics: { lens_profile: true },
    geometry: {}, crop: { flip_h: true, flip_v: false } });
  const portrait = { left: 30, top: 80, width: 200, height: 400 };
  assert.deepEqual(guidePoint(180, 180, portrait, preview.crop), { x: .25, y: .25 });
  assert.deepEqual(displayPoint({ x: .5, y: .75 }, portrait, preview.crop), { x: 130, y: 380 });
  const flipped = { flip_h: false, flip_v: true };
  assert.deepEqual(guidePoint(80, 380, portrait, flipped), { x: .25, y: .25 });
  assert.deepEqual(displayPoint({ x: .75, y: .25 }, portrait, flipped), { x: 180, y: 380 });
});

test('dragging a guide endpoint clamps it to the photo and can replace a guide when all four slots are used', () => {
  const bounds = { left: 10, top: 20, width: 320, height: 240 };
  const crop = { flip_v: true };
  const moved = guidePoint(500, -10, bounds, crop);
  assert.deepEqual(moved, { x: 1, y: 1 });
  const guides = Array.from({ length: 4 }, (_, i) => [{ x: i / 4, y: .25 }, { x: i / 4, y: .75 }]);
  const next = setGuide(guides, 1, [guides[1][0], moved]);
  assert.deepEqual(next, [guides[0], [{ x: .25, y: .25 }, { x: 1, y: 1 }], guides[2], guides[3]]);
  assert.equal(setGuide(guides, 4, next[1]), guides);
  assert.equal(setGuide(guides, 1, [moved, moved]), guides);
  assert.deepEqual(setGuide(guides.slice(0, 3), 3, next[1]).at(-1), next[1]);
});
