import { fitsRaster } from './card-jpeg.js';

function check(condition) {
  if (!condition) throw new Error('Invalid GIF source');
}

function subBlocks(bytes, offset, collect = false) {
  const parts = [];
  while (offset < bytes.length) {
    const size = bytes[offset++];
    if (!size) return { offset, parts };
    check(offset + size <= bytes.length);
    if (collect) parts.push(bytes.subarray(offset, offset + size));
    offset += size;
  }
  throw new Error('Missing GIF block terminator');
}

function lzw(bytes, size, minimum) {
  const clear = 1 << minimum, end = clear + 1;
  const prefix = new Uint16Array(4096), suffix = new Uint8Array(4096), stack = new Uint8Array(4096);
  const output = new Uint8Array(size);
  let next = end + 1, width = minimum + 1, prior = -1, first = 0;
  let inputOffset = 0, outputOffset = 0, bits = 0, buffer = 0;
  while (true) {
    while (bits < width) {
      check(inputOffset < bytes.length);
      buffer |= bytes[inputOffset++] << bits;
      bits += 8;
    }
    const code = buffer & ((1 << width) - 1);
    buffer >>>= width;
    bits -= width;
    if (code === clear) {
      next = end + 1;
      width = minimum + 1;
      prior = -1;
      continue;
    }
    if (code === end) {
      check(outputOffset === output.length);
      return output;
    }
    check(code < next || code === next && prior >= 0);
    let cursor = code, top = 0;
    if (cursor === next) {
      stack[top++] = first;
      cursor = prior;
    }
    while (cursor >= clear) {
      check(cursor > end && cursor < next && top < stack.length - 1);
      stack[top++] = suffix[cursor];
      cursor = prefix[cursor];
    }
    first = cursor;
    stack[top++] = first;
    check(outputOffset + top <= output.length);
    while (top) output[outputOffset++] = stack[--top];
    if (prior >= 0 && next < 4096) {
      prefix[next] = prior;
      suffix[next++] = first;
      if (next === (1 << width) && width < 12) width++;
    }
    prior = code;
  }
}

export function decodeGif(bytes) {
  check(bytes.length >= 14 && /^GIF8[79]a$/u.test(bytes.toString('latin1', 0, 6)));
  const width = bytes.readUInt16LE(6), height = bytes.readUInt16LE(8), flags = bytes[10];
  check(fitsRaster(width, height));
  const tableSize = packed => 3 * (2 << (packed & 7));
  let offset = 13;
  let global;
  if (flags & 128) {
    global = bytes.subarray(offset, offset += tableSize(flags));
    check(global.length === tableSize(flags));
  }
  let frame, transparent = -1, ended = false;
  while (offset < bytes.length) {
    const kind = bytes[offset++];
    if (kind === 0x3b) {
      ended = offset === bytes.length;
      break;
    }
    if (kind === 0x21) {
      const label = bytes[offset++];
      if (label === 0xf9) {
        check(offset + 6 <= bytes.length && bytes[offset] === 4 && bytes[offset + 5] === 0);
        transparent = bytes[offset + 1] & 1 ? bytes[offset + 4] : -1;
        offset += 6;
      } else {
        offset = subBlocks(bytes, offset).offset;
        if (label === 0x01) transparent = -1; // A plain-text graphic consumes its control extension.
      }
      continue;
    }
    check(kind === 0x2c && offset + 9 <= bytes.length);
    const x = bytes.readUInt16LE(offset), y = bytes.readUInt16LE(offset + 2);
    const wide = bytes.readUInt16LE(offset + 4), high = bytes.readUInt16LE(offset + 6);
    const packed = bytes[offset + 8];
    check(wide > 0 && high > 0 && x + wide <= width && y + high <= height);
    offset += 9;
    let palette = global;
    if (packed & 128) {
      palette = bytes.subarray(offset, offset += tableSize(packed));
      check(palette.length === tableSize(packed));
    }
    const minimum = bytes[offset++];
    // Browsers ignore a transparent index outside the palette (Giphy writes 255 with a 128-colour table).
    if (palette && transparent >= palette.length / 3) transparent = -1;
    check(palette && minimum >= 2 && minimum <= 8);
    const data = subBlocks(bytes, offset, !frame);
    offset = data.offset;
    frame ??= { x, y, wide, high, packed, palette, transparent, minimum, compressed: Buffer.concat(data.parts) };
    transparent = -1;
  }
  check(frame && ended);
  const indices = lzw(frame.compressed, frame.wide * frame.high, frame.minimum);
  const data = new Uint8Array(width * height * 4);
  let index = 0;
  const rows = frame.packed & 64 ? [[0, 8], [4, 8], [2, 4], [1, 2]] : [[0, 1]];
  for (const [start, stride] of rows) {
    for (let y = start; y < frame.high; y += stride) {
      let target = ((frame.y + y) * width + frame.x) * 4;
      for (let x = 0; x < frame.wide; x++, target += 4) {
        const color = indices[index++];
        check(color * 3 < frame.palette.length);
        if (color === frame.transparent) continue;
        data[target] = frame.palette[color * 3];
        data[target + 1] = frame.palette[color * 3 + 1];
        data[target + 2] = frame.palette[color * 3 + 2];
        data[target + 3] = 255;
      }
    }
  }
  return { width, height, data };
}
