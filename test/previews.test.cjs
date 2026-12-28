const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const sharp = require('sharp');
const { PreviewService, orient } = require('../src/previews.cjs');
const displayPreview = require('../src/display-preview.cjs');
const { Library } = require('../src/library.cjs');
const { PriorityQueue } = require('../src/queue.cjs');
const { fixtures } = require('../scripts/fixtures.cjs');

test('16-bit ICC TIFF previews retain sRGB colours at every size, including Dehancer edits', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'photocull-preview-colour-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const colors = [[114,175,203], [17,50,72], [147,185,199]];
  const pixels = Buffer.alloc(300 * 100 * 3);
  for (let y = 0; y < 100; y++) for (let x = 0; x < 300; x++) {
    pixels.set(colors[Math.floor(x / 100)], (y * 300 + x) * 3);
  }
  const file = path.join(root, 'edit.tif');
  await sharp(pixels, { raw: { width: 300, height: 100, channels: 3 } })
    .withIccProfile('srgb').toColourspace('rgb16').tiff({ compression: 'none' }).toFile(file);
  assert.equal((await sharp(file).metadata()).bitsPerSample, 16);
  const original = await fs.readFile(file);
  // Remove only the ICC tag from this generated little-endian TIFF, retaining
  // 16-bit source samples to exercise the untagged-sRGB fallback too.
  const untagged = Buffer.from(original), ifd = untagged.readUInt32LE(4);
  for (let i = 0; i < untagged.readUInt16LE(ifd); i++) {
    const offset = ifd + 2 + i * 12;
    if (untagged.readUInt16LE(offset) === 34675) untagged.writeUInt16LE(65000, offset);
  }
  const plainFile = path.join(root, 'untagged.tif'); await fs.writeFile(plainFile, untagged);
  assert.equal((await sharp(plainFile).metadata()).hasProfile, false);
  const p3File = path.join(root, 'p3.tif');
  await sharp(pixels, { raw: { width: 300, height: 100, channels: 3 } })
    .withIccProfile('p3').toColourspace('rgb16').tiff({ compression: 'none' }).toFile(p3File);
  const previews = new PreviewService(path.join(root, 'cache'));
  t.after(() => previews.close());
  const direct = { id: 'tiff', path: file, fingerprint: 'one', raw: false };
  const edited = { id: 'raw', path: path.join(root, 'photo.ARW'), fingerprint: 'two', raw: true,
    develop: { edited: true, tiff: file } };
  const plain = { ...direct, id: 'untagged', path: plainFile };
  const p3 = { ...direct, id: 'p3', path: p3File };
  for (const item of [direct, edited, plain, p3]) for (const kind of ['thumb', 'preview', 'full']) {
    const bytes = await previews.get(item, kind);
    assert.ok((await sharp(bytes).metadata()).hasProfile, `${kind} must identify its source colour space`);
    const rgb = await sharp(bytes).raw().toBuffer();
    for (let patch = 0; patch < colors.length; patch++) {
      const offset = (50 * 300 + patch * 100 + 50) * 3;
      for (let c = 0; c < 3; c++) assert.ok(Math.abs(rgb[offset + c] - colors[patch][c]) <= 3,
        `${item.id}/${kind}: patch ${patch}, channel ${c}: ${rgb[offset + c]} vs ${colors[patch][c]}`);
    }
  }
  assert.deepEqual(await fs.readFile(file), original);
});

test('visible work jumps ahead of prefetch, and duplicate work shares one promise', async () => {
  const queue = new PriorityQueue(1), order = [];
  let unblock;
  const first = queue.add('first', 1, () => new Promise(resolve => { unblock = resolve; }));
  await Promise.resolve();
  const low = queue.add('prefetch', 1, () => order.push('prefetch'));
  const high = queue.add('visible', 100, () => order.push('visible'));
  assert.equal(queue.add('visible', 10, () => assert.fail('Duplicated job ran')), high);
  unblock(); await Promise.all([first, low, high]);
  assert.deepEqual(order, ['visible', 'prefetch']);
});

test('a photo reached while its look-ahead waits goes first on the server', async t => {
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'photocull-reached-')); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'photo.jpg'); await sharp({ create: { width: 1800, height: 1200, channels: 3, background: 'gray' } }).jpeg().toFile(file);
  const previews = new PreviewService(path.join(root, 'cache')); t.after(() => previews.close());
  const items = ['next', 'after', 'reached'].map(id => ({ id, fileId: id, path: file, fingerprint: id, raw: false })), order = [], unblock = [];
  const busy = [1, 2, 3].map(n => previews.queue.add(`busy:${n}`, 200, () => new Promise(resolve => unblock.push(resolve))));
  const waiting = items.map((item, i) => previews.get(item, 'preview1440', 9 - i).then(() => order.push(item.id)));
  while (previews.queue.pending.length < 3) await new Promise(setImmediate);
  previews.focus([items[2], items[0], items[1]]);
  // One free slot at a time, so the order of the queue is the order of arrival.
  unblock[0](); await Promise.all(waiting); assert.equal(order[0], 'reached');
  unblock[1](); unblock[2](); await Promise.all(busy);
});

test('stale pending work is canceled while the active job can finish', async () => {
  const queue = new PriorityQueue(1);
  let finish;
  const active = queue.add('active', 10, () => new Promise(resolve => { finish = resolve; }));
  await Promise.resolve();
  const stale = queue.add('stale', 1, () => assert.fail('Canceled preview ran'));
  const rejection = assert.rejects(stale, /superseded/);
  queue.cancelWhere(job => job.key === 'stale');
  finish(); await Promise.all([active, rejection]);
});

test('all eight RAW orientation transforms agree with EXIF auto-orientation', async () => {
  const width = 80, height = 60;
  const rgb = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const n = (y * width + x) * 3;
    rgb[n] = x < width / 2 ? 210 : 30;
    rgb[n + 1] = y < height / 2 ? 210 : 30;
    rgb[n + 2] = x < width / 2 ? 25 : 140;
  }
  const input = await sharp(rgb, { raw: { width, height, channels: 3 } }).png().toBuffer();
  for (let orientation = 1; orientation <= 8; orientation++) {
    const tagged = await sharp(input).withMetadata({ orientation }).png().toBuffer();
    const expected = await sharp(tagged).autoOrient().raw().toBuffer({ resolveWithObject: true });
    const actual = await orient(sharp(input), orientation).raw().toBuffer({ resolveWithObject: true });
    assert.equal(actual.info.width, expected.info.width, `Orientation ${orientation} width`);
    assert.equal(actual.info.height, expected.info.height, `Orientation ${orientation} height`);
    assert.deepEqual(actual.data, expected.data, `Orientation ${orientation} pixels`);
  }
});

test('preview pipeline orients JPEGs, reuses memory/disk, and invalidates edited sources', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'photocull-preview-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fixtures(path.join(root, 'photos'), 3);
  const library = new Library(path.join(root, 'state')), s = await library.scan(path.join(root, 'photos'));
  const cache = path.join(root, 'cache');
  const encoded = [];
  const encode = displayPreview.encodeDisplayPreview;
  t.mock.method(displayPreview, 'encodeDisplayPreview', (file, options) => { encoded.push(options); return encode(file, options); });
  const previews = new PreviewService(cache);
  t.after(() => previews.close());
  const item = library.item(s.id, s.items[2].id);
  const thumb = await previews.get(item, 'thumb');
  const meta = await sharp(thumb).metadata();
  assert.equal(meta.height, 400); assert.equal(meta.width, 267);
  assert.equal(previews.stats.generated, 1);
  assert.deepEqual(await previews.get(item, 'thumb'), thumb);
  assert.equal(previews.stats.memoryHits, 1);
  const fresh = new PreviewService(cache); t.after(() => fresh.close());
  assert.deepEqual(await fresh.get(item, 'thumb'), thumb);
  assert.equal(fresh.stats.diskHits, 1);
  assert.notEqual(previews.key(item, 'thumb'), previews.key({ ...item, fingerprint: 'changed' }, 'thumb'));
  assert.equal(encoded.length, 1, 'Cache hits bypass pixel encoding');
  await previews.get(item, 'preview');
  const full = await previews.get(item, 'full');
  const fullMeta = await sharp(full).metadata();
  assert.equal(fullMeta.width, 1200); assert.equal(fullMeta.height, 1800);
  assert.deepEqual(encoded.map(({ edge, quality }) => ({ edge, quality })), [
    { edge: 400, quality: 76 }, { edge: 2560, quality: 91 }, { edge: null, quality: 91 },
  ]);
});

// A camera JPEG: the photo with an MPF index (CIPA DC-007), then its smaller copies.
function cameraJpeg(photo, previews, { little = true, gap = 700, trailing = 900, entry = {}, count } = {}) {
  const exifEnd = 4 + photo.readUInt16BE(4), index = Buffer.alloc(34 + 16 * (previews.length + 1)), segment = Buffer.alloc(8 + index.length);
  const u16 = (value, at) => little ? index.writeUInt16LE(value, at) : index.writeUInt16BE(value, at);
  const u32 = (value, at) => little ? index.writeUInt32LE(value, at) : index.writeUInt32BE(value, at);
  const photoEnd = photo.length + segment.length, images = [{ type: 0x20030000, size: photoEnd, offset: 0 }];
  let end = photoEnd; const parts = [];
  for (const { type = 0x010002, data } of previews) {
    parts.push(Buffer.alloc(gap), data); images.push({ type, size: data.length, offset: end + gap - exifEnd - 8 }); end += gap + data.length;
  }
  Object.assign(images.at(-1), entry);
  index.write(little ? 'II' : 'MM', 'latin1'); u16(42, 2); u32(8, 4); u16(2, 8);
  u16(0xb001, 10); u16(4, 12); u32(1, 14); u32(images.length, 18);
  u16(0xb002, 22); u16(7, 24); u32(count ?? images.length * 16, 26); u32(34, 30);
  images.forEach(({ type, size, offset }, i) => { u32(type, 34 + i * 16); u32(size, 38 + i * 16); u32(offset, 42 + i * 16); });
  segment.writeUInt16BE(0xffe2, 0); segment.writeUInt16BE(segment.length - 2, 2); segment.write('MPF\0', 4, 'latin1'); index.copy(segment, 8);
  return Buffer.concat([photo.subarray(0, exifEnd), segment, photo.subarray(exifEnd), ...parts, Buffer.alloc(trailing)]);
}

test('JPEG thumbnails use the camera preview only while it still matches the photo', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'photocull-camera-preview-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const service = new PreviewService(path.join(root, 'cache')); t.after(() => service.close());
  // The top half tells the photo (red) from its preview (green); the blue bottom half tells which way is up.
  const picture = (width, height, top) => sharp({ create: { width, height, channels: 3, background: '#0000ff' } })
    .composite([{ input: { create: { width, height: height / 2, channels: 3, background: top } }, left: 0, top: 0 }]);
  const jpeg = async (image, { orientation = 1, colorSpace = 1 } = {}) => {
    const bytes = await image.withExif({ IFD0: { Orientation: '1' }, IFD2: { ColorSpace: String(colorSpace) } }).jpeg().toBuffer();
    bytes[bytes.indexOf(Buffer.from([0x12, 1, 3, 0, 1, 0, 0, 0])) + 8] = orientation; return bytes;
  };
  const photo = await jpeg(picture(1200, 800, '#ff0000')), turned = await jpeg(picture(1200, 800, '#ff0000'), { orientation: 6 });
  const preview = await picture(600, 400, '#00ff00').jpeg().toBuffer(), small = await picture(240, 160, '#00ff00').jpeg().toBuffer();
  const listed = [{ data: preview }], camera = cameraJpeg(photo, listed);
  const at = async (bytes, x, y) => { const { data, info } = await sharp(bytes).raw().toBuffer({ resolveWithObject: true }); const p = (Math.floor(info.height * y) * info.width + Math.floor(info.width * x)) * 3; return ['red', 'green', 'blue'][[0, 1, 2].toSorted((a, b) => data[p + b] - data[p + a])[0]]; };
  let id = 0;
  const open = async bytes => { const file = path.join(root, `${++id}.jpg`); await fs.writeFile(file, bytes); return { id: String(id), path: file, fingerprint: 'one', raw: false }; };
  const size = async bytes => { const { width, height } = await sharp(bytes).metadata(); return [width, height]; };

  for (const [name, bytes] of Object.entries({
    'little-endian index': camera,
    'big-endian index': cameraJpeg(photo, listed, { little: false }),
    'no padding': cameraJpeg(photo, listed, { gap: 0, trailing: 0 }),
    'a smaller copy listed first': cameraJpeg(photo, [{ type: 0x010001, data: small }, ...listed]),
    'half of the 1616 × 1080 Sony stores for 3:2': cameraJpeg(photo, [{ data: await picture(808, 540, '#00ff00').jpeg().toBuffer() }]),
  })) {
    const item = await open(bytes), thumb = await service.get(item, 'thumb');
    assert.equal(await at(thumb, .5, .25), 'green', name); assert.equal(await at(thumb, .5, .75), 'blue', name);
    assert.deepEqual(await size(thumb), [400, 267], name);
    assert.equal(service.info(item, 'thumb').source, 'Original image');
    for (const kind of ['preview', 'full']) assert.equal(await at(await service.get(item, kind), .5, .25), 'red', `${name}: ${kind} shows the photo`);
    assert.deepEqual(await service.dimensions(item), { width: 1200, height: 800 });
  }
  // The preview's own orientation must not count: only the photo's does.
  const upright = await service.get(await open(cameraJpeg(turned, [{ data: await jpeg(picture(600, 400, '#00ff00'), { orientation: 3 }) }])), 'thumb');
  assert.deepEqual(await size(upright), [267, 400]);
  assert.equal(await at(upright, .75, .5), 'green'); assert.equal(await at(upright, .25, .5), 'blue');

  // An editor that copies the index but writes its own, shorter photo.
  const exifEnd = 4 + photo.readUInt16BE(4), photoEnd = photo.length + 74, edited = await sharp(photo).keepExif().jpeg({ quality: 40, mozjpeg: true }).toBuffer();
  const copied = Buffer.concat([camera.subarray(0, exifEnd + 74), edited.subarray(4 + edited.readUInt16BE(4))]);
  assert.ok(copied.length < photoEnd);
  const damaged = Buffer.from(preview); damaged.fill(0x55, preview.length - 300, preview.length - 2);
  for (const [name, bytes] of Object.entries({
    'no index': photo,
    'an editor dropped the preview': copied,
    'an editor moved the old preview': Buffer.concat([copied, camera.subarray(photoEnd)]),
    'an editor kept the old preview in its place': Buffer.concat([copied, Buffer.alloc(photoEnd - copied.length), camera.subarray(photoEnd)]),
    'cut off inside the preview': camera.subarray(0, camera.length - 1500),
    'preview runs past the end of the file': cameraJpeg(photo, listed, { entry: { size: preview.length + 5000 } }),
    'preview outside the file': cameraJpeg(photo, listed, { entry: { offset: 0xfffffff0 } }),
    'preview starts inside the photo': cameraJpeg(photo, listed, { entry: { offset: photoEnd - 2 - preview.length - exifEnd - 8, size: 702 + 2 * preview.length } }),
    'preview is not a JPEG': cameraJpeg(photo, [{ data: await picture(600, 400, '#00ff00').png().toBuffer() }]),
    'preview larger than any camera writes': cameraJpeg(photo, listed, { entry: { size: 0xfffffff0 } }),
    'more entries than the index can hold': cameraJpeg(photo, [{ type: 0x010001, data: small }], { count: 0xffffffff }),
    'only a smaller copy': cameraJpeg(photo, [{ type: 0x010001, data: preview }]),
    'preview below thumbnail size': cameraJpeg(photo, [{ data: small }]),
    'preview with another shape': cameraJpeg(photo, [{ data: await picture(640, 360, '#00ff00').jpeg().toBuffer() }]),
    'preview has damaged data': cameraJpeg(photo, [{ data: damaged }]),
    'preview is cut short': cameraJpeg(photo, [{ data: preview.subarray(0, preview.length / 2) }]),
    'Adobe RGB photo': cameraJpeg(await jpeg(picture(1200, 800, '#ff0000'), { colorSpace: 65535 }), listed),
    'photo with a color profile': cameraJpeg(await jpeg(picture(1200, 800, '#ff0000').withIccProfile('p3')), listed),
    'preview with a color profile': cameraJpeg(photo, [{ data: await picture(600, 400, '#00ff00').withIccProfile('p3').jpeg().toBuffer() }]),
  })) {
    const thumb = await service.get(await open(bytes), 'thumb');
    assert.equal(await at(thumb, .5, .25), 'red', name); assert.deepEqual(await size(thumb), [400, 267], name);
  }
  // The file is replaced after its index was read.
  const item = await open(camera), openFile = fs.open;
  t.mock.method(fs, 'open', async (file, ...rest) => {
    const handle = await openFile(file, ...rest);
    if (file === item.path) { const read = handle.read.bind(handle); let first = true; handle.read = async (...args) => { if (!first) await fs.writeFile(item.path, edited); first = false; return read(...args); }; }
    return handle;
  });
  assert.equal(await at(await service.get(item, 'thumb'), .5, .25), 'red', 'replaced while reading');
});

test('real camera RAW uses an embedded JPEG without touching source bytes', { skip: !process.env.PHOTOCULL_RAW_FIXTURE }, async t => {
  const { createHash } = require('node:crypto');
  const fixture = path.resolve(process.env.PHOTOCULL_RAW_FIXTURE);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'photocull-raw-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const sum = async () => createHash('sha256').update(await fs.readFile(fixture)).digest('hex');
  const before = await sum(), stat = await fs.stat(fixture);
  const item = { path: fixture, id: 'real-raw', raw: true, fingerprint: `${stat.size}:${stat.mtimeMs}` };
  const previews = new PreviewService(path.join(root, 'cache')); t.after(() => previews.close());
  const result = await previews.get(item, 'preview', 100);
  const info = await sharp(result).metadata();
  assert.ok(info.width > 500 && info.height > 500);
  assert.match(previews.sourceInfo.get(item.id).source, /^Embedded /);
  assert.equal(await sum(), before);
});

test('validated RAW ranges avoid an extraction subprocess; invalid offsets retain ExifTool fallback', async t => {
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'photocull-ranges-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const bytes=await sharp({create:{width:800,height:600,channels:3,background:'#628c70'}}).jpeg().toBuffer();
  const file=path.join(root,'a.ARW');await fs.writeFile(file,Buffer.concat([Buffer.alloc(128),bytes]));
  let calls=0;const exif={async readRaw(){return {JpgFromRaw:'binary',JpgFromRawStart:128,JpgFromRawLength:bytes.length,ImageWidth:800,ImageHeight:600};},async extractBinaryTagToBuffer(){calls++;return bytes;},async end(){}};
  const item={id:'range',path:file,fingerprint:'one',raw:true};
  const fast=new PreviewService(path.join(root,'fast'),{exif});t.after(()=>fast.close());await fast.get(item,'preview');assert.equal(calls,0);assert.equal(fast.stats.directExtractions,1);
  const fallback=new PreviewService(path.join(root,'fallback'),{exif:{...exif,async readRaw(){return{JpgFromRaw:'binary',JpgFromRawStart:1,JpgFromRawLength:bytes.length};}}});t.after(()=>fallback.close());await fallback.get(item,'preview');assert.equal(calls,1);
});

test('the disk cache prunes least recently used previews, honours its limit and can be cleared', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'photocull-cache-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fixtures(path.join(root, 'photos'), 3);
  const library = new Library(path.join(root, 'state')), s = await library.scan(path.join(root, 'photos'));
  const cache = path.join(root, 'cache'), items = s.items.map(i => library.item(s.id, i.id));
  const first = new PreviewService(cache); t.after(() => first.close());
  for (const item of items) await first.get(item, 'thumb');
  const files = item => [first.key(item, 'thumb') + '.jpg', first.key(item, 'thumb') + '.jpg.json'].map(name => path.join(cache, name));
  // Everything was made an hour ago, the oldest first.
  for (const [index, item] of items.entries()) {
    const then = new Date(Date.now() - 3600_000 + index * 1000);
    for (const file of files(item)) await fs.utimes(file, then, then);
  }
  // Reading the oldest preview from disk marks it as used.
  const second = new PreviewService(cache); t.after(() => second.close());
  await second.get(items[0], 'thumb'); await new Promise(resolve => setTimeout(resolve, 50));
  const sizes = await Promise.all(items.map(async item => (await Promise.all(files(item).map(f => fs.stat(f)))).reduce((n, st) => n + st.size, 0)));
  await second.setDiskLimit(sizes[0] + 1);
  const exists = file => fs.access(file).then(() => true, () => false);
  assert.deepEqual(await Promise.all(files(items[0]).map(exists)), [true, true], 'the recently used preview is kept');
  assert.deepEqual(await Promise.all([...files(items[1]), ...files(items[2])].map(exists)), [false, false, false, false]);
  assert.equal((await second.diskUsage()).limit, sizes[0] + 1);
  await assert.rejects(second.setDiskLimit(0), /Invalid preview cache size/);
  const cleared = await second.clearDisk();
  assert.ok(cleared.freed >= sizes[0]); assert.equal(cleared.bytes, 0);
  assert.equal((await second.get(items[0], 'thumb')).length > 0, true, 'previews regenerate after clearing');
});

test('loupe support: real oriented sizes, cached-only peeks and untouched full-size JPEGs', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'photocull-loupe-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fixtures(path.join(root, 'photos'), 3);
  const library = new Library(path.join(root, 'state')), s = await library.scan(path.join(root, 'photos'));
  const previews = new PreviewService(path.join(root, 'cache')); t.after(() => previews.close());
  const [upright, , rotated] = s.items.map(i => library.item(s.id, i.id));
  assert.deepEqual(await previews.dimensions(upright), { width: 1800, height: 1200 });
  assert.deepEqual(await previews.dimensions(rotated), { width: 1200, height: 1800 }, 'EXIF orientation 6 swaps the axes');
  // peek never generates anything.
  assert.equal(await previews.peek(upright, 'preview'), null);
  assert.equal(previews.stats.generated, 0);
  const generated = await previews.get(upright, 'preview');
  assert.deepEqual(await previews.peek(upright, 'preview'), generated);
  const fresh = new PreviewService(path.join(root, 'cache')); t.after(() => fresh.close());
  assert.deepEqual(await fresh.peek(upright, 'preview'), generated, 'peek reads the disk cache');
  assert.equal(fresh.status(upright, 'preview').info.type, 'original');
  // Screen sizes come from the 2560 px preview: also for a cache made before they existed, and never by enlarging.
  assert.equal(await fresh.peek(rotated, 'preview1440'), null);
  await fs.rename(upright.path, upright.path + '.away');
  const screen = await fresh.peek(upright, 'preview1440'), screenMeta = await sharp(screen).metadata();
  assert.deepEqual([screenMeta.width, screenMeta.height, screenMeta.hasProfile], [1440, 960, true]);
  assert.ok(screen.length < generated.length);
  assert.ok(generated.equals(await fresh.get(upright, 'preview2048')), 'an 1800 px photo is not enlarged to 2048');
  await fs.rename(upright.path + '.away', upright.path);
  assert.ok(screen.equals(await previews.get(upright, 'preview1440'))); assert.equal(previews.stats.generated, 1, 'read back from disk');
  // A damaged file is made again, and a cache that takes no files still shows the photo.
  const damaged = path.join(root, 'cache', previews.key(upright, 'preview1440') + '.jpg'); await fs.writeFile(damaged, 'damaged');
  const repair = new PreviewService(path.join(root, 'cache')); t.after(() => repair.close());
  assert.ok(screen.equals(await repair.get(upright, 'preview1440'))); assert.ok(screen.equals(await fs.readFile(damaged)));
  await fs.rm(damaged); await fs.mkdir(damaged);
  const blocked = new PreviewService(path.join(root, 'cache')); t.after(() => blocked.close());
  assert.ok(screen.equals(await blocked.get(upright, 'preview1440')));
  await fs.rm(damaged, { recursive: true }); await fs.writeFile(damaged, screen);
  // More of them at once than there are image jobs, with no preview made yet.
  const cold = new PreviewService(path.join(root, 'cold')); t.after(() => cold.close());
  const turnedScreens = await Promise.all(Array.from({ length: 5 }, (_, i) => cold.get({ ...rotated, id: `copy-${i}`, fileId: `copy-${i}` }, 'preview1440')));
  for (const data of turnedScreens) { const { width, height, orientation = 1 } = await sharp(data).metadata(); assert.deepEqual([width, height, orientation], [960, 1440, 1]); }
  const saved = previews.key(upright, 'preview1440'); await previews.retry(upright);
  await assert.rejects(fs.access(path.join(root, 'cache', saved + '.jpg')), 'Retry preview forgets screen sizes too');
  assert.equal(await previews.peek(upright, 'preview1440'), null);
  // An upright JPEG is served byte for byte at full size; a rotated one is re-encoded upright.
  assert.deepEqual(await previews.get(upright, 'full'), await fs.readFile(upright.path));
  const turned = await sharp(await previews.get(rotated, 'full')).metadata();
  assert.deepEqual([turned.width, turned.height, turned.orientation ?? 1], [1200, 1800, 1]);
});

test('a RAW full-size request passes the upright embedded JPEG through and reports the RAW size', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'photocull-loupe-raw-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const bytes = await sharp({ create: { width: 6000, height: 4000, channels: 3, background: '#628c70' } }).jpeg().toBuffer();
  const file = path.join(root, 'a.ARW'); await fs.writeFile(file, Buffer.concat([Buffer.alloc(64), bytes]));
  const tags = orientation => ({ JpgFromRaw: 'binary', JpgFromRawStart: 64, JpgFromRawLength: bytes.length, ExifImageWidth: 6000, ExifImageHeight: 4000, Orientation: orientation });
  const service = orientation => new PreviewService(path.join(root, `cache-${orientation}`), { exif: { async readRaw() { return tags(orientation); }, async extractBinaryTagToBuffer() { return bytes; }, async end() {} } });
  const upright = service(1); t.after(() => upright.close());
  const item = { id: 'raw', path: file, fingerprint: 'one', raw: true };
  assert.deepEqual(await upright.dimensions(item), { width: 6000, height: 4000 });
  assert.ok((await upright.get(item, 'full')).equals(bytes), 'served without re-encoding');
  assert.equal(upright.info(item, 'full').type, 'embedded');
  const portrait = service(6); t.after(() => portrait.close());
  assert.deepEqual(await portrait.dimensions(item), { width: 4000, height: 6000 });
  const turned = await sharp(await portrait.get(item, 'full')).metadata();
  assert.deepEqual([turned.width, turned.height], [4000, 6000], 'RAW orientation is still applied');
});

test('Dehancer TIFF pixels serve all cached sizes and zoom; originals stay available and saves invalidate', async t => {
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'photocull-dehancer-preview-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const source=path.join(dir,'original.jpg'),tiff=path.join(dir,'edit.tif'),cache=path.join(dir,'cache');
  const make=(file,color)=>sharp({create:{width:800,height:600,channels:3,background:color}})[file.endsWith('tif')?'tiff':'jpeg']().toFile(file);
  await make(source,'#00ff00');await make(tiff,'#ff0000');
  const originalBytes=await fs.readFile(source);
  const item={id:'photo',path:source,fingerprint:'source',raw:true,develop:{tiff,edited:true}},events=[];
  const service=new PreviewService(cache,{onState:s=>events.push(s),exif:{end:async()=>{}}});t.after(()=>service.close());
  const pixel=async bytes=>[...(await sharp(bytes).resize(1,1).raw().toBuffer())].slice(0,3);
  for(const kind of ['thumb','preview','full']) {
    const bytes=await service.get(item,kind);const rgb=await pixel(bytes);assert.ok(rgb[0]>240 && rgb[1]<10);
    assert.deepEqual(await service.peek(item,kind),bytes);assert.match(service.info(item,kind).source,/Dehancer/);
  }
  assert.equal(service.stats.generated,3);assert.deepEqual(await service.dimensions(item),{width:800,height:600});
  await service.get(item,'thumb');assert.equal(service.stats.generated,3);
  const reopened=new PreviewService(cache,{exif:{end:async()=>{}}});t.after(()=>reopened.close());await reopened.get(item,'thumb');assert.equal(reopened.stats.diskHits,1);
  const original=await service.get({...item,raw:false,develop:null},'preview');const green=await pixel(original);assert.ok(green[1]>240 && green[0]<10);
  await make(tiff,'#0000ff');service.invalidatePhoto(item);assert.equal(events.at(-1).state,'invalidated');assert.equal(await service.peek(item,'thumb'),null);
  const blue=await pixel(await service.get(item,'thumb'));assert.ok(blue[2]>240 && blue[0]<10);
  assert.deepEqual(await fs.readFile(source),originalBytes);
});


test('hand-off suspension releases cached Windows inputs and restores edited pixels afterward', async t => {
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'photocull-handoff-release-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const source=path.join(dir,'source.jpg'),tiff=path.join(dir,'edit.tif');
  await sharp({create:{width:80,height:60,channels:3,background:'#0000ff'}}).jpeg().toFile(source);
  await sharp({create:{width:80,height:60,channels:3,background:'#ff0000'}}).tiff().toFile(tiff);
  const service=new PreviewService(path.join(dir,'cache'));t.after(()=>service.close());
  const item={id:'release',path:source,fingerprint:'source',raw:false,develop:{tiff,editedBy:'custom'}};
  const edited=await service.get(item,'thumb');await service.suspendHandoffs([item]);
  const moved=tiff+'.moved';await fs.rename(tiff,moved);await fs.rename(moved,tiff);
  const original=await service.get(item,'thumb');assert.notDeepEqual(original,edited);
  service.resumeHandoffs([item]);assert.deepEqual(await service.get(item,'thumb'),edited);
});
