const test = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const L = require('../src/renderer/loupe.js');

test('previews are prepared five ahead in the direction of travel and one behind', () => {
  assert.deepEqual(L.prepareAhead(100, 10, 1), [11, 12, 13, 14, 15, 9]);
  assert.deepEqual(L.prepareAhead(100, 10, -1), [9, 8, 7, 6, 5, 11]);
  assert.deepEqual(L.prepareAhead(12, 9, 1), [10, 11, 8], 'stops at the end');
  assert.deepEqual(L.prepareAhead(12, 1, -1), [0, 2], 'stops at the start');
  assert.deepEqual(L.prepareAhead(1, 0, 1), []);
  assert.equal(1 + L.AHEAD + L.BEHIND <= 8, true, 'fits the backend focus limit with the current photo');
  assert.equal(L.travel(-1, 4, -1), -1, 'unknown previous photo keeps the direction');
  assert.equal(L.travel(5, 4, 1), -1); assert.equal(L.travel(4, 9, -1), 1); assert.equal(L.travel(4, 4, -1), -1);
});

test('held arrow keys: a photo left within 0.25 s defers expensive work by 0.12 s', () => {
  assert.equal(L.RAPID_MS, 250); assert.equal(L.SETTLE_MS, 120);
  assert.equal(L.isRapid(1000, 900), true); assert.equal(L.isRapid(1000, 750), false); assert.equal(L.isRapid(1000, -Infinity), false);
});

test('representations are scaled down, never up, and the best one stands in', () => {
  const thumb = { kind: 'thumb', width: 400, height: 267 }, preview = { kind: 'preview', width: 2560, height: 1707 }, full = { kind: 'full', width: 7008, height: 4672 };
  assert.equal(L.neededKind(1800), 'preview'); assert.equal(L.neededKind(2561), 'full');
  // A phone or tablet on a network: the smallest size that still has a pixel for every device pixel.
  for (const [edge, kind] of [[1146, 'preview1440'], [1440, 'preview1440'], [1441, 'preview2048'], [2048, 'preview2048'], [2049, 'preview'], [2560, 'preview'], [2561, 'full']]) assert.equal(L.neededKind(edge, null, 'fit', true), kind, `${edge} px`);
  assert.equal(L.neededKind(1300, null, 'ratio', true), 'preview', 'pinching does not collect every size on the way');
  // Fit (1800 device px): the preview is enough; a loaded full-size image is reused rather than replaced.
  assert.deepEqual(L.chooseRepresentation([thumb, preview], 1800, 7008), { show: preview, adequate: true });
  assert.deepEqual(L.chooseRepresentation([thumb, preview, full], 1800, 7008, full), { show: full, adequate: true });
  assert.deepEqual(L.chooseRepresentation([thumb, preview, full], 1800, 7008), { show: preview, adequate: true }, 'smallest adequate when nothing is shown');
  // 100% zoom (7008 px): the preview stands in until the full-size image arrives.
  assert.deepEqual(L.chooseRepresentation([thumb, preview], 7008, 7008), { show: preview, adequate: false });
  assert.deepEqual(L.chooseRepresentation([thumb, preview, full], 7008, 7008, preview), { show: full, adequate: true });
  assert.deepEqual(L.chooseRepresentation([thumb], 1800, 7008), { show: thumb, adequate: false });
  assert.deepEqual(L.chooseRepresentation([], 1800, 7008), { show: null, adequate: false });
  // A small photo's preview is its real size, so it is enough at any zoom.
  const small = { kind: 'preview', width: 1200, height: 800 };
  assert.equal(L.chooseRepresentation([small], 4800, 1200).adequate, true);
  // A RAW whose only embedded image is tiny: the loaded fit preview is the best there is.
  const tiny = { kind: 'preview', width: 160, height: 120 };
  assert.equal(L.chooseRepresentation([{ ...tiny, kind: 'thumb' }, tiny], 1000, 7008).show, tiny);
  assert.equal(L.chooseRepresentation([{ ...tiny, kind: 'thumb' }, tiny], 1000, 7008).adequate, true);
  assert.equal(L.chooseRepresentation([tiny], 7008, 7008, tiny, 'full').adequate, false, 'zooming still asks for the full-size image');
  const camera = { kind: 'large', width: 1616, height: 1080 };
  const raw = { raw: true };
  const fit = L.neededKind(3200, raw, 'fit'), zoom = L.neededKind(6000, raw, 'ratio');
  assert.equal(fit, 'large'); assert.equal(zoom, 'full');
  assert.deepEqual(L.chooseRepresentation([camera], 3200, 6000, camera, fit), { show: camera, adequate: true });
  assert.deepEqual(L.chooseRepresentation([camera], 6000, 6000, camera, zoom), { show: camera, adequate: false });
  assert.equal(L.chooseRepresentation([camera, full], 6000, 6000, camera, zoom).show, full);
});

test('"Camera preview" applies to embedded and companion JPEG pixels of RAWs only', () => {
  const embedded = { type: 'embedded', tag: 'JpgFromRaw', width: 7008, height: 4672, source: 'Embedded JpgFromRaw' };
  assert.equal(L.cameraPixels({ raw: true }, embedded), true);
  assert.equal(L.cameraPixels({ raw: true }, { type: 'companion' }), true);
  assert.equal(L.cameraPixels({ raw: true }, { type: 'rendered' }), false);
  assert.equal(L.cameraPixels({ raw: false }, { type: 'original' }), false);
  assert.equal(L.cameraPixels({ raw: true }, null), false);
  assert.match(L.cameraTooltip(embedded), /embedded in this RAW file \(JpgFromRaw, 7008 × 4672\)/);
  assert.match(L.cameraTooltip({ ...embedded, limited: true }), /enlarge/);
});

test('loupe keys do not collide with culling shortcuts', () => {
  const key = (key, extra = {}) => L.keyAction({ key, code: '', ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...extra });
  assert.equal(key('z'), 'toggle'); assert.equal(key('Z', { shiftKey: true }), 'toggle'); assert.equal(key(' '), 'space');
  assert.equal(key('=', { ctrlKey: true, code: 'Equal' }), 'zoom-in'); assert.equal(key('+', { metaKey: true }), 'zoom-in');
  assert.equal(key('-', { ctrlKey: true }), 'zoom-out'); assert.equal(key('0', { ctrlKey: true }), 'fit');
  assert.equal(key('ß', { ctrlKey: true, code: 'Minus' }), 'zoom-out', 'layout-independent physical keys');
  for (const k of ['p', 'x', 'u', 'g', 'e', 'f', 'b', 'i', 'r', '?', 'ArrowLeft', 'ArrowRight', 'Delete', 'Escape', 'Enter', ...'0123456789']) assert.equal(key(k), null, k);
  assert.equal(key('z', { ctrlKey: true }), null, 'Ctrl+Z stays undo');
  assert.equal(key('z', { ctrlKey: true, shiftKey: true }), null, 'Ctrl+Shift+Z stays redo');
  assert.equal(key('a', { ctrlKey: true }), null, 'Ctrl+A stays select all');
  assert.equal(key('0', { altKey: true }), null, 'Alt+0 stays clear colour');
  assert.equal(key('3', { altKey: true }), null);
  assert.equal(key('0', { ctrlKey: true, altKey: true }), null);
});

test('prefetches run in order, at most two at once, and obsolete ones are abandoned', () => {
  const images = [], loaded = [];
  const createImage = () => { const image = { removed: false, removeAttribute() { this.removed = true; } }; images.push(image); return image; };
  const prefetcher = new L.Prefetcher(2, job => loaded.push(job.key), createImage);
  const jobs = keys => keys.map(key => ({ key, url: `/${key}` }));
  prefetcher.set(jobs(['a', 'b', 'c', 'd']));
  assert.deepEqual(images.map(i => i.src), ['/a', '/b']);
  images[0].onload();
  assert.deepEqual(loaded, ['a']); assert.equal(images[2].src, '/c');
  // Moving on: b is no longer wanted and is abandoned; c continues; e is queued after c.
  prefetcher.set(jobs(['c', 'e']));
  assert.equal(images[1].removed, true); assert.equal(images[1].onload, null);
  assert.equal(images[3].src, '/e');
  images[2].onerror(); images[3].onload();
  assert.deepEqual(loaded, ['a', 'e']); assert.equal(prefetcher.active.size, 0);
});

// A 390 x 525 px stage at 3x, the photo area of an upright phone, with every image request recorded.
function review(t, { server = {}, touch = true, shapes, size = id => shapes[id] }) {
  const requests = [], flush = () => new Promise(resolve => setImmediate(resolve));
  const node = () => ({ dataset: {}, style: {}, hidden: false, children: [], clientWidth: 390, clientHeight: 525, attributes: {},
    classList: { toggle() {}, add() {}, remove() {}, contains: () => false }, addEventListener() {}, append() {}, replaceChildren() {}, blur() {},
    getAttribute(name) { return this.attributes[name] ?? null; }, setAttribute(name, value) { this.attributes[name] = value; }, removeAttribute(name) { delete this.attributes[name]; },
    set src(value) { this.attributes.src = value; }, get src() { return this.attributes.src; } });
  const { setTimeout: start } = globalThis; // Timers of abandoned downloads must not keep the test process open.
  const globals = { setTimeout: (...args) => { const timer = start(...args); timer.unref?.(); return timer; }, document: { createElement: node }, ResizeObserver: class { observe() {} disconnect() {} }, devicePixelRatio: 3, matchMedia: query => ({ matches: query.includes('coarse') ? touch : true }) };
  for (const [name, value] of Object.entries(globals)) { const had = Object.getOwnPropertyDescriptor(globalThis, name); Object.defineProperty(globalThis, name, { value, configurable: true, writable: true }); t.after(() => had ? Object.defineProperty(globalThis, name, had) : delete globalThis[name]); }
  const createImage = () => { const image = node(); return Object.defineProperty(image, 'src', { set(url) { image.attributes.src = url; const [, id, kind] = url.split(/[/?]/); requests.push({ id, kind, image }); } }); };
  const names = ['viewport', 'image', 'loading', 'error', 'retry', 'previewSource', 'previewStatus', 'cameraBadge', 'zoomFit', 'zoomFill', 'zoomPercent', 'zoomLevel'];
  const items = Object.keys(shapes).map(id => ({ id, name: id })), context = { session: { id: 's' }, items, mode: 'review', revision: 0 };
  const loupe = L.create({ api: { server, previewStatus: async (session, id) => ({ size: size(id) }) }, elements: Object.fromEntries(names.map(name => [name, node()])),
    imageUrl: (item, kind, extra = '') => `/${item.id}/${kind}?${extra}`, context: () => context, createImage });
  t.after(() => { loupe.prefetcher.set([]); clearTimeout(loupe.timer); });
  return { loupe, requests, context, turn(width, height) { Object.assign(loupe.view.viewport, { clientWidth: width, clientHeight: height }); loupe.refresh(); }, sizes: id => requests.filter(r => r.id === id && r.kind !== 'thumb').map(r => r.kind),
    async go(id, now) { const index = items.findIndex(item => item.id === id); loupe.select(items, index, now); loupe.show(items[index]); await flush(); },
    async arrive(id, kind) { const { image } = requests.findLast(r => r.id === id && r.kind === kind), size = shapes[id], edge = L.SCREEN_SIZES[kind] || { thumb: 400, full: 6000 }[kind] || 2560, scale = edge / Math.max(size.width, size.height);
      image.naturalWidth = size.width * scale; image.naturalHeight = size.height * scale; image.onload(); await flush(); },
    async fail(id, kind) { requests.findLast(r => r.id === id && r.kind === kind).image.onerror(); await flush(); } };
}
const landscape = { width: 6000, height: 4000 }, portrait = { width: 4000, height: 6000 };

test('a phone on a server loads each photo at the size its shape needs, now and ahead', async t => {
  const phone = review(t, { shapes: { a: landscape, b: portrait, c: landscape } });
  await phone.go('a'); await phone.arrive('a', 'preview1440');
  assert.deepEqual([phone.sizes('a'), phone.sizes('b').at(-1), phone.sizes('c')], [['preview1440'], 'preview2048', ['preview1440']]);
  // Turned on its side the photo is drawn larger: the first image stays up until a larger one arrives.
  phone.turn(844, 390); assert.deepEqual(phone.sizes('a'), ['preview1440', 'preview2048']); assert.equal(phone.loupe.el.image.dataset.complete, undefined);
  assert.equal(phone.loupe.shown.kind, 'preview1440');
  await phone.arrive('a', 'preview2048'); assert.equal(phone.loupe.shown.kind, 'preview2048'); phone.turn(390, 525);
  // Zooming asks for the full image, with the 2560 px preview standing in until it arrives.
  phone.loupe.toggle(null);
  assert.deepEqual(phone.sizes('a').slice(2), ['preview'], 'the full image does not slow down its stand-in');
  await phone.arrive('a', 'preview'); assert.equal(phone.loupe.shown.kind, 'preview'); assert.equal(phone.sizes('a').at(-1), 'full');
  for (const id of ['b', 'c']) assert.ok(!phone.sizes(id).includes('preview'), 'neighbors do not compete with the zoomed photo');
  await phone.arrive('a', 'full'); assert.equal(phone.loupe.shown.kind, 'full');
  assert.deepEqual([phone.sizes('b').at(-2), phone.sizes('b').at(-1)], ['full', 'preview'], 'zoom carries over, so the next photo is made ready for it');
});

test('the desktop app and a computer on a server keep the 2560 px preview', async t => {
  for (const where of [{ server: null }, { touch: false }]) {
    const desk = review(t, { ...where, shapes: { a: landscape, b: portrait } });
    await desk.go('a'); await desk.arrive('a', 'preview');
    assert.deepEqual([desk.sizes('a'), desk.sizes('b')], [['preview'], ['preview']], JSON.stringify(where));
    // Only a network makes the unfinished look-ahead worth keeping.
    await desk.go('b', 1000); assert.equal(desk.sizes('b').length, where.server === null ? 2 : 1, JSON.stringify(where));
    desk.loupe.toggle(null); assert.equal(desk.sizes('b').at(-1), 'full', JSON.stringify(where));
  }
  // Fit needs the full image on this wide stage, which a photo passed with a held key must not ask for.
  const wide = review(t, { server: null, shapes: { a: landscape, b: landscape }, size: () => null });
  wide.turn(1200, 800); await wide.go('a', 0); wide.loupe.select(wide.context.items, 1, performance.now()); wide.loupe.rapid = true; wide.loupe.show(wide.context.items[1]);
  const asked = wide.sizes('b').length; await wide.arrive('b', 'thumb'); assert.equal(wide.sizes('b').length, asked);
});

test('the size a phone needs now is on screen, loading or reported, however it came to need it', async t => {
  const zoomed = review(t, { shapes: { a: landscape } }), zoom = percent => zoomed.loupe.view.set({ mode: 'ratio', percent });
  await zoomed.go('a'); await zoomed.arrive('a', 'preview1440');
  zoom(20); assert.equal(zoomed.loupe.el.image.dataset.complete, 'yes', '1200 px drawn from 1440');
  zoom(33.3); assert.equal(zoomed.loupe.el.image.dataset.complete, undefined); assert.deepEqual(zoomed.sizes('a'), ['preview1440', 'preview']);
  zoom(20); assert.equal(zoomed.loupe.el.loading.hidden, true, 'back at a size that 1440 px covers'); zoom(33.3);
  await zoomed.arrive('a', 'preview'); assert.equal(zoomed.loupe.shown.kind, 'preview');

  const both = review(t, { shapes: { a: landscape } });
  await both.go('a'); both.loupe.toggle(null); await both.arrive('a', 'preview'); assert.equal(both.sizes('a').at(-1), 'full', 'not held back by the smaller size still loading');
  const early = review(t, { shapes: { a: landscape } });
  await early.go('a'); await early.arrive('a', 'thumb'); early.loupe.toggle(null);
  assert.deepEqual(early.sizes('a'), ['preview1440', 'preview'], 'zoomed before the first preview arrived');
  await early.fail('a', 'preview'); assert.equal(early.sizes('a').at(-1), 'full'); await early.fail('a', 'full'); assert.equal(early.loupe.el.retry.hidden, false);

  // The server does not know the size, so the thumbnail is the first to show that the photo is upright.
  for (const outcome of ['arrive', 'fail']) {
    const upright = review(t, { shapes: { a: portrait }, size: () => null });
    await upright.go('a'); await upright.arrive('a', 'thumb'); await upright[outcome]('a', 'preview1440');
    assert.deepEqual(upright.sizes('a'), ['preview1440', 'preview2048']);
    await upright.fail('a', 'preview2048'); assert.equal(upright.loupe.el.retry.hidden, false);
  }
});

test('while a zoomed photo loads on a phone, look-ahead neither grows nor starts over', async t => {
  const phone = review(t, { shapes: { a: landscape, b: landscape, c: landscape, d: landscape } });
  await phone.go('a', 0); await phone.arrive('a', 'preview1440'); phone.loupe.toggle(null);
  assert.deepEqual([...phone.loupe.prefetcher.active.keys()], ['b:preview1440', 'c:preview1440']);
  await phone.arrive('b', 'preview1440'); assert.deepEqual(phone.sizes('d'), []);
  await phone.arrive('a', 'preview'); await phone.arrive('a', 'full'); await phone.arrive('b', 'full'); await phone.arrive('b', 'preview');
  assert.deepEqual([...phone.loupe.prefetcher.active.keys()], ['c:preview', 'd:preview']);
  const running = phone.loupe.prefetcher.active.get('c:preview');
  phone.loupe.drop('b', 'full'); await phone.go('b', 1000);
  assert.equal(phone.loupe.prefetcher.active.get('c:preview'), running);

  const far = review(t, { shapes: Object.fromEntries([...'abcdefghijkl'].map(id => [id, landscape])) });
  await far.go('a', 0); await far.arrive('a', 'preview1440'); far.loupe.toggle(null); await far.go('l', 1000);
  assert.deepEqual([...far.loupe.prefetcher.active.keys()], [], 'neighbors of a photo far away');
  // A photo that cannot be shown does not keep its neighbors waiting.
  await far.fail('l', 'preview'); await far.fail('l', 'full'); assert.equal(far.loupe.el.retry.hidden, false);
  assert.deepEqual([...far.loupe.prefetcher.active.keys()], ['k:preview']);
});

test('zoomed on a phone, the full image follows its stand-in only while it is wanted', async t => {
  const phone = review(t, { shapes: { a: landscape } }), { loupe, context } = phone;
  await phone.go('a'); await phone.arrive('a', 'preview1440'); loupe.toggle(null);
  // Meanwhile the grid opens: nothing is loaded for a closed view, and coming back continues.
  context.mode = 'grid'; await phone.arrive('a', 'preview'); assert.deepEqual(phone.sizes('a'), ['preview1440', 'preview']);
  context.mode = 'review'; loupe.show(context.items[0]); assert.equal(phone.sizes('a').at(-1), 'full');

  const back = review(t, { shapes: { a: landscape } });
  await back.go('a'); await back.arrive('a', 'preview1440'); back.loupe.toggle(null); back.loupe.toggle(null); await back.arrive('a', 'preview');
  assert.deepEqual(back.sizes('a'), ['preview1440', 'preview'], 'zoomed back out');

  // A cached-only request is no sign that the image is on its way.
  const quick = review(t, { shapes: { a: landscape, b: landscape } });
  await quick.go('a', 0); quick.loupe.view.set({ mode: 'ratio', percent: 100 }); quick.loupe.prefetcher.set([]);
  quick.loupe.select(quick.context.items, 1, performance.now()); quick.loupe.rapid = true; quick.loupe.show(quick.context.items[1]);
  await delay(L.SETTLE_MS + 20);
  await quick.arrive('b', 'preview'); assert.deepEqual(quick.sizes('b').slice(-2), ['full', 'preview']);
  assert.equal([...quick.loupe.inflight].find(job => job.kind === 'full').wanted, true);
});

test('over a network, reaching a photo keeps its unfinished look-ahead download', async t => {
  const phone = review(t, { shapes: { a: landscape, b: landscape, c: landscape } });
  await phone.go('a', 0); await phone.arrive('a', 'preview1440');
  await phone.go('b', 1000);
  assert.deepEqual(phone.sizes('b'), ['preview1440'], 'not started again');
  await phone.arrive('b', 'preview1440');
  assert.equal(phone.loupe.el.image.dataset.complete, 'yes');
  // One that fails is asked for again, and only that failure is reported.
  await phone.go('c', 2000); await phone.fail('c', 'preview1440');
  assert.deepEqual(phone.sizes('c'), ['preview1440', 'preview1440']); assert.equal(phone.loupe.el.retry.hidden, true);
  await phone.fail('c', 'preview1440'); assert.equal(phone.loupe.el.retry.hidden, false);
});

test('over a network, a kept download that goes silent is replaced', async t => {
  const phone = review(t, { shapes: { a: landscape, b: landscape, c: landscape } });
  await phone.go('a', 0); await phone.arrive('a', 'preview1440');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  phone.loupe.select([{ id: 'a' }, { id: 'b' }], 1, 1000); phone.loupe.show({ id: 'b', name: 'b' });
  t.mock.timers.tick(L.STALL_MS - 1); assert.deepEqual(phone.sizes('b'), ['preview1440']);
  t.mock.timers.tick(1); assert.deepEqual(phone.sizes('b'), ['preview1440', 'preview1440']);
  t.mock.timers.tick(L.STALL_MS * 3); assert.equal(phone.sizes('b').length, 2, 'only once');
  // Nothing is replaced for a photo that is complete, or once another size is needed.
  phone.loupe.select(phone.context.items, 2, 90000); phone.loupe.show(phone.context.items[2]); phone.turn(844, 390);
  assert.deepEqual(phone.sizes('c'), ['preview1440', 'preview2048']); t.mock.timers.tick(L.STALL_MS); assert.deepEqual(phone.sizes('c'), ['preview1440', 'preview2048']);
  // A stand-in that goes silent does not hold back the full image, and neither is stopped.
  phone.loupe.toggle(null); assert.equal(phone.sizes('c').at(-1), 'preview');
  t.mock.timers.tick(L.STALL_MS); assert.equal(phone.sizes('c').at(-1), 'full'); t.mock.timers.tick(L.STALL_MS * 3); assert.equal(phone.sizes('c').length, 4);
  t.mock.timers.reset();
  await phone.arrive('c', 'full'); assert.equal(phone.loupe.el.image.dataset.complete, 'yes');
});

test('zoom levels are labelled compactly', () => {
  assert.equal(L.formatPercent(100), '100%'); assert.equal(L.formatPercent(33.3), '33.3%'); assert.equal(L.formatPercent(12.5), '12.5%');
  assert.equal(L.formatPercent(137.4), '137%'); assert.equal(L.formatPercent(27.71), '27.7%'); assert.equal(L.formatPercent(50.02), '50%'); assert.equal(L.formatPercent(0), '');
});
