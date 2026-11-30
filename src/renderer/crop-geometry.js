(function (root) {
  const unit = Object.freeze({ x0: 0, y0: 0, x1: 1, y1: 1 });
  const orientations = [
    ['Normal', 'Rotate90', 'Rotate180', 'Rotate270'],
    ['FlipH', 'Transverse', 'FlipV', 'Transpose'],
  ];
  const clamp = (v, min, max) => Math.min(max, Math.max(min, v));
  const radians = degrees => degrees * Math.PI / 180;
  const width = r => r.x1 - r.x0, height = r => r.y1 - r.y0;
  const center = r => [(r.x0 + r.x1) / 2, (r.y0 + r.y1) / 2];
  const fromCenter = (x, y, w, h) => ({ x0: x - w / 2, y0: y - h / 2, x1: x + w / 2, y1: y + h / 2 });
  const corners = r => [[r.x0, r.y0], [r.x1, r.y0], [r.x1, r.y1], [r.x0, r.y1]];
  const scaleRect = (r, w, h) => ({ x0: r.x0 * w, y0: r.y0 * h, x1: r.x1 * w, y1: r.y1 * h });
  const toPixels = (r, w, h) => scaleRect(r, w, h);
  const toNormalized = (r, w, h) => scaleRect(r, 1 / w, 1 / h);
  const validRect = r => r && [r.x0, r.y0, r.x1, r.y1, width(r), height(r)].every(Number.isFinite) && width(r) > 0 && height(r) > 0;
  const sameRect = (a, b) => Object.keys(unit).every(k => Math.abs(a[k] - b[k]) < 1e-9);
  const geometry = settings => {
    const { rect, angle } = settings?.crop?.geometry || {};
    return { rect: validRect(rect) ? rect : unit, angle: Number.isFinite(angle) ? clamp(angle, -45, 45) : 0 };
  };
  const hasCrop = settings => {
    const { rect, angle } = geometry(settings);
    return !!angle || !sameRect(rect, unit);
  };
  function rotate([x, y], angle, cx = 0, cy = 0) {
    const c = Math.cos(radians(angle)), s = Math.sin(radians(angle));
    return [cx + (x - cx) * c - (y - cy) * s, cy + (x - cx) * s + (y - cy) * c];
  }
  function back(point, w, h, angle) { return rotate(point, -angle, w / 2, h / 2); }
  function within(r, w, h, angle) {
    const epsilon = 1e-9 * Math.max(w, h);
    return corners(r).every(p => {
      const [x, y] = back(p, w, h, angle);
      return x >= -epsilon && x <= w + epsilon && y >= -epsilon && y <= h + epsilon;
    });
  }
  function extents(w, h, angle) {
    const a = radians(Math.abs(angle)), c = Math.cos(a), s = Math.sin(a);
    return [w * c + h * s, w * s + h * c];
  }
  function fit(w, h, angle, aspect = w / h) {
    const cw = Math.min(w, h * aspect), ch = cw / aspect;
    const [bw, bh] = extents(cw, ch, angle);
    const scale = Math.min(1, w / bw, h / bh);
    return { angle, rect: toNormalized(fromCenter(w / 2, h / 2, cw * scale, ch * scale), w, h) };
  }
  function constrain(r, w, h, angle) {
    if (!validRect(r)) return toPixels(fit(w, h, angle).rect, w, h);
    if (within(r, w, h, angle)) return r;
    const [x, y] = center(r);
    for (let i = 1; i <= 32; i++) {
      const t = i / 32;
      const moved = fromCenter(x + (w / 2 - x) * t, y + (h / 2 - y) * t, width(r), height(r));
      if (within(moved, w, h, angle)) return moved;
    }
    const aspect = width(r) / height(r);
    return toPixels(fit(w, h, angle, aspect > 0 && Number.isFinite(aspect) ? aspect : w / h).rect, w, h);
  }
  function withAngle(start, angle, w, h) {
    const r = toPixels(start.rect, w, h), rw = width(r), rh = height(r), aspect = rw / rh;
    const largest = sameRect(start.rect, fit(w, h, start.angle, aspect).rect);
    if (!largest && within(r, w, h, angle)) return { rect: start.rect, angle };
    const fitted = fit(w, h, angle, aspect);
    if (largest) return fitted;
    const [x, y] = center(r), [cx, cy] = back([x, y], w, h, angle);
    const [bw, bh] = extents(rw, rh, angle);
    const scale = Math.min(1, 2 * Math.min(cx, w - cx) / bw, 2 * Math.min(cy, h - cy) / bh);
    if (scale * Math.min(rw, rh) >= 0.02 * Math.min(w, h)) {
      return { rect: toNormalized(fromCenter(x, y, rw * scale, rh * scale), w, h), angle };
    }
    const fittedWidth = width(fitted.rect) * w;
    if (rw >= fittedWidth) return fitted;
    return { rect: toNormalized(fromCenter(w / 2, h / 2, rw, rh), w, h), angle };
  }
  function maxValid(lo, hi, accepts) {
    if (accepts(hi)) return hi;
    for (let i = 0; i < 34; i++) {
      const middle = (lo + hi) / 2;
      if (accepts(middle)) lo = middle;
      else hi = middle;
    }
    return lo;
  }
  function slideBand(r, axis, w, h, angle) {
    const step = rotate(axis === 'x' ? [1, 0] : [0, 1], -angle);
    let lo = -Infinity, hi = Infinity;
    for (const p of corners(r)) {
      const q = back(p, w, h, angle);
      for (const [i, limit] of [w, h].entries()) {
        const d = step[i];
        if (Math.abs(d) < 1e-12) {
          if (q[i] < -1e-9 || q[i] > limit + 1e-9) return null;
          continue;
        }
        const a = -q[i] / d, b = (limit - q[i]) / d;
        lo = Math.max(lo, Math.min(a, b));
        hi = Math.min(hi, Math.max(a, b));
      }
    }
    if (lo > hi + 1e-9) return null;
    const offset = clamp(0, lo, hi);
    return { x0: r.x0 + (axis === 'x' ? offset : 0), x1: r.x1 + (axis === 'x' ? offset : 0),
      y0: r.y0 + (axis === 'y' ? offset : 0), y1: r.y1 + (axis === 'y' ? offset : 0) };
  }
  function drag(start, handle, dx, dy, w, h, aspect) {
    const { angle } = start, r = constrain(toPixels(start.rect, w, h), w, h, angle);
    const [cx, cy] = center(r);
    const result = rect => ({ angle, rect: toNormalized(rect, w, h) });
    if (handle === 'move') {
      const [x, y] = back([cx + dx, cy + dy], w, h, angle);
      const [bw, bh] = extents(width(r), height(r), angle);
      const [nx, ny] = rotate([clamp(x, bw / 2, w - bw / 2), clamp(y, bh / 2, h - bh / 2)], angle, w / 2, h / 2);
      return result(fromCenter(nx, ny, width(r), height(r)));
    }
    const sx = handle.includes('w') ? -1 : handle.includes('e') ? 1 : 0;
    const sy = handle.includes('n') ? -1 : handle.includes('s') ? 1 : 0;
    const ax = sx < 0 ? r.x1 : r.x0, ay = sy < 0 ? r.y1 : r.y0;
    const minSide = Math.min(0.02 * Math.min(w, h), width(r), height(r));
    const wantW = width(r) + sx * dx, wantH = height(r) + sy * dy;
    const fits = rect => within(rect, w, h, angle);
    if (!aspect) {
      const resize = (startRect, tx, ty) => {
        const at = t => ({
          x0: sx < 0 ? Math.min(startRect.x0 + tx * t, startRect.x1 - minSide) : startRect.x0,
          x1: sx > 0 ? Math.max(startRect.x1 + tx * t, startRect.x0 + minSide) : startRect.x1,
          y0: sy < 0 ? Math.min(startRect.y0 + ty * t, startRect.y1 - minSide) : startRect.y0,
          y1: sy > 0 ? Math.max(startRect.y1 + ty * t, startRect.y0 + minSide) : startRect.y1,
        });
        return at(maxValid(0, 1, t => fits(at(t))));
      };
      const direct = resize(r, dx, dy);
      if (fits(direct) && Math.abs(width(direct) - Math.max(wantW, minSide)) < 1e-7 &&
          Math.abs(height(direct) - Math.max(wantH, minSide)) < 1e-7) return result(direct);
      return result(resize(resize(r, dx, 0), 0, dy));
    }
    const minW = minSide * Math.max(1, aspect);
    const targetW = clamp(sx && sy ? (wantW + wantH * aspect) / 2 : sx ? wantW : wantH * aspect,
      minW, 2 * Math.max(w, h * aspect));
    const place = tw => {
      const th = tw / aspect;
      const rect = fromCenter(sx ? ax + sx * tw / 2 : cx, sy ? ay + sy * th / 2 : cy, tw, th);
      if (fits(rect)) return rect;
      return sx && sy ? null : slideBand(rect, sy ? 'x' : 'y', w, h, angle);
    };
    return result(place(minW) ? place(maxValid(minW, targetW, place)) || r : r);
  }
  function horizonAngle(dx, dy, current = 0) {
    const line = Math.atan2(dy, dx) * 180 / Math.PI;
    const deviation = ((line + 225) % 90) - 45;
    return Math.round(clamp(current - deviation, -45, 45) * 100) / 100 || 0;
  }
  function orientationParts(name) {
    const flipped = orientations[1].includes(name);
    return [flipped, Math.max(0, orientations[Number(flipped)].indexOf(name))];
  }
  function turnOrientation(name, direction) {
    const [flipped, turns] = orientationParts(name);
    return orientations[Number(flipped)][(turns + direction + 4) % 4];
  }
  function orientedSize(name, w, h) { return orientationParts(name)[1] % 2 ? [h, w] : [w, h]; }
  function sourceSize(w, h, previewW, previewH) {
    return (w - h) * (previewW - previewH) < 0 ? [h, w] : [w, h];
  }
  function turnRect(r, direction) {
    return direction > 0 ? { x0: 1 - r.y1, x1: 1 - r.y0, y0: r.x0, y1: r.x1 }
      : { x0: r.y0, x1: r.y1, y0: 1 - r.x1, y1: 1 - r.x0 };
  }
  // The pipeline flips the cropped output. Mirroring the full frame and the rectangle produces the same pixels.
  function mirrorCrop(g, flipH, flipV) {
    const r = g.rect;
    return { angle: (flipH !== flipV ? -g.angle : g.angle) || 0, rect: {
      x0: flipH ? 1 - r.x1 : r.x0, x1: flipH ? 1 - r.x0 : r.x1,
      y0: flipV ? 1 - r.y1 : r.y0, y1: flipV ? 1 - r.y0 : r.y1,
    } };
  }
  function turnCrop(settings, direction) {
    const { crop } = settings, { angle, rect } = crop.geometry;
    return {
      orientation: turnOrientation(settings.orientation, direction),
      crop: { ...crop, geometry: { angle, rect: turnRect(rect, direction) }, flip_h: crop.flip_v, flip_v: crop.flip_h,
        aspect: crop.aspect ? [crop.aspect[1], crop.aspect[0]] : null },
    };
  }
  function reviewCrop(rect, settings, developed) {
    if (!hasCrop(settings)) return null;
    const g = geometry(settings), [flip, turns] = orientationParts(settings.orientation);
    const hFlip = !!settings.crop.flip_h, vFlip = !!settings.crop.flip_v;
    if (developed) {
      const r = mirrorCrop(g, hFlip, vFlip).rect;
      const w = rect.width / width(r), h = rect.height / height(r);
      return { frame: rect, full: { x: rect.x - r.x0 * w, y: rect.y - r.y0 * h, width: w, height: h } };
    }
    const [w, h] = orientedSize(settings.orientation, rect.width, rect.height);
    const r = toPixels(mirrorCrop(g, hFlip, vFlip).rect, w, h);
    const project = (x, y) => {
      const [sx, sy] = back([hFlip ? w - x : x, vFlip ? h - y : y], w, h, g.angle);
      const [px, py] = rotate([sx - w / 2, sy - h / 2], -turns * 90);
      return [(flip ? -px : px) + rect.x + rect.width / 2, py + rect.y + rect.height / 2];
    };
    const [x, y] = project(0, 0), [px, py] = project(1, 0), [qx, qy] = project(0, 1);
    return { frame: { x: r.x0, y: r.y0, width: width(r), height: height(r) }, transform: [px - x, py - y, qx - x, qy - y, x, y] };
  }
  const api = { unit, radians, width, height, validRect, geometry, sameRect, toPixels, toNormalized, fit, constrain, within,
    withAngle, drag, horizonAngle, orientationParts, turnOrientation, orientedSize, sourceSize, mirrorCrop, turnCrop, reviewCrop };
  if (typeof module === 'object') module.exports = api;
  else root.PhotoCullCropGeometry = api;
})(typeof globalThis === 'object' ? globalThis : this);
