(root => {
  const sliders = [
    ['vertical', 'Vertical', -100, 100, 1, 0],
    ['horizontal', 'Horizontal', -100, 100, 1, 0],
    ['rotate', 'Rotate', -10, 10, .1, 0],
    ['aspect', 'Aspect', -100, 100, 1, 0],
    ['scale', 'Scale', 50, 150, 1, 100],
    ['offset_x', 'Offset X', -100, 100, .1, 0],
    ['offset_y', 'Offset Y', -100, 100, .1, 0],
  ];
  const automaticModes = ['auto', 'level', 'vertical', 'full'];
  const maxGuides = 4;
  const clamp = v => Math.min(1, Math.max(0, v));
  const flip = (v, on) => on ? 1 - v : v;

  function guidePreviewSettings(settings) {
    const { flip_h = false, flip_v = false } = settings.crop || {};
    return { ...settings, geometry: {}, crop: { flip_h, flip_v } };
  }
  function guidePoint(clientX, clientY, bounds, crop) {
    // The preview already has the user orientation. Output flips come after the guides' coordinate space.
    return {
      x: flip(clamp((clientX - bounds.left) / bounds.width), crop.flip_h),
      y: flip(clamp((clientY - bounds.top) / bounds.height), crop.flip_v),
    };
  }
  function displayPoint({ x, y }, bounds, crop) {
    return {
      x: bounds.left + flip(x, crop.flip_h) * bounds.width,
      y: bounds.top + flip(y, crop.flip_v) * bounds.height,
    };
  }
  const validPoint = p => p && [p.x, p.y].every(v => Number.isFinite(v) && v >= 0 && v <= 1);
  const validGuide = line => Array.isArray(line) && line.length === 2 && line.every(validPoint) &&
    Math.hypot(line[0].x - line[1].x, line[0].y - line[1].y) > 1e-6;

  function setGuide(guides, index, line) {
    if (index < 0 || index > guides.length || index >= maxGuides || !validGuide(line)) return guides;
    const next = guides.slice();
    next[index] = line;
    return next;
  }
  function validGeometryEdit(edit) {
    if (!edit || typeof edit !== 'object' || Array.isArray(edit) || !Object.keys(edit).length) return false;
    return Object.entries(edit).every(([key, value]) => {
      if (key === 'guides') return Array.isArray(value) && value.length <= maxGuides && value.every(validGuide);
      if (key === 'upright') return ['off', 'guided', ...automaticModes].includes(value);
      if (key === 'upright_transform') return value === null || Array.isArray(value) && value.length === 9 && value.every(Number.isFinite);
      if (key === 'constrain_crop') return typeof value === 'boolean';
      const slider = sliders.find(([name]) => name === key);
      return slider && Number.isFinite(value) && value >= slider[2] && value <= slider[3];
    });
  }

  const api = { sliders, automaticModes, maxGuides, guidePreviewSettings, guidePoint, displayPoint, setGuide, validGuide, validGeometryEdit };
  if (typeof module === 'object') module.exports = api;
  else root.PhotoCullPerspectiveGeometry = api;
})(globalThis);
