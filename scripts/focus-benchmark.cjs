// node scripts/focus-benchmark.cjs
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const sharp = require('sharp');
const { fixtures } = require('./fixtures.cjs');
const { launch } = require('./launch.cjs');
const { computeFocusPeaking, computeFocusMask } = require('../src/renderer/overlays.js');

const median = values => +values.sort((a, b) => a - b)[Math.floor(values.length / 2)].toFixed(1);

async function measurePixels(file, compute, width) {
  const { data, info } = await sharp(file).resize(width).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const times = [];
  let count;
  for (let i = -6; i < 21; i++) {
    const start = performance.now();
    count = compute(data, info.width, info.height).count;
    if (i >= 0) times.push(performance.now() - start);
  }
  console.log(JSON.stringify({ operation: compute.name, width, height: info.height, count, medianMs: median(times) }));
}

async function measureSlider(page, photos) {
  await page.locator('#empty-open').waitFor();
  await page.evaluate(folder => window.loadTestFolder(folder), photos);
  await page.locator('#tether-mode').click();
  await page.waitForFunction(() => document.getElementById('tether-histogram-source').textContent === 'DSC_0001.jpg');
  await page.locator('#tether-stage-mask').click();
  await page.locator('#tether-aids-popover-btn').click();
  const samples = await page.evaluate(async () => {
    const slider = document.getElementById('tether-mask-threshold'), layer = tether.layer;
    const nextFrame = () => new Promise(requestAnimationFrame);
    const samples = [], levels = [0.035, 0.025, 0.02, 0.01, 0.015, 0.03, 0.045];
    for (let i = 0; i < 28; i++) {
      await nextFrame();
      const start = performance.now();
      let last = start, gap = 0;
      slider.value = levels[i % levels.length];
      slider.dispatchEvent(new Event('input', { bubbles: true }));
      do {
        await nextFrame();
        const now = performance.now();
        gap = Math.max(gap, now - last);
        last = now;
        if (last - start > 10000) throw new Error('Focus Mask did not update');
      } while (!layer.analysisKey || !layer.analysis || layer.pending || layer.dirty);
      if (i >= levels.length) samples.push({ elapsed: last - start, gap, count: layer.analysis.mask });
    }
    return samples;
  });
  if (new Set(samples.map(s => s.count)).size < 2) throw new Error('Threshold changes had no effect');
  console.log(JSON.stringify({ operation: 'threshold', samples: samples.length,
    medianMs: median(samples.map(s => s.elapsed)), medianLongestFrameMs: median(samples.map(s => s.gap)),
    changesWithFrameOver50Ms: samples.filter(s => s.gap > 50).length }));
}

async function main() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'photocull-focus-'));
  let app;
  try {
    const photos = await fixtures(path.join(root, 'photos'), 1);
    const jpeg = path.join(photos, 'DSC_0001.jpg');
    await measurePixels(jpeg, computeFocusPeaking, 960);
    await measurePixels(jpeg, computeFocusMask, 1600);
    app = await launch({ env: { ...process.env, PHOTOCULL_DATA_DIR: path.join(root, 'state') } });
    await measureSlider(await app.firstWindow(), photos);
  } finally {
    await app?.close();
    await fs.rm(root, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
