// node scripts/culling-bonus-ui-smoke.cjs [REPORT_FOLDER]
// Disposable generated photos; native analysis/rendering and camera metadata are mocked.
// Backend decision persistence remains real. The keep-sharpest batch is tested in culling.test.cjs.
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict'),sharp=require('sharp');
const {launch}=require('./launch.cjs');
async function main() {
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'photocull-bonus-ui-')),photos=path.join(root,'photos'),reports=path.resolve(process.argv[2] || 'artifacts/culling-bonus');await fs.mkdir(photos);await fs.mkdir(reports,{recursive:true});
  for(let i=0;i<6;i++) {
    const svg=`<svg width="3600" height="2400" xmlns="http://www.w3.org/2000/svg"><rect width="3600" height="2400" fill="${['#4e6c57','#52715c','#45614f','#6b627d','#47795d','#5f5e73'][i]}"/><circle cx="2448" cy="1008" r="480" fill="#b2c4a5"/><path d="M0 2100 1000 900 2000 2100 3600 700V2400H0" fill="#253e34"/><text x="150" y="300" font-family="sans-serif" font-size="140" fill="#dcebd8">Frame ${i+1}</text></svg>`;
    await sharp(Buffer.from(svg)).jpeg().toFile(path.join(photos,`frame-${i+1}.jpg`));await fs.writeFile(path.join(photos,`frame-${i+1}.ARW`),'disposable mock RAW');
  }
  let app;const errors=[],checks=[];
  try {
    app=await launch({env:{...process.env,PHOTOCULL_DATA_DIR:path.join(root,'state')}});const page=await app.firstWindow();page.on('pageerror',e=>errors.push(e.message));
    await page.route('**/app.js',async route=>{const response=await route.fetch();await route.fulfill({response,body:`
      const bonusBridge=window.photocull;
      window.__bonusMock={keeps:[],scores:0};
      const bonusFrame=async(settings={})=>{const c=document.createElement('canvas');c.width=1200;c.height=800;const ctx=c.getContext('2d');ctx.fillStyle=settings.light?.exposure>0?'#9baa72':'#546e65';ctx.fillRect(0,0,1200,800);ctx.fillStyle='#c5d3aa';ctx.beginPath();ctx.arc(816,336,150,0,Math.PI*2);ctx.fill();return{blob:await new Promise(r=>c.toBlob(r,'image/jpeg')),width:1200,height:800,renderMs:5,loadMs:0,histogram:null};};
      window.photocull=Object.freeze({...bonusBridge,canAnalyze:true,canDevelop:true,
        metadata:async(session,id)=>{
          const index=state.session.items.findIndex(i=>i.id===id), x=[2448,1152,1584,2160,1332,null][index];
          const focus=x===null ? null : PhotoCullCulling.normalizeFocus({Make:'SONY',FocusLocation:'3600 2400 '+x+' 1008',FocusFrameSize:'90 60 257'});
          return {cameraKey:'Sony:fixture',camera:'Sony A7C II',captureTime:Date.UTC(2026,0,1)+index*200+(index<3?0:2000),focus};
        },
        metadataMany:(session,ids)=>Promise.all(ids.map(async id=>({id,value:await window.photocull.metadata(session,id)}))),
        sharpnessMany:async(session,[id])=>{await new Promise(r=>setTimeout(r,40));window.__bonusMock.scores++;return [{id,value:[10,30,20,15,12,9][state.session.items.findIndex(i=>i.id===id)]}];},
        keepSharpest:async(session,ids)=>{window.__bonusMock.keeps.push({session,ids});return {best:ids[1],items:ids.map((id,i)=>({id,flag:i===1?'pick':'reject'}))};},
        developInfo:async()=>({base:{profile:{id:'lc.neutral'},wb:{mode:'asShot',temp:5200,tint:2},light:{exposure:0},optics:{lens_profile:false,vignetting_midpoint:50},detail:{sharpen_amount:0,nr_luminance:0,nr_color:0}},asShot:{temp:5200,tint:2},camera:'Sony A7C II',lensDatabase:false}),
        developRender:async(s,id,settings)=>bonusFrame(settings),developResult:async()=>bonusFrame({light:{exposure:2}}),lensDatabase:async()=>({installed:false,megabytes:3})
      });\n`+await response.text()});});
    await page.reload();await page.evaluate(async folder=>{syncSettings(await api.settings({autoAdvance:false,burstGap:3}));loadSession(await api.openPath(folder,false));},photos);
    await page.waitForFunction(()=>culling.scores.size===6);await page.waitForFunction(()=>document.querySelector('#review-image').dataset.complete==='yes');
    await page.keyboard.press('a');await page.waitForFunction(()=>!document.querySelector('#image-viewport .focus-overlay').hidden);
    const checkBox=async()=>page.evaluate(()=>{const b=document.querySelector('#review-image').getBoundingClientRect(),p=document.querySelector('#image-viewport .focus-box').getBoundingClientRect();return {x:(p.x+p.width/2-b.x)/b.width,y:(p.y+p.height/2-b.y)/b.height};});
    let point=await checkBox();assert.ok(Math.abs(point.x-.68)<.001 && Math.abs(point.y-.42)<.001);checks.push('AF mark matches normalized camera coordinates at Fit');
    await page.keyboard.press('3');
    await page.waitForFunction(()=>state.session.items[0].rating===3 && !state.pendingSaves);
    assert.ok(await page.locator('#burst-keep').isEnabled(), 'Keep sharpest is available after saving a rating');
    await page.keyboard.press('Shift+A');await page.waitForFunction(()=>loupe.view.zoom.mode==='ratio' && !loupe.view.animation);assert.equal(await page.evaluate(()=>loupe.view.zoom.percent),100);assert.ok(Math.abs(await page.evaluate(()=>loupe.view.center.x)-.68)<.001);point=await checkBox();assert.ok(Math.abs(point.x-.68)<.001);
    const viewport=await page.locator('#image-viewport').boundingBox();await page.mouse.move(viewport.x+viewport.width/2,viewport.y+viewport.height/2);await page.mouse.down();await page.mouse.move(viewport.x+viewport.width/2+75,viewport.y+viewport.height/2+30,{steps:5});await page.mouse.up();point=await checkBox();assert.ok(Math.abs(point.x-.68)<.001);checks.push('100% zoom centers AF point and overlay follows pan');
    await page.screenshot({path:path.join(reports,'bonus-focus-loupe-linux.png')});
    await page.locator('#burst-context').click();
    const compareBurst = page.getByRole('menuitem', {name:'Compare burst'});
    assert.ok(await compareBurst.isVisible());
    await compareBurst.click();
    await page.waitForFunction(()=>state.mode==='compare' && survey.panes.length===4);
    assert.deepEqual(await page.locator('.compare-photo img').evaluateAll(imgs=>imgs.map(img=>img.alt)), ['frame-1.ARW','frame-2.ARW','frame-3.ARW','frame-4.ARW']);
    await page.setViewportSize({width: 375, height: 720});
    await page.getByRole('button', {name:'Zoom to AF', exact:true}).click();
    await page.waitForFunction(()=>survey.panes.every(p=>p.view.zoomed));
    await page.getByRole('button', {name:'Fit all', exact:true}).click();
    assert.ok(await page.evaluate(()=>survey.panes.every(p=>!p.view.zoomed)));
    await page.getByRole('button', {name:'Zoom to AF', exact:true}).click();
    const centers = () => page.evaluate(()=>survey.panes.map(p=>Math.round(p.view.center.x * 100)));
    await page.getByRole('button',{name:'Next 2',exact:true}).click();
    await page.waitForFunction(()=>survey.panes.length===2 && survey.panes.every(p=>p.image.complete && p.view.visible));
    assert.deepEqual(await centers(), [37,37], 'a frame without AF follows the active frame on the new page');
    await page.keyboard.press('ArrowLeft');
    await page.waitForFunction(()=>survey.panes.length===4 && survey.panes.every(p=>p.image.complete && p.view.visible));
    assert.deepEqual(await centers(), [68,32,44,60]);
    assert.ok(await page.evaluate(()=>survey.panes.every(p=>p.view.zoomed)), 'back across the page boundary preserves zoom');
    assert.equal(await page.locator('.compare-pane.active img').getAttribute('alt'), 'frame-4.ARW');
    await page.locator('.compare-pane').first().focus();
    await page.getByRole('button', {name:'Close Compare'}).click();
    await page.setViewportSize({width: 1440, height: 960});
    assert.equal(await page.evaluate(()=>state.mode), 'review');
    assert.equal(await page.evaluate(()=>selection().length), 1);
    checks.push('Compare burst opens just the current stack without expanding it or selecting it for batch decisions');
    assert.deepEqual(await page.evaluate(() => {
      const items = state.session.items, saved = new Map(culling.metadata), opened = () => items.map(item => culling.expanded.has(culling.byId.get(item.id).id));
      toggleBurst(culling.byId.get(items[0].id));
      for (const { id } of items.slice(3)) culling.metadata.set(id, { ...saved.get(id), cameraKey: 'Sony:other' });
      regroupBursts();
      const result = { bursts: culling.bursts.map(burst => burst.ids.length), opened: opened() };
      for (const [id, metadata] of saved) culling.metadata.set(id, metadata);
      culling.expanded.clear(); regroupBursts(); render();
      return result;
    }), { bursts: [3, 3], opened: Array(6).fill(true) }, 'an opened burst stays open when it divides');
    await page.evaluate(async () => {syncSettings(await api.settings({burstGap:1})); render();});
    await page.locator('#search').fill('frame-2 OR frame-3 OR frame-4');
    await page.locator('#burst-context').click();
    await page.getByRole('menuitem', {name:'Compare 2 visible frames'}).click();
    assert.ok(await page.evaluate(()=>survey.panes.every(p=>!p.view.zoomed)), 'a new comparison starts at Fit');
    await page.keyboard.press('ArrowRight');
    assert.deepEqual(await page.locator('.compare-photo img').evaluateAll(imgs=>imgs.map(img=>img.alt)), ['frame-2.ARW','frame-3.ARW']);
    assert.equal(await page.locator('.compare-pane.active img').getAttribute('alt'), 'frame-3.ARW');
    await page.keyboard.press('c');
    await page.locator('#search').fill('');
    await page.locator('#image-viewport').focus();
    checks.push('a new burst comparison fits the visible frames and keeps arrow navigation inside the burst');
    await page.keyboard.press('g');await page.waitForFunction(()=>document.querySelectorAll('.grid-card').length===2);assert.equal(await page.locator('.burst-badge').first().textContent(),'▸ 3');
    await page.keyboard.press('s');await page.waitForFunction(()=>document.querySelectorAll('.grid-card').length===4);assert.ok((await page.locator('.sharpest-badge').allTextContents()).some(t=>t.includes('Sharpest')));checks.push('burst stack expands in grid and filmstrip, with sharpest frame badge');
    await page.evaluate(()=>{state.marked=new Set(state.session.items.map(i=>i.id));render();});await page.keyboard.press('c');await page.waitForFunction(()=>document.querySelectorAll('.compare-pane').length===4);
    await page.locator('.compare-photo').nth(1).click();await page.keyboard.press('p');await page.waitForFunction(()=>state.session.items[1].flag==='pick');await page.keyboard.press('4');await page.waitForFunction(()=>state.session.items[1].rating===4 && !state.pendingSaves);assert.equal(await page.evaluate(()=>state.session.items[0].flag),'none');
    await page.keyboard.press('Control+0');await page.keyboard.press('z');await page.waitForFunction(()=>survey.panes.every(p=>p.view.zoom.mode==='ratio'));assert.equal(await page.locator('.compare-photo .focus-box').count(),4);checks.push('four-pane Compare links zoom; pick and rate affect keyboard-focused pane');
    await page.waitForFunction(()=>survey.panes.every(p=>p.image.complete && p.view.visible));
    await page.keyboard.press('Shift+A');
    assert.deepEqual(await centers(), [68,32,44,60]);
    const second = await page.locator('.compare-photo').nth(1).boundingBox();
    await page.mouse.move(second.x + second.width / 2, second.y + second.height / 2);
    await page.mouse.down();
    await page.mouse.move(second.x + second.width / 2 + 72, second.y + second.height / 2, {steps: 4});
    await page.mouse.up();
    const [first, active] = await centers();
    assert.ok(active < 32);
    assert.ok(Math.abs((first - active) - 36) <= 1);
    await page.keyboard.press('Control+0');
    await page.keyboard.press('z');
    assert.equal(new Set(await centers()).size, 1);
    checks.push('Shift+A aligns each linked pane to its own focus point, preserves offsets during pan and resets on Fit');
    await page.screenshot({path:path.join(reports,'bonus-compare-four-linux.png')});
    await page.setViewportSize({width: 320, height: 700});
    assert.ok(await page.locator('.compare-caption').evaluateAll(captions => captions.every(cap => {
      const reachable = el => {
        const box = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
      };
      return cap.querySelector('.filename').offsetWidth > 65 && cap.scrollWidth <= cap.clientWidth &&
        [...cap.querySelectorAll('button,select')].every(reachable);
    })));
    await page.setViewportSize({width: 1440, height: 960});
    checks.push('four-pane Compare keeps filenames, flags and ratings visible at 320 px');
    await page.evaluate(()=>{setMode('review');state.selected=state.session.items[0].id;state.marked=new Set(state.session.items.slice(0,2).map(i=>i.id));setMode('compare');});await page.keyboard.press('ArrowRight');assert.equal(await page.evaluate(()=>survey.state.ids[0]),await page.evaluate(()=>state.session.items[2].id));
    await page.locator('.compare-bar input').uncheck();await page.evaluate(()=>document.activeElement?.blur());await page.keyboard.press('z');assert.notEqual(await page.evaluate(()=>survey.panes[0].view.zoom.mode),await page.evaluate(()=>survey.panes[1].view.zoom.mode));checks.push('candidate arrows avoid duplicate panes and unlink permits independent zoom');
    await page.keyboard.press('c');
    await page.evaluate(()=>{state.selected=state.session.items[0].id;resetSelection();render();});
    await page.locator('#pick').click();
    await page.waitForFunction(() => !state.pendingSaves);
    await page.locator('#search').fill('frame-1');
    await page.locator('#burst-keep').click();
    await page.locator('#burst-dialog').waitFor({state:'visible'});
    assert.match(await page.locator('#burst-summary').textContent(),/frame-2.ARW/);
    assert.match(await page.locator('#burst-summary').textContent(), /1 existing pick will be rejected/);
    assert.match(await page.locator('#burst-summary').textContent(), /1 change outside this view/);
    const rows = page.locator('#burst-changes li');
    assert.deepEqual(await rows.locator('.filename').allTextContents(), ['frame-2.ARW', 'frame-3.ARW', 'frame-1.ARW']);
    assert.match(await rows.nth(0).textContent(), /30\.0.*Pick/);
    assert.match(await rows.nth(1).textContent(), /20\.0.*Unflagged → Reject/);
    const crop = await rows.nth(2).locator('img').evaluate(async image => {
      await image.decode();
      const style = getComputedStyle(image), [left, top] = style.objectPosition.split(' ').map(parseFloat);
      return { fit: style.objectFit, x: (image.clientWidth / 2 - left) / image.naturalWidth,
        y: (image.clientHeight / 2 - top) / image.naturalHeight };
    });
    assert.equal(crop.fit, 'none');
    assert.ok(Math.abs(crop.x - .68) < .001 && Math.abs(crop.y - .42) < .001);
    await page.setViewportSize({width: 320, height: 700});
    assert.ok(await page.locator('#burst-dialog').evaluate(dialog => [dialog, dialog.querySelector('ol')].every(el => el.scrollWidth <= el.clientWidth)));
    await page.setViewportSize({width: 667, height: 375});
    assert.ok(await page.locator('#burst-dialog').evaluate(dialog => {
      const list = dialog.querySelector('ol');
      return dialog.scrollHeight <= dialog.clientHeight && list.children[1].getBoundingClientRect().bottom <= list.getBoundingClientRect().bottom;
    }), 'the top two candidates and confirmation fit together in landscape');
    await page.locator('#burst-cancel').click();
    assert.equal(await page.evaluate(()=>window.__bonusMock.keeps.length),0);
    await page.setViewportSize({width: 1440, height: 960});
    await page.locator('#search').fill('');
    await page.waitForFunction(()=>document.querySelector('#metadata').textContent.includes('Rank 3 of 3'));
    checks.push('Details ranks the active frame and Keep sharpest shows scores and proposed flags in order at phone width');
    await page.locator('#burst-keep').click();await page.locator('#burst-confirm').click();await page.locator('#burst-dialog').waitFor({state:'hidden'});assert.equal(await page.evaluate(()=>window.__bonusMock.keeps.length),1);assert.deepEqual(await page.evaluate(()=>state.session.items.slice(0,3).map(i=>i.flag)),['reject','pick','reject']);checks.push('Keep sharpest previews exact flag changes and only submits after confirmation');
    await page.keyboard.press('d');await page.waitForFunction(()=>document.querySelector('#develop-timing').textContent.includes('settled'));await page.evaluate(()=>{developView.change('light.exposure',1);});await page.keyboard.press('Shift+Backslash');await page.locator('#develop-wipe').waitFor({state:'visible'});await page.locator('#develop-wipe').focus();await page.keyboard.press('ArrowRight');assert.equal(await page.locator('#develop-wipe').getAttribute('aria-valuenow'),'51');
    const frame=await page.locator('.develop-frame').boundingBox();await page.mouse.move(frame.x+frame.width*.51,frame.y+frame.height*.5);await page.mouse.down();await page.mouse.move(frame.x+frame.width*.7,frame.y+frame.height*.5,{steps:6});await page.mouse.up();assert.ok(Number(await page.locator('#develop-wipe').getAttribute('aria-valuenow'))>=69);assert.equal(await page.locator('.develop-frame .focus-box').count(),1);
    await page.screenshot({path:path.join(reports,'bonus-develop-wipe-linux.png')});await page.evaluate(()=>document.activeElement?.blur());await page.keyboard.press('Backslash');await page.waitForFunction(()=>!developView.split && developView.before);checks.push('Develop split loads before/after, supports drag and keyboard slider, and preserves backslash toggle');
    await page.evaluate(()=>{setMode('review');state.session.items[0].externalEdit=true;setMode('develop');});await page.waitForFunction(()=>!developView.controls.disabled);await page.evaluate(()=>{developView.saved.edited=true;developView.showResult=true;developView.toggleSplit();});await page.locator('#develop-wipe').waitFor({state:'visible'});assert.equal(await page.locator('.develop-wipe-label.before').textContent(),'RAW develop');assert.equal(await page.locator('.develop-wipe-label.after').textContent(),'External edit');checks.push('external edit split compares edit with saved RAW develop');
    await page.evaluate(async()=>{await developView.flush();setMode('compare');if(!survey.link.checked)throw new Error('Compare link control did not reset');loadSession(await api.openPath(state.session.folder,false));});assert.equal(await page.evaluate(()=>state.mode),'review');checks.push('opening another session leaves Compare with a valid Review selection');
    assert.deepEqual(errors,[]);const report={passed:true,checks,errors,mocked:['metadata','sharpness','native develop','keep-sharpest response']};await fs.writeFile(path.join(reports,'culling-bonus-ui-linux.json'),JSON.stringify(report,null,2));console.log(JSON.stringify(report,null,2));
  } finally {if(app)await app.close();await fs.rm(root,{recursive:true,force:true});}
}
main().catch(e=>{console.error(e);process.exitCode=1;});
