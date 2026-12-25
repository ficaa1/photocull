// Reads the details behind search, filters and burst stacks straight from a photo's header.
// ExifTool still reads every photo and has the last word. Any file it might answer differently for gets no answer here.
const fs = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');
const { Worker } = require('node:worker_threads');
const { fromExif } = require('./renderer/metadata-filter.js');
const { captureTime } = require('./renderer/culling.js');

// Real photos stay far below these. A file beyond any of them is damaged or crafted, and would hold up everyone else.
const PAGE = 128 * 1024, MAX_BYTES = 1024 * 1024, MAX_TEXT = 4096, MAX_XMP = 64 * 1024, MAX_ROWS = 256, MAX_DIRECTORIES = 12, MAX_SEGMENTS = 128;
const TEXT = { 0x10e: 'ImageDescription', 0x10f: 'Make', 0x110: 'Model', 0x13b: 'Artist', 0x8298: 'Copyright', 0x9003: 'DateTimeOriginal', 0x9291: 'SubSecTimeOriginal', 0xa431: 'SerialNumber', 0xa434: 'LensModel' };
const WHOLE = { 0x112: 'Orientation', 0x8827: 'ISO', 0xa002: 'ExifImageWidth', 0xa003: 'ExifImageHeight' };
const RATIO = { 0x829a: 'ExposureTime', 0x829d: 'FNumber', 0x920a: 'FocalLength' };
const NAMES = { ...TEXT, ...WHOLE, ...RATIO };
const SIZE_TAGS = [0x100, 0x101], SUB_IFDS = 0x14a, XMP_TAG = 0x2bc, EXIF_IFD = 0x8769, OTHER_IFDS = [0x8825, 0xa005], MAKER_NOTES = 0x927c, SONY_LENS_NOTES = 0x9416;
const TYPE_BYTES = [0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8, 4];
// IPTC, Photoshop, DNG and Camera Raw blocks hold tags of the same names.
const FOREIGN = tag => [0x83bb, 0x8649, 0xc612].includes(tag) || tag >= 0xfde8;
// Maker notes of these brands fill in missing values, but do not replace the ones read here. Sony's focal length is the exception, handled below.
const KNOWN_NOTES = /^(sony|nikon|fujifilm|olympus|om digital|apple|samsung)/i, NOTES_NAME_LENS = /^(nikon|olympus|om digital)/i;
const FROM_NOTES = ['Make', 'Model', 'ISO', 'FNumber', 'ExposureTime', 'FocalLength', 'DateTimeOriginal'];
const XMP_NAMES = { DateTimeOriginal: 'DateCreated', ISO: 'ISOSpeedRatings', ExifImageWidth: 'PixelXDimension', ExifImageHeight: 'PixelYDimension' };
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const unsure = () => { throw new Error('Left to ExifTool.'); };

function pages(file) {
  let page = Buffer.alloc(0), start = 0, budget = MAX_BYTES;
  return (offset, length) => {
    if (offset < start || offset + length > start + page.length) {
      const size = Math.max(PAGE, length);
      if ((budget -= size) < 0) unsure();
      const next = Buffer.allocUnsafe(size);
      page = next.subarray(0, fs.readSync(file, next, 0, size, offset)); start = offset;
    }
    const at = offset - start;
    return at + length <= page.length ? page.subarray(at, at + length) : unsure();
  };
}

// ExifTool's JSON turns text that looks like a number or a boolean into one, and the app sees it that way.
function asJson(text) {
  if (/[\0-\x1f\x7f]/.test(text)) unsure();
  if (/^(true|false)$/i.test(text)) return text.toLowerCase() === 'true';
  return /^-?(\d|[1-9]\d{1,14})(\.\d{1,16})?(e[-+]?\d{1,3})?$/i.test(text) ? Number(text) : text;
}
// A regular expression would start over at every space of a long run.
function trimSpaces(text) {
  let end = text.length;
  while (text[end - 1] === ' ') end--;
  return text.slice(0, end);
}
function textValue(name, bytes) {
  if (bytes.length > MAX_TEXT) unsure();
  const parts = utf8.decode(bytes).split('\0', 3), [text] = parts;
  // The photographer's and the editor's copyright, each ended by a NUL.
  if (name === 'Copyright') return asJson((parts.length === 1 ? text : trimSpaces(text) + '\n' + (parts.length > 2 ? trimSpaces(parts[1]) : parts[1])).replace(/\n$/, ''));
  // ExifTool splits this one into a list of names.
  if (name === 'Artist' && /^"|; /.test(text)) unsure();
  if (name === 'DateTimeOriginal' && !/^\d{4}(:\d\d){2} \d\d(:\d\d){2}$/.test(text)) unsure();
  return asJson(['Make', 'Model'].includes(name) ? text.trimEnd() : name === 'SubSecTimeOriginal' ? trimSpaces(text) : text);
}
// Perl rounds an exact half to even and JavaScript rounds it up.
const fixed = (value, digits) => value * 10 ** digits % 1 === 0.5 ? unsure() : value.toFixed(digits);
function ratioValue(name, over, under) {
  if (!under) unsure();
  const value = Number((over / under).toPrecision(10));
  if (name === 'ExposureTime') return value > 0 && value < 0.25001 ? `1/${Math.floor(0.5 + 1 / value)}` : Number(fixed(value, 1));
  if (name === 'FNumber') return value > 0 ? Number(fixed(value, value < 1 ? 2 : 1)) : value;
  return value && value < 0.001 ? unsure() : value;
}

function exif(read, length, isRaw) {
  const head = read(0, 8), order = head.toString('latin1', 0, 2), little = order === 'II' || order !== 'MM' && unsure();
  const u16 = (bytes, at) => little ? bytes.readUInt16LE(at) : bytes.readUInt16BE(at), u32 = (bytes, at) => little ? bytes.readUInt32LE(at) : bytes.readUInt32BE(at);
  if (u16(head, 2) !== 42) unsure();
  let directories = 0;
  const directory = at => {
    const count = u16(read(at, 2), 0);
    if (++directories > MAX_DIRECTORIES || count > MAX_ROWS) unsure();
    const block = read(at + 2, count * 12 + 4);
    const rows = Array.from({ length: count }, (_, i) => ({ tag: u16(block, i * 12), type: u16(block, i * 12 + 2), count: u32(block, i * 12 + 4), value: block.subarray(i * 12 + 8, i * 12 + 12) }));
    for (const { tag, type, count: values, value } of rows) {
      const size = TYPE_BYTES[type] * values, from = u32(value, 0);
      if (FOREIGN(tag) || !TYPE_BYTES[type] || size > 4 && (from < 8 || from + size > length || from < at + 2 + count * 12 && from + size > at)) unsure();
    }
    return { rows, next: u32(block, count * 12) };
  };
  const first = directory(u32(head, 4)), link = first.rows.filter(row => row.tag === EXIF_IFD);
  if (link.length > 1) unsure();
  const rows = [...first.rows, ...(link.length ? directory(u32(link[0].value, 0)).rows : [])], tags = {};
  for (const { tag, type, count, value } of rows) {
    const name = NAMES[tag];
    if (!name) continue;
    if (Object.hasOwn(tags, name)) unsure();
    if (TEXT[tag]) tags[name] = type === 2 ? textValue(name, count > 4 ? read(u32(value, 0), count) : value.subarray(0, count)) : unsure();
    else if (count !== 1) unsure();
    else if (WHOLE[tag]) tags[name] = type === 3 ? u16(value, 0) : type === 4 ? u32(value, 0) : unsure();
    else { const pair = type === 5 ? read(u32(value, 0), 8) : unsure(); tags[name] = ratioValue(name, u32(pair, 0), u32(pair, 4)); }
  }
  // The thumbnail's directory fills in what the photo's own lacks. A raw image's directory can replace it.
  for (let at = first.next; at; ) {
    const thumbnail = directory(at);
    if (thumbnail.rows.some(row => NAMES[row.tag] && !Object.hasOwn(tags, NAMES[row.tag]))) unsure();
    at = thumbnail.next;
  }
  for (const { count, value } of rows.filter(row => row.tag === SUB_IFDS)) {
    if (!isRaw || count !== 1 || directory(u32(value, 0)).rows.some(row => NAMES[row.tag])) unsure();
  }
  for (const { value } of rows.filter(row => OTHER_IFDS.includes(row.tag))) directory(u32(value, 0));
  const packet = rows.find(row => row.tag === XMP_TAG), notes = rows.find(row => row.tag === MAKER_NOTES);
  // Newer Sony maker notes repeat the focal length in tenths of a millimetre, and ExifTool prefers that one.
  if (notes && /^sony/i.test(tags.Make) && Math.abs(tags.FocalLength * 10 - Math.round(tags.FocalLength * 10)) > 1e-6) {
    const at = u32(notes.value, 0), titled = read(at, 4).toString('latin1') === 'SONY';
    if (directory(at + (titled ? 12 : 0)).rows.some(row => row.tag === SONY_LENS_NOTES)) unsure();
  }
  return { tags, notes: !!notes, sized: rows.some(row => SIZE_TAGS.includes(row.tag)),
    xmp: !packet ? '' : isRaw && packet.count <= MAX_XMP ? utf8.decode(read(u32(packet.value, 0), packet.count)) : unsure() };
}

function jpeg(read) {
  let found = { tags: {}, notes: false, sized: false, xmp: '' }, xmp = '', hasExif = false, size;
  for (let at = 2, left = MAX_SEGMENTS; ;) {
    if (!left--) unsure();
    const head = read(at, 4), kind = head[1], length = head.readUInt16BE(2);
    if (head[0] !== 0xff || length < 2) unsure();
    if (kind === 0xda) break;
    const body = read(at + 4, length - 2), starts = text => body.toString('latin1', 0, text.length) === text;
    if (kind === 0xe1 && starts('Exif\0\0') && !hasExif) {
      hasExif = true;
      const block = body.subarray(6);
      found = exif((offset, bytes) => offset + bytes <= block.length ? block.subarray(offset, offset + bytes) : unsure(), block.length, false);
    } else if (kind === 0xe1 && starts('http://ns.adobe.com/xap/1.0/\0') && !xmp) xmp = utf8.decode(body.subarray(29));
    else if (kind >= 0xc0 && kind <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(kind)) size = { ImageHeight: body.readUInt16BE(1), ImageWidth: body.readUInt16BE(3) };
    else if (![0xc4, 0xdb, 0xdd, 0xfe].includes(kind) && !(kind === 0xe0 && starts('JFIF\0')) && !(kind === 0xe2 && (starts('ICC_PROFILE\0') || starts('MPF\0'))) && !(kind === 0xee && starts('Adobe'))) unsure();
    at += 2 + length;
  }
  if (!size) unsure();
  return { ...found, xmp, size };
}

const ENTITIES = { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' };
const DUBLIN_CORE = 'http://purl.org/dc/elements/1.1/', CORE_NAMES = { title: 'Title', description: 'Description', creator: 'Creator', rights: 'Rights', subject: 'Subject' };
// Only the plain lists that cameras and editors write. A property in any other form is left to ExifTool.
function xmpTags(xmp) {
  const tags = {}, open = [];
  for (let at = xmp.indexOf('<'); at >= 0; at = xmp.indexOf('<', at)) {
    if (xmp[at + 1] === '?') { at = xmp.indexOf('?>', at); if (at < 0) unsure(); continue; }
    const from = at, closing = xmp[at + 1] === '/';
    while (xmp[++at] !== '>') {
      if (xmp[at] === '"' || xmp[at] === "'") at = xmp.indexOf(xmp[at], at + 1);
      if (at < 0 || at >= xmp.length || xmp[at] === '<') unsure();
    }
    const name = /^[\w:.-]+/.exec(xmp.slice(from + (closing ? 2 : 1), at))?.[0];
    if (!name || (closing ? open.pop() !== name : xmp[at - 1] !== '/' && !open.push(name))) unsure();
  }
  if (open.length) unsure();
  if (!xmp.includes(DUBLIN_CORE)) return tags;
  if (xmp.split(DUBLIN_CORE).length !== xmp.split(/xmlns:dc=(?:"http:\/\/purl.org\/dc\/elements\/1.1\/"|'http:\/\/purl.org\/dc\/elements\/1.1\/')/).length || /<!|Pantry|Ingredients/.test(xmp)) unsure();
  for (const [name, tag] of Object.entries(CORE_NAMES)) {
    const uses = xmp.split(new RegExp(`dc:${name}\\b`)).length - 1;
    if (!uses) continue;
    if (uses !== 2) unsure();
    const list = new RegExp(`<dc:${name}>\\s*<rdf:(Alt|Bag|Seq)>((?:\\s*<rdf:li(?: xml:lang=(?:"x-default"|'x-default'))?>[^<]+</rdf:li>)+)\\s*</rdf:\\1>\\s*</dc:${name}>`).exec(xmp);
    if (!list) unsure();
    const values = [...list[2].matchAll(/>([^<]+)<\/rdf:li>/g)].map(([, text]) => {
      if (text !== text.trim()) unsure();
      return asJson(text.replace(/&(\w*;?)/g, (_, entity) => ENTITIES[entity.replace(';', '')] && entity.endsWith(';') ? ENTITIES[entity.slice(0, -1)] : unsure()));
    });
    if (list[1] === 'Alt' && values.length > 1) unsure();
    tags[tag] = values.length > 1 ? values : values[0];
  }
  return tags;
}

function readHeader(file) {
  let handle;
  try {
    handle = fs.openSync(file);
    const read = pages(handle), magic = read(0, 4).toString('latin1');
    const raw = path.extname(file).toLowerCase() === '.arw' && ['II*\0', 'MM\0*'].includes(magic);
    if (!raw && !magic.startsWith('\xff\xd8\xff')) return null;
    const { tags, notes, sized, xmp, size } = raw ? exif(read, fs.fstatSync(handle).size, true) : jpeg(read);
    const lacks = name => tags[name] === undefined || tags[name] === '';
    if (raw && !/^sony/i.test(tags.Make) || notes && (!KNOWN_NOTES.test(tags.Make) || FROM_NOTES.some(lacks) || NOTES_NAME_LENS.test(tags.Make) && lacks('LensModel'))) return null;
    if (!tags.ExifImageWidth || !tags.ExifImageHeight) { if (raw || sized) return null; Object.assign(tags, size); }
    if (Object.values(NAMES).some(name => name !== 'SerialNumber' && lacks(name) && new RegExp(`\\b(${name}|${XMP_NAMES[name] || name})\\b`).test(xmp))) return null;
    Object.assign(tags, xmpTags(xmp));
    return { provisional: true, index: fromExif(tags), captureTime: captureTime(tags.DateTimeOriginal, tags.SubSecTimeOriginal), cameraKey: cameraKey(tags) };
  } catch { return null; } finally { if (handle !== undefined) fs.closeSync(handle); }
}

const cameraKey = tags => [tags.Make, tags.Model, tags.SerialNumber || tags.InternalSerialNumber].filter(Boolean).join(':');

// ExifTool needs at least 7 ms for a photo besides opening it, so headers pay off only on a drive that is quicker than that.
// Every slower read uses up the folder's allowance. Once that is gone, ExifTool answers instead.
const EXIFTOOL_MS = 7, ALLOWANCE_MS = 100, PATIENCE_MS = 250, IDLE_MS = 3000;

// Reads headers on a thread of its own. Node's few file threads also make the images: headers would wait behind those,
// a busy computer would look like a slow drive, and a drive that stops answering would hold up every other file.
class HeaderReader {
  allowances = new WeakMap();
  turn = Promise.resolve();
  // Answers for the first of these photos, as many as are ready in a moment. None once ExifTool is the quicker one for this folder.
  read(folder, photos) { return this.turn = this.turn.then(() => this.ask(folder, photos)).catch(() => { this.allowances.set(folder, 0); return []; }); }
  async ask(folder, photos) {
    const left = this.allowances.get(folder) ?? ALLOWANCE_MS;
    if (left <= 0 || this.unanswered) return [];
    clearTimeout(this.idle);
    if (!this.worker) {
      const worker = this.worker = new Worker(path.join(__dirname, 'header-worker.cjs'));
      worker.unref(); worker.on('error', () => {}); worker.on('exit', () => { if (this.worker === worker) this.worker = null; });
      await once(worker, 'message');
    }
    let timer;
    const reply = this.unanswered = once(this.worker, 'message').then(([message]) => message).finally(() => {
      this.unanswered = null;
      // The thread holds some 60 MB, and a folder needs it only while it opens.
      this.idle = setTimeout(() => this.close(), IDLE_MS).unref();
    });
    // A reply that has arrived while this thread was busy counts before the time is up.
    const late = new Promise(resolve => { timer = setTimeout(() => setImmediate(resolve, { answers: [], left: 0 }), PATIENCE_MS); });
    this.worker.postMessage({ photos, exifToolMs: EXIFTOOL_MS, allowance: { left, most: ALLOWANCE_MS } });
    try {
      const { answers, left } = await Promise.race([reply, late]);
      this.allowances.set(folder, left);
      return answers;
    } finally { clearTimeout(timer); }
  }
  close() { clearTimeout(this.idle); void this.worker?.terminate(); this.worker = null; }
}

module.exports = { readHeader, HeaderReader, cameraKey };
