importScripts('overlays.js');

let frame;
self.onmessage = ({ data: { pixels, width, height, options } }) => {
  if (pixels) frame = {};
  const mask = PhotoCullOverlays.computeFocusMask(pixels, width, height, options, frame);
  self.postMessage(mask, [mask.data.buffer]);
};
