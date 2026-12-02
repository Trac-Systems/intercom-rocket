import { Inflate } from 'pako';
import crc32 from 'pako/lib/zlib/crc32.js';
import { fitsRaster } from './card-jpeg.js';

const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const channelsFor = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const depthsFor = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };
const adam7 = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]];
const maxScanBytes = 64 * 1024 * 1024;

function check(condition) {
  if (!condition) throw new Error('Invalid PNG source');
}

function chunks(bytes, color, depth) {
  const data = [];
  let palette, transparency, dataEnded = false;
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(offset);
    const start = offset + 8, end = start + length;
    check(end + 4 <= bytes.length && (crc32(0, bytes, length + 4, offset + 4) >>> 0) === bytes.readUInt32BE(end));
    const name = bytes.toString('latin1', offset + 4, start);
    const chunk = bytes.subarray(start, end);
    if (name !== 'IDAT' && data.length) dataEnded = true;
    switch (name) {
      case 'IHDR':
        check(offset === 8 && length === 13);
        break;
      case 'PLTE':
        check(!palette && !dataEnded && !data.length && color !== 0 && color !== 4 && length > 0 &&
          length % 3 === 0 && length <= 3 * (color === 3 ? 2 ** depth : 256));
        palette = chunk;
        break;
      case 'tRNS':
        check(!transparency && !data.length && (color === 0 && length === 2 || color === 2 && length === 6 ||
          color === 3 && palette && length > 0 && length <= palette.length / 3));
        transparency = chunk;
        break;
      case 'IDAT':
        check(!dataEnded && (color !== 3 || palette));
        data.push(chunk);
        break;
      case 'IEND':
        check(length === 0 && end + 4 === bytes.length && data.length);
        return { palette, transparency, compressed: Buffer.concat(data) };
      default:
        // Metadata and extra animation frames are unnecessary for the default PNG image.
        check(/^[A-Za-z]{4}$/u.test(name) && (bytes[offset + 4] & 32) !== 0);
    }
    offset = end + 4;
  }
  throw new Error('Missing PNG trailer');
}

function scanBytes(compressed, size) {
  check(size <= maxScanBytes);
  const bytes = new Uint8Array(size);
  const inflater = new Inflate({ windowBits: 15 });
  let offset = 0;
  inflater.onData = chunk => {
    check(offset + chunk.length <= size);
    bytes.set(chunk, offset);
    offset += chunk.length;
  };
  check(inflater.push(compressed, true) && inflater.ended && !inflater.err && !inflater.strm.avail_in && offset === size);
  return bytes;
}

function paeth(left, above, diagonal) {
  const guess = left + above - diagonal;
  const a = Math.abs(guess - left), b = Math.abs(guess - above), c = Math.abs(guess - diagonal);
  return a <= b && a <= c ? left : b <= c ? above : diagonal;
}

function unfilter(row, prior, filter, stride) {
  check(filter <= 4);
  if (!filter) return;
  for (let i = 0; i < row.length; i++) {
    const left = i >= stride ? row[i - stride] : 0;
    const above = prior[i];
    const diagonal = i >= stride ? prior[i - stride] : 0;
    switch (filter) {
      case 1: row[i] += left; break;
      case 2: row[i] += above; break;
      case 3: row[i] += (left + above) >>> 1; break;
      case 4: row[i] += paeth(left, above, diagonal); break;
    }
  }
}

function sample(row, index, depth) {
  if (depth === 8) return row[index];
  if (depth === 16) return (row[index * 2] << 8) | row[index * 2 + 1];
  const bit = index * depth;
  return (row[bit >>> 3] >>> (8 - depth - (bit & 7))) & ((1 << depth) - 1);
}

function pixelWriter(color, depth, palette, transparency) {
  if (color === 3) return (rgba, offset, row, x) => {
    const index = sample(row, x, depth);
    check(index * 3 < palette.length);
    rgba[offset] = palette[index * 3];
    rgba[offset + 1] = palette[index * 3 + 1];
    rgba[offset + 2] = palette[index * 3 + 2];
    rgba[offset + 3] = transparency?.[index] ?? 255;
  };
  const max = (2 ** depth) - 1;
  const scale = 255 / max;
  const gray = color === 0 || color === 4;
  const channels = channelsFor[color];
  const key = transparency && Array.from({ length: gray ? 1 : 3 }, (_, i) => transparency.readUInt16BE(i * 2));
  check(!key || key.every(value => value <= max));
  return (rgba, offset, row, x) => {
    const from = x * channels;
    const r = sample(row, from, depth);
    const g = gray ? r : sample(row, from + 1, depth);
    const b = gray ? r : sample(row, from + 2, depth);
    const alpha = color === 4 || color === 6 ? sample(row, from + channels - 1, depth) :
      key && r === key[0] && (gray || g === key[1] && b === key[2]) ? 0 : max;
    rgba[offset] = Math.round(r * scale);
    rgba[offset + 1] = Math.round(g * scale);
    rgba[offset + 2] = Math.round(b * scale);
    rgba[offset + 3] = Math.round(alpha * scale);
  };
}

export function decodePng(bytes) {
  check(bytes.length >= 33 && bytes.subarray(0, 8).equals(signature) && bytes.readUInt32BE(8) === 13 &&
    bytes.toString('latin1', 12, 16) === 'IHDR');
  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
  const [depth, color, compression, filter, interlace] = bytes.subarray(24, 29);
  check(fitsRaster(width, height) && depthsFor[color]?.includes(depth) && !compression && !filter && interlace <= 1);
  const { palette, transparency, compressed } = chunks(bytes, color, depth);
  const bits = depth * channelsFor[color];
  const passes = (interlace ? adam7 : [[0, 0, 1, 1]]).map(([x, y, dx, dy]) => ({
    x, y, dx, dy, wide: Math.ceil((width - x) / dx), high: Math.ceil((height - y) / dy),
  })).filter(pass => pass.wide > 0 && pass.high > 0);
  const size = passes.reduce((sum, { wide, high }) => sum + high * (1 + Math.ceil(wide * bits / 8)), 0);
  const scans = scanBytes(compressed, size);
  const rgba = new Uint8Array(width * height * 4);
  const writePixel = pixelWriter(color, depth, palette, transparency);
  let offset = 0;
  for (const { x, y, dx, dy, wide, high } of passes) {
    const rowBytes = Math.ceil(wide * bits / 8);
    let prior = new Uint8Array(rowBytes);
    for (let j = 0; j < high; j++) {
      const mode = scans[offset++];
      const row = scans.subarray(offset, offset += rowBytes);
      unfilter(row, prior, mode, Math.ceil(bits / 8));
      prior = row;
      const left = ((y + j * dy) * width + x) * 4;
      for (let i = 0; i < wide; i++) writePixel(rgba, left + i * dx * 4, row, i);
    }
  }
  return { width, height, data: rgba };
}
