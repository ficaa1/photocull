(root => {
  const G = root.PhotoCullPerspectiveGeometry;
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const arrows = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };

  class PerspectiveTool {
    constructor({ node, button, onDone, onCancel, onPreview, analyze }) {
      this.onPreview = onPreview;
      this.analyze = analyze;
      this.surface = node('div', { id: 'develop-perspective-surface', tabindex: -1, role: 'group', 'aria-label': 'Perspective guide preview', hidden: '' });
      this.photo = node('div', { id: 'develop-perspective-photo', hidden: '' });
      this.image = node('img', { alt: 'Full photo for placing perspective guides', draggable: 'false' });
      this.photo.append(this.image);
      this.surface.append(this.photo);

      this.modes = new Map(['off', ...G.automaticModes, 'guided'].map(mode => [
        mode, button(mode[0].toUpperCase() + mode.slice(1), () => this.choose(mode),
          { 'data-upright': mode, 'aria-pressed': 'false' }),
      ]));
      this.sliders = new Map(G.sliders.map(([key, label, min, max, step, value]) => {
        const range = node('input', { id: 'develop-perspective-' + key, type: 'range', min, max, step, value, 'aria-label': label });
        const output = node('output', { for: range.id, class: 'tabular' });
        range.oninput = () => {
          this.sliderStart ??= this.state;
          this.change({ [key]: range.valueAsNumber }, false);
        };
        range.onchange = () => { this.sliderStart = null; this.record(); };
        range.onpointercancel = () => {
          if (this.sliderStart) this.apply(this.sliderStart);
          this.sliderStart = null;
        };
        return [key, { range, output, step, value, row: node('label', { class: 'perspective-slider' }, [
          node('span', { text: label }), range, output,
        ]) }];
      }));
      this.constrain = node('input', { type: 'checkbox', id: 'develop-perspective-constrain' });
      this.constrain.onchange = () => this.change({ constrain_crop: this.constrain.checked });
      this.hint = node('p', { class: 'subtle small', hidden: '' });
      this.feedback = node('p', { class: 'subtle small', role: 'status', hidden: '' });
      this.lines = Array.from({ length: G.maxGuides }, (_, i) => {
        const line = node('span', { class: 'perspective-guide-line', hidden: '' });
        const endpoints = ['start', 'end'].map((end, j) => node('button', { type: 'button',
          class: 'perspective-guide-end', 'data-guide': i, 'data-end': j, 'aria-label': `Guide ${i + 1} ${end}`, hidden: '' }));
        const remove = button(`Remove guide ${i + 1}`, () => { this.remove(i); this.surface.focus(); }, { hidden: '' });
        this.photo.append(line, ...endpoints);
        return { line, endpoints, remove };
      });
      this.showCorrection = button('Preview correction', () => this.setGuiding(false), { hidden: '' });
      this.guideActions = node('div', { class: 'develop-crop-row', hidden: '' }, [...this.lines.map(line => line.remove), this.showCorrection]);
      this.cancel = button('Cancel', onCancel);
      this.done = button('Done', onDone, { class: 'button primary', id: 'develop-perspective-done' });
      this.toolbar = node('div', { id: 'develop-perspective-tools', role: 'group', 'aria-label': 'Perspective controls', hidden: '' }, [
        node('div', { class: 'develop-crop-row', role: 'group', 'aria-label': 'Upright' }, [...this.modes.values()]),
        this.feedback, this.hint,
        this.guideActions,
        node('div', { class: 'perspective-sliders' }, [...this.sliders.values()].map(slider => slider.row)),
        node('div', { class: 'develop-crop-row' }, [node('label', {}, [this.constrain, document.createTextNode(' Constrain crop')]), this.cancel, this.done]),
      ]);
      new ResizeObserver(() => this.layout()).observe(this.surface);
      this.photo.onpointerdown = e => this.down(e);
      this.photo.onpointermove = e => this.move(e);
      this.photo.onpointerup = e => this.up(e);
      this.photo.onpointercancel = this.photo.onlostpointercapture = e => this.up(e, true);
      this.photo.onkeydown = e => this.key(e);
    }
    open(geometry, crop) {
      this.crop = crop;
      this.steps = [geometry];
      this.index = 0;
      this.state = geometry;
      this.toolbar.hidden = false;
      this.status('');
      this.update();
      this.modes.get(geometry.upright || 'off')?.focus();
    }
    close() {
      this.state = this.steps = this.pending = this.drag = this.sliderStart = null;
      this.guiding = false;
      this.toolbar.hidden = this.surface.hidden = this.photo.hidden = true;
      this.image.removeAttribute('src');
    }
    setGuiding(on) {
      if (on === !!this.guiding) return;
      this.guiding = on;
      this.drag = null;
      this.surface.hidden = !on;
      if (!on) {
        this.photo.hidden = true;
        this.image.removeAttribute('src');
        if (this.surface.contains(document.activeElement) || document.activeElement === this.showCorrection) this.modes.get('guided').focus();
      }
      this.update();
      this.onPreview(true);
      if (on) this.surface.focus();
    }
    async choose(mode) {
      if (!this.state || this.pending) return;
      if (mode === 'guided') {
        this.status('');
        if (this.guides().length) this.change({ upright: mode, upright_transform: null }, true, false);
        this.setGuiding(true);
        return;
      }
      if (mode === 'off' && (this.state.upright || 'off') === 'off') { this.setGuiding(false); return; }
      const pending = {};
      this.pending = pending;
      this.status(mode === 'off' ? '' : 'Finding straight lines…');
      this.update();
      try {
        const transform = mode === 'off' ? null : await this.analyze(mode);
        if (this.pending !== pending) return;
        const wasGuiding = this.guiding;
        this.change({ upright: mode, upright_transform: transform }, true, !wasGuiding);
        this.setGuiding(false);
      } catch (error) {
        if (this.pending === pending) this.status(error.message);
        return;
      } finally {
        if (this.pending === pending) { this.pending = null; this.update(); }
      }
      this.status('');
    }
    status(message) {
      this.feedback.textContent = message;
      this.feedback.hidden = !message;
    }
    guides() {
      const guides = this.state?.guides;
      return Array.isArray(guides) ? guides.filter(G.validGuide).slice(0, G.maxGuides) : [];
    }
    change(patch, record = true, preview = true) {
      if (!this.state) return;
      const next = { ...this.state, ...patch };
      if (same(next, this.state)) return;
      this.apply(next, preview);
      if (record) this.record();
    }
    apply(next, preview = true) {
      this.state = next;
      this.update();
      if (preview && !this.guiding) this.onPreview(false);
    }
    record() {
      if (!this.steps || same(this.state, this.steps[this.index])) return;
      this.steps.splice(++this.index, Infinity, this.state);
      if (this.index > 500) { this.steps.splice(1, 1); this.index--; }
    }
    history(redo) {
      if (this.pending || this.drag || this.sliderStart) return;
      const index = this.index + (redo ? 1 : -1);
      if (this.steps[index]) { this.index = index; this.apply(this.steps[index]); }
    }
    edits() {
      this.record();
      return this.steps.slice(1, this.index + 1).map((step, i) =>
        Object.fromEntries(Object.entries(step).filter(([key, value]) => !same(value, this.steps[i][key]))));
    }
    update() {
      const selected = this.guiding ? 'guided' : this.state.upright || 'off';
      for (const [mode, button] of this.modes) {
        button.setAttribute('aria-disabled', String(!!this.pending));
        button.setAttribute('aria-pressed', String(mode === selected));
      }
      this.guideActions.hidden = this.showCorrection.hidden = this.hint.hidden = !this.guiding;
      this.hint.textContent = this.guides().length === G.maxGuides ? 'Drag an endpoint to adjust a guide, or remove a guide to draw another.'
        : 'Drag along edges that should be vertical or horizontal. Use two guides in each direction you want to correct.';
      for (const [key, { range, output, step, value }] of this.sliders) {
        range.disabled = !!this.pending || this.guiding;
        range.value = this.state[key] ?? value;
        output.value = range.valueAsNumber.toFixed(step < 1 ? 1 : 0);
      }
      this.constrain.disabled = !!this.pending || this.guiding;
      this.constrain.checked = !!this.state.constrain_crop;
      this.done.disabled = !!this.pending;
      this.layout();
    }
    showImage(url, width, height) {
      this.width = width;
      this.height = height;
      this.image.src = url;
      this.photo.hidden = false;
      this.layout();
    }
    layout() {
      if (!this.state) return;
      const guides = this.guides();
      this.lines.forEach(({ remove }, i) => { remove.hidden = !this.guiding || !guides[i]; remove.disabled = !!this.pending; });
      if (!this.guiding || this.photo.hidden) return;
      const scale = Math.min((this.surface.clientWidth - 24) / this.width, (this.surface.clientHeight - 24) / this.height);
      if (scale <= 0) return;
      this.photo.style.width = this.width * scale + 'px';
      this.photo.style.height = this.height * scale + 'px';
      const bounds = { left: 0, top: 0, width: this.width * scale, height: this.height * scale };
      this.lines.forEach(({ line, endpoints }, i) => {
        const guide = this.drag?.index === i ? this.drag.line : guides[i];
        line.hidden = endpoints[0].hidden = endpoints[1].hidden = !guide;
        if (!guide) return;
        const points = guide.map(p => G.displayPoint(p, bounds, this.crop));
        this.placeLine(line, points);
        endpoints.forEach((end, j) => {
          end.style.left = points[j].x + 'px';
          end.style.top = points[j].y + 'px';
        });
      });
    }
    placeLine(line, [a, b]) {
      Object.assign(line.style, { left: a.x + 'px', top: a.y + 'px', width: Math.hypot(b.x - a.x, b.y - a.y) + 'px',
        transform: `rotate(${Math.atan2(b.y - a.y, b.x - a.x)}rad)` });
    }
    down(event) {
      if (event.button !== 0 || this.drag || this.pending) return;
      const guides = this.guides(), end = Number(event.target.dataset.end);
      const index = Number.isInteger(end) ? Number(event.target.dataset.guide) : guides.length;
      if (index >= G.maxGuides) return;
      event.preventDefault();
      if (guides[index]) event.target.focus({ preventScroll: true });
      this.photo.setPointerCapture(event.pointerId);
      const bounds = this.photo.getBoundingClientRect();
      const start = G.guidePoint(event.clientX, event.clientY, bounds, this.crop);
      const line = guides[index]?.slice() || [start, start];
      this.drag = { id: event.pointerId, x: event.clientX, y: event.clientY, index, end: Number.isInteger(end) ? end : 1, line };
    }
    move(event) {
      const d = this.drag;
      if (!d || event.pointerId !== d.id) return;
      d.line[d.end] = G.guidePoint(event.clientX, event.clientY, this.photo.getBoundingClientRect(), this.crop);
      this.layout();
    }
    up(event, cancelled = false) {
      const d = this.drag;
      if (!d || event.pointerId !== d.id) return;
      const guides = this.guides();
      const moved = Math.hypot(event.clientX - d.x, event.clientY - d.y) >= (guides[d.index] ? 1 : 8);
      if (!cancelled && moved) this.move(event);
      this.drag = null;
      if (!cancelled && moved) this.saveGuide(d.index, d.line);
      this.layout();
    }
    saveGuide(index, line) {
      const guides = this.guides(), next = G.setGuide(guides, index, line);
      if (next !== guides) this.change({ guides: next, upright: 'guided', upright_transform: null });
    }
    remove(index) {
      const guides = this.guides();
      this.change({ guides: guides.filter((_, i) => i !== index), upright: 'guided', upright_transform: null });
    }
    key(event) {
      const index = Number(event.target.dataset.guide), end = Number(event.target.dataset.end);
      const guide = this.guides()[index], delta = arrows[event.key];
      if (!guide || this.pending || event.altKey || event.metaKey || event.ctrlKey || !delta && event.key !== 'Delete') return;
      event.preventDefault(); event.stopPropagation();
      if (!delta) { this.remove(index); this.surface.focus(); return; }
      const bounds = this.photo.getBoundingClientRect(), p = G.displayPoint(guide[end], bounds, this.crop);
      const step = event.shiftKey ? 10 : 1, next = guide.slice();
      next[end] = G.guidePoint(p.x + delta[0] * step, p.y + delta[1] * step, bounds, this.crop);
      this.saveGuide(index, next);
    }
  }
  root.PhotoCullPerspectiveTool = PerspectiveTool;
})(globalThis);
