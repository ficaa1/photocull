const sharp = require('sharp');
const { detailScore: measure } = require('./renderer/culling.js');

function focusRegion(focus) {
  if (!Number.isFinite(focus?.x) || !Number.isFinite(focus?.y)) return null;
  return { x: focus.x, y: focus.y, width: focus.width ?? 0.025, height: focus.height ?? 0.025 };
}

async function scoreFile(file, focus) {
  const { data, info } = await sharp(file).rotate().toColourspace('srgb').removeAlpha().raw().toBuffer({ resolveWithObject: true });
  return measure(info.width, info.height, data, info.channels, focusRegion(focus));
}

module.exports = { measure, scoreFile };
