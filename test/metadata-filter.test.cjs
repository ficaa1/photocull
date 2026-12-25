const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const sharp = require('sharp');
const { PreviewService } = require('../src/previews.cjs');
const { compile, fromExif, descriptive } = require('../src/renderer/metadata-filter.js');

const portrait = { name: 'frame-1.jpg', camera: 'Sony A7', lens: '50mm prime', iso: 800, f: 2.8,
  focal: 50, shutter: 0.004, orient: 'portrait', date: '2026-11-03', keywords: ['Studio', 'portrait'],
  title: 'Golden Hour', caption: 'Two dancers', creator: 'Ana', copyright: '2026' };
const wide = { ...portrait, name: 'frame-2.jpg', iso: 400, focal: 85, keywords: ['outdoors'], title: 'Hills', orient: 'landscape' };
const unknown = { name: 'untagged.jpg', keywords: [] };
const matches = (query, filters) => [portrait, wide, unknown].filter(compile(query, filters)).map(row => row.name);

test('boolean queries group phrases and field comparisons with NOT before AND before OR', () => {
  const first = ['frame-1.jpg'], second = ['frame-2.jpg'];
  for (const [query, expected] of [
    ['title:"golden hour" camera:a7 lens:50 ISO>=800 AND f<=2.8', first],
    ['"golden hour" AND caption:dancers creator:ANA date:2026-11 orient:portrait', first],
    ['tag:studio or kw:outdoor NOT focal>=85', first],
    ['iso:100-400 -kw:studio', second], ['iso>400 shutter:1/250', first],
    ['tag:studio OR focal>=85 iso<800', [...first, ...second]], ['-frame NOT tag:studio', ['untagged.jpg']],
    ['kw:outdoors AND NOT "Golden Hour"', second], ['focal:85-50', []], ['iso>=oops', []],
    ['iso<=0', []], ['frame-2', second], ['frame missing', []],
    ['"OR"', [...first, ...second]], ['"title:hills"', []]
  ]) assert.deepEqual(matches(query), expected, query);
});

test('facet filters intersect the query, enforce inclusive bounds and reject unknown metadata', () => {
  const criteria = { camera: 'Sony A7', lens: '50mm prime', orient: 'portrait', date: '2026-11-03',
    dateFrom: '2026-11-03', dateTo: '2026-11-03', keyword: 'Studio', isoMin: '400', isoMax: '800',
    fMax: '2.8', focalMin: '50', shutterMin: '1/250', shutterMax: '1/200' };
  assert.deepEqual(matches('creator:Ana OR untagged', criteria), ['frame-1.jpg']);
  for (const overrides of [{ dateTo: '2026-11-02' }, { keyword: 'outdoors' }, { isoMax: '799' }, { shutterMin: '1/200' }])
    assert.deepEqual(matches('', { ...criteria, ...overrides }), []);
  assert.deepEqual(matches('', { dateTo: '2027' }), ['frame-1.jpg', 'frame-2.jpg']);
});

test('the EXIF index uses capture-local dates, oriented source dimensions and descriptive fallbacks', () => {
  const tags = { Model: 'A7', LensModel: 'Prime', FocalLength: 85, ISO: '800', FNumber: '2.8', ExposureTime: '1/250',
    DateTimeOriginal: '2026:11:03 23:50:00-06:00', ImageWidth: 6000, ImageHeight: 4000, Orientation: 6,
    ObjectName: 'Portrait', Artist: 'Ana', CopyrightNotice: '©', 'Caption-Abstract': 'Dancer', Keywords: 'dance' };
  assert.deepEqual(fromExif(tags), { camera: 'A7', lens: 'Prime', focal: 85, iso: 800, f: 2.8, shutter: 0.004,
    date: '2026-11-03', orient: 'portrait', embedded: { title: 'Portrait', creator: 'Ana', copyright: '©', caption: 'Dancer', keywords: ['dance'] } });
  assert.equal(fromExif({ ImageWidth: 200, ImageHeight: 200 }).orient, 'square');
  assert.equal(fromExif({}).orient, '');
  const item = { captureMetadata: { creator: 'Capture' }, sidecarMetadata: { title: 'Sidecar' }, metadataOverrides: { creator: '', keywords: [] } };
  assert.deepEqual(descriptive(item, fromExif(tags).embedded, { caption: 'Preset' }),
    { title: 'Sidecar', caption: 'Dancer', creator: '', copyright: '©', keywords: [] });
});

test('a photo header gives the details ExifTool settles on, or none at all', { timeout: 60000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'photocull-header-')), service = new PreviewService(path.join(root, 'cache'));
  t.after(async () => { await service.close(); await fs.rm(root, { recursive: true, force: true }); });
  const image = sharp({ create: { width: 90, height: 60, channels: 3, background: '#738c62' } }), jpeg = await image.clone().jpeg().toBuffer(), tiff = await image.clone().tiff().toBuffer();
  const camera = { Make: 'SONY', Model: 'ILCE-7CM2', LensModel: 'FE 35mm F1.8', SerialNumber: '0042', FocalLength: 35, FNumber: 1.8, ExposureTime: 0.004, ISO: 640,
    DateTimeOriginal: '2026:11:03 18:05:00', SubSecTimeOriginal: '250', ExifImageWidth: 6000, ExifImageHeight: 4000 };
  const words = { 'XMP-dc:Title': 'Čas & <more>', 'XMP-dc:Creator': ['Ana', 'Bo'], 'XMP-dc:Subject': ['dance', '2026'] };
  const answered = { full: { ...camera, ...words, 'Orientation#': 6, Artist: 'Exif name', Copyright: '© Ana', Software: 'Editor' }, 'full.arw': { ...camera, 'Orientation#': 8 }, bare: null, odd: { Model: '300', ImageDescription: '1.50', Copyright: 'TRUE', Artist: 'Ana  ', ExposureTime: 1.3, FNumber: 0.95 } };
  const left = { artists: { ...camera, Artist: 'Ana; Bo' }, iptc: { ...camera, 'IPTC:Keywords': ['dance'] }, padded: { ...camera, 'XMP-dc:Title': ' title ' }, 'xmp-date': { ...camera, DateTimeOriginal: null, 'XMP-photoshop:DateCreated': '2026:01:02 03:04:05' },
    'thumbnail': { ...camera, Artist: null, 'IFD1:Artist': 'Ana' }, 'other.arw': { ...camera, Make: 'OTHER' } };
  const item = name => ({ id: name, path: path.join(root, name.endsWith('.arw') ? name : name + '.jpg'), fingerprint: '1' });
  await Promise.all(Object.entries({ ...answered, ...left }).flatMap(([name, tags]) => ['II', 'MM'].map(async order => {
    const photo = item(`${order}-${name}`), raw = name.endsWith('.arw');
    await fs.writeFile(photo.path, raw ? tiff : jpeg);
    if (!tags) return;
    const known = Object.fromEntries(Object.entries(tags).filter(([, value]) => value !== null));
    // ExifTool writes a TIFF only under its own name.
    if (raw) await fs.rename(photo.path, photo.path + '.tif');
    await service.exif.write(raw ? photo.path + '.tif' : photo.path, known, ['-overwrite_original', '-exifbyteorder=' + order]);
    if (raw) await fs.rename(photo.path + '.tif', photo.path);
  })));
  const { index, captureTime, cameraKey, provisional } = await service.firstMetadata(item('II-full'));
  assert.deepEqual({ index, captureTime, cameraKey, provisional }, { provisional: true, captureTime: Date.UTC(2026, 10, 3, 18, 5, 0, 250), cameraKey: 'SONY:ILCE-7CM2:0042',
    index: { camera: 'ILCE-7CM2', lens: 'FE 35mm F1.8', iso: 640, focal: 35, f: 1.8, shutter: 0.004, orient: 'portrait', date: '2026-11-03',
      embedded: { title: 'Čas & <more>', caption: '', creator: 'Ana', copyright: '© Ana', keywords: ['dance'] } } });
  for (const name of Object.keys(answered).flatMap(name => ['II-' + name, 'MM-' + name])) {
    const first = await service.firstMetadata(item(name)), full = await service.metadata(item(name));
    assert.ok(first?.provisional, name + ' is answered from its header');
    assert.deepEqual([first.index, first.captureTime, first.cameraKey], [full.index, full.captureTime, full.cameraKey], name);
  }
  for (const name of Object.keys(left).flatMap(name => ['II-' + name, 'MM-' + name])) assert.equal(await service.firstMetadata(item(name)), null, name + ' is left to ExifTool');
  const good = await fs.readFile(item('II-full').path), damaged = { empty: Buffer.alloc(0), text: Buffer.from('not a photo'), cut: good.subarray(0, 300), garbage: Buffer.concat([Buffer.from('garbage'), good]), 'bad-offset': Buffer.from(good) };
  // Software, which the reader itself does not use.
  damaged['bad-offset'].writeUInt32LE(0x7fffffff, good.indexOf(Buffer.from([0x31, 0x01, 0x02, 0x00])) + 8);
  for (const [name, bytes] of Object.entries(damaged)) { await fs.writeFile(item(name).path, bytes); assert.equal(await service.firstMetadata(item(name)), null, name + ' is left to ExifTool'); }

  const saved = path.join(root, 'cache', service.baseKey(item('II-full')) + '.metadata-v6.json'), entry = await fs.readFile(saved);
  for (const broken of [Buffer.alloc(0), Buffer.alloc(entry.length), entry.subarray(0, -1)]) {
    await fs.writeFile(saved, broken); service.metadataJobs.clear();
    assert.equal((await service.firstMetadata(item('II-full'))).provisional, true, 'an entry cut short by a crash is not used');
    await service.metadata(item('II-full'));
    assert.deepEqual(await fs.readFile(saved), entry, 'and is replaced');
  }
});
