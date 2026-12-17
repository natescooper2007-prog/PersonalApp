// Generates the app icons in public/icons/ (no image libraries needed):
//   npm run icons
// A white ring with a check mark on the theme color. Replace the PNGs with your own art
// any time; keep the same file names and sizes.
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");

const OUT = path.join(__dirname, "..", "public", "icons");
const BACKGROUND = [0x1f, 0x6f, 0x5c];
const FOREGROUND = [0xff, 0xff, 0xff];

function distanceToSegment(px, py, [ax, ay], [bx, by]) {
  const dx = bx - ax;
  const dy = by - ay;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

// Coverage tests in unit coordinates (0..1). `scale` shrinks the artwork toward the center
// (maskable icons keep everything inside the middle 80%).
function makeShape({ rounded, scale }) {
  const stroke = 0.065 * scale;
  const check = [[0.37, 0.52], [0.465, 0.615], [0.645, 0.425]]
    .map(([x, y]) => [0.5 + (x - 0.5) * scale, 0.5 + (y - 0.5) * scale]);
  const ringRadius = 0.27 * scale;

  return {
    insideBackground(x, y) {
      if (!rounded) return true;
      const r = 0.22; // corner radius
      const cx = Math.min(Math.max(x, r), 1 - r);
      const cy = Math.min(Math.max(y, r), 1 - r);
      return Math.hypot(x - cx, y - cy) <= r;
    },
    insideForeground(x, y) {
      const ring = Math.abs(Math.hypot(x - 0.5, y - 0.5) - ringRadius) <= stroke / 2;
      const tick = distanceToSegment(x, y, check[0], check[1]) <= stroke / 2 ||
        distanceToSegment(x, y, check[1], check[2]) <= stroke / 2;
      return ring || tick;
    }
  };
}

function render(size, options) {
  const shape = makeShape(options);
  const samples = 4;
  const rows = [];
  for (let py = 0; py < size; py += 1) {
    const row = Buffer.alloc(1 + size * 4); // filter byte + RGBA
    for (let px = 0; px < size; px += 1) {
      let background = 0;
      let foreground = 0;
      for (let sy = 0; sy < samples; sy += 1) {
        for (let sx = 0; sx < samples; sx += 1) {
          const x = (px + (sx + 0.5) / samples) / size;
          const y = (py + (sy + 0.5) / samples) / size;
          if (shape.insideBackground(x, y)) {
            background += 1;
            if (shape.insideForeground(x, y)) foreground += 1;
          }
        }
      }
      const total = samples * samples;
      const alpha = background / total;
      const mix = background ? foreground / background : 0;
      const offset = 1 + px * 4;
      for (let c = 0; c < 3; c += 1) {
        row[offset + c] = Math.round(BACKGROUND[c] * (1 - mix) + FOREGROUND[c] * mix);
      }
      row[offset + 3] = Math.round(alpha * 255);
    }
    rows.push(row);
  }
  return encodePng(size, Buffer.concat(rows));
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

function encodePng(size, raw) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8; // bit depth
  header[9] = 6; // RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", zlib.deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0))
  ]);
}

const FAVICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <rect width="64" height="64" rx="14" fill="#1f6f5c"/>
  <circle cx="32" cy="32" r="17.3" fill="none" stroke="#fff" stroke-width="4.2"/>
  <path d="M23.7 33.3 29.8 39.4 41.3 27.2" fill="none" stroke="#fff" stroke-width="4.2" stroke-linecap="round" stroke-linejoin="round"/>
</svg>
`;

fs.mkdirSync(OUT, { recursive: true });
const icons = [
  ["icon-192.png", 192, { rounded: true, scale: 1 }],
  ["icon-512.png", 512, { rounded: true, scale: 1 }],
  ["maskable-512.png", 512, { rounded: false, scale: 0.8 }],
  ["apple-touch-icon.png", 180, { rounded: false, scale: 0.9 }] // iOS rounds the corners itself
];
for (const [name, size, options] of icons) {
  fs.writeFileSync(path.join(OUT, name), render(size, options));
  console.log(`Wrote public/icons/${name}`);
}
fs.writeFileSync(path.join(OUT, "favicon.svg"), FAVICON);
console.log("Wrote public/icons/favicon.svg");
