// The single-photo view (review `E` and fullscreen `F`), modelled on
// Lightroom Classic's loupe:
//   - Fit, Fill and a chosen click-zoom ratio; percentages are of the photo's
//     real pixels (see image-view.js).
//   - Click zooms keeping the clicked point under the pointer (or centres it,
//     Settings → General → "Zoom clicked point to center"); a click on a
//     zoomed photo returns to Fit/Fill; a press that moves more than 4 px pans.
//   - Z / Space toggle; holding Space while zoomed is a temporary hand;
//     Ctrl/Cmd +/- step, Ctrl/Cmd 0 fits; Ctrl+wheel or pinch zooms around the
//     pointer; two-finger scroll pans.
//   - A navigator mini-map; zoom level and position carry over to the next photo.
// It also decides which representation to load: the thumbnail (400 px), the
// fit preview (2560 px, or a screen size on a phone or tablet) or the
// full-size image. Anything already loaded that is at least as large as the
// drawn size is reused (scaled down, never up), the best available one stands
// in while a larger one loads, fit previews are prepared ahead in the direction
// of travel, and while arrow keys are held the expensive request for each
// passing photo waits until it has been shown briefly.
(function (root) {
  const View = typeof module !== 'undefined' && module.exports ? require('./image-view.js') : root.PhotoCullView;
  // 1440 px covers a landscape photo on a phone; 2048 px a portrait photo on a tall phone, and most tablets.
  const SCREEN_SIZES = { preview1440: 1440, preview2048: 2048 };
  const PREVIEW_EDGE = 2560;
  const KIND_RANK = Object.fromEntries(['thumb', ...Object.keys(SCREEN_SIZES), 'preview', 'large', 'full'].map((kind, rank) => [kind, rank]));
  const TYPICAL_PHOTO = { width: 6000, height: 4000 };
  const AHEAD = 5, BEHIND = 1;
  const RAPID_MS = 250, SETTLE_MS = 120;
  const PREFETCH_LIMIT = 2;
  const STALL_MS = 30000;
  const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
  const longEdge = size => size ? Math.max(size.width || 0, size.height || 0) : 0;
  const cropSettings = settings => settings?.crop ? { crop: settings.crop, orientation: settings.orientation } : null;

  // Indices to prepare: the next `ahead` photos in the direction of travel,
  // then `behind` photos the other way, nearest first.
  function prepareAhead(count, index, direction = 1, ahead = AHEAD, behind = BEHIND) {
    const step = direction < 0 ? -1 : 1, result = [];
    for (let i = 1; i <= ahead; i++) { const n = index + step * i; if (n >= 0 && n < count) result.push(n); }
    for (let i = 1; i <= behind; i++) { const n = index - step * i; if (n >= 0 && n < count) result.push(n); }
    return result;
  }
  function travel(previous, index, direction = 1) {
    return previous < 0 || previous === index ? direction : index > previous ? 1 : -1;
  }
  // Leaving the previous photo within RAPID_MS means keys are being held or
  // tapped quickly.
  const isRapid = (now, lastChange, rapidMs = RAPID_MS) => now - lastChange < rapidMs;
  // Large displays and look-ahead can use the best camera JPEG without developing a RAW for zoom.
  // handheld: a phone or tablet on a network, where the smallest size that fills the screen arrives soonest.
  // A chosen ratio skips those, or a pinch would download every size it passes.
  function neededKind(edge, item, mode, handheld = false) {
    if (edge <= PREVIEW_EDGE) return handheld && mode !== 'ratio' && Object.keys(SCREEN_SIZES).find(kind => edge <= SCREEN_SIZES[kind]) || 'preview';
    return item?.raw && mode !== 'ratio' ? 'large' : 'full';
  }
  // Picks what to draw for `needed` device pixels on the long edge, where
  // `want` is the kind that would be requested for that size. A
  // representation is adequate if it is at least as large as the drawn size,
  // (practically) the photo's real size, or of the wanted kind or a larger one
  // (nothing bigger can be obtained for this zoom, e.g. a RAW whose only
  // embedded image is small). The current one is kept while adequate;
  // otherwise the smallest adequate one; otherwise the largest available
  // stands in.
  function chooseRepresentation(reps, needed, sourceEdge = 0, current = null, want = neededKind(needed)) {
    const adequate = rep => KIND_RANK[rep.kind] >= KIND_RANK[want] || longEdge(rep) >= needed - .5 || (sourceEdge > 0 && longEdge(rep) >= sourceEdge * .98);
    if (current && reps.includes(current) && adequate(current)) return { show: current, adequate: true };
    const fitting = reps.filter(adequate).sort((a, b) => longEdge(a) - longEdge(b));
    if (fitting.length) return { show: fitting[0], adequate: true };
    return { show: reps.reduce((best, rep) => !best || longEdge(rep) > longEdge(best) ? rep : best, null), adequate: false };
  }
  // True when the pixels on screen are the camera's own JPEG (embedded in the
  // RAW, or its companion file) rather than a development of the sensor data.
  const cameraPixels = (item, info) => !!item?.raw && !!info && (info.type === 'embedded' || info.type === 'companion');
  function cameraTooltip(info) {
    const size = info.width && info.height ? `, ${info.width} × ${info.height}` : '';
    const what = info.type === 'companion' ? `the JPEG your camera saved next to this RAW${size}` : `the JPEG preview your camera embedded in this RAW file (${info.tag || 'embedded'}${size})`;
    return `Showing ${what}, not a development of the RAW sensor data. Colour, contrast, sharpening and noise reduction are the camera's, so an editor's RAW conversion will look different.${info.limited ? ' It is smaller than the photo, so larger zoom levels enlarge it.' : ''}`;
  }
  function formatPercent(percent) {
    if (!(percent > 0)) return '';
    const rounded = Math.round(percent);
    return Math.abs(percent - rounded) < .05 || percent >= 100 ? `${rounded}%` : `${percent.toFixed(1)}%`;
  }
  // Maps a keydown to a loupe action, or null if the loupe does not use it.
  function keyAction(event) {
    return (typeof module !== 'undefined' && module.exports ? require('./commands.js') : root.PhotoCullCommands).loupeAction(event);
  }

  // The browser opens only a few connections, so an image nobody will see must not hold one.
  function stopLoading(image) {
    image.onload = image.onerror = null;
    if (!image.complete) image.removeAttribute('src');
  }

  // Loads low-priority images in order, at most `limit` at once (so prefetches
  // never occupy all of the browser's connections), and abandons those no
  // longer wanted.
  class Prefetcher {
    constructor(limit = PREFETCH_LIMIT, onLoad = () => {}, createImage = () => new Image()) {
      this.limit = limit; this.onLoad = onLoad; this.createImage = createImage;
      this.queue = []; this.active = new Map();
    }
    // Lets running downloads of these photos finish and starts no others.
    hold(ids) { this.set([...this.active.keys()].filter(key => ids.some(id => key.startsWith(`${id}:`))).map(key => ({ key }))); }
    // Hands over a download that is under way.
    take(key) { const image = this.active.get(key); this.active.delete(key); return image; }
    set(jobs) {
      const wanted = new Set(jobs.map(job => job.key));
      for (const [key, image] of this.active) {
        if (wanted.has(key)) continue;
        stopLoading(image); this.active.delete(key);
      }
      this.queue = jobs.filter(job => !this.active.has(job.key));
      this.pump();
    }
    pump() {
      while (this.active.size < this.limit && this.queue.length) {
        const job = this.queue.shift(), image = this.createImage();
        this.active.set(job.key, image);
        const done = ok => {
          if (this.active.get(job.key) !== image) return;
          this.active.delete(job.key);
          if (ok) this.onLoad(job, image);
          this.pump();
        };
        image.onload = () => done(true); image.onerror = () => done(false);
        image.src = job.url;
      }
    }
  }

  class Loupe {
    // elements: viewport, image, loading, error, retry, previewSource,
    //   previewStatus, cameraBadge, zoomFit, zoomFill, zoomPercent, zoomLevel,
    //   navigator, navigatorImage, navigatorView, navigatorPanel, navigatorDock,
    //   navigatorOverlay, navigatorZoom, inspector
    // imageUrl(item, kind, extraQuery); context() → { session, items, mode,
    //   revision, fullscreen }; settings() → { zoomClickCenter };
    // onLoaded(item) once the needed pixels are on screen;
    // onClickZoomChange(percent) when the user picks a click-zoom ratio;
    // onSwipe({ direction, armed, done }) for touch swipes (see image-view.js).
    constructor({ api, elements, imageUrl, context, settings = () => ({}), onLoaded = () => {}, onClickZoomChange = () => {}, onSwipe = null, createImage = () => new Image() }) {
      Object.assign(this, { api, el: elements, imageUrl, context, settings, onLoaded, onClickZoomChange, createImage });
      this.base = 'fit'; this.clickPercent = 100;
      this.item = null; this.shown = null; this.generation = 0; this.timer = null;
      this.reps = new Map(); this.dims = new Map(); this.dimRequests = new Set(); this.inflight = new Set(); this.retired = new Set();
      this.direction = 1; this.lastId = null; this.lastChange = -Infinity; this.rapid = false; this.ahead = [];
      this.space = null; this.navPointer = null;
      this.prefetcher = new Prefetcher(PREFETCH_LIMIT, (job, image) => this.prefetched(job, image), createImage);
      this.view = new View.ImageView(elements.viewport, elements.image, {
        onClick: event => this.click(event), onChange: () => this.changed(), onHandUse: () => { if (this.space) this.space.used = true; }, onSwipe });
      this.bindControls(); this.bindNavigator();
    }
    get zoomed() { return this.view.zoomed; }
    get remote() { return !!this.api.server; }
    get handheld() { return this.remote && matchMedia('(pointer: coarse)').matches; }
    // The representation kind the inspector should describe.
    kind() { return this.shown && this.shown.kind !== 'thumb' ? this.shown.kind : this.want(); }

    // Called whenever the current photo is (re)selected, in any view. Tracks
    // the direction of travel and whether keys are being held; returns the ids
    // to prepare, nearest first.
    select(items, index, now = performance.now()) {
      const item = items[index]; if (!item) return [];
      if (item.id !== this.lastId) {
        const previous = this.lastId === null ? -1 : items.findIndex(i => i.id === this.lastId);
        this.direction = travel(previous, index, this.direction);
        this.rapid = isRapid(now, this.lastChange);
        this.lastChange = now; this.lastId = item.id;
      }
      this.ahead = prepareAhead(items.length, index, this.direction).map(i => items[i].id);
      return this.ahead;
    }

    show(item) {
      const ctx = this.context(); if (!ctx.session || !item) return;
      const target = this.el.image;
      const changed = this.item?.id !== item.id || target.dataset.itemId !== item.id;
      if (changed) {
        this.clearSpeedPreview(false);
        this.abandon(item.id);
        this.item = item; this.shown = null; target.dataset.itemId = item.id;
        this.badge(null);
      }
      this.requestDims(ctx, item);
      this.updateSource();
      if (this.speedFrame) {
        if (this.shown !== this.speedFrame) this.display(item, this.speedFrame);
        this.renderControls(); this.renderNavigator();
        return;
      }
      const want = this.want(), stamp = `${ctx.session.id}:${item.id}:${want}:${ctx.revision}`;
      const settled = target.dataset.complete ? !this.handheld || this.choose(item).adequate
        : Number(target.dataset.generation) === this.generation && (!this.remote || this.underWay(item.id) || !this.el.retry.hidden);
      if (target.dataset.stamp === stamp && settled) { if (this.handheld) this.offer(item); this.renderControls(); this.renderNavigator(); return; }
      const generation = ++this.generation;
      target.dataset.generation = generation; target.dataset.stamp = stamp; delete target.dataset.complete;
      clearTimeout(this.timer); this.timer = null;
      target.alt = item.name;
      this.el.error.hidden = true; this.el.retry.hidden = true;
      if (changed) this.el.previewSource.textContent = item.raw ? 'Finding RAW preview…' : 'Original image';
      const choice = this.choose(item);
      if (choice.show) this.display(item, choice.show);
      else if (changed) { target.removeAttribute('src'); this.view.setVisible(false); }
      this.renderControls(); this.renderNavigator();
      if (choice.adequate) { this.complete(item); return; }
      this.el.loading.hidden = false;
      this.el.loading.textContent = want === 'full' ? 'Loading full image…' : 'Loading preview…';
      if (!choice.show && !this.has(item.id, 'thumb')) this.load(item, 'thumb');
      const fetch = () => {
        this.timer = null;
        if (generation !== this.generation || target.dataset.complete) return;
        this.load(item, this.standsIn('preview') && !this.hasAtLeast(item.id, 'preview') ? 'preview' : want);
      };
      // Held arrow keys: show what is cached at once, but only start
      // generating this photo's preview once it has stayed for SETTLE_MS.
      if (changed && this.rapid && performance.now() - this.lastChange < RAPID_MS) { this.load(item, want, '&cached=1', true); this.timer = setTimeout(fetch, SETTLE_MS); }
      else fetch();
      this.prepare(ctx, item);
    }
    // Whether the size this photo needs now, or its stand-in, is on its way.
    underWay(id) { return this.timer !== null || [...this.inflight].some(job => job.id === id && job.wanted && (job.kind === this.want() || this.standsIn(job.kind))); }
    // On a slow link the 2560 px preview brings detail long before the full image, so on a phone or tablet it goes first.
    standsIn(kind) { return this.handheld && kind === 'preview' && KIND_RANK[this.want()] > KIND_RANK.preview; }
    refresh() { if (this.item && this.context().mode === 'review') { this.show(this.item); this.offer(this.item); } }
    // Across a network, a look-ahead or cached-only download already under way is kept; if it fails, the photo is asked for again.
    load(item, kind, extra = '', probe = false) {
      const key = `${item.id}:${kind}${probe && !this.remote ? ':probe' : ''}`;
      for (const job of this.inflight) if (job.key === key) { job.wanted ||= !probe; return; }
      const revision=this.context().revision, session=this.context().session?.id;
      const ahead = this.remote && this.prefetcher.take(key), image = ahead || this.createImage();
      const job = { key, id: item.id, kind, image, tentative: probe || !!ahead, wanted: !probe };
      const url = ahead ? ahead.getAttribute('src') : this.imageUrl(item, kind, extra);
      const settle = () => { this.inflight.delete(job); clearTimeout(job.timer); };
      const awaited = () => this.item?.id === item.id && !this.el.image.dataset.complete && (this.want() === kind || this.standsIn(kind));
      this.inflight.add(job);
      image.onload = async () => {
        settle();
        // Decode before swapping so a large image never flashes blank.
        if (job.wanted && this.item?.id === item.id && image.decode) { try { await image.decode(); } catch { /* Shown undecoded. */ } }
        if(this.context().revision!==revision || this.context().session?.id!==session)return;
        this.store(item.id, { kind, url, width: image.naturalWidth, height: image.naturalHeight });
        this.offer(item);
        // The full image follows its stand-in, and a thumbnail can reveal a shape that needs another size.
        if (this.handheld && this.item?.id === item.id && !this.el.image.dataset.complete) this.refresh();
      };
      image.onerror = () => {
        settle();
        if (kind === 'thumb' || !awaited()) return;
        // Leaving Review ends the request; show() starts again.
        if (this.remote && this.context().mode !== 'review') return;
        if (job.tentative) { if (job.wanted) this.load(item, kind); }
        else if (this.standsIn(kind)) this.load(item, this.want());
        else this.failed(item);
      };
      // A connection can die without an error. Larger images may just be slow, and a preview stands in for them.
      if (this.remote && kind !== 'thumb' && KIND_RANK[kind] <= KIND_RANK.preview) job.timer = setTimeout(() => {
        if (!this.inflight.has(job) || !job.wanted || !awaited()) return;
        const review = this.context().mode === 'review';
        if (review && this.standsIn(kind)) { this.load(item, this.want()); return; }
        if (!job.tentative) return;
        this.inflight.delete(job); image.onload = image.onerror = null; image.removeAttribute?.('src');
        if (review) this.load(item, kind);
      }, STALL_MS);
      if (!ahead) image.src = url;
    }
    // Stops loading photos that are no longer shown (prefetching continues separately).
    abandon(id) {
      for (const job of this.inflight) {
        if (job.id === id) continue;
        stopLoading(job.image); this.inflight.delete(job);
      }
    }
    store(id, rep) {
      if (!this.reps.has(id)) this.reps.set(id, new Map());
      const reps = this.reps.get(id);
      if (!reps.has(rep.kind) && rep.width) reps.set(rep.kind, rep);
    }
    // Developed frames are object URLs the loupe owns; one still on screen is released once other pixels replace it.
    release(rep) {
      if (!rep?.owned) return;
      if (this.el.image.getAttribute('src') === rep.url) this.retired.add(rep.url); else URL.revokeObjectURL(rep.url);
    }
    drop(id, kind = null) {
      const reps = this.reps.get(id); if (!reps) return;
      for (const [k, rep] of reps) if (!kind || k === kind) { this.release(rep); reps.delete(k); }
      if (!reps.size) this.reps.delete(id);
    }
    dropAll() { for (const id of [...this.reps.keys()]) this.drop(id); }
    // Nothing else may follow a reset, so released frames leave the screen with it.
    flushRetired() {
      for (const url of this.retired) { if (this.el.image.getAttribute('src') === url) this.el.image.removeAttribute('src'); URL.revokeObjectURL(url); }
      this.retired.clear();
    }
    speedPreview(id, { url, width, height, wb, settings }) {
      if (this.item?.id !== id) return false;
      this.release(this.speedFrame);
      this.speedFrame = { kind:'preview', url, width, height, wb, cropSettings: cropSettings(settings), source:this.sourceFor(this.item), owned:true, info:{ type:'developed' } };
      this.display(this.item, this.speedFrame);
      if (!this.el.image.dataset.complete) this.complete(this.item);
      return true;
    }
    clearSpeedPreview(restore = true) {
      if (!this.speedFrame) return;
      this.release(this.speedFrame); this.speedFrame = null; this.shown = null;
      this.el.image.dataset.stamp = '';
      if (restore && this.item) this.show(this.item);
    }
    // A developed frame replaces the camera preview as this photo's preview-size rendition.
    develop(item, { url, width, height, wb, stamp, settings }) {
      if (this.item?.id !== item.id) return false;
      this.drop(item.id, 'preview');
      this.store(item.id, { kind: 'preview', url, width, height, wb, cropSettings: cropSettings(settings), owned: true, info: { type: 'developed', stamp } });
      if (!this.speedFrame) this.display(item, this.reps.get(item.id).get('preview'));
      return true;
    }
    // Forgets a developed frame; returns true when the photo on screen needs showing again.
    undevelop(id) {
      if (this.reps.get(id)?.get('preview')?.info?.type !== 'developed') return false;
      this.drop(id, 'preview');
      if (this.item?.id !== id) return false;
      if (this.speedFrame) return false;
      this.shown = null; this.el.image.dataset.stamp = ''; this.el.previewSource.textContent = 'Finding RAW preview…'; this.badge(null);
      return true;
    }
    developedStamp(id) { const rep = this.reps.get(id)?.get('preview'); return rep?.info?.type === 'developed' ? rep.info.stamp : null; }
    has(id, kind) { return !!this.reps.get(id)?.has(kind); }
    showsDeveloped(id) { return this.item?.id === id && this.shown?.info?.type === 'developed'; }
    hasAtLeast(id, kind) { return this.repList(id).some(rep => KIND_RANK[rep.kind] >= KIND_RANK[kind]); }
    repList(id) { return [...(this.reps.get(id)?.values() ?? [])]; }
    choose(item) { return chooseRepresentation(this.repList(item.id), this.neededEdge(), this.sourceEdge(item), this.shown, this.want()); }
    offer(item) {
      if (this.item?.id !== item.id || this.speedFrame) return;
      this.updateSource();
      const choice = this.choose(item);
      if (choice.show && choice.show !== this.shown) this.display(item, choice.show);
      if (choice.adequate && !this.el.image.dataset.complete) this.complete(item);
    }
    display(item, rep) {
      this.shown = rep;
      if (this.el.image.getAttribute('src') !== rep.url) this.el.image.src = rep.url;
      for (const url of this.retired) if (url !== rep.url) { URL.revokeObjectURL(url); this.retired.delete(url); }
      this.el.image.dataset.kind = rep.kind;
      this.updateSource(); this.view.setVisible(true);
      if (rep.info?.type === 'developed') this.el.previewSource.textContent = 'Developed RAW';
      if (rep.info) this.badge(rep.info, item);
      else if (item.raw && rep.kind !== 'thumb' && !rep.asked) { rep.asked = true; void this.status(item, rep.kind, false, false); }
      this.renderNavigator();
    }
    complete(item) {
      this.el.image.dataset.complete = 'yes';
      this.el.loading.hidden = true; this.el.previewStatus.textContent = '';
      clearTimeout(this.timer); this.timer = null;
      this.onLoaded(item);
      void this.status(item, this.kind());
      this.prepare(this.context(), item);
    }
    failed(item) {
      this.el.loading.hidden = true; this.el.retry.hidden = false;
      if (this.shown) this.el.previewStatus.textContent = 'Larger preview unavailable';
      else { this.el.error.hidden = false; this.el.error.textContent = 'Preview unavailable'; }
      void this.status(item, this.want(), true);
      if (this.handheld) this.prepare(this.context(), item);
    }
    // Reuses the backend's description of a representation for the source
    // chip, the inspector and the "Camera preview" badge.
    async status(item, kind, failed = false, describe = true) {
      const ctx = this.context(), session = ctx.session?.id, revision = ctx.revision;
      try {
        const status = await this.api.previewStatus(session, item.id, kind, !!ctx.original);
        if (this.item?.id !== item.id || this.context().revision !== revision) return;
        if (failed) {
          if (this.shown) this.el.previewStatus.textContent = status.error ? `Larger preview unavailable · ${status.error}` : 'Larger preview unavailable';
          else this.el.error.textContent = status.error || 'Preview unavailable';
          return;
        }
        const info = status.info; if (!info) return;
        const rep = this.reps.get(item.id)?.get(kind), shown = this.shown;
        if (rep && rep.info?.type !== 'developed') rep.info = info;
        // Only a description of the rendition on screen may change the stage chip and badge.
        if (shown && (shown.info?.type === 'developed' || shown.info?.type === 'test' || rep && rep !== shown)) return;
        if (rep && rep === shown) this.badge(info, item);
        if (!describe) return;
        this.el.previewSource.textContent = `${info.source}${info.cached ? ' · cached' : ''}`;
        if (info.limited) this.el.previewStatus.textContent = 'Limited resolution';
        this.el.retry.hidden = !info.renderError;
        if (info.renderError) this.el.previewStatus.textContent = 'Using smaller preview · RAW render failed';
      } catch { /* The session may have changed during navigation. */ }
    }
    badge(info, item = this.item) {
      const badge = this.el.cameraBadge; if (!badge) return;
      const camera = cameraPixels(item, info);
      badge.hidden = !camera;
      if (camera) { badge.title = cameraTooltip(info); badge.setAttribute('aria-label', `Camera preview. ${badge.title}`); }
    }
    // Real photo size from the backend (preview-status reports it), for this
    // photo and the next one, unless a loaded full-size image is larger (some
    // RAW renders include a few extra edge pixels).
    requestDims(ctx, item, ids = [item.id, this.ahead[0]]) {
      const session = ctx.session.id;
      for (const id of ids) {
        if (!id || this.dims.has(id) || this.dimRequests.has(id)) continue;
        if (this.handheld && id !== item.id && this.dimRequests.size >= PREFETCH_LIMIT) break;
        this.dimRequests.add(id);
        this.api.previewStatus(session, id, 'preview', !!ctx.original).then(status => {
          this.dimRequests.delete(id);
          if (this.context().session?.id !== session || this.context().revision !== ctx.revision) return;
          this.dims.set(id, status?.size?.width && status.size.height ? status.size : null);
          if (this.item?.id === id) this.refresh();
          else if (this.handheld && this.item) this.prepare(this.context(), this.item);
        }, () => this.dimRequests.delete(id));
      }
    }
    sourceFor(item) {
      const known = this.dims.get(item.id), reps = this.repList(item.id);
      const full = reps.find(rep => rep.kind === 'full') || reps.find(rep => rep.kind === 'large');
      if (full && (!known || longEdge(full) > longEdge(known))) return { size: full, exact: true };
      if (known) return { size: known, exact: true };
      if (this.item?.id === item.id && this.speedFrame?.source) return this.speedFrame.source;
      const largest = reps.reduce((best, rep) => !best || longEdge(rep) > longEdge(best) ? rep : best, null);
      return largest ? { size: largest, exact: false } : null;
    }
    sourceEdge(item) { const source = this.sourceFor(item); return source?.exact ? longEdge(source.size) : 0; }
    updateSource() { const source = this.item && this.sourceFor(this.item); this.view.setSource(source?.size ?? null, source?.exact ?? false); }
    neededEdge() { return longEdge(this.view.box()) * this.view.dpr(); }
    want() {
      if (!this.view.source && this.view.zoomed) return 'full';
      if (!this.view.source && this.handheld) return this.fitKind(this.item);
      return neededKind(this.neededEdge(), this.item, this.view.zoom.mode, this.handheld);
    }
    // The preview for a photo that is not drawn yet, at Fit.
    fitKind(item) {
      if (!this.handheld) return 'preview';
      const known = this.dims.get(item?.id), size = known || TYPICAL_PHOTO, dpr = this.view.dpr();
      const edge = longEdge(size) * View.fitScale(size, this.view.size(), dpr, !!known) * dpr;
      return neededKind(Math.min(edge, PREVIEW_EDGE), item, 'fit', true);
    }

    // Prepares fit-size previews ahead in the direction of travel, at low priority.
    prepare(ctx, item) {
      const items = ctx.items || [], index = items.findIndex(i => i.id === item.id);
      if (index < 0 || ctx.mode !== 'review') { this.prefetcher.set([]); return; }
      const order = prepareAhead(items.length, index, this.direction).map(i => items[i]);
      // Zoom carries over to the next photo, but larger neighbors must not slow down the image being zoomed.
      if (this.handheld && this.zoomed && !this.el.image.dataset.complete && this.el.retry.hidden) { this.prefetcher.hold(order.map(i => i.id)); return; }
      const jobs = [];
      if (KIND_RANK[this.want()] > KIND_RANK.preview && this.el.image.dataset.complete && order[0]) {
        jobs.push({ item: order[0], kind: order[0].raw ? 'large' : 'full' });
      }
      if (this.handheld) this.requestDims(ctx, item, order.map(i => i.id));
      for (const neighbor of order) jobs.push({ item: neighbor, kind: this.zoomed ? 'preview' : this.fitKind(neighbor) });
      this.prefetcher.set(jobs.filter(job => !this.hasAtLeast(job.item.id, job.kind))
        .map((job, rank) => ({ ...job, key: `${job.item.id}:${job.kind}`, url: this.imageUrl(job.item, job.kind, `&prefetch=${rank + 1}`) })));
      const keep = new Set([item.id, ...order.map(i => i.id)]);
      for (const id of [...this.reps.keys()]) if (!keep.has(id)) this.drop(id);
    }
    prefetched(job, image) {
      this.store(job.item.id, { kind: job.kind, url: job.url, width: image.naturalWidth, height: image.naturalHeight });
      if (this.item?.id === job.item.id) this.offer(this.item);
    }

    click({ position, inside }) {
      if (this.view.zoom.mode === 'ratio') { this.toggle(null); return; }
      if (inside) this.zoomToRatio(this.clickPercent, position);
    }
    // Fit/Fill ↔ click zoom. anchor: viewport position to zoom around (the
    // pointer); without it the last zoomed position is used.
    toggle(anchor) {
      if (this.view.zoom.mode === 'ratio') this.view.set({ mode: this.base, percent: this.view.zoom.percent }, { animate: true });
      else this.zoomToRatio(this.clickPercent, anchor);
    }
    zoomToRatio(percent, anchor) {
      const zoom = { mode: 'ratio', percent };
      if (anchor && this.settings()?.zoomClickCenter && this.view.source) this.view.set(zoom, { centerOn: View.pointInImage(anchor, this.view.box()), animate: true });
      else if (anchor) this.view.set(zoom, { anchor, animate: true });
      else if (this.view.zoomed) this.view.set(zoom, { anchor: this.viewCenter(), animate: true });
      else this.view.set(zoom, { animate: true });
    }
    zoomIn() { if (!this.view.zoomed) this.zoomToRatio(this.clickPercent, null); }
    setMode(mode) { this.base = mode; this.view.set({ mode, percent: this.view.zoom.percent }, { animate: true }); }
    fit() { this.setMode('fit'); }
    step(direction) {
      const next = View.stepPercent(this.view.percent(), direction, this.view.fitPercent());
      if (next === null) { if (this.view.zoomed) this.fit(); return; }
      this.view.set({ mode: 'ratio', percent: next }, { anchor: this.viewCenter(), animate: true });
    }
    viewCenter() { const size = this.view.size(); return { x: size.width / 2, y: size.height / 2 }; }
    setClickPercent(percent, select = true) {
      this.clickPercent = percent;
      const menu = this.el.zoomPercent;
      if (![...menu.options].some(option => Number(option.value) === percent)) {
        const option = document.createElement('option'); option.value = String(percent); option.textContent = formatPercent(percent); menu.append(option);
      }
      if (select) menu.value = [...menu.options].find(option => Number(option.value) === percent).value;
    }

    // Returns true if the loupe handled the key.
    handleKey(event, action = keyAction(event)) { if (!action) return false;
      event.preventDefault();
      if (action === 'zoom-in') this.step(1);
      else if (action === 'zoom-out') this.step(-1);
      else if (action === 'fit') this.fit();
      else if (event.repeat) return true;
      else if (action === 'toggle') this.toggle(this.view.anchor());
      else if (action === 'space') {
        // Zoomed: Space is a temporary hand until released; a release without
        // dragging toggles back. At Fit it zooms at once.
        if (this.view.zoom.mode === 'ratio' && this.view.pannable()) { this.space = { used: false }; this.view.setHand(true); }
        else { this.space = { used: true }; this.toggle(this.view.anchor()); }
      }
      return true;
    }
    handleKeyUp(event) {
      if (event.key !== ' ' || !this.space) return false;
      const space = this.space; this.cancelHand();
      if (!space.used) this.toggle(null);
      return true;
    }
    cancelHand() { this.space = null; this.view.setHand(false); }

    bindControls() {
      const el = this.el;
      el.zoomFit.onclick = () => { el.zoomFit.blur(); this.fit(); };
      el.zoomFill.onclick = () => { el.zoomFill.blur(); this.setMode('fill'); };
      el.zoomPercent.onchange = () => {
        const percent = Number(el.zoomPercent.value); el.zoomPercent.blur();
        this.setClickPercent(percent); this.zoomToRatio(percent, null); this.onClickZoomChange(percent);
      };
      el.viewport.addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); this.toggle(null); } });
    }
    bindNavigator() {
      const nav = this.el.navigator; if (!nav) return;
      nav.addEventListener('pointerdown', event => {
        if (event.button !== 0 || !this.view.source) return;
        event.preventDefault(); nav.setPointerCapture(event.pointerId); this.navPointer = event.pointerId;
        this.navigate(this.navPoint(event), true);
      });
      nav.addEventListener('pointermove', event => { if (this.navPointer === event.pointerId) this.navigate(this.navPoint(event), false); });
      const end = event => { if (this.navPointer === event.pointerId) this.navPointer = null; };
      nav.addEventListener('pointerup', end); nav.addEventListener('pointercancel', end); nav.addEventListener('lostpointercapture', end);
    }
    navRect() {
      const nav = this.el.navigator, source = this.view.source, width = nav.clientWidth, height = nav.clientHeight;
      if (!source || !width || !height) return null;
      const scale = Math.min(width / source.width, height / source.height), w = source.width * scale, h = source.height * scale;
      return { left: (width - w) / 2, top: (height - h) / 2, width: w, height: h };
    }
    navPoint(event) {
      const rect = this.navRect(), bounds = this.el.navigator.getBoundingClientRect();
      if (!rect) return { x: .5, y: .5 };
      return { x: clamp((event.clientX - bounds.left - rect.left) / rect.width, 0, 1), y: clamp((event.clientY - bounds.top - rect.top) / rect.height, 0, 1) };
    }
    // Lightroom's Navigator: at Fit a click zooms there; when zoomed, click or
    // drag moves the view.
    navigate(point, start) {
      if (!this.view.zoomed) { if (start) this.view.set({ mode: 'ratio', percent: this.clickPercent }, { centerOn: point, animate: true }); return; }
      this.view.set(this.view.zoom, { centerOn: point, animate: start });
    }
    docked() { const inspector = this.el.inspector; return !!inspector && !this.context().fullscreen && inspector.offsetParent !== null; }
    renderNavigator() {
      const el = this.el; if (!el.navigator) return;
      const active = this.context().mode === 'review' && !!this.item, docked = this.docked();
      const host = docked ? el.navigatorDock : el.navigatorOverlay;
      if (el.navigator.parentElement !== host) host.append(el.navigator);
      el.navigatorPanel.hidden = !(active && docked);
      el.navigatorOverlay.hidden = !(active && !docked && this.view.zoomed);
      if (!active) { stopLoading(el.navigatorImage); return; }
      const url = this.view.proof?.image.src || this.imageUrl(this.item, 'thumb');
      if (el.navigatorImage.getAttribute('src') !== url) el.navigatorImage.src = url;
      const rect = this.navRect(); if (!rect) return;
      const px = value => `${value}px`, visible = View.visibleRect(this.view.box(), this.view.size());
      Object.assign(el.navigatorImage.style, { left: px(rect.left), top: px(rect.top), width: px(rect.width), height: px(rect.height) });
      Object.assign(el.navigatorView.style, { left: px(rect.left + visible.x * rect.width), top: px(rect.top + visible.y * rect.height),
        width: px(visible.width * rect.width), height: px(visible.height * rect.height) });
      el.navigator.classList.toggle('zoomed', this.view.zoomed);
    }
    renderControls() {
      const el = this.el, view = this.view, mode = view.zoom.mode, percent = view.source ? view.percent() : 0;
      el.zoomFit.setAttribute('aria-pressed', String(mode === 'fit'));
      el.zoomFill.setAttribute('aria-pressed', String(mode === 'fill'));
      el.zoomLevel.textContent = formatPercent(percent);
      el.zoomLevel.title = percent ? `Showing ${formatPercent(percent)} of the ${view.proof ? 'proof pixels' : "photo's real pixels"}` : '';
      el.viewport.setAttribute('aria-label', view.zoomed ? `${formatPercent(percent) || 'Zoomed'} · drag to pan, click to fit` : 'Click to zoom');
      if (el.navigatorZoom) el.navigatorZoom.textContent = mode === 'fit' ? `Fit ${formatPercent(percent)}` : mode === 'fill' ? `Fill ${formatPercent(percent)}` : formatPercent(percent);
    }
    changed() {
      this.renderControls(); this.renderNavigator();
      // The drawn size decides which representation is needed.
      if (!this.view.proof && this.item && this.context().mode === 'review') this.show(this.item);
    }
    showProof(frame) { this.view.setProof(frame); this.renderControls(); this.renderNavigator(); }
    layout() { this.view.apply(); this.renderNavigator(); }
    // A new folder: back to Fit and forget everything loaded.
    reset() {
      this.prefetcher.set([]); this.abandon(null); clearTimeout(this.timer);
      this.clearSpeedPreview(false);
      this.dropAll(); this.flushRetired(); this.dims.clear(); this.item = null; this.shown = null; this.lastId = null; this.lastChange = -Infinity; this.direction = 1;
      this.base = 'fit'; this.cancelHand(); this.el.image.dataset.stamp = ''; delete this.el.image.dataset.itemId;
      this.view.reset();
    }
    // Previews were regenerated (retry, RAW rendering change): reload, keeping
    // the current pixels on screen until replacements arrive.
    invalidate() { this.abandon(null); this.generation++; clearTimeout(this.timer); this.prefetcher.set([]); this.dims.clear(); this.dimRequests.clear(); this.dropAll(); this.shown = null; this.el.image.dataset.stamp = ''; }
    // The stage is empty or covered by another view; show() loads again.
    clear() { this.abandon(null); this.prefetcher.set([]); clearTimeout(this.timer); this.generation++; this.el.image.dataset.stamp = ''; this.renderNavigator(); }
  }

  const api = { AHEAD, BEHIND, RAPID_MS, SETTLE_MS, STALL_MS, PREVIEW_EDGE, SCREEN_SIZES, prepareAhead, travel, isRapid, neededKind, chooseRepresentation, cameraPixels, cameraTooltip,
    formatPercent, keyAction, stopLoading, Prefetcher, Loupe, create: options => new Loupe(options) };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.PhotoCullLoupe = api;
})(globalThis);
