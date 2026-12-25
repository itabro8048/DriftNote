// Makes every DriftNote icon (a folded paper sail on teal) from the pictures in scripts/icon-source/:
//   icon.png           the icon, square and full-bleed
//   icon-maskable.png  the same picture with more teal around it, so a round mask can't cut the sail
// Writes desktop/build/icon.* (the .ico holds 16-256 px), desktop/assets/*.png and web/icons/*.png.
// To change the icon, replace the two pictures and run `npm run icons`.
// No dependencies: a tiny PNG reader and writer (node:zlib) and an area-averaging resizer.
import { deflateSync, inflateSync } from 'node:zlib';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Decodes a square 8-bit RGB or RGBA PNG (not interlaced) to { size, px } with RGB floats. */
function readPng(rel) {
  const buf = readFileSync(join(root, rel));
  let size = 0, bpp = 0;
  const idat = [];
  for (let p = 8; p < buf.length;) {
    const len = buf.readUInt32BE(p);
    const type = buf.toString('ascii', p + 4, p + 8);
    const data = buf.subarray(p + 8, p + 8 + len);
    if (type === 'IHDR') {
      size = data.readUInt32BE(0);
      bpp = { 2: 3, 6: 4 }[data[9]];
      if (data.readUInt32BE(4) !== size || data[8] !== 8 || !bpp || data[12] !== 0) {
        throw new Error(`${rel}: expected a square 8-bit RGB or RGBA PNG without interlacing`);
      }
    } else if (type === 'IDAT') idat.push(data);
    p += len + 12;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = size * bpp;
  const out = new Uint8Array(size * stride);
  for (let y = 0; y < size; y++) {
    const filter = raw[y * (stride + 1)];
    for (let i = 0; i < stride; i++) {
      const left = i >= bpp ? out[y * stride + i - bpp] : 0;
      const up = y ? out[(y - 1) * stride + i] : 0;
      const upLeft = y && i >= bpp ? out[(y - 1) * stride + i - bpp] : 0;
      let predicted = 0;
      if (filter === 1) predicted = left;
      else if (filter === 2) predicted = up;
      else if (filter === 3) predicted = (left + up) >> 1;
      else if (filter === 4) {
        const e = left + up - upLeft;
        const dl = Math.abs(e - left), du = Math.abs(e - up), dul = Math.abs(e - upLeft);
        predicted = dl <= du && dl <= dul ? left : du <= dul ? up : upLeft;
      }
      out[y * stride + i] = raw[y * (stride + 1) + 1 + i] + predicted;
    }
  }
  const px = new Float32Array(size * size * 3);
  for (let i = 0; i < size * size; i++) for (let c = 0; c < 3; c++) px[i * 3 + c] = out[i * bpp + c];
  return { size, px };
}

/** How much of each source pixel falls inside each target pixel: [[index, weight], ...] per target pixel. */
function spans(from, to) {
  const scale = from / to;
  return Array.from({ length: to }, (_, t) => {
    const a = t * scale, b = (t + 1) * scale;
    const list = [];
    for (let i = Math.floor(a); i < Math.min(from, Math.ceil(b)); i++) {
      const w = (Math.min(b, i + 1) - Math.max(a, i)) / scale;
      if (w > 1e-9) list.push([i, w]);
    }
    return list;
  });
}

/** Share of the pixel at (x, y) that is inside a full square with rounded corners (4x4 samples). */
function roundedAlpha(x, y, size, radius) {
  const SS = 4;
  let inside = 0;
  for (let sy = 0; sy < SS; sy++) {
    for (let sx = 0; sx < SS; sx++) {
      const u = (x + (sx + 0.5) / SS) / size, v = (y + (sy + 0.5) / SS) / size;
      const dx = Math.max(radius - u, u - (1 - radius), 0);
      const dy = Math.max(radius - v, v - (1 - radius), 0);
      if (dx * dx + dy * dy <= radius * radius) inside++;
    }
  }
  return inside / (SS * SS);
}

/** Shrinks a source picture to size x size RGBA by area averaging. `radius` (0 to 0.5) rounds the corners. */
function render(src, size, { radius = 0 } = {}) {
  const map = spans(src.size, size);
  const px = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const sum = [0, 0, 0];
      for (const [sy, wy] of map[y]) {
        for (const [sx, wx] of map[x]) {
          const i = (sy * src.size + sx) * 3;
          for (let c = 0; c < 3; c++) sum[c] += src.px[i + c] * wx * wy;
        }
      }
      const i = (y * size + x) * 4;
      for (let c = 0; c < 3; c++) px[i + c] = Math.round(sum[c]);
      px[i + 3] = radius ? Math.round(255 * roundedAlpha(x, y, size, radius)) : 255;
    }
  }
  return px;
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png(size, px) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    Buffer.from(px.buffer, y * size * 4, size * 4).copy(raw, y * (size * 4 + 1) + 1);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
function ico(images) {
  const header = Buffer.alloc(6 + images.length * 16);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  let offset = header.length;
  images.forEach(({ size, data }, i) => {
    const e = 6 + i * 16;
    header[e] = size >= 256 ? 0 : size;
    header[e + 1] = size >= 256 ? 0 : size;
    header.writeUInt16LE(1, e + 4);
    header.writeUInt16LE(32, e + 6);
    header.writeUInt32LE(data.length, e + 8);
    header.writeUInt32LE(offset, e + 12);
    offset += data.length;
  });
  return Buffer.concat([header, ...images.map((i) => i.data)]);
}

function write(rel, data) {
  const file = join(root, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, data);
  console.log(`${rel} (${data.length} bytes)`);
}

const icon = readPng('scripts/icon-source/icon.png');
const maskable = readPng('scripts/icon-source/icon-maskable.png');
// Windows and browsers show the file as it is, so its corners are rounded here.
const rounded = (size) => png(size, render(icon, size, { radius: 0.2 }));

const icoSizes = [16, 24, 32, 48, 64, 128, 256];
write('desktop/build/icon.ico', ico(icoSizes.map((size) => ({ size, data: rounded(size) }))));
write('desktop/build/icon.png', rounded(512));
write('desktop/assets/tray.png', rounded(32));
write('desktop/assets/tray@2x.png', rounded(64));
write('desktop/assets/icon.png', rounded(256));
write('web/icons/icon-192.png', rounded(192));
write('web/icons/icon-512.png', rounded(512));
// iOS and Android cut these to their own shape, so they fill the whole square.
write('web/icons/maskable-512.png', png(512, render(maskable, 512)));
write('web/icons/apple-touch-icon.png', png(180, render(icon, 180)));
