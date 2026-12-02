import { deflate } from 'pako';
import crc32 from 'pako/lib/zlib/crc32.js';

export function solidRgba(width, height, color) {
  return { width, height, data: Buffer.alloc(width * height * 4, Buffer.from([...color, 255])) };
}

function pngChunk(name, bytes) {
  const block = Buffer.alloc(bytes.length + 12);
  block.writeUInt32BE(bytes.length);
  block.write(name, 4);
  bytes.copy(block, 8);
  block.writeUInt32BE(crc32(0, block, bytes.length + 4, 4) >>> 0, bytes.length + 8);
  return block;
}

export function pngSource(width, height, scans, { depth = 8, color = 2, interlace = 0, ancillary = [] } = {}) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = depth;
  header[9] = color;
  header[12] = interlace;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), pngChunk('IHDR', header),
    ...ancillary.map(([kind, data]) => pngChunk(kind, data)),
    pngChunk('IDAT', Buffer.from(deflate(scans))), pngChunk('IEND', Buffer.alloc(0))]);
}

export function solidPng(width, height, color) {
  const row = Buffer.alloc(1 + width * 3);
  row.fill(Buffer.from(color), 1);
  return pngSource(width, height, Buffer.alloc(row.length * height, row));
}

// Two 2×2 GIF frames, red followed by green.
export const twoFrameGif = Buffer.from('R0lGODlhAgACAIAAAExpcf8AACH/C05FVFNDQVBFMi4wAwEAAAAh+QQFCgAAACwAAAAAAgACAAACAoxTACH5BAUKAAAALAAAAAACAAIAgExpcQD/AAICjFMAOw==', 'base64');
