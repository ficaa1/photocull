// Defines window.photocull, the renderer's only route to the system.
// In the desktop app it talks to the Tauri shell, which forwards photo work to
// the Node backend (src/backend.cjs). Opened in a plain browser from
// `node src/backend.cjs --web`, it talks to that backend over HTTP instead.
// Served by `--server`, it also signs in with a cookie and browses the
// server's photo folders (server.js) instead of asking for paths.
(() => {
  const tauri = window.__TAURI__;
  const server = tauri ? null : JSON.parse(document.querySelector('meta[name="photocull-server"]')?.content || 'null');
  const subscribers = new Map();
  const dispatch = (name, payload) => { for (const callback of subscribers.get(name) || []) callback(payload); };
  const subscribe = (name, callback) => {
    if (!subscribers.has(name)) subscribers.set(name, new Set());
    subscribers.get(name).add(callback);
    return () => subscribers.get(name).delete(callback);
  };
  const EVENTS = ['contact-sheet-progress', 'slideshow-shortcut', 'backup-progress','edit-shortcut', 'open-folder-shortcut', 'settings-shortcut', 'fullscreen-toggle', 'fullscreen-changed', 'devices-changed', 'copy-progress', 'sidecar-warning', 'preview-state', 'develop-progress', 'export-progress', 'lens-database-progress', 'prepare-progress',
    'update-progress', 'check-updates-shortcut', 'tether-connection', 'tether-properties', 'tether-config-changed', 'tether-backup-changed', 'tether-hot-folder-status', 'tether-transfer', 'tether-library-delta', 'tether-live-state', 'tether-issue', 'tether-composition', 'tether-backfill'];

  const invokeError = error => {
    if (error instanceof Error) return error;
    if (typeof error === 'string') return new Error(error);
    if (error && typeof error === 'object') {
      const message = typeof error.message === 'string' ? error.message : typeof error.error === 'string' ? error.error : JSON.stringify(error);
      return Object.assign(new Error(message), error.detail !== undefined ? { detail: error.detail } : {}, typeof error.code === 'string' ? { code: error.code } : {});
    }
    return new Error(String(error));
  };

  let backend, askMany, imageBase, platform, host, shell;
  if (tauri) {
    const info = window.__PHOTOCULL__;
    platform = info.platform;
    imageBase = { prefix: `http://127.0.0.1:${info.port}/image`, query: `t=${info.token}` };
    const invoke = async (command, args) => { try { return await tauri.core.invoke(command, args); } catch (error) { throw invokeError(error); } };
    backend = (method, ...params) => invoke('backend', { method, params });
    askMany = (method, session, ids, patience, ...options) => backend(method, session, ids, ...options);
    for (const name of EVENTS) void tauri.event.listen(name, event => dispatch(name, event.payload));
    // Develop and export run in the Rust shell (src-tauri/src/develop.rs), so they need the desktop app.
    shell = (command, args) => invoke(command, args);
    host = {
      pickEditor: () => invoke('pick_editor'),
      pickFolder: title => invoke('pick_folder', { title }),
      pickSaveFile: (defaultName, filterName, extension) => invoke('pick_save_file', { defaultName, filterName, extension }),
      openFolder: folder => invoke('open_folder', { path: folder }),
      fullscreen: value => invoke('set_fullscreen', { value }),
      deletePhotos: (session, ids, mode) => invoke('delete_photos', { session, ids, mode }),
      saveManifest: session => invoke('save_manifest', { session }),
    };
  } else {
    shell = async () => { throw new Error('Developing and exporting need the desktop app.'); };
    const token = new URLSearchParams(location.search).get('t') || '';
    platform = 'web';
    imageBase = { prefix: `${location.origin}/image`, query: `t=${token}` };
    if (server) imageBase.query = '';
    const post = async (method, params, signal) => {
      let reply;
      try {
        const response = await fetch(server ? '/rpc' : `/rpc?t=${token}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(server ? { 'X-PhotoCull': '1' } : {}) }, body: JSON.stringify({ method, params }), signal });
        // Signed out (password changed or cookie cleared): back to the sign-in page.
        if (server && response.status === 403) { location.reload(); reply = { ok: false, error: 'Signed out.' }; }
        else reply = await response.json();
        // A proxy can answer in JSON too while the server is away.
        if (typeof reply?.ok !== 'boolean') throw new Error('PhotoCull did not answer.');
      } catch (error) { error.disconnected = true; throw error; }
      if (!reply.ok) throw Object.assign(new Error(reply.error), reply.errorDetail ? { detail: reply.errorDetail } : {});
      return reply.value;
    };
    backend = (method, ...params) => post(method, params);
    askMany = async (method, session, ids, patience, ...options) => {
      // The backend always answers within seconds, so a long silence means a dead connection.
      const silence = new AbortController(), timer = setTimeout(() => silence.abort(), patience);
      try { return await post(method, [session, ids, ...options], silence.signal); } finally { clearTimeout(timer); }
    };
    const events = new EventSource(server ? '/events' : `/events?t=${token}`);
    for (const name of EVENTS) events.addEventListener(name, event => dispatch(name, JSON.parse(event.data)));
    // Browser mode stands in for native dialogs with a path prompt.
    const askPath = message => { const value = prompt(message); return value?.trim() || null; };
    host = {
      pickEditor: async () => askPath('Editor executable or .app bundle (full path)'),
      pickFolder: async title => server ? window.PhotoCullServer.pickFolder(title) : askPath(`${title} (full path)`),
      pickSaveFile: async defaultName => askPath(`Save ${defaultName} to (full path)`),
      openFolder: async () => { throw new Error('Opening folders needs the desktop app.'); },
      fullscreen: async value => {
        if (value && !document.fullscreenElement) await document.documentElement.requestFullscreen().catch(() => {});
        if (!value && document.fullscreenElement) await document.exitFullscreen().catch(() => {});
        return { fullscreen: !!document.fullscreenElement };
      },
      deletePhotos: (session, ids, mode) => backend('delete-photos', session, ids, mode),
      saveManifest: async session => {
        const file = askPath('Save photocull-decisions.json to (full path)');
        return file ? backend('write-manifest', session, file) : null;
      },
    };
    document.addEventListener('fullscreenchange', () => dispatch('fullscreen-changed', { fullscreen: !!document.fullscreenElement }));
  }

  // On the server several devices share one settings file. How a device behaves (auto-advance,
  // zoom, the focus overlay, shortcuts, the remembered delete mode) stays in that browser, so a
  // desktop choosing "Delete permanently" does not become the phone's default. Unset values
  // fall back to the shared ones, except the delete mode, which starts at the trash.
  const DEVICE_SETTINGS = ['autoAdvance', 'zoomPercent', 'zoomClickCenter', 'focusOverlay', 'shortcuts', 'deleteMode'];
  const DEVICE_KEY = 'photocull-device-settings';
  const deviceSettings = () => { try { return JSON.parse(localStorage.getItem(DEVICE_KEY)) || {}; } catch { return {}; } };
  function deviceSetting(key, value) {
    if (key === 'shortcuts') return window.PhotoCullCommands.validateCustom(value);
    const ok = key === 'zoomPercent' ? Number.isFinite(value) && value >= 5 && value <= 1600
      : key === 'deleteMode' ? ['trash', 'permanent'].includes(value) : typeof value === 'boolean';
    if (!ok) throw new Error(`Invalid setting: ${key}`);
    return value;
  }
  async function serverSettings(patch) {
    const local = deviceSettings(), shared = {};
    for (const [key, value] of Object.entries(patch || {})) {
      if (DEVICE_SETTINGS.includes(key)) local[key] = deviceSetting(key, value); else shared[key] = value;
    }
    const snapshot = await backend('settings', Object.keys(shared).length ? shared : undefined);
    if (patch) try { localStorage.setItem(DEVICE_KEY, JSON.stringify(local)); } catch {}
    return { ...snapshot, deleteMode: 'trash', ...local };
  }

  // Native frames reply with [u32 LE header length][JSON header][encoded image].
  const unpackFrame = buffer => {
    const view = new DataView(buffer), length = view.getUint32(0, true);
    const header = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 4, length)));
    return { ...header, blob: new Blob([new Uint8Array(buffer, 4 + length)], { type: header.mime || 'image/jpeg' }) };
  };

  // Tether replies may be {ok,value|error}; failures become an Error with code, retryable, field and currentRev.
  const tetherFailure = (detail, fallback) => Object.assign(new Error(detail?.message || fallback || 'Tethering request failed.'),
    { code: detail?.code || null, retryable: !!detail?.retryable, field: detail?.field ?? null, currentRev: detail?.currentRev ?? null, fingerprint: typeof detail?.fingerprint === 'string' ? detail.fingerprint : null });
  const taggedDetail = text => {
    const start = typeof text === 'string' ? text.indexOf('{') : -1; if (start < 0) return null;
    try { const value = JSON.parse(text.slice(start)), detail = value?.error && typeof value.error === 'object' ? value.error : value; return typeof detail?.code === 'string' ? detail : null; } catch { return null; }
  };
  const asTetherError = error => {
    if (error instanceof Error && 'retryable' in error) return error;
    const text = typeof error === 'string' ? error : error?.message;
    const detail = error?.detail || (typeof error?.code === 'string' ? error : null) || taggedDetail(text);
    return tetherFailure(detail, detail ? undefined : text);
  };
  const unwrapTether = value => {
    if (!value || typeof value !== 'object' || typeof value.ok !== 'boolean' || !('value' in value || 'error' in value)) return value;
    if (value.ok) return value.value;
    throw typeof value.error === 'object' ? tetherFailure(value.error) : tetherFailure(taggedDetail(value.error), value.error);
  };
  const tetherCall = async run => { let result; try { result = await run(); } catch (error) { throw asTetherError(error); } return unwrapTether(result); };
  const tetherNode = (method, ...params) => tetherCall(() => backend(method, ...params));
  const tetherShell = (command, args, binary) => tetherCall(async () => {
    if (!tauri) throw tetherFailure({ code: 'UNSUPPORTED', message: 'Tethering needs the PhotoCull desktop app.' });
    const reply = await shell(command, args);
    return binary ? binary(reply) : reply;
  });
  const bytes = reply => reply instanceof ArrayBuffer ? reply : ArrayBuffer.isView(reply) ? reply.buffer.slice(reply.byteOffset, reply.byteOffset + reply.byteLength) : new Uint8Array(reply).buffer;

  const api = {
    platform,
    desktop: !!tauri,
    checkForUpdates: () => tauri ? shell('update_check') : Promise.resolve({ status: 'unsupported' }),
    installUpdate: expectedVersion => tauri ? shell('update_install', expectedVersion ? { expectedVersion } : {}) : Promise.reject(new Error('Updates are only available in the desktop app.')),
    onUpdateProgress: callback => subscribe('update-progress', callback),
    onCheckUpdates: callback => subscribe('check-updates-shortcut', callback),
    appInfo: () => backend('app-info'),
    openProjectLink: url => tauri ? shell('open_project_link', { url }) : window.open(url, '_blank', 'noopener,noreferrer'),
    workspaceInfo: () => backend('workspace-info'),
    bundleExport: async options => { const file=await host.pickSaveFile('photocull-settings.json','PhotoCull settings','json');return file?backend('settings-bundle-export',file,options):null; },
    bundlePreview: (value,options) => backend('settings-bundle-preview',value,options),
    bundleApply: token => backend('settings-bundle-apply',token),
    diagnostics: details => backend('diagnostics',details),
    displayColor: () => tauri ? shell('display_color_status',{}) : Promise.resolve({mode:'browser'}),
    openLogs: async () => host.openFolder(await backend('log-folder')),
    manualCard: source => backend('manual-card',source),
    backupStart: (source,destination,options) => backend('backup-start',source,destination,options),
    backupStatus: source => backend('backup-status',source),
    backupCancel: () => backend('backup-cancel'),
    onBackupProgress: callback => subscribe('backup-progress',callback),
    canDevelop: !!tauri,
    canAnalyze: !!tauri || !!server,
    sharpness: (session,id) => shell('sharpness_score',{session,id}),
    // Replies hold { id, value } or { id, error } for some of the photos; ask again for the rest. The native scorer takes one at a time.
    sharpnessMany: (session, ids, patience) => server ? askMany('sharpness-many', session, ids, patience)
      : api.sharpness(session, ids[0]).then(value => [{ id: ids[0], value }], error => [{ id: ids[0], error: error.message }]),
    cancelSharpness: () => tauri ? shell('sharpness_cancel',{}) : Promise.resolve(),
    keepSharpest: (session,ids) => backend('keep-sharpest',session,ids),
    // Recipes and per-photo develop state (Node backend).
    recipes: () => backend('recipes'),
    saveRecipe: recipe => backend('save-recipe', recipe),
    deleteRecipe: id => backend('delete-recipe', id),
    duplicateRecipe: id => backend('duplicate-recipe', id),
    importRecipes: async () => {
      const file = tauri ? await shell('pick_recipe_file', {}) : prompt('Import .photocull-recipe.json (full path)');
      return file ? backend('import-recipes', file) : null;
    },
    exportRecipes: async (id = null) => {
      let file = await host.pickSaveFile('recipes.photocull-recipe.json', 'PhotoCull recipe', 'photocull-recipe.json');
      if (file && !/\.photocull-recipe\.json$/i.test(file)) file = file.replace(/\.json$/i, '') + '.photocull-recipe.json';
      return file ? backend('export-recipes', file, id) : null;
    },
    developGet: (session, id) => backend('develop-get', session, id),
    developSet: (session, ids, value) => backend('develop-set', session, ids, value),
    externalEditProposals: session => server ? Promise.resolve({ proposals: [], warnings: [] }) : backend('external-edit-proposals', session),
    externalEditDecide: (session, ids, accept) => backend('external-edit-decide', session, ids, accept),
    developFolder: session => backend('develop-folder', session),
    developFolderCheck: folder => backend('develop-folder-check', folder),
    revealDevelop: (session, id) => shell('reveal_develop', { session, id }),
    developResult: async (session, id) => unpackFrame(await shell('develop_result', { session, id })),
    developPlan: (session, ids, folder, extension) => backend('develop-plan', session, ids, folder, extension),
    makeFolder: folder => backend('make-folder', folder),
    pickFolder: title => host.pickFolder(title),
    pickEditor: () => host.pickEditor(),
    exportPlan: (session, ids, options) => backend('export-plan', session, ids, options),
    // Rendering (Rust shell). settings are partial Lightcraft develop settings.
    developInfo: (session, id) => shell('develop_info', { session, id }),
    developRender: async (session, id, settings, settled, preview) => unpackFrame(await shell('develop_render', { session, id, settings, settled: !!settled, preview })),
    developUpright: (session, id, settings, mode) => shell('develop_upright', { session, id, settings, mode }),
    developTiffs: (session, folder, items, options = {}) => shell('develop_tiffs', { session, folder, items, options }),
    developCancel: () => shell('develop_cancel', {}),
    editExternal: (session, ids, editorId) => shell('edit_external', { session, ids, editorId }),
    editorPreset: () => backend('editor-preset'),
    editorTest: editor => backend('editor-test', editor),
    handoffUsage: session => backend('handoff-usage', session),
    handoffClean: (session, token, allowUnexported) => tauri ? shell('clean_handoffs', { session, token, allowUnexported }) : backend('handoff-clean', session, token, allowUnexported),
    exportPhotos: (session, items, options, overwrite = false, metadataOverrides = null) => shell('export_photos', { session, items, options, overwrite, metadataOverrides }),
    exportPhotoBatch: (session, sources, presets, metadataOverrides) => shell('export_photo_batch', { session, sources, presets, metadataOverrides }),
    proofRender: async request => unpackFrame(await shell('proof_render', { request })),
    proofCancel: requestId => shell('proof_cancel', { requestId }),
    installedExportProfiles: () => shell('installed_export_profiles', {}),
    readExportProfile: path => shell('read_export_profile', { path }),
    pickExportProfile: () => shell('pick_export_profile', {}),
    lensDatabase: () => shell('lens_database', {}),
    downloadLensDatabase: () => shell('download_lens_database', {}),
    onDevelopProgress: callback => subscribe('develop-progress', callback),
    onExportProgress: callback => subscribe('export-progress', callback),
    onLensDatabaseProgress: callback => subscribe('lens-database-progress', callback),
    canTrash: !!tauri || !!server?.trash,
    trashName: server ? 'server trash' : null,
    server: server && {
      info: server,
      browse: folder => backend('browse', folder),
      prepareFolder: (folder, recursive) => backend('prepare-folder', folder, !!recursive),
      prepareStatus: () => backend('prepare-status'),
      prepareCancel: session => backend('prepare-cancel', session),
      lastSession: () => backend('last-session'),
      onPrepare: callback => subscribe('prepare-progress', callback),
    },
    canTether: !!tauri,
    tetherState: session => tetherNode('tether-state', session),
    tetherLibrary: (shootId, session) => tetherNode('tether-library', shootId, session),
    tetherMove: (shootId, session, ids, from) => tetherNode('tether-move', shootId, session, ids, from),
    tetherConfig: (shootId, configRev, patch) => tetherNode('tether-config', shootId, configRev, patch),
    tetherCounter: (shootId, configRev, op, value) => tetherNode('tether-counter', shootId, configRev, op, value),
    tetherNamePreview: (shootId, input) => tetherNode('tether-name-preview', shootId, input),
    tetherPrimary: (shootId, session, input) => tetherNode('tether-primary', shootId, session, input),
    tetherShoots: () => tetherNode('tether-shoots'),
    tetherOpen: ({ session = null, useOpenFolder = false, layout = 'single', includeShots = true, resume = null } = {}) => tetherShell('tether_open', { session, useOpenFolder, layout, includeShots, resume }),
    tetherBackupLocation: args => tetherShell('tether_backup_location', args),
    tetherHotFolder: (shootId, watching) => tetherShell('tether_hot_folder', { shootId, watching }),
    tetherCardRecovery: (shootId, op, planId = null) => tetherShell('tether_card_recovery', { shootId, op, planId }),
    tetherLocation: args => tetherShell('tether_location', args),
    tetherDevices: () => tetherShell('tether_devices', {}),
    tetherDiscoverWifi: () => tetherShell('tether_discover_wifi', {}),
    tetherAddWifi: args => tetherShell('tether_add_wifi', args),
    tetherConnect: (shootId, deviceId, expect = null) => tetherShell('tether_connect', { shootId, deviceId, expect }),
    tetherControl: (shootId, epoch, op, extra = {}) => tetherShell('tether_control', { shootId, epoch, op, ...extra }),
    tetherSetProperty: (shootId, epoch, key, value, expectedPropRev) => tetherShell('tether_set_property', { shootId, epoch, key, value, expectedPropRev }),
    tetherTrigger: (shootId, epoch, requestId, primarySeq) => tetherShell('tether_trigger', { shootId, epoch, requestId, primarySeq }),
    tetherFocus: args => tetherShell('tether_focus', args),
    tetherLive: (shootId, epoch, enabled) => tetherShell('tether_live', { shootId, epoch, enabled }),
    tetherLiveFrame: (shootId, epoch, streamId, afterSeq) => tetherShell('tether_live_frame', { shootId, epoch, streamId, afterSeq }, reply => unpackFrame(bytes(reply))),
    tetherReviewFrame: ({ session, id, kind = 'preview', original = false, contentRev = 0 }) => tetherShell('tether_review_frame', { session, id, kind, original, contentRev }, reply => unpackFrame(bytes(reply))),
    tetherCompositionFrame: (shootId, testSeq, previewRev = 0) => tetherShell('tether_composition_frame', { shootId, testSeq, previewRev }, reply => unpackFrame(bytes(reply))),
    tetherOverlayPick: args => tetherShell('tether_overlay_pick', args),
    tetherOverlayImage: (shootId, assetId) => tetherShell('tether_overlay_image', { shootId, assetId }, reply => new Blob([bytes(reply)], { type: 'image/png' })),
    tetherRecover: args => tetherShell('tether_recover', args),
    tetherPresented: (shootId, exposureId, ordinal, quality) => tetherShell('tether_presented', { shootId, exposureId, ordinal, quality }),
    onTetherConnection: callback => subscribe('tether-connection', callback),
    onTetherProperties: callback => subscribe('tether-properties', callback),
    onTetherBackup: callback => subscribe('tether-backup-changed', callback),
    onTetherHotFolder: callback => subscribe('tether-hot-folder-status', callback),
    onTetherConfig: callback => subscribe('tether-config-changed', callback),
    onTetherTransfer: callback => subscribe('tether-transfer', callback),
    onTetherLibrary: callback => subscribe('tether-library-delta', callback),
    onTetherLive: callback => subscribe('tether-live-state', callback),
    onTetherIssue: callback => subscribe('tether-issue', callback),
    onTetherComposition: callback => subscribe('tether-composition', callback),
    onTetherBackfill: callback => subscribe('tether-backfill', callback),
    imageUrl: (session, id, kind, params = '') => `${imageBase.prefix}/${session}/${id}/${kind}?${imageBase.query}${params}`,
    onEdit: callback => subscribe('edit-shortcut', callback),
    onOpenFolder: callback => subscribe('open-folder-shortcut', callback),
    onSettings: callback => subscribe('settings-shortcut', callback),
    onSlideshow: callback => subscribe('slideshow-shortcut', callback),
    onContactSheetProgress: callback => subscribe('contact-sheet-progress', callback),
    saveContactSheet: (session, ids, options) => shell('save_contact_sheet', { session, ids, options }),
    cancelContactSheet: () => backend('contact-sheet-cancel'),
    onFullscreenToggle: callback => subscribe('fullscreen-toggle', callback),
    onFullscreen: callback => subscribe('fullscreen-changed', callback),
    onDevices: callback => subscribe('devices-changed', callback),
    onCopyProgress: callback => subscribe('copy-progress', callback),
    onSidecarWarning: callback => subscribe('sidecar-warning', callback),
    onPreviewState: callback => subscribe('preview-state', callback),
    fullscreen: value => api.setFullscreen(value),
    setFullscreen: value => {
      if (typeof value !== 'boolean') return Promise.reject(new Error('Invalid fullscreen mode.'));
      return host.fullscreen(value);
    },
    batchRenamePreview: (...args) => backend('batch-rename-preview', ...args),
    batchRenameApply: (...args) => backend('batch-rename-apply', ...args),
    batchRenameUndo: session => backend('batch-rename-undo', session),
    pickWatermarkImage: () => tauri ? shell('pick_watermark_image', {}) : Promise.resolve(null),
    watermarkPreview: path => shell('watermark_preview', { path }),
    namingPreview: (session, naming, id = null, extension = null) => backend('naming-preview', session, naming, id, extension),
    settings: patch => server ? serverSettings(patch) : backend('settings', patch),
    savePreset: (name, value) => backend('save-preset', name, value),
    deletePreset: id => backend('delete-preset', id),
    settingsFolder: async () => host.openFolder(await backend('settings-folder')),
    devices: () => backend('devices'),
    openDevice: id => backend('open-device', id),
    chooseCopyDestination: async () => await backend('test-destination') || host.pickFolder('Copy picked originals to…'),
    copyPicks: (session, destination, options) => backend('copy-picks', session, destination, options),
    cancelCopy: () => backend('cancel-copy'),
    revealDestination: folder => host.openFolder(folder),
    chooseFolder: async ({ recursive = false } = {}) => {
      const folder = await host.pickFolder('Choose a photo folder');
      // On the server, Include subfolders is a checkbox in the folder browser.
      return folder ? backend('scan', folder, server ? window.PhotoCullServer.recursive : !!recursive) : null;
    },
    openPath: (folder, recursive) => backend('scan', folder, !!recursive),
    decide: (session, id, patch, operation) => backend('decide', session, id, patch, operation),
    editMetadata: (session, ids, patch) => backend('edit-metadata', session, ids, patch),
    decideMany: (session, ids, patch, operation) => backend('decide-many', session, ids, patch, operation),
    history: (session, direction, fields, expectedMove = null) => backend('history', session, direction, fields, expectedMove),
    metadata: (session, id, kind) => backend('metadata', session, id, kind),
    metadataMany: (session, ids, patience, first = false) => askMany('metadata-many', session, ids, patience, first),
    previewStatus: (session, id, kind, original = false) => backend('preview-status', session, id, kind, original),
    previewSettings: value => backend('preview-settings', value),
    retryPreview: (session, id) => backend('retry-preview', session, id),
    previewCache: () => backend('preview-cache'),
    clearPreviewCache: () => backend('clear-preview-cache'),
    focus: (session, ids) => backend('focus', session, ids),
    visible: (session, ids) => backend('visible', session, ids),
    exportXmp: (session, profile) => backend('export-xmp', session, profile),
    exportManifest: session => host.saveManifest(session),
    revealFolder: async session => host.openFolder(await backend('session-folder', session)),
    deletePhotos: (session, ids, mode) => host.deletePhotos(session, ids, mode),
    stats: () => backend('stats'),
  };
  window.photocull = Object.freeze(api);
})();
