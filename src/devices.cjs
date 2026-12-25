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
const PATIENCE_MS = 1000;
const WINDOWS_QUERY = `$ErrorActionPreference='Stop'; @(Get-CimInstance Win32_LogicalDisk | Select-Object DeviceID,VolumeName,VolumeSerialNumber,DriveType) | ConvertTo-Json -Compress`;
async function queryWindows(powershell = 'powershell.exe') {
  const { stdout } = await execute(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', WINDOWS_QUERY], RUN);
  return JSON.parse(stdout.replace(/^\uFEFF/, '') || '[]');
}
const lettered = value => (Array.isArray(value) ? value : value ? [value] : []).filter(d => /^[A-Za-z]:$/.test(d.DeviceID));
function windowsRoots(value, wsl = false) {
  return lettered(value).filter(d => [REMOVABLE, FIXED].includes(Number(d.DriveType))).map(d => ({
    root: wsl ? `/mnt/${d.DeviceID[0].toLowerCase()}` : d.DeviceID + '\\',
    label: d.VolumeName || d.DeviceID, removable: Number(d.DriveType) === REMOVABLE, identity: d.VolumeSerialNumber || d.DeviceID,
  }));
}
// Node may report a wider volume serial number than Win32_LogicalDisk, which has its low 32 bits. Zero identifies nothing.
function describes(serial, volume) {
  if (!volume) return volume === '' && !serial;
  return !!serial && !/^0*$/.test(serial) && volume.split(':')[0].padStart(8, '0').slice(-8) === serial.toLowerCase().padStart(8, '0');
}
// Reuses PowerShell's answer only while every drive letter still holds the volume that answer described.
class WindowsDrives {
  constructor({ query = queryWindows, stat = fs.stat } = {}) {
    this.query = query; this.stat = stat;
    this.known = null; this.latest = null; this.order = 0; this.hung = new Set();
  }
  async list({ folders = [], maxAgeMs = Infinity } = {}) {
    const asked = ++this.order, known = this.known;
    if (known && performance.now() - known.at < maxAgeMs && await this.unchanged(known, folders)) return known.drives;
    // A query that began before this caller asked may have missed the newest card.
    if (!(this.latest?.started > asked)) this.latest = this.ask();
    return this.latest.answer;
  }
  async unchanged({ volumes }, folders) {
    // A folder on a letter that was a network or optical drive has nothing to compare with.
    const letters = folders.map(folder => /^[a-z](?=:)/i.exec(folder)?.[0].toUpperCase()).filter(Boolean);
    if (letters.some(letter => !volumes.has(letter))) return false;
    return (await Promise.all([...volumes].map(async ([letter, volume]) => await this.volume(letter) === volume))).every(Boolean);
  }
  ask() {
    const request = { started: ++this.order };
    request.answer = (async () => {
      const drives = lettered(await this.query()), found = new Map(drives.map(d => [d.DeviceID[0].toUpperCase(), d]));
      // A disconnected network drive can hold one of Node's four file threads for many seconds.
      const letters = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].filter(letter => ![NETWORK, OPTICAL].includes(Number(found.get(letter)?.DriveType)));
      const volumes = new Map(await Promise.all(letters.map(async letter => [letter, await this.volume(letter)])));
      const described = [...volumes].every(([letter, volume]) => describes(found.get(letter)?.VolumeSerialNumber, volume));
      if (this.latest === request) this.known = described ? { drives, volumes, at: performance.now() } : null;
      return drives;
    })();
    return request;
  }
  // '' is a letter without a readable volume, null one that did not answer in time.
  async volume(letter) {
    if (this.hung.has(letter)) return null;
    let timer;
    const read = this.stat(`${letter}:\\`, { bigint: true }).then(s => `${s.dev.toString(16)}:${s.ino}`, () => '')
      .finally(() => { clearTimeout(timer); this.hung.delete(letter); });
    return Promise.race([read, new Promise(resolve => { timer = setTimeout(() => { this.hung.add(letter); resolve(null); }, PATIENCE_MS); })]);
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
// folders: where the caller is about to read or write; maxAgeMs: when to ask Windows again even if no drive changed.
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
class DeviceMonitor {
  constructor({ discover = discoverDevices, onChange = () => {}, intervalMs = 5000 } = {}) {
    this.discover = discover; this.onChange = onChange; this.intervalMs = intervalMs;
    this.devices = []; this.error = ''; this.busy = null; this.stopped = false;
  }
  async refresh() {
    if (this.busy) return this.busy;
    this.busy = (async () => {
      try {
        const devices = await this.discover();
        if (this.stopped) return this.snapshot();
        const changed = JSON.stringify(devices) !== JSON.stringify(this.devices) || this.error;
        this.devices = devices; this.error = '';
        if (changed) this.onChange(this.snapshot());
      } catch { if (!this.stopped) { this.error = 'Card detection unavailable. You can still open a folder.'; this.onChange(this.snapshot()); } }
      finally { this.busy = null; }
      return this.snapshot();
    })();
    return this.busy;
  }
  snapshot() { return { devices: this.devices, error: this.error }; }
  start() { void this.refresh(); this.timer = setInterval(() => void this.refresh(), this.intervalMs); this.timer.unref(); }
  async close() { this.stopped = true; clearInterval(this.timer); await this.busy; }
}
module.exports = { discoverDevices, inspectRoots, WindowsDrives, windowsRoots, linuxRoots, DeviceMonitor, macRoots, parseDiskInfo };
