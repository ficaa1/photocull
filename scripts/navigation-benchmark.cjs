// node scripts/navigation-benchmark.cjs
// Synchronous key handling and layout only. This excludes paint, image decoding and waiting for saves.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const sharp = require('sharp');
const { launch } = require('./launch.cjs');

const filename = i => `DSC_${String(i).padStart(5, '0')}.JPG`;

async function main() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'photocull-navigation-'));
  const photos = path.join(root, 'photos'), count = 5000;
  let app, release;
  try {
    await fs.mkdir(photos);
    const jpeg = await sharp({ create: { width: 360, height: 240, channels: 3, background: '#738c62' } }).jpeg().toBuffer();
    for (let i = 1; i <= count; i += 32) {
      await Promise.all(Array.from({ length: Math.min(32, count - i + 1) }, (_, j) =>
        fs.writeFile(path.join(photos, filename(i + j)), jpeg)));
    }
    app = await launch({ env: { ...process.env, PHOTOCULL_DATA_DIR: path.join(root, 'state') }, viewport: { width: 1366, height: 768 } });
    const page = await app.firstWindow();
    await page.locator('#empty-open').waitFor();
    // Keep background indexing from changing the workload between runs.
    const hold = new Promise(resolve => { release = resolve; });
    await page.route('**/rpc*', async route => {
      if (route.request().postDataJSON().method === 'metadata') await hold;
      await route.continue().catch(() => {});
    });
    await page.evaluate(async folder => {
      await window.photocull.settings({ writeSidecars: 'never' });
      await window.loadTestFolder(folder);
    }, photos);
    await page.locator('#review-image[data-complete=yes]').waitFor();
    await page.keyboard.press('Control+k');
    await page.locator('#command-query').fill('> ' + filename(4000));
    await page.keyboard.press('Enter');
    await page.locator('#image-viewport').focus();
    const current = page.locator('#photo-name');
    assert.equal(await current.textContent(), filename(4000));

    async function measure(mode, end, samples = 70) {
      const result = await page.evaluate(async ({ mode, samples }) => {
        const times = [], name = document.querySelector('#photo-name');
        for (let i = 0; i < samples + 10; i++) {
          if (i % 5 === 0) await new Promise(requestAnimationFrame);
          const key = mode === 'flags' ? (i % 2 ? 'x' : 'p') : 'ArrowRight';
          const code = key.length === 1 ? 'Key' + key.toUpperCase() : key;
          const event = new KeyboardEvent('keydown', { key, code, bubbles: true, cancelable: true });
          const start = performance.now();
          document.body.dispatchEvent(event);
          name.getBoundingClientRect();
          if (i >= 10) times.push(performance.now() - start);
          if (!event.defaultPrevented) throw new Error('Shortcut was ignored');
        }
        times.sort((a, b) => a - b);
        const percentile = p => Number(times[Math.ceil(p * samples) - 1].toFixed(2));
        return { mode, samples, medianMs: percentile(0.5), p95Ms: percentile(0.95) };
      }, { mode, samples });
      assert.equal(await current.textContent(), filename(end));
      console.log(JSON.stringify({ photos: count, ...result }));
    }
    await measure('review', 4080);
    await page.keyboard.press('g');
    await page.locator('.grid-card').first().waitFor();
    await measure('grid', 4160);
    await page.locator('#search').fill('DSC_');
    await page.locator('#toggle-sidebar').focus();
    await page.keyboard.press('e');
    await measure('search', 4240);
    await page.locator('#search').fill('');
    await page.locator('#image-viewport').focus();
    await measure('flags', 4290, 40);
    await page.waitForFunction(() => document.getElementById('save-status').textContent === 'Saved');
  } finally {
    release?.();
    await app?.close();
    await fs.rm(root, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
