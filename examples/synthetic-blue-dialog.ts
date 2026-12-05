/**
 * Builds a small synthetic dialog screenshot as a PNG, with no image library.
 * Used by `examples/grok-vision-reasoner.ts` so the demo needs no fixture files.
 */
import { deflateSync } from "node:zlib";

export function renderSyntheticDialogPng(width: number, height: number): Buffer {
  const pixels = Buffer.alloc(width * height * 4);
  const put = (x: number, y: number, r: number, g: number, b: number): void => {
    if (x < 0 || y < 0 || x >= width || y >= height) return;
    const offset = (y * width + x) * 4;
    pixels[offset] = r;
    pixels[offset + 1] = g;
    pixels[offset + 2] = b;
    pixels[offset + 3] = 255;
  };

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) put(x, y, 38, 42, 52);
  }
  for (let y = 60; y < 300; y += 1) {
    for (let x = 40; x < 440; x += 1) put(x, y, 236, 240, 247);
  }
  drawCircle(put, 240, 186, 58, [47, 107, 255]);
  drawCircle(put, 360, 186, 26, [180, 186, 199]);
  return encodePng(width, height, pixels);
}

type PutPixel = (x: number, y: number, r: number, g: number, b: number) => void;

function drawCircle(put: PutPixel, cx: number, cy: number, radius: number, colour: readonly [number, number, number]): void {
  for (let y = Math.floor(cy - radius - 1); y <= Math.ceil(cy + radius + 1); y += 1) {
    for (let x = Math.floor(cx - radius - 1); x <= Math.ceil(cx + radius + 1); x += 1) {
      const distance = Math.hypot(x - cx, y - cy);
      const alpha = Math.max(0, Math.min(1, radius - distance + 0.5));
      if (alpha === 0) continue;
      // Blend against the panel colour the circles sit on.
      put(
        x,
        y,
        Math.round(236 * (1 - alpha) + colour[0] * alpha),
        Math.round(240 * (1 - alpha) + colour[1] * alpha),
        Math.round(247 * (1 - alpha) + colour[2] * alpha),
      );
    }
  }
}

function encodePng(width: number, height: number, pixels: Buffer): Buffer {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (width * 4 + 1)] = 0;
    pixels.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }

  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 6; // colour type: RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const typeBytes = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])));
  return Buffer.concat([length, typeBytes, data, crc]);
}

const crcTable = ((): Uint32Array => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let value = n;
    for (let bit = 0; bit < 8; bit += 1) value = (value & 1) === 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    table[n] = value >>> 0;
  }
  return table;
})();

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) crc = (crcTable[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
