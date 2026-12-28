const { launch } = require('./launch.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { fixtures } = require('./fixtures.cjs');

// Holds every photo response, as a slow card would, and checks that only images on the page still wait for one.
async function checkUnseenImages(page) {
  const waiting = new Map();
  let reported = [];
  let holding = true;
  const photoId = url => new URL(url).pathname.split('/')[3];
  const ended = request => waiting.delete(request);
  const sent = request => { if (request.postDataJSON()?.method === 'visible') reported = request.postDataJSON().params[1]; };
  const hold = route => holding ? void waiting.set(route.request(), route) : route.continue();
  const release = async () => { holding = false; await Promise.all([...waiting.values()].map(route => route.continue().catch(() => {}))); };
  const shown = () => page.evaluate(() => [...document.querySelectorAll('img')].filter(image => image.offsetParent && !image.complete).map(image => image.src));
  const urls = list => [...new Set(list)].sort();
  const onlyShown = async (message, kind = '') => {
    let last;
    // Scrolling and mode changes redraw the grid in the next frame.
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    for (let attempt = 0; attempt < 100; attempt++) {
      last = [urls([...waiting.keys()].map(request => request.url()).filter(url => url.includes(kind))), urls((await shown()).filter(url => url.includes(kind)))];
      if (last[1].length && JSON.stringify(last[0]) === JSON.stringify(last[1])) return last[0];
      await page.waitForTimeout(30);
    }
    assert.deepEqual(last[0], last[1], message);
    assert.fail(`${message}: nothing was loading`);
  };
  const until = async (test, message) => {
    for (let attempt = 0; attempt < 100; attempt++) { if (await test()) return; await page.waitForTimeout(30); }
    assert.fail(message);
  };
  const idle = message => until(() => !waiting.size, message);
  const reload = async () => { holding = true; await page.evaluate(() => refreshPreviews()); };
  const loaded = selector => page.waitForFunction(selector => {
    const images = [...document.querySelectorAll(selector)].filter(image => image.offsetParent);
    return images.length && images.every(image => image.complete);
  }, selector);
  const broken = selector => page.locator(selector).evaluateAll(notes => notes.map(note => note.closest('[title]').title).filter(name => !name.startsWith('zzz-')));
  page.on('requestfailed', ended); page.on('requestfinished', ended); page.on('request', sent);
  await page.route('**/image/**', hold);
  try {
    await page.locator('#search').fill(''); await page.keyboard.press('Escape'); await page.locator('#view-title').click();
    await page.keyboard.press('g'); await page.locator('.grid-card').first().waitFor();
    await page.evaluate(() => { state.selected = state.session.items[0].id; resetSelection(); render(); });
    await page.locator('#grid').evaluate(grid => { grid.scrollTop = 0; });
    await reload();
    const top = await onlyShown('a new grid loads its cards');
    await page.locator('#grid').evaluate(grid => { grid.scrollTop = grid.scrollHeight; });
    const end = await onlyShown('scrolled-past cards stop loading');
    assert.ok(top.some(url => !end.includes(url)), 'the first cards left the grid');

    await page.keyboard.press('e');
    await onlyShown('a hidden grid stops loading', '/thumb?');
    await page.waitForFunction(() => loupe.inflight.size > 0);
    await page.keyboard.press('g');
    await onlyShown('Grid stops the previews Review was loading');
    await page.locator('#grid').evaluate(grid => { grid.scrollTop = grid.scrollHeight; });
    await onlyShown('a hidden filmstrip stops loading');
    await release();
    await loaded('.grid-card img');
    assert.deepEqual(await broken('.grid-card .thumbnail-error'), [], 'cards rebuilt after Review show their photos');

    await page.evaluate(() => { state.marked = new Set(state.session.items.map(i => i.id)); render(); });
    await reload();
    await page.locator('#export').click(); await page.locator('#copy-next').click();
    await onlyShown('a turned Copy page stops loading');
    await page.locator('#export-dialog .close-dialog').click();
    await onlyShown('a closed Copy dialog stops loading');

    await page.evaluate(() => { state.selected = state.session.items[0].id; state.marked = new Set([state.selected]); render(); setMode('compare'); });
    await onlyShown('Compare loads its panes', '/preview?');
    await page.keyboard.press('z'); await page.keyboard.press('Control+Equal');
    const fullSize = () => urls([...waiting.keys()].map(request => request.url()).filter(url => url.includes('/full?')).map(photoId));
    const panes = () => page.evaluate(() => survey.panes.map(pane => pane.id));
    const zoomedPanes = async message => {
      for (let attempt = 0; attempt < 100 && JSON.stringify(fullSize()) !== JSON.stringify(urls(await panes())); attempt++) await page.waitForTimeout(30);
      assert.deepEqual(fullSize(), urls(await panes()), message);
    };
    await zoomedPanes('zoomed Compare panes load at full size');
    await page.keyboard.press('ArrowRight'); await page.keyboard.press('ArrowRight');
    await onlyShown('a replaced Compare photo stops loading', '/preview?');
    await zoomedPanes('a replaced Compare photo stops loading at full size');
    // Compare reports no thumbnails of its own, so these reports come from Copy.
    const copyReported = async message => {
      const copying = await page.locator('#copy-photos img').evaluateAll(images => images.map(image => image.dataset.photo));
      await until(() => JSON.stringify(reported) === JSON.stringify(copying), message);
    };
    await page.evaluate(() => { state.marked = new Set(state.session.items.map(i => i.id)); render(); });
    await page.locator('#export').click(); await copyReported('Copy reports its photos when it opens');
    await page.locator('#copy-next').click(); await copyReported('Copy reports its photos when the page turns');
    await page.locator('#export-dialog .close-dialog').click(); await until(() => !reported.length, 'closing Copy withdraws its photos');

    await page.locator('#search').fill('nothing-matches-this');
    await idle('Compare stops loading when no photo matches');
    await page.locator('#search').fill('');
    await onlyShown('Compare loads again once photos match', '/preview?');
    await page.locator('#view-title').click(); await page.keyboard.press('g');
    await onlyShown('closed Compare panes stop loading');
    await page.evaluate(() => { state.marked = new Set(state.session.items.slice(0, 5).map(i => i.id)); render(); setMode('compare'); });
    await onlyShown('Compare loads its first page', '/preview?');
    await page.evaluate(() => { removeFromSession([...survey.shortlist]); render(); });
    await idle('Compare stops loading when all its photos are deleted');
    // Pinned panes survive closing, so an unfinished one has to load again.
    const pin = () => page.evaluate(() => { survey.pinReference(state.selected); state.mode = 'compare'; render(); });
    await pin(); await onlyShown('a pinned reference loads', '/preview?');
    await page.keyboard.press('g'); await onlyShown('a closed reference stops loading');
    await release();
    await pin(); await page.waitForFunction(() => document.querySelector('.compare-photo img').naturalWidth > 0);
    await page.keyboard.press('e');
    await page.waitForFunction(() => document.querySelector('#review-image').dataset.complete === 'yes');
  } finally {
    await release(); await page.unroute('**/image/**', hold);
    page.off('requestfailed', ended); page.off('requestfinished', ended); page.off('request', sent);
  }
}

// Grain makes each preview slow enough to queue; hard links take no space.
async function manyPhotos(folder) {
  const first = path.join(folder, 'M_000.jpg');
  await require('sharp')({ create: { width: 4800, height: 3200, channels: 3, noise: { type: 'gaussian', mean: 128, sigma: 25 } } }).jpeg().toFile(first);
  await Promise.all(Array.from({ length: 239 }, (_, n) => fs.link(first, path.join(folder, `M_${String(n + 1).padStart(3, '0')}.jpg`))));
}
// Every card gets its photo while the grid keeps redrawing, however many are on screen.
async function checkLargeGrid(page, folder, otherFolder) {
  const size = page.viewportSize(), refused = [];
  const replied = async response => {
    if (response.request().postDataJSON()?.method !== 'visible') return;
    const reply = await response.json().catch(() => null); if (reply?.ok === false) refused.push({ session: response.request().postDataJSON().params[0], error: reply.error });
  };
  // The RAW rendering choice is part of every cached preview's name, so changing it makes them all load afresh.
  const reload = () => page.evaluate(async () => {
    const { rawRendering } = await photocull.previewSettings();
    await photocull.previewSettings(rawRendering === 'off' ? 'missing' : 'off'); refreshPreviews();
  });
  const load = () => page.evaluate(async () => {
    const end = performance.now() + 40000, cards = () => [...document.querySelectorAll('.grid-card')];
    do { renderGrid(); await new Promise(done => setTimeout(done, 20)); } while (performance.now() < end && !(cards().length && cards().every(card => card.querySelector('img').complete)));
    return { cards: cards().length, missing: cards().filter(card => !card.querySelector('img').naturalWidth && !card.title.startsWith('zzz-')).map(card => card.title) };
  });
  // As in the desktop app, commands do not wait for the browser's image connections.
  const command = async route => { try { await route.fulfill({ response: await route.fetch() }); } catch { /* The page has closed. */ } };
  page.on('response', replied); await page.route('**/rpc*', command);
  try {
    await page.setViewportSize({ width: 2560, height: 1600 });
    await page.evaluate(() => setMode('grid')); await page.locator('#grid-size').fill('160');
    await page.evaluate(folder => window.loadTestFolder(folder), folder);
    const large = await load();
    assert.ok(large.cards > 128, `a large window shows ${large.cards} cards`);
    assert.deepEqual(large.missing, [], 'every card in a large window shows its photo');

    await page.setViewportSize({ width: 2560, height: 1200 });
    await page.locator('#grid').evaluate(grid => { grid.scrollTop = grid.scrollHeight; });
    await page.locator('#export-menu-button').click(); await page.locator('#contact-sheet').click();
    await page.locator('#sheet-scope').selectOption('all');
    await page.locator('#sheet-columns').fill('8'); await page.locator('#sheet-rows').fill('10');
    assert.equal(await page.locator('#sheet-preview img').count(), 80);
    await reload();
    const behind = await load();
    assert.ok(behind.cards < 128, `the grid behind the contact sheet shows ${behind.cards} cards`);
    assert.deepEqual(behind.missing, [], 'cards behind a contact sheet show their photos');

    await page.evaluate(folder => window.loadTestFolder(folder), otherFolder);
    assert.equal(await page.locator('#sheet-preview img').count(), 80, 'the contact sheet still shows the previous folder');
    assert.deepEqual((await load()).missing, []);
    await page.waitForTimeout(100);
    // The folder being left may still be named while it closes; the backend refuses that report on purpose.
    const session = await page.evaluate(() => state.session.id);
    assert.deepEqual(refused.filter(reply => reply.session === session), [], 'photos of the previous folder do not void the report');
    await page.locator('#contact-sheet-dialog .close-dialog').click();
  } finally { page.off('response', replied); await page.unroute('**/rpc*', command); await page.setViewportSize(size); }
}

async function main() {
  const root = path.resolve(__dirname, '..');
  const photos = path.join(root, 'artifacts', 'ui-photos');
  const data = await fs.mkdtemp(path.join(os.tmpdir(), 'photocull-ui-'));
  const screenshots = path.join(root, 'artifacts');
  await fs.rm(photos, { recursive: true, force: true });
  await fixtures(photos, 36);
  await fs.writeFile(path.join(photos, 'zzz-empty.jpg'), '');
  await fs.writeFile(path.join(photos, 'zzz-text.jpg'), 'Unreadable photo');
  await fs.writeFile(path.join(photos, 'zzz-truncated.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xe1]));
  const { ExifTool } = require('exiftool-vendored'), exif = new ExifTool();
  try {
    await exif.write(path.join(photos, 'DSC_0003.jpg'), { Model: 'Studio A7', LensModel: 'Prime 50', ISO: 800,
      FNumber: 2.8, FocalLength: 50, ExposureTime: 0.004, DateTimeOriginal: '2026:11:03 18:05:00', 'XMP-dc:Subject': ['dancers'] }, ['-overwrite_original']);
  } finally { await exif.end(); }
  const tagged = path.join(photos, 'DSC_0006.jpg');
  const pixels = await fs.readFile(tagged);
  await fs.writeFile(tagged, await require('sharp')(pixels).withExif({ IFD2: { FNumber: '28/10', ISOSpeedRatings: '320' } }).jpeg().toBuffer());
  const raw = path.join(root, 'artifacts', 'fixtures', 'iss030e122639.NEF');
  try { await fs.copyFile(raw, path.join(photos, '000_NASA.NEF')); } catch { /* A RAW fixture is optional for this UI test. */ }
  let app;
  const errors = [];
  try {
    const copyFolder = path.join(data, 'originals');
    await fs.mkdir(copyFolder);
    app = await launch({ env: { ...process.env, PHOTOCULL_DATA_DIR: data, PHOTOCULL_TEST_DESTINATION: copyFolder } });
    app.process().stderr.on('data', chunk => { if (process.env.DEBUG_UI) process.stderr.write(chunk); });
    const page = await app.firstWindow();
    const rpc = new URL(page.url()); rpc.pathname = '/rpc';
    const result = await page.request.post(rpc.href, { data: { method: 'export-contact-sheet', params: [] } });
    assert.match((await result.json()).error, /Unknown request: export-contact-sheet/);
    page.on('pageerror', e => errors.push(e.message));
    await page.locator('#empty-open').waitFor();
    await page.screenshot({ path: path.join(screenshots, 'photocull-empty.png') });
    let releaseMetadata, releaseExifTool;
    const hold = new Promise(resolve => { releaseMetadata = resolve; });
    let holdExifTool = new Promise(resolve => { releaseExifTool = resolve; });
    let indexRequests = 0, headerRequests = 0, doubted = [], slowDrive = false;
    const outages = { true: 0, false: 0 };
    await page.route('**/rpc*', async route => {
      const { method, params } = route.request().postDataJSON() || {}, headers = method === 'metadata-many' && params[2] === true;
      if (method?.startsWith('metadata')) await (headers ? hold : holdExifTool);
      if (method === 'metadata-many') indexRequests++;
      if (headers) headerRequests++;
      if (headers && slowDrive) return route.continue({ postData: JSON.stringify({ method, params: params.slice(0, 2) }) });
      if (method === 'metadata-many' && outages[headers] < 2) await (outages[headers]++ ? route.fulfill({ status: 502, json: { message: 'Bad gateway' } }) : route.abort('connectionreset'));
      else if (headers && doubted.length) {
        const response = await route.fetch(), reply = await response.json();
        const wrong = await page.evaluate(names => state.session.items.filter(item => names.includes(item.name)).map(item => item.id), doubted);
        for (const row of reply.value) if (wrong.includes(row.id)) row.value = { provisional: true, index: { camera: 'Doubtful', iso: 100, embedded: {} }, captureTime: null, cameraKey: '' };
        await route.fulfill({ response, json: reply });
      } else await route.continue();
    });
    await page.evaluate(folder => window.loadTestFolder(folder), photos);
    await page.waitForFunction(() => document.querySelector('#review-image').dataset.complete === 'yes', { timeout: 60000 });
    assert.ok(Number(await page.locator('#count-all').textContent()) >= 36);
    await page.locator('#analysis-pause').click();
    const totalPhotos = Number(await page.locator('#count-all').textContent());
    await page.locator('#search').fill('NOT tag:dancers');
    try {
      assert.equal(await page.locator('#view-count').textContent(), '0', 'unknown keywords cannot satisfy a negated query');
      assert.match(await page.locator('#metadata-index-status').textContent(), /Indexing metadata/);
      releaseMetadata();
      await page.waitForFunction(() => document.querySelector('#view-count').textContent === '35');
      assert.match(await page.locator('#metadata-index-status').textContent(), /^Indexing metadata \(36\//, 'headers answer the search, and photos only ExifTool can judge stay counted as open');
    } finally { releaseMetadata(); releaseExifTool(); }
    await page.waitForFunction(() => {
      const status = document.querySelector('#metadata-index-status');
      return status.hidden || status.textContent.startsWith('Metadata unavailable');
    });
    assert.equal(await page.locator('#view-count').textContent(), String(totalPhotos - 4));
    assert.equal(await page.locator('#metadata-index-status').textContent(), 'Metadata unavailable for 3 photos', 'indexing resumes after a dropped connection and a proxy error');
    assert.equal(await page.locator('#analysis-pause').textContent(), 'Resume analysis');
    // Details from the headers that ExifTool corrects, or rejects for the empty file, while the user works in a search.
    doubted = ['DSC_0010.jpg', 'DSC_0012.jpg', 'DSC_0014.jpg', 'zzz-empty.jpg'];
    const card = name => page.locator('.grid-card', { hasText: name }), status = page.locator('#metadata-index-status'), viewCount = page.locator('#view-count');
    const reopen = async () => {
      holdExifTool = new Promise(resolve => { releaseExifTool = resolve; });
      await page.evaluate(folder => window.loadTestFolder(folder), photos);
      await page.locator('#search').fill('iso:100');
      await page.waitForFunction(() => document.querySelector('#view-count').textContent === '4');
      await page.locator('#grid-mode').click();
    };
    const settle = async () => { releaseExifTool(); await page.waitForFunction(() => metadataIndex.done); };
    await reopen();
    await card('DSC_0012').click(); await card('DSC_0014').click({ modifiers: ['ControlOrMeta'] }); await card('zzz-empty').click({ modifiers: ['ControlOrMeta'] });
    await settle();
    assert.equal(await viewCount.textContent(), '3 · 3 selected', 'a corrected photo leaves the view, but the selected ones stay');
    assert.equal(await page.evaluate(() => photo().name), 'zzz-empty.jpg');
    await page.keyboard.press('x');
    await page.waitForFunction(() => document.querySelector('#count-reject').textContent === '3' && !state.pendingSaves);
    assert.deepEqual(await page.evaluate(() => state.session.items.filter(item => item.flag === 'reject').map(item => item.name)), ['DSC_0012.jpg', 'DSC_0014.jpg', 'zzz-empty.jpg']);
    await page.keyboard.press('u');
    await page.waitForFunction(() => document.querySelector('#count-reject').textContent === '0' && !state.pendingSaves);
    await card('DSC_0014').click();
    assert.equal(await viewCount.textContent(), '1', 'a photo left behind follows its corrected details');
    await page.locator('#search').fill('iso:100 ');
    assert.equal(await viewCount.textContent(), '0', 'a new search uses them for every photo');

    await reopen();
    await page.locator('#search').fill('iso:100 OR DSC_000');
    await card('DSC_0010').click();
    await settle();
    // A plain click draws nothing new, so the corrected photo is still on screen and actions count it.
    await card('DSC_0007').click(); await card('DSC_0010').click({ modifiers: ['Shift'] });
    assert.deepEqual(await page.evaluate(() => selection().map(item => item.name)), ['DSC_0007.jpg', 'DSC_0008.jpg', 'DSC_0009.jpg', 'DSC_0010.jpg'], 'a range takes in every photo on screen');
    await card('DSC_0010').click(); await page.keyboard.press('x');
    await page.waitForFunction(() => document.querySelector('#count-reject').textContent === '1' && !state.pendingSaves);
    await card('DSC_0008').click({ modifiers: ['ControlOrMeta'] }); await card('DSC_0009').click();
    await card('DSC_0010').waitFor({ state: 'detached' }); // It leaves with the next drawing.
    await page.keyboard.press('Control+z');
    await page.waitForFunction(() => document.querySelector('#count-reject').textContent === '0');
    assert.equal(await page.evaluate(() => photo().name), 'DSC_0010.jpg', 'undo goes back to it');

    await reopen();
    await card('DSC_0012').click(); await page.keyboard.press('c');
    await settle();
    assert.deepEqual(await page.locator('.compare-photo img').evaluateAll(images => images.map(image => image.alt)), ['DSC_0012.jpg', 'DSC_0014.jpg'], 'compared photos stay side by side');
    await page.locator('#search').fill('');
    await page.locator('#grid-mode').click(); await page.locator('[data-filter=unreviewed]').click();
    await card('DSC_0004').click(); await card('DSC_0005').click({ modifiers: ['ControlOrMeta'] }); await card('DSC_0006').click({ modifiers: ['ControlOrMeta'] });
    await page.keyboard.press('c'); await page.keyboard.press('x');
    await page.waitForFunction(() => document.querySelector('#count-reject').textContent === '1' && !state.pendingSaves);
    assert.match(await viewCount.textContent(), / · 2 selected$/, 'when the current photo leaves the view, no other one joins the selection');
    await page.keyboard.press('Control+z');
    await page.waitForFunction(() => document.querySelector('#count-reject').textContent === '0');
    await page.locator('[data-filter=all]').click(); await page.locator('#review-mode').click();

    // A photo that ExifTool rejected has no details to offer while it is tried again.
    const answeredHeaders = headerRequests;
    holdExifTool = new Promise(resolve => { releaseExifTool = resolve; });
    await page.waitForFunction(() => document.querySelector('#analysis-pause').textContent === 'Retry analysis');
    await page.locator('#analysis-pause').click();
    await page.waitForFunction(() => !metadataIndex.done);
    await page.locator('#search').fill('iso:100');
    await settle();
    assert.deepEqual([headerRequests, await viewCount.textContent(), await status.textContent()], [answeredHeaders, '0', 'Metadata unavailable for 3 photos']);
    doubted = [];
    // On a slow drive ExifTool answers the first request already, and its answers are final.
    slowDrive = true; indexRequests = headerRequests = 0;
    await page.reload(); await page.evaluate(folder => window.loadTestFolder(folder), photos);
    await page.waitForFunction(() => metadataIndex.done);
    await page.locator('#search').fill('iso:100');
    assert.deepEqual([indexRequests - headerRequests, await viewCount.textContent(), await status.textContent()], [0, '0', 'Metadata unavailable for 3 photos']);
    slowDrive = false;
    await page.reload(); await page.evaluate(folder => window.loadTestFolder(folder), photos);
    await page.waitForFunction(() => metadataIndex.done);
    await page.locator('#metadata-filter-toggle').click();
    const panel = page.locator('#metadata-filters');
    await panel.locator('[name=camera]').selectOption('Studio A7');
    await panel.locator('[name=lens]').selectOption('Prime 50');
    await panel.locator('[name=orient]').selectOption('portrait');
    await panel.locator('[name=date]').selectOption('2026-11-03');
    await panel.locator('[name=keyword]').selectOption('dancers');
    await panel.locator('[name=isoMin]').fill('800');
    await panel.locator('[name=shutterMax]').fill('1/250');
    assert.equal(await page.locator('#photo-name').textContent(), 'DSC_0003.jpg');
    assert.equal(await page.locator('#view-count').textContent(), '1');
    const viewport = page.viewportSize();
    for (const width of [375, 1024]) {
      await page.setViewportSize({ width, height: 720 });
      assert.ok(await panel.evaluate(node => {
        const main = node.closest('main').getBoundingClientRect();
        return [...node.parentElement.querySelectorAll('input, button, select'), node].every(control => {
          const box = control.getBoundingClientRect();
          return !box.width || box.left >= main.left - 1 && box.right <= main.right + 1;
        });
      }), `Filter controls fit the photo column at ${width}px`);
    }
    await page.setViewportSize(viewport);
    await page.locator('#clear-metadata-filters').click();
    await page.locator('#view-title').click();
    await page.locator('[data-filter=unreviewed]').click();
    await page.locator('#search').fill('DSC_0003');
    await page.locator('#metadata-filter-toggle').click();
    await panel.locator('[name=orient]').selectOption('landscape');
    assert.equal(await page.locator('#view-count').textContent(), '0');
    await page.locator('#close-metadata-filters').click();
    assert.match(await page.locator('#no-matches-message').innerText(), /Unreviewed/);
    await page.getByRole('button', { name: 'Clear search', exact: true }).click();
    assert.equal(await page.locator('#search').inputValue(), '');
    assert.equal(await page.locator('#view-title').textContent(), 'Unreviewed');
    assert.equal(await page.locator('#filter-count').textContent(), '1');
    assert.ok(Number(await page.locator('#view-count').textContent()) > 0);
    await page.locator('#search').fill('DSC_0003');
    await page.getByRole('button',{name:'Remove Landscape filter'}).click();
    assert.equal(await page.locator('#view-count').textContent(), '1');
    await page.locator('#metadata-filter-toggle').click();
    await panel.locator('[name=camera]').selectOption('Studio A7');
    await page.locator('#clear-metadata-filters').click();
    assert.equal(await page.locator('#search').inputValue(), 'DSC_0003');
    assert.equal(await page.locator('#view-title').textContent(), 'Unreviewed');
    await page.locator('#close-metadata-filters').click();
    await page.locator('[data-filter=all]').click(); await page.locator('#search').fill('DSC_0003 OR DSC_0004');
    await page.locator('#view-title').click();
    await page.keyboard.press('5');
    await page.keyboard.press('p');
    await page.waitForFunction(() => document.querySelector('#count-pick').textContent === '1');
    assert.equal(await page.locator('#photo-name').textContent(), 'DSC_0004.jpg');
    assert.equal(await page.locator('#count-rated').textContent(), '1');
    await page.keyboard.press('Control+z');
    await page.waitForFunction(() => document.querySelector('#count-pick').textContent === '0');
    await page.keyboard.press('Control+Shift+z');
    await page.waitForFunction(() => document.querySelector('#count-pick').textContent === '1');
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('x');
    await page.waitForFunction(() => document.querySelector('#count-reject').textContent === '1');
    assert.equal(await page.locator('#photo-name').textContent(), 'DSC_0004.jpg', 'flagging the last match stays on it');
    await page.locator('#search').fill('DSC_0003');
    await page.locator('#iptc-editor summary').click();
    await page.getByRole('button', { name: 'Remove keyword dancers' }).waitFor({ timeout: 5000 });
    await page.locator('#iptc-editor summary').click();
    await page.locator('#search').fill('');
    await page.locator('#metadata-filter-toggle').click();
    const matching = async stars => { await panel.locator('[name=rating]').selectOption({ label: stars }); return page.locator('#view-count').textContent(); };
    assert.deepEqual([await matching('★★★ or more'), await matching('★★★ only'), await matching('No stars'), await matching('★★★★★')],
      ['1', '0', String(Number(await page.locator('#count-all').textContent()) - 1), '1']);
    await page.locator('#metadata').getByText('Studio A7').waitFor();
    assert.equal(await matching('★★★★ or more'), '1');
    await page.locator('#close-metadata-filters').click();
    assert.equal(await page.locator('#photo-name').textContent(), 'DSC_0003.jpg');
    assert.equal(await page.locator('#metadata-index-status').isVisible(), false, 'stars need no metadata, so photos without it are not mentioned');
    await page.locator('#view-title').click(); await page.keyboard.press('2');
    await page.locator('#no-matches:not([hidden])').waitFor();
    await page.keyboard.press('Control+z');
    await page.waitForFunction(() => document.querySelector('#view-count').textContent === '1');
    await page.getByRole('button', { name: 'Remove ★★★★ or more filter' }).click();
    assert.equal(await page.locator('#view-count').textContent(), await page.locator('#count-all').textContent());
    await page.locator('#view-title').click();
    await page.keyboard.press('Space');
    await page.waitForFunction(() => document.querySelector('#image-viewport').classList.contains('zoomed'));
    await page.keyboard.press('Space');
    await page.waitForFunction(() => !document.querySelector('#image-viewport').classList.contains('zoomed'));
    await page.keyboard.press('g');
    await page.locator('.grid-card').first().waitFor();
    const cardCount = await page.locator('.grid-card').count();
    assert.ok(cardCount < Number(await page.locator('#count-all').textContent()), 'Grid must virtualize its image elements');
    await page.screenshot({ path: path.join(screenshots, 'photocull-grid.png') });
    const cards = page.locator('.grid-card'), picksBefore = Number(await page.locator('#count-pick').textContent());
    await cards.nth(4).click(); await cards.nth(7).click({ modifiers: ['Shift'] });
    await page.waitForFunction(() => document.querySelectorAll('.grid-card.selected').length === 4);
    assert.match(await page.locator('#view-count').textContent(), /· 4 selected/);
    assert.equal(await page.locator('#detail-decision').textContent(), '4 photos selected');
    const selectedNames = await page.locator('.grid-card.selected').evaluateAll(cards => cards.map(card => card.getAttribute('aria-label')).sort());
    await page.locator('#export').click();
    assert.equal(await page.locator('#copy-source').inputValue(), 'selection');
    assert.deepEqual((await page.locator('#copy-photos .filename').allTextContents()).sort(), selectedNames);
    await page.locator('#copy-source').selectOption('picks');
    assert.equal(await page.locator('#copy-photos img').count(), 1);
    await page.locator('#copy-source').selectOption('selection');
    await page.locator('#copy-destination').click();
    await page.locator('#copy-xmp').uncheck();
    await page.locator('#copy-start').click();
    await page.waitForFunction(() => document.querySelector('#copy-status').textContent.includes('4 copied'));
    assert.deepEqual((await fs.readdir(copyFolder)).sort(), selectedNames);
    for (const name of selectedNames) assert.deepEqual(await fs.readFile(path.join(copyFolder, name)), await fs.readFile(path.join(photos, name)));
    assert.equal(Number(await page.locator('#count-pick').textContent()), picksBefore);
    await page.locator('#export-dialog .close-dialog').click();
    const focused = await page.locator('#photo-name').textContent();
    await page.locator('#export-menu-button').click();
    await page.locator('#contact-sheet').click();
    assert.equal(await page.locator('#sheet-count').innerText(), '4 photos → 1 page');
    await page.locator('#sheet-exif').check();
    await page.locator('#sheet-preview small').filter({ hasText: 'ISO 320' }).waitFor();
    const captionPx = await page.locator('#sheet-caption-sample small').first().evaluate(el => parseFloat(getComputedStyle(el).fontSize));
    assert.ok(captionPx >= 11, `Caption sample must stay readable (got ${captionPx}px)`);
    await page.locator('#sheet-rows').fill('10');
    const denseImgH = await page.locator('#sheet-preview img').first().evaluate(el => el.getBoundingClientRect().height);
    assert.ok(denseImgH > 0, `Dense 10-row thumbnails must stay visible (got ${denseImgH}px)`);
    await page.locator('#sheet-rows').fill('5');
    await page.locator('#sheet-exif').uncheck();
    assert.doesNotMatch(await page.locator('#sheet-preview').textContent(), /ISO 320/);
    await page.locator('#sheet-scope').selectOption('all');
    assert.match(await page.locator('#sheet-preview').textContent(), /★★★★★/);
    await page.locator('#sheet-scope').selectOption('selection');
    await page.locator('#sheet-columns').fill('1');
    await page.locator('#sheet-rows').fill('2');
    assert.equal(await page.locator('#sheet-count').innerText(), '4 photos → 2 pages');
    await page.locator('#sheet-scope').selectOption('picks');
    assert.equal(await page.locator('#sheet-count').innerText(), '1 photo → 1 page');
    assert.equal(await page.locator('#sheet-preview img').count(), 1);
    assert.match(await page.locator('#sheet-preview').textContent(), /●.*Pick/);
    await page.locator('#sheet-rating').uncheck();
    assert.doesNotMatch(await page.locator('#sheet-preview').textContent(), /●|Pick|★/);
    assert.equal(await page.locator('#sheet-save').isDisabled(), true);
    assert.match(await page.locator('#sheet-status').innerText(), /desktop/);
    await page.locator('#sheet-cancel').click();

    await page.locator('#start-slideshow').click();
    await page.locator('#slideshow[open] #slide-frame img').waitFor();
    await page.waitForFunction(() => !!document.fullscreenElement);
    const firstSlide = await page.locator('#slide-name').innerText();
    assert.equal(await page.locator('#slide-index').innerText(), '1 / 4');
    await page.keyboard.press('Space');
    assert.equal(await page.locator('#slide-play').innerText(), 'Play');
    await page.keyboard.press('Space');
    assert.equal(await page.locator('#slide-play').innerText(), 'Pause');
    await page.keyboard.press('Space');
    await page.locator('#slide-next').focus();
    await page.keyboard.press('Space');
    assert.equal(await page.locator('#slide-play').innerText(), 'Play');
    await page.waitForFunction(() => document.querySelector('#slide-index').textContent === '2 / 4');
    assert.notEqual(await page.locator('#slide-name').innerText(), firstSlide);
    await page.keyboard.press('ArrowLeft');
    await page.waitForFunction(name => document.querySelector('#slide-name').textContent === name, firstSlide);
    await page.locator('#slide-interval').selectOption('2');
    await page.locator('#slide-loop').check();
    await page.locator('#slide-captions').uncheck();
    assert.equal(await page.locator('#slide-caption').isVisible(), false);
    await page.keyboard.press('ArrowLeft');
    await page.waitForFunction(() => document.querySelector('#slide-index').textContent === '4 / 4');
    await page.locator('#slide-loop').uncheck();
    await page.locator('#slide-play').click();
    await page.waitForFunction(() => document.querySelector('#slide-status').textContent === 'End of slideshow');
    assert.equal(await page.locator('#slide-play').innerText(), 'Replay');
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('#slideshow').open && !document.fullscreenElement);
    assert.equal(await page.locator('#grid-mode').getAttribute('aria-pressed'), 'true');
    assert.equal(await page.locator('.grid-card.selected').count(), 4);
    assert.equal(await page.locator('#photo-name').textContent(), focused);
    await page.keyboard.press('p');
    await page.waitForFunction(n => Number(document.querySelector('#count-pick').textContent) === n, picksBefore + 4);
    assert.equal(await page.locator('#photo-name').textContent(), focused, 'batch decisions do not auto-advance');
    await page.keyboard.press('Control+z');
    await page.waitForFunction(n => Number(document.querySelector('#count-pick').textContent) === n, picksBefore);
    await page.waitForFunction(() => document.querySelectorAll('.grid-card.selected').length === 4);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => document.querySelectorAll('.grid-card.selected').length === 1);
    await cards.nth(4).click(); await page.keyboard.press('Shift+ArrowRight');
    await page.waitForFunction(() => document.querySelectorAll('.grid-card.selected').length === 2);
    await page.keyboard.press('Shift+ArrowLeft');
    await page.waitForFunction(() => document.querySelectorAll('.grid-card.selected').length === 1);
    await cards.nth(6).click({ modifiers: ['ControlOrMeta'] });
    await page.waitForFunction(() => document.querySelectorAll('.grid-card.selected').length === 2);
    await cards.nth(6).click({ modifiers: ['ControlOrMeta'] });
    await page.waitForFunction(() => document.querySelectorAll('.grid-card.selected').length === 1);
    const current = page.locator('.grid-card.current'), currentName = await current.getAttribute('aria-label');
    await current.click({ modifiers: ['ControlOrMeta'] });
    await page.waitForFunction(() => document.querySelectorAll('.grid-card.selected').length === 0);
    assert.equal(await page.locator('#photo-name').textContent(), currentName, 'unmarking the last photo preserves review focus');
    await page.locator('#export').click();
    await page.locator('#copy-source').selectOption('selection');
    assert.equal(await page.locator('#copy-photos li').count(), 0);
    assert.equal(await page.locator('#copy-start').isDisabled(), true);
    await page.locator('#export-dialog .close-dialog').click();
    await page.keyboard.press('Control+a');
    await page.locator('#export').click();
    assert.equal(await page.locator('#copy-photos li').count(), 12);
    const firstPage = await page.locator('#copy-photos .filename').allTextContents();
    await page.locator('#copy-next').click();
    assert.equal((await page.locator('#copy-photos .filename').allTextContents()).some(name => firstPage.includes(name)), false);
    await page.locator('#copy-previous').click();
    assert.deepEqual(await page.locator('#copy-photos .filename').allTextContents(), firstPage);
    await page.locator('#export-dialog .close-dialog').click();
    assert.match(await page.locator('#view-count').textContent(), new RegExp(`· ${await page.locator('#count-all').textContent()} selected`));
    await page.keyboard.press('Escape');
    const first = await cards.first().boundingBox();
    const secondRow = await cards.evaluateAll(nodes => {
      const first = nodes[0].getBoundingClientRect();
      const next = nodes.find(node => node.getBoundingClientRect().top > first.top + first.height);
      const box = next.getBoundingClientRect(); return { x: box.x, y: box.y, width: box.width, height: box.height };
    });
    await page.mouse.move(first.x + 10, first.y + 10); await page.mouse.down();
    await page.mouse.move(secondRow.x + secondRow.width / 2, secondRow.y + secondRow.height / 2, { steps: 10 });
    await page.mouse.up();
    const dragged = await page.locator('.grid-card.selected').count();
    assert.ok(dragged >= 2, 'a marquee across two rows marks multiple cards');
    assert.equal(await page.locator('.marquee').count(), 0);
    await page.keyboard.press('Delete');
    await page.waitForFunction(n => Number(document.querySelector('#count-trash').textContent) === n, dragged);
    await page.keyboard.press('Control+z');
    await page.waitForFunction(() => document.querySelector('#count-trash').textContent === '0');
    await page.keyboard.press('Delete');
    await page.waitForFunction(n => Number(document.querySelector('#count-trash').textContent) === n, dragged);
    await page.locator('[data-filter="trash"]').click(); await page.keyboard.press('Control+a');
    await page.keyboard.press('Delete');
    assert.equal(await page.locator('#delete-prompt-text').textContent(), `Permanently delete ${dragged} photos?`);
    await page.keyboard.press('Escape'); await page.keyboard.press('r');
    await page.waitForFunction(() => document.querySelector('#count-trash').textContent === '0');
    await page.locator('[data-filter="pick"]').click();
    await page.waitForFunction(() => document.querySelectorAll('.grid-card').length === 1);
    await page.keyboard.press('e');
    await page.waitForFunction(() => document.querySelector('#review-image').dataset.complete === 'yes');
    await page.keyboard.press('f');
    await page.waitForFunction(() => !!document.fullscreenElement);
    await page.keyboard.press('Control+k');
    await page.locator('#command-query').fill('play slideshow');
    await page.keyboard.press('Enter');
    await page.locator('#slideshow[open] #slide-frame img').waitFor();
    assert.equal(await page.locator('#slide-index').textContent(), '1 / 1');
    assert.equal(await page.locator('#slide-interval').inputValue(), '2');
    assert.equal(await page.locator('#slide-caption').isVisible(), false);
    await page.locator('#slide-exit').focus(); await page.keyboard.press('Space');
    await page.waitForFunction(() => !document.querySelector('#slideshow').open);
    assert.ok(await page.evaluate(() => !!document.fullscreenElement), 'prior fullscreen review is restored');
    await page.keyboard.press('Control+Enter');
    await page.locator('#slideshow[open] #slide-frame img').waitFor();
    await page.evaluate(() => document.exitFullscreen());
    await page.waitForFunction(() => !document.querySelector('#slideshow').open);
    assert.equal(await page.evaluate(() => !!document.fullscreenElement || document.body.classList.contains('fullscreen-review')), false);
    assert.equal(await page.locator('#fullscreen').getAttribute('aria-pressed'), 'false');
    await page.screenshot({ path: path.join(screenshots, 'photocull-review.png') });
    await page.locator('#settings-open').click();
    await page.locator('[data-settings-tab="metadata"]').click();
    await page.locator('#metadata-export summary').click();
    await page.locator('#export-xmp').click();
    await page.locator('#metadata-results:not([hidden])').waitFor();
    assert.match(await page.locator('#metadata-results').textContent(), /written/);
    assert.doesNotMatch(await page.locator('#metadata-results').textContent(), /Could not write/);
    // The preview cache reports its size and can be cleared from Settings.
    await page.locator('[data-settings-tab="general"]').click();
    await page.waitForFunction(() => /^Using \d/.test(document.querySelector('#preview-cache-usage').textContent));
    assert.equal(await page.locator('#preview-cache-limit').inputValue(), '2');
    await page.locator('#preview-cache-clear').click();
    await page.waitForFunction(() => /^Cleared \d/.test(document.querySelector('#preview-cache-usage').textContent));
    await page.locator('#settings-dialog .close-dialog').click();
    await page.evaluate(folder => window.loadTestFolder(folder), photos);
    assert.equal(await page.locator('#count-pick').textContent(), '1');
    assert.equal(await page.locator('#count-reject').textContent(), '1');
    // Deleting rejects: browser mode has no Trash, so only permanent delete is offered.
    const total = Number(await page.locator('#count-all').textContent());
    await page.locator('[data-filter=unreviewed]').click();
    const delayedReject = await page.locator('#photo-name').textContent();
    let releaseReject;
    const pendingReject = new Promise(resolve => { releaseReject = resolve; });
    const delaySave = async route => {
      if (route.request().postDataJSON()?.method === 'decide') await pendingReject;
      await route.fallback();
    };
    await page.route('**/rpc*', delaySave);
    try {
      await page.keyboard.press('x');
      await page.locator('[data-filter=reject]').click();
      await page.locator('#delete-rejects').click();
      assert.equal(await page.locator('#delete-title').innerText(), 'Delete 1 rejected photo');
    } finally { releaseReject(); }
    await page.waitForFunction(() => document.querySelector('#delete-rejects').textContent.includes('2 rejects'));
    await page.unroute('**/rpc*', delaySave);
    assert.match(await page.locator('#delete-status').textContent(), /Nothing was deleted/);
    assert.equal(await page.locator('#delete-confirm').isVisible(), false);
    await page.keyboard.press('Enter');
    assert.equal(await page.locator('#count-all').textContent(), String(total), 'a late save cannot add files to a confirmed deletion');
    await fs.access(path.join(photos, delayedReject));
    assert.equal(await page.locator('#delete-dialog').isVisible(), false);
    await page.locator('#search').fill(delayedReject);
    await page.locator('#delete-rejects').click();
    assert.match(await page.locator('#delete-scope').innerText(), /Includes 1 photo hidden by your filters/);
    await page.locator('#delete-cancel').click();
    await page.locator('#search').fill('');
    await page.locator('[data-filter=reject]').click();
    await page.keyboard.press('Control+z');
    await page.waitForFunction(() => document.querySelector('#count-reject').textContent === '1');
    await page.locator('[data-filter="reject"]').click();
    await page.locator('#delete-rejects:not([hidden])').waitFor();
    assert.match(await page.locator('#delete-rejects').textContent(), /Delete 1 reject$/);
    const rejected = await page.locator('#photo-name').textContent();
    await page.locator('#delete-rejects').click();
    assert.equal(await page.locator('#delete-mode-trash').isDisabled(), true);
    assert.equal(await page.locator('#delete-mode-permanent').isChecked(), true);
    await page.locator('#delete-confirm').click();
    await page.waitForFunction(() => document.querySelector('#count-reject').textContent === '0');
    assert.equal(await page.locator('#delete-dialog').isVisible(), false);
    assert.equal(Number(await page.locator('#count-all').textContent()), total - 1);
    await assert.rejects(fs.access(path.join(photos, rejected)), 'the rejected file is removed from disk');
    assert.equal(await page.locator('#delete-rejects').isVisible(), false);
    // Del moves a photo to PhotoCull's Trash without touching the disk; Ctrl+Z and R bring it back.
    const count = id => page.locator(`#count-${id}`).textContent();
    await page.locator('[data-filter="pick"]').click();
    const picked = await page.locator('#photo-name').textContent();
    await page.keyboard.press('Delete');
    await page.waitForFunction(() => document.querySelector('#count-trash').textContent === '1');
    assert.equal(await count('pick'), '0'); assert.equal(Number(await count('all')), total - 2);
    await fs.access(path.join(photos, picked));
    await page.keyboard.press('Control+z');
    await page.waitForFunction(() => document.querySelector('#count-trash').textContent === '0');
    assert.equal(await count('pick'), '1');
    await page.locator('[data-filter="pick"]').click(); await page.keyboard.press('Backspace');
    await page.waitForFunction(() => document.querySelector('#count-trash').textContent === '1');
    await page.locator('[data-filter="trash"]').click();
    assert.equal(await page.locator('#photo-name').textContent(), picked);
    await page.keyboard.press('r');
    await page.waitForFunction(() => document.querySelector('#count-trash').textContent === '0');
    assert.equal(await count('pick'), '1');
    // Shift+Del asks to delete permanently from any view; any other key cancels without acting.
    await page.locator('[data-filter="all"]').click();
    await page.keyboard.press('Shift+Delete');
    await page.locator('#delete-prompt:not([hidden])').waitFor();
    assert.match(await page.locator('#delete-prompt-text').textContent(), /^Permanently delete /);
    await page.keyboard.press('x');
    assert.equal(await page.locator('#delete-prompt').isVisible(), false);
    assert.equal(await count('reject'), '0', 'the cancelling key is not applied');
    // In the Trash view Del deletes for real (permanently in browser mode), after Enter.
    await page.locator('[data-filter="pick"]').click(); await page.keyboard.press('Delete');
    await page.waitForFunction(() => document.querySelector('#count-trash').textContent === '1');
    await page.locator('[data-filter="trash"]').click();
    await page.keyboard.press('Delete');
    await page.locator('#delete-prompt:not([hidden])').waitFor();
    assert.match(await page.locator('#delete-prompt-text').textContent(), new RegExp(`Permanently delete ${picked.replace('.', '\\.')}`));
    await page.screenshot({ path: path.join(screenshots, 'photocull-delete-prompt.png') });
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.querySelector('#count-trash').textContent === '0');
    await assert.rejects(fs.access(path.join(photos, picked)), 'the trashed file is removed from disk');
    assert.equal(Number(await count('all')), total - 2);
    indexRequests = 0;
    await page.evaluate(folder => window.loadTestFolder(folder), photos);
    assert.equal(Number(await page.locator('#count-all').textContent()), total - 2, 'deleted photos stay gone after reopening');
    await page.waitForFunction(() => metadataIndex.done && !culling.running);
    assert.ok(indexRequests > 0 && indexRequests < 10, `${indexRequests} requests index ${total - 2} known photos`);
    await page.locator('#grid-mode').click();
    await cards.first().click();
    await page.locator('#iptc-editor summary').click();
    const iptcTitle = page.locator('#iptc-form [name=title]');
    await iptcTitle.fill('Golden hour');
    await iptcTitle.press('End'); await iptcTitle.press('p');
    assert.equal(await count('pick'), '0', 'typing in the inspector does not flag a photo');
    await iptcTitle.press('Backspace'); await page.locator('#iptc-save').click();
    await page.waitForFunction(() => document.querySelector('#iptc-save').disabled && !document.querySelector('#iptc-form fieldset').disabled);
    await cards.nth(1).click({ modifiers: ['Shift'] });
    assert.equal(await iptcTitle.getAttribute('placeholder'), '(Mixed)');
    await page.locator('#iptc-keyword').fill('studio'); await page.locator('#iptc-keyword').press('Enter');
    await page.getByRole('button', { name: 'Remove keyword studio' }).waitFor();
    await page.locator('#metadata-filter-toggle').click();
    await page.locator('#metadata-filters [name=keyword]').selectOption('studio');
    assert.equal(await page.locator('#view-count').textContent(), '2');
    assert.equal(await page.locator('#filter-count').textContent(), '1');
    await page.locator('#close-metadata-filters').click();
    await page.locator('#search').fill('title:"golden hour" AND tag:studio OR tag:absent');
    assert.equal(await page.locator('#view-count').textContent(), '1');
    assert.equal(await iptcTitle.inputValue(), 'Golden hour');
    await page.getByRole('button', { name: 'Remove keyword studio' }).click();
    await page.locator('#no-matches:not([hidden])').waitFor();
    await page.locator('#reset-filter').click();
    assert.equal(await page.locator('#view-count').textContent(), '1', 'clearing search keeps the keyword filter');
    await page.getByRole('button', { name: 'Remove studio filter' }).click();
    await page.locator('#search').fill('DSC_0006 OR DSC_0007');
    await page.locator('#search').press('Enter');
    assert.equal(await page.locator('#photo-name').textContent(), 'DSC_0006.jpg');
    await page.keyboard.press('ArrowRight');
    assert.equal(await page.locator('#photo-name').textContent(), 'DSC_0007.jpg');
    await page.locator('#search').press('Escape');
    assert.equal(await page.locator('#search').inputValue(), '');
    await page.locator('#search').fill('nothing-matches-this');
    assert.equal(await page.locator('#no-matches').isVisible(), true);
    await page.locator('#reset-filter').click();
    assert.equal(await page.locator('#photo-name').textContent(), 'DSC_0007.jpg', 'a failed search keeps the current photo');
    const original = await page.locator('#photo-name').textContent();
    await page.evaluate(() => document.activeElement.blur());
    await page.keyboard.press('Control+a');
    const renamed = await page.evaluate(() => state.marked.size), reloads = new Set();
    assert.ok(renamed > 30);
    const countReload = request => { const url = new URL(request.url()); if (url.pathname.startsWith('/image/')) reloads.add(url.searchParams.get('v')); };
    page.on('request', countReload);
    await page.locator('#source-menu-button').click();
    await page.locator('#batch-rename').click();
    await page.locator('#rename-template').fill('UI-{filename}');
    await page.waitForFunction(() => !document.querySelector('#rename-apply').disabled);
    assert.match(await page.locator('#rename-rows').textContent(), /UI-/);
    await page.locator('#rename-apply').click();
    await page.locator('#toast button').waitFor();
    await fs.access(path.join(photos, 'UI-' + original));
    await page.locator('#toast button').click();
    await page.waitForFunction(name => document.querySelector('#photo-name').textContent === name, original);
    await fs.access(path.join(photos, original));
    page.off('request', countReload);
    assert.ok(reloads.size > 0 && reloads.size < renamed, `renaming ${renamed} photos and undoing it reloaded the previews ${reloads.size} times`);
    await page.keyboard.press('Escape');
    await page.locator('#image-export').click();
    await page.locator('#image-export-wm-enabled').check();
    await page.locator('#image-export-wm-text').fill('© Studio');
    await page.locator('#image-export-wm-anchor').selectOption('topLeft');
    await page.locator('#image-export-wm-scale').fill('50');
    const painted = await page.locator('#image-export-wm-preview').evaluate(canvas => {
      const ctx = canvas.getContext('2d');
      return ctx.getImageData(0, 0, canvas.width / 2, canvas.height / 2).data.some((v,i) => i % 4 === 0 && v > 100);
    });
    assert.ok(painted, 'preview places text in the selected corner');
    await page.locator('#image-export-wm-type').selectOption('image');
    assert.ok(await page.locator('#image-export-wm-pick').isDisabled());
    await page.locator('#image-export-close').click();
    await page.locator('#shortcuts').click();
    assert.equal(await page.locator('#help-dialog').isVisible(), true);
    assert.deepEqual(errors, []);
    const stats = await page.evaluate(() => window.photocull.stats());
    const report = { passed: true, imageCount: Number(await page.locator('#count-all').textContent()), renderedGridCards: cardCount,
      checks: ['contact sheet scope and pagination', 'slideshow playback and view restoration', 'Batch Rename preview, apply and undo', 'Watermark placement preview', 'RAW preview display', 'keyboard picks and ratings', 'auto advance', 'undo/redo', 'reject', '100% zoom toggle', 'virtual grid', 'shift-click and batch undo', 'keyboard range, toggle and select all', 'marquee selection', 'batch trash, restore and delete prompt', 'pick filter', 'XMP export', 'reopen persistence', 'delete rejects', 'trash, restore and undo', 'permanent delete prompt', 'metadata filter panel and boolean search', 'mixed IPTC and keyword edits', 'search empty state', 'shortcut help', 'preview cache usage and clear'], stats, errors };
    await page.keyboard.press('Escape');
    await page.route('**/rpc?*', route => {
      if (route.request().postDataJSON()?.method !== 'batch-rename-apply') return route.continue();
      return route.fulfill({ json: { ok: false, error: 'Recover the staged photo at .photocull-test/0',
        errorDetail: { code: 'RENAME_RECOVERY', sessionClosed: true } } });
    });
    await page.locator('#source-menu-button').click(); await page.locator('#batch-rename').click();
    await page.locator('#rename-template').fill('Closed-{filename}');
    await page.locator('#rename-apply').click();
    const recovery = page.getByRole('dialog', { name: 'Batch rename recovery' });
    await recovery.waitFor();
    assert.match(await recovery.innerText(), /photocull-test/);
    await recovery.getByText('Close', { exact: true }).click();
    await page.locator('#empty-open').waitFor();
    assert.equal(await page.evaluate(() => state.session), null);
    assert.equal(await page.locator('.grid-card,.film-card,#review-image[src]').count(), 0);
    await page.evaluate(folder => window.loadTestFolder(folder, false), photos);
    await page.waitForFunction(() => !!state.session?.items.length);
    await page.locator('[data-filter=unreviewed]').click();
    await page.keyboard.press('p');
    const remaining = await page.locator('#count-unreviewed').textContent();
    await page.keyboard.press('Control+a');
    await page.keyboard.press('x');
    await page.getByText('Review complete', { exact: true }).waitFor();
    const footer = page.locator('.statusbar');
    const undo = footer.getByRole('button', { name: 'Undo', exact: true });
    assert.ok(await undo.isVisible(), 'Undo remains available after the last visible photo leaves the view');
    await undo.click();
    await page.waitForFunction(count => document.querySelector('#count-unreviewed').textContent === count, remaining);
    await page.keyboard.press('e');
    const currentOnly = page.getByRole('button', { name: /Select only the current photo/ });
    assert.ok(await currentOnly.isVisible(), 'batch undo shows how many photos the next flag will affect');
    assert.ok((await currentOnly.textContent()).includes(remaining + ' selected'));
    const restoredName = await page.locator('#photo-name').textContent();
    await currentOnly.click();
    assert.equal(await page.locator('#photo-name').textContent(), restoredName);
    assert.equal(await page.locator('#view-count').textContent(), remaining);
    await footer.getByRole('button', { name: 'Redo', exact: true }).click();
    await page.getByText('Review complete', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Show 1 pick', exact: true }).click();
    assert.equal(await page.locator('#view-title').textContent(), 'Picks');
    assert.equal(await page.locator('#view-count').textContent(), '1');
    await page.locator('#search').fill('DSC_0025');
    await page.getByRole('button', { name: 'Search all photos', exact: true }).click();
    assert.equal(await page.locator('#view-title').textContent(), 'Photos');
    assert.equal(await page.locator('#search').inputValue(), 'DSC_0025');
    assert.equal(await page.locator('#view-count').textContent(), '1');
    await checkUnseenImages(page);
    const many = path.join(data, 'many'); await fs.mkdir(many);
    await manyPhotos(many);
    await checkLargeGrid(page, many, photos);
    assert.deepEqual(errors, []);
    report.checks.push('images that leave the page stop loading', 'large grids and grids behind dialogs load every card');
    report.checks.push('Batch rename recovery clears the workspace and allows reopening');
    await fs.writeFile(path.join(screenshots, 'ui-smoke.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
  } finally {
    if (app) await app.close();
    await fs.rm(data, { recursive: true, force: true });
  }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
