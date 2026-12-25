const fs = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const execute = promisify(execFile);
const { DOMParser } = require('@xmldom/xmldom');
const { SUPPORTED } = require('./library.cjs');

const RUN = { windowsHide: true, timeout: 8000, maxBuffer: 1024 * 1024 };
// Win32_LogicalDisk.DriveType
const REMOVABLE = 2, FIXED = 3, NETWORK = 4, OPTICAL = 5;
const PATIENCE_MS = 1000, POLL_MAX_AGE_MS = 60_000, MAX_AGE_MS = 120_000, STATE_MAX_AGE_MS = 60_000, STATE_LIMIT_MS = 600_000;
// Console code pages can break the JSON around a label, so only drives that can be cards carry theirs.
const WINDOWS_QUERY = `$ErrorActionPreference='Stop'; @(Get-CimInstance Win32_LogicalDisk | Select-Object DeviceID,@{n='VolumeName';e={if($_.DriveType -in @(2,3)){$_.VolumeName}else{$null}}},VolumeSerialNumber,DriveType) | ConvertTo-Json -Compress`;
async function queryWindows(powershell = 'powershell.exe') {
  const { stdout } = await execute(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', WINDOWS_QUERY], RUN);
  return JSON.parse(stdout.replace(/^\uFEFF/, '') || '[]');
}
const typeOf = drive => Number(drive?.DriveType);
const lettered = value => (Array.isArray(value) ? value : value ? [value] : []).filter(d => /^[A-Za-z]:$/.test(d.DeviceID));
function windowsRoots(value, wsl = false) {
  return lettered(value).filter(d => [REMOVABLE, FIXED].includes(typeOf(d))).map(d => ({
    root: wsl ? `/mnt/${d.DeviceID[0].toLowerCase()}` : d.DeviceID + '\\',
    label: d.VolumeName || d.DeviceID, removable: typeOf(d) === REMOVABLE, identity: d.VolumeSerialNumber || d.DeviceID,
  }));
}
// Node may report a wider serial number than Win32_LogicalDisk, which has its low 32 bits. Zero identifies nothing, but some
// cameras format every card with it, and a removable drive counts as a card whichever volume it holds.
function describes(drive, volume) {
  if (!volume || !drive?.VolumeSerialNumber) return volume === '' && !drive?.VolumeSerialNumber;
  const serial = drive.VolumeSerialNumber.toLowerCase().padStart(8, '0');
  return volume.dev.toString(16).padStart(8, '0').slice(-8) === serial && (typeOf(drive) === REMOVABLE || serial !== '00000000');
}
const sameVolume = (drive, before, now) => before && now ? before.dev === now.dev && (typeOf(drive) === REMOVABLE || before.ino === now.ino) : before === now;
// Reuses PowerShell's answer only while every drive letter still holds the volume that answer described.
class WindowsDrives {
  constructor({ query = queryWindows, stat = fs.stat } = {}) {
    this.query = query; this.stat = stat;
    this.known = null; this.latest = null; this.order = 0; this.reads = new Map();
  }
  async list({ folders = [], maxAgeMs = MAX_AGE_MS } = {}) {
    const asked = ++this.order, known = this.known;
    if (known && performance.now() - known.at < maxAgeMs && await this.unchanged(known, folders)) return known.drives;
    // A query that began before this caller asked may have missed the newest card.
    if (!(this.latest?.started > asked)) this.latest = this.ask();
    return this.latest.answer;
  }
  async unchanged({ found, volumes }, folders) {
    // A folder on a letter that was a network or optical drive has nothing to compare with.
    const letters = folders.map(folder => /^[a-z](?=:)/i.exec(folder)?.[0].toUpperCase()).filter(Boolean);
    if (letters.some(letter => !volumes.has(letter))) return false;
    return (await Promise.all([...volumes].map(async ([letter, volume]) => sameVolume(found.get(letter), volume, await this.volume(letter))))).every(Boolean);
  }
  ask() {
    const request = { started: ++this.order }, at = performance.now();
    request.answer = (async () => {
      const drives = lettered(await this.query()), found = new Map(drives.map(d => [d.DeviceID[0].toUpperCase(), d]));
      // A disconnected network drive can hold one of Node's four file threads for many seconds.
      const letters = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].filter(letter => ![NETWORK, OPTICAL].includes(typeOf(found.get(letter))));
      const volumes = new Map(await Promise.all(letters.map(async letter => [letter, await this.volume(letter)])));
      const described = [...volumes].every(([letter, volume]) => describes(found.get(letter), volume));
      if (this.latest === request) this.known = described ? { drives, found, volumes, at } : null;
      return drives;
    })();
    return request;
  }
  // '' is a letter without a readable volume, null one that did not answer in time. Each letter holds at most one file thread.
  async volume(letter) {
    for (let running; (running = this.reads.get(letter)); await running.done) if (running.late) return null;
    const read = { late: false }; let timer;
    this.reads.set(letter, read);
    const finished = this.stat(`${letter}:\\`, { bigint: true }).then(({ dev, ino }) => ({ dev, ino }), () => '')
      .finally(() => { clearTimeout(timer); this.reads.delete(letter); });
    read.done = Promise.race([finished, new Promise(resolve => { timer = setTimeout(() => { read.late = true; resolve(null); }, PATIENCE_MS); })]);
    return read.done;
  }
}
const windowsDrives = new WindowsDrives();
function linuxRoots(value) {
  const output = [];
  function visit(device, removable = false) {
    removable ||= !!device.rm || !!device.hotplug || ['usb', 'mmc'].includes(device.tran);
    if (removable) for (const root of device.mountpoints || [device.mountpoint]) if (root) output.push({ root, label: device.label || path.basename(root), removable: true, identity: device.uuid || root });
    for (const child of device.children || []) visit(child, removable);
  }
  for (const device of value.blockdevices || []) visit(device);
  return output;
}
function parseDiskInfo(plist) {
  // Read only top-level scalar fields; XML decoding also handles Unicode volume names.
  if (/<!ENTITY/i.test(plist)) throw new Error('Invalid disk information.');
  const doc = new DOMParser({ onError: () => {} }).parseFromString(plist, 'application/xml');
  const dict = [...(doc.documentElement?.childNodes || [])].find(node => node.nodeType === 1 && node.localName === 'dict');
  const nodes = [...(dict?.childNodes || [])].filter(node => node.nodeType === 1), info = {};
  const allowed = new Set(['Mounted','MountPoint','Internal','DiskImage','BusProtocol','VolumeName','VolumeUUID','MediaUUID','DeviceIdentifier']);
  for (let i = 0; i + 1 < nodes.length; i += 2) {
    const key = nodes[i], value = nodes[i + 1];
    if (key.localName !== 'key' || !allowed.has(key.textContent)) continue;
    if (value.localName === 'true' || value.localName === 'false') info[key.textContent] = value.localName === 'true';
    else if (value.localName === 'string' || value.localName === 'integer') info[key.textContent] = value.textContent;
  }
  return info;
}
async function macRoots({ execute: run = execute, volumeRoot = '/Volumes', readDirectory = fs.readdir } = {}) {
  // Only mounted volumes are considered. diskutil identifies card replacement at the same path.
  const entries = await readDirectory(volumeRoot, { withFileTypes: true });
  const candidates = entries.filter(entry => entry.isDirectory() && !entry.name.startsWith('.'));
  const result = [];
  for (const entry of candidates) {
    const root = path.join(volumeRoot, entry.name);
    try {
      const { stdout } = await run('/usr/sbin/diskutil', ['info', '-plist', root], { timeout: 4000, maxBuffer: 1024 * 1024 });
      const info = parseDiskInfo(stdout);
      if (info.Mounted === false || info.MountPoint !== root || info.Internal === true || info.DiskImage === true || info.BusProtocol === 'Disk Image') continue;
      result.push({ root, label: info.VolumeName || entry.name, removable: true, identity: info.VolumeUUID || info.MediaUUID || info.DeviceIdentifier || root });
    } catch { /* Unavailable/unreadable volumes do not block discovery of other cards. */ }
  }
  return result;
}
// folders: where the caller is about to read or write; maxAgeMs: when to ask Windows again even if no drive changed, 0 for always.
async function discoverDevices(config = {}, { folders, maxAgeMs } = {}) {
  let roots = [];
  if (process.platform === 'win32') {
    roots = windowsRoots(await windowsDrives.list({ folders, maxAgeMs }));
  } else if (process.platform === 'darwin') {
    roots = await macRoots();
  } else if (process.platform === 'linux') {
    const result = await execute('lsblk', ['-J', '-o', 'NAME,RM,HOTPLUG,TRAN,MOUNTPOINTS,LABEL,UUID,TYPE'], RUN);
    roots = linuxRoots(JSON.parse(result.stdout));
    if (process.env.WSL_DISTRO_NAME) {
      try {
        roots.push(...windowsRoots(await queryWindows('/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe'), true));
      } catch { /* WSL may not expose Windows removable drives. */ }
    }
  }
  return inspectRoots([...roots,...(config.manualCards || []).map(root=>({root,label:path.basename(root),removable:true,identity:'manual:'+root,manual:true}))],config);
}
async function inspectRoots(roots, { cardFolders = ['DCIM'] } = {}) {
  const unique = new Map();
  for (const device of roots) {
    try {
      const entries = await fs.readdir(device.root, { withFileTypes: true });
      let cameraFolder = null;
      for(const layout of cardFolders) {
        let folder=device.root,found=true;
        for(const part of layout.split(/[\\/]/)) {
          const children=await fs.readdir(folder,{withFileTypes:true});
          const entry=children.find(e=>e.isDirectory()&&e.name.toLowerCase()===part.toLowerCase());
          if(!entry){found=false;break;}folder=path.join(folder,entry.name);
        }
        if(found){cameraFolder=folder;break;}
      }
      const dcim = cameraFolder;
      const camera = !!device.manual || !!dcim || entries.some(e => e.isFile() && SUPPORTED.has(path.extname(e.name).toLowerCase()));
      if (!device.removable && !dcim) continue;
      const root = await fs.realpath(device.root);
      if(device.manual && unique.has(root))continue;
      unique.set(root, { id: `${root}:${device.identity}`, identity: String(device.identity), manual: !!device.manual, root, label: device.label, camera,
        photoRoot: dcim || root });
    } catch { /* Empty readers, locked volumes, and unmounted drives are not cards. */ }
  }
  return [...unique.values()].sort((a, b) => a.root.localeCompare(b.root));
}
// Tells apart two cards that share a drive letter and serial number. File IDs are left out: FAT has none that last.
const sealOf = async ({ root, photoRoot }) => {
  const [volume, photos] = await Promise.all([root, photoRoot].map(folder => fs.stat(folder).catch(() => null)));
  return volume && photos ? [volume.dev, volume.birthtimeMs, photos.birthtimeMs, photos.mtimeMs].join() : null;
};
// inspect(device, signal) gives a card's backup state, which can take minutes, so cards are listed with { checking: true } until it is known.
class DeviceMonitor {
  constructor({ discover = discoverDevices, inspect = null, onChange = () => {}, intervalMs = 5000 } = {}) {
    this.discover = discover; this.inspect = inspect; this.onChange = onChange; this.intervalMs = intervalMs;
    this.devices = []; this.error = ''; this.busy = null; this.stopped = false;
    this.states = new Map(); this.tookMs = new Map(); this.queue = new Map(); this.running = null; this.draining = false; this.ticked = 0;
    // Replies and events can overtake each other on the way to the page, also across a restart of this process.
    this.rev = Date.now();
  }
  // Only the timer accepts a remembered answer, which only Windows has. A caller who needs the current one waits out the timer's check.
  async refresh({ maxAgeMs = 0 } = {}) {
    if (this.busy && (maxAgeMs || !this.busy.remembered)) { const joined = await this.busy.done; if (!maxAgeMs) this.check(this.devices); return joined; }
    const before = this.busy, work = { remembered: maxAgeMs > 0 && process.platform === 'win32' };
    this.busy = work;
    work.done = (async () => {
      try {
        if (before) await before.done;
        if (this.stopped) return this.snapshot();
        this.noticeSleep();
        let devices = await this.discover({ maxAgeMs });
        const seals = this.inspect && new Map(await Promise.all(devices.map(async device => [device.id, await sealOf(device)])));
        if (this.stopped) return this.snapshot();
        if (seals) devices = this.withStates(devices, seals);
        const changed = JSON.stringify(devices) !== JSON.stringify(this.devices) || this.error;
        this.devices = devices; this.error = '';
        if (changed) this.announce();
        // An explicit request may follow a change on a card whose state is known.
        this.check(maxAgeMs ? devices.filter(device => device.backup?.checking) : devices);
      } catch { if (!this.stopped) { this.error = 'Card detection unavailable. You can still open a folder.'; this.states.clear(); this.unknown(this.devices); this.announce(); } }
      finally { if (this.busy === work) this.busy = null; }
      return this.snapshot();
    })();
    return work.done;
  }
  announce() { this.rev++; this.onChange(this.snapshot()); }
  // A backup folder or drive that stopped answering must not leave an old "safe to format" standing. Cards take turns, so a state lasts a few rounds.
  expired() {
    const round = [...this.tookMs.values()].reduce((sum, ms) => sum + ms, 0), maxAge = Math.min(Math.max(STATE_MAX_AGE_MS, 3 * round), STATE_LIMIT_MS);
    return [...this.states].filter(([id, state]) => performance.now() - state.since > this.tookMs.get(id) + maxAge).map(([id]) => ({ id }));
  }
  // Cards and backups can change while the computer sleeps, and a set clock looks the same. Either way nothing known counts any more.
  noticeSleep() {
    const gap = this.ticked && Date.now() - this.ticked;
    if (gap >= 0 && gap <= 6 * this.intervalMs) return;
    this.ticked = Date.now(); this.forget(this.devices); this.announce();
  }
  withStates(devices, seals) {
    for (const { id } of this.expired()) this.states.delete(id);
    for (const [id, state] of this.states) if (state.seal !== seals.get(id)) this.states.delete(id);
    for (const id of this.tookMs.keys()) if (!seals.has(id)) this.tookMs.delete(id);
    if (this.running && (!seals.has(this.running.id) || this.running.seal && this.running.seal !== seals.get(this.running.id))) this.running.controller.abort();
    return devices.map(device => ({ ...device, backup: this.states.has(device.id) ? this.states.get(device.id).backup : { checking: true } }));
  }
  check(devices) {
    if (!this.inspect || this.stopped || this.error) return;
    for (const device of devices) if (this.running?.id !== device.id || this.running.controller.signal.aborted) this.queue.set(device.id, device);
    if (!this.draining) void this.drain();
  }
  // One card at a time: a backup folder that never answers then holds one of Node's four file threads, not all of them.
  async drain() {
    this.draining = true;
    for (const [id, device] of this.queue) {
      this.queue.delete(id);
      if (this.stopped) break;
      if (!this.devices.some(d => d.id === id)) continue;
      const run = this.running = { id, seal: null, controller: new AbortController() }, { signal } = run.controller, since = performance.now();
      run.seal = await sealOf(device);
      const backup = await this.inspect(device, signal).catch(() => null), tookMs = performance.now() - since, shown = () => this.devices.find(d => d.id === id)?.backup;
      // The discovery that confirms this answer can hang, so a card that is not safe stops being called safe now.
      if (!signal.aborted && !backup?.safe && shown()?.safe) { this.states.delete(id); this.unknown([{ id }]); this.announce(); }
      // Stored only between discoveries, so the next one starts after this check and compares the card with the one it began on.
      while (this.busy) await this.busy.done;
      this.noticeSleep();
      this.running = null;
      if (signal.aborted || !run.seal) continue;
      this.states.set(id, { seal: run.seal, backup, since }); this.tookMs.set(id, tookMs);
      if (!this.error && JSON.stringify(backup) !== JSON.stringify(shown())) void this.refresh({ maxAgeMs: POLL_MAX_AGE_MS });
    }
    this.draining = false;
  }
  // What any earlier or running check found about these cards no longer counts.
  forget(stale) {
    if (!this.inspect) return;
    for (const { id } of stale) { this.states.delete(id); if (this.running?.id === id) this.running.controller.abort(); }
    this.unknown(stale);
  }
  unknown(cards) { if (this.inspect) this.devices = this.devices.map(device => cards.some(({ id }) => id === device.id) ? { ...device, backup: { checking: true } } : device); }
  // The backup record of this card has changed.
  recheck(identity) {
    const stale = this.devices.filter(device => device.identity === identity);
    if (!this.inspect || this.stopped || !stale.length) return;
    this.forget(stale); this.announce(); void this.refresh({ maxAgeMs: POLL_MAX_AGE_MS });
  }
  snapshot() { return { devices: this.devices, error: this.error, rev: this.rev }; }
  // The clocks are looked at first, because a drive that hangs can hold up every discovery.
  poll() {
    this.noticeSleep(); this.ticked = Date.now();
    const old = this.expired().filter(({ id }) => !this.devices.find(device => device.id === id)?.backup?.checking);
    if (old.length) { this.unknown(old); this.announce(); }
    return this.refresh({ maxAgeMs: POLL_MAX_AGE_MS }).then(() => this.check(this.devices));
  }
  start() { const poll = () => void this.poll(); poll(); this.timer = setInterval(poll, this.intervalMs); this.timer.unref(); }
  async close() { this.stopped = true; clearInterval(this.timer); this.running?.controller.abort(); await this.busy?.done; }
}
module.exports = { discoverDevices, inspectRoots, WindowsDrives, windowsRoots, linuxRoots, DeviceMonitor, macRoots, parseDiskInfo };
