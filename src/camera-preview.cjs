const fs = require('node:fs/promises');
const sharp = require('sharp');

// Two full JPEG segments; cameras write the EXIF block first and the MPF index right after it.
const HEAD_BYTES = 128 * 1024;
const MAX_BYTES = 4 * 1024 ** 2;
const FULL_HD_THUMBNAIL = 0x010002, SRGB = 1;

async function read(handle, position, length) {
  const data = Buffer.allocUnsafe(length); let filled = 0;
  while (filled < length) {
    const { bytesRead } = await handle.read(data, filled, length - filled, position + filled);
    if (!bytesRead) break;
    filled += bytesRead;
  }
  return data.subarray(0, filled);
}

// Reads outside the buffer throw, which bounds every count and offset a file can claim.
function tiff(data) {
  const little = data[0] === 0x49;
  const u16 = at => little ? data.readUInt16LE(at) : data.readUInt16BE(at);
  const u32 = at => little ? data.readUInt32LE(at) : data.readUInt32BE(at);
  const field = (directory, tag) => {
    for (let i = 0, at = directory + 2; i < u16(directory); i++, at += 12) if (u16(at) === tag) return at;
    throw new Error('Missing tag.');
  };
  return { u16, u32, field };
}

function mpfSegment(head) {
  if (head.readUInt16BE(0) !== 0xffd8) return null;
  let found = null;
  for (let at = 2; head[at] === 0xff; at += 2 + head.readUInt16BE(at + 2)) {
    if (head[at + 1] === 0xda) return found;
    if (head[at + 1] === 0xe2 && head.toString('latin1', at + 4, at + 8) === 'MPF\0') {
      found = { base: at + 8, data: head.subarray(at + 8, at + 2 + head.readUInt16BE(at + 2)) };
    }
  }
  return null;
}

// CIPA DC-007: the first entry is the photo itself; other offsets count from the segment's TIFF header.
function locate({ base, data }) {
  const { u32, field } = tiff(data), entries = field(u32(4), 0xb002), list = u32(entries + 8);
  if (u32(list + 8) !== 0) return null;
  for (let at = list + 16; at < list + u32(entries + 4); at += 16) {
    if ((u32(at) & 0x07ffffff) === FULL_HD_THUMBNAIL) return { photoEnd: u32(list + 4), start: base + u32(at + 8), size: u32(at + 4) };
  }
  return null;
}

function colorSpace(exif) {
  const { u16, u32, field } = tiff(exif.subarray(6));
  return u16(field(u32(field(u32(4), 0x8769) + 8), 0xa001) + 8);
}

function thumbnailSize({ width, height }, edge) {
  const scale = edge / Math.max(width, height);
  return `${Math.round(width * scale)}x${Math.round(height * scale)}`;
}

// The full HD JPEG a camera stores behind the photo, or null unless the file still agrees with the camera's index.
// Editors that re-encode the photo but copy the index leave both of its positions pointing at the wrong bytes.
async function cameraPreview(file, edge) {
  if (!/\.jpe?g$/i.test(file)) return null;
  let handle;
  try {
    handle = await fs.open(file, 'r');
    const head = await read(handle, 0, HEAD_BYTES), segment = mpfSegment(head), found = segment && locate(segment);
    if (!found) return null;
    const { photoEnd, start, size } = found, from = photoEnd - 2, length = start + size - from;
    if (start < photoEnd || length > MAX_BYTES) return null;
    const tail = await read(handle, from, length), data = tail.subarray(start - from);
    if (tail.length !== length || tail.readUInt16BE(0) !== 0xffd9 || data.readUIntBE(0, 3) !== 0xffd8ff) return null;
    const [photo, preview] = await Promise.all([sharp(head).metadata(), sharp(data).metadata()]);
    // Without a profile the pixels count as sRGB, so an Adobe RGB photo needs its own decode to look as before.
    if (colorSpace(photo.exif) !== SRGB || [photo, preview].some(image => image.hasProfile || image.space !== 'srgb')) return null;
    if (Math.min(Math.max(photo.width, photo.height), Math.max(preview.width, preview.height)) < edge
      || thumbnailSize(photo, edge) !== thumbnailSize(preview, edge)) return null;
    return { data, orientation: photo.orientation || 1 };
  } catch { return null; } finally { await handle?.close().catch(() => {}); }
}

module.exports = { cameraPreview };
