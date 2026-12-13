// One isolated worker per render releases the entire WASM heap on completion.
const { parentPort, workerData } = require('node:worker_threads');
const fs = require('node:fs/promises');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const sharp = require('sharp');
const { orient } = require('./display-preview.cjs');
const { matchSony } = require('./sony-preview.cjs');

(async () => {
  let raw, phase = 'runtime';
  try {
    const dir = path.dirname(require.resolve('libraw-wasm-nothread'));
    const factory = (await import(pathToFileURL(path.join(dir, 'libraw.js')).href)).default;
    const compiled = await WebAssembly.compile(await fs.readFile(path.join(dir, 'libraw.wasm')));
    const module = await factory({
      instantiateWasm(imports, ready) {
        const instance = new WebAssembly.Instance(compiled, imports);
        ready(instance, compiled);
        return instance.exports;
      }, print: () => {}, printErr: () => {},
    });
    raw = new module.LibRaw();
    phase = 'decode';
    const stat = await fs.stat(workerData.file);
    if (stat.size > 256 * 1024 ** 2) throw Object.assign(new Error('RAW exceeds the 256 MB rendering limit.'), { code: 'RAW_LIMIT' });
    raw.open(new Uint8Array(await fs.readFile(workerData.file)), {
      halfSize: workerData.halfSize, useCameraWb: true, outputBps: 8,
      // PPG reduces false color along fine Bayer edges at full resolution.
      outputColor: 1, userQual: workerData.halfSize ? 0 : 2, userFlip: 0,
    });
    const meta = raw.metadata(false);
    if (meta.width * meta.height > 160_000_000) throw Object.assign(new Error('RAW exceeds the 160 megapixel rendering limit.'), { code: 'RAW_LIMIT' });
    const image = raw.imageData();
    if (!image.width || !image.height || image.bits !== 8 || ![1, 3, 4].includes(image.colors) ||
      image.data.length !== image.width * image.height * image.colors) throw new Error('Decoder returned an unsupported pixel layout.');
    const orientation = workerData.orientation || { 0: 1, 1: 2, 2: 4, 3: 3, 4: 5, 5: 8, 6: 6, 7: 7 }[meta.flip] || 1;
    phase = 'encode';
    const matched = workerData.reference && await matchSony(image, workerData.reference, workerData.halfSize);
    const frame = matched || image;
    const output = sharp(Buffer.from(frame.data.buffer, frame.data.byteOffset, frame.data.byteLength), {
      raw: { width: frame.width, height: frame.height, channels: frame.colors },
    });
    // Full-size JPEGs go directly to the viewer. Smaller previews rotate during resize.
    if (!workerData.halfSize) orient(output, orientation).withIccProfile('srgb');
    const { format, size, width, height } = await output.jpeg({ quality: 93 }).toFile(workerData.output);
    parentPort.postMessage({ ok: true, format, bytes: size, width, height, matched: !!matched, orientation: workerData.halfSize ? orientation : 1,
      cameraWidth: meta.width, cameraHeight: meta.height });
  } catch (error) {
    const message = typeof error?.message === 'string' ? error.message : 'LibRaw could not decode this RAW file.';
    parentPort.postMessage({ ok: false, message, code: error?.code || (phase === 'decode' && !(error instanceof WebAssembly.RuntimeError) ? 'RAW_DECODE_FAILED' : 'RENDER_RUNTIME') });
  } finally { raw?.delete?.(); }
})().catch(error => parentPort.postMessage({ ok: false, message: error.message, code: 'RAW_DECODE_FAILED' }));
