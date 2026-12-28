const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { execFile, spawn } = require('node:child_process');
const { promisify } = require('node:util');
const { once } = require('node:events');
const readline = require('node:readline');
const { discoverDevices, windowsRoots, linuxRoots, inspectRoots, WindowsDrives, DeviceMonitor } = require('../src/devices.cjs');
test('Windows volumes and nested Linux removable partitions map to card roots', () => {
  assert.deepEqual(windowsRoots({ DeviceID: 'F:', VolumeName: 'SONY', VolumeSerialNumber: 'ABC', DriveType: 2 }), [{ root: 'F:\\', label: 'SONY', removable: true, identity: 'ABC' }]);
  assert.equal(windowsRoots([{ DeviceID: 'F:', DriveType: 2 }], true)[0].root, '/mnt/f');
  assert.deepEqual(windowsRoots([{ DeviceID: 'invalid', DriveType: 2 }, { DeviceID: 'Z:', DriveType: 4 }, { DeviceID: 'D:', DriveType: 5 }]), []);
  assert.equal(linuxRoots({ blockdevices: [{ rm: false, tran: 'usb', children: [{ mountpoints: ['/media/card'], uuid: 'ABC', label: 'SONY' }] }] })[0].root, '/media/card');
});

// A PC whose drives can change: answers PowerShell's query and fs.stat, and counts both.
function pc(drives) {
  const own = { drives, queries: 0, stats: [], hang: new Set(), describe: () => Object.entries(own.drives).map(([letter, d]) => ({ DeviceID: letter + ':', DriveType: d.type, VolumeSerialNumber: d.serial ?? null, VolumeName: d.label ?? null })) };
  own.query = async () => { own.queries++; return own.describe(); };
  own.stat = async root => {
    const letter = root[0], drive = own.drives[letter]; own.stats.push(letter);
    if (own.hang.has(letter)) await new Promise(resolve => { own.release = resolve; });
    if (!drive?.serial) throw Object.assign(new Error('no volume'), { code: 'ENOENT' });
    return { dev: drive.dev ?? BigInt('0x' + (drive.wide || '') + drive.serial), ino: BigInt(drive.ino ?? 5) };
  };
  own.windows = new WindowsDrives(own);
  own.types = async use => Object.fromEntries((await own.windows.list(use)).map(d => [d.DeviceID[0], d.DriveType]));
  return own;
}
const C = { type: 3, serial: '1A2B3C4D' }, CARD = { type: 2, serial: 'A0B1C2D3' }, DISK = { type: 3, serial: '0B1C2D3E' }, ZERO = { type: 2, serial: '00000000' };

test('Windows is asked again for exactly the drive changes that can hide a card', async () => {
  for (const [name, before, after, asks, use] of [
    ['nothing', { C, E: CARD }, { C, E: CARD }, 0],
    ['64-bit volume IDs', { C: { ...C, wide: '9F' }, E: CARD }, { C: { ...C, wide: '9F' }, E: CARD }, 0],
    ['an empty reader', { C, E: { type: 2 } }, { C, E: { type: 2 } }, 0],
    ['a card in an empty reader', { C, E: { type: 2 } }, { C, E: CARD }, 1],
    ['a card on a new letter', { C }, { C, E: CARD }, 1],
    ['a removed card', { C, E: CARD }, { C }, 1],
    ['a card in place of a disk', { C, E: DISK }, { C, E: CARD }, 1],
    ['another card on the letter', { C, E: CARD }, { C, E: { ...CARD, serial: '11111111' } }, 1],
    ['a card with the serial number of the disk before it', { C, E: DISK }, { C, E: { ...DISK, type: 2, ino: 1 } }, 1],
    ['a disk without a serial number', { C, E: { ...ZERO, type: 3 } }, { C, E: ZERO }, 1],
    ['a card without a serial number', { C, E: ZERO }, { C, E: ZERO }, 0],
    ['a card whose root ID changes', { C, E: CARD }, { C, E: { ...CARD, ino: 6 } }, 0],
    ['a disk whose root ID changes', { C, E: DISK }, { C, E: { ...DISK, ino: 6 } }, 1],
    ['volume IDs this Node cannot read', { C, E: { ...CARD, dev: 0n } }, { C, E: { ...CARD, serial: '11111111', dev: 0n } }, 1],
    ['a card on a former network letter, seen by its folder', { C, Z: { type: 4, serial: '22222222' } }, { C, Z: CARD }, 1, { folders: ['Z:\\DCIM'] }],
    ['an old answer', { C }, { C }, 1, { maxAgeMs: 0 }],
  ]) {
    const own = pc(before); await own.windows.list(); own.queries = 0; own.drives = after;
    const types = await own.types(use);
    assert.equal(own.queries, asks, name);
    assert.deepEqual(types, Object.fromEntries(Object.entries(after).map(([letter, d]) => [letter, d.type])), name);
  }
});
test('a drive that changes while Windows answers is not trusted afterwards', async () => {
  for (const [before, after] of [[DISK, CARD], [{ type: 2 }, CARD], [{ type: 2 }, ZERO], [{ ...CARD, serial: '11111111' }, CARD]]) {
    const own = pc({ C, E: before }), describe = own.describe;
    own.describe = () => { const seen = describe(); own.drives = { C, E: after }; own.describe = describe; return seen; };
    await own.windows.list();
    assert.deepEqual((await own.windows.list()).find(d => d.DeviceID === 'E:'), { DeviceID: 'E:', DriveType: 2, VolumeSerialNumber: after.serial, VolumeName: null });
    assert.equal(own.queries, 2);
  }
});
test('two cards without a serial number swap to the new label once the answer is old', async () => {
  const own = pc({ C, E: { ...ZERO, label: 'FIRST' } }); await own.windows.list();
  own.drives = { C, E: { ...ZERO, label: 'SECOND' } };
  const card = async maxAgeMs => (await own.windows.list({ maxAgeMs })).find(d => d.DeviceID === 'E:');
  assert.equal((await card(60_000)).DriveType, 2); assert.equal((await card(0)).VolumeName, 'SECOND'); assert.equal((await card(60_000)).VolumeName, 'SECOND');
});
test('no caller gets an answer older than two minutes, even while Windows cannot be asked', async t => {
  const own = pc({ C }); let now = performance.now(); t.mock.method(performance, 'now', () => now);
  await own.windows.list(); own.windows.query = async () => { throw new Error('PowerShell failed'); };
  now += 110_000; assert.deepEqual(await own.types({ folders: ['C:\\Photos'] }), { C: 3 });
  now += 20_000; await assert.rejects(own.windows.list({ folders: ['C:\\Photos'] }), /PowerShell failed/);
});
test('concurrent checks share a query only when it began after they asked', async () => {
  const own = pc({ C }), answers = [], query = own.query;
  await own.windows.list(); own.queries = 0; own.drives = { C, E: DISK };
  own.windows.query = async () => { const seen = await query(); return new Promise(resolve => answers.push(() => resolve(seen))); };
  const together = [own.types(), own.types(), own.types()];
  while (!answers.length) await new Promise(setImmediate);
  own.drives = { C, E: CARD };
  const later = own.types();
  while (answers.length < 2) await new Promise(setImmediate);
  for (const answer of answers.reverse()) answer();
  assert.equal((await later).E, 2);
  assert.deepEqual((await Promise.all(together)).map(types => types.E), [3, 3, 3]); assert.equal(own.queries, 2);
  assert.equal((await own.types()).E, 2, 'the older answer must not replace the newer one');
});
test('network and optical drives are never read, and a drive that hangs holds one read', async () => {
  const own = pc({ C, D: { type: 5, serial: '33333333' }, Z: { type: 4, serial: '22222222' } });
  await own.windows.list(); await own.windows.list();
  assert.equal(own.queries, 1); assert.ok(own.stats.includes('C')); assert.ok(!own.stats.some(letter => 'DZ'.includes(letter)));
  own.drives = { ...own.drives, E: CARD }; own.hang.add('E'); own.stats = [];
  assert.deepEqual((await Promise.all([own.types(), own.types(), own.types()])).map(types => types.E), [2, 2, 2]);
  assert.equal((await own.types()).E, 2); assert.equal(own.stats.filter(letter => letter === 'E').length, 1);
  own.hang.clear(); own.release(); await new Promise(setImmediate);
  await own.windows.list(); own.queries = 0; await own.windows.list(); assert.equal(own.queries, 0, 'a drive that answers again is trusted again');
});
test('a failed Windows query reaches the caller unless the drives still match an earlier answer', async () => {
  const own = pc({ C }); own.windows.query = async () => { throw new Error('PowerShell failed'); };
  await assert.rejects(own.windows.list(), /PowerShell failed/);
  own.windows.query = own.query; await own.windows.list();
  own.windows.query = async () => { throw new Error('PowerShell failed'); };
  assert.deepEqual(await own.types(), { C: 3 });
  own.drives = { C, E: CARD }; await assert.rejects(own.windows.list(), /PowerShell failed/);
});
test('discovery asks PowerShell only as often as its caller allows', { skip: process.platform === 'win32' && 'a script cannot stand in for powershell.exe' }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'photocull-powershell-')), log = path.join(root, 'log'), saved = process.env.PATH, platform = Object.getOwnPropertyDescriptor(process, 'platform');
  t.after(async () => { process.env.PATH = saved; Object.defineProperty(process, 'platform', platform); await fs.rm(root, { recursive: true }); });
  await fs.writeFile(path.join(root, 'powershell.exe'), `#!/bin/sh\necho x >> '${log}'\necho '[{"DeviceID":"E:","DriveType":2},{"DeviceID":"Z:","DriveType":4}]'\n`, { mode: 0o755 });
  process.env.PATH = root + path.delimiter + saved; Object.defineProperty(process, 'platform', { value: 'win32' });
  const asked = async use => { await fs.writeFile(log, ''); await discoverDevices({}, use); return (await fs.readFile(log, 'utf8')).length / 2; };
  assert.equal(await asked(), 1); assert.equal(await asked(), 0); assert.equal(await asked({ maxAgeMs: 60_000 }), 0);
  assert.equal(await asked({ maxAgeMs: 0 }), 1); assert.equal(await asked({ folders: ['E:\\DCIM'] }), 0); assert.equal(await asked({ folders: ['Z:\\DCIM'] }), 1);
});
test('labels of network and optical drives cannot break the Windows answer', { skip: process.platform !== 'win32' && 'needs PowerShell' }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'photocull-labels-')), saved = process.env.PSModulePath; await fs.mkdir(path.join(root, 'Drives'));
  t.after(async () => { process.env.PSModulePath = saved; await fs.rm(root, { recursive: true }); });
  const drive = (letter, type, label) => `[pscustomobject]@{DeviceID='${letter}:';VolumeName=${label};VolumeSerialNumber=$null;DriveType=[uint32]${type}}`, quoted = "([char]0x201C+'disc'+[char]0x201D)";
  await fs.writeFile(path.join(root, 'Drives', 'Drives.psm1'), `function Get-CimInstance { ${drive('Q', 5, quoted)}; ${drive('R', 4, quoted)}; ${drive('S', 2, "'CARD'")} }\nExport-ModuleMember Get-CimInstance`);
  process.env.PSModulePath = root + path.delimiter + saved;
  // The first PowerShell on a fresh machine can take longer than the app waits for an answer. This test is about the labels.
  const start = performance.now();
  await promisify(execFile)('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', 'Get-CimInstance | Select-Object DeviceID | ConvertTo-Json'], { windowsHide: true, timeout: 90000 });
  t.diagnostic(`PowerShell started in ${Math.round(performance.now() - start)} ms`);
  const drives = await new WindowsDrives({ stat: async () => { throw new Error('no volume'); } }).list();
  assert.deepEqual(drives.map(d => [d.DeviceID, d.VolumeName]), [['Q:', null], ['R:', null], ['S:', 'CARD']]);
});
test('every decision in the app asks for its own folder or for a new answer; only the timer accepts a remembered one', { timeout: 20000 }, async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'photocull-fresh-'))), card = path.join(root, 'card'), other = path.join(root, 'other'), world = path.join(root, 'inserted'), log = path.join(root, 'log');
  for (const dir of [card, other]) { await fs.mkdir(dir); await fs.writeFile(path.join(dir, 'photo.ARW'), 'synthetic photo'); }
  // The remembered answer never knows this card, like a card on a former network letter.
  await fs.writeFile(path.join(root, 'drives.cjs'), `const fs = require('node:fs'), devices = require(${JSON.stringify(path.resolve(__dirname, '../src/devices.cjs'))}), card = ${JSON.stringify(card)};
    devices.discoverDevices = async (_, { folders = [], maxAgeMs } = {}) => {
      fs.appendFileSync(${JSON.stringify(log)}, maxAgeMs + '\\n');
      const seen = maxAgeMs === 0 || maxAgeMs === undefined && folders.includes(card);
      return seen && fs.existsSync(${JSON.stringify(world)}) ? [{ id: 'card', root: card, identity: 'SERIAL', label: 'CARD', camera: true, removable: true, photoRoot: card }] : [];
    };`);
  const child = spawn(process.execPath, ['-r', path.join(root, 'drives.cjs'), path.resolve(__dirname, '../src/backend.cjs')], { stdio: ['pipe', 'pipe', 'ignore'], env: { ...process.env, PHOTOCULL_SMOKE_TEST: '', PHOTOCULL_DATA_DIR: path.join(root, 'data') } });
  const exited = once(child, 'exit'); t.after(async () => { child.stdin.end(); await exited; await fs.rm(root, { recursive: true, force: true }); });
  const lines = readline.createInterface({ input: child.stdout })[Symbol.asyncIterator](); let seq = 0;
  const until = async matches => { for (;;) { const entry = JSON.parse((await lines.next()).value); if (matches(entry)) return entry; } };
  const call = async (method, ...params) => { const id = ++seq; child.stdin.write(JSON.stringify({ id, method, params }) + '\n'); const reply = await until(entry => entry.id === id); if (!reply.ok) throw new Error(reply.error); return reply.value; };
  const insert = async () => fs.writeFile(world, ''), remove = async () => { await fs.rm(world); assert.deepEqual((await call('devices')).devices, []); };
  await until(entry => entry.ready);
  const session = await call('scan', card, false), id = session.items[0].id; assert.equal(session.removable, false);
  assert.ok(Number((await fs.readFile(log, 'utf8')).split('\n')[0]) > 0, 'the timer may use a remembered answer');
  await insert();
  await assert.rejects(call('batch-rename-apply', session.id, [id], { template: '{name}-x' }), /unavailable on camera cards/);
  await assert.rejects(call('tether-check-destination', card, null), /Camera cards cannot be tether destinations/);
  await call('decide', session.id, id, { rating: 3 }); await call('scan', other, false);
  assert.deepEqual(await fs.readdir(card), ['photo.ARW']);
  assert.equal((await call('scan', card, false)).removable, true);
  assert.equal((await call('devices')).devices.length, 1); await remove(); await insert();
  const backup = path.join(root, 'backup'); await fs.mkdir(backup); await call('backup-start', card, backup); await remove();
  await insert(); assert.equal((await call('backup-status', card)).safe, true);
  await remove(); assert.equal((await call('backup-status', card)).safe, false);
});
test('camera discovery finds DCIM case-insensitively, ignores internal folders and empty readers', async t => {
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'photocull-device-')); t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (const folder of ['card/dcim/100SONY', 'internal', 'usb']) await fs.mkdir(path.join(root, folder), { recursive: true });
  await fs.writeFile(path.join(root, 'internal', 'photo.JPG'), 'not a card');
  const roots = ['card', 'internal', 'usb', 'empty-reader'].map(label => ({ root: path.join(root, label), label, identity: label, removable: ['card', 'usb'].includes(label) }));
  const devices = await inspectRoots(roots);
  assert.equal(devices.length, 2);
  const card = devices.find(d => d.label === 'card'); assert.ok(card.camera); assert.equal(card.photoRoot, path.join(root, 'card', 'dcim'));
  assert.equal(devices.find(d => d.label === 'usb').camera, false);
});
test('monitor detects insertion, replacement and removal without overlapping discovery', async () => {
  let value = [], count = 0, release;
  const events = []; const monitor = new DeviceMonitor({ onChange: e => events.push(e), discover: async () => { count++; return value; } });
  await monitor.refresh(); assert.equal(events.length, 0);
  value = [{ id: 'card-a' }]; await monitor.refresh(); assert.equal(events.length, 1);
  await monitor.refresh(); assert.equal(events.length, 1);
  value = [{ id: 'card-b' }]; await monitor.refresh(); assert.equal(events.length, 2);
  value = []; await monitor.refresh(); assert.equal(events.length, 3);
  monitor.discover = () => new Promise(resolve => { count++; release = resolve; });
  const before = count, first = monitor.refresh(), duplicate = monitor.refresh();
  release([]); await Promise.all([first, duplicate]); assert.equal(count, before + 1);
  await monitor.close();
});
test('an explicit refresh waits out a timer check that may use a remembered answer, and makes its own', async t => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform'); t.after(() => Object.defineProperty(process, 'platform', platform));
  const started = os => { Object.defineProperty(process, 'platform', { value: os }); const checks = [], monitor = new DeviceMonitor({ intervalMs: 1e6, discover: use => new Promise(resolve => checks.push({ ...use, answer: resolve })) }); monitor.start(); return { checks, monitor }; };
  const turns = async () => { for (let i = 0; i < 5; i++) await new Promise(setImmediate); };
  const { checks, monitor } = started('win32'); assert.ok(checks[0].maxAgeMs > 0);
  const explicit = monitor.refresh(), joined = monitor.refresh(); checks[0].answer([]); await turns();
  assert.deepEqual(checks.map(check => check.maxAgeMs > 0), [true, false]); checks[1].answer([{ id: 'card' }]);
  assert.deepEqual((await explicit).devices, [{ id: 'card' }]); assert.deepEqual((await joined).devices, [{ id: 'card' }]); await monitor.close();
  // Closing starts nothing new, and elsewhere the timer's own answer is already a new one.
  const closing = started('win32'), late = closing.monitor.refresh(), closed = closing.monitor.close(); closing.checks[0].answer([]); await turns();
  assert.equal(closing.checks.length, 1); await Promise.all([late, closed]);
  const mac = started('darwin'), shared = mac.monitor.refresh(); mac.checks[0].answer([{ id: 'card' }]);
  assert.deepEqual((await shared).devices, [{ id: 'card' }]); assert.equal(mac.checks.length, 1); await mac.monitor.close();
});

// macRoots builds POSIX paths, so this only runs where path is POSIX.
test('macOS cards are found under /Volumes and internal/disk-image volumes are ignored', { skip: process.platform === 'win32' }, async () => {
  const {macRoots,parseDiskInfo}=require('../src/devices.cjs');
  const plist=(values)=>'<?xml version="1.0"?><plist><dict>'+Object.entries(values).map(([k,v])=>`<key>${k}</key>${typeof v==='boolean'?`<${v}/>`:`<string>${v}</string>`}`).join('')+'</dict></plist>';
  assert.equal(parseDiskInfo(plist({VolumeName:'Camera &amp; card',Internal:false})).VolumeName,'Camera & card');
  assert.equal(parseDiskInfo(plist({VolumeName:'Camera &#x2603;'})).VolumeName,'Camera ☃');
  const volumes={Camera:{Mounted:true,Internal:false,MountPoint:'/Volumes/Camera',VolumeName:'SONY',VolumeUUID:'ABC'},Internal:{Mounted:true,Internal:true,MountPoint:'/Volumes/Internal'},Installer:{Mounted:true,Internal:false,MountPoint:'/Volumes/Installer',BusProtocol:'Disk Image'}};
  const result=await macRoots({readDirectory:async()=>[...Object.keys(volumes).map(name=>({name,isDirectory:()=>true})),{name:'Macintosh HD',isDirectory:()=>false}],execute:async(_command,args)=>({stdout:plist(volumes[path.basename(args.at(-1))])})});
  assert.deepEqual(result,[{root:'/Volumes/Camera',label:'SONY',removable:true,identity:'ABC'}]);
});
