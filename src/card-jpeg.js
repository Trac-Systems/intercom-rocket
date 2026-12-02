export const CARD_IMAGE_BYTES = 40 * 1024;
export const CARD_IMAGE_WIDTH = 600;
export const CARD_IMAGE_HEIGHT = 315;
export const CARD_IMAGE_SOURCE_BYTES = 2 * 1024 * 1024;
export const CARD_IMAGE_PIXELS = 12_000_000;

export function fitsRaster(width, height) {
  return width > 0 && height > 0 && width * height <= CARD_IMAGE_PIXELS;
}

function readFrame(bytes, offset, length) {
  const count = bytes[offset + 7];
  if (bytes[offset + 2] !== 8 || ![1, 3, 4].includes(count) || length !== 8 + count * 3) return null;
  const height = bytes.readUInt16BE(offset + 3), width = bytes.readUInt16BE(offset + 5);
  if (!fitsRaster(width, height)) return null;
  const components = new Map();
  for (let i = offset + 8; i < offset + length; i += 3) {
    const [id, sample, table] = bytes.subarray(i, i + 3);
    const h = sample >>> 4, v = sample & 15;
    if (components.has(id) || h < 1 || h > 4 || v < 1 || v > 4 || table > 3) return null;
    components.set(id, table);
  }
  return { width, height, components };
}

function readTables(bytes, start, end, marker, tables) {
  while (start < end) {
    const spec = bytes[start++];
    if (marker === 0xdb) {
      // Baseline uses 8-bit quantization tables.
      if (spec > 3 || start + 64 > end || bytes.subarray(start, start + 64).includes(0)) return false;
      start += 64;
    } else {
      if ((spec & 15) > 3 || spec >>> 4 > 1 || start + 16 > end) return false;
      let count = 0, slots = 1;
      for (const n of bytes.subarray(start, start + 16)) {
        slots = slots * 2 - n;
        if (slots < 0) return false;
        count += n;
      }
      if (!count || count > 256 || start + 16 + count > end) return false;
      start += 16 + count;
    }
    tables.add(spec);
  }
  return true;
}

function validScan(bytes, offset, length, frame, quantization, huffman, restart) {
  const count = bytes[offset + 2];
  if (count !== frame.components.size || length !== 6 + 2 * count ||
      !bytes.subarray(offset + length - 3, offset + length).equals(Buffer.from([0, 63, 0]))) return false;
  const seen = new Set();
  for (let i = offset + 3; i < offset + length - 3; i += 2) {
    const id = bytes[i], spec = bytes[i + 1];
    if (seen.has(id) || !quantization.has(frame.components.get(id)) ||
        !huffman.has(spec >>> 4) || !huffman.has(0x10 | (spec & 15))) return false;
    seen.add(id);
  }
  const end = bytes.length - 2;
  if (offset + length >= end) return false;
  for (let i = offset + length; i < end; i++) {
    if (bytes[i] !== 0xff) continue;
    const code = bytes[++i];
    if (code !== 0 && !(restart && code >= 0xd0 && code <= 0xd7)) return false;
  }
  return true;
}

/** Check source dimensions before decoding, or validate the complete baseline thumbnail container. */
export function jpegSize(bytes, thumbnail = false) {
  if (bytes.length < 4 || bytes.readUInt16BE(0) !== 0xffd8 || bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) return null;
  const quantization = new Set(), huffman = new Set();
  let frame, restart = false, offset = 2;
  while (offset + 4 < bytes.length) {
    if (bytes[offset++] !== 0xff) return null;
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (offset + 2 > bytes.length - 2 || marker < 0xc0 || marker === 0xd8 || marker === 0xd9) return null;
    const length = bytes.readUInt16BE(offset), end = offset + length;
    if (length < 2 || end > bytes.length - 2) return null;
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (frame || thumbnail && marker !== 0xc0) return null;
      frame = readFrame(bytes, offset, length);
      if (!frame || thumbnail && (frame.width > CARD_IMAGE_WIDTH || frame.height > CARD_IMAGE_HEIGHT)) return null;
    } else if (marker === 0xda) {
      if (!frame || thumbnail && !validScan(bytes, offset, length, frame, quantization, huffman, restart)) return null;
      return { width: frame.width, height: frame.height };
    } else if (thumbnail) {
      if (marker === 0xdb || marker === 0xc4) {
        if (!readTables(bytes, offset + 2, end, marker, marker === 0xdb ? quantization : huffman)) return null;
      } else if (marker === 0xdd && length === 4) {
        restart = bytes.readUInt16BE(offset + 2) > 0;
      } else if (marker !== 0xe0 || length !== 16 || bytes.toString('latin1', offset + 2, offset + 7) !== 'JFIF\0' ||
          bytes.readUInt16BE(end - 2) !== 0) return null;
    }
    offset = end;
  }
  return null;
}
