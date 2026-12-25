const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { normalizeSettings } = require('../src/preferences.cjs');
const { Library } = require('../src/library.cjs');
const { TransferService } = require('../src/transfer.cjs');
const { updateXmp, readXmp } = require('../src/xmp.cjs');
// Transfer-only tests isolate copying from the separate source autosave policy.
async function setup(t, settings = { writeSidecars: 'never' }) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'photocull-transfer-'));
  const photos = path.join(root, 'photos'), destination = path.join(root, 'keepers');
  await fs.mkdir(photos); await fs.mkdir(destination);
  const library = new Library(path.join(root, 'state'), { settings: () => normalizeSettings(settings) });
  t.after(async () => { await library.close(); await fs.rm(root, { recursive: true, force: true }); });
  return { root, photos, destination, library };
}
async function pickAll(library, photos, recursive = false) {
  const s = await library.scan(photos, recursive);
  for (const i of s.items) await library.decide(s.id, i.id, { flag: 'pick', rating: 4 });
  return library.get(s.id);
}
test('copy picks transfers original bytes only; optional companion and destination XMP preserve source metadata', { timeout: 20000 }, async t => {
  const { photos, destination, library } = await setup(t);
  const raw = Buffer.alloc(1024 * 1024, 42), jpeg = Buffer.from('camera JPEG');
  await fs.writeFile(path.join(photos, 'a.ARW'), raw); await fs.writeFile(path.join(photos, 'a.JPG'), jpeg);
  await fs.writeFile(path.join(photos, 'reject.ARW'), 'reject'); await fs.writeFile(path.join(photos, 'unreviewed.JPG'), 'unreviewed');
  const xml = updateXmp('', { flag: 'none', rating: 1 }).replace('xmp:Label=""', 'xmp:Label="Blue" custom="preserve me"');
  await fs.writeFile(path.join(photos, 'a.xmp'), xml);
  const session = await library.scan(photos); const a = session.items.find(i => i.name === 'a.ARW');
  await library.decide(session.id, a.id, { flag: 'pick', rating: 5 });
  await library.decide(session.id, session.items.find(i => i.name === 'reject.ARW').id, { flag: 'reject' });
  const events = []; const copies = new TransferService({ onProgress: p => events.push(p) });
  const result = await copies.copy(library.get(session.id), destination, { includeJpeg: true, includeXmp: true });
  assert.equal(result.copied, 1); assert.equal(result.copiedFiles, 3); assert.equal(result.failures.length, 0);
  assert.deepEqual((await fs.readdir(destination)).sort(), ['a.ARW', 'a.JPG', 'a.xmp']);
  assert.deepEqual(await fs.readFile(path.join(destination, 'a.ARW')), raw);
  assert.deepEqual(await fs.readFile(path.join(destination, 'a.JPG')), jpeg);
  const exported = await fs.readFile(path.join(destination, 'a.xmp'), 'utf8');
  assert.deepEqual(readXmp(exported), { flag: 'none', rating: 5 });
  assert.match(exported, /xmp:Label="Blue"/, 'Independent imported color survives a pick decision'); assert.match(exported, /preserve me/);
  assert.equal(await fs.readFile(path.join(photos, 'a.xmp'), 'utf8'), xml);
  assert.equal(events.at(-1).state, 'done'); assert.equal(result.bytesCopied, result.totalBytes);
  const unreviewed = session.items.find(item => item.name === 'unreviewed.JPG');
  const explicit = path.join(destination, 'selection'); await fs.mkdir(explicit);
  for (const ids of [[], [unreviewed.id, unreviewed.id], [unreviewed.id, 'missing']]) {
    await assert.rejects(copies.copy(library.get(session.id), explicit, { ids }), /Choose photos|photos to copy changed/);
  }
  assert.deepEqual(await fs.readdir(explicit), []);
  await copies.copy(library.get(session.id), explicit, { ids: [unreviewed.id] });
  assert.deepEqual(await fs.readdir(explicit), ['unreviewed.JPG']);
  assert.equal(await fs.readFile(path.join(explicit, unreviewed.name), 'utf8'), 'unreviewed');
});
test('copy preserves current sidecar metadata after automatic source writes have completed', async t => {
  const { photos, destination, library } = await setup(t, {});
  const photo = path.join(photos, 'a.ARW'), sidecar = path.join(photos, 'a.xmp');
  await fs.writeFile(photo, 'camera original');
  const original = updateXmp('', { flag: 'none', rating: 1 }).replace('xmp:Label=""', 'xmp:Label="Blue" custom="preserve me"');
  await fs.writeFile(sidecar, original);
  const session = await library.scan(photos), id = session.items[0].id;
  await library.decide(session.id, id, { flag: 'pick', rating: 5 });
  // Force the schedule that used to race the source equality assertion.
  await library.flushSidecars();
  const saved = await fs.readFile(sidecar, 'utf8');
  assert.notEqual(saved, original); assert.equal(readXmp(saved).rating, 5); assert.match(saved, /custom="preserve me"/);
  const copies = new TransferService(); t.after(() => copies.close());
  const result = await copies.copy(library.get(session.id), destination, { includeXmp: true });
  assert.equal(result.copied, 1); assert.deepEqual(result.failures, []);
  assert.equal(await fs.readFile(sidecar, 'utf8'), saved, 'Copying itself must not rewrite the source sidecar');
  assert.equal(await fs.readFile(path.join(photos, 'a.xmp.photocull-backup'), 'utf8'), original);
  assert.equal(await fs.readFile(path.join(destination, 'a.ARW'), 'utf8'), 'camera original');
  assert.equal(await fs.readFile(photo, 'utf8'), 'camera original');
  const xml = await fs.readFile(path.join(destination, 'a.xmp'), 'utf8');
  assert.equal(readXmp(xml).rating, 5); assert.match(xml, /custom="preserve me"/);
  const portable = readXmp(xml, normalizeSettings({}), { portable: true });
  assert.equal(portable.flag, 'pick'); assert.equal(portable.rating, 5);
});
test('default export excludes companion JPEGs and XMP; JPEG-only picks are copied', async t => {
  const { photos, destination, library } = await setup(t);
  for (const file of ['a.ARW', 'a.JPG', 'solo.JPG']) await fs.writeFile(path.join(photos, file), file);
  const result = await new TransferService().copy(await pickAll(library, photos), destination);
  assert.equal(result.copied, 2);
  assert.deepEqual((await fs.readdir(destination)).sort(), ['a.ARW', 'solo.JPG']);
  assert.deepEqual((await fs.readdir(photos)).sort(), ['a.ARW', 'a.JPG', 'solo.JPG']);
});
test('subfolders retain duplicate filenames; existing destination files are never overwritten', async t => {
  const { photos, destination, library } = await setup(t);
  for (const sub of ['100SONY', '101SONY']) { await fs.mkdir(path.join(photos, sub)); await fs.writeFile(path.join(photos, sub, 'a.ARW'), sub); }
  const session = await pickAll(library, photos, true);
  await fs.mkdir(path.join(destination, '100SONY')); await fs.writeFile(path.join(destination, '100SONY', 'a.ARW'), 'keep existing');
  const events = [], copies = new TransferService({ onProgress: p => events.push(p) });
  const result = await copies.copy(session, destination, { folders: {mode:'preserve',name:''} });
  assert.equal(result.copied, 1); assert.equal(result.skipped.length, 1);
  assert.equal(events.at(-1).completed, 2);
  assert.ok(events.every(event => !Object.values(event).some(Array.isArray)), 'Progress stays the same size however many photos are skipped');
  assert.equal(await fs.readFile(path.join(destination, '100SONY', 'a.ARW'), 'utf8'), 'keep existing');
  assert.equal(await fs.readFile(path.join(destination, '101SONY', 'a.ARW'), 'utf8'), '101SONY');
});
test('copy allows subfolders inside an open card or folder while refusing same-folder destinations, changed originals, and conflicting XMP names', async t => {
  const { root, photos, destination, library } = await setup(t);
  for (const file of ['a.ARW', 'a.DNG']) await fs.writeFile(path.join(photos, file), file);
  const session = await pickAll(library, photos), copies = new TransferService();
  await assert.rejects(copies.copy(session, photos), /different destination/);
  await assert.rejects(copies.copy(session, photos, { folders: { mode: 'preserve', name: '' } }), /different destination/);
  await assert.rejects(copies.copy(session, root, { folders: { mode: 'named', name: 'photos' } }), /different destination/);
  const subfolder = path.join(photos, 'picks'); await fs.mkdir(subfolder);
  const card = { ...session, removable: true };
  const nested = await copies.copy(card, subfolder, { ids: [session.items.find(i => i.name === 'a.ARW').id], metadataSettings: normalizeSettings({}) });
  assert.equal(nested.copied, 1); assert.equal(nested.failures.length, 0);
  assert.deepEqual((await fs.readdir(subfolder)).sort(), ['a.ARW', 'a.xmp']);
  assert.equal(await fs.readFile(path.join(subfolder, 'a.ARW'), 'utf8'), 'a.ARW');
  assert.deepEqual((await fs.readdir(photos)).sort(), ['a.ARW', 'a.DNG', 'picks']);
  const named = await copies.copy(card, photos, { ids: [session.items.find(i => i.name === 'a.DNG').id], folders: { mode: 'named', name: 'selects' }, metadataSettings: normalizeSettings({}) });
  assert.equal(named.copied, 1); assert.equal(named.failures.length, 0);
  assert.deepEqual((await fs.readdir(path.join(photos, 'selects'))).sort(), ['a.DNG', 'a.xmp']);
  await fs.mkdir(path.join(photos, '100SONY')); await fs.writeFile(path.join(photos, '100SONY', 'b.ARW'), 'b');
  const recursive = await pickAll(library, photos, true);
  const b = recursive.items.find(i => i.name === 'b.ARW');
  const samePhotoDir = await copies.copy(recursive, path.join(photos, '100SONY'), { ids: [b.id], naming: { template: 'pick-{filename}', text: '', start: 1 } });
  assert.equal(samePhotoDir.copied, 0); assert.equal(samePhotoDir.failures.length, 1); assert.match(samePhotoDir.failures[0].reason, /source folder/);
  assert.deepEqual(await fs.readdir(path.join(photos, '100SONY')), ['b.ARW']);
  const conflict = await copies.copy(session, destination, { includeXmp: true });
  assert.equal(conflict.skipped.length, 2); assert.equal(conflict.copiedFiles, 0);
  await fs.appendFile(path.join(photos, 'a.ARW'), 'changed');
  const changed = await copies.copy(session, destination);
  assert.equal(changed.failures.length, 1); assert.match(changed.failures[0].reason, /Source changed/);
  assert.equal(changed.copied, 1);
});
test('malformed source XMP fails the image cleanly; source and destination symlinks are refused', async t => {
  const { root, photos, destination, library } = await setup(t);
  await fs.mkdir(path.join(photos, 'sub')); await fs.writeFile(path.join(photos, 'sub', 'a.ARW'), 'original');
  let session = await pickAll(library, photos, true);
  await fs.writeFile(path.join(photos, 'sub', 'a.xmp'), 'bad xml');
  let result = await new TransferService().copy(session, destination, { includeXmp: true });
  assert.equal(result.failures.length, 1); assert.deepEqual(await fs.readdir(destination), []);
  const outside = path.join(root, 'outside'), linked = path.join(photos, 'linked-outside'); await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, 'a.ARW'), 'original'); await fs.symlink(outside, linked, 'junction');
  const escaped = { ...session, items: session.items.map(item => ({ ...item, path: path.join(linked, 'a.ARW') })) };
  result = await new TransferService().copy(escaped, destination);
  assert.equal(result.failures.length, 1); assert.match(result.failures[0].reason, /outside the source/);
  assert.deepEqual(await fs.readdir(destination), []);
  await fs.symlink(outside, path.join(destination, 'sub'), 'junction');
  result = await new TransferService().copy(session, destination, { folders: {mode:'preserve',name:''} });
  assert.equal(result.failures.length, 1); assert.deepEqual(await fs.readdir(outside), ['a.ARW']);
  assert.equal(await fs.readFile(path.join(outside, 'a.ARW'), 'utf8'), 'original');
  if (process.platform === 'win32') return; // File symlinks need Developer Mode on Windows.
  await fs.rm(path.join(destination, 'sub'));
  await fs.rename(path.join(photos, 'sub', 'a.ARW'), path.join(root, 'original.ARW'));
  await fs.symlink(path.join(root, 'original.ARW'), path.join(photos, 'sub', 'a.ARW'));
  result = await new TransferService().copy(session, destination);
  assert.equal(result.failures.length, 1);
});
test('cancel during a copy removes the incomplete image group and keeps completed groups', async t => {
  const { photos, destination, library } = await setup(t);
  await fs.writeFile(path.join(photos, 'a.ARW'), Buffer.alloc(100));
  await fs.writeFile(path.join(photos, 'b.ARW'), Buffer.alloc(4 * 1024 * 1024));
  const session = await pickAll(library, photos);
  const copies = new TransferService({ onProgress(p) { if (p.file === 'b.ARW' && p.bytesCopied > 100 && p.completed === 1) copies.cancel(); } });
  const result = await copies.copy(session, destination);
  assert.equal(result.state, 'canceled'); assert.equal(result.copied, 1);
  assert.deepEqual(await fs.readdir(destination), ['a.ARW']);
});

test('an altered companion is refused and concurrent copies cannot overlap', async t => {
  const { photos, destination, library } = await setup(t);
  await fs.writeFile(path.join(photos, 'a.ARW'), 'raw'); await fs.writeFile(path.join(photos, 'a.JPG'), 'jpeg');
  const session = await pickAll(library, photos);
  await fs.appendFile(path.join(photos, 'a.JPG'), 'changed');
  const copies = new TransferService(); const first = copies.copy(session, destination, { includeJpeg: true });
  await assert.rejects(copies.copy(session, destination), /already running/);
  const result = await first;
  assert.equal(result.failures.length, 1); assert.match(result.failures[0].reason, /Companion JPEG changed/);
  assert.deepEqual(await fs.readdir(destination), []);
});

test('originals are checked three at a time and reported, numbered and matched in photo order', async t => {
  const { photos, destination, library } = await setup(t);
  for (let i = 0; i < 9; i++) await fs.writeFile(path.join(photos, `${i}.ARW`), `raw ${i}`);
  await fs.writeFile(path.join(photos, '0.JPG'), 'jpeg');
  const session = await pickAll(library, photos);
  // The first photo fails on its last check, the second on its first.
  await fs.appendFile(path.join(photos, '0.JPG'), 'changed'); await fs.rm(path.join(photos, '1.ARW'));
  await fs.writeFile(path.join(destination, '014.ARW'), 'keep'); await fs.writeFile(path.join(destination, '016.ARW'), 'keep');
  let checking = 0, most = 0; const { lstat } = fs;
  const watched = t.mock.method(fs, 'lstat', async file => { most = Math.max(most, ++checking); try { return await lstat(file); } finally { checking--; } });
  const copies = new TransferService(), naming = { template: '{seq:3}', text: '', start: 10 };
  const result = await copies.copy(session, destination, { includeJpeg: true, naming });
  watched.mock.restore();
  assert.equal(most, 3);
  assert.deepEqual(result.failures.map(f => f.name), ['0.ARW', '1.ARW']);
  assert.deepEqual(result.skipped, [{ name: '4.ARW', reason: 'Already exists: 014.ARW' }, { name: '6.ARW', reason: 'Already exists: 016.ARW' }]);
  assert.equal(result.completed, 9); assert.equal(result.totalBytes, 7 * 5);
  for (const i of [2, 3, 5, 7, 8]) assert.equal(await fs.readFile(path.join(destination, `01${i}.ARW`), 'utf8'), `raw ${i}`);
  let reading = 0, mostDates = 0;
  const dated = new TransferService({ captureDate: async () => { mostDates = Math.max(mostDates, ++reading); await new Promise(setImmediate); reading--; return '2026:09:26'; } });
  assert.equal((await dated.copy(session, destination, { naming: { ...naming, template: '{capturedate}_{seq:3}' } })).copied, 8);
  assert.equal(mostDates, 1, 'Capture dates load one at a time');
});
test('cancel while originals are checked starts no more checks and leaves none running', async t => {
  const { photos, destination, library } = await setup(t);
  for (let i = 0; i < 9; i++) await fs.writeFile(path.join(photos, `${i}.ARW`), 'raw');
  const session = await pickAll(library, photos), copies = new TransferService();
  let started = 0, running = 0; const { lstat } = fs;
  t.mock.method(fs, 'lstat', async file => {
    started++; running++;
    if (started === 4) copies.cancel();
    try { return await lstat(file); } finally { await new Promise(setImmediate); running--; }
  });
  const result = await copies.copy(session, destination);
  assert.equal(running, 0); assert.equal(started, 4);
  assert.equal(result.state, 'canceled'); assert.equal(result.copied, 0);
  assert.deepEqual(await fs.readdir(destination), []);
});
