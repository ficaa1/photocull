const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const sharp = require('sharp');
const { parseRoots, FolderRoots, allowedHost, loadPage } = require('../src/server.cjs');
const { ServerTrash } = require('../src/server-trash.cjs');
const { measure } = require('../src/sharpness.cjs');
const { PrepareJobs } = require('../src/prepare.cjs');
const { CullingService } = require('../src/culling.cjs');
const { PreviewService } = require('../src/previews.cjs');
const { Library } = require('../src/library.cjs');
const { fixtures } = require('../scripts/fixtures.cjs');

async function tempDir(t, name) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), `photocull-${name}-`)));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

async function startServer(t, root, folder, password = '', mode = ['--server']) {
  const child = spawn(process.execPath, [path.resolve(__dirname, '../src/backend.cjs'), ...mode], { stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, PHOTOCULL_DATA_DIR: path.join(root, 'data'), PHOTOCULL_ROOTS: folder, PHOTOCULL_HOST: '127.0.0.1', PHOTOCULL_PORT: '0', PHOTOCULL_PASSWORD: password, PHOTOCULL_TRASH: '' } });
  const exited = new Promise(resolve => child.once('exit', resolve));
  t.after(async () => { child.kill('SIGKILL'); await exited; await fs.rm(root, { recursive: true, force: true }); });
  return new Promise(resolve => { let log = ''; child.stderr.on('data', chunk => { log += chunk; const at = /listening on (\S+:\d+)|web UI: (\S+)\s/.exec(log); if (at) resolve(at[2] || 'http://' + at[1]); }); });
}

test('photo roots come from PHOTOCULL_ROOTS as named or bare absolute paths', () => {
  assert.deepEqual(parseRoots('Photos=/srv/photos; /mnt/uploads'), [{ name: 'Photos', path: path.resolve('/srv/photos') }, { name: 'uploads', path: path.resolve('/mnt/uploads') }]);
  assert.throws(() => parseRoots(''), /PHOTOCULL_ROOTS/);
  assert.throws(() => parseRoots('Photos=relative/path'), /absolute/);
  assert.throws(() => parseRoots('A=/a;a=/b'), /used twice/);
});

test('the folder browser lists folders and photos inside the roots only', async t => {
  const root = await tempDir(t, 'roots');
  const library = path.join(root, 'Photos'), outside = path.join(root, 'private');
  await fs.mkdir(path.join(library, 'Trip', 'day 1'), { recursive: true }); await fs.mkdir(path.join(library, '.hidden')); await fs.mkdir(outside);
  for (const name of ['DSC1.ARW', 'DSC1.JPG', 'DSC2.JPG', 'notes.txt']) await fs.writeFile(path.join(library, 'Trip', name), 'x');
  await fs.symlink(outside, path.join(library, 'escape'));
  const roots = new FolderRoots([{ name: 'Photos', path: library }]); await roots.init();

  const top = await roots.browse(library);
  assert.deepEqual(top.folders.map(f => f.name), ['Trip'], 'hidden folders and symlinks are not listed');
  assert.equal(top.folders[0].photos, 2, 'a RAW + JPEG pair counts once');
  const trip = await roots.browse(path.join(library, 'Trip'));
  assert.deepEqual(trip.crumbs.map(c => c.name), ['Photos', 'Trip']);
  assert.equal(trip.parent, library);
  await assert.rejects(roots.browse(outside), /outside the photo library/);
  await assert.rejects(roots.resolve(path.join(library, 'escape')), /outside the photo library/);
  await assert.rejects(roots.resolve(path.join(library, 'Trip', '..', '..', 'private')), /outside the photo library/);
});

test('only IP addresses, localhost and configured names may reach the server', () => {
  assert.ok(allowedHost('192.168.1.162:8787'));
  assert.ok(allowedHost('[::1]:8787'));
  assert.ok(allowedHost('localhost:8787'));
  assert.ok(allowedHost('cull.lan', ['cull.lan']));
  assert.ok(!allowedHost('attacker.example:8787'));
  assert.ok(!allowedHost(undefined));
});

test('the server trash keeps the path inside its root, never overwrites, and purges old days', async t => {
  const root = await tempDir(t, 'trash');
  const library = path.join(root, 'Photos'), folder = path.join(library, 'Trip');
  await fs.mkdir(folder, { recursive: true });
  const roots = new FolderRoots([{ name: 'Photos', path: library }]); await roots.init();
  const trash = new ServerTrash({ dir: path.join(root, '.trash'), roots, days: 30 }); await trash.init();
  const now = new Date(2026, 10, 7, 12);

  await fs.writeFile(path.join(folder, 'DSC1.ARW'), 'first');
  const first = await trash.move(path.join(folder, 'DSC1.ARW'), now);
  assert.equal(first, path.join(trash.dir, '2026-11-07', 'Photos', 'Trip', 'DSC1.ARW'));
  await fs.writeFile(path.join(folder, 'DSC1.ARW'), 'second');
  const second = await trash.move(path.join(folder, 'DSC1.ARW'), now);
  assert.equal(path.basename(second), 'DSC1 (2).ARW');
  assert.equal(await fs.readFile(first, 'utf8'), 'first');
  await assert.rejects(fs.stat(path.join(folder, 'DSC1.ARW')), { code: 'ENOENT' });
  const log = (await fs.readFile(path.join(trash.dir, '2026-11-07', 'photocull-trash.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(log.map(entry => entry.to), [first, second]);
  await assert.rejects(trash.move(path.join(root, 'elsewhere.jpg'), now), /Only photos in the library/);

  await fs.mkdir(path.join(trash.dir, '2026-10-01')); await fs.mkdir(path.join(trash.dir, 'keep-me'));
  assert.deepEqual(await trash.purge(now), ['2026-10-01']);
  assert.deepEqual((await fs.readdir(trash.dir)).sort(), ['2026-11-07', 'keep-me']);
});

test('focus scores rank sharp detail above blur and weight the focus point', () => {
  const pattern = (w, h, at, contrast = 110) => {
    const data = Buffer.alloc(w * h * 3, 128);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (at(x, y)) {
      const i = (y * w + x) * 3;
      data.fill(128 + ((x + y) % 2 ? contrast : -contrast), i, i + 3);
    }
    return data;
  };
  const [w, h] = [96, 64];
  const sharp = pattern(w, h, () => true);
  const blurred = Buffer.from(sharp);
  for (let pass = 0; pass < 6; pass++) {
    const old = Buffer.from(blurred);
    for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
      const i = (y * w + x) * 3, v = Math.floor((old[i] + old[i - 3] + old[i + 3] + old[i - w * 3] + old[i + w * 3]) / 5);
      blurred.fill(v, i, i + 3);
    }
  }
  assert.ok(measure(w, h, sharp, 3) > measure(w, h, blurred, 3) * 4);
  assert.equal(measure(w, h, Buffer.alloc(w * h * 3, 128), 3), 0);
  const subject = pattern(160, 100, (x, y) => x >= 28 && x < 52 && y >= 38 && y < 62, 30);
  const background = pattern(160, 100, x => x >= 80);
  const left = { x: 0.25, y: 0.5, width: 0.025, height: 0.025 };
  assert.ok(measure(160, 100, subject, 3) < measure(160, 100, background, 3));
  assert.ok(measure(160, 100, subject, 3, left) > measure(160, 100, background, 3, left));
  assert.ok(measure(160, 100, subject, 3, { ...left, x: 0.75 }) < measure(160, 100, background, 3, { ...left, x: 0.75 }));
  assert.throws(() => measure(1, 1, Buffer.alloc(3), 3), /too small/);
});

test('focus ranking prefers defined edges to a soft preview with grain', () => {
  const w = 160, h = 100, sharp = Buffer.alloc(w * h * 3), soft = Buffer.alloc(sharp.length);
  let seed = 82;
  for (let i = 0; i < w * h; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    sharp.fill(i % 16 < 8 ? 105 : 145, i * 3, i * 3 + 3);
    soft.fill(117 + 2 * Math.abs(i % 16 - 8) + (seed >>> 27) - 16, i * 3, i * 3 + 3);
  }
  assert.ok(measure(w, h, sharp, 3) > measure(w, h, soft, 3));
});

test('server sessions stay open per folder and keep their id when the folder is reopened', async t => {
  const root = await tempDir(t, 'sessions');
  const a = await fixtures(path.join(root, 'a'), 2), b = await fixtures(path.join(root, 'b'), 2);
  const library = new Library(path.join(root, 'data'), { keepSessions: 8 });
  const first = await library.scan(a), other = await library.scan(b);
  await library.decide(first.id, first.items[0].id, { flag: 'pick' });
  const again = await library.scan(a);
  assert.equal(again.id, first.id);
  assert.equal(again.items[0].flag, 'pick', 'decisions made before the rescan are kept');
  assert.equal(library.get(other.id).folder, b, 'another folder stays open');
  await library.close();
});

test('preparing a folder makes thumbnails, previews and focus scores without a browser', async t => {
  const root = await tempDir(t, 'prepare');
  const folder = await fixtures(path.join(root, 'shoot'), 4);
  const library = new Library(path.join(root, 'data'), { keepSessions: 8 });
  const previews = new PreviewService(path.join(root, 'data', 'previews')); t.after(() => previews.close());
  const culling = new CullingService(library, previews, () => ({ burstGap: 1 }));
  const updates = [];
  const jobs = new PrepareJobs({ library, previews, culling, photo: (s, id) => library.item(s, id), onProgress: job => updates.push(job) });
  const session = await library.scan(folder);
  const started = jobs.start(session.id).started;
  assert.equal(jobs.start(session.id).started, started, 'starting again joins the job in progress');
  assert.equal(jobs.list().length, 1);
  while (!['done', 'failed'].includes(jobs.status(session.id).state)) await new Promise(resolve => setTimeout(resolve, 50));
  const done = jobs.status(session.id);
  assert.deepEqual({ state: done.state, thumbs: done.thumbs, ready: done.ready, failed: done.failed }, { state: 'done', thumbs: 4, ready: 4, failed: 0 });
  assert.equal(updates.at(-1).state, 'done');
  for (const { id } of session.items) {
    const item = library.item(session.id, id);
    assert.ok(await previews.peek(item, 'thumb'), 'thumbnail cached');
    assert.ok(await previews.peek(item, 'preview'), 'review preview cached');
    assert.equal(typeof (await culling.source(session.id, item.id)).score, 'number', 'focus score cached');
  }
  await library.close();
});

async function serve(t, root, folder, mode) {
  const url = new URL(await startServer(t, root, folder, '', mode)); url.pathname = '/rpc';
  const post = (method, ...params) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-PhotoCull': '1' }, body: JSON.stringify({ method, params }) });
  return { post, call: async (...request) => (await post(...request)).json() };
}

test('one request answers for many photos, names each failure and leaves the rest for the next request', { timeout: 60000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'photocull-index-')), folder = await fixtures(path.join(root, 'shoot'), 12);
  await fs.writeFile(path.join(folder, 'broken.jpg'), 'not a photo');
  const caption = 'x'.repeat(40 * 1024), xmp = `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:description><rdf:Alt><rdf:li xml:lang="x-default">${caption}</rdf:li></rdf:Alt></dc:description></rdf:Description></rdf:RDF></x:xmpmeta>`;
  for (const name of ['long-1.jpg', 'long-2.jpg', 'long-3.jpg']) await sharp({ create: { width: 90, height: 60, channels: 3, background: '#738c62' } }).withXmp(xmp).jpeg().toFile(path.join(folder, name));
  const { post, call } = await serve(t, root, folder);
  const { value: session } = await call('scan', folder, false);
  const ids = [...session.items.map(item => item.id), 'deleted'];
  const askAll = async (method, ...options) => {
    const replies = [];
    for (let left = ids; left.length; left = left.slice(replies.at(-1).length)) replies.push((await call(method, session.id, left, ...options)).value);
    return replies;
  };
  const inOrder = replies => replies.flat().sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id));
  const headers = inOrder(await askAll('metadata-many', true));
  assert.ok((await askAll('metadata-many'))[0].length < 13, 'the first reply does not wait for all the photos it could hold');
  // Preparation adds each photo's preview type to its metadata.
  while ((await call('prepare-status')).value[0].state !== 'done') await new Promise(resolve => setTimeout(resolve, 50));
  const long = session.items.filter(item => item.name.startsWith('long-')).map(item => item.id);
  assert.equal((await post('metadata-many', session.id, long)).headers.get('content-encoding'), 'gzip', 'index replies leave a slow link to the photos');
  const indexed = await askAll('metadata-many');
  for (const reply of [...indexed, ...await askAll('metadata-many', true)]) assert.ok(JSON.stringify(reply).length < 110 * 1024, 'long captions are spread over replies');
  const settled = indexed.flat();
  assert.deepEqual(headers.map(answer => [answer.id, answer.value?.index]), settled.map(answer => [answer.id, answer.value?.index]), 'headers alone give what ExifTool confirms, and nothing for a photo it cannot read');
  assert.deepEqual(inOrder(await askAll('metadata-many', true)), settled.map(({ id, value }) => value ? { id, value } : { id }), 'saved details are not provisional');
  for (const [many, single] of [[indexed, 'metadata'], [await askAll('sharpness-many'), 'sharpness']]) {
    assert.deepEqual(many.flat().map(answer => answer.id), ids);
    for (const { id, ...answer } of many.flat()) {
      const { ok, value, error } = await call(single, session.id, id);
      assert.deepEqual(answer, ok ? { value } : { error });
    }
    assert.deepEqual(many.flat().filter(answer => answer.error).map(answer => session.items.find(item => item.id === answer.id)?.name), ['broken.jpg', undefined]);
  }
});

test('a signed-in browser gets the page compressed, keeps its files by version and starts over after an update', { timeout: 60000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'photocull-page-')), folder = await fs.realpath(await fixtures(path.join(root, "Ana & Tom's $&", 'shoot'), 2)), renderer = path.resolve(__dirname, '../src/renderer');
  const origin = await startServer(t, root, folder, 'secret');
  const signedOut = await fetch(origin + '/');
  assert.equal(signedOut.headers.get('cache-control'), 'no-store');
  assert.match(await signedOut.text(), /action="\/login"/);
  const signIn = await fetch(origin + '/login', { method: 'POST', body: new URLSearchParams({ password: 'secret' }), redirect: 'manual' });
  const headers = { Cookie: signIn.headers.get('set-cookie').split(';')[0] }, get = (url, extra) => fetch(new URL(url, origin), { headers: { ...headers, ...extra } });

  const page = await get('/'), html = await page.text(), source = await fs.readFile(path.join(renderer, 'index.html'), 'utf8');
  assert.equal(page.headers.get('cache-control'), 'no-store', 'the page itself is always asked for, so signing out and updates show at once');
  assert.equal(page.headers.get('content-security-policy'), /Content-Security-Policy" content="([^"]+)"/.exec(source)[1]);
  assert.doesNotMatch(html, /Content-Security-Policy/, 'a policy in the page makes the browser load the scripts one by one');
  const settings = /<meta name="photocull-server" content="([^"]*)">/.exec(html)[1].replace(/&#(\d+);/g, (_, code) => String.fromCharCode(code));
  assert.deepEqual(JSON.parse(settings), { roots: [{ name: path.basename(folder), path: folder }], trash: false, trashDays: 30 });
  const urls = [...html.matchAll(/(?:src|href)="([^"]+\.(?:js|css)[^"]*)"/g)].map(match => match[1]);
  assert.deepEqual(urls.map(url => url.split('?')[0]).filter(name => /^(bridge|server|app)\.js$/.test(name)), ['bridge.js', 'server.js', 'app.js']);
  for (const url of [...urls, urls.at(-1).replace('app.js', 'focus-mask-worker.js')]) {
    const name = url.split('?')[0], file = await get(url), text = await file.text();
    assert.equal((await fetch(new URL(url, origin))).status, 403, name);
    const other = await get(url.replace(/v=\w+/, 'v=older')), unnamed = await get(name);
    assert.deepEqual([other.headers.get('cache-control'), unnamed.headers.get('cache-control')], ['no-store', 'no-store'], name);
    assert.match(await other.text(), /location\.reload\(\)/, name);
    assert.equal(await unnamed.text(), text, name);
    assert.equal(text, await fs.readFile(path.join(renderer, name), 'utf8'), name);
    assert.deepEqual(['content-encoding', 'cache-control', 'vary'].map(key => file.headers.get(key)), ['gzip', 'private, max-age=31536000, immutable', 'Accept-Encoding'], name);
  }
  const again = await get(urls.at(-1), { 'If-None-Match': (await get(urls.at(-1))).headers.get('etag') });
  assert.equal(again.status, 304);
  assert.equal((await get(urls.at(-1), { 'If-None-Match': 'W/"older"' })).status, 200);
  const plain = await get(urls.at(-1), { 'Accept-Encoding': 'identity' });
  assert.equal(plain.headers.get('content-encoding'), null);
  assert.equal(await plain.text(), await fs.readFile(path.join(renderer, 'app.js'), 'utf8'));

  const rpc = (method, params, extra) => fetch(origin + '/rpc', { method: 'POST', headers: { ...headers, 'X-PhotoCull': '1', ...extra }, body: JSON.stringify({ method, params }) });
  const long = await rpc('app-info', []), short = await rpc('scan', [folder, false]);
  assert.deepEqual([long, short].map(reply => reply.headers.get('cache-control')), ['no-store', 'no-store']);
  assert.equal(long.headers.get('content-encoding'), 'gzip');
  const refused = await rpc('app-info', [], { 'Accept-Encoding': 'deflate, gzip;q=0' });
  assert.equal(refused.headers.get('content-encoding'), null);
  assert.deepEqual(await long.json(), await refused.json());
  const { value: session } = await short.json(), image = await get(`/image/${session.id}/${session.items[0].id}/thumb`);
  assert.deepEqual(['content-encoding', 'cache-control'].map(key => image.headers.get(key)), [null, 'private, max-age=31536000, immutable']);
  const events = await get('/events'), reader = events.body.getReader();
  assert.equal(events.headers.get('content-encoding'), null);
  assert.equal(Buffer.from((await reader.read()).value).toString(), ': ready\n\n');
  await reader.cancel();
});

test('changing any page file changes the version of all of them', async t => {
  const dir = path.join(await tempDir(t, 'version'), 'renderer'), types = new Map([['index.html', 'text/html'], ['app.js', 'text/javascript'], ['focus-mask-worker.js', 'text/javascript']]);
  await fs.cp(path.resolve(__dirname, '../src/renderer'), dir, { recursive: true });
  const first = await loadPage(dir, types, {});
  assert.equal((await loadPage(dir, types, {})).version, first.version);
  await fs.appendFile(path.join(dir, 'focus-mask-worker.js'), '\n');
  const second = await loadPage(dir, types, {});
  assert.notEqual(second.version, first.version);
  assert.ok(second.files.get('index.html').body.includes(`src="app.js?v=${second.version}"`));
});

test('photo headers on a slow drive are given up at once and never hold up other files', { timeout: 30000, skip: process.platform === 'win32' }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'photocull-slow-')), { call } = await serve(t, root, root, ['--web', '--port', '0']), files = [];
  // Opening a pipe for reading waits for a writer, like a drive that does not answer. ExifTool has read the photos before that, and the service still knows its answers.
  const slowFolder = async (name, count) => {
    const folder = await fixtures(path.join(root, name), count), { value: session } = await call('scan', folder, false), ids = session.items.map(item => item.id), exifTool = [];
    while (exifTool.length < count) exifTool.push(...(await call('metadata-many', session.id, ids.slice(exifTool.length))).value);
    const cache = path.join(root, 'data');
    for (const file of await fs.readdir(cache, { recursive: true })) if (file.endsWith('.metadata-v6.json')) await fs.rm(path.join(cache, file));
    const pipes = session.items.map(item => path.join(folder, item.name));
    for (const file of pipes) { await fs.rm(file); execFileSync('mkfifo', [file]); }
    return { session, ids, pipes, exifTool };
  };
  for (const name of ['first', 'second']) {
    const { session, ids, pipes, exifTool } = await slowFolder(name, 6); files.push(...pipes);
    const answers = first => [...exifTool.slice(first), ...exifTool.slice(0, first)], ask = async first => (await call('metadata-many', session.id, [...ids.slice(first), ...ids.slice(0, first)], true)).value, start = performance.now();
    assert.deepEqual(await Promise.all([ask(0), ask(1), ask(2)]), [answers(0), answers(1), answers(2)], 'ExifTool answers instead, in the same request');
    assert.deepEqual(await ask(3), answers(3), 'from then on');
    assert.ok((await call('app-info')).value.notices, 'other files are still read');
    assert.ok(performance.now() - start < 1500, 'without waiting for the drive');
  }
  let waiting = 0;
  // Only a pipe that someone waits to read can be opened this way.
  for (const file of files) await fs.open(file, constants.O_WRONLY | constants.O_NONBLOCK).then(pipe => { waiting++; return pipe.close(); }, error => assert.equal(error.code, 'ENXIO'));
  assert.equal(waiting, 1, 'one read at a time');

  const { session, ids, pipes, exifTool } = await slowFolder('third', 4);
  let read = 0;
  // One photo at a time gets through.
  const drive = setInterval(async () => {
    for (const file of pipes) { const pipe = await fs.open(file, constants.O_WRONLY | constants.O_NONBLOCK).catch(() => null); if (pipe) { read++; await pipe.close(); return; } }
  }, 60); t.after(() => clearInterval(drive));
  let reply = [];
  for (let asked = 0; reply.length < ids.length && asked < 8; asked++) reply = (await call('metadata-many', session.id, ids, true)).value;
  assert.deepEqual(reply, exifTool, 'a drive that answers, but no faster than ExifTool, is given up too');
  assert.ok(read > 0, 'after it was tried');
});
