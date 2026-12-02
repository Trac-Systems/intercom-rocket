import assert from 'node:assert/strict';
import { test } from 'node:test';
import jpeg from 'jpeg-js';
import { decodePng } from '../src/card-png.js';
import { CARD_IMAGE_BYTES, cardThumbnail, parseCardImage } from '../src/card-thumbnail.js';
import { pngSource, solidPng, solidRgba, twoFrameGif } from './card-raster-fixture.js';

const jpegSource = (width = 2, height = 2) => jpeg.encode(solidRgba(width, height, [40, 100, 160]), 90).data;

test('thumbnails area-average detail, keep aspect, and fit a metadata-free baseline JPEG budget', async () => {
  const source = solidRgba(1200, 630, [0, 0, 0]);
  for (let x = 1; x < source.width; x += 2) {
    for (let y = 0; y < source.height; y++) {
      const offset = (y * source.width + x) * 4;
      source.data.fill(255, offset, offset + 3);
    }
  }
  const bytes = jpeg.encode(source, 95).data;
  const image = await cardThumbnail(bytes, 'image/jpeg');
  assert.ok(image);
  assert.deepEqual([image.width, image.height, image.type], [600, 315, 'image/jpeg']);
  assert.ok(image.bytes.length <= CARD_IMAGE_BYTES);
  const decoded = jpeg.decode(image.bytes);
  const middle = (100 * decoded.width + 100) * 4;
  assert.ok(decoded.data.subarray(middle, middle + 3).every(value => value >= 120 && value <= 135));

  const noisy = solidRgba(600, 315, [0, 0, 0]);
  let value = 17;
  for (let i = 0; i < noisy.data.length; i++) {
    value = (Math.imul(value, 1664525) + 1013904223) >>> 0;
    if (i % 4 !== 3) noisy.data[i] = value >>> 24;
  }
  const reduced = await cardThumbnail(jpeg.encode(noisy, 95).data, 'image/jpeg');
  assert.ok(reduced && reduced.bytes.length <= CARD_IMAGE_BYTES);
  assert.ok(parseCardImage(reduced.bytes.toString('base64')));

  const landscape = jpegSource(8, 4);
  // An Exif TIFF directory containing only orientation 6, a 90° clockwise rotation.
  const tag = Buffer.from('ffe1002245786966000049492a0008000000010012010300010000000600000000000000', 'hex');
  const portrait = await cardThumbnail(Buffer.concat([landscape.subarray(0, 2), tag, landscape.subarray(2)]), 'image/jpeg');
  assert.deepEqual([portrait.width, portrait.height], [4, 8]);
  assert.equal(portrait.bytes.includes(Buffer.from('Exif')), false);
});

test('PNG sources decode truecolor, packed interlacing and transparency to JPEG', async () => {
  const solid = await cardThumbnail(solidPng(12, 4, [240, 32, 30]), 'image/png');
  assert.ok(solid);
  assert.deepEqual([solid.width, solid.height], [12, 4]);
  const [red, green, blue] = jpeg.decode(solid.bytes).data;
  assert.ok(red > 220 && green < 50 && blue < 50);

  // The populated Adam7 passes for a 2×2, one-bit palette PNG each have one filtered row.
  const interlaced = pngSource(2, 2, Buffer.from([0, 0, 0, 0x80, 0, 0x80]), {
    depth: 1, color: 3, interlace: 1, ancillary: [
      ['PLTE', Buffer.from([0, 0, 0, 255, 0, 0])], ['tRNS', Buffer.from([0, 255])],
    ],
  });
  assert.deepEqual([...decodePng(interlaced).data], [0, 0, 0, 0, 255, 0, 0, 255, 255, 0, 0, 255, 0, 0, 0, 0]);
  const image = await cardThumbnail(interlaced, 'image/png');
  assert.ok(image);
  const pixels = jpeg.decode(image.bytes).data;
  assert.ok(pixels[0] > 160 && pixels[1] > 160 && pixels[2] > 160, 'transparent palette entry is composited over white');
  assert.ok(pixels[4] > 160 && pixels[5] < 110 && pixels[6] < 110, 'opaque palette entry is red');
});

test('pixel budgets, PNG stream bounds and malformed JPEG, PNG and GIF sources are refused', async () => {
  const oversizedJpeg = Buffer.from(jpegSource());
  const frame = oversizedJpeg.indexOf(Buffer.from([0xff, 0xc0]));
  oversizedJpeg.writeUInt16BE(4096, frame + 5);
  oversizedJpeg.writeUInt16BE(4096, frame + 7);
  const oversizedGif = Buffer.from(twoFrameGif);
  oversizedGif.writeUInt16LE(4096, 6);
  oversizedGif.writeUInt16LE(4096, 8);
  const oversizePng = pngSource(4096, 4096, Buffer.alloc(0));
  const corruptPng = solidPng(3, 5, [20, 40, 60]);
  corruptPng[corruptPng.length - 1] ^= 1;
  const corruptGif = Buffer.from(twoFrameGif);
  corruptGif[corruptGif.indexOf(Buffer.from([0x8c, 0x53]))] = 0xff;
  const cases = [
    [oversizedJpeg, 'image/jpeg'], [oversizedGif, 'image/gif'], [oversizePng, 'image/png'],
    [jpegSource().subarray(0, -2), 'image/jpeg'], [corruptPng, 'image/png'],
    [pngSource(1, 1, Buffer.alloc(20_000)), 'image/png'], [corruptGif, 'image/gif'],
    [twoFrameGif.subarray(0, -1), 'image/gif'], [Buffer.alloc(2 * 1024 * 1024 + 1), 'image/jpeg'],
  ];
  for (const [source, type] of cases) assert.equal(await cardThumbnail(source, type), null);
});

test('received thumbnails require a bounded, single baseline JPEG frame', () => {
  const bytes = jpegSource();
  const valid = parseCardImage(bytes);
  assert.ok(valid);
  assert.deepEqual(parseCardImage(bytes.toString('base64')), valid);
  const extended = Buffer.from(bytes);
  extended[extended.indexOf(Buffer.from([0xff, 0xc0])) + 1] = 0xc2;
  const tooWide = Buffer.from(bytes);
  tooWide.writeUInt16BE(601, tooWide.indexOf(Buffer.from([0xff, 0xc0])) + 7);
  const comment = Buffer.concat([bytes.subarray(0, 2), Buffer.from([0xff, 0xfe, 0, 3, 65]), bytes.subarray(2)]);
  for (const invalid of [extended, tooWide, comment, twoFrameGif, bytes.subarray(0, -2),
    Buffer.concat([bytes, Buffer.from([0])]), Buffer.alloc(CARD_IMAGE_BYTES + 1), 'invalid!']) {
    assert.equal(parseCardImage(invalid), null);
  }
});

test('aborting a preview cancels in-progress codec work', async () => {
  const controller = new AbortController();
  const source = solidPng(1024, 768, [50, 90, 150]);
  const job = cardThumbnail(source, 'image/png', controller.signal);
  controller.abort();
  assert.equal(await job, null);
  assert.ok(await cardThumbnail(source, 'image/png'));
});

test('a GIF whose frames name a transparent index outside the palette still gives a thumbnail (Giphy)', async () => {
  for (const which of [0, 1]) {
    const gif = Buffer.from(twoFrameGif);
    let seen = -1;
    for (let i = 0; i < gif.length - 6; i++) {
      if (gif[i] === 0x21 && gif[i + 1] === 0xf9 && gif[i + 2] === 4 && ++seen === which) { gif[i + 3] |= 1; gif[i + 6] = 255; }
    }
    assert.equal(seen >= which, true);
    const thumb = await cardThumbnail(gif, 'image/gif');
    assert.ok(thumb?.hash, 'frame ' + which + ' out-of-range transparent index');
    assert.equal(thumb.type, 'image/jpeg');
  }
});
