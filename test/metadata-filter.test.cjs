const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { closeSync, constants, openSync } = require('node:fs');
const { execFileSync } = require('node:child_process');
const os = require('node:os');
const path = require('node:path');
const sharp = require('sharp');
const { PreviewService } = require('../src/previews.cjs');
const { readHeader } = require('../src/photo-header.cjs');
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

test('a star filter matches at least or exactly that many stars, also while metadata is being read', () => {
  const rows = [0, 1, 2, 3, 4, 5].map(rating => ({ name: `${rating}.jpg`, rating, keywords: [], metadataPending: true }));
  const rated = (filters, query = '') => rows.filter(compile(query, filters)).map(row => row.rating);
  for (const [rating, expected] of [['1+', [1, 2, 3, 4, 5]], ['3+', [3, 4, 5]], ['5', [5]], ['0', [0]], ['2', [2]]])
    assert.deepEqual(rated({ rating }), expected, rating);
  assert.deepEqual(rated({ rating: '3+' }, '4.jpg OR 1.jpg'), [4]);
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
  const folder = {}, fromHeader = async item => (await service.firstMetadata(folder, [item]))[0].value ?? null;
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
  const { index, captureTime, cameraKey, provisional } = await fromHeader(item('II-full'));
  assert.deepEqual({ index, captureTime, cameraKey, provisional }, { provisional: true, captureTime: Date.UTC(2026, 10, 3, 18, 5, 0, 250), cameraKey: 'SONY:ILCE-7CM2:0042',
    index: { camera: 'ILCE-7CM2', lens: 'FE 35mm F1.8', iso: 640, focal: 35, f: 1.8, shutter: 0.004, orient: 'portrait', date: '2026-11-03',
      embedded: { title: 'Čas & <more>', caption: '', creator: 'Ana', copyright: '© Ana', keywords: ['dance'] } } });
  for (const name of Object.keys(answered).flatMap(name => ['II-' + name, 'MM-' + name])) {
    const first = await fromHeader(item(name)), full = await service.metadata(item(name));
    assert.ok(first?.provisional, name + ' is answered from its header');
    assert.deepEqual([first.index, first.captureTime, first.cameraKey], [full.index, full.captureTime, full.cameraKey], name);
  }
  for (const name of Object.keys(left).flatMap(name => ['II-' + name, 'MM-' + name])) assert.equal(await fromHeader(item(name)), null, name + ' is left to ExifTool');
  const good = await fs.readFile(item('II-full').path), damaged = { empty: Buffer.alloc(0), text: Buffer.from('not a photo'), cut: good.subarray(0, 300), garbage: Buffer.concat([Buffer.from('garbage'), good]), 'bad-offset': Buffer.from(good) };
  // Software, which the reader itself does not use.
  damaged['bad-offset'].writeUInt32LE(0x7fffffff, good.indexOf(Buffer.from([0x31, 0x01, 0x02, 0x00])) + 8);
  for (const [name, bytes] of Object.entries(damaged)) { await fs.writeFile(item(name).path, bytes); assert.equal(await fromHeader(item(name)), null, name + ' is left to ExifTool'); }

  if (process.platform === 'linux') {
    const open = await Promise.all((await fs.readdir('/proc/self/fd')).map(fd => fs.readlink('/proc/self/fd/' + fd).catch(() => '')));
    assert.deepEqual(open.filter(file => file.endsWith('.jpg') || file.endsWith('.arw')), [], 'every photo is closed again');
  }

  if (process.platform !== 'win32') {
    // Opening a pipe for reading waits for a writer, so these keep all of Node's file threads busy, as image work does.
    const pipes = Array.from({ length: 8 }, (_, i) => path.join(root, 'pipe-' + i));
    for (const pipe of pipes) execFileSync('mkfifo', [pipe]);
    await fs.copyFile(item('II-full').path, item('unread').path);
    const busy = pipes.map(pipe => fs.open(pipe).then(handle => handle.close()));
    try { assert.ok((await fromHeader(item('unread')))?.provisional, 'a busy computer is not taken for a slow drive'); }
    finally { for (const pipe of pipes) for (let done = false; !done;) { try { closeSync(openSync(pipe, constants.O_WRONLY | constants.O_NONBLOCK)); done = true; } catch { await new Promise(resolve => setTimeout(resolve, 5)); } } }
    await Promise.all(busy);
  }

  const saved = path.join(root, 'cache', service.baseKey(item('II-full')) + '.metadata-v6.json'), entry = await fs.readFile(saved);
  for (const broken of [Buffer.alloc(0), Buffer.alloc(entry.length), entry.subarray(0, -1)]) {
    await fs.writeFile(saved, broken); service.metadataJobs.clear();
    const old = saved + '.old'; await fs.rm(old, { force: true }); await fs.link(saved, old);
    assert.equal((await fromHeader(item('II-full'))).provisional, true, 'an entry cut short by a crash is not used');
    await service.metadata(item('II-full'));
    assert.deepEqual(await fs.readFile(saved), entry, 'and is replaced');
    assert.deepEqual(await fs.readFile(old), Buffer.from(broken), 'by another file, so no reader ever finds half an entry');
  }
});

const segment = (kind, body) => { const head = Buffer.from([0xff, kind, 0, 0]); head.writeUInt16BE(body.length + 2, 2); return Buffer.concat([head, body]); };
const jpeg = (...segments) => Buffer.concat([Buffer.from([0xff, 0xd8]), ...segments, segment(0xc0, Buffer.from([8, 0, 60, 0, 90, 1, 1, 0x11, 0])), Buffer.from([0xff, 0xda, 0, 2, 0xff, 0xd9])]);
const exif = (block, ...others) => jpeg(segment(0xe1, Buffer.concat([Buffer.from('Exif\0\0'), block])), ...others);
const xmp = text => jpeg(segment(0xe1, Buffer.from('http://ns.adobe.com/xap/1.0/\0' + text)));
const ASCII = 2, SHORT = 3, LONG = 4, RATIONAL = 5;
// `parts` lists each directory's position and rows of [tag, type, count, value]; a text or buffer as the value is stored after them.
function tiff(parts, size = 0) {
  const chunks = [[0, Buffer.from('II*\0\x08\0\0\0', 'latin1')]];
  let free = Math.max(...parts.map(([at, rows]) => at + rows.length * 12 + 6));
  for (const [at, rows, next = 0] of parts) {
    const block = Buffer.alloc(rows.length * 12 + 6); block.writeUInt16LE(rows.length); block.writeUInt32LE(next, block.length - 4);
    rows.forEach(([tag, type, count, value], i) => {
      const row = 2 + i * 12, data = typeof value === 'number' ? null : Buffer.from(value);
      block.writeUInt16LE(tag, row); block.writeUInt16LE(type, row + 2); block.writeUInt32LE(count ?? data.length, row + 4); block.writeUInt32LE(data ? free : value, row + 8);
      if (data) { chunks.push([free, data]); free += data.length; }
    });
    chunks.push([at, block]);
  }
  const file = Buffer.alloc(Math.max(size, free));
  for (const [at, chunk] of chunks) chunk.copy(file, at);
  return file;
}
const ratio = (over, under) => { const value = Buffer.alloc(8); value.writeUInt32LE(over); value.writeUInt32LE(under, 4); return value; };
const shot = (make, focal = ratio(35, 1), ...more) => [[0x10f, ASCII, null, make + '\0'], [0x110, ASCII, null, 'Model 1\0'], [0x829a, RATIONAL, 1, ratio(1, 250)], [0x829d, RATIONAL, 1, ratio(28, 10)], [0x8827, SHORT, 1, 640],
  [0x9003, ASCII, null, '2026:11:03 18:05:00\0'], [0x920a, RATIONAL, 1, focal], [0xa002, LONG, 1, 6000], [0xa003, LONG, 1, 4000], ...more];

test('a photo header leaves values that maker notes, other images in a raw file or an unusual size could change', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'photocull-header-')); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const read = async (name, bytes) => { const file = path.join(root, name); await fs.writeFile(file, bytes); return readHeader(file); };
  const notes = [0x927c, 7, 200, 600], lens = [0x9416, 1, 4, 0], raw = (make, ...more) => tiff([[8, shot(make, ratio(35, 1), ...more)], [600, [lens]]], 1000);
  const titledNotes = row => tiff([[8, shot('SONY', ratio(2516, 100), [0x927c, 7, null, Buffer.concat([Buffer.from('SONY DSC \0\0\0'), tiff([[8, [row]]]).subarray(8)])])]]);
  const rows = count => tiff([[8, [...shot('SONY'), ...Array(count - 9).fill([0x9000, SHORT, 1, 1])]]]);
  const chain = count => tiff(Array.from({ length: count }, (_, i) => [8 + i * 300, i ? [[0x103, SHORT, 1, 6]] : shot('SONY'), i < count - 1 ? 308 + i * 300 : 0]));
  const comments = (count, size) => exif(rows(9), ...Array(count).fill(segment(0xfe, Buffer.alloc(size))));
  const packet = size => tiff([[8, shot('SONY', ratio(35, 1), [0x2bc, 1, null, '<a>' + ' '.repeat(size - 7) + '</a>'])]]);
  const titled = size => tiff([[8, [...shot('SONY'), [0x10e, ASCII, null, 'x'.repeat(size - 1) + '\0']]]]);
  for (const [name, answered, left] of [
    ['focal length in Sony notes.arw', raw('SONY', notes), tiff([[8, shot('SONY', ratio(2516, 100), notes)], [600, [lens]]], 1000)],
    ['focal length in titled Sony notes.arw', titledNotes([0x9400, 1, 4, 0]), titledNotes(lens)],
    ['notes of an unknown brand.jpg', exif(raw('SONY', notes)), exif(raw('OTHER', notes))],
    ['lens only in Nikon notes.jpg', exif(raw('NIKON', notes, [0xa434, ASCII, null, 'Prime\0'])), exif(raw('NIKON', notes))],
    ['ISO only in notes.jpg', exif(raw('SONY', notes)), exif(tiff([[8, [...shot('SONY').filter(([tag]) => tag !== 0x8827), notes]], [600, [lens]]], 1000))],
    ['details of another image.arw', raw('SONY', [0x14a, LONG, 1, 600]), tiff([[8, shot('SONY', ratio(35, 1), [0x14a, LONG, 1, 600])], [600, [[0x8827, SHORT, 1, 100]]]])],
    ['other images in a JPEG.jpg', exif(raw('SONY')), exif(raw('SONY', [0x14a, LONG, 1, 600]))],
    ['rows.arw', rows(256), rows(257)], ['directories.arw', chain(12), chain(13)], ['text.arw', titled(4096), titled(4097)], ['XMP.arw', packet(64 * 1024), packet(64 * 1024 + 1)],
    ['segments.jpg', comments(125, 0), comments(126, 0)], ['bytes read.jpg', comments(14, 65000), comments(17, 65000)]
  ]) {
    assert.equal((await read(name, answered))?.index.camera, 'Model 1', name + ': the photo without it is answered');
    assert.equal(await read(name, left), null, name);
  }
});

test('a crafted photo header cannot hold up everyone else', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'photocull-header-')); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const spaces = ' '.repeat(65000) + 'x', core = '<r xmlns:dc="http://purl.org/dc/elements/1.1/">', dates = Array(5000).fill([0x9000, SHORT, 1, 1]);
  for (const [name, bytes] of Object.entries({
    'spaces.arw': tiff([[8, [[0x8298, ASCII, null, spaces]]]]), 'open tag.jpg': xmp('<a ' + 'b '.repeat(32000)), 'long name.jpg': xmp('<' + 'a'.repeat(65000)), 'open quotes.jpg': xmp('<a "'.repeat(16000)),
    'list.jpg': xmp(core + '<dc:subject><rdf:Bag>' + '<rdf:li>a</rdf:li>  '.repeat(3000) + 'x</rdf:Bag></dc:subject></r>'), 'circle.arw': tiff([[8, Array(5000).fill([0x8825, LONG, 1, 8])]]),
    'far directories.arw': tiff([[8, [...shot('SONY'), ...Array(5000).fill([0x14a, LONG, 1, 100000])]], [100000, dates]]), 'segments.jpg': jpeg(Buffer.concat(Array(250000).fill(segment(0xfe, Buffer.alloc(0))))),
  })) {
    const file = path.join(root, name); await fs.writeFile(file, bytes);
    const start = performance.now(), answer = await readHeader(file), time = performance.now() - start;
    assert.equal(answer, null, name); assert.ok(time < 250, `${name} took ${Math.round(time)} ms`);
  }
});
