const { inventory: handoffInventory, cleanup: cleanupHandoffs } = require('./handoffs.cjs');
const { testEditor, dehancerPreset } = require('./editors.cjs');
// PhotoCull backend. The Tauri shell runs this file under a bundled Node
// runtime and owns the window, dialogs and file deletion; everything that
// touches photos lives here.
//
// stdio protocol, one JSON object per line:
//   shell → backend   { id, method, params: [...] }
//   backend → shell   { id, ok: true, value } | { id, ok: false, error }
//                     { event, payload }
//                     { ready: { port, token } }      (once, at startup)
// Image bytes do not cross stdio: the renderer loads them from a
// token-protected HTTP server on 127.0.0.1.
//
// `node src/backend.cjs --web [--port N]` serves the renderer, RPC and events
// over the same HTTP server instead, so the UI can run in a plain browser for
// smoke tests and previews. Native dialogs and the trash are unavailable there.
//
// `node src/backend.cjs --server` is the self-hosted web app (docs/server.md):
// browsing is limited to the configured photo folders, deletion goes to a
// server trash folder and folders are prepared in the background.
const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const readline = require('node:readline');
const { randomBytes } = require('node:crypto');
const { gzipSync } = require('node:zlib');
const { Library, photoPaths, inside } = require('./library.cjs');
const { RecipeStore, planExport } = require('./develop.cjs');
const { planTiffs, writableFolder } = require('./develop-plan.cjs');
const { PriorityQueue, mapLimit } = require('./queue.cjs');
const { PreviewService } = require('./previews.cjs');
const { CullingService } = require('./culling.cjs');
const { TransferService } = require('./transfer.cjs');
const { BackupService } = require('./backup.cjs');
const { SettingsBundles } = require('./settings-bundle.cjs');
const { createLogger, diagnostics } = require('./diagnostics.cjs');
const { DeviceMonitor, discoverDevices } = require('./devices.cjs');
const { renderName, needsCapture } = require('./renderer/naming.js');
const { normalizeSettings } = require('./preferences.cjs');
const { SettingsStore } = require('./settings.cjs');
const { serverConfig, FolderRoots, allowedHost, createAuth, LOGIN_PAGE } = require('./server.cjs');
const { ServerTrash } = require('./server-trash.cjs');
const { exportContactSheet } = require('./contact-sheet.cjs');
const { PrepareJobs } = require('./prepare.cjs');
const { ExternalEdits } = require('./external-edits.cjs');
const { TetherService } = require('./tether.cjs');

const serverMode = process.argv.includes('--server') || process.env.PHOTOCULL_SERVER === '1';
const web = serverMode || process.argv.includes('--web');
const smoke = process.env.PHOTOCULL_SMOKE_TEST === '1';
// stdout carries the protocol; keep stray library logging off it.
console.log = console.info = console.debug = console.error;

const rendererDir = path.join(__dirname, 'renderer');
const RENDERER_FILES = new Map([['index.html', 'text/html'], ['styles.css', 'text/css'], ['app.js', 'text/javascript'],
  ['metadata-filter.js', 'text/javascript'], ['commands.js', 'text/javascript'], ['histogram.js', 'text/javascript'], ['develop.js', 'text/javascript'], ['export.js', 'text/javascript'],
  ['crop-geometry.js', 'text/javascript'], ['crop-tool.js', 'text/javascript'],
  ['perspective-geometry.js', 'text/javascript'], ['perspective-tool.js', 'text/javascript'],
  ['presentation.js', 'text/javascript'], ['naming.js', 'text/javascript'], ['image-view.js', 'text/javascript'], ['loupe.js', 'text/javascript'], ['culling.js', 'text/javascript'], ['survey.js', 'text/javascript'], ['bridge.js', 'text/javascript'], ['server.js', 'text/javascript'],
  ['contact-sheet-layout.js', 'text/javascript'], ['contact-sheet.js', 'text/javascript'], ['slideshow.js', 'text/javascript'],
  ['tether.js', 'text/javascript'], ['overlays.js', 'text/javascript'], ['focus-meter.js', 'text/javascript'],
  ['focus-mask-worker.js', 'text/javascript']]);

function defaultDataDir() {
  // Matches Electron's userData folder, which is named after productName
  // ("PhotoCull"), so existing settings and decisions carry over. Case matters
  // on Linux.
  const home = os.homedir();
  if (process.platform === 'win32') return path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'PhotoCull');
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'PhotoCull');
  return path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), 'PhotoCull');
}

async function start() {
  const dataDir = path.resolve(process.env.PHOTOCULL_DATA_DIR || defaultDataDir());
  const logger = createLogger(dataDir);
  const stderr=console.error.bind(console);
  console.error=(...args)=>{logger.write('error',...args);stderr(...args);};
  console.warn=(...args)=>{logger.write('warn',...args);stderr(...args);};
  console.log=console.info=console.debug=console.error;
  logger.write('info','PhotoCull sidecar started %s %s',process.version,process.platform);
  const config = serverMode ? serverConfig() : null;
  const roots = serverMode ? new FolderRoots(config.roots) : null;
  if (roots) await roots.init();
  const trash = config?.trash ? new ServerTrash({ dir: config.trash, roots, days: config.trashDays }) : null;
  if (trash) await trash.init();
  const auth = serverMode ? await createAuth({ password: config.password, dataDir }) : null;
  const token = randomBytes(24).toString('hex');
  const listeners = new Set();
  const send = (event, payload) => {
    if (web) for (const res of listeners) res.write(`event: ${event}\ndata: ${JSON.stringify(payload ?? null)}\n\n`);
    else process.stdout.write(JSON.stringify({ event, payload }) + '\n');
  };

  const settings = new SettingsStore(dataDir); await settings.init();
  if (config?.previewCacheGB && settings.value.previewCacheGB !== config.previewCacheGB) await settings.update({ previewCacheGB: config.previewCacheGB });
  let externalEdits, tether, previews;
  const library = new Library(dataDir, {
    keepSessions: serverMode ? 8 : 1, settings: () => settings.value, recipeSettings: id => recipes.get(id)?.settings,
    cardRoots: async () => [...new Set([...devices.devices, ...await cards()].map(device => device.root).concat(settings.value.manualCards))],
    embeddedMetadata: item => previews.metadata(item).then(data => data.index.embedded),
    linkedHandoffs: () => externalEdits?.linkedPaths || new Set(), pairingExclusions: () => tether?.exclusions() || [],
    captureExposure: file => tether?.captureExposure(file) ?? null, onWarning: warning => send('sidecar-warning', warning)
  });
  const transfers = new TransferService({ recipeSettings: id => recipes.get(id)?.settings, onProgress: value => send('copy-progress', value), captureDate: item => previews.metadata(item).then(data => data.captured) });
  const backups = new BackupService(dataDir, { onProgress: value => send('backup-progress', value) });
  const cards = smoke ? async () => process.env.PHOTOCULL_TEST_DEVICES ? JSON.parse(await fs.readFile(process.env.PHOTOCULL_TEST_DEVICES, 'utf8')) : [] : () => discoverDevices(settings.value);
  const devices = new DeviceMonitor({ discover: async () => { const found=await cards();if(!smoke)for(const device of found)device.backup=await backups.snapshot(device.root,'volume:'+device.identity).catch(()=>null);return found; }, onChange: value => send('devices-changed', value) });
  const GB = 1024 ** 3;
  previews = new PreviewService(path.join(dataDir, 'previews'), { rendering: settings.value.rawRendering, maxDiskBytes: settings.value.previewCacheGB * GB, onState: status => send('preview-state', status) });
  externalEdits = new ExternalEdits(library, previews.exif, () => settings.value); await externalEdits.init();

  const culling = new CullingService(library,previews,() => settings.value);
  // A card inserted since the last poll still counts, so this asks the system afresh.
  const onCard = async (folder, { cameraOnly = false } = {}) => {
    const real = await fs.realpath(folder);
    const within = list => list.some(device => (!cameraOnly || device.camera !== false) && inside(device.root, real));
    return !cameraOnly && settings.value.manualCards.some(root => inside(root, real)) || within(devices.devices) || within(await cards());
  };
  // Copying and deleting must not overlap: a copy could read a photo that a
  // deletion is removing. The shell brackets each deletion with
  // deletion-plan (which takes the lock) and deletion-end.
  let deleting = false, relocating = null, relocationMessage;
  const recipes = new RecipeStore(settings.folder);
  await recipes.init();
  const bundles = new SettingsBundles(settings, recipes);
  let backupRename = null;
  const renameExclusive = (from, to) => new Promise((resolve, reject) => {
    backupRename = { resolve, reject };
    process.stdout.write(JSON.stringify({ backupRename: { from, to } }) + '\n');
  });
  tether = new TetherService({ dataDir, library, recipes, settings: () => settings.value, presets: () => settings.presets, send, isCard: onCard, renameExclusive, exif: previews.exif,
    dimensions: (session, id) => previews.dimensions(previewPhoto(library.item(session, id))),
    onDelta: delta => { for (const id of [...delta.upserts.map(i => i.id), ...delta.remap.map(r => r.from)]) previews.invalidatePhoto({ id }); } });
  await tether.init();
  const requireIdle = () => { if(importing || relocating || deleting || transfers.active || backups.active || tether.busy())throw new Error('Wait for the current file operation to finish.'); };
  // A bound shoot owns the open Library: another folder, a card or a settings import waits until tethering stops.
  const requireUntethered = message => { if (tether.active()) throw new Error(message); };
  // Opening a folder or card and binding a shoot never overlap: a scan waits for every bind
  // queued before it, and a bind waits for the scans already running.
  const scans = new Set();
  let binds = Promise.resolve();
  const scanning = async (message, work) => {
    for (let seen; seen !== binds;) { seen = binds; await seen; }
    requireUntethered(message);
    const run = work();
    scans.add(run);
    try { return await run; } finally { scans.delete(run); }
  };
  const bindTether = args => {
    const run = binds.then(async () => { await Promise.allSettled([...scans]); requireIdle(); return tether.bind(...args); });
    binds = run.catch(() => {});
    return run;
  };
  const backupSource = async source => { if(typeof source !== 'string' || !path.isAbsolute(source))throw new Error('Choose a card or folder.');const real=await fs.realpath(source);if(!(await fs.stat(real)).isDirectory())throw new Error('Choose a folder.');return real; };
  previews.editorName = id => settings.value.editors.find(e=>e.id===id)?.name;
  let contactSheet = null;
  let importing=false;
  const previewPhoto = photo => photo.develop?.missing ? { ...photo, develop: null } : photo;
  let fileRequests = 0;
  const relocateFiles = async (session, ids, run, { allowedRequests = 0, kind = 'move' } = {}) => {
    if (closing) throw new Error('PhotoCull is closing.');
    requireIdle();
    if (scans.size || fileRequests > allowedRequests) throw new Error('Wait for the current file operation to finish.');
    if (!Array.isArray(ids) || ids.length > 100_000) throw new Error('Select photos first.');
    let finish, items;
    relocating = new Promise(resolve => { finish = resolve; });
    relocationMessage = kind === 'rename' ? 'Wait for the batch rename to finish.' : 'Wait for the photos to finish moving.';
    try {
      const folder = library.get(session);
      if (!folder.removable) {
        const roots = [...new Set([...devices.devices, ...await cards()].map(d => d.root).concat(settings.value.manualCards))];
        const photos = ids.map(id => library.item(session, id));
        if (photos.some(photo => roots.some(root => inside(root, photo.path)))) throw new Error('Moving or renaming photos is unavailable on camera cards.');
        items = photos;
        await previews.suspendHandoffs(items);
        await Promise.allSettled([...previews.metadataJobs.values(), previews.sources.idle(), previews.renders.queue.idle()]);
      }
      return await run();
    } finally {
      if (items) previews.resumeHandoffs(items);
      relocating = null; finish();
    }
  };
  const renameBatch = (action, session, ids, config) => {
    if (closing) throw new Error('PhotoCull is closing.');
    requireIdle();
    requireUntethered('Stop tethering before renaming photos.');
    if (scans.size || fileRequests) throw new Error('Wait for the current file operation to finish.');
    const run = () => library.batchRename(session, ids, config, action, item => previews.metadata(item));
    if (action === 'preview') return run();
    const selected = action === 'undo' ? [...(library.get(session).renameUndo?.keys() || [])] : ids;
    return relocateFiles(session, selected, run, { kind: 'rename' });
  };
  // Works through the photos one by one and replies with those finished after a moment; the page asks again for the rest.
  // A slow photo holds up nothing already answered, and a reply without answers shows that the connection is alive.
  const answerMany = method => async (session, ids) => {
    if (!Array.isArray(ids) || ids.length > 1000) throw new Error('Invalid photo selection.');
    const after = ms => new Promise(resolve => setTimeout(resolve, ms)), moment = after(100), limit = after(5000), answers = [];
    for (let bytes = 0; answers.length < ids.length && bytes < 64 * 1024;) {
      library.get(session);
      const id = ids[answers.length], work = call(method, [session, id]).then(value => ({ id, value }), error => ({ id, error: error.message }));
      const answer = await Promise.race([work, answers.length ? moment : limit]);
      if (!answer) break;
      answers.push(answer); bytes += JSON.stringify(answer).length;
    }
    return answers;
  };
  const allMetadata = answerMany('metadata');
  // ExifTool needs at least 7 ms for a photo besides opening it. Reading headers first pays off only while two at a time stay below that.
  // Every read that takes longer uses up the folder's allowance. Once that is gone ExifTool answers instead, in the same request:
  // a page has few connections, and a thumbnail would take the free one and hold up the photo on the stage.
  const HEADER_READS = 2, HEADER_MS = 7, HEADER_ALLOWANCE_MS = 100;
  const headerReads = new PriorityQueue(HEADER_READS), headerAllowance = new WeakMap();
  const firstMetadata = async (session, ids) => {
    if (!Array.isArray(ids) || ids.length > 1000) throw new Error('Invalid photo selection.');
    if (relocating) await relocating;
    const folder = library.get(session), answers = [], end = performance.now() + 100;
    const allowance = () => headerAllowance.get(folder) ?? HEADER_ALLOWANCE_MS, spend = ms => headerAllowance.set(folder, Math.min(HEADER_ALLOWANCE_MS, allowance() - ms));
    let bytes = 0, giveUp;
    const tooSlow = new Promise(resolve => { giveUp = resolve; });
    const read = async id => {
      if (allowance() <= 0 || answers.length && (bytes >= 64 * 1024 || performance.now() > end)) return;
      const asked = performance.now(), late = setTimeout(() => { spend(Infinity); giveUp(); }, HEADER_MS + allowance());
      // The queue counts a read until it ends, also when nobody waits for it any more.
      const value = await headerReads.add(Symbol(id), 0, () => previews.firstMetadata(previewPhoto(library.item(session, id)), () => allowance() <= 0)).catch(() => null);
      clearTimeout(late); spend(performance.now() - asked - HEADER_MS);
      const answer = value ? { id, value } : { id };
      answers.push(answer); bytes += JSON.stringify(answer).length;
    };
    // The first photo goes alone and shows how fast the drive is.
    await Promise.race([tooSlow, read(ids[0]).then(() => mapLimit(ids.slice(1), HEADER_READS, read))]);
    return answers.length || allowance() > 0 ? answers : allMetadata(session, ids);
  };
  const methods = {
    'app-info': async () => ({ name: 'PhotoCull', version: require('../package.json').version, license: 'MIT',
      copyright: 'Copyright (C) 2026 Filip Biljic', notices: await fs.readFile(path.join(__dirname, '..', 'THIRD_PARTY_NOTICES.md'), 'utf8') }),
    'workspace-info': () => ({ smoke, welcome: !smoke || process.env.PHOTOCULL_TEST_WELCOME === '1' }),
    'settings-bundle-export': (file,options) => { requireIdle();return bundles.export(file,options); },
    'settings-bundle-preview': (input,options) => { requireIdle();return bundles.preview(input,options); },
    'settings-bundle-apply': async token => { requireIdle();requireUntethered('Stop tethering before importing settings.');importing=true;let result;try{result=await bundles.apply(token);}finally{importing=false;}previews.setPolicy(settings.value.rawRendering);await previews.setDiskLimit(settings.value.previewCacheGB * GB);return result; },
    'diagnostics': details => diagnostics(dataDir,settings.value,details),
    'log-folder': () => logger.folder,
    'manual-card': async source => { requireIdle();const root=await backupSource(source);await settings.update({manualCards:[...new Set([...settings.value.manualCards,root])]});return devices.refresh(); },
    'backup-start': async (source,destination,options={}) => {
      requireIdle(); source=await backupSource(source);requireIdle();
      const device=devices.devices.find(d=>d.root===source);
      return backups.start(source,destination,{identity:device ? 'volume:'+(device.identity||device.id) : 'folder:'+source,label:device?.label || path.basename(source),template:options.template || settings.value.backupTemplate});
    },
    'backup-status': async source => { requireIdle();source=await backupSource(source);const device=devices.devices.find(d=>d.root===source);return backups.status(source,device ? 'volume:'+(device.identity||device.id) : 'folder:'+source); },
    'backup-cancel': () => backups.cancel(),
    // Develop (rendering is in the shell, src-tauri/src/develop.rs).
    'recipes': () => ({ recipes: recipes.list(), defaultRecipe: settings.value.defaultRecipe, warning: recipes.warning }),
    'save-recipe': recipe => recipes.save(recipe || {}),
    'delete-recipe': id => recipes.remove(id),
    'duplicate-recipe': id => recipes.duplicate(id),
    'import-recipes': file => recipes.importFile(file),
    'export-recipes': (file, id) => recipes.exportFile(file, id),
    'develop-get': async (session, id) => {
      const state = library.developGet(session, id);
      if (state.tiff && !await fs.stat(state.tiff).then(s => s.isFile(), () => false)) { state.missing = true; state.edited = false; }
      const recipe = recipes.get(state.recipe) || recipes.get(settings.value.defaultRecipe) || recipes.get('neutral');
      return { ...state, recipe: recipe.id, recipeSettings: recipe.settings, settings: state.settings ?? recipe.settings };
    },
    'develop-set': (session, ids, value) => library.developSet(session, ids, value || {}),
    'external-edit-proposals': session => externalEdits.discover(session),
    'external-edit-decide': async (session, ids, accept) => {
      requireIdle();
      const result = await externalEdits.decide(session, ids, accept);
      for (const item of result.items) previews.invalidatePhoto(library.item(session, item.id));
      return result;
    },
    'develop-folder': async session => {
      const s = library.get(session);
      const folder = settings.value.handoffFolder;
      const valid = folder && await writableFolder(folder);
      return { folder: s.removable || settings.value.handoffAlways ? (valid ? folder : null) : path.join(s.folder, settings.value.handoffSubfolder), removable: s.removable };
    },
    'develop-folder-check': async folder => { if (!await writableFolder(folder)) throw new Error('Choose an existing writable TIFF folder.'); return folder; },
    'develop-plan': async (session, ids, folder, extension = 'tif') => {
      if (!Array.isArray(ids) || !ids.length || ids.length > 100_000) throw new Error('Choose RAW photos to send.');
      return planTiffs([...new Set(ids)].map(id => library.item(session, id)), folder, library.get(session).items, extension, externalEdits.linkedPaths);
    },
    'make-folder': async folder => {
      if (typeof folder !== 'string' || !path.isAbsolute(folder)) throw new Error('Invalid folder.');
      await fs.mkdir(folder, { recursive: true });
      return folder;
    },
    'export-plan': async (session, ids, options) => {
      const s = library.get(session);
      if (!Array.isArray(ids) || !ids.length || ids.length > 100_000) throw new Error('Choose photos to export.');
      const items = [...new Set(ids)].map(id => library.item(session, id));
      if (items.some(item => item.trashed)) throw new Error('Photos in Trash cannot be exported.');
      return planExport(items, { ...(options || {}), protectedPaths: photoPaths(s.items), captureDate: item => previews.metadata(item).then(data => data.captured) });
    },
    // Shell-only: Lightcraft's AVIF muxer carries EXIF but omits XMP. The file is still staged.
    'export-embed-xmp': async (file, xmp) => {
      if (typeof file !== 'string' || !path.isAbsolute(file) || !file.endsWith('.avif.partial') || typeof xmp !== 'string' || xmp.length > 1024 * 1024) throw new Error('Invalid staged export metadata.');
      const stat = await fs.lstat(file);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Staged export is not a regular file.');
      const result = await previews.exif.write(file, { XMP: xmp }, ['-overwrite_original']);
      if (result.warnings?.length) throw new Error(result.warnings.join('; '));
      const handle = await fs.open(file, 'r+');
      try { await handle.sync(); } finally { await handle.close(); }
    },
    // Only the shell calls these two.
    'develop-context': async (session, id) => {
      const item = library.item(session, id);
      const stat=item.develop?.tiff ? await fs.stat(item.develop.tiff).catch(()=>null) : null;
      return { file: item.path, name: item.name, raw: item.raw, tiff: item.develop?.tiff ?? null, editedBy: item.develop?.editedBy ?? null, linked: library.developGet(session, id).linked, handoffStamp: stat ? {bytes:stat.size,mtime:stat.mtimeMs} : null };
    },
    'editor-context': id => { const editor = settings.value.editors.find(e => e.id === id); if (!editor) throw new Error('Choose a saved editor.'); return editor; },
    'editor-preset': () => dehancerPreset(),
    'editor-test': editor => testEditor(editor),
    'handoff-usage': session => handoffInventory(library.get(session)),
    'handoff-prepare': (session, ids) => previews.suspendHandoffs(ids.map(id=>library.item(session,id))),
    'handoff-release': (session, ids) => previews.resumeHandoffs(ids.map(id=>library.item(session,id))),
    'handoff-clean': async (session, token, allowUnexported) => {
      const items=library.get(session).items;
      await previews.suspendHandoffs(items);
      try { return await cleanupHandoffs(library, session, token, allowUnexported); }
      finally { previews.resumeHandoffs(items); }
    },
    'handoff-exported': async (session, records) => {
      const ids=[];
      for (const record of records) {
        const item=library.item(session,record.id),file=item.develop?.tiff;
        if (!file || file!==record.path) continue;
        const stat=await fs.stat(file).catch(()=>null);
        if (!stat || record.stamp?.bytes!==stat.size || record.stamp?.mtime!==stat.mtimeMs) continue;
        await library.developMark(session,record.id,{exported:true,exportedStamp:record.stamp});ids.push(record.id);
      }
      if (!settings.value.deleteHandoffsAfterExport) return null;
      const items=ids.map(id=>library.item(session,id));
      await previews.suspendHandoffs(items);
      try { const usage = await handoffInventory(library.get(session)); return await cleanupHandoffs(library, session, usage.token, false, ids); }
      finally { previews.resumeHandoffs(items); }
    },
    'develop-mark': async (session, id, mark) => { const result=await library.developMark(session, id, mark || {}); previews.invalidatePhoto(library.item(session,id)); return result; },
    'scan': async (folder, recursive) => {
      if (typeof folder !== 'string' || !folder) throw new Error('Choose a photo folder.');
      return scanning('Stop tethering before opening another folder.', async () => library.scan(folder, !!recursive));
    },
    'devices': () => devices.refresh(),
    'open-device': id => scanning('Card auto-open is paused while tethering.', async () => {
      const device = devices.devices.find(d => d.id === id);
      if (!device) throw new Error('This card is no longer connected.');
      const session = await library.scan(device.photoRoot, true, { removable: true });
      return { ...session, deviceId: device.id, deviceRoot: device.root };
    }),
    'test-destination': () => smoke ? process.env.PHOTOCULL_TEST_DESTINATION || null : null,
    'copy-picks': (session, destination, options) => deleting || backups.active || tether.busy() ? Promise.reject(new Error('Wait for the current file operation to finish.')) : transfers.copy(library.get(session), destination, { ...options, metadataSettings: settings.value,
      naming: options?.naming || settings.value.naming, folders: options?.folders || settings.value.folders, embedMetadata: options?.embedMetadata ?? settings.value.copyMetadata }),
    'batch-rename-preview': (...args) => renameBatch('preview', ...args),
    'batch-rename-apply': (...args) => renameBatch('apply', ...args),
    'batch-rename-undo': session => renameBatch('undo', session),
    'naming-preview': async (session, naming, id = null, extension = null) => {
      naming = normalizeSettings({ naming }).naming;
      const items = library.get(session).items;
      const item = id ? library.item(session, id) : items.find(i => i.flag === 'pick' && !i.trashed) || items[0];
      if (!item) return '';
      const captured = needsCapture(naming.template) ? (await previews.metadata(item)).captured : null;
      if (extension !== null && !['jpg', 'jxl', 'tif', 'png', 'avif', 'webp'].includes(extension)) throw new Error('Invalid export format.');
      const rendered = renderName(item.name, naming, 0, { captured });
      return extension ? `${rendered.stem}.${extension}` : rendered.filename;
    },
    'cancel-copy': () => transfers.cancel(),
    'decide': (session, id, patch, operation) => library.decide(session, id, patch, operation),
    'decide-many': (session, ids, patch, operation) => library.decideMany(session, ids, patch, operation),
    'edit-metadata': (session, ids, patch) => library.editMetadata(session, ids, patch),
    'analysis-source': (session,id) => culling.source(session,id),
    'analysis-store': (session,id,key,score) => culling.store(session,id,key,score),
    'keep-sharpest': (session,ids) => deleting ? Promise.reject(new Error('Wait for the deletion to finish.')) : culling.keep(session,ids),
    'history': (session, direction, fields, expectedMove) => {
      const s = library.get(session), action = (direction === 'redo' ? s.redo : s.undo).at(-1);
      if (expectedMove && action?.relocation !== expectedMove) throw new Error('Undo more recent changes first.');
      if (!action?.relocation) return library.history(session, direction, fields);
      const ids = [...action.paths.keys()];
      return relocateFiles(session, ids, () => tether.movePhotos(action.shootId, session, ids, null, { direction, action }), { allowedRequests: 1 });
    },
    'metadata': (session, id, kind = 'preview') => previews.metadata(previewPhoto(library.item(session, id)), kind),
    'metadata-many': (session, ids, first) => first ? firstMetadata(session, ids) : allMetadata(session, ids),
    // size: the photo's real oriented pixel size (or null), for loupe zoom percentages.
    'preview-status': async (session, id, kind = 'preview', original = false) => {
      const photo = library.item(session, id), item = original ? { ...photo, develop: null } : previewPhoto(photo);
      return { ...previews.status(item, kind), size: await previews.dimensions(item) };
    },
    'settings': async patch => {
      const snapshot = patch === undefined || patch === null ? settings.snapshot() : await settings.update(patch);
      if (previews.policy !== snapshot.rawRendering) previews.setPolicy(snapshot.rawRendering);
      if (previews.maxDiskBytes !== snapshot.previewCacheGB * GB) await previews.setDiskLimit(snapshot.previewCacheGB * GB);
      return snapshot;
    },
    'save-preset': (name, value) => settings.savePreset(name, value),
    'delete-preset': id => settings.removePreset(id),
    'settings-folder': () => settings.folder,
    'preview-settings': async value => {
      if (value !== undefined && value !== null) { await settings.update({ rawRendering: value }); previews.setPolicy(value); }
      return { rawRendering: previews.policy, revision: previews.revision };
    },
    'preview-cache': () => previews.diskUsage(),
    'clear-preview-cache': () => previews.clearDisk(),
    'retry-preview': async (session, id) => { await previews.retry(previewPhoto(library.item(session, id))); },
    'focus': (session, ids) => {
      if (!Array.isArray(ids) || ids.length > 8) throw new Error('Invalid focus selection.');
      previews.focus(ids.map(id => previewPhoto(library.item(session, id))));
    },
    'visible': (session, ids) => {
      if (!Array.isArray(ids) || ids.length > 128) throw new Error('Invalid visible image selection.');
      const proposed = serverMode ? [] : externalEdits.list(session).map(p => p.itemId);
      previews.visible([...new Set([...ids, ...proposed])].map(id => previewPhoto(library.item(session, id))));
    },
    'export-xmp': (session, profile) => library.exportXmp(session, profile ? normalizeSettings(profile) : settings.value),
    // Only the shell calls this, with a path from a native save dialog.
    'write-manifest': async (session, file) => {
      if (typeof file !== 'string' || !path.isAbsolute(file)) throw new Error('Choose where to save the decisions.');
      await fs.writeFile(file, JSON.stringify(library.manifest(session), null, 2));
      return file;
    },
    ...(!web && {
      'export-contact-sheet': async (session, ids, options, file) => {
        if (contactSheet) throw new Error('A contact sheet is already being exported.');
        const source = library.get(session);
        let photos = source.items;
        if ((options?.scope ?? 'selection') === 'selection') {
          if (!Array.isArray(ids)) throw new Error('Invalid photo selection.');
          photos = [...new Set(ids.map(id => library.item(session, id)))];
        }
        const controller = new AbortController();
        const job = exportContactSheet({ photos, options, file, previews, protectedPaths: photoPaths(source.items),
          isCard: folder => source.removable && inside(source.folder, folder) || onCard(folder),
          colors: settings.value.colors, metadata: settings.value.metadata, signal: controller.signal,
          onProgress: progress => send('contact-sheet-progress', progress) });
        contactSheet = { controller, job };
        try { return await job; } finally { contactSheet = null; }
      },
      'contact-sheet-cancel': () => contactSheet?.controller.abort(new Error('Contact sheet export canceled.')),
    }),
    'session-folder': session => library.get(session).folder,
    'deletion-plan': async (session, ids) => {
      if (deleting) throw new Error('Another deletion is already running.');
      if (backups.active || transfers.active) throw new Error('Wait for the copy to finish.');
      if (tether.busy()) throw new Error('Wait for tethered transfers to finish.');
      deleting = true;
      try { return await library.deletionPlan(session, ids); } catch (error) { deleting = false; throw error; }
    },
    'deletion-end': () => { deleting = false; },
    'forget': (session, ids) => library.forget(session, ids),
    // Tethering (src/tether.cjs). Camera and ingest methods stay private to the native shell.
    'tether-state': session => tether.state(session),
    'tether-shoots': () => tether.recentShoots(),
    'tether-library': (shootId, session) => tether.libraryState(shootId, session),
    'tether-move': (shootId, session, ids, from) => relocateFiles(session, ids, () => tether.movePhotos(shootId, session, ids, from)),
    'tether-config': (shootId, configRev, patch) => tether.config(shootId, configRev, patch),
    'tether-counter': (shootId, configRev, op, value) => tether.counter(shootId, configRev, op, value),
    'tether-name-preview': (shootId, input) => tether.namePreview(shootId, input ?? {}),
    'tether-primary': (shootId, session, input) => tether.primary(shootId, session, input),
    'stats': () => ({ ...previews.stats, ...previews.renders.stats, memoryMB: Math.round(previews.memoryBytes / 1024 ** 2), cacheDir: previews.cacheDir }),
  };
  if (!web) {
    // Shell-only: never registered for --web or --server, and absent from Rust's renderer allowlist.
    Object.assign(methods, {
      'tether-check-destination': (root, folderId) => tether.checkDestination(root, folderId),
      'tether-resume-target': shootId => tether.resumeTarget(shootId),
      'tether-bind': (...args) => bindTether(args),
      'tether-backup-location': (...args) => tether.backupLocation(...args),
      'tether-hot-folder': (...args) => tether.hotFolderControl(...args),
      'tether-set-location': (...args) => tether.setLocation(...args),
      'tether-request': (...args) => tether.request(...args),
      'tether-accept': (...args) => tether.accept(...args),
      'tether-member': (...args) => tether.member(...args),
      'tether-reserve': (...args) => tether.reserve(...args),
      'tether-ingest': (...args) => tether.ingest(...args),
      'tether-journal': (...args) => tether.journal(...args),
      'tether-backfill': (...args) => tether.backfill(...args),
      'tether-card-recovery': (...args) => tether.mountedCardControl(...args),
      'tether-session-frame': (...args) => tether.sessionFrame(...args),
      'tether-asset': (...args) => tether.asset(...args),
    });
  }
  const prepare = new PrepareJobs({ library, previews, culling, photo: (session, id) => previewPhoto(library.item(session, id)), onProgress: value => send('prepare-progress', value) });
  if (serverMode) {
    // The folder a reloaded page returns to, kept across restarts and updates.
    const lastFile = path.join(dataDir, 'server-last-session.json');
    let lastSession = await fs.readFile(lastFile, 'utf8').then(JSON.parse).catch(() => null);
    const copyPicks = methods['copy-picks'];
    const open = async (folder, recursive) => {
      const session = await library.scan(await roots.resolve(folder), !!recursive);
      prepare.start(session.id);
      return session;
    };
    // The compose file owns the cache size; a browser cannot change it until the next restart.
    const saveSettings = methods['settings'];
    Object.assign(methods, {
      'settings': patch => {
        if (patch && config.previewCacheGB) { patch = { ...patch }; delete patch.previewCacheGB; }
        return saveSettings(patch);
      },
      'server-info':() => ({ roots: roots.roots.map(r => ({ name: r.name, path: r.path })), trash: !!trash, trashDays: config.trashDays }),
      'browse': folder => roots.browse(folder || null),
      'scan': async (folder, recursive) => {
        const session = await open(folder, recursive);
        lastSession = { folder: session.folder, recursive: !!recursive };
        await fs.writeFile(lastFile, JSON.stringify(lastSession)).catch(error => console.warn('Could not save the last folder: %s', error.message));
        return session;
      },
      'last-session': () => lastSession,
      'prepare-folder': async (folder, recursive) => prepare.status((await open(folder, recursive)).id),
      'prepare-status': () => prepare.list(),
      'prepare-cancel': session => prepare.cancel(session),
      'sharpness': (session, id) => culling.score(session, id),
      'sharpness-many': answerMany('sharpness'),
      'devices': () => [],
      'open-device': () => { throw new Error('Camera cards are not available on the server.'); },
      'copy-picks': async (session, destination, options) => copyPicks(session, await roots.resolve(destination), options),
    });
  }
  if (web) {
    // Without the desktop shell, deletion happens here: into the server trash when one is
    // configured, otherwise permanently.
    methods['delete-photos'] = async (session, ids, mode) => {
      if (mode !== 'permanent' && !(mode === 'trash' && trash)) throw new Error(serverMode ? 'No server trash is configured.' : 'Moving to the trash needs the desktop app.');
      const remove = mode === 'trash' ? file => trash.move(file) : file => fs.rm(file);
      const plan = await methods['deletion-plan'](session, ids);
      try {
        const deleted = [], failures = [...plan.skipped];
        for (const photo of plan.photos) {
          try { await remove(photo.files[0]); } catch (error) { failures.push({ name: photo.name, reason: error.message }); continue; }
          deleted.push(photo.id);
          for (const file of photo.files.slice(1)) await remove(file).catch(error => failures.push({ name: path.basename(file), reason: error.message }));
        }
        const gone = new Set(deleted);
        for (const sidecar of plan.sidecars) {
          if (sidecar.owners.every(id => gone.has(id))) await remove(sidecar.file).catch(error => failures.push({ name: path.basename(sidecar.file), reason: error.message }));
        }
        let warning = null;
        if (deleted.length) await library.forget(session, deleted).catch(error => { warning = `Deleted, but PhotoCull could not save the session: ${error.message}`; });
        return { deleted, failures, warning };
      } finally { deleting = false; }
    };
  }
  // What a browser may ask the server for. Everything else names arbitrary
  // files (dialogs, settings bundles, editors) or belongs to the desktop app.
  const SERVER_METHODS = new Set(['app-info', 'workspace-info', 'server-info', 'browse', 'scan', 'last-session', 'prepare-folder', 'prepare-status', 'prepare-cancel',
    'sharpness', 'sharpness-many', 'analysis-source', 'keep-sharpest', 'devices', 'open-device', 'test-destination', 'copy-picks', 'naming-preview', 'cancel-copy', 'decide', 'decide-many', 'edit-metadata',
    'history', 'metadata', 'metadata-many', 'preview-status', 'settings', 'save-preset', 'delete-preset', 'preview-settings', 'preview-cache', 'retry-preview',
    'focus', 'visible', 'export-xmp', 'forget', 'stats', 'delete-photos', 'recipes', 'handoff-usage', 'develop-get']);
  const relocationConflicts = new Set(['scan', 'open-device', 'copy-picks', 'deletion-plan', 'tether-bind', 'manual-card', 'backup-start',
    'export-xmp', 'decide', 'decide-many', 'edit-metadata', 'history', 'keep-sharpest', 'develop-set', 'develop-mark', 'handoff-clean',
    'handoff-exported', 'external-edit-decide', 'forget', 'settings-bundle-apply']);
  const sourceReads = new Set(['metadata', 'preview-status', 'retry-preview', 'naming-preview', 'analysis-source', 'analysis-store',
    'export-plan', 'develop-plan', 'develop-context', 'external-edit-proposals', 'batch-rename-preview']);
  const call = async (method, params) => {
    if (relocating && sourceReads.has(method)) await relocating;
    const conflicts = relocationConflicts.has(method);
    if (conflicts && relocating) throw new Error(relocationMessage);
    if (serverMode && !SERVER_METHODS.has(method)) throw new Error(`${method} is not available on the server.`);
    if(importing && ['settings','save-preset','delete-preset','save-recipe','delete-recipe','duplicate-recipe','import-recipes'].includes(method) && params?.[0] !== undefined)throw new Error('Wait for settings import to finish.');
    if (!Object.hasOwn(methods, method)) throw new Error(`Unknown request: ${method}`);
    if (conflicts) fileRequests++;
    try { return await methods[method](...(Array.isArray(params) ? params : [])); } catch(error) { logger.write('error','%s: %s',method,error.message);throw error; }
    finally { if (conflicts) fileRequests--; }
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const [, route, ...rest] = url.pathname.split('/');
    // Reject other hostnames so a web page cannot reach this server through DNS rebinding.
    if (serverMode ? !allowedHost(req.headers.host, config.hostnames) : !/^(127\.0\.0\.1|localhost):\d+$/.test(req.headers.host || '')) { res.writeHead(403).end(); return; }
    if (serverMode && route === 'login' && req.method === 'POST') {
      let body = ''; for await (const chunk of req) { body += chunk; if (body.length > 4096) break; }
      const ok = auth.required && auth.check(new URLSearchParams(body).get('password') || '');
      res.writeHead(303, { Location: ok ? '/' : '/?login=failed', ...(ok ? { 'Set-Cookie': auth.cookie } : {}) }).end(); return;
    }
    // A custom header cannot be sent cross-site without CORS approval, which this server never gives.
    const authorized = serverMode ? auth.valid(req) && (req.method !== 'POST' || req.headers['x-photocull'] === '1')
      : url.searchParams.get('t') === token || req.headers['x-photocull-token'] === token;
    if (serverMode && !authorized && req.method === 'GET' && (!route || route === 'index.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }).end(LOGIN_PAGE(url.searchParams.has('login'))); return;
    }
    try {
      if (route === 'image' && authorized) {
        if (relocating) await relocating;
        const [session, id, kind] = rest;
        const photo = library.item(session, id), proposal = url.searchParams.get('proposal');
        if (proposal && serverMode) throw new Error('External edits need the desktop app.');
        const item = proposal ? await externalEdits.preview(session, proposal) : url.searchParams.get('original') === '1' ? { ...photo, develop: null } : previewPhoto(photo);
        // cached=1 only returns already generated images (404 otherwise);
        // prefetch=N ranks look-ahead work below anything on screen.
        const rank = Number(url.searchParams.get('prefetch')) || 0;
        const data = url.searchParams.has('cached') ? await previews.peek(item, kind)
          : kind === 'full' && url.searchParams.has('slideshow') ? await previews.getForPresentation(item, kind)
          : await previews.get(item, kind, kind === 'thumb' ? 1 : url.searchParams.has('prefetch') ? Math.max(2, Math.min(9, 10 - rank)) : 100);
        if (!data) { res.writeHead(404, { 'Cache-Control': 'no-store' }).end(); return; }
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=31536000, immutable', 'Content-Length': data.length });
        res.end(data); return;
      }
      if (web && route === 'rpc' && req.method === 'POST' && authorized) {
        let body = ''; for await (const chunk of req) { body += chunk; if (body.length > 4 * 1024 ** 2) throw new Error('Request too large.'); }
        const { method, params } = JSON.parse(body);
        let reply;
        try { reply = { ok: true, value: await call(method, params) ?? null }; } catch (error) { reply = { ok: false, error: error.message, ...(error.detail ? { errorDetail: error.detail } : {}) }; }
        // Index replies would compete with photos on a slow link. A larger reply would hold up other requests while it is compressed.
        const text = JSON.stringify(reply), pack = text.length > 1024 && text.length < 256 * 1024 && /\bgzip\b/.test(req.headers['accept-encoding']);
        res.writeHead(200, { 'Content-Type': 'application/json', ...(pack ? { 'Content-Encoding': 'gzip' } : {}) }).end(pack ? gzipSync(text, { level: 1 }) : text); return;
      }
      if (web && route === 'events' && authorized) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' }); res.write(': ready\n\n');
        listeners.add(res); req.on('close', () => listeners.delete(res)); return;
      }
      if (serverMode && authorized && route === 'server-config.js') {
        res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(`window.__PHOTOCULL_SERVER__=${JSON.stringify(methods['server-info']())};`); return;
      }
      const name = web && req.method === 'GET' && rest.length === 0 ? route || 'index.html' : null;
      if (name && RENDERER_FILES.has(name) && (authorized || !serverMode) && (name !== 'server.js' || serverMode)) {
        let body = await fs.readFile(path.join(rendererDir, name));
        // The page's CSP allows same-origin scripts only, so the server's settings arrive as one.
        if (serverMode && name === 'index.html') body = body.toString().replace('<script src="bridge.js"></script>',
          '<script src="server-config.js"></script><script src="bridge.js"></script><script src="server.js"></script>')
          // On phones the page itself never zooms: a quick double tap on a button would zoom it with no way back,
          // because the photo fills the screen and takes every gesture. Tap zooms the photo instead.
          .replace('content="width=device-width, initial-scale=1"', 'content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no"');
        res.writeHead(200, { 'Content-Type': RENDERER_FILES.get(name) + '; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(body); return;
      }
      res.writeHead(authorized || !route ? 404 : 403).end();
    } catch (error) { if (!res.headersSent) res.writeHead(422, { 'Content-Type': 'text/plain' }); res.end(error.message); }
  });
  const requestedPort = serverMode ? config.port : web ? Number(process.argv[process.argv.indexOf('--port') + 1]) || 0 : 0;
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(requestedPort, serverMode ? config.host : '127.0.0.1', resolve); });
  const { port } = server.address();

  let closing = null;
  const shutdown = () => closing ??= (async () => {
    server.close(); prepare.close();
    if (contactSheet) {
      contactSheet.controller.abort(new Error('Contact sheet export canceled.'));
      await contactSheet.job.catch(() => {});
    }
    await relocating;
    await Promise.allSettled([externalEdits.decisions, externalEdits.writes, tether.close()]);
    await Promise.allSettled([library.close(), settings.writes, previews.close(), transfers.close(), backups.close(), devices.close()]);
    process.exit(0);
  })();
  methods.shutdown = () => { void shutdown(); };
  process.on('SIGTERM', shutdown); process.on('SIGINT', shutdown);

  if (serverMode) {
    console.error(`PhotoCull server listening on ${config.host}:${port}; photos: ${roots.roots.map(r => `${r.name}=${r.path}`).join(', ')}; trash: ${trash ? `${trash.dir} (${config.trashDays ? `${config.trashDays} days` : 'kept'})` : 'off'}; password: ${auth.required ? 'on' : 'off'}`);
    if (trash) {
      const purge = () => trash.purge().then(days => { if (days.length) console.error(`Emptied server trash days: ${days.join(', ')}`); }, error => console.error(`Server trash purge failed: ${error.message}`));
      void purge(); setInterval(purge, 6 * 3600 * 1000).unref();
    }
  } else if (web) {
    console.error(`PhotoCull web UI: http://127.0.0.1:${port}/?t=${token}`);
    if (process.env.PHOTOCULL_URL_FILE) await fs.writeFile(process.env.PHOTOCULL_URL_FILE, `http://127.0.0.1:${port}/?t=${token}`);
  } else {
    process.stdout.write(JSON.stringify({ ready: { port, token, platform: process.platform } }) + '\n');
    const input = readline.createInterface({ input: process.stdin });
    input.on('line', async line => {
      let message;
      try { message = JSON.parse(line); } catch { return; }
      if (Object.hasOwn(message, 'backupRenamed')) {
        const result = message.backupRenamed;
        if (result.error) backupRename?.reject(Object.assign(new Error(result.error), { code: result.code }));
        else backupRename?.resolve();
        backupRename = null;
        return;
      }
      let reply;
      try { reply = { id: message.id, ok: true, value: await call(message.method, message.params) ?? null }; }
      catch (error) { reply = { id: message.id, ok: false, error: error.message, ...(error.detail ? { errorDetail: error.detail } : {}) }; }
      process.stdout.write(JSON.stringify(reply) + '\n');
    });
    // The shell closing stdin means it has gone away; finish pending writes and exit.
    input.on('close', () => {
      backupRename?.reject(new Error('Desktop session closed.'));
      void shutdown();
    });
  }
  if (!serverMode) devices.start();
}

start().catch(error => { console.error(error); process.exit(1); });
