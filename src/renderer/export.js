// Finished-image export. The pure option mapping is shared with Node's validation/tests.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.PhotoCullExport = api;
})(typeof window === 'object' ? window : globalThis, function () {
  const FORMATS = {
    jpeg: { label: 'JPEG', extension: 'jpg', depths: [8], quality: true },
    jxl: { label: 'JPEG XL', extension: 'jxl', depths: [8, 16], quality: true },
    tiff: { label: 'TIFF', extension: 'tif', depths: [16, 8, 32] },
    png: { label: 'PNG', extension: 'png', depths: [8, 16] },
    avif: { label: 'AVIF · slow', extension: 'avif', depths: [8, 10], quality: true },
    webp: { label: 'WebP', extension: 'webp', depths: [8], quality: true },
  };
  const SPACES = { srgb: 'sRGB', displayP3: 'Display P3', adobeRgb: 'Adobe RGB', proPhoto: 'ProPhoto RGB', rec2020: 'Rec. 2020' };
  const ICC_MAX_BYTES = 15 * 1024 * 1024;
  const ICC_INTENTS = ['relativeColorimetric', 'perceptual'];
  function supportsProfile(format, depth, lossless) {
    return format === 'jpeg' || format === 'png' || format === 'tiff' && depth !== 32 || format === 'jxl' && lossless;
  }
  function profileOptions(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Choose an ICC profile.');
    const { path, description, size, sha256 } = value;
    if (typeof path !== 'string' || path.length > 4096 || !/\.(icc|icm)$/i.test(path) || /[\x00-\x1f]/.test(path) ||
        !(/^[a-z]:[\\/]/i.test(path) || path.startsWith('/') || path.startsWith('\\\\')) ||
        typeof description !== 'string' || !description.trim() || [...description].length > 256 || /[\x00-\x1f]/.test(description) ||
        !Number.isInteger(size) || size < 132 || size > ICC_MAX_BYTES || typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)) {
      throw new Error('Invalid ICC profile selection. Choose the profile again.');
    }
    return { path, description, size, sha256, intent: choice(value.intent, ICC_INTENTS, 'relativeColorimetric', 'rendering intent') };
  }

  const MODES = { none: 'No resizing', longEdge: 'Long edge', shortEdge: 'Short edge', width: 'Width', height: 'Height', widthHeight: 'Width & height', dimensions: 'Dimensions', megapixels: 'Megapixels', percent: 'Percent' };
  const PRESETS = [
    { id: 'web-jpeg', builtin: true, name: 'Web 2048 px JPEG', options: { format: 'jpeg', quality: 85, colorSpace: 'srgb', sharpen: 'screen', resize: { mode: 'longEdge', value: 2048, height: 2048, dontEnlarge: true } } },
    { id: 'full-jpeg', builtin: true, name: 'Full-size JPEG', options: { format: 'jpeg', quality: 92, colorSpace: 'srgb' } },
    { id: 'jpeg-xl', builtin: true, name: 'JPEG XL', options: { format: 'jxl', quality: 90, colorSpace: 'srgb' } },
    { id: 'archive-tiff', builtin: true, name: '16-bit TIFF archive', options: { format: 'tiff', bitDepth: 16, colorSpace: 'srgb', tiffCompression: 'none' } },
  ];
  function choice(value, allowed, fallback, label) {
    value = value ?? fallback;
    if (!allowed.includes(value)) throw new Error(`Invalid ${label}.`);
    return value;
  }
  function number(value, fallback, min, max, label, integer = true) {
    const n = Number(value ?? fallback);
    if (!Number.isFinite(n) || n < min || n > max || integer && !Number.isInteger(n)) throw new Error(`${label} must be ${min}–${max}.`);
    return n;
  }
  const ANCHORS = { topLeft: 'Top left', topCenter: 'Top center', topRight: 'Top right', centerLeft: 'Center left',
    center: 'Center', centerRight: 'Center right', bottomLeft: 'Bottom left', bottomCenter: 'Bottom center', bottomRight: 'Bottom right' };
  function watermark(input = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input) ||
        input.enabled !== undefined && typeof input.enabled !== 'boolean') throw new Error('Invalid watermark settings.');
    const type = choice(input.type, ['text', 'image'], 'text', 'watermark type'), text = input.text ?? '', imagePath = input.imagePath ?? '';
    if (typeof text !== 'string' || [...text].length > 200) throw new Error('Use up to 200 characters of watermark text.');
    if (typeof imagePath !== 'string' || imagePath.length > 4096 || imagePath && (!/\.png$/i.test(imagePath) || /[\x00-\x1f]/.test(imagePath))) throw new Error('Choose a PNG watermark.');
    if (input.enabled && (type === 'text' ? !text.trim() : !imagePath)) throw new Error(type === 'text' ? 'Enter watermark text.' : 'Choose a PNG watermark.');
    return { enabled: input.enabled === true, type, text, imagePath, anchor: choice(input.anchor, Object.keys(ANCHORS), 'bottomRight', 'watermark anchor'),
      opacity: number(input.opacity, 65, 5, 100, 'Watermark opacity'), scale: number(input.scale, 12, 2, 50, 'Watermark scale'),
      padding: number(input.padding, 4, 0, 20, 'Watermark padding') };
  }

  function textImage(text, widthLimit) {
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    ctx.font = '96px sans-serif';
    const metrics = ctx.measureText(text);
    const width = Math.max(1, metrics.actualBoundingBoxLeft + metrics.actualBoundingBoxRight + 4);
    const height = Math.max(1, metrics.actualBoundingBoxAscent + metrics.actualBoundingBoxDescent + 4);
    const factor = Math.min(widthLimit / width, 1024 / height);
    canvas.width = Math.ceil(width * factor);
    canvas.height = Math.ceil(height * factor);
    ctx.scale(factor, factor); ctx.font = '96px sans-serif'; ctx.fillStyle = 'white';
    ctx.fillText(text, 2 + metrics.actualBoundingBoxLeft, 2 + metrics.actualBoundingBoxAscent);
    return canvas;
  }
  async function encoderOptions(o) {
    if (!o.watermark.enabled || o.watermark.type !== 'text') return o;
    const png = await new Promise(resolve => textImage(o.watermark.text, 4096).toBlob(resolve, 'image/png'));
    if (!png) throw new Error('Could not rasterize watermark text.');
    const textPng = Array.from(new Uint8Array(await png.arrayBuffer()));
    return { ...o, watermark: { ...o.watermark, textPng } };
  }
  const countRows = rows => ({
    exported: rows.filter(r => r.status === 'exported').length,
    skipped: rows.filter(r => r.status === 'exists' || r.status === 'cancelled').length,
    failed: rows.filter(r => r.status === 'failed').length,
  });
  const summaryText = ({ exported, skipped, failed }) => `${exported} exported · ${skipped} skipped · ${failed} failed`;
  function options(input = {}) {
    const format = choice(input.format, Object.keys(FORMATS), 'jpeg', 'format'), spec = FORMATS[format];
    const result = { format, quality: spec.quality ? number(input.quality, 90, 1, 100, 'Quality') : 90,
      bitDepth: number(input.bitDepth, spec.depths[0], 8, 32, 'Bit depth'),
      colorSpace: choice(input.colorSpace, [...Object.keys(SPACES), 'custom'], 'srgb', 'color space'),
      ppi: number(input.ppi, 240, 1, 65535, 'Resolution'),
      watermark: watermark(input.watermark), resize: null, sharpen: choice(input.sharpen, ['none', 'screen', 'matte', 'glossy'], 'none', 'sharpening'),
      sharpenAmount: choice(input.sharpenAmount, ['low', 'standard', 'high'], 'standard', 'sharpen amount'),
      metadata: choice(input.metadata, ['all', 'allExceptCamera', 'copyright', 'none'], 'all', 'metadata policy'),
      removeLocation: input.removeLocation === true, limitKb: null,
      webpLossless: format === 'webp' && input.webpLossless === true,
      avifSpeed: choice(input.avifSpeed, ['faster', 'balanced', 'smaller'], 'faster', 'AVIF speed'),
      jxlLossless: format === 'jxl' && input.jxlLossless === true,
      jxlEffort: format === 'jxl' ? choice(input.jxlEffort, ['fast', 'normal'], 'normal', 'JPEG XL effort') : 'normal',
      jxlProgressive: format === 'jxl' && input.jxlProgressive === true,
      tiffCompression: format === 'tiff' ? ({ none: 'None', deflate: 'Deflate' })[choice(input.tiffCompression?.toLowerCase(), ['none', 'deflate'], 'none', 'TIFF compression')] : 'None' };
    if (!spec.depths.includes(result.bitDepth)) throw new Error(`Invalid bit depth for ${spec.label}.`);
    if (format === 'avif') result.colorSpace = 'srgb';
    if (result.colorSpace === 'custom') {
      if (!supportsProfile(format, result.bitDepth, result.jxlLossless)) {
        throw new Error('Use JPEG, PNG, 8- or 16-bit TIFF, or lossless JPEG XL to use an ICC profile.');
      }
      result.iccProfile = profileOptions(input.iccProfile);
    }
    // The lossy JXL encoder cannot declare Adobe RGB/ProPhoto; match Lightcraft's effective_space.
    if (format === 'jxl' && !result.jxlLossless && ['adobeRgb', 'proPhoto'].includes(result.colorSpace)) result.colorSpace = 'rec2020';
    if (format === 'jpeg' && input.limitKb != null && input.limitKb !== '') result.limitKb = number(input.limitKb, null, 1, 4294967295, 'File size (KB)');
    if (input.resize && input.resize.mode !== 'none') {
      const r = input.resize;
      result.resize = { mode: choice(r.mode, Object.keys(MODES).filter(k => k !== 'none'), 'longEdge', 'resize mode'),
        value: number(r.value, 2048, 0.01, 65535, 'Size', false), height: number(r.height, 2048, 1, 65535, 'Height'), dontEnlarge: r.dontEnlarge !== false };
    }
    return result;
  }

  function proofRequest({ session, id, saved, settings = saved?.settings, edited, preset, metadata, view, dpr, requestId }) {
    const screenEdge = Math.min(4096, Math.max(1, Math.ceil(Math.max(view.width, view.height) * dpr)));
    return {
      session, id, settings: settings || {}, edited: !!(edited && saved?.edited && saved.tiff),
      options: options(preset.options), metadataOverrides: metadata ?? null, screenEdge, requestId,
    };
  }

  function proofBadge(preset, options, { width, height, capped }) {
    const space = options.iccProfile?.description || SPACES[options.colorSpace];
    return `Proof: ${preset.name} · ${space} · ${width}×${height}${capped ? ' · Proof at screen size' : ''}`;
  }

  const opt = (value, label) => { const node = document.createElement('option'); node.value = value; node.textContent = label; return node; };

  function createProof({ api, settings, review, develop }) {
    const slots = { review, develop };
    let enabled = false, presetId = 'web-jpeg', input, active, frame, key, target, timer, work;
    let requestId = Date.now() * 1000;
    let choices = '';
    const setStatus = message => {
      if (!active) return;
      active.badge.textContent = message;
      active.badge.classList.toggle('chip', !!message);
    };
    const clear = () => {
      clearTimeout(timer); timer = null;
      if (work && !work.cancelled) {
        work.cancelled = true;
        if (work.native) void api.proofCancel(work.id).catch(() => {});
      }
      setStatus('');
      if (frame) {
        active.stage.classList.remove('showing-proof');
        active.show(null);
        URL.revokeObjectURL(frame.image.src); frame = null;
      }
    };
    const toggle = () => { if (input?.item) { enabled = !enabled; sync(input); } };
    for (const [name, slot] of Object.entries(slots)) {
      slot.button = document.createElement('button'); slot.button.type = 'button';
      slot.button.id = `${name}-proof`; slot.button.textContent = 'Proof';
      slot.button.className = name === 'review' ? 'chip' : 'button quiet';
      slot.button.setAttribute('aria-pressed', 'false'); slot.button.onclick = toggle;
      slot.select = document.createElement('select'); slot.select.id = `${name}-proof-preset`;
      slot.select.className = 'chip proof-preset'; slot.select.hidden = true;
      slot.select.setAttribute('aria-label', 'Proof export preset');
      slot.select.onchange = () => { presetId = slot.select.value; sync(input); };
      slot.badge = document.createElement('p'); slot.badge.id = `${name}-proof-status`;
      slot.badge.className = 'proof-status'; slot.badge.setAttribute('role', 'status');
      slot.toolbar.prepend(slot.button, slot.select); slot.stage.append(slot.badge);
    }

    function sync(next) {
      input = next;
      const slot = slots[next?.slot];
      const presets = settings().exportPresets || PRESETS;
      const preset = presets.find(p => p.id === presetId) ?? presets[0];
      presetId = preset?.id ?? '';
      const list = JSON.stringify(presets.map(p => [p.id, p.name]));
      for (const surface of Object.values(slots)) {
        if (list !== choices) surface.select.replaceChildren(...presets.map(p => opt(p.id, p.name)));
        surface.select.value = presetId;
        surface.button.hidden = slot !== surface;
        surface.button.disabled = !next?.item || !preset;
        surface.button.setAttribute('aria-pressed', String(enabled));
        surface.select.hidden = !enabled || surface.button.hidden || surface.button.disabled;
      }
      choices = list;
      const metadata = settings().metadata;
      const nextKey = enabled && next?.item && preset
        ? JSON.stringify([next.slot, next.session, next.item.id, next.revision, next.settings, next.edited, preset, metadata]) : null;
      if (key === nextKey) return;
      clear();
      active = slot; key = nextKey;
      target = key ? { next, preset, metadata } : null;
      if (!key) return;
      setStatus('Preparing proof…');
      timer = setTimeout(() => {
        timer = null;
        if (!work) void render(target);
      }, 180);
    }

    async function render(expected) {
      const { next, preset, metadata } = expected;
      const job = work = { id: ++requestId };
      const current = () => target === expected;
      let url;
      try {
        const { session, item, settings, edited } = next;
        const saved = (item.raw && settings === undefined) || edited ? await api.developGet(session, item.id) : null;
        if (!current()) return;
        const request = proofRequest({ session, id: item.id, saved, settings, edited, preset, metadata,
          view: active.stage.getBoundingClientRect(), dpr: active.view.dpr(), requestId: job.id });
        request.options = await encoderOptions(request.options);
        if (!current()) return;
        job.native = true;
        const result = await api.proofRender(request);
        job.native = false;
        if (!current()) return;
        const image = new Image();
        image.alt = `Export proof of ${item.name}`; image.draggable = false; image.className = 'proof-image';
        url = URL.createObjectURL(result.blob); image.src = url;
        try { await image.decode(); }
        catch { throw new Error('This webview could not display the exported image. Try a JPEG or PNG preset.'); }
        if (!current()) return;
        frame = { ...result, image }; url = null;
        active.stage.classList.add('showing-proof');
        active.show(frame);
        setStatus(proofBadge(preset, request.options, frame));
      } catch (error) {
        if (current()) setStatus(`Proof unavailable. ${error.message || String(error)}`);
      } finally {
        if (url) URL.revokeObjectURL(url);
        work = null;
        if (target && target !== expected && !timer) void render(target);
      }
    }
    window.addEventListener('pagehide', () => sync(null));
    sync(null);
    return { sync, toggle, available: () => !!input?.item };
  }

  function init({ api, state, selection, buildNaming, readNaming, toast, updateItems }) {
    const $ = id => document.getElementById('image-export-' + id), dialog = $('dialog');
    let destination = '', running = false, cancelRequested = false, nativeRunning = false;
    let lastUsed, previewGeneration = 0, snapshot = [], session, batchProgress, batchDestination, awaitingBatchStart = false;
    const singleControls = dialog.querySelectorAll('[data-single-export]');
    const setChoices = (id, values) => $(id).replaceChildren(...Object.entries(values).map(([v, label]) => opt(v, label)));
    setChoices('format', Object.fromEntries(Object.entries(FORMATS).map(([v, spec]) => [v, spec.label])));
    setChoices('resize', MODES);
    let installedProfiles = [], space = 'srgb', profile, profileRequest, profileError = '', profileListRequest;
    const profileSupported = () => supportsProfile($('format').value, Number($('depth').value), $('lossless').checked);
    function spaceChoices() {
      const select = $('space'), choices = Object.entries(SPACES).map(([v, name]) => opt(v, name));
      let value = space;
      if (installedProfiles.length) {
        const group = document.createElement('optgroup');
        group.label = 'Installed profiles';
        const descriptions = new Map();
        for (const { description } of installedProfiles) descriptions.set(description, (descriptions.get(description) || 0) + 1);
        for (const [index, entry] of installedProfiles.entries()) {
          const label = descriptions.get(entry.description) > 1 ? `${entry.description} (${entry.path})` : entry.description;
          const option = opt(`icc-${index}`, label);
          option.title = entry.path;
          if (space === 'custom' && entry.path === profile.path && entry.description === profile.description) value = option.value;
          group.append(option);
        }
        choices.push(group);
      }
      if (value === 'custom') {
        const option = opt(value, profile.description);
        option.title = profile.path;
        choices.push(option);
      }
      if (api.desktop) choices.push(opt('choose-icc', 'Choose profile file…'));
      select.replaceChildren(...choices);
      select.value = value;
    }
    spaceChoices();
    $('space').onchange = async () => {
      const wanted = $('space').value;
      profileError = '';
      if (Object.hasOwn(SPACES, wanted)) {
        space = wanted;
        refresh();
        return;
      }
      const browse = wanted === 'choose-icc';
      const entry = wanted.startsWith('icc-') ? installedProfiles[Number(wanted.slice(4))] : null;
      if ((!browse && !entry) || !profileSupported()) return;
      const request = profileRequest = {};
      const restoreFocus = document.activeElement === $('space');
      spaceChoices();
      refresh();
      try {
        const chosen = browse ? await api.pickExportProfile() : await api.readExportProfile(entry.path);
        if (chosen && profileRequest === request && dialog.open && profileSupported()) {
          profile = profileOptions(chosen);
          space = 'custom';
          $('icc-intent').value = profile.intent;
          spaceChoices();
        }
      } catch (error) {
        if (profileRequest === request) profileError = error.message || String(error);
      } finally {
        if (profileRequest === request) {
          profileRequest = null;
          refresh();
          if (restoreFocus && dialog.open && (document.activeElement === document.body || document.activeElement === dialog)) $('space').focus();
        }
      }
    };
    setChoices('wm-anchor', ANCHORS);
    let imagePath = '', logoRequest, logo, logoError = '', logoLoading = false, lastText, lettering, sizeRequest;
    function resetLogo() {
      logoRequest = null; logo?.close(); logo = null; logoError = ''; logoLoading = false;
    }
    function sizePreview(items) {
      const item = items.find(i => i.id === state.selected) || items[0];
      const original = $('source').value === 'raw';
      const session = state.session?.id;
      if (sizeRequest && sizeRequest.item === item && sizeRequest.session === session && sizeRequest.original === original) return;
      const request = sizeRequest = { item, session, original };
      const canvas = $('wm-preview');
      canvas.width = canvas.height = 480;
      if (item) api.previewStatus(session, item.id, 'preview', original).then(async ({ size }) => {
        if (sizeRequest !== request) return;
        if (!size && item.raw) {
          const preview = new Image();
          preview.src = api.imageUrl(session, item.id, 'preview', `&original=${Number(original)}&cr=${item.contentRev || 0}&d=${item.developRevision || 0}`);
          await preview.decode();
          size = { width: preview.naturalWidth, height: preview.naturalHeight };
        }
        if (sizeRequest !== request || !(size?.width > 0 && size.height > 0)) return;
        const factor = 600 / Math.max(size.width, size.height);
        canvas.width = Math.max(1, Math.round(size.width * factor));
        canvas.height = Math.max(1, Math.round(size.height * factor));
        refresh();
      }).catch(() => {});
    }
    function readMark() {
      return watermark({ enabled: $('wm-enabled').checked, type: $('wm-type').value, text: $('wm-text').value, imagePath,
        anchor: $('wm-anchor').value, opacity: $('wm-opacity').value, scale: $('wm-scale').value, padding: $('wm-padding').value });
    }
    async function loadLogo(path) {
      if (logoRequest?.path !== path) resetLogo();
      const request = logoRequest = { path };
      logoLoading = true;
      refresh();
      let ok = false;
      try {
        const data = await api.watermarkPreview(path);
        const bitmap = await createImageBitmap(new Blob([new Uint8Array(data)], { type: 'image/png' }));
        if (logoRequest !== request) { bitmap.close(); return false; }
        logo?.close(); logo = bitmap; logoError = ''; ok = true;
      } catch (error) {
        if (logoRequest !== request) return false;
        logo?.close(); logo = null; logoError = error.message || String(error);
      } finally {
        if (logoRequest === request) { logoLoading = false; refresh(); }
      }
      return ok;
    }
    function drawMark(items) {
      const enabled = $('wm-enabled').checked, image = $('wm-type').value === 'image';
      $('wm-controls').hidden = !enabled;
      $('wm-text-row').hidden = image; $('wm-image-row').hidden = !image;
      $('wm-pick').disabled = running || !api.desktop;
      $('wm-file').textContent = imagePath.split(/[\\/]/).pop() || (api.desktop ? 'No PNG selected' : 'PNG selection needs the desktop app.');
      if (!enabled) return true;
      sizePreview(items);
      const canvas = $('wm-preview'), ctx = canvas.getContext('2d'), { width, height } = canvas;
      ctx.globalAlpha = 1; ctx.fillStyle = '#494e51'; ctx.fillRect(0, 0, width, height);
      try {
        const mark = readMark();
        if (image && logoRequest?.path !== imagePath) void loadLogo(imagePath);
        if (image && (!logo || logoLoading)) throw new Error(logoError || 'Checking PNG…');
        if (!image && lastText !== mark.text) { lettering = textImage(mark.text, 512); lastText = mark.text; }
        const source = image ? logo : lettering, edge = Math.min(width, height), pad = Math.round(mark.padding * edge / 100);
        const factor = Math.min(mark.scale * edge / (100 * source.width), (height - 2 * pad) / source.height);
        const w = Math.max(1, Math.round(source.width * factor)), h = Math.max(1, Math.round(source.height * factor));
        const x = mark.anchor.endsWith('Left') ? pad : mark.anchor.endsWith('Right') ? width - w - pad : (width - w) / 2;
        const y = mark.anchor.startsWith('top') ? pad : mark.anchor.startsWith('bottom') ? height - h - pad : (height - h) / 2;
        ctx.globalAlpha = mark.opacity / 100; ctx.drawImage(source, x, y, w, h);
        $('wm-status').textContent = ''; return true;
      } catch (error) { $('wm-status').textContent = error.message; return false; }
    }
    $('wm-pick').onclick = async () => {
      try { const path = await api.pickWatermarkImage(); if (path) { resetLogo(); imagePath = path; refresh(); } }
      catch (error) { $('wm-status').textContent = error.message || String(error); }
    };
    let presets = [], presetSaving = false;
    const checkedPresetIds = new Set();
    const presetName = () => $('preset-name').value.trim();
    const selectedPreset = () => presets.find(p => p.id === $('preset').value);
    function presetChoices(id = $('preset').value) {
      presets = state.settings.exportPresets || PRESETS;
      for (const checked of checkedPresetIds) if (!presets.some(p => p.id === checked)) checkedPresetIds.delete(checked);
      $('preset').replaceChildren(opt('last', 'Last used'), ...presets.map(p => opt(p.id, p.name)));
      $('preset').value = presets.some(p => p.id === id) ? id : 'last';
      updatePresetControls();
      $('preset-checks').replaceChildren(...presets.map(p => {
        const label = document.createElement('label'), input = document.createElement('input');
        label.className = 'image-export-check';
        input.type = 'checkbox'; input.value = p.id; input.checked = checkedPresetIds.has(p.id);
        const name = document.createElement('span');
        name.textContent = p.name;
        label.append(input, name);
        return label;
      }));
    }
    function updatePresetControls() {
      const p = selectedPreset();
      $('preset-name').value = p?.name || '';
      for (const action of ['rename', 'delete']) $('preset-' + action).disabled = !p || !!p.builtin;
      for (const action of ['duplicate', 'up', 'down']) $('preset-' + action).disabled = !p;
      $('preset-reset').disabled = !p?.builtin;
    }
    function clearPresetChecks() {
      checkedPresetIds.clear();
      for (const input of $('preset-checks').querySelectorAll('input')) input.checked = false;
    }
    $('multiple').onchange = () => {
      if (!$('multiple').checked) clearPresetChecks();
      refresh();
    };
    $('preset-checks').onchange = ({ target }) => {
      if (target.checked) checkedPresetIds.add(target.value);
      else checkedPresetIds.delete(target.value);
      if (checkedPresetIds.size === 1) {
        const p = presets.find(p => checkedPresetIds.has(p.id));
        $('preset').value = p.id;
        updatePresetControls();
        applyPreset(p);
      } else refresh();
    };
    async function storePresets(next, id) {
      const controls = ['preset', 'preset-name', ...['save','rename','duplicate','delete','up','down','reset'].map(v=>'preset-'+v)];
      presetSaving = true; controls.forEach(v=>$(v).disabled=true); refresh();
      try { state.settings = await api.settings({ exportPresets: next }); }
      finally { presetSaving = false; controls.forEach(v=>$(v).disabled=false); presetChoices(id); refresh(); }
    }
    const uniqueName = name => { let v = name; for(let n=2;presets.some(p=>p.name.toLowerCase()===v.toLowerCase());n++)v=`${name.slice(0,72)} (${n})`;return v; };
    for (const action of ['save', 'rename', 'duplicate', 'delete', 'up', 'down', 'reset']) $('preset-' + action).onclick = async () => {
      if (presetSaving || running) return;
      try {
        const p = selectedPreset(), next = structuredClone(presets), index = next.findIndex(v => v.id === p?.id);
        let id = p?.id;
        if (action === 'save' || action === 'duplicate') {
          id = crypto.randomUUID();
          next.push(action === 'duplicate' ? { ...structuredClone(p), id, builtin: false, name: uniqueName(p.name) } : { id, name: presetName() || uniqueName('My export'), options: read(), naming: readNaming('image-export'), subfolder: $('subfolder').value, conflict: $('conflict').value });
        } else if (!p) return;
        else if (action === 'rename' && !p.builtin) next[index].name = presetName();
        else if (action === 'delete' && !p.builtin) next.splice(index, 1);
        else if (action === 'reset' && p.builtin) next[index] = structuredClone(PRESETS.find(v=>v.id===id));
        else if (action === 'up' || action === 'down') {
          const to = index + (action === 'up' ? -1 : 1); if(to<0 || to>=next.length)return;
          [next[index],next[to]] = [next[to],next[index]];
        }
        await storePresets(next,id);
        if (action === 'reset') applyPreset(selectedPreset());
      } catch(e) { $('status').textContent = e.message || String(e); }
    };
    function applyPreset(p) {
      fill(p?.options || lastUsed);
      $('subfolder').value = p?.subfolder ?? state.settings.exportSubfolder ?? '';
      $('conflict').value = p?.conflict || state.settings.exportConflict || 'unique';
      buildNaming('image-export', p?.naming || state.settings.naming, preview); refresh();
    }
    const picked = () => state.session?.items.filter(i => i.flag === 'pick' && !i.trashed) || [];
    const scoped = () => ($('scope').value === 'selection' ? selection() : picked()).filter(i => !i.trashed);
    function fill(input) {
      let o; try { o = options(input); } catch { o = options(); }
      imagePath = o.watermark.imagePath;
      $('wm-enabled').checked = o.watermark.enabled;
      for (const key of ['type', 'text', 'anchor', 'opacity', 'scale', 'padding']) $('wm-' + key).value = o.watermark[key];
      $('format').value = o.format; depths(o.bitDepth);
      profileRequest = null;
      space = o.colorSpace; profile = o.iccProfile; profileError = '';
      $('icc-intent').value = profile?.intent || 'relativeColorimetric';
      spaceChoices();
      for (const [id, key] of Object.entries({ quality: 'quality', ppi: 'ppi', sharpen: 'sharpen', amount: 'sharpenAmount', metadata: 'metadata', compression: 'tiffCompression', effort: 'jxlEffort' })) $(id).value = key === 'tiffCompression' ? o[key].toLowerCase() : o[key];
      $('webp-lossless').checked = o.webpLossless; $('avif-speed').value = o.avifSpeed; $('lossless').checked = o.jxlLossless; $('progressive').checked = o.jxlProgressive; $('location').checked = o.removeLocation;
      $('limit').checked = !!o.limitKb; $('limit-kb').value = o.limitKb || 2000;
      $('resize').value = o.resize?.mode || 'none'; $('size').value = o.resize?.value || 2048; $('height').value = o.resize?.height || 2048; $('enlarge').checked = o.resize?.dontEnlarge !== false;
      refresh();
    }
    function depths(wanted) {
      const values = FORMATS[$('format').value].depths;
      $('depth').replaceChildren(...values.map(n => opt(String(n), n === 32 ? '32-bit float' : `${n}-bit`)));
      $('depth').value = String(values.includes(Number(wanted)) ? wanted : values[0]);
    }
    function read() {
      return options({ watermark: readMark(), format: $('format').value, quality: $('quality').value, bitDepth: $('depth').value, colorSpace: space,
        iccProfile: space === 'custom' ? { ...profile, intent: $('icc-intent').value } : undefined, ppi: $('ppi').value,
        webpLossless: $('webp-lossless').checked, avifSpeed: $('avif-speed').value, jxlLossless: $('lossless').checked, jxlProgressive: $('progressive').checked, jxlEffort: $('effort').value, tiffCompression: $('compression').value,
        limitKb: $('limit').checked ? $('limit-kb').value : null, sharpen: $('sharpen').value, sharpenAmount: $('amount').value,
        metadata: $('metadata').value, removeLocation: $('location').checked,
        resize: $('resize').value === 'none' ? null : { mode: $('resize').value, value: $('size').value, height: $('height').value, dontEnlarge: $('enlarge').checked } });
    }
    async function preview() {
      const generation = ++previewGeneration;
      try {
        const item = scoped()[0]; if (!item) { $('name-preview').textContent = ''; return; }
        const name = await api.namingPreview(state.session.id, readNaming('image-export'), item.id, FORMATS[$('format').value].extension);
        if (generation === previewGeneration) $('name-preview').textContent = name;
      } catch (e) { if (generation === previewGeneration) $('name-preview').textContent = (e.message || String(e)); }
    }
    function refresh() {
      const multiple = checkedPresetIds.size > 1;
      for (const control of singleControls) control.hidden = multiple;
      $('multiple-options').hidden = !$('multiple').checked;
      $('multiple').disabled = $('preset-checks').disabled = running || presetSaving;
      const format = $('format').value, spec = FORMATS[format], resize = $('resize').value;
      $('quality-row').hidden = !spec.quality || format === 'jxl' && $('lossless').checked || format === 'webp' && $('webp-lossless').checked;
      $('webp-row').hidden = format !== 'webp'; $('avif-row').hidden = format !== 'avif'; $('jxl-row').hidden = format !== 'jxl'; $('compression-row').hidden = format !== 'tiff'; $('limit-row').hidden = format !== 'jpeg';
      $('limit-kb').disabled = !$('limit').checked || running;
      const canUseProfile = profileSupported();
      if (format === 'avif' || !canUseProfile && space === 'custom') {
        if (space !== 'srgb') { space = 'srgb'; spaceChoices(); }
      }
      for (const option of $('space').querySelectorAll('optgroup, option[value="choose-icc"]')) option.disabled = !canUseProfile;
      $('space').disabled = format === 'avif' || running || !!profileRequest;
      $('icc-intent-row').hidden = space !== 'custom';
      $('icc-intent').disabled = running;
      $('icc-status').textContent = profileRequest ? 'Checking ICC profile…' : profileError;
      $('icc-status').hidden = !$('icc-status').textContent;
      const fallback = format === 'jxl' && !$('lossless').checked && ['adobeRgb', 'proPhoto'].includes(space);
      $('format-note').textContent = format === 'avif' ? 'AVIF exports sRGB. Faster favors speed; Smaller spends more time compressing (no ICC profile).' : format === 'webp' ? 'WebP exports 8-bit images. Choose lossless to preserve every output pixel.' : fallback ? 'Lossy JPEG XL writes this color space as Rec. 2020.' : format === 'jxl' && !canUseProfile ? 'Choose Lossless to use an ICC profile.' : format === 'tiff' && !canUseProfile ? 'Choose 8-bit or 16-bit TIFF to use an ICC profile.' : '';
      $('size-row').hidden = resize === 'none'; $('height-field').hidden = !['widthHeight', 'dimensions'].includes(resize);
      $('size-unit').textContent = resize === 'percent' ? '%' : resize === 'megapixels' ? 'MP' : 'px';
      $('amount').disabled = $('sharpen').value === 'none' || running;
      const items = scoped(), edits = $('source').value === 'edited' ? items.filter(i => i.externalEdit).length : 0;
      $('scope').options[0].textContent = `All picks (${PhotoCullPresentation.count(picked().filter(i => !i.trashed).length)})`;
      $('scope').options[1].textContent = `Selected photos (${PhotoCullPresentation.count(selection().filter(i => !i.trashed).length)})`;
      const formatName = format === 'avif' ? 'AVIF' : spec.label;
      $('start').textContent = multiple ? `Export ${PhotoCullPresentation.quantity(items.length * checkedPresetIds.size, 'file')}` : `Export ${items.length} ${formatName}${items.length === 1 ? '' : 's'}`;
      const raw = items.filter(i => i.raw && !($('source').value === 'edited' && i.externalEdit)).length;
      $('counts').textContent = `${PhotoCullPresentation.quantity(items.length, 'photo')} · ${PhotoCullPresentation.quantity(edits, 'external edit')} · ${PhotoCullPresentation.count(raw)} developed from RAW · ${PhotoCullPresentation.quantity(items.length - edits - raw, 'image original')}`;
      $('source-note').textContent = edits ? 'Exports use saved external edits. Output bit depth and color space cannot recover detail absent from the hand-off.' : 'RAWs use each photo’s current develop settings. Other images are re-encoded from the original.';
      $('metadata-note').textContent = `Preset: ${state.settings.presets?.find(p => p.id === state.settings.activePreset)?.name || 'Current'} · nonempty creator, copyright, title, caption and keywords apply within the selected policy.`;
      $('destination-path').textContent = destination || 'Choose folder…';
      $('destination-summary-path').textContent = destination || 'No folder chosen';
      if (document.activeElement !== $('folder')) $('folder').value = destination;
      const markValid = multiple || drawMark(items);
      $('start').disabled = !markValid || !!profileRequest || running || presetSaving || !items.length || !destination || !api.canDevelop || state.pendingSaves > 0 || state.deleting || state.copy.running;
      $('cancel').hidden = !running; $('close').disabled = running;
      if (!multiple) void preview();
    }
    async function open() {
      if (running || state.busy || state.copy.running || state.deleting || !state.session) return;
      try {
        resetLogo(); sizeRequest = null;
        state.settings = await api.settings(); lastUsed = state.settings.exportOptions;
        await Promise.all(state.session.items.filter(i => i.externalEdit).map(async item => {
          const develop = await api.developGet(state.session.id, item.id); item.externalEdit = !!(develop.edited && develop.tiff);
        }));
        $('subfolder').value = state.settings.exportSubfolder || ''; $('conflict').value = state.settings.exportConflict || 'unique';
        $('scope').value = selection().length > 1 ? 'selection' : 'picks'; $('source').value = 'edited';
        checkedPresetIds.clear();
        for (const id of state.settings.exportPresetIds || []) checkedPresetIds.add(id);
        $('multiple').checked = checkedPresetIds.size > 1;
        presetChoices('last');
        $('naming-preset').replaceChildren(opt('', 'Current naming'), ...(state.settings.presets || []).map(p => opt(p.id, p.name)));
        buildNaming('image-export', state.settings.naming, preview); fill(lastUsed);
        $('status').textContent = api.canDevelop ? '' : 'Finished-image export needs the desktop app.'; $('results').hidden = true; $('reveal').hidden = true; $('progress').hidden = true;
        dialog.showModal(); refresh();
        if (api.desktop) {
          const request = profileListRequest = {};
          try {
            const entries = await api.installedExportProfiles();
            if (profileListRequest === request && dialog.open) { installedProfiles = entries; spaceChoices(); refresh(); }
          } catch {
            if (profileListRequest === request && dialog.open) { installedProfiles = []; spaceChoices(); refresh(); }
          }
        }
      } catch (e) { toast((e.message || String(e))); }
    }
    $('preset').onchange = () => { const p = selectedPreset(); clearPresetChecks(); updatePresetControls(); applyPreset(p); };
    $('naming-preset').onchange = () => {
      const preset = state.settings.presets?.find(p => p.id === $('naming-preset').value);
      buildNaming('image-export', preset?.naming || state.settings.naming, preview);
    };
    $('format').onchange = () => { depths(); refresh(); };
    let logoTimer;
    function revalidateLogo() {
      clearTimeout(logoTimer);
      if (dialog.open && !running && checkedPresetIds.size < 2 && $('wm-enabled').checked && $('wm-type').value === 'image' && imagePath) void loadLogo(imagePath);
    }
    function controlsChanged(event) {
      const target = event.target;
      if (event.type === 'change' && (target.tagName === 'SELECT' || target.type === 'checkbox')) {
        revalidateLogo();
      } else if (event.type === 'input' && dialog.open && !running && $('wm-enabled').checked && $('wm-type').value === 'image' && imagePath) {
        clearTimeout(logoTimer); logoTimer = setTimeout(revalidateLogo, 150);
      }
      refresh();
    }
    window.addEventListener('focus', revalidateLogo);
    dialog.addEventListener('input', controlsChanged); dialog.addEventListener('change', controlsChanged);
    $('destination').onclick = async () => { try { destination = await api.pickFolder('Export finished images to…') || destination; refresh(); } catch (e) { $('status').textContent = (e.message || String(e)); } };
    $('folder').oninput = () => { destination = $('folder').value.trim(); refresh(); };
    $('close').onclick = () => { if (!running) dialog.close(); };
    dialog.addEventListener('cancel', e => { if (running) { e.preventDefault(); $('status').textContent = 'Cancel the export first. Active encoders must finish before it can stop.'; } });
    api.onExportProgress(p => {
      if (!running) return;
      if (p.presetIndex !== undefined && awaitingBatchStart) {
        awaitingBatchStart = false;
        if (cancelRequested) void cancelNative();
      }
      if (cancelRequested) return;
      if (p.presetIndex !== undefined) batchProgress?.(p);
      else if (!batchProgress) {
        $('progress').max = Math.max(1, p.total);
        $('progress').value = p.done;
        $('status').textContent = `${p.done} / ${p.total}${p.name ? ' · ' + p.name : ''}`;
      }
    });
    async function cancelNative() {
      try { await api.developCancel(); }
      catch (e) { if (running) $('status').textContent = e.message || String(e); }
    }
    $('cancel').onclick = async () => {
      cancelRequested = true;
      $('cancel').disabled = true;
      $('status').textContent = nativeRunning ? 'Cancelling after active encoders finish…' : 'Cancelling export…';
      if (nativeRunning && !awaitingBatchStart) await cancelNative();
    };
    $('reveal').onclick = () => { void api.revealDestination(batchDestination || destination).catch(e => { $('status').textContent = (e.message || String(e)); }); };
    function reportCleanup(result) {
      if (result.cleanupWarning) toast(result.cleanupWarning);
      else if (result.cleanup?.failures?.length) toast('Export succeeded; some hand-off files could not be removed. Use Clean up hand-off files to retry.');
      return result.cleanup?.items && state.session?.id === session ? result.cleanup.items : null;
    }
    function reportPreflight(errors) {
      $('status').textContent = 'Export has not started. Fix the filenames or destination.';
      $('results').textContent = errors.join('\n');
      $('results').hidden = false;
    }
    function cancelledBeforeWriting() {
      if (cancelRequested) $('status').textContent = 'Export cancelled before writing files.';
      return cancelRequested;
    }
    async function runBatch(selected) {
      const folder = destination;
      const jobs = await api.exportPlan(session, snapshot.map(i => i.id), { folder, presets: selected });
      if (cancelledBeforeWriting()) return;
      const errors = jobs.flatMap(job => job.rows.filter(p => p.error).map(p => `${job.name} · ${p.name} — ${p.error}`));
      if (errors.length) { reportPreflight(errors); return; }
      const needed = new Set(jobs.flatMap(job => job.rows.filter(p => !p.skip).map(p => p.id)));
      const sources = [];
      const edited = $('source').value === 'edited';
      for (const photo of snapshot) {
        if (cancelledBeforeWriting()) return;
        if (!needed.has(photo.id)) continue;
        const develop = await api.developGet(session, photo.id);
        sources.push({ id: photo.id, settings: develop.settings, edited: edited && develop.edited && !!develop.tiff });
      }
      const requests = [];
      const offsets = [];
      let total = 0;
      for (const job of jobs) {
        if (cancelledBeforeWriting()) return;
        const paths = new Map(job.rows.filter(p => !p.skip).map(p => [p.id, p.dest]));
        const destinations = sources.map(p => paths.get(p.id) || null);
        requests.push({ destinations, options: paths.size ? await encoderOptions(job.options) : job.options, overwrite: job.conflict === 'overwrite' });
        offsets.push({ done: total, skipped: job.rows.length - paths.size });
        total += job.rows.length;
      }
      if (cancelledBeforeWriting()) return;
      state.settings = await api.settings({ exportPresetIds: selected.map(p => p.id) });
      if (cancelledBeforeWriting()) return;
      $('progress').hidden = false; $('progress').value = 0; $('progress').max = total;
      let activePreset = 0;
      batchProgress = ({ presetIndex, done, name }) => {
        if (presetIndex < activePreset) return;
        activePreset = presetIndex;
        const count = Math.max($('progress').value, offsets[presetIndex].done + offsets[presetIndex].skipped + done);
        $('progress').value = count;
        $('status').textContent = `${jobs[presetIndex].name} · ${count} / ${total}${name ? ' · ' + name : ''}`;
      };
      batchProgress({ presetIndex: 0, done: 0 });
      let result;
      nativeRunning = awaitingBatchStart = true;
      try { result = await api.exportPhotoBatch(session, sources, requests, state.settings.metadata); }
      catch (e) { $('progress').hidden = true; throw e; }
      batchProgress = null;
      const totals = { exported: 0, skipped: 0, failed: 0 }, details = [];
      let canReveal = false;
      const summaries = jobs.map((job, index) => {
        const current = result.presets[index], completed = new Map(current?.results?.map(r => [r.id, r]));
        const rows = job.rows.map(p => p.skip ? { status: 'exists' } : completed.get(p.id) ||
          { status: !current?.error && result.cancelled ? 'cancelled' : 'failed', error: current?.error });
        const counts = countRows(rows);
        for (const key of Object.keys(totals)) totals[key] += counts[key];
        canReveal ||= rows.some(r => r.status === 'exported' || r.status === 'exists');
        if (current?.error) details.push(`${job.name} — ${current.error}`);
        else rows.forEach((r, i) => {
          if (r.status === 'failed') details.push(`${job.name} · ${job.rows[i].name} — ${r.error || 'Export failed.'}`);
        });
        const label = job.name === job.subfolder ? job.name : `${job.name} → ${job.subfolder}`;
        return `${label}\n${summaryText(counts)}`;
      });
      if (!result.cancelled) $('progress').value = total;
      $('status').textContent = (result.cancelled ? 'Export cancelled. ' : '') + summaryText(totals);
      $('results').textContent = [...summaries, ...details].join('\n\n');
      $('results').hidden = false;
      $('reveal').hidden = !canReveal;
      batchDestination = folder;
      return reportCleanup(result);
    }
    $('start').onclick = async () => {
      if (running || $('start').disabled || state.busy) return;
      const selected = presets.filter(p => checkedPresetIds.has(p.id));
      let cleanupItems=null;
      let o;
      if (selected.length < 2) {
        try { o = read(); } catch (e) { $('status').textContent = (e.message || String(e)); return; }
        if (o.watermark.enabled && o.watermark.type === 'image' && imagePath) {
          clearTimeout(logoTimer);
          if (!(await loadLogo(imagePath)) || !logo) return;
        }
      }
      snapshot = scoped().map(i => ({ ...i })); session = state.session.id; running = true; cancelRequested = false; state.busy = true;
      batchDestination = null;
      $('results').hidden = true; $('reveal').hidden = true; $('status').textContent = 'Checking export settings and destinations…'; $('cancel').disabled = false;
      dialog.querySelectorAll('input,select,button').forEach(el => { el.disabled = true; }); $('cancel').disabled = false; refresh();
      try {
        if (selected.length > 1) { cleanupItems = await runBatch(selected); return; }
        const plan = await api.exportPlan(session, snapshot.map(i => i.id), { folder: destination, naming: readNaming('image-export'), subfolder: $('subfolder').value, extension: FORMATS[o.format].extension, conflict: $('conflict').value, ...(o.iccProfile && { options: o }) });
        const errors = plan.filter(p => p.error);
        if (errors.length) { reportPreflight(errors.map(p => `${p.name}: ${p.error}`)); return; }
        const items = [];
        for (const p of plan.filter(p => !p.skip)) {
          if (cancelRequested) break;
          const develop = await api.developGet(session, p.id);
          items.push({ id: p.id, dest: p.dest, settings: develop.settings, edited: $('source').value === 'edited' && develop.edited && !!develop.tiff });
        }
        if (cancelledBeforeWriting()) return;
        state.settings = await api.settings({ exportOptions: o, exportSubfolder: $('subfolder').value, exportConflict: $('conflict').value, naming: readNaming('image-export'), exportPresetIds: [] });
        lastUsed = o; $('progress').hidden = false; $('progress').value = 0; $('progress').max = Math.max(1, items.length);
        const request = await encoderOptions(o);
        if (cancelledBeforeWriting()) return;
        nativeRunning = items.length > 0;
        const result = nativeRunning ? await api.exportPhotos(session, items, request, $('conflict').value === 'overwrite', state.settings.metadata) : { results: [] };
        cleanupItems = reportCleanup(result);
        const completed = new Map(result.results.map(r => [r.id, r]));
        const rows = plan.map(p => p.skip ? { ...p, status: 'exists', error: p.reason } : completed.get(p.id)).filter(Boolean);
        const counts = countRows(rows);
        $('status').textContent = summaryText(counts);
        $('results').textContent = rows.filter(r => r.status !== 'exported').map(r => `${snapshot.find(i => i.id === r.id)?.name || r.id}: ${r.error || (r.status === 'cancelled' ? 'Cancelled' : 'Already exists')}`).join('\n');
        $('results').hidden = !$('results').textContent; $('reveal').hidden = !counts.exported;
      } catch (e) { $('status').textContent = (e.message || String(e)); }
      finally {
        running = false; nativeRunning = false; awaitingBatchStart = false; state.busy = false; batchProgress = null;
        if (cleanupItems) updateItems(session,cleanupItems);
        dialog.querySelectorAll('input,select,button').forEach(el => { el.disabled = false; }); presetChoices(); refresh();
      }
    };
    $('destination-summary').onclick = () => $('destination').click();
    document.getElementById('image-export').onclick = open;
    return { open, refresh };
  }
  return { FORMATS, SPACES, MODES, PRESETS, options, proofRequest, proofBadge, createProof, init };
});
