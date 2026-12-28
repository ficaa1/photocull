// node scripts/navigation-benchmark.cjs [--index]
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const sharp = require('sharp');
const { launch } = require('./launch.cjs');

const filename = i => `DSC_${String(i).padStart(5, '0')}.JPG`;

async function measureIndex(page, photos, count) {
  await page.evaluate(() => window.photocull.settings({ writeSidecars: 'never' }));
  for (const phase of ['first', 'reopen']) {
    const elapsedMs = await page.evaluate(async ({ photos, count }) => {
      const start = performance.now();
      await window.loadTestFolder(photos);
      // An unindexed photo cannot satisfy this query, even though no photo has the tag.
      const search = document.getElementById('search');
      search.value = 'NOT tag:absent';
      search.dispatchEvent(new Event('input', { bubbles: true }));
      const status = document.getElementById('metadata-index-status'), view = document.getElementById('view-count');
      while (!status.hidden || view.textContent !== String(count)) {
        if (performance.now() - start > 60000) throw new Error(`Only ${view.textContent} of ${count} photos indexed`);
        await new Promise(requestAnimationFrame);
      }
      return Math.round(performance.now() - start);
    }, { photos, count });
    console.log(JSON.stringify({ photos: count, phase, elapsedMs }));
  }
}

async function main() {
  const indexing = process.argv.includes('--index');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'photocull-navigation-'));
  const photos = path.join(root, 'photos'), count = indexing ? 128 : 5000;
  let app, release;
  try {
    await fs.mkdir(photos);
    const width = indexing ? 720 : 360;
    const jpeg = await sharp({ create: { width, height: width * 2 / 3, channels: 3, background: '#738c62' } }).jpeg().toBuffer();
    for (let i = 1; i <= count; i += 32) {
      await Promise.all(Array.from({ length: Math.min(32, count - i + 1) }, (_, j) =>
        fs.writeFile(path.join(photos, filename(i + j)), jpeg)));
    }
    app = await launch({ env: { ...process.env, PHOTOCULL_DATA_DIR: path.join(root, 'state') }, viewport: { width: 1366, height: 768 } });
    const page = await app.firstWindow();
    await page.locator('#empty-open').waitFor();
    if (indexing) return await measureIndex(page, photos, count);
    // Keep background indexing from changing the workload between runs.
    const hold = new Promise(resolve => { release = resolve; });
    await page.route('**/rpc*', async route => {
      if (route.request().postDataJSON().method.startsWith('metadata')) await hold;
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

    // Measure synchronous key handling and layout, excluding paint, decoding and waiting for saves.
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
