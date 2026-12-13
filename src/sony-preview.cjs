const sharp = require('sharp');

// The a7 III's 3:2 JPEG and distortion table use the 6000 × 4000 crop, before EXIF rotation.
async function sonyReference(exif, file, record, candidate, preview) {
  if (!/\.arw$/i.test(file) || record.width !== 6000 || record.height !== 4000 ||
    candidate?.tag !== 'PreviewImage' || candidate.width !== 1616 || candidate.height !== 1080) return null;
  const tags = await exif.readRaw(file, { readArgs: ['-fast', '-Model', '-DistortionCorrection#', '-DistortionCorrParams#'] }).catch(() => null);
  if (tags?.Model !== 'ILCE-7M3') return null;
  const mode = Number(tags.DistortionCorrection);
  if (mode === 0 || mode === 255) return { preview };
  if (mode !== 1 && mode !== 17) return null;
  const [count, ...table] = String(tags.DistortionCorrParams).trim().split(/\s+/).map(Number);
  if (count !== 16 || table.length !== count || !table.every(v => Number.isInteger(v) && Math.abs(v) <= 4096)) return null;
  return { preview, table };
}

function luminance(rgb) {
  const values = Buffer.allocUnsafe(rgb.length / 3);
  for (let i = 0, p = 0; i < values.length; i++, p += 3) values[i] = (rgb[p] + 2 * rgb[p + 1] + rgb[p + 2] + 2) >> 2;
  return values;
}

function lensScale(table, width, height) {
  const at = radius => {
    const pos = radius * 15, i = Math.min(14, Math.floor(pos));
    return table[i] + (pos - i) * (table[i + 1] - table[i]);
  };
  // The 16 scale corrections use units of 1/16384. Normalize to the largest one on the crop boundary.
  const edge = height / Math.hypot(width, height);
  const border = Math.max(at(edge), ...table.slice(Math.ceil(edge * 15)));
  return Float32Array.from({ length: 65536 }, (_, i) => (16384 + at(Math.sqrt(i / 65535))) / (16384 + border));
}

function align(image, width, height, table) {
  const data = luminance(image.data), stride = image.width;
  const output = Buffer.allocUnsafe(width * height);
  const cx = (image.width - 1) / 2, cy = (image.height - 1) / 2;
  if (!table) {
    const start = (image.height - height) / 2 * stride + (stride - width) / 2;
    for (let y = 0, i = start; y < height; y++, i += stride) data.copy(output, y * width, i, i + width);
    return output;
  }
  const scale = lensScale(table, width, height), unit = 4 * (scale.length - 1) / (width * width + height * height);
  function interpolate(a, row, col, fx, fy) {
    const b = a + row;
    const first = data[a] + fx * (data[a + col] - data[a]), second = data[b] + fx * (data[b + col] - data[b]);
    return (first + fy * (second - first) + .5) | 0;
  }
  // Radial symmetry lets all four quadrants share the same sampling weights.
  for (let y = 0; y < height / 2; y++) {
    const dy = y - (height - 1) / 2;
    const top = y * width, bottom = (height - y - 1) * width;
    for (let x = 0; x < width / 2; x++) {
      const dx = x - (width - 1) / 2, factor = scale[((dx * dx + dy * dy) * unit + .5) | 0];
      const u = cx + dx * factor, v = cy + dy * factor;
      const i = u | 0, j = v | 0, fx = u - i, fy = v - j;
      const a = j * stride + i, b = (image.height - 1 - j) * stride + i, mirror = stride - 1 - 2 * i;
      output[top + x] = interpolate(a, stride, 1, fx, fy);
      output[top + width - 1 - x] = interpolate(a + mirror, stride, -1, fx, fy);
      output[bottom + x] = interpolate(b, -stride, 1, fx, fy);
      output[bottom + width - 1 - x] = interpolate(b + mirror, -stride, -1, fx, fy);
    }
  }
  return output;
}

function ranks(values) {
  const bins = new Float64Array(256);
  for (let i = 0; i < values.length; i++) bins[values[i]]++;
  let count = 0;
  for (let i = 0; i < bins.length; i++) {
    const n = bins[i]; bins[i] = count + n / 2; count += n;
  }
  return bins;
}

function toneCurve(sensor, camera) {
  const from = ranks(sensor), to = ranks(camera), curve = new Float32Array(256);
  for (let i = 0, j = 0; i < 256; i++) {
    while (j < 254 && to[j + 1] < from[i]) j++;
    curve[i] = j + Math.max(0, Math.min(1, (from[i] - to[j]) / (to[j + 1] - to[j] || 1)));
  }
  // Smooth the histogram steps before applying the curve to individual sensor pixels.
  return Uint8ClampedArray.from(curve, (_, i) => {
    let sum = 0;
    for (let k = -3; k <= 3; k++) sum += curve[Math.max(0, Math.min(255, i + k))] * (4 - Math.abs(k));
    return sum / 16;
  });
}

const MAX_DELTA = 4 * 255;
function detailBoost(mono, width, height) {
  const counts = new Uint32Array(MAX_DELTA + 1);
  let count = 0;
  for (let y = 2; y < height - 2; y += 11) for (let x = 2; x < width - 2; x += 11) {
    const p = y * width + x;
    counts[Math.abs(4 * mono[p] - mono[p - 2] - mono[p + 2] - mono[p - 2 * width] - mono[p + 2 * width])]++;
    count++;
  }
  let q = 0, sum = 0;
  while (sum + counts[q] < count * .45) sum += counts[q++];
  const noise = Math.max(.5, q / 4), threshold = noise * 1.6, gain = 1.35 * Math.min(1, 1.25 / noise);
  return Float32Array.from({ length: 2 * MAX_DELTA + 1 }, (_, i) => {
    const delta = (i - MAX_DELTA) / 4;
    return Math.sign(delta) * Math.min(32, Math.max(0, Math.abs(delta) - threshold) * gain);
  });
}

function combine(mono, width, height, colors, w, h) {
  const boost = detailBoost(mono, width, height);
  const pixels = new Uint8ClampedArray(width * height * 3);
  const row = new Float32Array(w * 3), columns = new Uint32Array(width), weights = new Float32Array(width);
  for (let x = 0; x < width; x++) {
    const u = Math.min(w - 1, Math.max(0, (x + .5) * w / width - .5));
    const i = Math.min(w - 2, Math.floor(u));
    columns[x] = i * 3; weights[x] = u - i;
  }
  // Interpolate one row of camera color at a time instead of expanding a second full RGB frame.
  for (let y = 0, d = 0; y < height; y++) {
    const v = Math.min(h - 1, Math.max(0, (y + .5) * h / height - .5));
    const j = Math.min(h - 2, Math.floor(v)), a = j * row.length, b = a + row.length;
    for (let i = 0; i < row.length; i++) row[i] = colors[a + i] + (v - j) * (colors[b + i] - colors[a + i]);
    const dy = Math.min(2, y, height - 1 - y) * width;
    for (let x = 0, p = y * width; x < width; x++, p++, d += 3) {
      const dx = Math.min(2, x, width - 1 - x), k = columns[x], u = weights[x];
      const delta = 4 * mono[p] - mono[p - dx] - mono[p + dx] - mono[p - dy] - mono[p + dy];
      const value = mono[p] + boost[MAX_DELTA + delta];
      pixels[d] = value + row[k] + u * (row[k + 3] - row[k]);
      pixels[d + 1] = value + row[k + 1] + u * (row[k + 4] - row[k + 1]);
      pixels[d + 2] = value + row[k + 2] + u * (row[k + 5] - row[k + 2]);
    }
  }
  return pixels;
}

async function matchSony(image, reference, halfSize) {
  const scale = halfSize ? 2 : 1, width = 6000 / scale, height = 4000 / scale;
  if (image.colors !== 3 || image.width !== 6024 / scale || image.height !== 4024 / scale) return null;
  const w = 1200, h = 800;
  const rgb = await sharp(reference.preview, { limitInputPixels: 1616 * 1080 }).resize(w, h, { fit: 'fill' })
    .removeAlpha().raw().toBuffer().catch(() => null);
  if (rgb?.length !== w * h * 3) return null;
  const camera = luminance(rgb);
  const mono = align(image, width, height, reference.table);
  const small = await sharp(mono, { raw: { width, height, channels: 1 } }).resize(w, h).greyscale().raw().toBuffer();
  // Keep the camera's color and local contrast. Only the finer luminance detail comes from the sensor.
  const curve = toneCurve(small, camera), colors = new Int16Array(rgb.length);
  let error = 0;
  for (let i = 0; i < small.length; i++) {
    const value = curve[small[i]];
    error += (camera[i] - value) ** 2;
    for (let c = 0; c < 3; c++) colors[i * 3 + c] = rgb[i * 3 + c] - value;
  }
  // Large differences after tone matching indicate incompatible framing.
  if (error > small.length * 12 ** 2) return null;
  for (let i = 0; i < mono.length; i++) mono[i] = curve[mono[i]];
  return { data: combine(mono, width, height, colors, w, h), width, height, colors: 3 };
}

module.exports = { sonyReference, matchSony };
