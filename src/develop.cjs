// Develop recipes and per-photo develop state. Rendering happens in the Tauri shell (src-tauri/src/develop.rs,
// Lightcraft's engine); this side stores what to render and plans where exports go.
const fs = require('node:fs/promises');
const path = require('node:path');
const { constants } = require('node:fs');
const { createHash, randomUUID } = require('node:crypto');
const { atomicWrite } = require('./xmp.cjs');
const { normalizeSettings } = require('./preferences.cjs');
const { renderName, needsCapture, validStem } = require('./renderer/naming.js');
const { FORMATS, options: exportOptions } = require('./renderer/export.js');

// Recipes hold partial Lightcraft develop settings (crates/develop/src/settings.rs field names), applied over
// PhotoCull's base: Lightcraft's raw defaults with sharpening and noise reduction off and the lens profile on.
const BUILTIN_RECIPES = [
  { id: 'neutral', name: 'Neutral', builtin: true, settings: { profile: { id: 'lc.neutral' } } },
  { id: 'camera', name: 'Camera look', builtin: true, settings: { profile: { id: 'lc.color' } } },
  // Derived from Dehancer's ACR quick guide; adjusted for Lightcraft's tone mapping (see docs/recipes-export.md).
  { id: 'dehancer-guide', name: 'Flat base (for film emulation)', builtin: true,
    settings: { profile: { id: 'lc.color' }, light: { exposure: 0, contrast: -25, highlights: -30, blacks: 25 } } },
];
const MAX_SETTINGS_BYTES = 64 * 1024;
const MAX_RECIPE_FILE_BYTES = 1024 * 1024;
const isObject = value => !!value && typeof value === 'object' && !Array.isArray(value);

function checkSettings(settings) {
  if (!isObject(settings)) throw new Error('Invalid develop settings.');
  const visit = (value, depth = 0) => {
    if (depth > 24 || typeof value === 'number' && !Number.isFinite(value)) throw new Error('Invalid develop settings.');
    if (value && typeof value === 'object') {
      for (const [key, child] of Object.entries(value)) {
        if (['__proto__', 'prototype', 'constructor'].includes(key)) throw new Error('Invalid develop settings key.');
        visit(child, depth + 1);
      }
    } else if (value !== null && !['number', 'boolean', 'string'].includes(typeof value)) throw new Error('Invalid develop settings.');
  };
  visit(settings);
  if (Buffer.byteLength(JSON.stringify(settings)) > MAX_SETTINGS_BYTES) throw new Error('Develop settings are too large.');
  if ('light' in settings && !isObject(settings.light)) throw new Error('Invalid light settings.');
  for (const [key, min, max] of [['exposure', -5, 5], ...['contrast','highlights','shadows','whites','blacks'].map(k => [k, -100, 100])]) {
    if (settings.light && key in settings.light && (!Number.isFinite(settings.light[key]) || settings.light[key] < min || settings.light[key] > max)) throw new Error('Invalid light adjustment.');
  }
  return structuredClone(settings);
}

function checkName(name) {
  if (typeof name !== 'string' || !name.trim() || name.length > 80 || /[\u0000-\u001f]/.test(name)) throw new Error('Enter a recipe name.');
  return name.trim();
}

class RecipeStore {
  constructor(settingsFolder) {
    this.folder = path.join(settingsFolder, 'recipes');
    this.user = [];
    this.warning = '';
  }

  async init() {
    await fs.mkdir(this.folder, { recursive: true });
    for (const name of await fs.readdir(this.folder)) {
      if (!/^[\da-f-]{36}\.json$/i.test(name)) continue;
      try {
        const file = path.join(this.folder, name), stat = await fs.lstat(file);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_SETTINGS_BYTES * 2) continue;
        const recipe = JSON.parse(await fs.readFile(file, 'utf8'));
        this.user.push({ id: name.slice(0, -5), name: checkName(recipe.name), settings: checkSettings(recipe.settings) });
      } catch { this.warning = 'Some develop recipes could not be read.'; }
    }
    this.user.sort((a, b) => a.name.localeCompare(b.name));
  }

  list() { return [...structuredClone(BUILTIN_RECIPES), ...structuredClone(this.user)]; }

  get(id) { return this.list().find(recipe => recipe.id === id) || null; }

  async save({ id, name, settings }) {
    name = checkName(name); settings = checkSettings(settings);
    if (BUILTIN_RECIPES.some(r => r.id === id)) throw new Error('Built-in recipes cannot be changed. Save a new recipe instead.');
    if (id !== undefined && id !== null && !/^[\da-f-]{36}$/i.test(id)) throw new Error('Unknown recipe.');
    if (this.list().some(r => r.id !== id && r.name.toLowerCase() === name.toLowerCase())) throw new Error('A recipe with that name already exists.');
    const recipe = { id: id || randomUUID(), name, settings };
    await atomicWrite(path.join(this.folder, recipe.id + '.json'), JSON.stringify(recipe, null, 2));
    this.user = [...this.user.filter(r => r.id !== recipe.id), recipe].sort((a, b) => a.name.localeCompare(b.name));
    return structuredClone(recipe);
  }

  uniqueName(name) {
    name = checkName(name); let candidate = name;
    for (let n = 2; this.list().some(r => r.name.toLowerCase() === candidate.toLowerCase()); n++) candidate = `${name.slice(0, 72)} (${n})`;
    return candidate;
  }

  async duplicate(id) {
    const recipe = this.get(id); if (!recipe) throw new Error('Unknown recipe.');
    return this.save({ name: this.uniqueName(recipe.name), settings: recipe.settings });
  }

  async importFile(file) {
    checkRecipePath(file);
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_RECIPE_FILE_BYTES) throw new Error('Recipe file is too large or is not a regular file.');
    const rows = parseRecipeFile(await fs.readFile(file, 'utf8'));
    const saved = [];
    for (const row of rows) saved.push(await this.save({ name: this.uniqueName(row.name), settings: row.settings }));
    return saved;
  }

  async exportFile(file, id = null) {
    checkRecipePath(file);
    const rows = id ? [this.get(id)] : this.user;
    if (rows.length > 100) throw new Error('Use at most 100 recipes per bundle.');
    if (rows.some(r => !r)) throw new Error('Unknown recipe.');
    const recipe = r => ({ type: 'photocull-recipe', version: 1, name: r.name, settings: checkSettings(r.settings) });
    const data = JSON.stringify(id ? recipe(rows[0]) : { type: 'photocull-recipe-bundle', version: 1, recipes: rows.map(recipe) }, null, 2);
    if (Buffer.byteLength(data) > MAX_RECIPE_FILE_BYTES) throw new Error('Recipe bundle is too large. Export recipes separately.');
    const stat = await fs.lstat(file).catch(e => { if (e.code === 'ENOENT') return null; throw e; });
    if (stat && (!stat.isFile() || stat.isSymbolicLink())) throw new Error('Choose a regular recipe file.');
    await atomicWrite(file, data);
    return file;
  }

  async remove(id) {
    if (!/^[\da-f-]{36}$/i.test(id)) throw new Error('Built-in recipes cannot be deleted.');
    await fs.rm(path.join(this.folder, id + '.json'), { force: true });
    this.user = this.user.filter(r => r.id !== id);
  }
}

function checkRecipePath(file) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || !/\.photocull-recipe\.json$/i.test(file)) throw new Error('Choose a .photocull-recipe.json file.');
}
function parseRecipeFile(data) {
  if (typeof data !== 'string' || Buffer.byteLength(data) > MAX_RECIPE_FILE_BYTES) throw new Error('Recipe file is too large.');
  const value = JSON.parse(data);
  if (!isObject(value) || value.version !== 1) throw new Error('Unsupported recipe version.');
  const rows = value.type === 'photocull-recipe-bundle' ? value.recipes : [value];
  if (!Array.isArray(rows) || rows.length > 100) throw new Error('Use at most 100 recipes per bundle.');
  return rows.map(r => {
    if (!isObject(r) || r.type !== 'photocull-recipe' || r.version !== 1) throw new Error('Invalid recipe schema.');
    return { name: checkName(r.name), settings: checkSettings(r.settings) };
  });
}

// Per-photo develop state as stored in the session: the recipe it started from, its own settings (null = the
// recipe's), the developed TIFF and which external editor saved an edit into it.
const fileStamp = input => isObject(input) && Number.isFinite(input.bytes) && Number.isFinite(input.mtime) ? { bytes:input.bytes, mtime:input.mtime } : null;
function developState(input) {
  if (!isObject(input)) return null;
  const state = {
    recipe: typeof input.recipe === 'string' && input.recipe.length <= 80 ? input.recipe : null,
    settings: isObject(input.settings) ? input.settings : null,
    tiff: typeof input.tiff === 'string' && (path.isAbsolute(input.tiff) || path.win32.isAbsolute(input.tiff)) ? input.tiff : null,
    editedBy: Object.hasOwn(input, 'editedBy') ? (typeof input.editedBy === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(input.editedBy) ? input.editedBy : null) : input.edited === true ? 'dehancer' : null,
    exported: input.exported === true,
    handoffs: Array.isArray(input.handoffs) ? input.handoffs.filter(r => isObject(r) && typeof r.path === 'string' && (path.isAbsolute(r.path) || path.win32.isAbsolute(r.path))).map(r => ({ path: r.path, realPath: typeof r.realPath === 'string' ? r.realPath : r.path, editedBy: typeof r.editedBy === 'string' ? r.editedBy : null, exported: r.exported === true, exportedStamp: fileStamp(r.exportedStamp), writtenStamp: fileStamp(r.writtenStamp), ...(r.linked === true ? { linked: true } : {}) })) : [],
    revision: Number.isSafeInteger(input.revision) && input.revision >= 0 ? input.revision : 0,
  };
  if (state.tiff && !state.handoffs.some(r => r.path === state.tiff)) state.handoffs.push({ path: state.tiff, realPath: state.tiff, editedBy: state.editedBy, exported: state.exported, exportedStamp: null, writtenStamp: null });
  return state.recipe || state.settings || state.tiff || state.handoffs.length ? state : null;
}

function presetFolderName(name) {
  name = name.trim().replace(/[<>:"/\\|?*\x00-\x1f\x7f]+/g, '-').replace(/[. ]+$/, '');
  if (!name) return 'Export';
  return validStem(name.replace(/[{}]/g, '-'), '') ? name : `Export - ${name}`;
}

async function verifyExportProfile(profile) {
  const missing = `ICC profile “${profile.description}” is missing or unreadable. Choose it again in Color space.`;
  const changed = `ICC profile “${profile.description}” has changed. Choose it again in Color space.`;
  if (!path.isAbsolute(profile.path)) throw new Error(missing);
  const file = await fs.open(profile.path, constants.O_RDONLY | (constants.O_NONBLOCK || 0)).catch(() => { throw new Error(missing); });
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw new Error(missing);
    if (stat.size !== profile.size) throw new Error(changed);
    const hash = createHash('sha256'), buffer = Buffer.allocUnsafe(64 * 1024);
    let size = 0;
    while (size <= profile.size) {
      const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, profile.size + 1 - size));
      if (!bytesRead) break;
      hash.update(buffer.subarray(0, bytesRead));
      size += bytesRead;
    }
    if (size !== profile.size || hash.digest('hex') !== profile.sha256) throw new Error(changed);
  } catch (error) {
    if (error.code) throw new Error(missing);
    throw error;
  } finally { await file.close(); }
}

async function planExportBatch(items, input) {
  const { folder, presets, captureDate, protectedPaths = [] } = input;
  if (!Array.isArray(presets) || presets.length < 2) throw new Error('Choose at least two export presets.');
  const jobs = normalizeSettings({ exportPresets: presets }).exportPresets.slice(0, presets.length);
  const profiles = new Map();
  for (const { options: { iccProfile } } of jobs) {
    if (iccProfile) profiles.set(JSON.stringify([iccProfile.path, iccProfile.size, iccProfile.sha256]), iccProfile);
  }
  for (const profile of profiles.values()) await verifyExportProfile(profile);
  const key = name => name.normalize('NFC').toLowerCase();
  const entries = await fs.readdir(folder, { withFileTypes: true }).catch(e => { if (e.code === 'ENOENT') return []; throw e; });
  const existing = new Map();
  for (const entry of entries) {
    const k = key(entry.name), matches = existing.get(k) || [];
    matches.push(entry); existing.set(k, matches);
  }
  const assigned = new Map(), taken = new Set();
  // Reserve explicitly named folders before falling back to preset names.
  for (const job of [...jobs.filter(p => p.subfolder), ...jobs.filter(p => !p.subfolder)]) {
    const base = presetFolderName(job.subfolder || job.name);
    for (let n = 1; ; n++) {
      const suffix = n === 1 ? '' : ` (${n})`;
      let stem = base;
      for (const ch of [...base].reverse()) {
        if (stem.length + suffix.length <= 120 && Buffer.byteLength(stem + suffix) <= 255) break;
        stem = stem.slice(0, -ch.length);
      }
      const candidate = stem.replace(/[. ]+$/, '') + suffix, k = key(candidate);
      const matches = existing.get(k) || [];
      const entry = matches.find(e => e.name === candidate) || matches[0];
      if (taken.has(k) || matches.length > 1 && entry.name !== candidate || entry && !entry.isDirectory()) continue;
      taken.add(k);
      assigned.set(job.id, entry?.name || candidate);
      break;
    }
  }
  const logos = jobs.map(p => p.options.watermark).filter(w => w.enabled && w.type === 'image' && path.isAbsolute(w.imagePath));
  const sources = await resolveExportSources(items, [...protectedPaths, ...logos.map(w => w.imagePath), ...Array.from(profiles.values(), p => p.path)]);
  const now = new Date(), plan = [];
  for (const preset of jobs) {
    const subfolder = assigned.get(preset.id), { naming, conflict, options } = preset;
    const rows = await planExportFiles(items, { folder, subfolder, naming, conflict, extension: FORMATS[options.format].extension, captureDate, cardRoots: input.cardRoots }, sources, now);
    plan.push({ ...preset, subfolder, rows });
  }
  return plan;
}

// Destination paths for an export: the naming template, an extension, an optional subfolder, and unique names
// when asked ("unique" adds -2, -3 … to names that exist or repeat; otherwise duplicates are reported).
async function planExport(items, input) {
  if (typeof input.folder !== 'string' || !path.isAbsolute(input.folder)) throw new Error('Choose an export folder.');
  const roots = Array.isArray(input.cardRoots) ? input.cardRoots.filter(root => typeof root === 'string' && path.isAbsolute(root)) : [];
  const absoluteRoots = roots.map(root => path.resolve(root));
  const resolvedRoots = await Promise.all(absoluteRoots.map(root => resolveExportFolder(root).catch(() => root)));
  const cardRoots = [...new Set([...absoluteRoots, ...resolvedRoots])];
  await checkExportFolder(input.folder, cardRoots);
  input = { ...input, cardRoots };
  if ('presets' in input) return planExportBatch(items, input);
  if (input.preset) {
    const preset = normalizeSettings({ exportPresets: [input.preset] }).exportPresets.find(p => p.id === input.preset.id);
    input = { naming: preset.naming, subfolder: preset.subfolder, conflict: preset.conflict, extension: FORMATS[preset.options.format].extension, ...input, options: preset.options };
  }
  const profile = input.options && exportOptions(input.options).iccProfile;
  if (profile) {
    await verifyExportProfile(profile);
    input = { ...input, protectedPaths: [...(input.protectedPaths || []), profile.path] };
  }
  return planExportFiles(items, input);
}

const exportPathKey = file => path.resolve(file).toLowerCase();
async function resolveExportFolder(folder) {
  try { return await fs.realpath(folder); }
  catch (error) {
    const parent = path.dirname(folder);
    if (error.code !== 'ENOENT' || parent === folder) throw error;
    return path.join(await resolveExportFolder(parent), path.basename(folder));
  }
}

async function checkExportFolder(folder, cardRoots) {
  const onCard = dir => cardRoots.some(root => {
    const rel = path.relative(root, dir);
    return rel === '' || rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
  });
  const error = "Choose a destination that isn't on a camera card.";
  if (onCard(folder)) throw new Error(error);
  const resolved = await resolveExportFolder(folder);
  if (onCard(resolved)) throw new Error(error);
  return resolved;
}

async function resolveExportSources(items, protectedPaths) {
  const sourcePaths = [...new Set([...protectedPaths, ...items.flatMap(i => [i.path, i.companion, i.develop?.tiff])].filter(Boolean))];
  const sources = new Set(sourcePaths.map(exportPathKey));
  // Sources and destinations must use the same resolved parents (e.g. /var -> /private/var on macOS).
  for (const file of sourcePaths) {
    try { sources.add(exportPathKey(await fs.realpath(file))); } catch (e) {
      if (e.code !== 'ENOENT') throw e;
      try { sources.add(exportPathKey(path.join(await fs.realpath(path.dirname(file)), path.basename(file)))); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
  }
  return sources;
}

async function planExportFiles(items, input, sources, now = new Date()) {
  let { folder, naming, subfolder = '', extension, conflict = 'unique', captureDate, protectedPaths = [], cardRoots } = input;
  if (!['jpg', 'jxl', 'tif', 'png', 'avif', 'webp'].includes(extension)) throw new Error('Invalid export format.');
  if (!['unique', 'skip', 'overwrite'].includes(conflict)) throw new Error('Invalid conflict option.');
  naming = normalizeSettings({ naming: naming || {} }).naming;
  subfolder = normalizeSettings({ folders: { mode: subfolder ? 'named' : 'flat', name: subfolder } }).folders.name;
  const dir = subfolder ? path.join(folder, subfolder) : folder;
  const key = exportPathKey;
  sources ??= await resolveExportSources(items, protectedPaths);
  const taken = new Map(), plan = [];
  const stat = async file => fs.lstat(file).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  // Resolve the existing parent to detect output folders aliased onto a source folder.
  const realDir = await checkExportFolder(dir, cardRoots);
  const diskNames = new Map((await fs.readdir(dir).catch(e => { if (e.code === 'ENOENT') return []; throw e; })).map(name => [key(path.join(dir, name)), path.join(dir, name)]));
  for (const [index, item] of items.entries()) {
    const row = { id: item.id, name: item.name };
    try {
      const captured = needsCapture(naming.template) ? await captureDate(item) : null;
      const { stem } = renderName(item.name, naming, index, { captured, now });
      let dest = path.join(dir, `${stem}.${extension}`);
      const occupied = async file => taken.has(key(file)) || sources.has(key(file)) || sources.has(key(path.join(realDir, path.basename(file)))) || diskNames.has(key(file)) || !!await stat(file);
      if (conflict === 'unique') for (let n = 2; await occupied(dest); n++) dest = path.join(dir, `${stem}-${n}.${extension}`);
      row.dest = dest;
      if (sources.has(key(dest)) || sources.has(key(path.join(realDir, path.basename(dest))))) throw new Error('Export would replace a source image or developed TIFF. Choose another folder or name.');
      const previous = taken.get(key(dest));
      if (previous) {
        previous.error = `Two photos would both be named ${path.basename(dest)}.`;
        throw new Error(previous.error);
      }
      taken.set(key(dest), row);
      if (diskNames.has(key(dest))) row.dest = dest = diskNames.get(key(dest));
      const existing = await stat(dest);
      if (existing && (!existing.isFile() || existing.isSymbolicLink())) throw new Error('Destination is not a regular file.');
      if (existing && conflict === 'skip') { row.skip = true; row.reason = 'Already exists'; }
    } catch (error) { row.error = error.message; }
    plan.push(row);
  }
  return plan;
}

module.exports = { RecipeStore, BUILTIN_RECIPES, developState, checkSettings, parseRecipeFile, planExport };
