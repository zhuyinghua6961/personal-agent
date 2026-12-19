import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const assetsDir = resolve(root, 'assets');
mkdirSync(assetsDir, { recursive: true });

// Minimal deterministic CRC32 + PNG encoder (zero external deps).
const crcTable = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  crcTable[i] = c >>> 0;
}
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}
function encodePNG(width, height, rgba) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
function smoothstep(edge0, edge1, x) {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

// Signed distance to a rounded rectangle centered at (cx, cy).
function sdRoundedBox(px, py, cx, cy, hx, hy, r) {
  const qx = Math.abs(px - cx) - hx + r;
  const qy = Math.abs(py - cy) - hy + r;
  const outside = Math.hypot(Math.max(qx, 0), Math.max(qy, 0));
  const inside = Math.min(Math.max(qx, qy), 0);
  return outside + inside - r;
}

// Signed distance to a segment from (ax, ay) to (bx, by).
function sdSegment(px, py, ax, ay, bx, by) {
  const pax = px - ax;
  const pay = py - ay;
  const bax = bx - ax;
  const bay = by - ay;
  const h = clamp((pax * bax + pay * bay) / (bax * bax + bay * bay), 0, 1);
  return Math.hypot(pax - bax * h, pay - bay * h);
}

// Exact unsigned distance to the open/closed Brand.tsx SVG bubble path:
// M12 3 a6 6 0 0 1 6 6 v1.5 a4.5 4.5 0 0 1 -4.5 4.5 H10 l-4 3.5 V9 a6 6 0 0 1 6 -6 Z
function distToArc(px, py, cx, cy, r, aStart, aEnd) {
  let angle = Math.atan2(py - cy, px - cx);
  // Normalize into [aStart, aStart + 2*PI).
  while (angle < aStart) angle += Math.PI * 2;
  while (angle >= aStart + Math.PI * 2) angle -= Math.PI * 2;
  if (angle <= aEnd) {
    return Math.abs(Math.hypot(px - cx, py - cy) - r);
  }
  const x1 = cx + r * Math.cos(aStart);
  const y1 = cy + r * Math.sin(aStart);
  const x2 = cx + r * Math.cos(aEnd);
  const y2 = cy + r * Math.sin(aEnd);
  return Math.min(Math.hypot(px - x1, py - y1), Math.hypot(px - x2, py - y2));
}

function bubbleStrokeDistance(nx, ny, strokeRadius) {
  // Top-right arc: center (12, 9), radius 6, angles [-PI/2, 0]
  const topRight = distToArc(nx, ny, 12, 9, 6, -Math.PI / 2, 0);
  // Right vertical: (18, 9) -> (18, 10.5)
  const right = sdSegment(nx, ny, 18, 9, 18, 10.5);
  // Bottom-right arc: center (13.5, 10.5), radius 4.5, angles [0, PI/2]
  const bottomRight = distToArc(nx, ny, 13.5, 10.5, 4.5, 0, Math.PI / 2);
  // Bottom horizontal: (13.5, 15) -> (10, 15)
  const bottom = sdSegment(nx, ny, 13.5, 15, 10, 15);
  // Tail diagonal: (10, 15) -> (6, 18.5)
  const tailDiag = sdSegment(nx, ny, 10, 15, 6, 18.5);
  // Left vertical: (6, 18.5) -> (6, 9)
  const left = sdSegment(nx, ny, 6, 18.5, 6, 9);
  // Top-left arc: center (12, 9), radius 6, angles [PI, 3*PI/2]
  const topLeft = distToArc(nx, ny, 12, 9, 6, Math.PI, Math.PI * 1.5);
  return Math.min(topRight, right, bottomRight, bottom, tailDiag, left, topLeft) - strokeRadius;
}

function renderAppIcon(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const scale = size / 512;
  const aa = 1.0 / scale;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const px = (x + 0.5) / scale;
      const py = (y + 0.5) / scale;
      const bgDist = sdRoundedBox(px, py, 256, 256, 224, 224, 108);
      const bgAlpha = 1 - smoothstep(-aa * 0.75, aa * 0.75, bgDist);
      if (bgAlpha <= 0) continue;

      // Exact Brand.tsx 24x24 viewBox centered cleanly in the rounded tile.
      const s = 17.5;
      const nx = (px - 256) / s + 12;
      const ny = (py - 256) / s + 10.75;
      const stroke = bubbleStrokeDistance(nx, ny, 0.98);
      const eyeL = Math.hypot(nx - 10.5, ny - 9.5) - 1.08;
      const eyeR = Math.hypot(nx - 14.5, ny - 9.5) - 1.08;
      const markDist = Math.min(stroke, eyeL, eyeR);
      const markAA = aa / s;
      const fgAlpha = 1 - smoothstep(-markAA * 0.75, markAA * 0.75, markDist);

      // Background #0d0d0d, foreground #ffffff (matching frontend/workspace.css).
      const r = Math.round(13 + (255 - 13) * fgAlpha);
      const g = Math.round(13 + (255 - 13) * fgAlpha);
      const b = Math.round(13 + (255 - 13) * fgAlpha);
      const idx = (y * size + x) * 4;
      rgba[idx] = r;
      rgba[idx + 1] = g;
      rgba[idx + 2] = b;
      rgba[idx + 3] = Math.round(255 * bgAlpha);
    }
  }
  return encodePNG(size, size, rgba);
}

function renderTrayIcon(size, template) {
  const rgba = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const px = (x + 0.5) / size;
      const py = (y + 0.5) / size;
      const aa = 1.0 / size;

      if (template) {
        const s = 1 / 20;
        const nx = (px - 0.5) / s + 12;
        const ny = (py - 0.5) / s + 10.75;
        const stroke = bubbleStrokeDistance(nx, ny, 1.15);
        const eyeL = Math.hypot(nx - 10.5, ny - 9.5) - 1.18;
        const eyeR = Math.hypot(nx - 14.5, ny - 9.5) - 1.18;
        const markDist = Math.min(stroke, eyeL, eyeR);
        const markAA = aa / s;
        const alpha = 1 - smoothstep(-markAA * 0.7, markAA * 0.7, markDist);
        const idx = (y * size + x) * 4;
        rgba[idx] = 0;
        rgba[idx + 1] = 0;
        rgba[idx + 2] = 0;
        rgba[idx + 3] = Math.round(255 * alpha);
      } else {
        const bgDist = sdRoundedBox(px, py, 0.5, 0.5, 0.44, 0.44, 0.22);
        const bgAlpha = 1 - smoothstep(-aa * 0.7, aa * 0.7, bgDist);
        if (bgAlpha <= 0) continue;
        const s = 1 / 26;
        const bnx = (px - 0.5) / s + 12;
        const bny = (py - 0.5) / s + 10.75;
        const stroke = bubbleStrokeDistance(bnx, bny, 1.15);
        const eyeL = Math.hypot(bnx - 10.5, bny - 9.5) - 1.18;
        const eyeR = Math.hypot(bnx - 14.5, bny - 9.5) - 1.18;
        const markDist = Math.min(stroke, eyeL, eyeR);
        const markAA = aa / s;
        const fgAlpha = 1 - smoothstep(-markAA * 0.7, markAA * 0.7, markDist);
        const c = Math.round(20 + (255 - 20) * fgAlpha);
        const idx = (y * size + x) * 4;
        rgba[idx] = c;
        rgba[idx + 1] = c;
        rgba[idx + 2] = c;
        rgba[idx + 3] = Math.round(255 * bgAlpha);
      }
    }
  }
  return encodePNG(size, size, rgba);
}

writeFileSync(resolve(assetsDir, 'icon.png'), renderAppIcon(1024));
writeFileSync(resolve(assetsDir, 'tray-template.png'), renderTrayIcon(18, true));
writeFileSync(resolve(assetsDir, 'tray-template@2x.png'), renderTrayIcon(36, true));
writeFileSync(resolve(assetsDir, 'tray-color.png'), renderTrayIcon(24, false));
writeFileSync(resolve(assetsDir, 'tray-color@2x.png'), renderTrayIcon(48, false));
console.log('已生成桌面端图标资产：assets/icon.png 和 tray 图标。');
