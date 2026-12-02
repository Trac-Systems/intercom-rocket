import { parentPort, workerData } from 'node:worker_threads';
import jpeg from 'jpeg-js';
import { CARD_IMAGE_BYTES, CARD_IMAGE_HEIGHT, CARD_IMAGE_PIXELS, CARD_IMAGE_SOURCE_BYTES, CARD_IMAGE_WIDTH, jpegSize } from './card-jpeg.js';
import { decodeGif } from './card-gif.js';
import { decodePng } from './card-png.js';

function jpegOrientation(exif) {
  // jpeg-js starts this view at the second NUL of the Exif signature.
  if (!exif || exif.length < 9 || exif[0] !== 0) return 1;
  const tiff = new DataView(exif.buffer, exif.byteOffset + 1, exif.byteLength - 1);
  const order = tiff.getUint16(0), little = order === 0x4949;
  if ((!little && order !== 0x4d4d) || tiff.getUint16(2, little) !== 42) return 1;
  const directory = tiff.getUint32(4, little);
  if (directory < 8 || directory + 2 > tiff.byteLength) return 1;
  const end = directory + 2 + tiff.getUint16(directory, little) * 12;
  if (end > tiff.byteLength) return 1;
  for (let entry = directory + 2; entry < end; entry += 12) {
    if (tiff.getUint16(entry, little) === 0x112 && tiff.getUint16(entry + 2, little) === 3 &&
        tiff.getUint32(entry + 4, little) === 1) return tiff.getUint16(entry + 8, little);
  }
  return 1;
}

function decode(bytes, type) {
  switch (type) {
    case 'image/png': return decodePng(bytes);
    case 'image/gif': return decodeGif(bytes);
    case 'image/jpeg': {
      const expected = jpegSize(bytes);
      if (!expected) return null;
      const decoded = jpeg.decode(bytes, { useTArray: true, tolerantDecoding: false,
        maxResolutionInMP: CARD_IMAGE_PIXELS / 1_000_000, maxMemoryUsageInMB: 112 });
      if (decoded.width !== expected.width || decoded.height !== expected.height) return null;
      return { ...decoded, orientation: jpegOrientation(decoded.exifBuffer) };
    }
    default: return null;
  }
}

function layout({ width, height, orientation }) {
  const last = width * height - 1;
  switch (orientation) {
    case 2: return [width, height, width - 1, -1, width];
    case 3: return [width, height, last, -1, -width];
    case 4: return [width, height, last - width + 1, 1, -width];
    case 5: return [height, width, 0, width, 1];
    case 6: return [height, width, last - width + 1, -width, 1];
    case 7: return [height, width, last, -width, -1];
    case 8: return [height, width, width - 1, width, -1];
    default: return [width, height, 0, 1, width];
  }
}

// Average all covered pixels in each output rectangle. Composite transparency over white for JPEG.
function resize(source, maxWidth, maxHeight) {
  const [wide, high, origin, stepX, stepY] = layout(source);
  const scale = Math.min(1, maxWidth / wide, maxHeight / high);
  const width = Math.max(1, Math.round(wide * scale)), height = Math.max(1, Math.round(high * scale));
  const data = new Uint8Array(width * height * 4);
  const xRatio = wide / width, yRatio = high / height;
  const area = xRatio * yRatio;
  for (let y = 0; y < height; y++) {
    const top = y * yRatio, bottom = Math.min(high, top + yRatio);
    const topRow = Math.floor(top), bottomRow = Math.ceil(bottom);
    for (let x = 0; x < width; x++) {
      const left = x * xRatio, right = Math.min(wide, left + xRatio);
      const leftCol = Math.floor(left), rightCol = Math.ceil(right);
      let red = 0, green = 0, blue = 0, covered = 0;
      for (let row = topRow; row < bottomRow; row++) {
        const yWeight = Math.min(bottom, row + 1) - Math.max(top, row);
        let index = (origin + row * stepY + leftCol * stepX) * 4;
        for (let col = leftCol; col < rightCol; col++, index += stepX * 4) {
          const weight = yWeight * (Math.min(right, col + 1) - Math.max(left, col));
          const opaque = weight * source.data[index + 3] / 255;
          red += source.data[index] * opaque;
          green += source.data[index + 1] * opaque;
          blue += source.data[index + 2] * opaque;
          covered += opaque;
        }
      }
      const white = 255 * (area - covered);
      const offset = (y * width + x) * 4;
      data[offset] = Math.round((red + white) / area);
      data[offset + 1] = Math.round((green + white) / area);
      data[offset + 2] = Math.round((blue + white) / area);
      data[offset + 3] = 255;
    }
  }
  return { width, height, data };
}

function encode(source) {
  let image = resize(source, CARD_IMAGE_WIDTH, CARD_IMAGE_HEIGHT);
  for (const [width, height] of [[CARD_IMAGE_WIDTH, CARD_IMAGE_HEIGHT], [420, 220], [300, 158]]) {
    if (image.width > width || image.height > height) image = resize(image, width, height);
    for (const quality of [70, 55, 40, 28]) {
      const { data } = jpeg.encode(image, quality);
      if (data.length <= CARD_IMAGE_BYTES) return data;
    }
  }
  return null;
}

let output = null;
try {
  if (workerData.bytes.byteLength <= CARD_IMAGE_SOURCE_BYTES) {
    const source = decode(Buffer.from(workerData.bytes), workerData.type);
    if (source) output = encode(source);
  }
} catch { /* Invalid, overly complex or unsupported raster data leaves a text card. */ }
parentPort.postMessage(output);
