// Browser renderer and Node planning smoke. Native tests exercise the Rust encoders separately.
const { launch } = require('./launch.cjs');
const fs = require('node:fs/promises'), path = require('node:path'), os = require('node:os'), assert = require('node:assert/strict');
const sharp = require('sharp');
const { createHash } = require('node:crypto');
async function main() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'photocull-image-export-ui-'));
  const photos = path.join(root, 'photos'), out = path.join(root, 'out'), reports = path.resolve(process.argv[2] || 'artifacts/image-export');
  await fs.mkdir(photos); await fs.mkdir(out); await fs.mkdir(reports, { recursive: true });
  const profileBytes = Buffer.alloc(132);
  profileBytes.writeUInt32BE(profileBytes.length);
  profileBytes.write('mntrRGB XYZ ', 12);
  profileBytes.write('acsp', 36);
  const profilePath = path.join(root, 'studio.icc'), description = 'Studio Proof RGB';
  const installedProfile = { path: profilePath, description };
  const profile = { ...installedProfile, size: profileBytes.length, sha256: createHash('sha256').update(profileBytes).digest('hex') };
  await fs.writeFile(profilePath, profileBytes);
  const header = path.join(photos, 'a.jpg'), embedded = path.join(photos, 'b.jpg');
  const jpeg = (width, height, file) => sharp({ create: { width, height, channels: 3, background: '#456789' } }).jpeg().toFile(file);
  await jpeg(16, 16, header); await jpeg(96, 64, embedded);
  const exif = new (require('exiftool-vendored').ExifTool)();
  try { await exif.write(header, { 'Orientation#': 6 }, { writeArgs: ['-overwrite_original', '-ThumbnailImage<=' + embedded] }); }
  finally { await exif.end(); }
  await fs.rename(header, path.join(photos, 'a.ARW'));
  const app = await launch({ env: { ...process.env, PHOTOCULL_DATA_DIR: path.join(root, 'state') } });
  const page = await app.firstWindow(), errors = [];
  page.on('pageerror', e => errors.push(e.message));
  try {
    await page.exposeFunction('makeProofImage', async (width, height, format) => ({
      width, height, bytes: Array.from(await sharp({
        create: { width, height, channels: 3, background: '#456789' },
      }).toFormat(format).toBuffer()),
    }));
    const bridge = await fs.readFile(path.join(__dirname, '../src/renderer/bridge.js'), 'utf8');
    await page.route('**/bridge.js', route => route.fulfill({ contentType: 'text/javascript', body: bridge + `
(() => {
  window.proofCalls = [];
  window.proofCancels = [];
  window.photocull = { ...window.photocull, canDevelop: true,
    proofRender: async request => {
      window.proofCalls.push(request);
      if (window.holdProof) {
        window.holdProof = false;
        await new Promise(resolve => { window.releaseProof = resolve; });
      }
      const { format } = request.options, width = request.options.resize.value;
      const { height, bytes } = await window.makeProofImage(width, Math.round(width * 2 / 3), format);
      return { width, height, capped: false, blob: new Blob([new Uint8Array(bytes)], { type: 'image/' + format }) };
    },
    proofCancel: async id => { window.proofCancels.push(id); window.releaseProof?.(); },
  };
})();` }));
    const source = await fs.readFile(path.join(__dirname, '../src/renderer/export.js'), 'utf8');
    await page.route('**/export.js', route => route.fulfill({ contentType: 'text/javascript', body: source + `\nconst realExportInit = PhotoCullExport.init;
PhotoCullExport.init = context => {
  let progress, finish, finishBatch;
  window.exportCalls = [];
  window.exportBatches = [];
  window.continueBatch = () => finishBatch(false);
  return realExportInit({ ...context, api: { ...context.api, canDevelop: true, desktop: true,
    installedExportProfiles: async () => [${JSON.stringify(installedProfile)}],
    readExportProfile: async path => {
      if (path !== ${JSON.stringify(profilePath)}) throw new Error('Unexpected ICC profile path.');
      return ${JSON.stringify(profile)};
    },
    pickWatermarkImage: async () => '/logos/studio.png',
    watermarkPreview: () => window.readLogo(),
    pickFolder: async () => ${JSON.stringify(out)},
    onExportProgress: callback => { progress = callback; },
    exportPhotos: async (...args) => {
      window.exportCalls.push(args); if (window.stringError) throw 'Native export failed.'; progress({ done: 0, total: args[1].length, name: 'a.jpg' });
      if (window.waitForCancel) return new Promise(resolve => { finish = () => resolve({ results: args[1].map(i => ({ id: i.id, status: 'cancelled' })) }); });
      await new Promise(resolve => setTimeout(resolve, 150));
      return { cleanup: {items:context.state.session.items.map(i=>({id:i.id,externalEdit:false,developed:false,tiff:null,editedBy:null,developRevision:1})),failures:[]}, results: args[1].map((i, n) => ({ id: i.id, status: window.failSecond && n === 1 ? 'failed' : 'exported', error: window.failSecond && n === 1 ? 'Test codec failure' : undefined })) };
    },
    exportPhotoBatch: async (session, sources, presets) => {
      window.exportBatches.push({ session, sources, presets });
      const completed = [];
      for (const [presetIndex, preset] of presets.entries()) {
        const files = preset.destinations.flatMap((dest, i) => dest ? [{ id: sources[i].id, dest }] : []);
        progress({ presetIndex, done: 0, total: files.length });
        const cancelled = await new Promise(resolve => { finishBatch = resolve; });
        finishBatch = null;
        if (cancelled) {
          completed.push({ results: files.map(({ id }) => ({ id, status: 'cancelled' })) });
          return { presets: completed, cancelled: true };
        }
        for (const { dest } of files) await window.writeBatchOutput(dest, preset.options.format);
        completed.push({ results: files.map(({ id }) => ({ id, status: 'exported' })) });
        progress({ presetIndex, done: files.length, total: files.length });
      }
      return { presets: completed, cancelled: false };
    },
    developCancel: async () => { if (finishBatch) finishBatch(true); else finish?.(); },
    revealDestination: async folder => { window.revealed = true; window.revealedFolder = folder; },
  } });
};` }));
    const logo = path.join(root, 'studio.png');
    const writeLogo = color => sharp({ create: { width: 2, height: 2, channels: 4, background: color } }).png().toFile(logo);
    await page.exposeFunction('readLogo', async () => Array.from(await fs.readFile(logo)));
    await page.exposeFunction('writeBatchOutput', async (file, format) => {
      assert.ok(file.startsWith(out + path.sep));
      await fs.mkdir(path.dirname(file), { recursive: true });
      const image = sharp({ create: { width: 2, height: 2, channels: 3, background: '#456789' } });
      await image.toFormat(format).toFile(file);
    });
    await page.reload();
    await page.evaluate(() => photocull.settings({ rawRendering: 'off' }));
    await page.evaluate(folder => window.loadTestFolder(folder, false), photos);
    await page.keyboard.press('Control+a'); await page.keyboard.press('p');
    await page.waitForFunction(() => document.querySelector('#count-pick').textContent === '2');
    await page.keyboard.press('Control+a');
    await page.keyboard.press('Control+Shift+E');
    await page.locator('#image-export-dialog').waitFor();
    assert.equal(await page.locator('#image-export-scope').inputValue(), 'selection');
    assert.equal(await page.locator('#image-export-start').textContent(), 'Export 2 JPEGs');
    await page.locator('#image-export-close').click();
    await page.locator('.film-card[aria-label="a.ARW"]').click();
    const size = await page.evaluate(async () => (await photocull.previewStatus(state.session.id, state.selected, 'preview')).size);
    assert.equal(size, null);
    await page.keyboard.press('Control+Shift+E');
    await page.locator('#image-export-dialog').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#image-export-scope').inputValue(), 'picks');
    assert.match(await page.locator('#image-export-counts').innerText(), /2 photos/);
    await page.locator('#image-export-destination').click();
    await page.locator('#image-export-format').selectOption('jxl');
    await page.locator('#image-export-lossless').check();
    await page.locator('#image-export-depth').selectOption('16');
    await page.locator('#image-export-space').selectOption('displayP3');
    const installed = page.locator('#image-export-space optgroup[label="Installed profiles"] option');
    await page.waitForFunction(() => document.querySelector('#image-export-space optgroup[label="Installed profiles"] option'));
    assert.equal(await installed.textContent(), description);
    assert.equal(await installed.getAttribute('title'), profilePath);
    await page.locator('#image-export-space').selectOption({ label: description });
    const intent = page.locator('#image-export-icc-intent');
    await intent.waitFor();
    assert.equal(await intent.inputValue(), 'relativeColorimetric');
    await intent.selectOption('perceptual');
    await intent.scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(reports, 'icc-profile-select.png') });
    await page.locator('#image-export-resize').selectOption('widthHeight');
    await page.locator('#image-export-size').fill('1200'); await page.locator('#image-export-height').fill('800');
    await page.locator('#image-export-wm-enabled').check();
    await page.locator('#image-export-wm-text').fill('© Studio 東京');
    await page.waitForFunction(() => {
      const canvas = document.querySelector('#image-export-wm-preview');
      return canvas.width * 3 === canvas.height * 2;
    }, null, { timeout: 3000 });
    await page.locator('#image-export-sharpen').selectOption('screen');
    await page.locator('#image-export-location').check();
    await page.waitForFunction(() => document.querySelector('#image-export-name-preview').textContent.endsWith('.jxl'));
    await page.evaluate(() => { document.querySelector('.image-export-scroll').scrollTop = 0; });
    await page.screenshot({ path: path.join(reports, 'dialog-jxl.png') });
    await page.locator('#image-export-start').click();
    await page.waitForFunction(() => document.querySelector('#image-export-status').textContent === '2 exported · 0 skipped · 0 failed');
    await page.waitForFunction(()=>!state.busy);assert.equal(await page.locator('#handoff-cleanup').isDisabled(),false);
    const calls = await page.evaluate(() => window.exportCalls);
    assert.equal(calls[0][1].length, 2); assert.equal(calls[0][2].jxlLossless, true); assert.equal(calls[0][2].bitDepth, 16);
    assert.equal(calls[0][2].colorSpace, 'custom');
    assert.deepEqual(calls[0][2].iccProfile, { ...profile, intent: 'perceptual' });
    assert.deepEqual(calls[0][2].watermark.textPng.slice(0,8), [137,80,78,71,13,10,26,10]);
    assert.equal(await page.evaluate(() => state.settings.exportOptions.watermark.textPng), undefined);
    assert.deepEqual(calls[0][2].resize, { mode: 'widthHeight', value: 1200, height: 800, dontEnlarge: true });
    assert.equal(calls[0][2].sharpen, 'screen'); assert.equal(calls[0][2].removeLocation, true);
    await page.locator('#image-export-reveal').click(); assert.equal(await page.evaluate(() => window.revealed), true);
    await page.locator('#image-export-close').click(); await page.locator('#image-export').click();
    assert.equal(await page.locator('#image-export-depth').inputValue(), '16'); assert.equal(await page.locator('#image-export-format').inputValue(), 'jxl');
    assert.equal(await page.locator('#image-export-space').evaluate(select => select.selectedOptions[0].textContent), description);
    assert.equal(await intent.inputValue(), 'perceptual');
    await page.locator('#image-export-format').selectOption('avif'); assert.equal(await page.locator('#image-export-space').inputValue(), 'srgb'); assert.equal(await page.locator('#image-export-space').isDisabled(), true);
    assert.deepEqual(await page.locator('#image-export-depth option').allTextContents(), ['8-bit', '10-bit']);
    await page.locator('#image-export-avif-speed').selectOption('balanced');
    await page.locator('#image-export-format').selectOption('webp'); assert.equal(await page.locator('#image-export-quality-row').isVisible(), true);
    await page.locator('#image-export-webp-lossless').check(); assert.equal(await page.locator('#image-export-quality-row').isVisible(), false);
    await page.locator('#image-export-webp-lossless').uncheck();
    await page.locator('#image-export-quality').fill('76');
    await page.locator('#image-export-subfolder').fill('Web');
    await page.locator('#image-export-preset-name').fill('My web'); await page.locator('#image-export-preset-save').click();
    await page.waitForFunction(()=>document.querySelector('#image-export-preset').selectedOptions[0]?.textContent==='My web');
    const presetId=await page.locator('#image-export-preset').inputValue();
    await page.locator('#image-export-preset-name').fill('Renamed web');await page.locator('#image-export-preset-rename').click();
    await page.waitForFunction(()=>document.querySelector('#image-export-preset').selectedOptions[0]?.textContent==='Renamed web');
    await page.locator('#image-export-preset-duplicate').click();await page.waitForFunction(()=>document.querySelector('#image-export-preset').selectedOptions[0]?.textContent==='Renamed web (2)');
    const duplicateId=await page.locator('#image-export-preset').inputValue();
    await page.locator('#image-export-preset-up').click();
    await page.waitForFunction(id=>state.settings.exportPresets.findIndex(p=>p.id===id)===state.settings.exportPresets.length-2,duplicateId);
    await page.locator('#image-export-preset-delete').click();await page.waitForFunction(id=>!state.settings.exportPresets.some(p=>p.id===id),duplicateId);
    await page.locator('#image-export-preset').selectOption('web-jpeg');
    assert.equal(await page.locator('#image-export-preset-delete').isDisabled(),true);
    assert.equal(await page.locator('#image-export-size').inputValue(),'2048');assert.equal(await page.locator('#image-export-sharpen').inputValue(),'screen');
    await page.locator('#image-export-preset-reset').click();
    await page.locator('#image-export-preset').selectOption(presetId);
    assert.equal(await page.locator('#image-export-wm-text').inputValue(),'© Studio 東京');
    assert.equal(await page.locator('#image-export-quality').inputValue(),'76');assert.equal(await page.locator('#image-export-subfolder').inputValue(),'Web');
    assert.equal(await page.locator('#image-export-format').inputValue(),'webp');
    await page.locator('#image-export-subfolder').fill('');
    await page.locator('#image-export-name-format').selectOption('custom'); await page.locator('#image-export-name-template').fill('same');
    await page.locator('#image-export-conflict').selectOption('overwrite'); await page.locator('#image-export-start').click();
    await page.waitForFunction(() => document.querySelector('#image-export-status').textContent.includes('has not started'));
    assert.equal(await page.evaluate(() => window.exportCalls.length), 1); assert.match(await page.locator('#image-export-results').innerText(), /Two photos/);
    await page.locator('#image-export-name-template').fill('{filename}');
    await page.evaluate(() => { window.failSecond = true; }); await page.locator('#image-export-start').click();
    await page.waitForFunction(() => document.querySelector('#image-export-status').textContent === '1 exported · 0 skipped · 1 failed');
    assert.match(await page.locator('#image-export-results').innerText(), /Test codec failure/);
    await page.evaluate(() => { window.waitForCancel = true; }); await page.locator('#image-export-start').click();
    await page.waitForFunction(() => window.exportCalls.length === 3); await page.locator('#image-export-cancel').click();
    await page.waitForFunction(() => document.querySelector('#image-export-status').textContent === '0 exported · 2 skipped · 0 failed');
    await page.screenshot({ path: path.join(reports, 'dialog-cancelled.png') });
    await page.evaluate(() => { window.waitForCancel = false; window.stringError = true; }); await page.locator('#image-export-start').click();
    await page.waitForFunction(() => document.querySelector('#image-export-status').textContent === 'Native export failed.');
    await page.locator('#image-export-wm-type').selectOption('image');
    await page.locator('#image-export-wm-opacity').fill('100');
    await page.locator('#image-export-wm-anchor').selectOption('topLeft');
    await page.locator('#image-export-wm-padding').fill('0');
    const waitForLogo = rgb => page.waitForFunction(rgb => {
      const canvas = document.querySelector('#image-export-wm-preview');
      return Array.from(canvas.getContext('2d').getImageData(1, 1, 1, 1).data).slice(0, 3).join() === rgb;
    }, rgb.join(), { timeout: 3000 });
    await writeLogo('#ff0000');
    await page.locator('#image-export-wm-pick').click();
    await waitForLogo([255, 0, 0]);
    await writeLogo('#0000ff');
    await page.locator('#image-export-wm-pick').click();
    await waitForLogo([0, 0, 255]);
    await writeLogo('#ff00ff');
    await page.locator('#image-export-wm-scale').fill('25');
    await waitForLogo([255, 0, 255]);
    await page.evaluate(() => { window.stringError = false; window.failSecond = false; });
    await page.locator('#image-export-start').click();
    await page.waitForFunction(() => document.querySelector('#image-export-status').textContent.startsWith('2 exported'));
    await page.locator('#image-export-close').click();
    await writeLogo('#00ff00');
    await page.locator('#image-export').click();
    await waitForLogo([0, 255, 0]);
    await fs.unlink(logo);
    await page.locator('#image-export-format').selectOption('jpeg');
    await page.waitForFunction(() => document.querySelector('#image-export-wm-status').textContent.includes('ENOENT'));
    await waitForLogo([73, 78, 81]);
    assert.ok(await page.locator('#image-export-start').isDisabled());
    await writeLogo('#00ff00');
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await waitForLogo([0, 255, 0]);
    assert.equal(await page.locator('#image-export-start').isDisabled(), false);
    await fs.unlink(logo);
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    assert.ok(await page.locator('#image-export-start').isDisabled());
    await page.waitForFunction(() => document.querySelector('#image-export-wm-status').textContent.includes('ENOENT'));
    await waitForLogo([73, 78, 81]);
    assert.ok(await page.locator('#image-export-start').isDisabled());
    await page.locator('#image-export-close').click(); await page.locator('#image-export').click();
    const multi = page.getByRole('checkbox', { name: 'Export multiple presets' });
    const web = page.getByRole('checkbox', { name: 'Web 2048 px JPEG' });
    const archive = page.getByRole('checkbox', { name: '16-bit TIFF archive' });
    const status = page.locator('#image-export-status'), results = page.locator('#image-export-results');
    await multi.check(); await web.check();
    assert.ok(await page.getByRole('checkbox', { name: 'Renamed web' }).isVisible());
    assert.equal(await page.locator('#image-export-start').textContent(), 'Export 2 JPEGs');
    assert.equal(await page.locator('#image-export-format').isVisible(), true);
    await archive.check();
    await page.locator('#image-export-destination').click();
    assert.equal(await page.locator('#image-export-start').textContent(), 'Export 4 files');
    await page.screenshot({ path: path.join(reports, 'dialog-multiple-presets.png') });
    await page.locator('#image-export-start').click();
    await page.waitForFunction(() => window.exportBatches.length === 1);
    assert.match(await status.textContent(), /Web 2048 px JPEG · 0 \/ 4/);
    await page.evaluate(() => window.continueBatch());
    await page.waitForFunction(() => document.querySelector('#image-export-status').textContent === '16-bit TIFF archive · 2 / 4');
    assert.deepEqual(await page.locator('#image-export-progress').evaluate(el => [el.value, el.max]), [2, 4]);
    await page.evaluate(() => window.continueBatch());
    await page.waitForFunction(() => document.querySelector('#image-export-status').textContent === '4 exported · 0 skipped · 0 failed');
    const summary = 'Web 2048 px JPEG\n2 exported · 0 skipped · 0 failed\n\n16-bit TIFF archive\n2 exported · 0 skipped · 0 failed';
    assert.equal(await results.textContent(), summary);
    await page.screenshot({ path: path.join(reports, 'summary-multiple-presets.png') });
    assert.deepEqual((await fs.readdir(path.join(out, 'Web 2048 px JPEG'))).sort(), ['a.jpg', 'b.jpg']);
    assert.deepEqual((await fs.readdir(path.join(out, '16-bit TIFF archive'))).sort(), ['a.tif', 'b.tif']);
    const [batch] = await page.evaluate(() => window.exportBatches);
    assert.equal(batch.sources.length, 2);
    assert.equal(batch.presets[0].options.resize.value, 2048);
    assert.equal(batch.presets[1].options.bitDepth, 16);
    await page.locator('#image-export-reveal').click();
    assert.equal(await page.evaluate(() => window.revealedFolder), out);
    await page.locator('#image-export-close').click(); await page.locator('#image-export').click();
    await web.waitFor();
    assert.ok(await multi.isChecked()); assert.ok(await web.isChecked()); assert.ok(await archive.isChecked());
    const cancelledOut = path.join(out, 'cancelled');
    await page.locator('#image-export-folder').fill(cancelledOut);
    await page.locator('#image-export-start').click();
    await page.waitForFunction(() => window.exportBatches.length === 2);
    await page.evaluate(() => window.continueBatch());
    await page.waitForFunction(() => document.querySelector('#image-export-status').textContent === '16-bit TIFF archive · 2 / 4');
    await page.locator('#image-export-cancel').click();
    await page.waitForFunction(() => document.querySelector('#image-export-status').textContent === 'Export cancelled. 2 exported · 2 skipped · 0 failed');
    assert.match(await results.textContent(), /16-bit TIFF archive\n0 exported · 2 skipped · 0 failed$/);
    assert.deepEqual(await fs.readdir(cancelledOut), ['Web 2048 px JPEG']);
    assert.deepEqual((await fs.readdir(path.join(cancelledOut, 'Web 2048 px JPEG'))).sort(), ['a.jpg', 'b.jpg']);
    await multi.uncheck();
    assert.ok(await page.locator('#image-export-format').isVisible());
    await page.locator('#image-export-preset').selectOption('web-jpeg');
    await page.locator('#image-export-start').click();
    await page.waitForFunction(() => document.querySelector('#image-export-status').textContent === '2 exported · 0 skipped · 0 failed');
    await page.locator('#image-export-close').click(); await page.locator('#image-export').click();
    await multi.waitFor();
    assert.equal(await multi.isChecked(), false);
    await page.locator('#image-export-close').click();
    await page.locator('#review-mode').click();
    const proof = page.locator('#review-proof'), proofPreset = page.locator('#review-proof-preset');
    const proofImage = page.locator('#image-viewport .proof-image');
    assert.equal(await proof.getAttribute('aria-pressed'), 'false');
    assert.equal(await proofPreset.isVisible(), false);
    await page.evaluate(() => { window.holdProof = true; });
    await proof.click();
    await page.waitForFunction(() => window.proofCalls.length === 1 && !!window.releaseProof);
    assert.equal(await proofPreset.inputValue(), 'web-jpeg');
    await proofPreset.selectOption(presetId);
    await page.waitForFunction(() => document.querySelector('#review-proof-status').textContent === 'Proof: Renamed web · sRGB · 1200×800');
    assert.equal(await proof.getAttribute('aria-pressed'), 'true');
    const proofCalls = await page.evaluate(() => window.proofCalls);
    assert.equal(proofCalls.length, 2);
    assert.deepEqual(await page.evaluate(() => window.proofCancels), [proofCalls[0].requestId]);
    assert.equal(proofCalls[0].options.quality, 85);
    assert.equal(proofCalls[0].options.resize.value, 2048);
    assert.equal(proofCalls[1].options.format, 'webp');
    assert.equal(proofCalls[1].options.quality, 76);
    assert.equal(proofCalls[1].options.bitDepth, 8);
    assert.equal(proofCalls[1].options.sharpen, 'screen');
    assert.deepEqual(proofCalls[1].options.resize, { mode: 'widthHeight', value: 1200, height: 800, dontEnlarge: true });
    assert.deepEqual(proofCalls[1].options.watermark.textPng.slice(0, 8), [137,80,78,71,13,10,26,10]);
    assert.equal(proofCalls[1].id, await page.evaluate(() => state.selected));
    assert.ok(proofCalls[1].screenEdge > 1 && proofCalls[1].screenEdge <= 4096);
    const viewport = page.locator('#image-viewport');
    await viewport.click();
    assert.equal(await proofImage.evaluate(img => parseFloat(img.style.width) * devicePixelRatio), 1200);
    await page.waitForFunction(() => !document.querySelector('#image-viewport').classList.contains('animating'));
    const beforePan = await proofImage.evaluate(img => img.style.transform);
    const box = await viewport.boundingBox(), x = box.x + box.width / 2, y = box.y + box.height / 2;
    await page.mouse.move(x, y); await page.mouse.down(); await page.mouse.move(x + 48, y); await page.mouse.up();
    assert.notEqual(await proofImage.evaluate(img => img.style.transform), beforePan);
    assert.equal(await page.evaluate(() => window.proofCalls.length), 2);
    await page.locator('#zoom').click();
    await page.screenshot({ path: path.join(reports, 'proof-on.png') });
    await page.locator('.film-card[aria-label="b.jpg"]').click();
    await page.waitForFunction(() => document.querySelector('#image-viewport .proof-image')?.alt === 'Export proof of b.jpg');
    assert.equal(await page.evaluate(() => window.proofCalls[2].id === state.selected), true);
    await page.locator('#develop-mode').click();
    await page.waitForFunction(() => document.querySelector('#develop-proof-status').textContent === 'Proof: Renamed web · sRGB · 1200×800');
    await page.locator('#develop-proof-zoom').click();
    assert.equal(await page.locator('#develop .proof-image').evaluate(img => parseFloat(img.style.width) * devicePixelRatio), 1200);
    await page.keyboard.press('Control+Shift+F');
    assert.equal(await page.locator('#develop-proof').getAttribute('aria-pressed'), 'false');
    assert.equal(await page.locator('#develop .proof-image').count(), 0);
    await page.locator('#review-mode').click();
    await page.locator('#export').click();
    assert.equal(await page.locator('#export-dialog').isVisible(), true);
    assert.deepEqual(errors, []);
    console.log('PASS finished-image Export UI: format constraints, naming, profile and option payloads, multiple presets, cancellation, proof, and Copy picks.');
    await fs.writeFile(path.join(reports, 'smoke.json'), JSON.stringify({ passed: true, errors, calls, batch, proofCalls }, null, 2));
  } finally { await app.close(); await fs.rm(root, { recursive: true, force: true }); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
