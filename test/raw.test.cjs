const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const sharp = require('sharp');
const { PreviewService } = require('../src/previews.cjs');
const { RawRenderCache } = require('../src/raw-cache.cjs');
const { renderRaw } = require('../src/raw-decoder.cjs');

test('sample preparation copies anonymous pairs without changing or overwriting source files',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'photocull-sample-copy-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const source=path.join(root,'source'),output=path.join(root,'samples');await fs.mkdir(source);
  for(const name of ['capture-a','capture-b','capture-c'])for(const extension of ['arw','jpg'])await fs.writeFile(path.join(source,`${name}.${extension}`),`${name}.${extension}`);
  const before=await Promise.all((await fs.readdir(source)).sort().map(async name=>[name,await fs.readFile(path.join(source,name),'utf8')]));
  const {prepare}=require('../scripts/prepare-samples.cjs');await prepare(source,output);
  assert.deepEqual((await fs.readdir(output)).sort(),['sample-01.ARW','sample-01.JPG','sample-02.ARW','sample-02.JPG','sample-03.ARW','sample-03.JPG']);
  assert.equal(await fs.readFile(path.join(output,'sample-02.ARW'),'utf8'),'capture-b.arw');
  await assert.rejects(prepare(source,output),/must be empty/);await assert.rejects(prepare(source,path.join(source,'nested')),/outside the source/);await assert.rejects(prepare(source,path.join(source,'..nested')),/outside the source/);
  assert.deepEqual(await Promise.all((await fs.readdir(source)).sort().map(async name=>[name,await fs.readFile(path.join(source,name),'utf8')])),before);
});

async function setup(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'photocull-raw-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'test.ARW'); await fs.writeFile(file, 'fixture');
  const stat = await fs.stat(file);
  return { dir, cache: path.join(dir, 'cache'), item: { id: 'test', path: file, raw: true, size: stat.size, mtimeMs: stat.mtimeMs, fingerprint: `${stat.size}:${stat.mtimeMs}` } };
}
const picture = (width, height, format = 'jpeg') => sharp({ create: { width, height, channels: 3, background: '#487558' } })[format]().toBuffer();
function extractor(images = {}) {
  return { calls: [], async readRaw() { return { ImageWidth: 6000, ImageHeight: 4000, Orientation: 1, ...Object.fromEntries(Object.keys(images).map(k => [k, '(Binary data)'])) }; },
    async extractBinaryTagToBuffer(tag) { this.calls.push(tag); if (!images[tag]) throw new Error('No binary tag'); return images[tag]; }, async end() {} };
}
function fakeRender(counter) {
  return async (_file, output, { halfSize }) => {
    counter.count++; const width = halfSize ? 3000 : 6000, height = halfSize ? 2000 : 4000;
    const data = await picture(width, height);
    await fs.writeFile(output, data); return { width, height, orientation: 1, format: 'jpeg', bytes: data.length };
  };
}
function service(t, cache, options) { const p = new PreviewService(cache, options); t.after(() => p.close()); return p; }

test('gallery pruning preserves shared slideshow RAW renders and queued contact sheet photos', async t => {
  const { dir, cache, item } = await setup(t);
  const items = [item];
  for (const id of ['slide', 'gallery', 'sheet']) {
    const file = path.join(dir, id + '.ARW');
    await fs.copyFile(item.path, file);
    const stat = await fs.stat(file);
    items.push({ ...item, id, name: id, path: file, mtimeMs: stat.mtimeMs });
  }
  const image = await picture(32, 32), active = Promise.withResolvers(), release = Promise.withResolvers();
  const queued = new Set(), waiting = Promise.withResolvers();
  const previews = service(t, cache, { rendering: 'small', exif: extractor({ PreviewImage: await picture(1616, 1080) }), render: async (file, output) => {
    if (file === item.path) { active.resolve(); await release.promise; }
    await fs.writeFile(output, image); return { width: 32, height: 32 };
  }, onState: e => {
    if (e.state === 'queued') queued.add(e.id);
    if (queued.has('slide') && queued.has('gallery')) waiting.resolve();
  } });
  const first = previews.get(item, 'full'); await active.promise;
  const shared = previews.get(items[1], 'full');
  const obsolete = assert.rejects(previews.get(items[2], 'full'), /superseded/);
  await waiting.promise;
  const slide = previews.getForPresentation(items[1], 'full');
  const file = path.join(dir, 'sheet.pdf');
  const { exportContactSheet } = require('../src/contact-sheet.cjs');
  const rendering = Promise.withResolvers();
  const sheet = exportContactSheet({ photos: [items[3]], file, previews, onProgress: () => rendering.resolve() });
  await rendering.promise;
  await new Promise(resolve => setImmediate(resolve));
  previews.focus([]); previews.visible([]);
  release.resolve();
  const [, , bytes, , result] = await Promise.all([first, shared, slide, obsolete, sheet]);
  assert.equal(await previews.peek(items[2], 'full'), null, 'navigation must not cache a canceled zoom as a failed upgrade');
  assert.equal((await sharp(bytes).metadata()).format, 'jpeg');
  assert.deepEqual(result.warnings, []);
  assert.equal(previews.stats.generated, 3, 'zoom and slideshow share one preview alongside the first photo and the contact sheet photo');
});

test('multiple embedded JPEG/TIFF representations choose adequate sizes without rendering', async t => {
  const { cache, item } = await setup(t), count = { count: 0 };
  const exif = extractor({ ThumbnailTIFF: await picture(640, 480, 'tiff'), PreviewImage: await picture(3000, 2000), JpgFromRaw: await picture(6000, 4000) });
  const p = service(t, cache, { exif, render: fakeRender(count) });
  await p.get(item, 'thumb'); assert.equal(p.info(item, 'thumb').tag, 'ThumbnailTIFF');
  await p.get(item, 'preview'); assert.equal(p.info(item).tag, 'JpgFromRaw');
  const before = await p.diskUsage(), jpeg = await p.get(item, 'full');
  assert.equal(p.info(item, 'full').width, 6000);
  assert.ok((await p.diskUsage()).bytes - before.bytes < jpeg.length, 'zoom reuses the extracted camera JPEG');
  const reopened = service(t, cache, { exif, render: fakeRender(count) });
  assert.ok(jpeg.equals(await reopened.peek(item, 'full')));
  assert.equal(count.count, 0);
  assert.equal(exif.calls.filter(tag => tag === 'ThumbnailTIFF').length, 1);
});

test('a7 III zoom keeps the embedded color and resolves sensor bars in the corrected portrait frame', async t => {
  const { dir, cache } = await setup(t), file = path.join(dir, 'ramp.ARW');
  // The lens moves this strip to rows 1000–1080 in the rotated camera JPEG.
  await fs.writeFile(file, require('./fixtures/bayer-chart.cjs')(6024, 4024, x =>
    900 + 2 * x + (x >= 1037 && x < 1116 ? (x % 6 < 3 ? -2100 : 2100) : 0)));
  const item = { id: 'ramp', raw: true, path: file, fingerprint: 'ramp' };
  const row = Buffer.alloc(1616 * 3);
  for (let x = 0; x < 1616; x++) {
    const level = Math.round(x * 120 / 1615);
    row.set([25 + level, 50 + level, 70 + level], x * 3);
  }
  const preview = await sharp(Buffer.alloc(row.length * 1080, row), { raw: { width: 1616, height: 1080, channels: 3 } }).jpeg({ quality: 95 }).toBuffer();
  const exif = extractor({ PreviewImage: preview });
  exif.readRaw = async () => ({ Model: 'ILCE-7M3', ImageWidth: 6000, ImageHeight: 4000, Orientation: 6, PreviewImage: '(Binary data)',
    DistortionCorrection: 1, DistortionCorrParams: '16 0 32 64 96 128 160 192 224 256 288 320 352 384 416 448 480' });
  const previews = service(t, cache, { exif });
  await previews.get(item, 'preview');
  assert.equal(previews.info(item).type, 'embedded');
  const zoom = await previews.get(item, 'full');
  const { width, height } = await sharp(zoom).metadata();
  assert.deepEqual([width, height], [4000, 6000]);
  const strip = async top => sharp(zoom).extract({ left: 1984, top, width: 32, height: 16 }).raw().toBuffer();
  const flat = await strip(1500);
  assert.ok(flat.every((v, i) => Math.abs(v - [55, 80, 100][i % 3]) < 6), 'the quarter tone should retain the camera color');
  const detail = await strip(1004);
  const green = detail.filter((v, i) => i % 3 === 1);
  assert.ok(Math.max(...green) - Math.min(...green) > 24, 'resolve the narrow bars absent from the preview');
  assert.match(previews.info(item, 'full').source, /camera match/);
});

test('default RAW review keeps the fast camera preview and develops missing detail at full size', async t => {
  const { cache, item } = await setup(t), count = { count: 0 }, preview = await picture(1616, 1080);
  const p = service(t, cache, { exif: extractor({ PreviewImage: preview }), render: fakeRender(count) });
  const fit = await sharp(await p.get(item, 'preview')).metadata();
  assert.deepEqual([fit.width, fit.height], [1616, 1080]); assert.ok(p.info(item).limited);
  assert.ok((await p.getForPresentation(item, 'full')).equals(preview), 'slideshows keep the camera JPEG');
  assert.equal(count.count, 0, 'browsing and slideshows use the camera preview');
  assert.equal(await p.peek(item, 'full'), null, 'a cached small JPEG cannot satisfy a zoom');
  const zoom = await sharp(await p.get(item, 'full')).metadata();
  assert.deepEqual([zoom.width, zoom.height], [6000, 4000]);
  assert.equal(p.info(item, 'full').precision, 'full'); assert.equal(count.count, 1);
  const fresh = service(t, cache, { exif: extractor(), render: fakeRender(count) });
  const cached = await fresh.peek(item, 'full');
  assert.equal((await sharp(cached).metadata()).width, 6000);
  assert.ok((await fresh.get(item, 'full')).equals(cached));
  assert.equal(count.count, 1, 'reopening reuses the full-size result');
  fresh.setPolicy('off');
  assert.ok((await fresh.get(item, 'full')).equals(preview));
});

test('small-preview upgrade, full-size rendering, and cached renders across restart', async t => {
  const { cache, item } = await setup(t), count = { count: 0 }, small = await picture(640, 480);
  const p = service(t, cache, { rendering: 'small', exif: extractor({ ThumbnailImage: small }), render: fakeRender(count) });
  await p.get(item, 'thumb'); assert.equal(count.count, 0, 'thumbnail remains a fast stand-in');
  await p.get(item, 'preview'); assert.equal(count.count, 1); assert.equal(p.info(item).type, 'rendered');
  await p.get(item, 'full'); assert.equal(count.count, 2); assert.equal(p.info(item, 'full').precision, 'full');
  // Remove only derived preview, to force the new process to use the persistent RAW render.
  await fs.rm(path.join(cache, p.key(item, 'preview') + '.jpg'));
  const fresh = service(t, cache, { rendering: 'small', exif: extractor(), render: () => assert.fail('Render cache was ignored') });
  await fresh.get(item, 'preview'); assert.ok(fresh.info(item).cached); assert.equal(fresh.info(item).precision, 'full');
  fresh.setPolicy('off');
  await fresh.get(item, 'preview'); assert.equal(fresh.info(item).type, 'embedded');
});

test('missing previews render by default; off never uses a previously rendered result', async t => {
  const { cache, item } = await setup(t), count = { count: 0 };
  const p = service(t, cache, { exif: extractor(), render: fakeRender(count), rendering: 'off' });
  await assert.rejects(p.get(item, 'preview'), /Enable RAW rendering/); assert.equal(count.count, 0);
  p.setPolicy('missing'); await p.get(item, 'preview'); assert.equal(count.count, 1);
  p.setPolicy('off'); await assert.rejects(p.get(item, 'full'), /Enable RAW rendering/);
});

test('blacklist survives restart, explicit retry recovers, and source changes have a new identity', async t => {
  const { cache, item } = await setup(t); let attempts = 0;
  const broken = async () => { attempts++; throw Object.assign(new Error('Unsupported sensor'), { code: 'RAW_DECODE_FAILED' }); };
  const first = new RawRenderCache(cache, { render: broken }); t.after(() => first.close());
  await assert.rejects(first.get(item), /Unsupported/);
  const second = new RawRenderCache(cache, { render: broken }); t.after(() => second.close());
  await assert.rejects(second.get(item), e => e.blocked); assert.equal(attempts, 1);
  await assert.rejects(second.get({ ...item, fingerprint: 'changed' }), /Unsupported/); assert.equal(attempts, 2);
  await second.retry(item);
  second.render = fakeRender({ count: 0 });
  await second.get(item); assert.equal(await second.failure(item), null);
});

test('timeout cools down, storage errors do not blacklist, and duplicate renders share one worker', async t => {
  const { cache, item } = await setup(t);
  const p = new RawRenderCache(cache, { render: async () => { throw Object.assign(new Error('timeout'), { code: 'RENDER_TIMEOUT' }); } }); t.after(() => p.close());
  await assert.rejects(p.get(item), /timeout/);
  assert.ok((await p.failure(item)).retryAfter > Date.now());
  await p.retry(item);
  p.render = async () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); };
  await assert.rejects(p.get(item), /disk full/); assert.equal(await p.failure(item), null);
  const count = { count: 0 }; p.render = fakeRender(count);
  await Promise.all([p.get(item), p.get(item), p.get(item)]); assert.equal(count.count, 1);
});

test('broken rendered cache regenerates once; broken larger embedded image falls back to TIFF', async t => {
  const { cache, item } = await setup(t), count = { count: 0 };
  const p = service(t, cache, { exif: extractor(), render: fakeRender(count) });
  const result = await p.renders.get(item); await fs.writeFile(result.file, 'broken');
  await p.get(item, 'preview'); assert.equal(count.count, 2); assert.equal(p.info(item).type, 'rendered');
  const full = await p.get(item, 'full');
  const render = await p.renders.cached(item, true);
  await fs.truncate(render.file, Math.floor(full.length / 2));
  const reopened = service(t, cache, { exif: extractor(), render: fakeRender(count) });
  assert.ok(await reopened.peek(item, 'full') === null, 'never serve an incomplete cached JPEG');
  assert.ok(full.equals(await reopened.get(item, 'full'))); assert.equal(count.count, 4);
  const other = service(t, path.join(cache, 'other'), { rendering: 'off', exif: extractor({ JpgFromRaw: Buffer.from('broken'), ThumbnailTIFF: await picture(800, 600, 'tiff') }) });
  await other.get(item, 'preview'); assert.equal(other.info(item).tag, 'ThumbnailTIFF');
});

test('failed upgrade preserves embedded preview and retry invalidates its derived cache', async t => {
  const { cache, item } = await setup(t);
  const p = service(t, cache, { rendering: 'small', exif: extractor({ ThumbnailImage: await picture(640, 480) }),
    render: async () => { throw Object.assign(new Error('decode failure'), { code: 'RAW_DECODE_FAILED' }); } });
  await p.get(item, 'preview'); await p.get(item, 'preview1440');
  for (const kind of ['preview', 'preview1440']) { assert.equal(p.info(item, kind).type, 'embedded'); assert.ok(p.info(item, kind).renderError); }
  await p.retry(item); p.renders.render = fakeRender({ count: 0 });
  await p.get(item, 'preview'); assert.equal(p.info(item).type, 'rendered');
  const { width } = await sharp(await p.get(item, 'preview1440')).metadata();
  assert.deepEqual([width, p.info(item, 'preview1440').type], [1440, 'rendered']);
});

test('close aborts active heavy work and cancels pending renders without blacklisting', async t => {
  const { cache, item } = await setup(t); let started;
  const ready = new Promise(resolve => { started = resolve; });
  const p = new RawRenderCache(cache, { render: (_f, _o, { signal }) => new Promise((_resolve, reject) => {
    started(); signal.addEventListener('abort', () => reject(Object.assign(new Error('canceled'), { code: 'CANCELED' })));
  }) });
  const active = assert.rejects(p.get(item), /canceled/); await ready;
  const pending = assert.rejects(p.get({ ...item, id: 'other', fingerprint: 'other' }), /closing|superseded/);
  await p.close(); await Promise.all([active, pending]); assert.equal(await p.failure(item), null);
});

test('full-size Bayer detail keeps fine neutral stripes distinct in one tagged JPEG', async t => {
  const { dir, cache } = await setup(t), file = path.join(dir, 'bars.DNG');
  await fs.writeFile(file, require('./fixtures/bayer-chart.cjs')());
  const item = { id: 'bars', path: file, raw: true, fingerprint: 'chart' };
  const previews = service(t, cache, {});
  const jpeg = await previews.get(item, 'full');
  const metadata = await sharp(jpeg).metadata();
  assert.deepEqual([metadata.width, metadata.height, metadata.hasProfile], [180, 300, true]);
  const pixels = await sharp(jpeg).extract({ left: 30, top: 30, width: 120, height: 240 }).raw().toBuffer();
  let cast = 0, contrast = 0;
  for (let i = 0; i < pixels.length; i += 3) {
    const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2];
    cast += Math.max(r, g, b) - Math.min(r, g, b);
    const row = Math.floor(i / (120 * 3));
    contrast += row % 6 < 3 ? -g : g;
  }
  assert.ok(cast / (pixels.length / 3) < 5, 'black and white stripes should stay neutral');
  assert.ok(contrast / (pixels.length / 6) > 200, 'adjacent stripes must remain distinct');
  const rendered = await previews.renders.cached(item, true);
  assert.ok(jpeg.equals(await fs.readFile(rendered.file)), 'serve the upright render without another lossy encode');
  assert.ok((await previews.diskUsage()).bytes < 2 * jpeg.length, 'cache only one copy of the full-size JPEG');
  const reopened = service(t, cache, {});
  assert.ok(jpeg.equals(await reopened.peek(item, 'full')), 'cached-only navigation reuses the render after restart');
});

test('LibRaw worker enforces cancellation and timeout', async t => {
  const { dir, item } = await setup(t), controller = new AbortController(); controller.abort();
  await assert.rejects(renderRaw(item.path, path.join(dir, 'out.jpg'), { signal: controller.signal }), e => e.code === 'CANCELED');
  await assert.rejects(renderRaw(item.path, path.join(dir, 'out.jpg'), { timeoutMs: 1 }), e => e.code === 'RENDER_TIMEOUT');
});

const real = process.env.PHOTOCULL_RAW_CASES;
test('real Sony RAW with zeroed JPEG payloads renders from intact sensor data', { skip: !real, timeout: 120000 }, async t => {
  const { cache } = await setup(t);
  const { Library } = require('../src/library.cjs');
  const lib = new Library(path.join(cache, 'state'));
  const session = await lib.scan(path.join(real, 'no-previews'));
  const item = lib.item(session.id, session.items[0].id);
  const before = await fs.readFile(item.path);
  const p = service(t, cache, { rendering: 'off' });
  await assert.rejects(p.get(item, 'preview'), /Enable RAW rendering/);
  p.setPolicy('missing');
  const result = await p.get(item, 'preview'); assert.equal(p.info(item).type, 'rendered');
  assert.equal((await sharp(result).metadata()).width, 2560);
  const full = await p.get(item, 'full'); assert.ok((await sharp(full).metadata()).width > 6000);
  assert.deepEqual(await fs.readFile(item.path), before);
});
