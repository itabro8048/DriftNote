// Draws the DriftNote icon (a yellow sticky note with a folded corner) and writes:
//   desktop/build/icon.ico (16-256 px), desktop/assets/tray.png, web/icons/*.png
// No dependencies: a tiny rasterizer with 4x4 supersampling and a PNG encoder (node:zlib).
import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

const PAPER = [255, 224, 102];
const BAND = [245, 196, 54];
const FOLD = [214, 166, 30];
const LINE = [150, 120, 40];
const BG = [43, 45, 66];

/**
 * Returns the RGBA color at (x, y) in unit coordinates [0,1] for the note shape,
 * or null for transparent. `pad` shrinks the note inside the square (for maskable/opaque icons).
 */
function shade(x, y, { pad, small }) {
  const s = 1 - 2 * pad;
  const u = (x - pad) / s;
  const v = (y - pad) / s;
  if (u < 0.08 || u > 0.92 || v < 0.08 || v > 0.92) return null;
  // rounded corners (except bottom-right, which is folded)
  const r = 0.1;
  const corners = [
    [0.08 + r, 0.08 + r, u < 0.08 + r && v < 0.08 + r],
    [0.92 - r, 0.08 + r, u > 0.92 - r && v < 0.08 + r],
    [0.08 + r, 0.92 - r, u < 0.08 + r && v > 0.92 - r],
  ];
  for (const [cx, cy, inCorner] of corners) {
    if (inCorner && (u - cx) ** 2 + (v - cy) ** 2 > r * r) return null;
  }
  // folded corner: everything past the diagonal cut is transparent; the triangle
  // between the cut and the corner's mirror image is the folded-over flap.
  const f = 0.26;
  const fold0 = 0.92 - f;
  if (u + v > 1.84 - f) return null;
  if (u >= fold0 && v >= fold0) return FOLD;
  if (v < 0.24) return BAND;
  if (!small) {
    for (const ly of [0.4, 0.54, 0.68]) {
      const end = ly === 0.68 ? 0.55 : 0.78;
      if (Math.abs(v - ly) < 0.025 && u > 0.2 && u < end) return LINE;
    }
  }
  return PAPER;
}

function render(size, { pad = 0, background = null } = {}) {
  const SS = 4;
  const px = new Uint8Array(size * size * 4);
  const small = size <= 24;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const c = shade((x + (sx + 0.5) / SS) / size, (y + (sy + 0.5) / SS) / size, { pad, small });
          const col = c ?? background;
          if (col) { r += col[0]; g += col[1]; b += col[2]; a += 255; }
        }
      }
      const n = SS * SS;
      const i = (y * size + x) * 4;
      // premultiplied average -> straight alpha
      const alpha = a / n;
      px[i] = alpha ? Math.round((r / n) * (255 / alpha)) : 0;
      px[i + 1] = alpha ? Math.round((g / n) * (255 / alpha)) : 0;
      px[i + 2] = alpha ? Math.round((b / n) * (255 / alpha)) : 0;
      px[i + 3] = Math.round(alpha);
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

const icoSizes = [16, 24, 32, 48, 64, 128, 256];
write('desktop/build/icon.ico', ico(icoSizes.map((size) => ({ size, data: png(size, render(size)) }))));
write('desktop/build/icon.png', png(512, render(512)));
write('desktop/assets/tray.png', png(32, render(32)));
write('desktop/assets/tray@2x.png', png(64, render(64)));
write('desktop/assets/icon.png', png(256, render(256)));
write('web/icons/icon-192.png', png(192, render(192)));
write('web/icons/icon-512.png', png(512, render(512)));
write('web/icons/maskable-512.png', png(512, render(512, { pad: 0.12, background: BG })));
write('web/icons/apple-touch-icon.png', png(180, render(180, { pad: 0.06, background: BG })));
