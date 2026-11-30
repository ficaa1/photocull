const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { createHash } = require('node:crypto');
const { options, FORMATS, MODES, PRESETS, proofRequest, proofBadge } = require('../src/renderer/export.js');
const { planExport } = require('../src/develop.cjs');
const { normalizeSettings } = require('../src/preferences.cjs');

test('finished-image formats map to supported depths, settings and effective color spaces', () => {
  for (const [format, spec] of Object.entries(FORMATS)) {
    for (const bitDepth of spec.depths) assert.equal(options({ format, bitDepth }).bitDepth, bitDepth);
    assert.throws(() => options({ format, bitDepth: 12 }), /bit depth/i);
    assert.equal(options({ format }).bitDepth, spec.depths[0]);
  }
  assert.equal(options({ format: 'avif', colorSpace: 'proPhoto' }).colorSpace, 'srgb');
  assert.equal(options({ format: 'jxl', colorSpace: 'adobeRgb' }).colorSpace, 'rec2020');
  assert.equal(options({ format: 'jxl', colorSpace: 'proPhoto', jxlLossless: true }).colorSpace, 'proPhoto');
  assert.equal(options({ format: 'png', limitKb: 100, jxlLossless: true }).limitKb, null);
  assert.equal(options({ format: 'png', jxlLossless: true }).jxlLossless, false);
  assert.equal(options({ format: 'jpeg', limitKb: '1024' }).limitKb, 1024);
  assert.equal(options({ format: 'tiff' }).tiffCompression, 'None');
  assert.equal(options({ format: 'tiff', tiffCompression: 'deflate' }).tiffCompression, 'Deflate');
  assert.equal(options({ format: 'tiff', tiffCompression: 'Deflate' }).tiffCompression, 'Deflate');
  for (const preset of PRESETS) assert.doesNotThrow(() => options(preset.options));
});

test('sizing, sharpening, metadata and last-used export settings validate instead of silently defaulting', () => {
  for (const mode of Object.keys(MODES).filter(m => m !== 'none')) {
    const resize = { mode, value: 12.5, height: 500, dontEnlarge: false };
    assert.deepEqual(options({ resize }).resize, resize);
  }
  for (const patch of [{ quality: 0 }, { quality: 101 }, { quality: NaN }, { ppi: 0 }, { format: 'original' }, { colorSpace: 'bad' }, { metadata: 'bad' }, { resize: { value: 0 } }, { resize: { value: Infinity } }, { limitKb: -1 }, { jxlEffort: 'slow', format: 'jxl' }]) assert.throws(() => options(patch));
  const input = { format: 'jxl', quality: 88, bitDepth: 16, jxlLossless: true, jxlEffort: 'fast', jxlProgressive: true, colorSpace: 'displayP3', sharpen: 'matte', sharpenAmount: 'high', metadata: 'copyright', removeLocation: true };
  assert.deepEqual(normalizeSettings({ exportOptions: input }).exportOptions, options(input));
  assert.throws(() => normalizeSettings({ exportOptions: { format: 'jpeg', bitDepth: 16 } }));
});

test('proof uses export preset options, live settings and bounded device pixels', () => {
  const icc = { path: '/profiles/Lab.icc', description: 'Lab Gloss', size: 132, sha256: 'b'.repeat(64), intent: 'perceptual' };
  const preset = { name: 'Lab print', options: { format: 'jpeg', quality: 61, colorSpace: 'custom', iccProfile: icc,
    resize: { mode: 'longEdge', value: 3000, height: 3000, dontEnlarge: true }, sharpen: 'matte', sharpenAmount: 'high' } };
  const input = { session: 'folder', id: 'photo', saved: { edited: true, tiff: '/edits/edit.tif', settings: { light: { exposure: 1 } } },
    settings: { light: { exposure: 2 } }, edited: false, preset, metadata: { copyright: 'Studio' },
    view: { width: 950.25, height: 600 }, dpr: 2, requestId: 5 };
  const request = proofRequest(input);
  assert.deepEqual(request, { session: 'folder', id: 'photo', settings: input.settings, edited: false,
    options: options(preset.options), metadataOverrides: input.metadata, screenEdge: 1901, requestId: 5 });
  assert.equal(proofRequest({ ...input, view: { width: 4000, height: 2000 } }).screenEdge, 4096);
  assert.equal(proofRequest({ ...input, view: { width: 0, height: 0 } }).screenEdge, 1);
  assert.equal(proofRequest({ ...input, edited: true, saved: null }).edited, false);
  assert.deepEqual(proofRequest({ ...input, edited: true, settings: undefined }).settings, input.saved.settings);
  assert.equal(proofRequest({ ...input, edited: true }).edited, true);
  assert.equal(proofBadge(preset, request.options, { width: 3000, height: 2000 }), 'Proof: Lab print · Lab Gloss · 3000×2000');
  assert.equal(proofBadge(PRESETS[0], options(PRESETS[0].options), { width: 1901, height: 1267, capped: true }),
    'Proof: Web 2048 px JPEG · sRGB · 1901×1267 · Proof at screen size');
});

test('changing photos sends the next Proof while the cancelled native reply is still pending', async () => {
  const calls = [], cancels = [], shown = [];
  let timer;
  const element = () => ({
    classList: { toggle() {}, add() {}, remove() {} },
    setAttribute() {}, prepend() {}, append() {}, replaceChildren() {},
    getBoundingClientRect: () => ({ width: 800, height: 600 }),
  });
  const window = { addEventListener() {} };
  const source = await fs.readFile(require.resolve('../src/renderer/export.js'), 'utf8');
  vm.runInNewContext(source, {
    window, document: { createElement: element }, URL,
    Image: class { async decode() {} },
    setTimeout: callback => { timer = callback; },
    clearTimeout: () => { timer = null; },
  });
  const slot = () => ({
    toolbar: element(), stage: element(), view: { dpr: () => 1 },
    show: frame => shown.push(frame?.image.alt),
  });
  const proof = window.PhotoCullExport.createProof({
    settings: () => ({}), review: slot(), develop: slot(),
    api: {
      proofRender: request => new Promise(resolve => calls.push({ request, resolve })),
      proofCancel: async id => { cancels.push(id); },
    },
  });
  const select = id => proof.sync({ slot: 'review', session: 'folder', item: { id, name: id + '.jpg' } });
  const run = async () => { timer(); await new Promise(setImmediate); };
  select('first');
  proof.toggle();
  await run();
  select('second');
  await run();
  assert.deepEqual(calls.map(({ request }) => request.id), ['first', 'second']);
  assert.deepEqual(cancels, [calls[0].request.requestId]);
  const frame = { blob: new Blob(), width: 800, height: 600, capped: false };
  calls[1].resolve(frame);
  await new Promise(setImmediate);
  calls[0].resolve(frame);
  await new Promise(setImmediate);
  assert.deepEqual(shown, ['Export proof of second.jpg']);
  proof.sync(null);
});

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'photocull-plan-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const items = [{ id: 'a', name: 'IMG.ARW', path: path.join(root, 'IMG.ARW') }, { id: 'b', name: 'img.NEF', path: path.join(root, 'img.NEF') }];
  return { root, items, plan: opts => planExport(items, { folder: root, extension: 'jpg', ...opts }) };
}

test('single and multiple presets refuse camera card destinations under every conflict policy', async t => {
  const { root, items } = await fixture(t);
  const card = path.join(root, 'card'), cameraFolder = path.join(card, 'DCIM');
  const alias = path.join(root, 'alias'), manualCard = path.join(root, 'manual');
  const photo = path.join(cameraFolder, '100CAM', 'IMG.jpg');
  await fs.mkdir(path.dirname(photo), { recursive: true });
  await fs.writeFile(photo, 'original');
  await fs.symlink(card, alias, 'junction');
  const cardRoots = [card, manualCard];
  const error = { message: "Choose a destination that isn't on a camera card." };
  for (const folder of [cameraFolder, path.join(alias, 'DCIM', 'new', 'nested'), manualCard]) {
    for (const conflict of ['overwrite', 'skip', 'unique']) {
      const input = { folder, cardRoots };
      const presets = [
        { id: 'web', name: 'Web', subfolder: '100CAM', conflict },
        { id: 'archive', name: 'Archive', conflict },
      ];
      await assert.rejects(planExport(items.slice(0, 1), { ...input, preset: presets[0] }), error);
      await assert.rejects(planExport(items.slice(0, 1), { ...input, presets }), error);
    }
  }
  const [local] = await planExport(items.slice(0, 1), { folder: path.join(root, 'card-backup'), extension: 'jpg', cardRoots });
  assert.equal(local.dest, path.join(root, 'card-backup', 'IMG.jpg'));
  await assert.rejects(planExport(items.slice(0, 1), { folder: root, subfolder: 'alias', extension: 'jpg', cardRoots }), error);
  const presets = [{ id: 'web', name: 'Web', subfolder: 'card' }, { id: 'archive', name: 'Archive' }];
  await assert.rejects(planExport(items.slice(0, 1), { folder: root, presets, cardRoots }), error);
  assert.equal(await fs.readFile(photo, 'utf8'), 'original');
  await assert.rejects(fs.access(manualCard), { code: 'ENOENT' });
});

test('custom ICC selections and rendering intents survive preset normalization', () => {
  const iccProfile = { path: '/profiles/Lab.icc', description: 'Lab Gloss', size: 132, sha256: 'a'.repeat(64) };
  const input = { format: 'tiff', bitDepth: 16, colorSpace: 'custom', iccProfile };
  const preset = { id: 'lab', name: 'Lab', options: input };
  const expected = { ...iccProfile, intent: 'relativeColorimetric' };
  assert.deepEqual(normalizeSettings({ exportOptions: input }).exportOptions.iccProfile, expected);
  assert.deepEqual(normalizeSettings({ exportPresets: [preset] }).exportPresets[0].options.iccProfile, expected);
  assert.deepEqual(options({ ...input, iccProfile: { ...iccProfile, intent: 'perceptual' } }).iccProfile, { ...iccProfile, intent: 'perceptual' });
  for (const patch of [{ path: 'Lab.icc' }, { path: '/profiles/Lab.jpg' }, { size: 131 }, { size: 16 * 1024 * 1024 },
    { description: '' }, { sha256: 'bad' }, { intent: 'absolute' }]) {
    assert.throws(() => normalizeSettings({ exportOptions: { ...input, iccProfile: { ...iccProfile, ...patch } } }), /ICC profile|rendering intent/);
  }
  assert.throws(() => options({ ...input, iccProfile: undefined }), /ICC profile/);
  assert.throws(() => options({ ...input, bitDepth: 32 }), /8- or 16-bit TIFF/);
  assert.throws(() => options({ ...input, format: 'jxl' }), /lossless JPEG XL/);
  assert.deepEqual(options({ ...input, format: 'avif', bitDepth: 10 }), options({ format: 'avif', bitDepth: 10 }));
});

test('export preflight rejects a moved or same-size changed ICC profile before any preset can write', async t => {
  const { root, items } = await fixture(t);
  const profilePath = path.join(root, 'lab.icm');
  const folder = path.join(root, 'export');
  const profile = Buffer.alloc(132);
  profile.writeUInt32BE(profile.length);
  profile.write('prtrRGB XYZ ', 12);
  profile.write('acsp', 36);
  const iccProfile = { path: profilePath, description: 'Proofing RGB', size: profile.length, sha256: createHash('sha256').update(profile).digest('hex') };
  const preset = { id: 'proof', name: 'Proof', options: { format: 'png', colorSpace: 'custom', iccProfile } };
  const batch = { folder, presets: [PRESETS[0], preset] };
  await fs.writeFile(profilePath, profile);
  const [web, proof] = await planExport(items, batch);
  assert.equal(web.rows.length, items.length);
  assert.deepEqual(proof.options.iccProfile, { ...iccProfile, intent: 'relativeColorimetric' });
  await fs.rename(profilePath, path.join(root, 'moved.icm'));
  await assert.rejects(planExport(items, batch), /Proofing RGB.*missing/);
  await assert.rejects(planExport(items, { folder, preset }), /Proofing RGB.*missing/);
  profile[84] = 1;
  await fs.writeFile(profilePath, profile);
  await assert.rejects(planExport(items, batch), /Proofing RGB.*changed/);
  await assert.rejects(planExport(items, { folder, preset }), /Proofing RGB.*changed/);
  await assert.rejects(fs.access(folder), { code: 'ENOENT' });
});


test('export planner allocates unique names around existing files and duplicates case-insensitively', async t => {
  const { root, plan } = await fixture(t);
  await fs.writeFile(path.join(root, 'IMG.jpg'), 'keep');
  const result = await plan();
  assert.deepEqual(result.map(p => path.basename(p.dest)), ['IMG-2.jpg', 'img-3.jpg']);
  assert.equal(await fs.readFile(path.join(root, 'IMG.jpg'), 'utf8'), 'keep');
});

test('export planner reports all duplicate rows before overwrite/skip and preserves sequence numbers', async t => {
  const { plan } = await fixture(t);
  for (const conflict of ['overwrite', 'skip']) {
    const rows = await plan({ conflict });
    assert.equal(rows.filter(r => r.error).length, 2);
  }
  const rows = await plan({ naming: { template: '{text}_{seq:3}', text: 'Trip', start: 7 }, subfolder: 'Finished' });
  assert.deepEqual(rows.map(r => path.basename(r.dest)), ['Trip_007.jpg', 'Trip_008.jpg']);
  assert.equal(path.basename(path.dirname(rows[0].dest)), 'Finished');
});

test('export planner handles skip, overwrite, invalid names/dates and source protection', async t => {
  const { root, items, plan } = await fixture(t);
  await fs.writeFile(path.join(root, 'IMG.jpg'), 'keep');
  assert.equal((await planExport([items[0]], { folder: root, extension: 'jpg', conflict: 'skip' }))[0].skip, true);
  assert.equal((await planExport([items[0]], { folder: root, extension: 'jpg', conflict: 'overwrite' }))[0].skip, undefined);
  for (const subfolder of ['../escape', 'CON', 'trailing.', 'bad/name', 1]) await assert.rejects(plan({ subfolder }));
  for (const extension of ['arw', '../jpg', undefined]) await assert.rejects(plan({ extension }));
  const missing = await plan({ naming: { template: '{capturedate}_{filename}' }, captureDate: async () => null });
  assert.ok(missing.every(r => r.error));
  const image = { id: 'c', name: 'IMG.jpg', path: path.join(root, 'IMG.jpg') };
  const protectedResult = await planExport([image], { folder: root, extension: 'jpg', conflict: 'overwrite' });
  assert.match(protectedResult[0].error, /replace a source/);
  {
    const alias = path.join(root, 'alias'); await fs.symlink(root, alias, 'junction');
    assert.match((await planExport([image], { folder: alias, extension: 'jpg', conflict: 'overwrite' }))[0].error, /replace a source/);
  }
});

test('export planner protects unresolved source paths through symlinked parents', async t => {
  const { root } = await fixture(t);
  const folder = path.join(await fs.realpath(root), 'photos'), alias = path.join(root, 'alias');
  await fs.mkdir(folder);
  await fs.symlink(folder, alias, 'junction');
  const source = path.join(alias, 'IMG.jpg');
  const image = { id: 'a', name: 'IMG.ARW', path: path.join(alias, 'IMG.ARW') };
  for (const exists of [false, true]) {
    if (exists) await fs.writeFile(source, 'keep');
    for (const [item, protectedPaths] of [
      [{ ...image, path: source }, []],
      [{ ...image, companion: source }, []],
      [{ ...image, develop: { tiff: source } }, []],
      [image, [source, path.join(root, 'missing', 'other.jpg')]],
    ]) {
      for (const conflict of ['overwrite', 'skip']) {
        const [row] = await planExport([item], { folder, extension: 'jpg', conflict, protectedPaths });
        assert.match(row.error, /replace a source/);
      }
      const [row] = await planExport([item], { folder, extension: 'jpg', conflict: 'unique', protectedPaths });
      assert.equal(row.error, undefined);
      assert.equal(path.basename(row.dest), 'IMG-2.jpg');
    }
  }
  assert.equal(await fs.readFile(source, 'utf8'), 'keep');
});

test('batch export plans the same photos with each preset’s filenames and conflict policy', async t => {
  const { root, items } = await fixture(t);
  const folder = path.join(root, 'out');
  await fs.mkdir(path.join(folder, 'web'), { recursive: true });
  await fs.writeFile(path.join(folder, 'web', 'Web_007.jpg'), 'keep');
  const recipes = [
    { id: 'archive', name: 'Archive', options: { format: 'tiff', bitDepth: 16, colorSpace: 'adobeRgb' }, naming: { template: 'Master_{seq:2}' }, conflict: 'overwrite' },
    { id: 'web', name: 'Small JPEG', subfolder: 'Web', options: { format: 'jpeg', resize: { value: 2048 } }, naming: { template: 'Web_{seq:3}', start: 7 }, conflict: 'skip' },
  ];
  const jobs = await planExport(items, { folder, presets: recipes });
  assert.deepEqual(jobs.map(({ id, options, conflict, rows }) => ({
    id, format: options.format, conflict,
    files: rows.map(r => [r.id, path.relative(folder, r.dest), r.skip === true]),
  })), [
    { id: 'archive', format: 'tiff', conflict: 'overwrite', files: [
      ['a', path.join('Archive', 'Master_01.tif'), false], ['b', path.join('Archive', 'Master_02.tif'), false],
    ] },
    { id: 'web', format: 'jpeg', conflict: 'skip', files: [
      ['a', path.join('web', 'Web_007.jpg'), true], ['b', path.join('web', 'Web_008.jpg'), false],
    ] },
  ]);
  assert.equal(jobs[0].options.colorSpace, 'adobeRgb');
  assert.equal(jobs[1].options.resize.value, 2048);
  assert.equal(await fs.readFile(path.join(folder, 'web', 'Web_007.jpg'), 'utf8'), 'keep');
});

test('batch export assigns separate folders when preset names or subfolders collide', async t => {
  const { root, items } = await fixture(t);
  const folder = path.join(root, 'out'), target = path.join(root, 'outside');
  await fs.mkdir(folder); await fs.mkdir(target);
  await fs.symlink(target, path.join(folder, 'Proof-Web (2)'), 'junction');
  await fs.writeFile(path.join(folder, 'Export - CON'), 'keep');
  const jobs = await planExport(items.slice(0, 1), { folder, presets: [
    { id: 'implicit', name: 'Proof/Web' },
    { id: 'explicit', name: 'Set folder', subfolder: 'Proof-Web' },
    { id: 'same-folder', name: 'Use same folder', subfolder: 'proof-web' },
    { id: 'collision', name: 'Proof:Web' },
    { id: 'reserved', name: 'CON' },
  ] });
  assert.deepEqual(jobs.map(j => path.relative(folder, j.rows[0].dest)), [
    path.join('Proof-Web (4)', 'IMG.jpg'),
    path.join('Proof-Web', 'IMG.jpg'),
    path.join('proof-web (3)', 'IMG.jpg'),
    path.join('Proof-Web (5)', 'IMG.jpg'),
    path.join('Export - CON (2)', 'IMG.jpg'),
  ]);
});

test('batch export protects a source image even when a preset overwrites existing files', async t => {
  const { root } = await fixture(t);
  const folder = path.join(root, 'out'), source = path.join(folder, 'Proof', 'IMG.jpg');
  await fs.mkdir(path.dirname(source), { recursive: true });
  await fs.writeFile(source, 'keep');
  const [proof, archive] = await planExport([{ id: 'a', name: 'IMG.jpg', path: source }], { folder, presets: [
    { id: 'proof', name: 'Proof', conflict: 'overwrite' },
    { id: 'archive', name: 'Archive', options: { format: 'tiff' } },
  ] });
  assert.match(proof.rows[0].error, /replace a source/);
  assert.equal(archive.rows[0].error, undefined);
  assert.equal(await fs.readFile(source, 'utf8'), 'keep');
});

test('export presets migrate last settings and retain every output and naming option', async t => {
  const { root, items } = await fixture(t);
  const value = normalizeSettings({ exportOptions: {format:'webp',quality:73,webpLossless:false}, exportSubfolder:'Web', exportConflict:'skip', naming:{template:'{seq:3}',start:8} });
  const preset = value.exportPresets.find(p=>p.name==='My last export');
  assert.equal(preset.options.quality,73); assert.equal(preset.subfolder,'Web');assert.equal(preset.conflict,'skip');assert.equal(preset.naming.start,8);
  const migrated = normalizeSettings(JSON.parse(JSON.stringify(value)));
  assert.equal(migrated.exportPresets.filter(p=>p.name==='My last export').length,1);
  const plan = await planExport(items, {folder:root,preset});
  assert.deepEqual(plan.map(r=>path.basename(r.dest)),['008.webp','009.webp']);
  assert.equal(path.basename(path.dirname(plan[0].dest)),'Web');
  assert.throws(()=>normalizeSettings({exportPresets:[preset,preset]}),/id/);
  assert.throws(()=>normalizeSettings({exportPresets:[{...preset,subfolder:'../bad'}]}),/folder/);
  assert.throws(()=>normalizeSettings({exportPresets:[{...preset,options:{avifSpeed:'bad'}}]}),/speed/);
  assert.equal(normalizeSettings({exportPresets:[]}).exportPresets.length,4);
  assert.equal(options({format:'webp',quality:61}).quality,61);
  assert.equal(options({format:'webp',webpLossless:true}).webpLossless,true);
  assert.equal(options({format:'avif'}).avifSpeed,'faster');
});

test('saved export presets migrate once across settings restart and edits preserve order', async t => {
  const {root} = await fixture(t), {SettingsStore} = require('../src/settings.cjs');
  await fs.writeFile(path.join(root,'settings.json'),JSON.stringify({exportOptions:{format:'tiff',bitDepth:16,colorSpace:'proPhoto',metadata:'copyright'},exportSubfolder:'Archive',exportConflict:'overwrite',naming:{template:'{filename}_{seq:3}',start:9}}));
  const store = new SettingsStore(root); await store.init();
  const migrated = store.snapshot().exportPresets.find(p=>p.id==='migrated-last-export');
  assert.equal(migrated.options.colorSpace,'proPhoto');assert.equal(migrated.options.metadata,'copyright');assert.equal(migrated.conflict,'overwrite');
  const ordered = [...store.snapshot().exportPresets].reverse(); await store.update({exportPresets:ordered});
  assert.deepEqual(store.snapshot().exportPresetIds, []);
  await store.update({ exportPresetIds: ['web-jpeg', migrated.id, 'deleted'] });
  const reopened = new SettingsStore(root); await reopened.init();
  assert.deepEqual(reopened.snapshot().exportPresets.map(p=>p.id),ordered.map(p=>p.id));
  assert.equal(reopened.snapshot().exportPresets.filter(p=>p.id==='migrated-last-export').length,1);
  assert.deepEqual(reopened.snapshot().exportPresetIds, [migrated.id, 'web-jpeg']);
  const withoutMigrated = ordered.filter(p => p.id !== migrated.id);
  assert.deepEqual((await reopened.update({ exportPresets: withoutMigrated })).exportPresetIds, []);
  for (const invalid of ['web-jpeg', [3], ['../escape'], ['web-jpeg', 'web-jpeg'], Array(101).fill('web-jpeg')]) {
    await assert.rejects(reopened.update({ exportPresetIds: invalid }), /Invalid export preset selection/);
  }
  assert.deepEqual(reopened.snapshot().exportPresetIds, []);
  assert.throws(()=>normalizeSettings({exportPresets:[{...migrated,id:'user',name:'Full-size JPEG'}]}),/reserved/);
});

test('legacy WebP remains lossless when last options migrate into an export preset', async t => {
  const {root} = await fixture(t), {SettingsStore} = require('../src/settings.cjs');
  await fs.writeFile(path.join(root,'settings.json'),JSON.stringify({exportOptions:{format:'webp',colorSpace:'displayP3'}}));
  const store = new SettingsStore(root); await store.init();
  assert.equal(store.snapshot().exportOptions.webpLossless,true);
  assert.equal(store.snapshot().exportPresets.find(p=>p.id==='migrated-last-export').options.webpLossless,true);
  assert.equal(options({format:'webp'}).webpLossless,false);
});

test('watermark presets validate type, placement and dimensions and omit transient raster data', () => {
  const defaults = { enabled: false, type: 'text', text: '', imagePath: '', anchor: 'bottomRight', scale: 12, padding: 4, opacity: 65 };
  assert.deepEqual(options().watermark, defaults);
  for (const fields of [{ enabled: true, text: '© Studio 東京', anchor: 'topCenter', opacity: 100, scale: 50, padding: 0 },
    { enabled: true, type: 'image', imagePath: 'C:/Studio/mark.PNG', anchor: 'centerLeft', opacity: 5, scale: 2, padding: 20 }]) {
    const exportOptions = { watermark: { ...fields, textPng: [1,2,3] } };
    const settings = normalizeSettings({ exportOptions });
    const expected = { ...defaults, ...fields };
    assert.deepEqual(settings.exportOptions.watermark, expected);
    assert.deepEqual(normalizeSettings(JSON.parse(JSON.stringify(settings))).exportPresets.find(p => p.id === 'migrated-last-export').options.watermark, expected);
  }
  for (const mark of [{ type: 'logo' }, { anchor: 'diagonal' }, { opacity: 4 }, { scale: 51 }, { padding: -1 }, { scale: 12.5 },
    { enabled: 'true' }, { enabled: true }, { enabled: true, type: 'image' }, { text: 'x'.repeat(201) }, { imagePath: '/tmp/mark.jpg' }]) {
    assert.throws(() => options({ watermark: mark }));
  }
});
