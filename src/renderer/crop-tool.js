(root => {
  const G = root.PhotoCullCropGeometry;
  const presets = ['2:3', '4:5', '1:1', '16:9', '5:7', '8:10'];
  const handles = { nw: 'Top left', n: 'Top', ne: 'Top right', e: 'Right', se: 'Bottom right', s: 'Bottom', sw: 'Bottom left', w: 'Left' };
  const keys = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
  const same = (a, b) => a.orientation === b.orientation && a.crop.flip_h === b.crop.flip_h && a.crop.flip_v === b.crop.flip_v &&
    String(a.crop.aspect) === String(b.crop.aspect) && a.crop.geometry.angle === b.crop.geometry.angle && G.sameRect(a.crop.geometry.rect, b.crop.geometry.rect);
  class CropTool {
    constructor({ node, button, onDone, onCancel, onFrameChange }) {
      this.onFrameChange = onFrameChange;
      this.surface = node('div', { id: 'develop-crop-surface', tabindex: -1, role: 'group', 'aria-label': 'Crop preview', hidden: '' });
      this.image = node('img', { alt: 'Uncropped photo', draggable: 'false', hidden: '' });
      this.frame = node('div', { id: 'develop-crop-frame', hidden: '' });
      this.move = node('button', { type: 'button', 'data-crop-handle': 'move', 'aria-label': 'Move crop' });
      this.frame.append(this.move, ...Object.entries(handles).map(([key, label]) =>
        node('button', { type: 'button', 'data-crop-handle': key, 'aria-label': label + ' crop handle' })));
      this.line = node('div', { class: 'develop-crop-line', 'aria-hidden': 'true', hidden: '' });
      this.effectiveFrame = node('div', { id: 'develop-crop-effective', 'aria-hidden': 'true', hidden: '' });
      this.surface.append(this.image, this.frame, this.effectiveFrame, this.line);

      const aspectLabel = node('label', { for: 'develop-crop-aspect', text: 'Aspect' });
      const choices = [['original', 'Original'], ['free', 'Free'], ...presets.map(p => [p, p]), ['custom', 'Custom']];
      this.aspect = node('select', { id: 'develop-crop-aspect' }, choices.map(([value, text]) => node('option', { value, text })));
      this.aspect.onchange = () => this.selectAspect(this.aspect.value);
      this.customW = node('input', { type: 'number', min: 1, max: 100000, 'aria-label': 'Crop aspect width' });
      this.customH = node('input', { type: 'number', min: 1, max: 100000, 'aria-label': 'Crop aspect height' });
      this.custom = node('span', { class: 'develop-crop-custom', hidden: '' }, [this.customW, document.createTextNode(' × '), this.customH]);
      this.customW.onchange = this.customH.onchange = () => this.setAspect(this.customAspect());
      const swap = button('Swap width and height', () => {
        const [w, h] = this.state.crop.aspect || this.measuredAspect();
        this.setAspect([h, w]);
      }, { id: 'develop-crop-swap' });
      this.angle = node('input', { id: 'develop-crop-angle', type: 'range', min: -45, max: 45, step: 0.01 });
      this.angle.oninput = () => {
        this.angleStart ||= this.state;
        this.setVisual(G.withAngle(this.visual(this.angleStart), Number(this.angle.value), ...this.size()));
      };
      this.angle.onchange = () => { this.angleStart = null; this.record(); };
      this.angle.onpointercancel = () => {
        if (this.angleStart) this.change(this.angleStart, false);
        this.angleStart = null;
      };
      this.degrees = node('output', { for: 'develop-crop-angle', class: 'tabular' });
      this.ruler = button('Horizon ruler', () => this.setRuler(!this.ruling), { id: 'develop-crop-ruler', 'aria-pressed': 'false' });
      this.rulerHint = node('span', { class: 'subtle small', text: 'Drag along a line that should be level or vertical.', hidden: '' });
      this.flipH = button('Flip horizontal', () => this.flip('flip_h'), { 'aria-pressed': 'false' });
      this.flipV = button('Flip vertical', () => this.flip('flip_v'), { 'aria-pressed': 'false' });
      this.cancel = button('Cancel', onCancel);
      this.effectiveHint = node('span', { class: 'subtle small', text: 'The dashed frame shows the crop after corrections.', hidden: '' });
      this.toolbar = node('div', { id: 'develop-crop-tools', role: 'group', 'aria-label': 'Crop controls', hidden: '' }, [
        node('div', { class: 'develop-crop-row' }, [aspectLabel, this.aspect, this.custom, swap]),
        node('div', { class: 'develop-crop-row' }, [node('label', { for: this.angle.id, text: 'Straighten' }), this.angle, this.degrees, this.ruler, this.rulerHint]),
        node('div', { class: 'develop-crop-row' }, [
          button('Rotate left', () => this.change(G.turnCrop(this.state, -1))),
          button('Rotate right', () => this.change(G.turnCrop(this.state, 1))),
          this.flipH, this.flipV,
          button('Reset crop', () => this.change({ ...this.state, crop: { ...this.state.crop, geometry: { rect: G.unit, angle: 0 }, aspect: null } }), { id: 'develop-crop-reset' }),
          this.cancel, button('Done', onDone, { id: 'develop-crop-done', class: 'button primary' }),
        ]),
        this.effectiveHint,
      ]);
      new ResizeObserver(() => this.layout()).observe(this.surface);
      this.surface.onpointerdown = event => this.down(event);
      this.surface.onpointermove = event => this.moveTo(event);
      this.surface.onpointerup = event => this.up(event);
      this.surface.onpointercancel = this.surface.onlostpointercapture = event => this.up(event, true);
      this.frame.onkeydown = event => {
        const delta = keys[event.key], handle = event.target.dataset.cropHandle;
        if (!delta || !handle || !this.layoutData || this.ruling) return;
        event.preventDefault(); event.stopPropagation();
        const step = (event.shiftKey ? 10 : 1) / this.layoutData.scale;
        this.dragCrop(this.state, handle, delta[0] * step, delta[1] * step);
        this.record();
      };
    }
    open(settings, w, h) {
      this.initial = { settings, w, h };
      this.state = {};
      this.surface.hidden = this.toolbar.hidden = false;
      this.setReady(false);
    }
    orientation() { return this.state?.orientation || this.initial?.settings.orientation || 'Normal'; }
    showImage(url, previewW, previewH, orientation, effectiveRect) {
      if (this.initial) {
        const { settings, w, h } = this.initial;
        this.initial = null;
        const [sourceW, sourceH] = G.orientedSize(orientation, previewW, previewH);
        this.start(settings, ...G.sourceSize(w, h, sourceW, sourceH));
      }
      this.renderedOrientation = orientation;
      this.effectiveRect = effectiveRect;
      this.image.src = url;
      this.image.hidden = this.frame.hidden = false;
      this.layout();
    }
    start(settings, w, h) {
      this.w = w; this.h = h;
      const orientation = settings.orientation || 'Normal';
      const { flip_h = false, flip_v = false, aspect } = settings.crop || {};
      const g = G.geometry(settings), [ow, oh] = G.orientedSize(orientation, w, h);
      const crop = { flip_h, flip_v, aspect: Array.isArray(aspect) && aspect.length === 2 && aspect.every(v => Number.isInteger(v) && v > 0) ? aspect : null, geometry: { angle: g.angle,
        rect: G.toNormalized(G.constrain(G.toPixels(g.rect, ow, oh), ow, oh, g.angle), ow, oh) } };
      this.state = { orientation, crop }; this.customMode = false;
      this.steps = [this.state]; this.index = 0;
      this.setReady(true);
      this.controls();
    }
    setReady(ready) {
      for (const control of this.toolbar.querySelectorAll('button, input, select')) {
        if (control !== this.cancel) control.disabled = !ready;
      }
    }
    close() {
      this.state = this.initial = this.steps = this.drag = this.angleStart = this.layoutData = null;
      this.effectiveRect = null;
      this.effectiveHint.hidden = this.effectiveFrame.hidden = true;
      this.frame.classList.remove('dragging');
      this.setRuler(false);
      this.surface.hidden = this.toolbar.hidden = this.image.hidden = this.frame.hidden = true;
      this.image.removeAttribute('src');
    }
    edits() { if (!this.steps) return []; this.record(); return this.steps.slice(1, this.index + 1); }
    history(redo) {
      if (!this.steps || this.drag || this.angleStart) return;
      const i = this.index + (redo ? 1 : -1);
      if (this.steps[i]) { this.index = i; this.change(this.steps[i], false); this.onFrameChange(); }
    }
    record() {
      if (same(this.state, this.steps[this.index])) return;
      this.steps.splice(++this.index, Infinity, this.state);
      if (this.index > 500) { this.steps.splice(1, 1); this.index--; }
      this.onFrameChange();
    }
    size(settings = this.state) { return G.orientedSize(settings.orientation, this.w, this.h); }
    visual(settings = this.state) { return G.mirrorCrop(settings.crop.geometry, settings.crop.flip_h, settings.crop.flip_v); }
    setVisual(geometry, settings = this.state) {
      const { flip_h, flip_v } = settings.crop;
      this.change({ ...settings, crop: { ...settings.crop, geometry: G.mirrorCrop(geometry, flip_h, flip_v) } }, false);
    }
    flip(key) { this.change({ ...this.state, crop: { ...this.state.crop, [key]: !this.state.crop[key] } }); }
    change(settings, record = true) {
      if (!same(settings, this.state)) this.effectiveRect = null;
      this.state = settings;
      if (record) this.record();
      this.controls(); this.layout();
    }
    measuredAspect() {
      const r = G.toPixels(this.state.crop.geometry.rect, ...this.size());
      return [G.width(r), G.height(r)].map(v => Math.max(1, Math.round(v)));
    }
    customAspect() {
      const w = this.customW.valueAsNumber, h = this.customH.valueAsNumber;
      this.customW.setCustomValidity(''); this.customH.setCustomValidity('');
      if (![this.customW, this.customH].every(input => input.reportValidity()) || !w || !h) return null;
      if (w / h > 20 || h / w > 20) {
        this.customW.setCustomValidity('Use a ratio between 1:20 and 20:1.');
        this.customW.reportValidity();
        return null;
      }
      return [w, h];
    }
    selectAspect(mode) {
      this.customMode = mode === 'custom';
      if (mode === 'free') {
        this.change({ ...this.state, crop: { ...this.state.crop, aspect: null } });
      } else if (mode === 'custom') {
        this.custom.hidden = false;
        [this.customW.value, this.customH.value] = this.state.crop.aspect || this.measuredAspect();
        this.customW.focus(); this.customW.select();
      } else this.setAspect(mode === 'original' ? this.size() : mode.split(':').map(Number));
    }
    setAspect(aspect) {
      if (!aspect) return;
      const geometry = G.fit(...this.size(), this.state.crop.geometry.angle, aspect[0] / aspect[1]);
      this.change({ ...this.state, crop: { ...this.state.crop, geometry, aspect } });
    }
    controls() {
      const { aspect, flip_h, flip_v } = this.state.crop;
      const direct = aspect?.join(':'), reverse = aspect && [aspect[1], aspect[0]].join(':');
      const mode = this.customMode && aspect ? 'custom' : !aspect ? 'free'
        : direct === this.size().join(':') ? 'original' : presets.find(p => p === direct || p === reverse) || 'custom';
      this.aspect.value = mode;
      this.custom.hidden = mode !== 'custom';
      if (mode === 'custom') [this.customW.value, this.customH.value] = aspect;
      const { angle } = this.visual();
      this.angle.value = angle; this.degrees.value = angle.toFixed(2) + '°';
      this.flipH.setAttribute('aria-pressed', String(flip_h));
      this.flipV.setAttribute('aria-pressed', String(flip_v));
    }
    setRuler(on) {
      this.ruling = on;
      this.ruler.setAttribute('aria-pressed', String(on));
      this.surface.classList.toggle('ruling', on);
      this.frame.inert = on;
      this.rulerHint.hidden = !on;
      this.line.hidden = true;
    }
    layout() {
      if (!this.state || this.image.hidden) return;
      const sw = this.surface.clientWidth, sh = this.surface.clientHeight;
      if (sw <= 24 || sh <= 24) return;
      const [w, h] = this.size(), { angle, rect } = this.visual();
      const a = G.radians(angle), c = Math.cos(a), s = Math.abs(Math.sin(a));
      const scale = Math.min((sw - 24) / (w * c + h * s), (sh - 24) / (w * s + h * c));
      const x = (sw - w * scale) / 2, y = (sh - h * scale) / 2;
      this.layoutData = { x, y, scale };
      const [, turns] = G.orientationParts(this.state.orientation), { flip_h, flip_v } = this.state.crop;
      const [, renderedTurns] = G.orientationParts(this.renderedOrientation);
      const [rw, rh] = G.orientedSize(this.renderedOrientation, this.w, this.h);
      Object.assign(this.image.style, { width: rw * scale + 'px', height: rh * scale + 'px',
        transform: `translate(-50%, -50%) scale(${flip_h ? -1 : 1}, ${flip_v ? -1 : 1}) rotate(${this.state.crop.geometry.angle + 90 * (turns - renderedTurns)}deg)` });
      const place = (element, r) => Object.assign(element.style, { left: x + r.x0 * w * scale + 'px', top: y + r.y0 * h * scale + 'px',
        width: G.width(r) * w * scale + 'px', height: G.height(r) * h * scale + 'px' });
      place(this.frame, rect);
      const effective = this.effectiveRect && G.mirrorCrop({ rect: this.effectiveRect, angle }, flip_h, flip_v).rect;
      this.effectiveHint.hidden = this.effectiveFrame.hidden = !effective || G.sameRect(effective, rect);
      if (!this.effectiveFrame.hidden) place(this.effectiveFrame, effective);
    }
    down(event) {
      const handle = event.target.dataset.cropHandle;
      if (event.button !== 0 || this.drag || !this.layoutData || !this.ruling && !handle) return;
      event.preventDefault();
      if (handle) event.target.focus({ preventScroll: true });
      this.surface.setPointerCapture(event.pointerId);
      this.drag = { handle, ruler: this.ruling, state: this.state, id: event.pointerId,
        x: event.clientX, y: event.clientY, scale: this.layoutData.scale };
      this.frame.classList.toggle('dragging', !this.ruling);
    }
    moveTo(event) {
      const d = this.drag;
      if (!d || event.pointerId !== d.id) return;
      const dx = event.clientX - d.x, dy = event.clientY - d.y;
      if (!d.ruler) { this.dragCrop(d.state, d.handle, dx / d.scale, dy / d.scale); return; }
      const bounds = this.surface.getBoundingClientRect();
      this.line.hidden = false;
      Object.assign(this.line.style, { left: d.x - bounds.left + 'px', top: d.y - bounds.top + 'px',
        width: Math.hypot(dx, dy) + 'px', transform: `rotate(${Math.atan2(dy, dx)}rad)` });
    }
    dragCrop(state, handle, dx, dy) {
      const a = state.crop.aspect;
      this.setVisual(G.drag(this.visual(state), handle, dx, dy, ...this.size(state), a && a[0] / a[1]), state);
    }
    up(event, cancel = false) {
      const d = this.drag;
      if (!d || event.pointerId !== d.id) return;
      if (!cancel) this.moveTo(event);
      this.drag = null;
      this.frame.classList.remove('dragging');
      if (cancel) { this.change(d.state, false); this.line.hidden = true; return; }
      if (d.ruler) {
        const dx = event.clientX - d.x, dy = event.clientY - d.y;
        this.line.hidden = true;
        if (Math.hypot(dx, dy) < 8) return;
        const g = this.visual(d.state);
        this.setVisual(G.withAngle(g, G.horizonAngle(dx, dy, g.angle), ...this.size()), d.state);
        this.setRuler(false);
        this.surface.focus({ preventScroll: true });
      }
      this.record();
    }
  }
  root.PhotoCullCropTool = CropTool;
})(globalThis);
