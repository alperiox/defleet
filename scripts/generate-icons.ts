import zlib from "node:zlib";
import fs from "node:fs";
import path from "node:path";

function crc32(buf: Buffer): number {
  let table = new Int32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    table[i] = c;
  }
  let crc = -1;
  for (let i = 0; i < buf.length; i++) crc = table[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ -1) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function createFleetIconPng(width: number, height: number, maskable = false): Buffer {
  const rowLen = 1 + width * 4;
  const raw = Buffer.alloc(rowLen * height);

  const cx = width / 2;
  const cy = height / 2;
  const radius = maskable ? width * 0.48 : width * 0.45;
  const innerRadius = width * (maskable ? 0.32 : 0.38);

  for (let y = 0; y < height; y++) {
    const rowOffset = y * rowLen;
    raw[rowOffset] = 0; // Filter: none
    for (let x = 0; x < width; x++) {
      const px = rowOffset + 1 + x * 4;
      const dx = x - cx;
      const dy = y - cy;
      const dist = Math.sqrt(dx * dx + dy * dy);

      // Background base: Slate-950 #020617 (2, 6, 23)
      let r = 2, g = 6, b = 23, a = 255;

      // Outer squircle or circular emblem
      const cornerRadius = width * 0.22;
      const qx = Math.max(0, Math.abs(dx) - (width * 0.44 - cornerRadius));
      const qy = Math.max(0, Math.abs(dy) - (height * 0.44 - cornerRadius));
      const roundDist = Math.sqrt(qx * qx + qy * qy);

      if (roundDist <= cornerRadius) {
        // Inside emblem card: Dark blue gradient from #0f172a to #1e293b
        const grad = (y / height);
        r = Math.floor(15 + grad * 15);
        g = Math.floor(23 + grad * 18);
        b = Math.floor(42 + grad * 17);

        // Stylized chevron / fleet beacon in center
        // Triangle/chevron pointing up:
        // Peak at (cx, cy - innerRadius * 0.6)
        // Wings at (cx - innerRadius * 0.7, cy + innerRadius * 0.6) and (cx + innerRadius * 0.7, cy + innerRadius * 0.6)
        // Inner notch at (cx, cy + innerRadius * 0.25)
        const py = y - (cy - innerRadius * 0.1);
        const pxRel = Math.abs(dx);
        const slopeY = py * 0.8;

        const inOuterTriangle = py >= -innerRadius * 0.6 && py <= innerRadius * 0.65 && pxRel <= (py + innerRadius * 0.6) * 0.65;
        const inInnerNotch = py >= innerRadius * 0.15 && pxRel <= (py - innerRadius * 0.15) * 0.7;

        if (inOuterTriangle && !inInnerNotch) {
          // Vibrant cyan / indigo gradient: #38bdf8 (56, 189, 248) to #818cf8 (129, 140, 248)
          const f = (py + innerRadius * 0.6) / (innerRadius * 1.25);
          r = Math.floor(56 + f * (129 - 56));
          g = Math.floor(189 - f * (189 - 140));
          b = 248;
        } else if (dist < innerRadius * 0.18) {
          // Central beacon core pulse #38bdf8
          r = 56; g = 189; b = 248;
        }
      } else {
        // Outside rounded icon card: transparent if not maskable, or navy if maskable
        if (!maskable) {
          r = 0; g = 0; b = 0; a = 0;
        }
      }

      raw[px] = r;
      raw[px + 1] = g;
      raw[px + 2] = b;
      raw[px + 3] = a;
    }
  }

  const deflated = zlib.deflateSync(raw);

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflated),
    chunk("IEND", Buffer.alloc(0))
  ]);
}

const uiDir = path.resolve(import.meta.dir, "../ui");
fs.writeFileSync(path.join(uiDir, "icon-192.png"), createFleetIconPng(192, 192, false));
fs.writeFileSync(path.join(uiDir, "icon-512.png"), createFleetIconPng(512, 512, false));
fs.writeFileSync(path.join(uiDir, "icon-maskable.png"), createFleetIconPng(512, 512, true));
fs.writeFileSync(path.join(uiDir, "apple-touch-icon.png"), createFleetIconPng(192, 192, false));

console.log("Icons generated successfully in", uiDir);
