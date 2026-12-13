// One table owns shortcuts, search, help and keyboard preferences. Mod means
// Command on macOS and Control elsewhere; both are accepted for shared editing shortcuts.
(function(root) {
  // 'tether' is the studio workspace: Review's photo stage with the capture tools around it.
  const ALL = ['review', 'grid', 'develop', 'compare', 'tether'], APP = [...ALL, 'stage'], STAGE = ['review', 'tether', 'compare'];
  const table = [];
  const add = (id, title, category, keys, context = ALL, extra = {}) => table.push({ id, title, category, shortcuts: { default: keys, darwin: keys.map(k => k.replaceAll('Mod', 'Meta')), win32: keys.map(k => k.replaceAll('Mod', 'Ctrl')) }, context, ...extra });
  add('settings', 'Settings', 'Application', ['Mod+,'], APP, { typing: true, ignoreShift: true, allowModifiers: ['Alt'] });
  add('open', 'Open folder…', 'Application', ['Mod+O'], APP, { typing: true, ignoreShift: true, allowModifiers: ['Alt'] });
  add('export', 'Export finished images…', 'Files', ['Mod+Shift+E'], ALL, { typing: true, allowModifiers: ['Alt'] });
  add('contact-sheet', 'Export Contact Sheet…', 'Files', [], ALL, { button: 'contact-sheet' });
  add('slideshow', 'Play slideshow', 'View', ['Mod+Enter'], ALL, { button: 'start-slideshow' });
  add('fullscreen-key', 'Fullscreen (F11)', 'View', ['F11'], ALL, { typing: true, ignoreShift: true, allowModifiers: ['Ctrl','Meta','Alt'] });
  add('switch-view', 'Switch review / contact sheet', 'View', ['Ctrl+Tab'], ALL, { typing: true, ignoreShift: true, allowModifiers: ['Meta','Alt'] });
  add('edit', 'Edit in external editor…', 'Files', ['Mod+E'], ALL, { allowModifiers: ['Alt'] });
  add('batch-rename', 'Batch Rename…', 'Files', [], ALL, { button: 'batch-rename' });
  add('batch-rename-undo', 'Undo Last Batch Rename', 'Edit', [], ALL, { button: 'batch-rename-undo' });
  add('copy-picks', 'Copy picks…', 'Files', []);
  add('configure-editors', 'Configure external editors…', 'Application', []);
  add('check-updates', 'Check for updates…', 'Application', [], APP, { desktopOnly: true });
  for (const [id, title, button] of [['recipe-reset','Reset photo to recipe','develop-reset'],['recipe-update','Update recipe','develop-recipe-update'],['recipe-duplicate','Duplicate recipe','develop-recipe-duplicate'],['recipe-default','Set recipe as default','develop-recipe-default'],['recipe-delete','Delete recipe','develop-recipe-delete'],['recipe-import','Import recipes…','develop-recipe-import'],['recipe-export','Export recipe…','develop-recipe-export'],['recipes-export','Export user recipes…','develop-recipes-export']])
    add(id, title, 'Develop', [], ['develop'], { button });
  add('original', 'Show original / external edit', 'View', ['\\'], ['review','tether','grid','compare'], { ignoreShift: true });
  add('escape', 'Clear selection / exit fullscreen / fit', 'View', ['Escape'], ALL, { ignoreShift: true, allowModifiers: ['Ctrl','Meta','Alt'] });
  add('export-proof', 'Toggle export proof', 'View', ['Mod+Shift+F'], ['review','develop','tether'], { desktop:true });
  add('fullscreen', 'Toggle fullscreen', 'View', ['F'], ALL, { ignoreShift: true });
  add('fullscreen-system', 'System fullscreen', 'View', ['Ctrl+Meta+F'], ALL, { typing: true });
  add('undo', 'Undo', 'Edit', ['Mod+Z'], ALL, { allowModifiers: ['Alt'] });
  add('redo', 'Redo', 'Edit', ['Mod+Shift+Z'], ALL, { allowModifiers: ['Alt'] });
  add('select-all', 'Select all visible photos', 'Selection', ['Mod+A'], ALL, { ignoreShift: true, primaryModifier: true, allowModifiers: ['Alt'] });
  for (let n=0;n<=8;n++) add('color-alt-'+n, n ? 'Set color '+n : 'Clear color', 'Labels', ['Alt+'+n], ALL, { ignoreShift: true, allowModifiers: ['Ctrl','Meta'] });
  add('zoom-in', 'Zoom in', 'Zoom', ['Mod+=','Mod++','Mod+Shift+='], STAGE, { codes: ['Equal','NumpadAdd'], loupe: 'zoom-in' });
  add('zoom-out', 'Zoom out', 'Zoom', ['Mod+-','Mod+_'], STAGE, { codes: ['Minus','NumpadSubtract'], loupe: 'zoom-out' });
  add('fit', 'Fit photo', 'Zoom', ['Mod+0','Mod+Shift+0'], STAGE, { codes: ['Digit0','Numpad0'], loupe: 'fit' });
  add('zoom-toggle', 'Toggle zoom', 'Zoom', ['Z'], STAGE, { ignoreShift: true, loupe: 'toggle' });
  add('pan', 'Zoom / hold to pan', 'Zoom', ['Space'], STAGE, { ignoreShift: true, loupe: 'space' });
  add('delete', 'Move to PhotoCull Trash / delete in Trash', 'Edit', ['Delete','Backspace']);
  add('delete-permanent', 'Delete permanently…', 'Edit', ['Shift+Delete','Shift+Backspace']);
  add('restore', 'Restore from PhotoCull Trash', 'Edit', ['R'], ALL, { ignoreShift: true, when: 'trash' });
  add('sources', 'Toggle sources sidebar', 'View', ['B'], ALL, { ignoreShift: true });
  add('details', 'Toggle details sidebar', 'View', ['I'], ALL, { ignoreShift: true });
  for (const [key, direction] of [['ArrowLeft','left'],['ArrowRight','right'],['ArrowUp','up'],['ArrowDown','down']]) {
    add('navigate-'+direction, 'Next photo: '+direction, 'Navigation', [key]);
    add('extend-'+direction, 'Extend selection: '+direction, 'Selection', ['Shift+'+key]);
  }
  const browsing = ['review', 'grid', 'develop', 'tether'];
  // Ctrl+Meta+F belongs to system fullscreen.
  add('find-photos', 'Search photos', 'Navigation', ['Ctrl+F', 'Meta+F'], browsing, { typing: true });
  for (const [key, jump, title, range] of [
    ['Home', 'first', 'First photo in view', 'Extend selection to first photo'],
    ['End', 'last', 'Last photo in view', 'Extend selection to last photo'],
    ['PageUp', 'page-up', 'Previous grid page', 'Extend selection one page up'],
    ['PageDown', 'page-down', 'Next grid page', 'Extend selection one page down']
  ]) {
    const modes = jump.startsWith('page-') ? ['grid'] : browsing;
    add('navigate-' + jump, title, 'Navigation', [key], modes, { jump });
    add('extend-' + jump, range, 'Selection', ['Shift+' + key], modes, { jump, extend: true });
  }
  for (const [key, flag] of [['P','pick'],['X','reject'],['U','none']]) add('flag-'+flag, {pick:'Pick',reject:'Reject',none:'Clear flag'}[flag], 'Labels', [key], ALL, { ignoreShift: true });
  for (let n=0;n<=5;n++) add('rating-'+n, 'Rating '+n, 'Labels', [String(n)], ALL, { ignoreShift: true });
  for (let n=6;n<=9;n++) add('color-'+n, 'Set color '+(n-5), 'Labels', [String(n)], ALL, { ignoreShift: true });
  add('review-space', 'Open photo in review', 'View', ['Space'], ['grid'], { ignoreShift: true });
  add('review-zoom', 'Open photo zoomed', 'Zoom', ['Z'], ['grid'], { ignoreShift: true });
  for (const [key, mode, title] of [['G','grid','Contact sheet'],['E','review','Review'],['D','develop','Develop']]) add('view-'+mode,title,'View',[key],ALL,{ignoreShift:true});
  add('view-tether','Tether workspace','View',[]);
  add('help','Keyboard shortcuts / Help','Help',['?'],APP,{ignoreShift:true});
  add('develop-copy','Copy develop settings','Develop',['Mod+Shift+C'],['develop']);
  add('develop-paste','Paste develop settings','Develop',['Mod+Shift+V'],['develop']);
  add('clipping','Toggle clipping warnings','Develop',['J'],['develop'],{ignoreShift:true});
  add('before','Before / after adjustments','Develop',['\\'],['develop'],{ignoreShift:true});
  add('develop-crop','Crop and straighten','Develop',['Shift+C'],['develop'],{button:'develop-crop',typing:true});
  // Culling shortcuts share this registry with palette, Help and customization.
  add('focus-overlay','Toggle autofocus overlay','Culling',['A']);
  add('focus-zoom','Zoom to autofocus point','Culling',['Shift+A']);
  add('burst-stack','Expand / collapse burst','Culling',['S'],ALL,{ignoreShift:true});
  add('burst-compare', 'Compare burst', 'Culling', [], browsing);
  add('burst-keep','Keep sharpest in burst…','Culling',[]);
  add('view-compare','Compare selected photos','View',['C'],ALL);
  add('develop-split','Split before / after (Shift+backslash)','Develop',['|'],['develop']);
  add('palette','Command palette','Application',['Mod+K','Mod+Shift+P'],APP,{typing:true});
  add('go-photo','Go to photo by name','Navigation',[]);
  add('backup','Back up card or folder…','Files',[]);
  add('treat-card','Treat this folder as a camera card','Files',[]);
  add('about','About PhotoCull','Help',[]);
  add('welcome','Welcome / essential keys','Help',[]);
  add('diagnostics','Copy diagnostics','Help',[]);
  add('logs','Open log folder','Help',[]);
  // Tether. 'stage' is the expanded Live View; 'tether-review' is Review while a tether shoot runs, so J stays free in ordinary Review.
  const TETHER=APP;
  add('tether-shutter','Capture with tethered camera','Tether',['T'],TETHER,{desktop:true});
  add('tether-pause','Pause / resume tether','Tether',['Shift+T'],TETHER,{desktop:true});
  add('tether-live-view','Live View','Tether',['L'],TETHER,{desktop:true});
  add('tether-overlay-toggle','Toggle overlay image','Tether',['O'],['review','tether','stage']);
  add('tether-focus-mask','Toggle focus mask','Tether',['M'],['review','tether']);
  add('tether-exposure-warning','Toggle exposure warning','Tether',['J'],['tether','tether-review','stage']);
  add('tether-jump-latest','Jump to latest capture','Tether',['Y'],TETHER);
  add('tether-move-selects','Move to Selects / Capture','Tether',['/'],['tether'],{desktop:true});
  for(const [id,title,desktop] of [['tether-start','Start tethered session…',true],['tether-stop','Stop tethered session',true],['tether-aids','Configure composition and review aids…'],['tether-follow-pause','Pause / resume following new captures'],['tether-pin-reference','Pin reference shot for Compare'],['tether-new-shot','New capture shot folder…',true],['tether-guides-toggle','Toggle composition guides'],['tether-aspect-toggle','Toggle aspect ratio mask'],['tether-af','Autofocus (AF-On)',true],['tether-counter-reset','Reset capture counter',true],['tether-composition','Toggle Test Shot (Composition) Mode',true]])
    add(id,title,'Tether',[],TETHER,desktop?{desktop:true}:{});
  add('wb-pick','White balance eyedropper','Develop',[],['develop','tether'],{desktop:true});
  for (const [name, title, key, hold] of [
    ['exposure','Exposure','Q','light.exposure'], ['contrast','Contrast','W','light.contrast'],
    ['highlights','Highlights','H','light.highlights'], ['shadows','Shadows','K','light.shadows'],
    ['temperature','Temperature','V','wb.temp'], ['tint','Tint','N','wb.tint'], ['saturation','Saturation','[','color.saturation']
  ]) add('speed-edit-'+name, 'Speed Edit '+title+' (hold)', 'Develop', [key], ['develop','review','tether'], { hold, desktop:true, ignoreShift:true });
  function normalize(binding) {
    if (typeof binding !== 'string' || !binding || binding.length>80) throw new Error('Invalid shortcut.');
    const parts=binding.split('+'), key=parts.pop() || '+', mods=new Set(parts.filter(Boolean).map(p=>({Control:'Ctrl',Command:'Meta',Cmd:'Meta',Option:'Alt'}[p]||p)));
    if ([...mods].some(p=>!['Ctrl','Meta','Mod','Alt','Shift'].includes(p))) throw new Error('Invalid shortcut modifier.');
    return [...['Mod','Ctrl','Meta','Alt','Shift'].filter(p=>mods.has(p)),key===' '?'Space':key.length===1?key.toUpperCase():key].join('+');
  }
  function eventKey(e) {
    let key=e.key===' '?'Space':e.key;
    if(['Control','Meta','Alt','Shift','CapsLock','Dead','Unidentified'].includes(key))return null;
    // The produced symbol already identifies Shift on punctuation.
    const shift=e.shiftKey && !(key.length===1 && !/[a-z0-9]/i.test(key));
    return normalize([e.ctrlKey?'Ctrl':null,e.metaKey?'Meta':null,e.altKey?'Alt':null,shift?'Shift':null,key].filter(Boolean).join('+'));
  }
  function shortcuts(command, custom={}) { return Object.hasOwn(custom,command.id)?custom[command.id]:command.shortcuts.default; }
  function variants(binding, ignoreShift=false) {
    const values=binding.includes('Mod+')?['Ctrl','Meta','Ctrl+Meta'].map(mod=>binding.replace('Mod',mod)):[binding];
    return values.flatMap(k=>ignoreShift&&!k.includes('Shift+')?[k,k.replace(/([^+]+)$/, 'Shift+$1')]:[k]);
  }
  function bindingVariants(command,bindings,defaults) {
    let values=bindings.flatMap(k=>variants(normalize(k),defaults&&command.ignoreShift));
    if(defaults)for(const mod of command.allowModifiers||[])values=values.flatMap(k=>[k,normalize(mod+'+'+k)]);
    return [...new Set(values)];
  }
  const scope=c=>c==='tether-review'?'review':c;
  function overlaps(a,b){return a.context.some(c=>b.context.some(d=>scope(c)===scope(d)));}
  const active=(command,context)=>[].concat(context).some(c=>command.context.includes(c));
  function conflicts(commands,custom,id,bindings,{defaults=false}={}) {
    const command=commands.find(c=>c.id===id); if(!command)throw new Error('Unknown command.');
    const proposed=bindingVariants(command,bindings,defaults);
    return commands.filter(c=>c.id!==id&&overlaps(command,c)&&bindingVariants(c,shortcuts(c,custom),!Object.hasOwn(custom,c.id)).some(v=>proposed.includes(v)));
  }
  function matches(command,event,custom={},platform='web',key=eventKey(event)) {
    const changed=Object.hasOwn(custom,command.id);
    if(!changed&&command.primaryModifier&&(platform==='darwin'?!event.metaKey:platform!=='web'&&!event.ctrlKey))return false;
    if(!changed)for(const mod of command.allowModifiers||[])key=key?.replace(mod+'+','');
    return shortcuts(command,custom).some(k=>variants(normalize(k),!changed&&command.ignoreShift).includes(key)) || !changed && command.codes?.includes(event.code) && (event.ctrlKey||event.metaKey) && !event.altKey;
  }
  function loupeAction(event) {return table.find(command=>command.loupe&&matches(command,event))?.loupe || null;}
  function validateCustom(value) {
    if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).length>500)throw new Error('Invalid shortcuts.');
    const out={};for(const [id,keys] of Object.entries(value)){
      if(!/^[a-z0-9-]{1,100}$/.test(id)||!Array.isArray(keys)||keys.length>8)throw new Error('Invalid shortcuts.');
      out[id]=[...new Set(keys.map(normalize))];
    }
    for(const id of Object.keys(out))if(table.some(c=>c.id===id)&&conflicts(table,out,id,out[id]).length)throw new Error('Shortcut conflict for '+id+'.');
    return out;
  }
  // A saved binding takes precedence over defaults introduced by newer commands.
  function migrateCustom(value) {
    let custom;
    try{custom=Object.fromEntries(Object.entries(value).map(([id,keys])=>[id,[...new Set(keys.map(normalize))]]));}catch{return validateCustom(value);}
    for(const id of Object.keys(custom))if(table.some(c=>c.id===id))
      for (const clash of conflicts(table, custom, id, custom[id])) {
        const fallback = clash.hold || clash.jump || clash.id.startsWith('tether-') || ['slideshow','develop-crop','export-proof','find-photos'].includes(clash.id);
        if (fallback && !Object.hasOwn(custom, clash.id)) custom[clash.id] = [];
      }
    return validateCustom(custom);
  }
  function fuzzy(query,text) {
    query=query.toLowerCase().trim();text=text.toLowerCase();if(!query)return 1;
    let index=0,score=0,last=-2;for(const char of query){const at=text.indexOf(char,index);if(at<0)return 0;score+=at===last+1?4:1;last=at;index=at+1;}return score+(text.includes(query)?20:0);
  }
  function create({actions,context,custom=()=>({}),enabled=()=>true,onRun=()=>{},platform='web'}) {
    const commands=table.map(row=>({...row,enabled:()=>enabled(row),run:event=>actions[row.id]?.(event)}));
    return {commands,execute(id,event={}){const c=commands.find(c=>c.id===id);if(!c||!active(c,context())||!c.enabled())return false;const input=typeof event.preventDefault==='function'?event:{...event,preventDefault(){}};const result=c.run(input);onRun(c);return result??true;},
      dispatch(event, { typing = false, button = false } = {}) {
        if (event.defaultPrevented || button && !event.ctrlKey && !event.metaKey && [' ', 'Space', 'Enter'].includes(event.key)) return false;
        const key = eventKey(event);
        if (!key) return false;
        const current = context(), bindings = custom();
        const command = commands.find(c => (!typing || c.typing) && active(c, current) &&
          matches(c, event, bindings, platform, key) && c.enabled());
        if (!command) return false;
        event.preventDefault();
        this.execute(command.id, event);
        return true;
      },
      search(query,recent=[]){return commands.map(c=>({command:c,score:fuzzy(query,c.title+' '+c.category)+(query?0:Math.max(0,10-recent.indexOf(c.id))*(recent.includes(c.id)?1:0))})).filter(r=>r.score>0).sort((a,b)=>b.score-a.score).map(r=>r.command);}};
  }
  const api={table,create,normalize,eventKey,shortcuts,conflicts,validateCustom,migrateCustom,fuzzy,variants,matches,loupeAction,active};
  if(typeof module==='object')module.exports=api;else root.PhotoCullCommands=api;
})(typeof globalThis==='object'?globalThis:this);
