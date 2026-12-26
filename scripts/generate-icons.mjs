import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const SIZES = [16, 32, 48, 128];
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

// Brand palette from DESIGN.md
const COLOR_BG = [0x1e, 0x3a, 0x5f];        // #1E3A5F primary slate blue
const COLOR_BG_DEEP = [0x14, 0x29, 0x45];   // subtle depth for spine / rim
const COLOR_PAGE = [0xff, 0xff, 0xff];      // #FFFFFF notebook page
const COLOR_SPINE = [0x0f, 0x25, 0x40];     // crisp dark spine accent
const COLOR_HIGHLIGHT = [0xdb, 0xea, 0xfe]; // #DBEAFE sky-blue highlight bar
const COLOR_ACCENT = [0x00, 0x51, 0xd5];    // #0051D5 highlight indicator / title rule
const COLOR_LINE = [0xc4, 0xc6, 0xcf];      // #C4C6CF subtle slate text line

// Precompute IEEE CRC32 lookup table.
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[i] = c >>> 0;
}

function crc32(buffer) {
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) {
    c = CRC_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);

  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);

  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0; // filter type None
    rgba.copy(raw, rowStart + 1, y * stride, (y + 1) * stride);
  }

  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    PNG_SIGNATURE,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', compressed),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

// Signed distance to axis-aligned rounded rectangle centered at (cx, cy).
function sdRoundedBox(px, py, cx, cy, halfW, halfH, radius) {
  const r = Math.min(radius, halfW, halfH);
  const dx = Math.abs(px - cx) - (halfW - r);
  const dy = Math.abs(py - cy) - (halfH - r);
  const ox = Math.max(dx, 0);
  const oy = Math.max(dy, 0);
  return Math.hypot(ox, oy) + Math.min(Math.max(dx, dy), 0) - r;
}

function blendOver(dst, color, alpha) {
  const a = Math.max(0, Math.min(1, alpha));
  if (a <= 0) return;
  const inv = 1 - a;
  const outA = a + dst[3] * inv;
  if (outA <= 0) return;
  dst[0] = (color[0] * a + dst[0] * dst[3] * inv) / outA;
  dst[1] = (color[1] * a + dst[1] * dst[3] * inv) / outA;
  dst[2] = (color[2] * a + dst[2] * dst[3] * inv) / outA;
  dst[3] = outA;
}

function mixColor(a, b, t) {
  return [
    a[0] + (b[0] - a[0]) * t,
    a[1] + (b[1] - a[1]) * t,
    a[2] + (b[2] - a[2]) * t,
  ];
}

function sampleIcon(u, v, size) {
  // Normalized coordinate space [0, 1] x [0, 1].
  const out = [0, 0, 0, 0];

  // Outer rounded square container.
  const bgDist = sdRoundedBox(u, v, 0.5, 0.5, 0.48, 0.48, 0.22);
  if (bgDist > 0.04) return out;

  const aa = 0.7 / size;
  const bgAlpha = Math.max(0, Math.min(1, 0.5 - bgDist / (2 * aa)));
  const bgColor = mixColor(COLOR_BG, COLOR_BG_DEEP, Math.max(0, Math.min(1, (v - 0.1) * 0.6)));
  blendOver(out, bgColor, bgAlpha);

  if (bgAlpha <= 0) return out;

  // Notebook page geometry (slightly taller than wide, centered optically).
  const pageL = 0.22;
  const pageR = 0.80;
  const pageT = 0.15;
  const pageB = 0.85;
  const pageCX = (pageL + pageR) / 2;
  const pageCY = (pageT + pageB) / 2;
  const pageHW = (pageR - pageL) / 2;
  const pageHH = (pageB - pageT) / 2;
  const pageRadius = 0.065;

  // Subtle shadow beneath notebook page for crisp separation at larger sizes.
  const shadowDist = sdRoundedBox(u, v - 0.018, pageCX, pageCY, pageHW, pageHH, pageRadius);
  if (shadowDist < 0.04 && bgAlpha > 0) {
    const shAlpha = Math.max(0, Math.min(1, 0.5 - shadowDist / (2 * aa))) * 0.25 * bgAlpha;
    blendOver(out, [0x06, 0x12, 0x22], shAlpha);
  }

  // White notebook page shape with crisp left spine (no white bleed along curved edge).
  const pageDist = sdRoundedBox(u, v, pageCX, pageCY, pageHW, pageHH, pageRadius);
  const pageAlpha = Math.max(0, Math.min(1, 0.5 - pageDist / (2 * aa)));
  if (pageAlpha > 0) {
    const spineW = size <= 16 ? 0.135 : 0.095;
    const spineMask = Math.max(0, Math.min(1, (pageL + spineW - u) / (2 * aa) + 0.5));
    const pageBaseColor = mixColor(COLOR_PAGE, COLOR_SPINE, spineMask);
    blendOver(out, pageBaseColor, pageAlpha * bgAlpha);

    // Subtle thin inner crease line just right of spine.
    const creaseX = pageL + spineW;
    const creaseDist = Math.abs(u - creaseX);
    if (size >= 32 && creaseDist < 0.015) {
      const cAlpha = Math.max(0, Math.min(1, 0.5 - (creaseDist - 0.005) / (2 * aa)));
      blendOver(out, [0x0b, 0x1c, 0x30], cAlpha * pageAlpha * bgAlpha * 0.14);
    }

    // Content area inside the page (to the right of the spine).
    const contentL = pageL + spineW + (size <= 16 ? 0.055 : 0.065);
    const contentR = pageR - (size <= 16 ? 0.065 : 0.075);

    // Title accent bar (subtle slate blue).
    const titleT = 0.265;
    const titleH = size <= 16 ? 0.085 : 0.065;
    const titleR = contentL + (contentR - contentL) * 0.62;
    const titleDist = sdRoundedBox(
      u,
      v,
      (contentL + titleR) / 2,
      titleT + titleH / 2,
      (titleR - contentL) / 2,
      titleH / 2,
      titleH / 2
    );
    const titleAlpha = Math.max(0, Math.min(1, 0.5 - titleDist / (2 * aa)));
    if (titleAlpha > 0) {
      blendOver(out, COLOR_BG, titleAlpha * pageAlpha * bgAlpha * 0.9);
    }

    // Sky-blue highlight bar (#DBEAFE) — signature Skrudda visual motif.
    const hlT = size <= 16 ? 0.44 : 0.415;
    const hlH = size <= 16 ? 0.15 : 0.135;
    const hlDist = sdRoundedBox(
      u,
      v,
      (contentL + contentR) / 2,
      hlT + hlH / 2,
      (contentR - contentL) / 2,
      hlH / 2,
      0.025
    );
    const hlAlpha = Math.max(0, Math.min(1, 0.5 - hlDist / (2 * aa)));
    if (hlAlpha > 0) {
      blendOver(out, COLOR_HIGHLIGHT, hlAlpha * pageAlpha * bgAlpha);

      // Crisp inner blue line inside the highlight bar for contrast at small sizes.
      const barPad = size <= 16 ? 0.02 : 0.032;
      const barL = contentL + barPad;
      const barR = contentR - barPad * 1.6;
      const barH = size <= 16 ? 0.042 : 0.036;
      const barDist = sdRoundedBox(
        u,
        v,
        (barL + barR) / 2,
        hlT + hlH / 2,
        (barR - barL) / 2,
        barH / 2,
        barH / 2
      );
      const barAlpha = Math.max(0, Math.min(1, 0.5 - barDist / (2 * aa)));
      if (barAlpha > 0) {
        blendOver(out, COLOR_ACCENT, barAlpha * hlAlpha * pageAlpha * bgAlpha * 0.72);
      }
    }

    // Subtle slate body lines below the highlight bar.
    const lineH = size <= 16 ? 0.052 : 0.042;
    const line1Y = size <= 16 ? 0.695 : 0.64;
    const line1Dist = sdRoundedBox(
      u,
      v,
      (contentL + contentR) / 2,
      line1Y,
      (contentR - contentL) / 2,
      lineH / 2,
      lineH / 2
    );
    const line1Alpha = Math.max(0, Math.min(1, 0.5 - line1Dist / (2 * aa)));
    if (line1Alpha > 0) {
      blendOver(out, COLOR_LINE, line1Alpha * pageAlpha * bgAlpha * 0.85);
    }

    if (size >= 32) {
      const line2R = contentL + (contentR - contentL) * 0.7;
      const line2Y = 0.73;
      const line2Dist = sdRoundedBox(
        u,
        v,
        (contentL + line2R) / 2,
        line2Y,
        (line2R - contentL) / 2,
        lineH / 2,
        lineH / 2
      );
      const line2Alpha = Math.max(0, Math.min(1, 0.5 - line2Dist / (2 * aa)));
      if (line2Alpha > 0) {
        blendOver(out, COLOR_LINE, line2Alpha * pageAlpha * bgAlpha * 0.7);
      }
    }
  }

  return out;
}

function renderIcon(size) {
  const rgba = Buffer.alloc(size * size * 4);
  // 4x4 supersampling for crisp anti-aliased edges at every icon size.
  const samples = 4;
  const invSamples = 1 / (samples * samples);

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;

      for (let sy = 0; sy < samples; sy++) {
        for (let sx = 0; sx < samples; sx++) {
          const u = (x + (sx + 0.5) / samples) / size;
          const v = (y + (sy + 0.5) / samples) / size;
          const s = sampleIcon(u, v, size);
          // Premultiply while averaging to avoid dark fringes on transparent corners.
          r += s[0] * s[3];
          g += s[1] * s[3];
          b += s[2] * s[3];
          a += s[3];
        }
      }

      const avgA = a * invSamples;
      const offset = (y * size + x) * 4;
      if (avgA > 0) {
        rgba[offset] = Math.round(Math.max(0, Math.min(255, r / a)));
        rgba[offset + 1] = Math.round(Math.max(0, Math.min(255, g / a)));
        rgba[offset + 2] = Math.round(Math.max(0, Math.min(255, b / a)));
        rgba[offset + 3] = Math.round(Math.max(0, Math.min(255, avgA * 255)));
      }
    }
  }

  return encodePng(size, size, rgba);
}

function main() {
  const outDir = path.join(import.meta.dirname, '..', 'icons');
  fs.mkdirSync(outDir, { recursive: true });

  for (const size of SIZES) {
    const png = renderIcon(size);
    const outPath = path.join(outDir, `icon-${size}.png`);
    fs.writeFileSync(outPath, png);
    console.log(`Generated ${outPath} (${png.length} bytes)`);
  }
}

main();
