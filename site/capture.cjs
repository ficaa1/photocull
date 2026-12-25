// node site/capture.cjs SAMPLE_FOLDER OUTPUT_FOLDER
// Captures the page's screenshots from the real renderer and Node backend in browser mode,
// at 1440×900 and 2× pixel density. SAMPLE_FOLDER holds anonymously named photos
// (sample-01.JPG, sample-05.ARW…) with location and owner metadata removed; they are copied
// to a temporary "Sample shoot" card and never modified. Browser mode has no Rust engine,
// so Develop rendering and sharpness scores are computed here from the same previews.
const fs = require('node:fs/promises'), path = require('node:path'), os = require('node:os'), { spawn } = require('node:child_process');
const { once } = require('node:events');
const { chromium } = require('playwright-core');
const { renderCaptureName } = require('../src/renderer/naming.js');
const root = path.resolve(__dirname, '..');
const [samples, output] = process.argv.slice(2).map(p => p && path.resolve(p));
if (!samples || !output) { console.error('usage: node site/capture.cjs SAMPLE_FOLDER OUTPUT_FOLDER'); process.exit(2); }

const NATIVE = `(() => {
const real = window.photocull;
const bitmap = async (s, id) => createImageBitmap(await (await fetch(real.imageUrl(s, id, 'preview', '&v=site'))).blob());
const toLinear = v => v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4, toDisplay = v => v <= .0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - .055;
// Luminance Laplacian variance on a 480 px preview, the measure the desktop app ranks with.
const sharpness = async (s, id) => {
  const b = await bitmap(s, id), w = 480, h = Math.round(b.height * w / b.width), c = new OffscreenCanvas(w, h), x = c.getContext('2d');
  x.drawImage(b, 0, 0, w, h); const d = x.getImageData(0, 0, w, h).data, L = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) L[i] = .2126 * d[i * 4] + .7152 * d[i * 4 + 1] + .0722 * d[i * 4 + 2];
  let sum = 0, sq = 0, n = 0;
  for (let y = 1; y < h - 1; y++) for (let k = 1; k < w - 1; k++) { const i = y * w + k, v = 4 * L[i] - L[i - 1] - L[i + 1] - L[i - w] - L[i + w]; sum += v; sq += v * v; n++; }
  return (sq / n - (sum / n) ** 2) / 10;
};
// A tone curve over the preview: exposure in linear light, then shadows, highlights and contrast.
const render = async (s, id, settings = {}) => {
  const b = await bitmap(s, id), c = new OffscreenCanvas(b.width, b.height), x = c.getContext('2d'); x.drawImage(b, 0, 0);
  const img = x.getImageData(0, 0, b.width, b.height), d = img.data, l = settings.light || {}, gain = 2 ** (l.exposure || 0);
  const sh = (l.shadows || 0) / 100, hi = (l.highlights || 0) / 100, con = (l.contrast || 0) / 100, warm = ((settings.wb?.temp || 5200) - 5200) / 12000;
  const lut = Array.from({ length: 256 }, (_, i) => { let v = toDisplay(Math.min(1, toLinear(i / 255) * gain)); v += sh * .6 * v * (1 - v) ** 2; v += hi * .6 * v * v * (1 - v); v += con * (v - .5) * v * (1 - v) * 1.6; return Math.max(0, Math.min(255, Math.round(v * 255))); });
  const hist = { total: 0, r: new Array(256).fill(0), g: new Array(256).fill(0), b: new Array(256).fill(0), luma: new Array(256).fill(0) };
  for (let i = 0; i < d.length; i += 4) {
    const r = lut[Math.min(255, Math.round(d[i] * (1 + warm)))], g = lut[d[i + 1]], bl = lut[Math.max(0, Math.round(d[i + 2] * (1 - warm)))];
    d[i] = r; d[i + 1] = g; d[i + 2] = bl;
    if ((i >> 2) % 3 === 0) { hist.total++; hist.r[r]++; hist.g[g]++; hist.b[bl]++; hist.luma[Math.round(.2126 * r + .7152 * g + .0722 * bl)]++; }
  }
  x.putImageData(img, 0, 0);
  return { blob: await c.convertToBlob({ type: 'image/jpeg', quality: .92 }), width: b.width, height: b.height, renderMs: 0, loadMs: 0, histogram: hist };
};
window.photocull = Object.freeze({ ...real, desktop: true, canAnalyze: true, canDevelop: true, sharpnessMany: async (s, [id]) => [{ id, value: await sharpness(s, id) }],
  developInfo: async () => ({ base: { profile: { id: 'lc.neutral' }, wb: { mode: 'asShot', temp: 5200, tint: 2 }, light: { exposure: 0 }, optics: { lens_profile: true, vignetting_midpoint: 50 }, detail: { sharpen_amount: 0, nr_luminance: 0, nr_color: 0 } }, asShot: { temp: 5200, tint: 2 }, camera: 'Sony ILCE-7CM2', lensProfile: null, lensCorrection: false, lensDatabase: false }),
  developRender: (s, id, settings) => render(s, id, settings), developResult: (s, id) => render(s, id, {}),
  installedExportProfiles: async () => [], lensDatabase: async () => ({ installed: false, megabytes: 3 }) });
})();\n`;

function simulateCamera({ folder, jobName, namingTemplate, names, liveName }) {
  const real = window.photocull, device = { deviceId: 'usb-1', model: 'ILCE-7CM2', transport: 'usb-icc' };
  const choice = (key, label, value, choices) => ({ key, label, value, kind: 'enum', access: 'rw', choices: choices.map(id => ({ id, label: id })) });
  const properties = [
    choice('program', 'Exposure mode', 'M', ['P', 'A', 'S', 'M']),
    choice('shutter', 'Shutter', '1/250', ['1/160', '1/200', '1/250', '1/320']),
    choice('aperture', 'Aperture', 'F2.5', ['F2.5', 'F2.8', 'F3.2', 'F3.5']),
    choice('iso', 'ISO', '2000', ['1000', '1600', '2000', '2500']),
    { key: 'evComp', label: 'Compensation', value: 0, display: '±0', access: 'ro' },
    { key: 'battery', value: 84, display: '84%' },
    { key: 'saveDestination', label: 'Save to', value: 1, display: 'PC Only', access: 'ro' },
  ];
  let shoot, indexed, attached = false, liveFrame, libraryListener, lens = 0;
  const frame = async (session, id, kind = 'preview') => {
    const response = await fetch(real.imageUrl(session, id, kind));
    if (!response.ok) throw new Error(`Preview failed (${response.status})`);
    return response.blob();
  };
  window.photocull = Object.freeze({ ...real, canTether: true,
    tetherOpen: async () => {
      const config = { ...(await real.settings()).tether, jobName, namingTemplate };
      const session = await real.openPath(folder, true);
      indexed = new Map(session.items.map(item => [item.name, item]));
      if (names.some(name => !indexed.has(name))) throw new Error('A tether sample was not indexed.');
      shoot = { shootId: 'vidovdan', session: session.id, configRev: 1, libraryRev: 0, config,
        counters: { next: 1, resetTo: 1, step: 1 },
        location: { display: `${jobName} / Dusk`, relative: 'Dusk', leaf: 'Dusk', recents: ['Dusk'], layout: 'single' },
        space: { freeBytes: 104 * 1024 ** 3, estimatedShots: 3600 } };
      // Chromium receives the indexed files in capture order through the renderer's library events.
      return { shootId: shoot.shootId, configRev: 1, libraryRev: 0, session: { ...session, items: [] } };
    },
    tetherState: async session => shoot?.session === session ? structuredClone(shoot) : null,
    tetherDevices: async () => ({ devices: [{ ...device, availability: attached ? 'connected' : 'available' }] }),
    tetherConnect: async () => {
      attached = true;
      return { epoch: 1, state: 'ready', device, propRev: 1, properties, actions: { trigger: true, halfPress: true, liveView: true } };
    },
    tetherTrigger: async () => {
      const ordinal = shoot.counters.next++, { shootId, session } = shoot, exposureId = `vidovdan-${ordinal}`;
      const item = { ...indexed.get(names[ordinal - 1]), exposureId, ordinal };
      setTimeout(() => libraryListener({ shootId, session, rev: ++shoot.libraryRev, firstArrival: true,
        exposureId, ordinal, itemId: item.id, upserts: [item] }), 80);
      return { state: 'requested' };
    },
    onTetherLibrary: callback => { libraryListener = callback; return () => { libraryListener = null; }; },
    tetherNamePreview: async (_, input) => PhotoCullNaming.renderCaptureName(input.namingTemplate,
      { jobName: input.jobName, counter: shoot.counters.next, extensions: ['.JPG'] }, { preview: true }),
    tetherPrimary: async (_, __, { seq }) => ({ acceptedSeq: seq, sourceId: null }),
    tetherPresented: async () => ({}),
    tetherReviewFrame: async ({ session, id, kind }) => ({ blob: await frame(session, id, kind) }),
    tetherLive: async (_, __, enabled) => enabled ? { streamId: 'vidovdan-live', state: 'streaming' } : { state: 'off' },
    // The live feed is the sample, blurred by the lens position's distance from focus at step 6.
    tetherLiveFrame: async (_, __, streamId, afterSeq) => {
      liveFrame ||= frame(shoot.session, indexed.get(liveName).id).then(createImageBitmap);
      const bitmap = await liveFrame, canvas = new OffscreenCanvas(bitmap.width, bitmap.height), context = canvas.getContext('2d');
      context.filter = `blur(${Math.min(10, Math.abs(lens - 6) * 1.6)}px)`; context.drawImage(bitmap, 0, 0);
      const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: .9 });
      await new Promise(resolve => setTimeout(resolve, 75));
      return { streamId, seq: afterSeq + 1, jpegBytes: blob.size, blob };
    },
    tetherFocus: async ({ action, direction, size }) => {
      if (action === 'step') lens += (direction === 'far' ? 1 : -1) * [0, 1, 3, 7][size];
      return {};
    },
  });
}

async function launch(dataDir, devices, destination, camera) {
  const backend = spawn(process.execPath, [path.join(root, 'src', 'backend.cjs'), '--web', '--port', '0'], { env: { ...process.env, PHOTOCULL_SMOKE_TEST: '1', PHOTOCULL_DATA_DIR: dataDir, PHOTOCULL_TEST_DEVICES: devices, PHOTOCULL_TEST_DESTINATION: destination }, stdio: ['pipe', 'ignore', 'pipe'] });
  let browser;
  const close = async () => {
    try { await browser?.close(); }
    finally {
      if (backend.exitCode === null && backend.signalCode === null && backend.pid) {
        const exited = once(backend, 'exit'); backend.kill('SIGTERM'); await exited;
      }
    }
  };
  try {
    const url = await new Promise((resolve, reject) => {
      let banner = '';
      backend.stderr.on('data', chunk => {
        if (banner === null) return;
        banner += chunk;
        const match = /PhotoCull web UI: (\S+)/.exec(banner);
        if (match) { banner = null; resolve(match[1]); }
      });
      backend.once('error', reject);
      backend.once('exit', code => reject(new Error(`Screenshot backend exited with code ${code}`)));
    });
    browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, headless: true, args: ['--disable-gpu'] });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, colorScheme: 'dark' });
    const errors = [];
    page.on('dialog', d => d.dismiss().catch(() => {}));
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/app.js', async route => {
      const response = await route.fetch();
      await route.fulfill({ response, body: NATIVE + `(${simulateCamera})(${JSON.stringify(camera)});\n` + await response.text() });
    });
    await page.goto(url);
    return { page, close, errors };
  } catch (error) { await close(); throw error; }
}

async function main() {
  await fs.mkdir(output, { recursive: true });
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'photos-')), card = path.join(temp, 'Sample shoot'), dcim = path.join(card, 'DCIM', '100MSDCF');
  let app;
  try {
    const backup = path.join(temp, 'Backup'), finished = path.join(temp, 'Finished');
    const sampleNames = (await fs.readdir(samples)).filter(name => /\.(jpe?g|arw)$/i.test(name));
    await fs.mkdir(dcim, { recursive: true }); await fs.mkdir(backup); await fs.mkdir(finished);
    for (const name of sampleNames) await fs.copyFile(path.join(samples, name), path.join(dcim, name));
    const devices = path.join(temp, 'devices.json');
    await fs.writeFile(devices, JSON.stringify([{ id: 'sample-card', identity: 'sample-card', label: 'Sample shoot', root: card, photoRoot: path.join(card, 'DCIM'), camera: true }]));
    const jobName = 'Vidovdan', namingTemplate = '{Name}_{Counter:4}', folder = path.join(temp, jobName), dusk = path.join(folder, 'Dusk');
    const captures = ['01', '02', '04', '10', '07', '09', '08'];
    await fs.mkdir(dusk, { recursive: true });
    const captureNames = [];
    for (const [index, sample] of captures.entries()) {
      const { filename } = renderCaptureName(namingTemplate, { jobName, counter: index + 1, extension: '.JPG' });
      await fs.copyFile(path.join(dcim, `sample-${sample}.JPG`), path.join(dusk, filename));
      captureNames.push(filename);
    }
    app = await launch(path.join(temp, 'state'), devices, backup,
      { folder, jobName, namingTemplate, names: captureNames, liveName: captureNames[captures.indexOf('04')] });
    const { page, errors } = app;
    const wait = ms => page.waitForTimeout(ms);
    const shot = async (name, setup, clip) => {
      if (setup) await setup();
      await wait(350);
      const toast = page.locator('#toast');
      if (await toast.isVisible()) throw new Error(`${name}: ${await toast.textContent()}`);
      if (errors.length) throw new Error(`${name}: ${errors.join('\n')}`);
      await page.mouse.move(1, 1);
      const open = page.locator('dialog[open]');
      if (!await open.count()) await page.evaluate(() => document.activeElement?.blur());
      await page.screenshot({ path: path.join(output, name + '.png'), ...(clip && { clip: await clip() }) });
      if (await open.count()) await open.first().screenshot({ path: path.join(output, name + '-dialog.png') });
      console.log('ok', name);
    };
    const loaded = () => page.waitForFunction(() => {
      const img = document.querySelector('#review-image');
      return img.dataset.complete === 'yes' && img.dataset.itemId === state.selected && img.complete && img.naturalWidth > 0;
    }, null, { timeout: 60000 });
    const images = (selector, minimum = 1) => page.waitForFunction(([selector, minimum]) => {
      const imgs = [...document.querySelectorAll(selector)];
      return imgs.length >= minimum && imgs.every(img => img.complete && img.naturalWidth > 0);
    }, [selector, minimum], { timeout: 60000 });
    const select = n => page.evaluate(n => { state.marked = new Set(); state.selected = state.session.items.find(i => i.name.startsWith(n)).id; render(true); }, n);
    const key = async (...keys) => { for (const k of keys) await page.keyboard.press(k); };
    const close = async () => { await key('Escape'); await page.locator('dialog[open]').waitFor({ state: 'hidden' }); };
    await page.waitForFunction(() => Number(document.querySelector('#count-all').textContent) >= 2, null, { timeout: 60000 });
    await page.evaluate(async () => { syncSettings(await api.settings({ autoAdvance: false, autoCheckUpdates: false, writeSidecars: 'never',
      burstGap: 10, tether: { flash: { syncLimit: 0, misfireAlert: false } } })); });
    await page.reload();
    await page.waitForFunction(() => Number(document.querySelector('#count-all').textContent) >= 2, null, { timeout: 60000 });
    // The stand-in renderer's timings say nothing about the desktop engine.
    await page.addStyleTag({ content: '#develop-timing{visibility:hidden}' });
    await page.waitForFunction(() => /ready/i.test(document.querySelector('#analysis-status').textContent), null, { timeout: 180000 });
    await page.evaluate(() => document.activeElement?.blur());
    const decide = async (n, ...keys) => { await select(n); await key(...keys); };
    await decide('sample-01', 'p', '4'); await decide('sample-02', 'p', '3', 'Alt+3'); await decide('sample-03', 'x');
    await decide('sample-04', 'p', '5', 'Alt+1'); await decide('sample-07', '2'); await decide('sample-08', 'p', '5');
    await decide('sample-09', 'p', '4', 'Alt+4'); await decide('sample-10', 'p', '3');

    await select('sample-04'); await loaded();
    await shot('review');
    await shot('review-dusk', async () => { await select('sample-08'); await loaded(); });
    await shot('review-dusk-phone', null, () => page.locator('main').boundingBox());
    await shot('grid', async () => {
      await select('sample-04'); await key('g'); await page.locator('.grid-card').first().waitFor();
      await page.locator('#grid-size').evaluate(s => { s.value = Number(s.min) + (s.max - s.min) * .6; s.dispatchEvent(new Event('input', { bubbles: true })); });
      await images('.grid-card img');
    });
    await key('e'); await select('sample-05'); await loaded();
    await shot('focus', async () => { await key('a'); await wait(300); await key('Shift+A'); await wait(800); });
    await key('Control+0'); await key('a');
    await shot('keep-sharpest', async () => { await page.locator('#burst-keep').click(); await page.locator('#burst-dialog').waitFor({ state: 'visible' }); });
    await close();
    await shot('compare', async () => {
      await page.evaluate(() => { const ids = state.session.items.filter(i => /sample-(08|09)/.test(i.name)).map(i => i.id); state.selected = ids[0]; state.marked = new Set(ids); render(true); });
      await key('c'); await images('.compare-pane img', 2);
    });
    await key('c'); await select('sample-06');
    await shot('develop', async () => {
      await key('d'); await page.waitForFunction(() => document.querySelector('#develop-timing').textContent.includes('settled'), null, { timeout: 30000 });
      for (const [k, v] of [['light.exposure', .55], ['light.shadows', 45], ['light.highlights', -30], ['light.contrast', 12]]) await page.evaluate(([k, v]) => developView.change(k, v), [k, v]);
      await page.waitForFunction(() => developView.renderedVersion === developView.queue.version && document.querySelector('#develop-timing').textContent.includes('settled'));
      await images('#develop-image');
    });
    await shot('develop-split', async () => { await key('Shift+Backslash'); await page.locator('#develop-wipe').waitFor({ state: 'visible' }); await images('#develop-wipe-image'); });
    await key('Shift+Backslash');
    await key('e'); await select('sample-08'); await loaded();
    await shot('editors', async () => { await page.locator('#settings-open').click(); await page.locator('[data-settings-tab="editors"]').click(); });
    await close();
    await shot('export', async () => {
      await key('Control+Shift+E'); await page.locator('#image-export-dialog').waitFor({ state: 'visible' });
      await page.locator('#image-export-folder').fill(finished);
      await page.evaluate(() => { document.activeElement?.blur(); for (const e of document.querySelectorAll('#image-export-dialog, #image-export-dialog *')) e.scrollTop = 0; });
    });
    await close();
    await shot('palette', async () => { await key('Control+k'); await page.locator('#command-query').fill('export'); });
    await close();
    await shot('help', async () => { await key('?'); await page.locator('#help-dialog[open]').waitFor(); });
    await close();
    await shot('backup', async () => {
      await page.evaluate(() => openBackup()); await page.locator('#backup-dialog').waitFor({ state: 'visible' });
      await page.locator('#backup-destination-choose').click();
      await page.waitForFunction(destination => document.querySelector('#backup-destination').value === destination, backup);
      await page.locator('#backup-start').click();
      await page.waitForFunction(count => document.querySelector('#backup-status').textContent.includes(`All ${count} files backed up and verified`), sampleNames.length, { timeout: 180000 });
    });
    await close();
    await shot('tether', async () => {
      await page.locator('#tether-mode').click();
      await page.locator('#tether-dock-start').click();
      await page.locator('#tether-start-confirm').click();
      await page.waitForFunction(() => tether.active() && tether.connected());
      await page.locator('#tether-tool-location > summary').click();
      for (const [index, name] of captureNames.entries()) {
        await page.locator('#tether-capture').click();
        await page.waitForFunction(([ordinal, name]) => tether.follow.shownOrdinal === ordinal && photo()?.name === name,
          [index + 1, name], { timeout: 60000 });
      }
      await loaded();
      await page.evaluate(() => analyzeCulling());
      await page.waitForFunction(() => Number.isFinite(culling.scores.get(state.selected)));
      await page.waitForFunction(() => document.querySelector('#tether-histogram-clip').textContent.startsWith('Highlights'));
      await page.waitForFunction(count => Number(document.querySelector('#tether-counter-next').value) === count + 1, captureNames.length);
      await page.waitForFunction(() => document.querySelector('#tether-sample strong')?.textContent === 'Vidovdan_0008.JPG');
      await images('#filmstrip img');
      await images('#navigator-image');
      await page.locator('#tether-format').evaluate(input => {
        input.scrollIntoView({ block: 'end' });
        const tools = input.closest('.tether-dock-tools'), top = tools.getBoundingClientRect().top;
        const lcd = document.querySelector('#tether-lcd').getBoundingClientRect();
        if (lcd.top < top && lcd.bottom > top) tools.scrollTop += Math.ceil(lcd.bottom - top);
      });
    });
    await shot('tether-live', async () => {
      await page.locator('#tether-live-toggle').click();
      await page.waitForFunction(() => tether.live.bitmap && document.querySelector('#tether-live-empty').hidden);
      await page.locator('#tether-live-meter').click();
      // Rack the lens through focus and back so the meter draws a peak.
      const measured = () => page.evaluate(() => tether.meter.traces.get('Loupe')?.series.values.length || 0);
      for (const direction of ['far', 'far', 'far', 'far', 'far', 'far', 'far', 'far', 'near', 'near']) {
        const before = await measured();
        await page.locator(`#tether-live-stage [data-focus="${direction}"][data-size="1"]`).click();
        await page.waitForFunction(count => (tether.meter.traces.get('Loupe')?.series.values.length || 0) >= count + 3, before);
      }
    });
  } finally {
    try { await app?.close(); } finally { await fs.rm(temp, { recursive: true }); }
  }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
