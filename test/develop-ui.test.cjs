const { test } = require('node:test');
const assert = require('node:assert/strict');
const { smooth, histogramData, zoneAt, dragged, quantize, clippingMask, merge, RenderQueue } = require('../src/renderer/histogram.js');
const { speedEditSpecs, speedEditMotion, speedEditWheel, speedEditChange } = require('../src/renderer/histogram.js');
const bins = () => Array(256).fill(0);
const histogram = () => ({r:bins(),g:bins(),b:bins(),luma:bins(),total:1000});
test('histogram averages truncate at endpoints and scale against the interior RGB peak', () => {
  const b=bins();b[0]=30;b[3]=20;
  const s=smooth(b);assert.equal(s[0],10);assert.equal(s[1],12.5);assert.equal(s[2],10);assert.equal(s[3],4);
  const h=histogram();h.r[100]=100;h.luma[100]=400;h.g[150]=25;
  const result=histogramData(h);assert.equal(result.peak,20);assert.equal(result.heights[2][150],.5);assert.equal(result.heights[0][100],1);
  assert.ok(histogramData(histogram()).heights.flat().every(Number.isFinite));
});
test('clipping is max channel fraction, strictly above 0.3%; grayscale follows channel spread', () => {
  const h=histogram();h.r[0]=3;h.g[255]=4;
  assert.equal(histogramData(h).shadows,false);assert.equal(histogramData(h).highlights,true);
  h.r[0]=4;assert.equal(histogramData(h).shadows,true);
  h.r=h.g=h.b=Array(256).fill(10);assert.equal(histogramData(h).gray,true);
  h.b=[...h.b];h.b[10]=100;assert.equal(histogramData(h).gray,false);
});
test('zones include exact boundaries, reject off-plot and NaN', () => {
  for(const [x,name] of [[0,'blacks'],[.149,'blacks'],[.15,'shadows'],[.35,'exposure'],[.65,'highlights'],[.85,'whites'],[1,'whites']])assert.equal(zoneAt(x).control,`light.${name}`);
  for(const x of [-1,1.001,NaN,Infinity])assert.equal(zoneAt(x),null);
});
test('fine drag is one tenth, accumulates fractions, clamps, and rejects hostile input', () => {
  const s={min:-100,max:100,step:1,default:0};
  assert.equal(dragged(s,0,20,200,false),20);assert.equal(dragged(s,0,20,200,true),2);
  assert.equal(dragged(s,99,200,200,false),100);assert.equal(dragged(s,5,NaN,200,false),5);assert.equal(dragged(s,5,20,0,false),5);
  let value=0;for(let i=0;i<10;i++)value=dragged(s,value,.4,200,true);assert.equal(quantize(s,value),0);assert.ok(value>.39);
  assert.equal(quantize(s,NaN),0);assert.equal(quantize({...s,step:.01},.454),.45);
});
test('Speed Edit accumulates drag and wheel motion in slider steps and restores the untouched baseline', () => {
  const exposure = speedEditSpecs.find(spec => spec.id === 'light.exposure');
  const before = { light:{ exposure:1.25, contrast:4 } };
  const delta = speedEditMotion(exposure,0,100/exposure.dragPixels,false,1.25);
  assert.deepEqual(speedEditChange(exposure,before,null,delta),{ settings:{ light:{ exposure:1.75, contrast:4 } }, value:1.75 });
  let fine = 0;
  for (let i = 0; i < 7; i++) fine = speedEditMotion(exposure,fine,1/exposure.dragPixels,true,1.25);
  assert.equal(speedEditChange(exposure,before,null,fine).value,1.25);
  for (let i = 0; i < 3; i++) fine = speedEditMotion(exposure,fine,1/exposure.dragPixels,true,1.25);
  assert.equal(speedEditChange(exposure,before,null,fine).value,1.26);
  const edge = speedEditMotion(exposure,0,900,false,1.25);
  assert.equal(speedEditChange(exposure,before,null,edge).value,5);
  assert.equal(speedEditChange(exposure,before,null,speedEditMotion(exposure,edge,-1,false,1.25)).value,4.99);
  assert.equal(speedEditChange(exposure,before,null,0).settings,before);
  let wheel = { steps:0, pending:0 };
  for (let i = 0; i < 3; i++) {
    wheel = speedEditWheel({deltaMode:0,deltaX:0,deltaY:-25},wheel.pending);
    assert.equal(wheel.steps,0);
  }
  assert.deepEqual(speedEditWheel({deltaMode:0,deltaX:0,deltaY:-25},wheel.pending),{steps:1,pending:0});
  assert.deepEqual(speedEditWheel({deltaMode:1,deltaX:0,deltaY:3},0),{steps:-1,pending:0});
});
test('Speed Edit starts white balance from the photo and keeps its other setting when switching to Custom', () => {
  const temp = speedEditSpecs.find(spec => spec.id === 'wb.temp');
  const before = { wb:{ mode:'asShot', temp:6100, tint:-3 } }, asShot = { temp:5076, tint:4.6 };
  assert.equal(speedEditChange(temp,before,asShot,0).value,5076);
  assert.deepEqual(speedEditChange(temp,before,asShot,50),{ settings:{ wb:{ mode:'custom',temp:5150,tint:4.6 } },value:5150 });
  assert.equal(speedEditChange(temp,before,asShot,0).settings,before);
});
test('clipping mask preserves normal pixels as transparent and paints black blue / white red', () => {
  assert.deepEqual([...clippingMask([0,0,0,255,255,10,1,255,20,30,40,255])],[0,0,255,210,255,0,0,210,0,0,0,0]);
});
test('partial settings merge preserves defaults and replaces curve arrays without mutating', () => {
  const base={light:{exposure:0,contrast:0},curve:{master:[[0,0],[1,1]]}};
  const next=merge(base,{light:{exposure:1},curve:{master:[]}});assert.equal(next.light.contrast,0);assert.equal(base.light.exposure,0);assert.deepEqual(next.curve.master,[]);
});
const tick = () => new Promise(resolve => setImmediate(resolve));
test('render queue allows one request, coalesces latest and settles after idle', async () => {
  const calls=[],published=[],resolvers=[],timers=new Map();let timerId=0,active=0,max=0;
  const q=new RenderQueue((v,settled)=>{calls.push([v.n,settled]);max=Math.max(max,++active);return new Promise(resolve=>resolvers.push(()=>{active--;resolve(v.n);}));},f=>published.push(f),e=>{throw e;},{setTimer:fn=>{timers.set(++timerId,fn);return timerId;},clearTimer:id=>timers.delete(id)});
  q.request({n:1});q.request({n:2});q.request({n:3});assert.deepEqual(calls,[[1,false]]);
  resolvers.shift()();await tick();assert.deepEqual(calls,[[1,false],[3,false]]);assert.deepEqual(published,[1]);
  resolvers.shift()();await tick();assert.deepEqual(published,[1,3]);
  [...timers.values()][0]();assert.deepEqual(calls.at(-1),[3,true]);resolvers.shift()();await tick();assert.equal(max,1);
  q.request({n:4});q.invalidate();resolvers.shift()();await tick();assert.deepEqual(published,[1,3,3]);
});
test('obsolete render errors are suppressed and latest job continues', async () => {
  let reject,resolve;const errors=[],frames=[];
  const q=new RenderQueue(v=>new Promise((a,b)=>{if(v===1)reject=b;else resolve=a;}),f=>frames.push(f),e=>errors.push(e),{setTimer:()=>0,clearTimer:()=>{}});
  q.request(1);q.request(2);reject(new Error('stale'));await tick();resolve('latest');await tick();assert.deepEqual(errors,[]);assert.deepEqual(frames,['latest']);
});
test('TIFF handoff reserves unrelated files, repeated camera names and source images; reuses only owned TIFFs', async t => {
  const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
  const {planTiffs}=require('../src/develop-plan.cjs');const dir=await fs.mkdtemp(path.join(os.tmpdir(),'photocull-tiff-plan-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const existing=path.join(dir,'IMG.tif');await fs.writeFile(existing,'keep edits');
  const items=[{id:'a',name:'IMG.ARW',raw:true},{id:'b',name:'img.NEF',raw:true},{id:'c',name:'NEW.ARW',raw:true}];
  let result=await planTiffs(items,dir);assert.equal(result[0].tiff,path.join(dir,'IMG-2.tif'));assert.equal(result[1].tiff,path.join(dir,'img-3.tif'));assert.equal(result[0].exists,false);
  assert.equal(await fs.readFile(existing,'utf8'),'keep edits');
  items[0].develop={tiff:existing,edited:true};result=await planTiffs(items,dir);assert.equal(result[0].tiff,existing);assert.equal(result[0].exists,true);assert.equal(result[0].edited,true);assert.equal(result[0].own,true);
  await t.test('file symlinks cannot become owned TIFFs',async t=>{
    try { await fs.symlink(existing,path.join(dir,'NEW.tif')); }
    catch(e) { if(process.platform==='win32' && ['EPERM','EACCES','ENOTSUP'].includes(e.code)) { t.skip('File symlinks require Windows Developer Mode or symlink privilege.'); return; } throw e; }
    result=await planTiffs(items,dir);assert.equal(result[2].tiff,path.join(dir,'NEW-2.tif'));
    items[2].develop={tiff:path.join(dir,'NEW.tif')};result=await planTiffs(items,dir);assert.match(result[2].error,/regular/);
  });
  result=await planTiffs(items.slice(0,1),dir,[...items,{id:'source',path:existing}]);assert.match(result[0].error,/unshared/);
  result=await planTiffs(items.slice(0,1),dir,[...items,{id:'other',develop:{tiff:existing}}]);assert.equal(result[0].tiff,path.join(dir,'IMG-2.tif'));
  await assert.rejects(planTiffs(items,'relative'),/folder/);
});

test('saved TIFF folder must still exist and accept writes, and probing leaves it empty', async t => {
  const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
  const {writableFolder}=require('../src/develop-plan.cjs');const dir=await fs.mkdtemp(path.join(os.tmpdir(),'photocull-folder-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  assert.equal(await writableFolder(dir),true);assert.deepEqual(await fs.readdir(dir),[]);
  assert.equal(await writableFolder(path.join(dir,'missing')),false);assert.equal(await writableFolder('relative'),false);
  const file=path.join(dir,'file');await fs.writeFile(file,'keep');assert.equal(await writableFolder(file),false);assert.equal(await fs.readFile(file,'utf8'),'keep');
  if(process.platform!=='win32' && process.getuid?.()!==0){await fs.chmod(dir,0o500);try{assert.equal(await writableFolder(dir),false);}finally{await fs.chmod(dir,0o700);}}
});
