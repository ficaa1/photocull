// Portrait 16-bit RGGB DNG with a repeated sensor row.
module.exports = function bayerChart(width = 300, height = 180, sample = x => x % 6 < 3 ? 250 : 14500) {
  const start = 512;
  const bytes = Buffer.alloc(start + width * height * 2);
  const u16 = (offset, value) => bytes.writeUInt16LE(value, offset);
  const u32 = (offset, value) => bytes.writeUInt32LE(value, offset);
  bytes.write('II'); u16(2, 42); u32(4, 8);
  let entries = 0;
  function tag(id, type, count, value) {
    const pos = 10 + entries++ * 12;
    u16(pos, id); u16(pos + 2, type); u32(pos + 4, count); u32(pos + 8, value);
  }
  const short = (id, value) => tag(id, 3, 1, value);
  const long = (id, value) => tag(id, 4, 1, value);
  long(254, 0); long(256, width); long(257, height);
  short(258, 16); short(259, 1); short(262, 32803);
  long(273, start); short(274, 6); short(277, 1); long(278, height);
  long(279, width * height * 2); short(284, 1);
  tag(33421, 3, 2, 0x00020002); tag(33422, 1, 4, 0x02010100);
  tag(50706, 1, 4, 0x00000401); tag(50707, 1, 4, 0x00000101);
  tag(50708, 2, 11, 350); bytes.write('Test chart\0', 350);
  short(50714, 0); long(50717, 16383);
  // XYZ to linear sRGB under D65, with equal white balance multipliers.
  tag(50721, 10, 9, 384);
  [324045, -153714, -49853, -96926, 187601, 4156, 5564, -20403, 105723].forEach((value, i) => {
    bytes.writeInt32LE(value, 384 + 8 * i); u32(388 + 8 * i, 100000);
  });
  tag(50728, 5, 3, 456);
  for (let i = 0; i < 6; i++) u32(456 + i * 4, 1);
  short(50778, 21); u16(8, entries);
  for (let x = 0; x < width; x++) u16(start + x * 2, sample(x));
  for (let y = 1; y < height; y++) bytes.copy(bytes, start + y * width * 2, start, start + width * 2);
  return bytes;
};
