const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { windowsRoots, linuxRoots, inspectRoots, WindowsDrives, DeviceMonitor } = require('../src/devices.cjs');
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
    if (own.hang.has(letter)) return new Promise(() => {});
    if (!drive?.serial) throw Object.assign(new Error('no volume'), { code: 'ENOENT' });
    return { dev: BigInt('0x' + (drive.wide || '') + drive.serial), ino: BigInt(drive.ino ?? 5) };
  };
  own.windows = new WindowsDrives(own);
  own.types = async use => Object.fromEntries((await own.windows.list(use)).map(d => [d.DeviceID[0], d.DriveType]));
  return own;
}
const C = { type: 3, serial: '1A2B3C4D' }, CARD = { type: 2, serial: 'A0B1C2D3' }, DISK = { type: 3, serial: '0B1C2D3E' };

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
    ['a volume without a serial number', { C, E: { ...DISK, serial: '00000000' } }, { C, E: { type: 2, serial: '00000000' } }, 1],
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
  const own = pc({ C, E: DISK }), describe = own.describe;
  own.describe = () => { const seen = describe(); own.drives = { C, E: CARD }; own.describe = describe; return seen; };
  await own.windows.list();
  assert.equal((await own.types()).E, 2); assert.equal(own.queries, 2);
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
test('network and optical drives are never read, and a drive that hangs is read once', async () => {
  const own = pc({ C, D: { type: 5, serial: '33333333' }, Z: { type: 4, serial: '22222222' } });
  await own.windows.list(); await own.windows.list();
  assert.equal(own.queries, 1); assert.ok(own.stats.includes('C')); assert.ok(!own.stats.some(letter => 'DZ'.includes(letter)));
  own.drives = { ...own.drives, E: CARD }; own.hang.add('E'); own.stats = [];
  for (let i = 0; i < 3; i++) assert.equal((await own.types()).E, 2);
  assert.equal(own.queries, 4); assert.equal(own.stats.filter(letter => letter === 'E').length, 1);
});
test('a failed Windows query reaches the caller unless the drives still match an earlier answer', async () => {
  const own = pc({ C }); own.windows.query = async () => { throw new Error('PowerShell failed'); };
  await assert.rejects(own.windows.list(), /PowerShell failed/);
  own.windows.query = own.query; await own.windows.list();
  own.windows.query = async () => { throw new Error('PowerShell failed'); };
  assert.deepEqual(await own.types(), { C: 3 });
  own.drives = { C, E: CARD }; await assert.rejects(own.windows.list(), /PowerShell failed/);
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
