const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const rename = require('./batch-rename.cjs');
const { problem } = require('./exclusive-move.cjs');
const { mapLimit } = require('./queue.cjs');
const { descriptive, textFields } = require('./renderer/metadata-filter.js');
const { DEFAULTS, text } = require('./preferences.cjs');
const { readXmp, writeXmp, atomicWrite, sidecarPaths, portableDevelop, resolveDevelop, shouldWriteSidecars, normalizeCaptureMetadata } = require('./xmp.cjs');
const { developState, checkSettings } = require('./develop.cjs');
const { speedEditSpecs, speedEditChange } = require('./renderer/histogram.js');
const { validGeometryEdit, reorientPerspective } = require('./renderer/perspective-geometry.js');

const RAW = new Set(['.arw', '.cr2', '.cr3', '.nef', '.nrw', '.dng', '.raf', '.orf', '.rw2', '.pef', '.srw', '.3fr', '.fff', '.iiq', '.rwl']);
const JPEG = new Set(['.jpg', '.jpeg']);
const SUPPORTED = new Set([...RAW, ...JPEG, '.png', '.webp', '.tif', '.tiff']);
const hash = s => createHash('sha256').update(s).digest('hex');
const filenameOrder = new Intl.Collator(undefined, { numeric: true });
const decision = (d = {}) => ({ flag: ['none', 'pick', 'reject'].includes(d.flag) ? d.flag : 'none',
  rating: Number.isInteger(d.rating) && d.rating >= 0 && d.rating <= 5 ? d.rating : 0,
  color: d.color === '' || /^[1-8]$/.test(d.color) ? d.color : null,
  // In PhotoCull's own Trash: hidden from the other views, still on disk.
  trashed: d.trashed === true });
// Structured failures carry a stable code for the tether bridge; `message` stays readable.
const coded = (code, message, extra = {}) => Object.assign(new Error(message), { code, detail: { code, message, retryable: false, ...extra } });
const inside = (parent, child) => { const rel = path.relative(parent, child); return rel === '' || !rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel); };

// Excluded files were proven to belong to a different exposure and always stand alone. An entry
// names the file it saw (`dev:ino`), so a different file later saved under that path pairs normally;
// a file whose identity is unknown stays excluded.
function exclusionMap(entries = []) {
  const map = new Map();
  for (const entry of entries) {
    if (typeof entry === 'string') map.set(entry, null);
    else if (typeof entry?.path === 'string') map.set(entry.path, typeof entry.fileId === 'string' ? entry.fileId : null);
  }
  return map;
}
function excluded(file, exclude, fileId) {
  if (!exclude?.has(file)) return false;
  const id = exclude instanceof Map ? exclude.get(file) : null;
  return !id || !fileId || id === fileId;
}

// Pair only a RAW with a JPEG of the same stem, in the same directory.
function groupKey(file, exclude, fileId) {
  const ext = path.extname(file).toLowerCase();
  if (!(RAW.has(ext) || JPEG.has(ext)) || excluded(file, exclude, fileId)) return file;
  const dir = process.platform === 'win32' ? path.dirname(file).toLowerCase() : path.dirname(file);
  return path.join(dir, path.basename(file, path.extname(file)).toLowerCase());
}

function groupFiles(files, { exclude } = {}) {
  const groups = new Map();
  for (const f of files) {
    const key = groupKey(f.path, exclude, f.fileId);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(f);
  }
  const records = [];
  for (const [key, group] of groups) {
    const raws = group.filter(f => RAW.has(path.extname(f.path).toLowerCase()));
    const jpgs = group.filter(f => JPEG.has(path.extname(f.path).toLowerCase()));
    const paired = raws.length === 1 && jpgs.length === 1 && group.length === 2;
    for (const f of paired ? raws : group) {
      const raw = RAW.has(path.extname(f.path).toLowerCase());
      const companion = paired ? jpgs[0] : null;
      records.push({ ...f, id: hash(f.path).slice(0, 24), raw, group: key,
        companion: companion?.path ?? null, companionFileId: companion?.fileId, companionSize: companion?.size, companionMtimeMs: companion?.mtimeMs,
        fingerprint: `${f.size}:${f.mtimeMs}:${companion?.size ?? ''}:${companion?.mtimeMs ?? ''}`,
        sidecar: sidecarPaths(f.path)[0], sidecars: sidecarPaths(f.path), renameSidecars: new Map(), modified: 0,
        flag: 'none', rating: 0, color: null, edited: false, source: raw ? 'Embedded RAW preview' : 'Original image' });
    }
  }
  return records.sort(itemOrder);
}
const itemOrder = (a, b) => filenameOrder.compare(a.name, b.name) || a.path.localeCompare(b.path);
function insertSorted(items, item) {
  let low = 0, high = items.length;
  while (low < high) { const mid = (low + high) >> 1; if (itemOrder(items[mid], item) <= 0) low = mid + 1; else high = mid; }
  items.splice(low, 0, item);
}
function captureMetadata(value) { try { return value ? normalizeCaptureMetadata(value) : undefined; } catch { return undefined; } }
const captureState = c => ({ exposureId: typeof c.exposureId === 'string' ? c.exposureId : undefined, ordinal: Number.isSafeInteger(c.ordinal) ? c.ordinal : undefined,
  contentRev: Number.isSafeInteger(c.contentRev) && c.contentRev > 0 ? c.contentRev : 0, captureMetadata: captureMetadata(c.captureMetadata), captureDevelop: c.captureDevelop === true });
const metadataState = item => Object.hasOwn(item, 'metadataOverrides')
  ? { metadataOverrides: item.metadataOverrides, ...(item.metadataReverts && { metadataReverts: item.metadataReverts }) } : {};
function applyMetadataOverrides(item, next) {
  const previous = [...(item.metadataReverts || []), ...Object.keys(item.metadataOverrides || {})];
  item.metadataReverts = [...new Set(previous)].filter(key => !Object.hasOwn(next || {}, key));
  item.metadataOverrides = next;
  return { id: item.id, ...metadataState(item) };
}
const restore = (item, cached, folder) => Object.assign(item, decision(cached), captureState(cached), metadataState(cached), {
  modified: cached.modified || 0, edited: cached.edited ?? (cached.flag !== 'none' || cached.rating > 0),
  develop: developState(resolveDevelop(cached.develop, item.path, folder)), observedMetadata: cached.observedMetadata,
  sidecarMetadata: Object.hasOwn(cached, 'metadataOverrides') ? cached.sidecarMetadata : item.sidecarMetadata
});
function copyMetadataField(target, source, key) {
  for (const field of key === 'creator' ? ['creator', 'creators'] : [key]) {
    if (Object.hasOwn(source || {}, field)) target[field] = source[field];
    else delete target[field];
  }
}
function mergeXmpMetadata(item, cached, incoming) {
  const remote = incoming.metadata || {}, overrides = { ...incoming.metadataOverrides };
  const observed = cached?.observedMetadata || cached?.sidecarMetadata || {};
  const baseline = { ...remote }, reverts = [];
  const local = cached?.metadataOverrides || {};
  const value = (metadata, key) => key === 'creator' ? metadata?.creators ?? metadata?.creator : metadata?.[key];
  const reverted = cached?.metadataReverts ?? Object.keys(incoming.metadataOverrides || {}).filter(key =>
    cached && Object.hasOwn(cached, 'metadataOverrides') && !Object.hasOwn(local, key) &&
    !isDeepStrictEqual(value(observed, key), value(cached.sidecarMetadata, key)));
  let unsynced = false;
  for (const key of new Set([...Object.keys(local), ...reverted])) {
    const current = value(remote, key);
    const hasOverride = Object.hasOwn(local, key);
    if (!isDeepStrictEqual(current, value(observed, key)) && !(hasOverride && isDeepStrictEqual(current, local[key]))) continue;
    copyMetadataField(baseline, cached.sidecarMetadata, key);
    if (hasOverride) {
      overrides[key] = local[key];
      if (!isDeepStrictEqual(current, local[key])) unsynced = true;
    } else {
      if (Object.hasOwn(overrides, key) || !isDeepStrictEqual(current, value(baseline, key))) unsynced = true;
      delete overrides[key];
      reverts.push(key);
    }
  }
  item.sidecarMetadata = baseline;
  item.observedMetadata = remote;
  item.metadataReverts = reverts;
  if (Object.keys(overrides).length) item.metadataOverrides = overrides;
  else if (reverts.length) item.metadataOverrides = null;
  else delete item.metadataOverrides;
  return unsynced;
}

const savedDecision = (item, folder) => ({
  ...decision(item), path: path.relative(folder, item.path), fingerprint: item.fingerprint, modified: item.modified,
  edited: item.edited, observedMetadata: Object.hasOwn(item, 'metadataOverrides') ? item.observedMetadata : undefined, ...captureFields(item), ...metadataState(item),
  sidecarMetadata: Object.hasOwn(item, 'metadataOverrides') ? item.sidecarMetadata : undefined,
  ...(item.develop ? { develop: portableDevelop(item.develop, item.path, folder) } : {})
});

function recordXmpWrite(item, snapshot, observed) {
  item.observedMetadata = observed;
  if (!Object.hasOwn(item, 'metadataOverrides')) {
    item.sidecarMetadata = observed;
    return false;
  }
  if (snapshot.metadataReverts?.length && snapshot.metadataReverts === item.metadataReverts) {
    const baseline = { ...item.sidecarMetadata };
    for (const key of snapshot.metadataReverts) copyMetadataField(baseline, observed, key);
    item.sidecarMetadata = baseline;
    item.metadataReverts = snapshot.metadataReverts.filter(key => key === 'creator' && observed.creators?.length);
  }
  return true;
}

// Session JSON fields that tie a photo to a tethered exposure.
const captureFields = i => ({ ...(i.exposureId ? { exposureId: i.exposureId, ordinal: i.ordinal } : {}), ...(i.contentRev ? { contentRev: i.contentRev } : {}),
  ...(i.captureMetadata ? { captureMetadata: i.captureMetadata } : {}), ...(i.captureDevelop ? { captureDevelop: true } : {}) });
function indexItem(s, item) {
  s.byPath.set(item.path, item.id);
  if (item.companion) s.byPath.set(item.companion, item.id);
  if (!s.byGroup.has(item.group)) s.byGroup.set(item.group, new Set());
  s.byGroup.get(item.group).add(item.id);
}
function unindexItem(s, item) {
  for (const file of [item.path, item.companion]) if (file && s.byPath.get(file) === item.id) s.byPath.delete(file);
  s.byGroup.get(item.group)?.delete(item.id);
  if (!s.byGroup.get(item.group)?.size) s.byGroup.delete(item.group);
}

const developSummary = develop => ({ developed: !!develop?.tiff && !develop?.missing, externalEdit: !!develop?.editedBy && !develop?.missing, editedBy: develop?.editedBy ?? null, tiff: develop?.tiff ?? null, handoffLinked: !!develop?.handoffs.some(r => r.path === develop.tiff && r.linked), handoffMissing: !!develop?.missing, developRevision: develop?.revision ?? 0, recipe: develop?.recipe ?? null, adjusted: !!develop?.settings });
const developAdjustments = item => ({ recipe: item.develop?.recipe ?? null, settings: item.develop?.settings ?? null });
function setDevelopAdjustments(item, value, revision = item.develop?.revision) {
  const missing = item.develop?.missing;
  item.develop = developState({ ...item.develop, ...value, revision });
  if (item.develop && missing) item.develop.missing = true;
}
function cropPatch(edit, base) {
  const { crop, orientation } = edit || {}, { rect, angle } = crop?.geometry || {};
  if (!['Normal', 'FlipH', 'Rotate180', 'FlipV', 'Transpose', 'Rotate90', 'Transverse', 'Rotate270'].includes(orientation) ||
      !rect || ![rect.x0, rect.y0, rect.x1, rect.y1, angle].every(Number.isFinite) || rect.x0 >= rect.x1 || rect.y0 >= rect.y1 ||
      Math.abs(angle) > 45 || typeof crop.flip_h !== 'boolean' || typeof crop.flip_v !== 'boolean' ||
      crop.aspect !== null && !(Array.isArray(crop.aspect) && crop.aspect.length === 2 &&
        crop.aspect.every(v => Number.isInteger(v) && v > 0 && v <= 0xffffffff))) throw new Error('Invalid crop settings.');
  const geometry = reorientPerspective(base.geometry, base.orientation, orientation);
  return { crop, orientation, ...(geometry !== base.geometry && { geometry }) };
}
function restoreDevelopAdjustment(item, entry, group, redo) {
  const from = redo ? entry.before : entry.after, to = redo ? entry.after : entry.before;
  const current = developAdjustments(item);
  if (isDeepStrictEqual(current, from)) return to;
  if (!current.settings || current.recipe !== entry.after.recipe) return current;
  if (group === 'crop' || group === 'geometry') {
    const keys = entry.keys, fromSettings = redo ? entry.beforeValues : from.settings;
    if (keys.some(key => !isDeepStrictEqual(current.settings[key], fromSettings[key]))) return current;
    const settings = { ...current.settings };
    const toSettings = redo ? to.settings : entry.beforeValues;
    for (const key of keys) {
      if (Object.hasOwn(toSettings, key)) settings[key] = toSettings[key];
      else delete settings[key];
    }
    return { ...current, settings };
  }
  const afterValues = entry.after.settings[group];
  const fromValues = redo ? entry.beforeValues : afterValues, toValues = redo ? afterValues : entry.beforeValues;
  const values = { ...current.settings[group] };
  if (group === 'wb' && !isDeepStrictEqual(values, fromValues)) return current;
  for (const key of entry.keys) {
    if (!isDeepStrictEqual(values[key], fromValues[key])) continue;
    if (Object.hasOwn(toValues, key)) values[key] = toValues[key];
    else delete values[key];
  }
  const settings = { ...current.settings, [group]: values };
  if (!Object.keys(values).length) delete settings[group];
  return { ...current, settings };
}

class Library {
  constructor(dataDir, { settings = () => DEFAULTS, recipeSettings = () => null, onWarning = () => {}, keepSessions = 1, linkedHandoffs = () => new Set(), pairingExclusions = () => [], captureExposure = () => null, embeddedMetadata = async () => ({}), cardRoots = async () => [] } = {}) {
    // The desktop app has one open folder. The server keeps several, one per
    // folder, with a stable id so every browser shares it.
    this.keepSessions = keepSessions; this.embeddedMetadata = embeddedMetadata; this.cardRoots = cardRoots;
    this.settings = settings; this.recipeSettings = recipeSettings; this.onWarning = onWarning; this.linkedHandoffs = linkedHandoffs; this.pairingExclusions = pairingExclusions; this.captureExposure = captureExposure;
    this.ingests = Promise.resolve();
    this.dataDir = dataDir;
    this.sessions = new Map();
    this.writes = Promise.resolve();
    this.scanGeneration = 0;
    this.pendingSaves = new Map(); this.stats = { sessionWrites: 0, sidecarWrites: 0 };
    this.pendingSidecars = new Map(); this.sidecarWrites = Promise.resolve();
  }

  async scan(folder, recursive = false, { removable = false, tetherFolders = null } = {}) {
    const generation = ++this.scanGeneration;
    const superseded = () => this.keepSessions === 1 && generation !== this.scanGeneration;
    await this.flushSidecars();
    folder = await fs.realpath(folder);
    if (!(await fs.stat(folder)).isDirectory()) throw new Error('Choose a folder of images.');
    const files = [], warnings = [], xmpEntries = new Map();
    let protectedRoots = [];
    try { protectedRoots = await this.cardRoots(); }
    catch { warnings.push('Camera card detection unavailable. Source XMP autosave waits for card detection.'); }
    removable ||= protectedRoots.some(root => inside(root, folder));
    const visit = async dir => {
      if (superseded()) throw new Error('Folder scan was superseded.');
      const entries = await fs.readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory() && recursive && !entry.name.startsWith('.')) {
          try { await visit(path.join(dir, entry.name)); } catch (e) {
            if (superseded()) throw e;
            warnings.push(`${entry.name}: ${e.message}`);
          }
        } else if (path.extname(entry.name).toLowerCase() === '.xmp') {
          const file = path.join(dir, entry.name), key = rename.fold(file);
          if (!xmpEntries.has(key)) xmpEntries.set(key, []);
          xmpEntries.get(key).push(file);
        } else if (entry.isFile() && SUPPORTED.has(path.extname(entry.name).toLowerCase())) {
          files.push({ path: path.join(dir, entry.name), name: entry.name });
        }
      }
    };
    if (tetherFolders) {
      for (const name of tetherFolders) {
        const dir = path.join(folder, name);
        if (await fs.realpath(dir) !== dir) throw problem(dir);
        await visit(dir);
      }
    } else await visit(folder);
    const stats = await mapLimit(files, 8, async f => {
      try { const s = await fs.stat(f.path); return { ...f, size: s.size, mtimeMs: s.mtimeMs, fileId: `${s.dev}:${s.ino}` }; }
      catch (e) { warnings.push(`${f.name}: ${e.message}`); return null; }
    });
    const items = groupFiles(stats.filter(Boolean), { exclude: exclusionMap(this.pairingExclusions(folder)) });
    let imported = false; const unsynced = [];
    const store = this.sessionStore(folder, recursive, tetherFolders);
    const existing = [...this.sessions.values()].find(s => s.store === store);
    const previous = this.keepSessions > 1 ? existing : null;
    if (existing) await this.writes.catch(() => {});
    let saved = {};
    try { saved = JSON.parse(await fs.readFile(store, 'utf8')).decisions ?? {}; }
    catch (e) { if (e.code !== 'ENOENT') warnings.push('Saved session could not be read; existing XMP will be used.'); }
    const captureDecisions = tetherFolders ? { ...await this.savedCaptureDecisions(path.join(folder, 'Capture')), ...saved } : saved;
    await mapLimit(items, 8, async item => {
      if (tetherFolders) item.tetherFolder = this.tetherFolder(folder, item.path);
      item.removable = removable || protectedRoots.some(root => inside(root, item.path));
      let needsMetadataSync = false;
      const decisions = item.tetherFolder === 'Capture' ? captureDecisions : saved;
      let cached = decisions[item.id], valid = cached?.fingerprint === item.fingerprint;
      // A RAW published after its JPEG but before the session save still owns the JPEG's capture decisions.
      const provisional = !valid && item.companion ? decisions[hash(item.companion).slice(0, 24)] : null;
      if (provisional?.exposureId && provisional.fingerprint === `${item.companionSize}:${item.companionMtimeMs}::`) { cached = { ...provisional, contentRev: (provisional.contentRev || 0) + 1 }; valid = true; }
      // Likewise a RAW saved alone keeps its decisions once the tether proves the new JPEG is the same exposure.
      else if (!valid && item.companion && cached?.exposureId && cached.fingerprint === `${item.size}:${item.mtimeMs}::`
        && this.captureExposure({ path: item.companion, size: item.companionSize }) === cached.exposureId) { cached = { ...cached, contentRev: (cached.contentRev || 0) + 1 }; valid = true; }
      if (valid) restore(item, cached, folder);
      const sidecars = [], existingSidecars = [];
      const candidates = rename.sideNames(item).flatMap(key => xmpEntries.get(key) || []);
      item.sidecars = item.sidecars.map(file => {
        const matches = xmpEntries.get(rename.fold(file));
        return matches?.length === 1 ? matches[0] : file;
      });
      for (const file of candidates) {
        try {
          const stat = await fs.lstat(file);
          item.renameSidecars.set(file, rename.stamp(stat));
          if (!item.sidecars.includes(file)) continue;
          existingSidecars.push({ file, modified: stat.mtimeMs });
          if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 2 * 1024 * 1024) throw new Error('Unsupported sidecar');
          const state = readXmp(await fs.readFile(file, 'utf8'), this.settings(), { portable: true });
          if (state.warning) warnings.push(`${item.name}: ${state.warning}`);
          if (state.develop) {
            try { if (state.develop.settings) state.develop.settings = checkSettings(state.develop.settings); }
            catch { delete state.develop; warnings.push(`${item.name}: Invalid PhotoCull develop settings in XMP; decisions were still imported.`); }
          }
          existingSidecars.at(-1).modified = Math.max(state.modified, stat.mtimeMs);
          sidecars.push({ file, state, modified: Math.max(state.modified, stat.mtimeMs) });
        } catch (e) { if (e.code !== 'ENOENT') warnings.push(`${item.name}: XMP could not be read (${path.basename(file)}).`); }
      }
      // Ties favor the cached session, then the Lightroom filename. Both naming
      // styles are read; future writes use the newest existing sidecar.
      sidecars.sort((a, b) => b.modified - a.modified || item.sidecars.indexOf(a.file) - item.sidecars.indexOf(b.file));
      existingSidecars.sort((a, b) => b.modified - a.modified || item.sidecars.indexOf(a.file) - item.sidecars.indexOf(b.file));
      if (existingSidecars.length) item.sidecar = existingSidecars[0].file;
      if (sidecars.length) {
        const winner = sidecars[0];
        if (!valid || winner.modified > item.modified) {
          const state = winner.state, modified = item.modified;
          const held = () => { const { modified, sidecarMetadata = {}, ...rest } = savedDecision(item, folder); return { ...rest, sidecarMetadata }; };
          const before = held();
          Object.assign(item, decision({ ...item, ...state }), { modified: winner.modified });
          needsMetadataSync = mergeXmpMetadata(item, valid ? cached : null, state);
          if (state.captureMetadata) item.captureMetadata = state.captureMetadata;
          if (Object.hasOwn(state, 'develop')) {
            const resolved = resolveDevelop(state.develop, item.path, folder);
            item.develop = developState(resolved);
          }
          // A sidecar reaches the disk after the decision it holds. Its file time is news only if a value changed.
          if (valid && state.modified && state.modified === Math.trunc(modified) && isDeepStrictEqual(held(), before)) item.modified = modified;
          else imported = true;
        } else if (!Object.hasOwn(cached, 'metadataOverrides')) item.sidecarMetadata = winner.state.metadata;
      }
      const ahead = valid && item.modified > (sidecars[0]?.modified || 0);
      if (!item.removable && (needsMetadataSync || ahead && (item.edited || item.develop || item.captureMetadata || Object.hasOwn(item, 'metadataOverrides')))) unsynced.push(item);
      if (item.develop?.tiff) item.develop.missing = !await fs.stat(item.develop.tiff).then(s => s.isFile(), () => false);
    });
    if (superseded()) throw new Error('Folder scan was superseded.');
    const root = await fs.stat(folder);
    const session = { id: previous?.id ?? randomUUID(), folder, folderId: `${root.dev}:${root.ino}`, items, byId: new Map(items.map(item => [item.id,item])), store, warnings, recursive, removable: !!removable, undo: [], redo: [], linkedPaths: this.linkedHandoffs(),
      rev: 0, tetherFolders, aliases: new Map(), byPath: new Map(), byGroup: new Map() };
    for (const item of items) indexItem(session, item);
    // Image jobs already in flight retain their own file references.
    this.sessions.delete(previous?.id);
    while (this.sessions.size >= this.keepSessions) this.sessions.delete(this.sessions.keys().next().value);
    this.sessions.set(session.id, session);
    if (imported) await this.save(session);
    if (unsynced.length) this.queueSidecars(session, unsynced);
    return this.publicSession(session);
  }

  sessionStore(folder, recursive, tetherFolders = null) {
    return path.join(this.dataDir, 'sessions', hash(folder + ':' + recursive + (tetherFolders ? ':tether' : '')) + '.json');
  }

  async savedCaptureDecisions(folder) {
    const read = async recursive => {
      try { return JSON.parse(await fs.readFile(this.sessionStore(folder, recursive), 'utf8')).decisions ?? {}; }
      catch { return {}; }
    };
    const [narrow, wide] = await Promise.all([read(false), read(true)]);
    const saved = { ...narrow, ...wide };
    for (const [id, item] of Object.entries(narrow)) if (item.modified > (saved[id]?.modified || 0)) saved[id] = item;
    return saved;
  }

  tetherFolder(folder, file) { return path.relative(folder, file).split(path.sep)[0]; }

  publicItem(item) {
    const { id, name, size, raw, companion, flag, rating, color, trashed, source, edited, develop, contentRev, exposureId, ordinal, captureMetadata, sidecarMetadata } = item;
    return { id, name, size, fingerprint: item.fingerprint, modified: item.modified, raw, paired: !!companion, flag, rating, color, trashed: !!trashed, source, edited, ...developSummary(develop), contentRev: contentRev || 0,
      ...(sidecarMetadata ? { sidecarMetadata } : {}), ...metadataState(item),
      ...(exposureId ? { exposureId, ordinal } : {}), ...(captureMetadata ? { captureMetadata } : {}), ...(item.tetherFolder ? { tetherFolder: item.tetherFolder } : {}) };
  }

  publicSession(s) {
    return { id: s.id, folder: s.folder, items: s.items.map(item => this.publicItem(item)), warnings: s.warnings, recursive: s.recursive, removable: s.removable };
  }

  get(id) {
    const s = this.sessions.get(id);
    if (!s) throw coded('STALE_SESSION', 'This folder session has closed.');
    return s;
  }

  // A provisional JPEG ID keeps resolving to its RAW after a remap, so edits already in flight land on the right photo.
  item(session, id) {
    const s = this.get(session), item = s.byId.get(id) ?? s.byId.get(s.aliases.get(id));
    if (!item) throw new Error('Image is not in this folder session.');
    return item;
  }

  save(s) {
    // Coalesce decisions made before this session's queued write starts. Every
    // caller still awaits a durable snapshot containing its change.
    const pending = this.pendingSaves.get(s.id);
    if (pending) return pending;
    const write = this.writes.catch(() => {}).then(async () => {
      this.pendingSaves.delete(s.id);
      const data = JSON.stringify({ version: 1, folder: s.folder, decisions: Object.fromEntries(s.items.map(i =>
        [i.storageId || i.id, savedDecision(i, s.folder)])) });
      await fs.mkdir(path.dirname(s.store), { recursive: true });
      await atomicWrite(s.store, data); this.stats.sessionWrites++;
    });
    this.pendingSaves.set(s.id, write); this.writes = write;
    return write;
  }

  async batchRename(sessionId, ids, config, action, captureDate) {
    if (this.closing || this.activeRename) throw new Error('Wait for the current file operation to finish.');
    const work = this.renameItems(sessionId, ids, config, action, captureDate);
    if (action === 'preview') return work;
    this.activeRename = work;
    try { return await work; } finally { this.activeRename = null; }
  }

  async renameItems(sessionId, ids, config, action, captureDate) {
    const s = this.get(sessionId), undo = action === 'undo' ? s.renameUndo : null;
    if (s.removable) throw new Error('Batch rename is unavailable on camera cards.');
    if (action === 'undo') {
      if (!undo) throw new Error('No batch rename to undo.');
      ids = [...undo.keys()];
    }
    if (!Array.isArray(ids) || !ids.length || ids.length > 100_000) throw new Error('Select photos to rename.');
    const items = [...new Set(ids.map(id => this.item(sessionId, id)))];
    await this.flushSidecars();
    const plan = await rename.plan(s, items, config, captureDate, undo, { colors: this.settings().colors });
    const signature = hash(JSON.stringify(plan.rows));
    if (action === 'preview') return { rows: plan.rows, valid: plan.valid, signature };
    if (config?.signature && config.signature !== signature && plan.valid) throw new Error('The preview changed. Review the filenames again.');
    const result = await this.commitRename(s, items, plan);
    s.renameUndo = undo ? null : result.reverse;
    return { items: result.items, canUndo: !!s.renameUndo };
  }

  async relocateTether(sessionId, ids, { shootId, destination, direction, action, verify, persist }) {
    const s = this.get(sessionId);
    if (!s.tetherFolders || s.removable) throw new Error('Start a tethered session with session folders.');
    const undo = action?.paths;
    if (undo) ids = [...undo.keys()];
    if (!Array.isArray(ids) || !ids.length || ids.length > 100_000) throw new Error('Select photos to move.');
    const items = [...new Set(ids.map(id => this.item(sessionId, id)))];
    if (items.some(item => item.removable || !action && item.trashed)) throw new Error('Select available photos in the session folders.');
    await this.flushSidecars();
    const plan = await rename.plan(s, items, {}, null, undo, { destination, relocating: true });
    await verify(plan.moves);
    const result = await this.commitRename(s, items, plan, async () => {
      await verify(plan.moves);
      await persist(plan.moves, (s.rev || 0) + 1);
    });
    s.rev = (s.rev || 0) + 1;
    const entry = { relocation: action?.relocation || randomUUID(), shootId, paths: result.reverse };
    if (action) {
      const from = direction === 'redo' ? s.redo : s.undo, to = direction === 'redo' ? s.undo : s.redo;
      from.pop();
      to.push(entry);
    } else {
      s.undo.push(entry);
      if (s.undo.length > 500) s.undo.shift();
      s.redo = [];
    }
    return { rev: s.rev, upserts: result.items, relocation: entry.relocation };
  }

  async commitRename(s, items, plan, persist) {
    const paths = new Map(plan.moves.map(m => [m.from, m.to])), reverse = new Map();
    const changedIds = new Set(plan.moves.filter(m => m.from !== m.to).map(m => m.row.id));
    const changed = items.filter(item => changedIds.has(item.id));
    const before = new Map();
    for (const item of changed) {
      const shared = new Map(rename.sideNames(item).filter(key => plan.owners.get(key)?.size > 1).map(key => [key, plan.owners.get(key)]));
      reverse.set(item.id, { primary: paths.get(item.path), companion: paths.get(item.companion) || null, pairs: new Map(), shared });
      before.set(item, { path: item.path, companion: item.companion, name: item.name, group: item.group, storageId: item.storageId,
        sidecar: item.sidecar, sidecars: item.sidecars, renameSidecars: item.renameSidecars, exclusiveSidecar: item.exclusiveSidecar, contentRev: item.contentRev, tetherFolder: item.tetherFolder });
    }
    const recordIdentities = (committed) => {
      for (const { row, from, to, current, expected, restored, variableFileIds } of plan.moves) {
        if (!committed && !restored) continue;
        const receipt = current || expected, file = committed ? to : from;
        const item = s.byId.get(row.id);
        if (file === item.path) item.fileId = receipt.fileId;
        else if (file === item.companion) item.companionFileId = receipt.fileId;
        else item.renameSidecars.set(file, receipt);
        if (committed) reverse.get(row.id)?.pairs.set(to, { from, expected: receipt, variableFileIds });
        else {
          const prior = s.renameUndo?.get(row.id)?.pairs.get(from);
          if (prior && prior.expected.fileId === expected.fileId && prior.expected.mtimeMs === expected.mtimeMs && prior.expected.size === expected.size)
            prior.expected = receipt;
        }
      }
    };
    const reindex = () => {
      s.items.sort(itemOrder);
      s.byGroup.clear(); s.byPath.clear();
      for (const item of s.items) indexItem(s, item);
    };
    const cleanup = await rename.execute(plan, async () => {
      let saved = false;
      try {
        for (const item of changed) {
          const sidecarIndex = item.sidecars.indexOf(item.sidecar);
          item.path = paths.get(item.path);
          item.companion = paths.get(item.companion) || null;
          item.name = path.basename(item.path);
          item.storageId = hash(item.path).slice(0, 24);
          item.group = groupKey(item.path);
          if (s.tetherFolders) item.tetherFolder = this.tetherFolder(s.folder, item.path);
          item.sidecars = sidecarPaths(item.path).map((candidate, i) => paths.get(item.sidecars[i]) || candidate);
          item.sidecar = item.sidecars[Math.max(0, sidecarIndex)];
          item.renameSidecars = new Map([...item.renameSidecars].map(([file, stamp]) => [paths.get(file), stamp]));
          item.exclusiveSidecar = !item.renameSidecars.has(item.sidecar);
          item.contentRev = (item.contentRev || 0) + 1;
        }
        recordIdentities(true);
        reindex();
        await this.save(s);
        saved = true;
        await persist?.();
      } catch (error) {
        for (const [item, original] of before) Object.assign(item, original);
        reindex();
        if (saved) await this.save(s).catch(rollbackError => { error.message += '\n' + rollbackError.message; });
        throw error;
      }
    }).catch(error => {
      if (error.code === 'RENAME_RECOVERY') {
        this.sessions.delete(s.id);
        throw coded(error.code, error.message, { sessionClosed: true });
      }
      recordIdentities(false);
      throw error;
    });
    if (cleanup.length) {
      const message = 'Renamed files saved. Could not remove staging files:\n' + cleanup.join('\n');
      s.warnings.push(message); this.onWarning({ session: s.id, message });
    }
    return { items: changed.map(i => this.publicItem(i)), reverse };
  }

  sidecarItem(s, item) {
    const develop = item.develop ? { ...item.develop, settings: item.develop.settings ?? this.recipeSettings(item.develop.recipe) ?? null } : null;
    return { ...item, photoRoot: s.folder, develop };
  }

  // Autosave omits `folders`: every queued decision has a new time, so its sidecar is never current.
  async writeSidecar(s, item, settings, folders) {
    const renamed = s.renameUndo?.get(item.id)?.pairs.get(item.sidecar);
    if (renamed?.invalid) throw problem(item.sidecar);
    try {
      const { receipt, metadata, unchanged = false } = await writeXmp(item.sidecar, item, settings, renamed, folders);
      s.byId.get(item.id)?.renameSidecars.set(item.sidecar, receipt);
      if (renamed) renamed.expected = receipt;
      return { observed: metadata, unchanged };
    } catch (error) {
      if (renamed && ['ENOENT', 'FILE_CHANGED'].includes(error.code)) renamed.invalid = true;
      throw error;
    }
  }

  changed(s, items) {
    for (const item of items) item.modified = Math.max(Date.now(), (item.modified || 0) + 1);
    this.queueSidecars(s, items);
  }

  queueSidecars(s, items) {
    for (const item of items) if (!s.removable && !item.removable) this.pendingSidecars.set(s.id + ':' + item.id, { s, item });
    clearTimeout(this.sidecarTimer);
    this.sidecarTimer = setTimeout(() => { void this.flushSidecars(); }, 250);
    this.sidecarTimer.unref?.();
  }

  async flushSidecars() {
    clearTimeout(this.sidecarTimer);
    const pending = [...this.pendingSidecars.values()]; this.pendingSidecars.clear();
    this.sidecarWrites = this.sidecarWrites.catch(() => {}).then(async () => {
      if (!pending.length || !shouldWriteSidecars(this.settings(), false)) return;
      let protectedRoots;
      try { protectedRoots = await this.cardRoots(); }
      catch {
        for (const s of new Set(pending.map(job => job.s))) this.onWarning({ session: s.id, message: 'Could not check camera cards. Source XMP autosave skipped.' });
        return;
      }
      const owners = new Map(), updated = new Set();
      for (const { s } of pending) if (!owners.has(s.id)) {
        const counts = new Map();
        for (const item of s.items) counts.set(item.sidecar, (counts.get(item.sidecar) || 0) + 1);
        owners.set(s.id, counts);
      }
      await mapLimit(pending, 3, async ({ s, item }) => {
        const onCard = s.removable || item.removable || protectedRoots.some(root => inside(root, item.path));
        if (this.sessions.get(s.id) !== s || !s.byId.has(item.id) || !shouldWriteSidecars(this.settings(), onCard)) return;
        try {
          const root = await fs.stat(s.folder);
          if (`${root.dev}:${root.ino}` !== s.folderId || await fs.realpath(s.folder) !== s.folder) throw new Error('Photo folder changed; reopen it before writing XMP.');
          const source = await fs.lstat(item.path);
          if (!source.isFile() || await fs.realpath(item.path) !== item.path || `${source.dev}:${source.ino}` !== item.fileId || source.size !== item.size || source.mtimeMs !== item.mtimeMs) throw new Error('Photo changed; reopen it before writing XMP.');
          if (owners.get(s.id).get(item.sidecar) > 1) throw new Error('Multiple photos share this sidecar name.');
          const snapshot = this.sidecarItem(s, item);
          const { observed } = await this.writeSidecar(s, snapshot, this.settings());
          if (recordXmpWrite(item, snapshot, observed)) updated.add(s);
          this.stats.sidecarWrites++;
        } catch (e) {
          const warning = `${item.name}: XMP not written: ${e.message}`;
          if (!s.warnings.includes(warning)) { s.warnings.push(warning); this.onWarning({ session: s.id, message: warning }); }
        }
      });
      for (const session of updated) {
        try { await this.save(session); }
        catch (error) { this.onWarning({ session: session.id, message: `Could not save synchronized metadata: ${error.message}` }); }
      }
    });
    return this.sidecarWrites;
  }

  async close() {
    this.closing = true;
    await this.activeRename?.catch(() => {});
    await this.flushSidecars(); await this.writes;
  }

  // Opens a folder for tethering without rescanning a session that already covers it. Widening a
  // nonrecursive session to recursive carries its decisions by verified path and fingerprint,
  // including ones only ever stored in the session file (writeSidecars: never).
  async openEmptyOrExisting(folder, recursive = false, { removable = false, tetherFolders = null } = {}) {
    folder = await fs.realpath(folder);
    const covering = [...this.sessions.values()].find(s => s.folder === folder && !!s.tetherFolders === !!tetherFolders && (s.recursive || !recursive));
    if (covering) return this.publicSession(covering);
    await this.flushSidecars(); await this.writes.catch(() => {});
    const opened = await this.scan(folder, recursive, { removable, tetherFolders });
    if (!recursive || tetherFolders) return opened;
    let narrow = {};
    try { narrow = JSON.parse(await fs.readFile(path.join(this.dataDir, 'sessions', hash(folder + ':false') + '.json'), 'utf8')).decisions ?? {}; } catch {}
    const s = this.get(opened.id), carried = [];
    for (const item of s.items) {
      const cached = narrow[item.id];
      if (!cached || path.join(folder, cached.path || '') !== item.path || cached.fingerprint !== item.fingerprint || (cached.modified || 0) <= (item.modified || 0)) continue;
      restore(item, cached, folder); carried.push(item);
    }
    if (!carried.length) return opened;
    await this.save(s);
    return this.publicSession(s);
  }

  // Adds one published capture without rescanning: only its directory/stem group is regrouped,
  // with scan's pairing rules. Calls are serialized so revisions and deltas stay contiguous.
  ingestCapture(sessionId, payload) {
    const run = this.ingests.catch(() => {}).then(() => this.ingestNow(sessionId, payload));
    this.ingests = run;
    return run;
  }

  async ingestNow(sessionId, p) {
    const s = this.get(sessionId);
    if (!p || typeof p !== 'object' || typeof p.path !== 'string' || !path.isAbsolute(p.path)) throw coded('IO_ERROR', 'Invalid capture path.');
    const file = path.normalize(p.path), name = path.basename(file), dir = path.dirname(file);
    if (!SUPPORTED.has(path.extname(name).toLowerCase())) throw coded('UNSUPPORTED', `${name}: unsupported capture file type.`);
    const root = await fs.stat(s.folder).catch(() => null);
    if (!root || `${root.dev}:${root.ino}` !== s.folderId) throw coded('DEST_CHANGED', 'The capture folder has changed or is no longer available.');
    if (await fs.realpath(dir).catch(() => null) !== dir || !inside(s.folder, dir) || !s.recursive && dir !== s.folder || s.tetherFolders && this.tetherFolder(s.folder, file) !== 'Capture') throw coded('DEST_CHANGED', `${name} is outside the open folder.`);
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink()) throw coded('IO_ERROR', `${name} is not a regular file.`);
    const receipt = p.fileIdentity;
    if (receipt && (receipt.size !== undefined && receipt.size !== stat.size || receipt.ino !== undefined && String(receipt.ino) !== String(stat.ino) || receipt.dev !== undefined && String(receipt.dev) !== String(stat.dev))) throw coded('DEST_CHANGED', `${name} does not match its published receipt.`);
    const f = { path: file, name, size: stat.size, mtimeMs: stat.mtimeMs, fileId: `${stat.dev}:${stat.ino}` };
    const sidecars = [];
    for (const candidate of sidecarPaths(file)) { const info = await fs.lstat(candidate).catch(() => null); if (info?.isFile()) sidecars.push({ file: candidate, modified: info.mtimeMs, stamp: rename.stamp(info) }); }
    if (this.sessions.get(sessionId) !== s) throw coded('STALE_SESSION', 'This folder session has closed.');
    // Everything below runs without awaiting, so it sees and leaves a consistent session.
    const delta = this.applyCapture(s, f, p, sidecars), unsaved = s.unsavedCaptures ??= new Map();
    const changed = delta.upserts.length || delta.remap.length || delta.removedIds.length;
    // A capture applied in memory whose save failed is not done: its retry saves again and reports it.
    const result = changed ? delta : unsaved.has(file) ? this.refreshDelta(s, unsaved.get(file)) : delta;
    if (!changed && !unsaved.has(file)) return result;
    unsaved.set(file, result);
    await this.save(s);
    unsaved.delete(file);
    return result;
  }

  applyCapture(s, f, p, sidecars) {
    const capture = { exposureId: typeof p.exposureId === 'string' ? p.exposureId : undefined, ordinal: Number.isSafeInteger(p.ordinal) ? p.ordinal : undefined };
    const develop = p.develop ? { recipe: typeof p.develop.recipe === 'string' ? p.develop.recipe : null, settings: checkSettings(p.develop.settings ?? {}) } : null;
    const metadata = p.captureMetadata ? normalizeCaptureMetadata(p.captureMetadata) : undefined;
    const upserts = [], remap = [], removedIds = [];
    const firstArrival = !!capture.exposureId && !s.items.some(i => i.exposureId === capture.exposureId);
    const applyDevelop = item => {
      if (!develop || !item.raw || item.captureDevelop) return false;
      // An explicit Develop edit made before the RAW arrived wins over the frozen patch.
      if (!item.develop) item.develop = developState(develop);
      item.captureDevelop = true;
      return true;
    };
    const initialize = item => {
      const initial = p.initial || {}, patch = {};
      if (initial.pick === true) patch.flag = 'pick';
      if (Number.isInteger(initial.rating)) patch.rating = initial.rating;
      if (initial.color !== null && initial.color !== undefined) patch.color = initial.color;
      Object.assign(item, decision({ ...item, ...patch }), { edited: Object.keys(patch).length > 0, ...capture, captureMetadata: metadata });
      applyDevelop(item);
    };
    const relevant = item => item.edited || item.captureMetadata || item.develop || Object.hasOwn(item, 'metadataOverrides');
    let target;
    const knownId = s.byPath.get(f.path);
    if (knownId) {
      // A replayed event: the same file must still be the same file; it is never adopted otherwise.
      target = s.byId.get(knownId);
      const own = target.path === f.path ? { size: target.size, mtimeMs: target.mtimeMs, fileId: target.fileId } : { size: target.companionSize, mtimeMs: target.companionMtimeMs };
      if (own.size !== f.size || own.mtimeMs !== f.mtimeMs || own.fileId && own.fileId !== f.fileId) throw coded('DEST_CHANGED', `${f.name} changed on disk; it was not adopted as a capture.`);
      let changed = false;
      if (capture.exposureId && !target.exposureId) {
        if (!target.edited && !target.modified) initialize(target);
        else Object.assign(target, capture);
        changed = true;
      }
      if (target.exposureId === capture.exposureId && applyDevelop(target)) changed = true;
      if (changed) upserts.push(target);
    } else {
      const exclude = exclusionMap(this.pairingExclusions(s.folder));
      if (p.separate === true) exclude.set(f.path, null);
      const key = groupKey(f.path, exclude, f.fileId);
      const previous = [...(s.byGroup.get(key) || [])].map(id => s.byId.get(id)).filter(Boolean);
      const files = previous.flatMap(item => [{ path: item.path, name: item.name, size: item.size, mtimeMs: item.mtimeMs, fileId: item.fileId },
        ...(item.companion ? [{ path: item.companion, name: path.basename(item.companion), fileId: item.companionFileId, size: item.companionSize, mtimeMs: item.companionMtimeMs }] : [])]);
      const records = groupFiles([...files, f], { exclude });
      // Keep live references valid when a camera reuses a name freed by a batch rename.
      for (const record of records) {
        const known = s.byId.get(s.byPath.get(record.path));
        const stored = record.id;
        if (known?.path === record.path) record.id = known.id;
        else if (s.byId.has(record.id) || s.aliases.has(record.id)) record.id = randomUUID();
        if (record.id !== stored) record.storageId = stored;
      }
      const before = new Map(previous.map(item => [item.id, item])), after = new Set(records.map(r => r.id)), replaced = new Set();
      for (const record of records) {
        const old = before.get(record.id);
        if (old) {
          if (old.companion !== record.companion || old.fingerprint !== record.fingerprint) {
            unindexItem(s, old);
            for (const side of sidecars) old.renameSidecars.set(side.file, side.stamp);
            Object.assign(old, { companion: record.companion, companionFileId: record.companionFileId, companionSize: record.companionSize, companionMtimeMs: record.companionMtimeMs, fingerprint: record.fingerprint, group: record.group, contentRev: (old.contentRev || 0) + 1 });
            indexItem(s, old); upserts.push(old);
          }
          if (old.path === f.path || old.companion === f.path) { target = old; if (old.exposureId === capture.exposureId && applyDevelop(old) && !upserts.includes(old)) upserts.push(old); }
          continue;
        }
        const item = record;
        if (item.path === f.path) for (const side of sidecars) item.renameSidecars.set(side.file, side.stamp);
        if (item.path === f.path && sidecars.length) item.sidecar = sidecars.sort((a, b) => b.modified - a.modified)[0].file;
        // JPEG first: the RAW takes over the provisional row with every decision and reference.
        const donor = previous.find(old => !after.has(old.id) && item.companion === old.path);
        if (donor) {
          for (const [file, stat] of donor.renameSidecars) if (!item.renameSidecars.has(file)) item.renameSidecars.set(file, stat);
          Object.assign(item, decision(donor), metadataState(donor), { sidecarMetadata: donor.sidecarMetadata, observedMetadata: donor.observedMetadata, modified: donor.modified, edited: donor.edited, develop: donor.develop ?? null, captureMetadata: donor.captureMetadata,
            exposureId: donor.exposureId ?? capture.exposureId, ordinal: donor.ordinal ?? capture.ordinal, contentRev: (donor.contentRev || 0) + 1, captureDevelop: donor.captureDevelop === true });
          if (!sidecars.length && item.sidecars.includes(donor.sidecar)) item.sidecar = donor.sidecar;
          if (item.exposureId === capture.exposureId) applyDevelop(item);
          this.remapItem(s, donor, item); replaced.add(donor.id); remap.push({ from: donor.id, to: item.id });
        } else if (item.path === f.path) {
          item.contentRev = 1;
          if (capture.exposureId) initialize(item);
        }
        s.byId.set(item.id, item); insertSorted(s.items, item); indexItem(s, item); upserts.push(item);
        if (item.path === f.path || item.companion === f.path) target = item;
      }
      for (const old of previous) if (!after.has(old.id) && !replaced.has(old.id)) {
        unindexItem(s, old); s.byId.delete(old.id); s.items.splice(s.items.indexOf(old), 1); removedIds.push(old.id);
      }
    }
    if (s.tetherFolders) for (const item of upserts) item.tetherFolder = 'Capture';
    if (upserts.length || remap.length || removedIds.length) {
      s.rev = (s.rev || 0) + 1;
      const touched = upserts.filter(relevant);
      if (touched.length) this.changed(s, touched);
    }
    const roles = Array.isArray(p.expectedRoles) ? p.expectedRoles : [];
    return { session: s.id, shootId: p.shootId ?? null, rev: s.rev || 0, exposureId: capture.exposureId ?? null, ordinal: capture.ordinal ?? null, itemId: target?.id ?? null,
      upserts: upserts.map(item => this.publicItem(item)), removedIds, remap, firstArrival: firstArrival && upserts.includes(target),
      pairState: target?.companion ? 'paired' : p.separate ? 'separate' : roles.includes('raw') && roles.includes('jpeg') ? 'waiting' : 'single' };
  }

  refreshDelta(s, delta) {
    const upserts = delta.upserts.map(item => s.byId.get(item.id)).filter(Boolean).map(item => this.publicItem(item));
    return { ...delta, rev: s.rev || 0, upserts, removedIds: delta.removedIds.filter(id => !s.byId.has(id)) };
  }

  remapItem(s, from, to) {
    unindexItem(s, from); s.byId.delete(from.id); s.items.splice(s.items.indexOf(from), 1);
    s.aliases.set(from.id, to.id);
    for (const [alias, id] of s.aliases) if (id === from.id) s.aliases.set(alias, to.id);
    for (const action of [...s.undo, ...s.redo]) for (const entry of action.batch || [action]) if (entry.id === from.id) entry.id = to.id;
    this.pendingSidecars.delete(s.id + ':' + from.id);
  }

  // Develop settings and external-editor hand-offs share the per-photo state.
  developGet(sessionId, imageId) {
    const item = this.item(sessionId, imageId);
    const linked = item.develop?.handoffs.some(r => r.path === item.develop.tiff && r.linked) || !!item.develop?.tiff && this.linkedHandoffs().has(path.resolve(item.develop.tiff).toLowerCase());
    return { id: item.id, name: item.name, raw: item.raw, ...(item.develop || { recipe: null, settings: null, tiff: null, editedBy: null }), linked: !!linked, edited: !!item.develop?.editedBy, missing: !!item.develop?.missing };
  }

  async developSet(sessionId, ids, { recipe = null, settings = null, adjustment, cropEdits, geometryEdits } = {}) {
    const s = this.get(sessionId);
    if (!Array.isArray(ids) || !ids.length || ids.length > 100_000) throw new Error('Choose photos to develop.');
    let items = [...new Set(ids.map(id => this.item(sessionId, id)))], rollback;
    if (adjustment !== undefined || cropEdits !== undefined || geometryEdits !== undefined) {
      let actions;
      const defaultRecipe = this.settings().defaultRecipe;
      const recipeFor = before => [before.recipe, defaultRecipe].find(id => id && this.recipeSettings(id)) || 'neutral';
      if (cropEdits !== undefined || geometryEdits !== undefined) {
        const [item] = items;
        const cropping = cropEdits !== undefined, edits = cropping ? cropEdits : geometryEdits;
        const group = cropping ? 'crop' : 'geometry';
        if (adjustment !== undefined || items.length !== 1 || !item.raw || item.trashed ||
            cropping && geometryEdits !== undefined || !Array.isArray(edits) || !edits.length || edits.length > 500) {
          throw new Error(cropping ? 'Invalid crop edits.' : 'Invalid perspective edits.');
        }
        let before = developAdjustments(item);
        const recipe = recipeFor(before);
        actions = edits.flatMap(edit => {
          const base = before.settings ?? this.recipeSettings(recipe) ?? {};
          if (!cropping && !validGeometryEdit(edit)) throw new Error('Invalid perspective settings.');
          const patch = cropping ? cropPatch(edit, base) : { geometry: { ...base.geometry, ...edit } };
          const settings = checkSettings({ ...base, ...patch });
          if (isDeepStrictEqual(base, settings)) return [];
          const after = { recipe, settings };
          const keys = Object.keys(patch);
          const beforeValues = Object.fromEntries(keys.filter(k => Object.hasOwn(base, k)).map(k => [k, base[k]]));
          const entry = { id: item.id, before, after, beforeValues, keys };
          before = after;
          return [{ batch: [entry], developGroup: group }];
        });
      } else {
        const { control, delta, asShot } = adjustment || {};
        const spec = speedEditSpecs.find(spec => spec.id === control);
        if (!spec || !Number.isFinite(delta) || Math.abs(delta) > spec.max - spec.min || items.some(item => !item.raw || item.trashed)) throw new Error('Invalid Speed Edit adjustment.');
        const group = control.split('.')[0], batch = items.flatMap(item => {
          const before = developAdjustments(item), wb = group === 'wb' ? asShot?.[item.id] : null;
          if (group === 'wb' && ![wb?.temp, wb?.tint].every(Number.isFinite)) throw new Error('Photo white balance is unavailable.');
          const recipe = recipeFor(before), settings = before.settings ?? this.recipeSettings(recipe) ?? {};
          const next = speedEditChange(spec, settings, wb && { temp:wb.temp, tint:wb.tint }, delta).settings;
          if (next === settings) return [];
          const beforeValues = settings[group] || {};
          const keys = Object.keys(next[group]).filter(key => !isDeepStrictEqual(next[group][key], beforeValues[key]));
          return [{ id: item.id, before, after: { recipe, settings: checkSettings(next) }, beforeValues, keys }];
        });
        actions = batch.length ? [{ batch, developGroup:group }] : [];
      }
      if (!actions.length) return { items: [] };
      const changes = actions.at(-1).batch.map(entry => {
        const item = this.item(sessionId, entry.id);
        const before = item.develop;
        setDevelopAdjustments(item, entry.after, (item.develop?.revision || 0) + 1);
        return { item, before, after:item.develop };
      });
      items = changes.map(change => change.item);
      const redo = s.redo, emptyRedo = [];
      s.undo.push(...actions);
      const oldest = s.undo.splice(0, Math.max(0, s.undo.length - 500));
      s.redo = emptyRedo;
      rollback = () => {
        const index = s.undo.indexOf(actions.at(-1)), reverted = [];
        if (index < 0) return;
        if (index === s.undo.length - 1 && s.redo === emptyRedo) s.redo = redo;
        for (const action of actions) {
          const at = s.undo.indexOf(action);
          if (at >= 0) s.undo.splice(at, 1);
        }
        s.undo.unshift(...oldest);
        s.undo.splice(0, Math.max(0, s.undo.length - 500));
        for (const { item, before, after } of changes) if (item.develop === after) { item.develop = before; reverted.push(item); }
        this.changed(s,reverted);
      };
    } else {
      if (recipe !== null && (typeof recipe !== 'string' || recipe.length > 80)) throw new Error('Unknown recipe.');
      settings = settings === null ? null : checkSettings(settings);
      for (const item of items) setDevelopAdjustments(item, { recipe, settings });
    }
    this.changed(s, items);
    try { await this.save(s); } catch (error) { rollback?.(); throw error; }
    return { items: items.map(item => ({ id: item.id, ...developSummary(item.develop) })) };
  }

  // Called only by the shell after it writes a hand-off or detects an external save.
  async developMark(sessionId, imageId, { tiff, edited, editedBy, exported, exportedStamp: confirmedStamp } = {}) {
    const s = this.get(sessionId), item = this.item(sessionId, imageId);
    const next = { ...(item.develop || {}) };
    if (typeof tiff === 'string') { next.tiff = tiff; next.editedBy = null; next.exported = false; }
    if (editedBy) { next.editedBy = editedBy; next.exported = false; }
    else if (edited === true) { next.editedBy = 'dehancer'; next.exported = false; }
    if (exported === true) next.exported = true;
    next.revision = (item.develop?.revision || 0) + (exported === true ? 0 : 1);
    next.handoffs = [...(next.handoffs || [])];
    if (next.tiff) {
      const previous = next.handoffs.find(r => r.path === next.tiff);
      const realPath = typeof tiff !== 'string' && previous ? previous.realPath : await fs.realpath(next.tiff).catch(() => next.tiff);
      const stat = typeof tiff === 'string' || exported === true ? await fs.stat(next.tiff).catch(()=>null) : null;
      const stamp = stat ? {bytes:stat.size,mtime:stat.mtimeMs} : null;
      const exportedStamp = next.exported ? (confirmedStamp || stamp || previous?.exportedStamp || null) : null;
      const writtenStamp = typeof tiff === 'string' ? stamp : previous?.writtenStamp || null;
      const record = { path: next.tiff, realPath, editedBy: next.editedBy || null, exported: !!next.exported, exportedStamp, writtenStamp, ...(previous?.linked ? { linked: true } : {}) };
      next.handoffs = [...next.handoffs.filter(r => r.path !== next.tiff), record];
    }
    item.develop = developState(next);
    this.changed(s, [item]);
    await this.save(s);
    return { id: item.id, ...developSummary(item.develop) };
  }

  async decide(sessionId, imageId, patch, operation) {
    const result = await this.saveDecisions(sessionId, [imageId], patch, operation, false);
    return result.items[0];
  }

  decideMany(sessionId, ids, patch, operation) {
    return this.saveDecisions(sessionId, ids, patch, operation, true);
  }

  async saveDecisions(sessionId, ids, patch, operation, batchHistory) {
    const s = this.get(sessionId);
    if (!Array.isArray(ids) || !ids.length || ids.length > 100_000) throw new Error('Choose photos to edit.');
    const items = [...new Set(ids.map(id => this.item(sessionId, id)))];
    const batch = [], changed = [];
    for (const item of items) {
      const before = decision(item), after = { ...before };
      const requested = decision({ ...before, ...patch });
      let apply = false;
      for (const key of Object.keys(before)) {
        if (!patch || !Object.hasOwn(patch, key)) continue;
        // A lost acknowledgement may arrive after Undo or a different decision.
        if (operation?.previous) {
          const expected = operation.previous[key];
          const alreadyApplied = item.decisionOperations?.[key] === operation.id || item.edited && before[key] === requested[key];
          const newerSnapshot = operation.modified !== undefined && operation.modified !== item.modified;
          if (alreadyApplied || newerSnapshot || !Array.isArray(expected) || !expected.includes(before[key])) continue;
        }
        after[key] = requested[key];
        if (typeof operation?.id === 'string') (item.decisionOperations ||= {})[key] = operation.id;
        apply = true;
      }
      if (apply) {
        batch.push({ id: item.id, before, after });
        changed.push(item);
        Object.assign(item, after, { edited: true });
      }
    }
    if (batch.length) {
      s.undo.push(batchHistory ? { batch } : batch[0]);
      if (s.undo.length > 500) s.undo.shift();
      s.redo = [];
      this.changed(s, changed);
    }
    await this.save(s);
    return { items: items.map(item => ({ id: item.id, ...decision(item), edited: item.edited, ...(operation ? { modified: item.modified } : {}) })) };
  }

  async editMetadata(sessionId, ids, patch) {
    const s = this.get(sessionId);
    if (!Array.isArray(ids) || !ids.length || ids.length > 100_000) throw new Error('Choose photos to edit.');
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('Invalid metadata edit.');
    const fields = {}, operations = {};
    for (const [key, value] of Object.entries(patch)) {
      if (textFields.includes(key)) fields[key] = text(value, key === 'caption' ? 8192 : 1024);
      else if (key === 'addKeyword' || key === 'removeKeyword') {
        operations[key] = text(value, 128);
        if (!operations[key]) throw new Error('Enter a keyword.');
      } else throw new Error('Unknown metadata field.');
    }
    const original = [...new Set(ids.map(id => this.item(sessionId, id)))];
    const keywords = Object.keys(operations).length > 0;
    const embedded = keywords ? await mapLimit(original, 3, item =>
      item.metadataOverrides?.keywords || item.sidecarMetadata?.keywords ? {} : this.embeddedMetadata(item)) : [];
    if (s !== this.get(sessionId)) throw coded('STALE_SESSION', 'This folder session has changed.');
    const batch = [], items = [];
    for (const [index, requested] of original.entries()) {
      const item = this.item(sessionId, requested.id), before = item.metadataOverrides || null;
      const next = { ...before, ...fields };
      if (keywords) {
        const current = descriptive(item, embedded[index], this.settings().metadata).keywords;
        const words = current.filter(word => word !== operations.removeKeyword);
        if (operations.addKeyword && !words.includes(operations.addKeyword)) words.push(operations.addKeyword);
        if (words.length > 100) throw new Error('Use at most 100 keywords.');
        if (words.length !== current.length || words.some((word, i) => word !== current[i])) next.keywords = words;
      }
      if (JSON.stringify(before || {}) === JSON.stringify(next)) continue;
      items.push(item);
      batch.push({ id: item.id, before: { metadataOverrides: before }, after: { metadataOverrides: next } });
    }
    if (!batch.length) {
      await this.save(s);
      return { items: original.map(item => ({ id: item.id, ...metadataState(item) })) };
    }
    const patches = batch.map((entry, i) => applyMetadataOverrides(items[i], entry.after.metadataOverrides));
    s.undo.push({ batch });
    if (s.undo.length > 500) s.undo.shift();
    s.redo = [];
    this.changed(s, items);
    await this.save(s);
    return { items: patches };
  }

  async history(sessionId, direction, includeChangedFields = false) {
    const s = this.get(sessionId);
    const from = direction === 'redo' ? s.redo : s.undo;
    const to = direction === 'redo' ? s.undo : s.redo;
    const action = from.at(-1);
    if (!action || action.relocation) return null;
    from.pop();
    to.push(action);
    const items = (action.batch || [action]).map(entry => {
      const item = this.item(sessionId, entry.id);
      if (action.developGroup) {
        const next = restoreDevelopAdjustment(item, entry, action.developGroup, direction === 'redo');
        if (!isDeepStrictEqual(next, developAdjustments(item))) setDevelopAdjustments(item, next, (item.develop?.revision || 0) + 1);
        return { id: item.id, ...developSummary(item.develop) };
      }
      const patch = direction === 'redo' ? entry.after : entry.before;
      if (Object.hasOwn(patch, 'metadataOverrides')) return applyMetadataOverrides(item, patch.metadataOverrides);
      Object.assign(item, patch, { edited: true });
      const result = { id: item.id, ...decision(item), edited: true };
      if (includeChangedFields) result.changedFields = Object.keys(patch).filter(key => entry.before[key] !== entry.after[key]);
      return result;
    });
    this.changed(s, items.map(i => this.item(sessionId, i.id)));
    await this.save(s);
    return action.developGroup ? { items, develop: true, ...(action.developGroup === 'crop' && { crop: true }),
      ...(action.developGroup === 'geometry' && { perspective: true }) }
      : action.batch ? { items } : items[0];
  }

  async exportXmp(sessionId, settings = this.settings()) {
    await this.flushSidecars();
    const s = this.get(sessionId);
    // Snapshot decisions so keystrokes during export do not change the current batch.
    const items = s.items.filter(i => i.edited || i.modified && (i.develop || i.captureMetadata || Object.hasOwn(i, 'metadataOverrides'))).map(i => this.sidecarItem(s, i));
    const failures = [], paths = new Map(), folders = new Map();
    // A same-stem second RAW format must never silently overwrite another decision.
    for (const item of s.items) {
      const count = (paths.get(item.sidecar) ?? 0) + 1;
      paths.set(item.sidecar, count);
    }
    let written = 0, unchanged = 0, saveBaseline = false;
    await mapLimit(items, 3, async item => {
      try {
        if (paths.get(item.sidecar) > 1) throw new Error('Multiple RAWs share this sidecar name; rename them before exporting.');
        const result = await this.writeSidecar(s, item, settings, folders);
        const current = s.byId.get(item.id);
        if (current && recordXmpWrite(current, item, result.observed)) saveBaseline = true;
        if (result.unchanged) unchanged++; else written++;
      } catch (e) { failures.push({ name: item.name, reason: e.message }); }
    });
    if (saveBaseline) await this.save(s);
    return { written, unchanged, failures };
  }

  // Lists the files to delete for each photo, image first, so a failure there
  // leaves its companion untouched. Every file is checked against what the
  // scan saw: a swapped card or a folder replaced by a symlink must not let a
  // stale session delete files the user never reviewed. Changed photos are
  // returned in `skipped` and nothing of theirs is deleted.
  // XMP sidecars are listed separately with their owners, because same-stem
  // RAWs share one; delete a sidecar only once all its owners are gone.
  async deletionPlan(sessionId, ids) {
    await this.flushSidecars();
    const s = this.get(sessionId);
    if (!Array.isArray(ids) || !ids.length || ids.length > 100_000) throw new Error('Choose photos to delete.');
    const changed = 'Changed since the folder was opened; open the folder again.';
    let root;
    try { root = await fs.stat(s.folder); if (await fs.realpath(s.folder) !== s.folder) root = null; } catch { root = null; }
    if (!root || `${root.dev}:${root.ino}` !== s.folderId) throw new Error('The photo folder has changed or is no longer available. Open it again.');
    const lstat = async file => { try { const stat = await fs.lstat(file); return stat.isFile() ? stat : null; } catch { return null; } };
    const unchanged = async item => {
      const dir = path.dirname(item.path);
      try { if (await fs.realpath(dir) !== dir) return false; } catch { return false; }
      const image = await lstat(item.path);
      if (!image || `${image.dev}:${image.ino}` !== item.fileId || image.size !== item.size || image.mtimeMs !== item.mtimeMs) return false;
      if (!item.companion) return true;
      const companion = await lstat(item.companion);
      return !companion || companion.size === item.companionSize && companion.mtimeMs === item.companionMtimeMs;
    };
    const doomed = [...new Set(ids.map(id => this.item(sessionId, id)))];
    const checked = await mapLimit(doomed, 8, async item => ({ item, ok: await unchanged(item) }));
    const photos = [], skipped = [], deleting = new Set();
    for (const { item, ok } of checked) {
      if (!ok) { skipped.push({ id: item.id, name: item.name, reason: changed }); continue; }
      deleting.add(item.id);
      photos.push({ id: item.id, name: item.name, files: [item.path, ...(item.companion && await lstat(item.companion) ? [item.companion] : [])] });
    }
    const owners = new Map();
    for (const item of s.items) for (const file of item.sidecars) {
      if (!owners.has(file)) owners.set(file, []);
      owners.get(file).push(item.id);
    }
    const sidecars = [];
    for (const [file, ids] of owners) {
      // A sidecar still used by a photo that stays (or was skipped) is kept.
      if (ids.every(id => deleting.has(id)) && await lstat(file)) sidecars.push({ file, owners: ids });
    }
    return { folder: s.folder, removable: !!s.removable, photos, sidecars, skipped };
  }

  // Drops deleted photos from the session, its undo history and its saved decisions.
  async forget(sessionId, ids) {
    const s = this.get(sessionId), gone = new Set(ids.map(id => s.byId.has(id) ? id : s.aliases.get(id) ?? id));
    s.items = s.items.filter(item => !gone.has(item.id));
    for (const id of gone) { const item = s.byId.get(id); if (item) unindexItem(s, item); s.byId.delete(id); }
    for (const [from, to] of s.aliases) if (gone.has(to)) s.aliases.delete(from);
    const keep = actions => actions.flatMap(action => {
      if (action.relocation) return [...action.paths.keys()].some(id => gone.has(id)) ? [] : [action];
      if (!action.batch) return gone.has(action.id) ? [] : [action];
      const batch = action.batch.filter(entry => !gone.has(entry.id));
      return batch.length ? [{ ...action, batch }] : [];
    });
    s.undo = keep(s.undo); s.redo = keep(s.redo);
    await this.save(s);
    return { removed: [...gone] };
  }

  manifest(sessionId) {
    const s = this.get(sessionId);
    return { version: 1, folder: s.folder, created: new Date().toISOString(), images: s.items.map(i => ({
      file: i.path, companion: i.companion, sidecar: i.sidecar, ...decision(i), ...metadataState(i) })) };
  }
}

function photoPaths(items) {
  return items.flatMap(i => [i.path, i.companion, i.develop?.tiff,
    ...(i.develop?.handoffs || []).flatMap(r => [r.path, r.realPath])]).filter(Boolean);
}
module.exports = { Library, photoPaths, groupFiles, groupKey, RAW, JPEG, SUPPORTED, hash, coded, inside };
