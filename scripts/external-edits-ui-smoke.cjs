const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const sharp = require('sharp');
const { launch } = require('./launch.cjs');
const { externalEditFixtures } = require('./external-edit-fixtures.cjs');

async function scenario(bulkAccept) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'photocull-external-ui-'));
  let app;
  try {
    const f = await externalEditFixtures(root, 11), errors = [], failedImages = [];
    app = await launch({ env: { ...process.env, PHOTOCULL_DATA_DIR: f.data } });
    const page = await app.firstWindow(); page.on('pageerror', error => errors.push(error.message));
    page.on('response', response => { if (/\/image\//.test(response.url()) && response.status() >= 400) failedImages.push(response.status()); });
    await page.evaluate(folder => window.loadTestFolder(folder), f.photos);
    await page.waitForFunction(() => document.querySelector('#count-external').textContent === '1 (10)');
    await page.locator('[data-filter="external"]').click();
    await page.locator('.proposal-card').first().waitFor();
    await page.locator('.grid-card').waitFor();
    assert.equal(await page.locator('.grid-card').count(), 1);
    assert.equal(await page.locator('.proposal-card').count(), 10);
    const linked = await page.locator('.grid-card').boundingBox(), proposed = await page.locator('#external-proposals').boundingBox();
    assert.ok(proposed.y >= linked.y + linked.height, 'proposals appear below existing edits');
    await page.evaluate(async () => {
      for (const image of document.querySelectorAll('.proposal-images img')) image.loading = 'eager';
      for (let frame = 0; frame < 20; frame++) {
        await api.visible(state.session.id, state.selected ? [state.selected] : []);
        await new Promise(requestAnimationFrame);
      }
      document.querySelector('#grid').scrollTop = document.querySelector('#grid').scrollHeight;
    });
    await page.waitForFunction(() => [...document.querySelectorAll('.proposal-images img')].every(image => image.complete && image.naturalWidth > 0));
    assert.deepEqual(failedImages, [], 'all original and proposed thumbnails survive visibility updates');
    await page.evaluate(() => { document.querySelector('#grid').scrollTop = 0; });
    if (bulkAccept) {
      await page.locator('.proposal-card').first().getByRole('button', { name: 'Reject', exact: true }).click();
      await page.waitForFunction(() => document.querySelector('#count-external').textContent === '1 (9)');
      await page.locator('#proposal-accept-all').click();
    } else {
      await page.locator('.proposal-card').first().getByRole('button', { name: 'Accept', exact: true }).click();
      await page.waitForFunction(() => document.querySelector('#count-external').textContent === '2 (9)');
      await page.locator('#proposal-reject-all').click();
    }
    const accepted = bulkAccept ? 10 : 2;
    await page.waitForFunction(n => document.querySelector('#count-external').textContent === String(n), accepted);
    assert.equal(await page.locator('#external-proposals').isVisible(), false);
    await page.evaluate(folder => window.loadTestFolder(folder), f.photos);
    await page.locator('[data-filter="external"]').click();
    await page.waitForFunction(() => document.querySelector('#external-proposals').hidden);
    await page.waitForFunction(n => document.querySelectorAll('.grid-card').length === n, accepted);
    assert.equal(await page.locator('#count-external').textContent(), String(accepted));
    assert.equal(await page.locator('.grid-card').count(), accepted);
    // An external save reaches the page only as an event, also while a hidden window gets no animation frames.
    const { file } = f.files[2], id = await page.evaluate(() => state.session.items.find(i => i.name === 'DSC003.ARW').id);
    const shows = async (selector, colour) => {
      await sharp({ create: { width: 120, height: 80, channels: 3, background: colour } }).tiff().toFile(file);
      const wanted = Object.values(colour), saved = page.evaluate(async ({ id, file }) => {
        const body = JSON.stringify({ method: 'develop-mark', params: [state.session.id, id, { tiff: file, editedBy: 'dehancer' }] });
        return (await (await fetch('/rpc' + location.search, { method: 'POST', body })).json()).ok;
      }, { id, file });
      await page.waitForFunction(({ selector, wanted }) => {
        const image = document.querySelector(selector); if (!image?.complete || !image.naturalWidth) return false;
        const ctx = Object.assign(document.createElement('canvas'), { width: 1, height: 1 }).getContext('2d'); ctx.drawImage(image, 0, 0, 1, 1);
        const pixel = ctx.getImageData(0, 0, 1, 1).data; return wanted.every((value, i) => Math.abs(value - pixel[i]) < 10);
      }, { selector, wanted }, { polling: 50, timeout: 10000 });
      assert.equal(await saved, true);
    };
    await page.evaluate(() => {
      // Resize observers run after a frame's callbacks and before its paint.
      const probe = document.body.appendChild(document.createElement('div')); probe.style.cssText = 'position:fixed;height:1px'; window.emptyPaints = 0;
      new ResizeObserver(() => { if (!document.querySelector('.grid-card')) emptyPaints++; }).observe(probe);
      const frame = n => { probe.style.width = `${n % 2 + 1}px`; requestAnimationFrame(() => frame(n + 1)); }; frame(0);
    });
    await shows('.grid-card[title="DSC003.ARW"] img', { r: 200, g: 20, b: 20 });
    assert.equal(await page.evaluate(() => emptyPaints), 0, 'the grid stays filled while its previews are replaced');
    await page.evaluate(id => { select(id); setMode('review'); window.requestAnimationFrame = () => 0; }, id);
    await shows('#review-image', { r: 20, g: 20, b: 200 });
    assert.deepEqual(errors, []);
  } finally {
    await app?.close(); await fs.rm(root, { recursive: true, force: true });
  }
}

(async () => { await scenario(false); await scenario(true); console.log('External edit proposal UI passed.'); })().catch(error => { console.error(error); process.exitCode = 1; });
