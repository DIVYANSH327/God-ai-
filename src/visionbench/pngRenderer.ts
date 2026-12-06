import zlib from 'node:zlib';
import type { WarehouseObject, WarehouseSceneMetadata } from './types.ts';

type RgbaColor = readonly [number, number, number, number];

// Minimal 5x7 crisp bitmap pixel font (uppercase A-Z, digits 0-9, punctuation)
const FONT_5X7: Record<string, string[]> = {
  A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
  B: ['11110', '10001', '10001', '11110', '10001', '10001', '11110'],
  C: ['01111', '10000', '10000', '10000', '10000', '10000', '01111'],
  D: ['11110', '10001', '10001', '10001', '10001', '10001', '11110'],
  E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
  F: ['11111', '10000', '10000', '11110', '10000', '10000', '10000'],
  G: ['01111', '10000', '10000', '10111', '10001', '10001', '01110'],
  H: ['10001', '10001', '10001', '11111', '10001', '10001', '10001'],
  I: ['01110', '00100', '00100', '00100', '00100', '00100', '01110'],
  J: ['00111', '00010', '00010', '00010', '10010', '10010', '01100'],
  K: ['10001', '10010', '10100', '11000', '10100', '10010', '10001'],
  L: ['10000', '10000', '10000', '10000', '10000', '10000', '11111'],
  M: ['10001', '11011', '10101', '10101', '10001', '10001', '10001'],
  N: ['10001', '11001', '10101', '10011', '10001', '10001', '10001'],
  O: ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
  P: ['11110', '10001', '10001', '11110', '10000', '10000', '10000'],
  Q: ['01110', '10001', '10001', '10001', '10101', '10010', '01101'],
  R: ['11110', '10001', '10001', '11110', '10100', '10010', '10001'],
  S: ['01111', '10000', '10000', '01110', '00001', '00001', '11110'],
  T: ['11111', '00100', '00100', '00100', '00100', '00100', '00100'],
  U: ['10001', '10001', '10001', '10001', '10001', '10001', '01110'],
  V: ['10001', '10001', '10001', '10001', '10001', '01010', '00100'],
  W: ['10001', '10001', '10001', '10101', '10101', '11011', '10001'],
  X: ['10001', '10001', '01010', '00100', '01010', '10001', '10001'],
  Y: ['10001', '10001', '01010', '00100', '00100', '00100', '00100'],
  Z: ['11111', '00001', '00010', '00100', '01000', '10000', '11111'],
  '0': ['01110', '10011', '10101', '10101', '11001', '10001', '01110'],
  '1': ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  '2': ['01110', '10001', '00001', '00110', '01000', '10000', '11111'],
  '3': ['11110', '00001', '00001', '01110', '00001', '00001', '11110'],
  '4': ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  '5': ['11111', '10000', '11110', '00001', '00001', '10001', '01110'],
  '6': ['01110', '10000', '11110', '10001', '10001', '10001', '01110'],
  '7': ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  '8': ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
  '9': ['01110', '10001', '10001', '01111', '00001', '00010', '01100'],
  '-': ['00000', '00000', '00000', '11111', '00000', '00000', '00000'],
  ':': ['00000', '00100', '00100', '00000', '00100', '00100', '00000'],
  '.': ['00000', '00000', '00000', '00000', '00000', '00100', '00100'],
  '/': ['00001', '00010', '00010', '00100', '01000', '01000', '10000'],
  ' ': ['00000', '00000', '00000', '00000', '00000', '00000', '00000'],
};

class PixelCanvas {
  public readonly width: number;
  public readonly height: number;
  public readonly data: Uint8Array;

  constructor(width: number, height: number, bg: RgbaColor) {
    this.width = width;
    this.height = height;
    this.data = new Uint8Array(width * height * 4);
    this.fillRect(0, 0, width, height, bg);
  }

  public blendPixel(x: number, y: number, color: RgbaColor): void {
    const ix = Math.round(x);
    const iy = Math.round(y);
    if (ix < 0 || ix >= this.width || iy < 0 || iy >= this.height) return;
    const idx = (iy * this.width + ix) * 4;
    const alpha = color[3] / 255;
    if (alpha >= 0.999) {
      this.data[idx] = color[0];
      this.data[idx + 1] = color[1];
      this.data[idx + 2] = color[2];
      this.data[idx + 3] = 255;
    } else if (alpha > 0) {
      const inv = 1 - alpha;
      this.data[idx] = Math.round(color[0] * alpha + this.data[idx] * inv);
      this.data[idx + 1] = Math.round(color[1] * alpha + this.data[idx + 1] * inv);
      this.data[idx + 2] = Math.round(color[2] * alpha + this.data[idx + 2] * inv);
      this.data[idx + 3] = 255;
    }
  }

  public fillRect(x: number, y: number, w: number, h: number, color: RgbaColor): void {
    const x0 = Math.max(0, Math.floor(x));
    const y0 = Math.max(0, Math.floor(y));
    const x1 = Math.min(this.width, Math.ceil(x + w));
    const y1 = Math.min(this.height, Math.ceil(y + h));
    for (let py = y0; py < y1; py++) {
      for (let px = x0; px < x1; px++) {
        this.blendPixel(px, py, color);
      }
    }
  }

  public strokeRect(x: number, y: number, w: number, h: number, thickness: number, color: RgbaColor): void {
    this.fillRect(x, y, w, thickness, color);
    this.fillRect(x, y + h - thickness, w, thickness, color);
    this.fillRect(x, y, thickness, h, color);
    this.fillRect(x + w - thickness, y, thickness, h, color);
  }

  public fillCircle(cx: number, cy: number, radius: number, color: RgbaColor): void {
    const rSq = radius * radius;
    const x0 = Math.max(0, Math.floor(cx - radius));
    const y0 = Math.max(0, Math.floor(cy - radius));
    const x1 = Math.min(this.width - 1, Math.ceil(cx + radius));
    const y1 = Math.min(this.height - 1, Math.ceil(cy + radius));
    for (let py = y0; py <= y1; py++) {
      const dy = py - cy;
      for (let px = x0; px <= x1; px++) {
        const dx = px - cx;
        if (dx * dx + dy * dy <= rSq) {
          this.blendPixel(px, py, color);
        }
      }
    }
  }

  public strokeCircle(cx: number, cy: number, radius: number, thickness: number, color: RgbaColor): void {
    const outerSq = radius * radius;
    const innerR = Math.max(0, radius - thickness);
    const innerSq = innerR * innerR;
    const x0 = Math.max(0, Math.floor(cx - radius));
    const y0 = Math.max(0, Math.floor(cy - radius));
    const x1 = Math.min(this.width - 1, Math.ceil(cx + radius));
    const y1 = Math.min(this.height - 1, Math.ceil(cy + radius));
    for (let py = y0; py <= y1; py++) {
      const dy = py - cy;
      for (let px = x0; px <= x1; px++) {
        const dx = px - cx;
        const d2 = dx * dx + dy * dy;
        if (d2 <= outerSq && d2 >= innerSq) {
          this.blendPixel(px, py, color);
        }
      }
    }
  }

  public drawLine(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    thickness: number,
    color: RgbaColor,
    dashed = false
  ): void {
    const dx = x1 - x0;
    const dy = y1 - y0;
    const steps = Math.max(1, Math.ceil(Math.hypot(dx, dy)));
    const half = Math.max(0, Math.floor(thickness / 2));
    for (let i = 0; i <= steps; i++) {
      if (dashed && Math.floor(i / 6) % 2 === 1) continue;
      const t = i / steps;
      const px = Math.round(x0 + dx * t);
      const py = Math.round(y0 + dy * t);
      if (half === 0) {
        this.blendPixel(px, py, color);
      } else {
        this.fillRect(px - half, py - half, thickness, thickness, color);
      }
    }
  }

  public drawText(
    text: string,
    x: number,
    y: number,
    scale: number,
    color: RgbaColor,
    align: 'left' | 'center' = 'left'
  ): void {
    const upper = text.toUpperCase();
    const charW = 6 * scale;
    const totalW = upper.length * charW - scale;
    let cursorX = align === 'center' ? Math.round(x - totalW / 2) : Math.round(x);
    const startY = Math.round(y);

    for (const ch of upper) {
      const glyph = FONT_5X7[ch] ?? FONT_5X7[' '];
      for (let row = 0; row < 7; row++) {
        const line = glyph[row];
        for (let col = 0; col < 5; col++) {
          if (line[col] === '1') {
            this.fillRect(cursorX + col * scale, startY + row * scale, scale, scale, color);
          }
        }
      }
      cursorX += charW;
    }
  }
}

// Standard PNG CRC-32 table
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

export function encodeRgbaToPng(width: number, height: number, rgba: Uint8Array): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const stride = width * 4;
  const rawScanlines = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    rawScanlines[rowStart] = 0; // filter type 0 (None)
    rawScanlines.set(rgba.subarray(y * stride, (y + 1) * stride), rowStart + 1);
  }

  const compressed = zlib.deflateSync(rawScanlines, { level: 6 });

  return Buffer.concat([
    signature,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', compressed),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function drawSafetyZone(canvas: PixelCanvas, obj: WarehouseObject): void {
  const { xMin, yMin, width, height } = obj.bbox;
  // Translucent emerald floor marking
  canvas.fillRect(xMin, yMin, width, height, [16, 185, 129, 34]);
  // Diagonal subtle hatch stripes
  for (let offset = -height; offset < width; offset += 18) {
    const sx = Math.max(xMin, xMin + offset);
    const sy = Math.max(yMin, yMin - offset);
    const ex = Math.min(xMin + width, xMin + offset + height);
    const ey = Math.min(yMin + height, yMin + (ex - (xMin + offset)));
    if (ex > sx && ey > sy) {
      canvas.drawLine(sx, sy, ex, ey, 1, [52, 211, 153, 46]);
    }
  }
  canvas.strokeRect(xMin, yMin, width, height, 2, [52, 211, 153, 215]);
  // Label pill inside top-left corner of safety zone
  canvas.fillRect(xMin + 4, yMin + 4, 34, 15, [6, 78, 59, 230]);
  canvas.drawText(obj.id, xMin + 8, yMin + 8, 1, [167, 243, 208, 255]);
}

function drawShelf(canvas: PixelCanvas, obj: WarehouseObject): void {
  const { xMin, yMin, width, height } = obj.bbox;
  // Subtle drop shadow
  canvas.fillRect(xMin + 3, yMin + 3, width, height, [0, 0, 0, 110]);
  // Steel rack body
  canvas.fillRect(xMin, yMin, width, height, [51, 65, 85, 255]);
  canvas.strokeRect(xMin, yMin, width, height, 2, [148, 163, 184, 255]);
  // Shelving ribs
  if (width >= height) {
    for (let x = xMin + 14; x < xMin + width - 10; x += 16) {
      canvas.fillRect(x, yMin + 3, 2, height - 6, [100, 116, 139, 210]);
    }
  } else {
    for (let y = yMin + 14; y < yMin + height - 10; y += 16) {
      canvas.fillRect(xMin + 3, y, width - 6, 2, [100, 116, 139, 210]);
    }
  }
  canvas.fillRect(obj.center.x - 14, obj.center.y - 8, 28, 16, [15, 23, 42, 235]);
  canvas.drawText(obj.id, obj.center.x, obj.center.y - 4, 1, [226, 232, 240, 255], 'center');
}

function drawBox(canvas: PixelCanvas, obj: WarehouseObject): void {
  const { xMin, yMin, width, height } = obj.bbox;
  canvas.fillRect(xMin + 3, yMin + 3, width, height, [0, 0, 0, 110]);
  // Cardboard amber crate
  canvas.fillRect(xMin, yMin, width, height, [217, 119, 6, 255]);
  canvas.fillRect(xMin + 3, yMin + 3, width - 6, height - 6, [245, 158, 11, 255]);
  // Packing tape strip across center
  canvas.fillRect(xMin + 2, obj.center.y - 2, width - 4, 4, [180, 83, 9, 175]);
  canvas.strokeRect(xMin, yMin, width, height, 2, [254, 243, 199, 240]);
  // Label badge
  canvas.fillRect(obj.center.x - 12, obj.center.y - 7, 24, 14, [69, 26, 3, 235]);
  canvas.drawText(obj.id, obj.center.x, obj.center.y - 3, 1, [254, 243, 199, 255], 'center');
}

function drawBarrier(canvas: PixelCanvas, obj: WarehouseObject): void {
  const { xMin, yMin, width, height } = obj.bbox;
  canvas.fillRect(xMin + 2, yMin + 2, width, height, [0, 0, 0, 120]);
  // Yellow-and-black industrial hazard stripes
  for (let py = yMin; py < yMin + height; py++) {
    for (let px = xMin; px < xMin + width; px++) {
      const band = Math.floor((px + py) / 8) % 2;
      const color: RgbaColor = band === 0 ? [250, 204, 21, 255] : [24, 24, 27, 255];
      canvas.blendPixel(px, py, color);
    }
  }
  canvas.strokeRect(xMin, yMin, width, height, 2, [254, 240, 138, 255]);
  canvas.fillRect(obj.center.x - 16, obj.center.y - 7, 32, 14, [9, 9, 11, 240]);
  canvas.drawText(obj.id, obj.center.x, obj.center.y - 3, 1, [253, 224, 71, 255], 'center');
}

function drawObstacle(canvas: PixelCanvas, obj: WarehouseObject): void {
  const { xMin, yMin, width, height } = obj.bbox;
  const radius = Math.floor(Math.min(width, height) / 2);
  canvas.fillCircle(obj.center.x + 2, obj.center.y + 2, radius, [0, 0, 0, 120]);
  // High-contrast crimson hazard spill/cone
  canvas.fillCircle(obj.center.x, obj.center.y, radius, [220, 38, 38, 255]);
  canvas.strokeCircle(obj.center.x, obj.center.y, radius, 2, [254, 202, 202, 255]);
  // Crossed hazard X
  canvas.drawLine(xMin + 7, yMin + 7, xMin + width - 7, yMin + height - 7, 2, [254, 226, 226, 175]);
  canvas.drawLine(xMin + width - 7, yMin + 7, xMin + 7, yMin + height - 7, 2, [254, 226, 226, 175]);
  canvas.fillRect(obj.center.x - 16, obj.center.y - 7, 32, 14, [69, 10, 10, 240]);
  canvas.drawText(obj.id, obj.center.x, obj.center.y - 3, 1, [254, 226, 226, 255], 'center');
}

function drawMobileRobot(canvas: PixelCanvas, obj: WarehouseObject): void {
  const radius = Math.floor(Math.min(obj.size.width, obj.size.height) / 2);
  // Shadow
  canvas.fillCircle(obj.center.x + 3, obj.center.y + 3, radius, [0, 0, 0, 125]);
  // Outer cyan lidar ring
  canvas.fillCircle(obj.center.x, obj.center.y, radius, [14, 165, 233, 255]);
  canvas.strokeCircle(obj.center.x, obj.center.y, radius, 3, [186, 230, 253, 255]);
  // Inner robot chassis
  canvas.fillCircle(obj.center.x, obj.center.y, Math.max(8, radius - 6), [12, 74, 110, 255]);
  // Heading indicator dot
  const rad = ((obj.headingDeg ?? 0) * Math.PI) / 180;
  const hx = obj.center.x + Math.cos(rad) * (radius - 4);
  const hy = obj.center.y + Math.sin(rad) * (radius - 4);
  canvas.fillCircle(hx, hy, 3, [255, 255, 255, 255]);
  // Crisp white ID label
  canvas.drawText(obj.id, obj.center.x, obj.center.y - 3, 1, [240, 249, 255, 255], 'center');
}

function drawTargetObject(canvas: PixelCanvas, obj: WarehouseObject): void {
  const radius = Math.floor(Math.min(obj.size.width, obj.size.height) / 2);
  canvas.fillCircle(obj.center.x + 2, obj.center.y + 2, radius, [0, 0, 0, 120]);
  // High-visibility magenta bullseye beacon
  canvas.fillCircle(obj.center.x, obj.center.y, radius, [192, 38, 211, 255]);
  canvas.strokeCircle(obj.center.x, obj.center.y, radius, 2, [245, 208, 254, 255]);
  canvas.strokeCircle(obj.center.x, obj.center.y, Math.max(6, radius - 6), 2, [255, 255, 255, 220]);
  canvas.fillRect(obj.center.x - 11, obj.center.y - 7, 22, 14, [74, 4, 78, 240]);
  canvas.drawText(obj.id, obj.center.x, obj.center.y - 3, 1, [250, 232, 255, 255], 'center');
}

/**
 * Deterministically renders any WarehouseSceneMetadata into a crisp, standards-compliant PNG buffer.
 * Zero external graphics dependencies — 100% pure TypeScript + node:zlib.
 */
export function renderWarehouseScenePng(scene: WarehouseSceneMetadata): Buffer {
  const { width, height } = scene;
  const canvas = new PixelCanvas(width, height, [14, 19, 28, 255]);

  // 1. Warehouse floor tiles & 1-meter (40px) reference grid
  for (let x = 0; x < width; x += scene.pixelsPerMeter) {
    const isCenter = x === Math.floor(width / 2);
    canvas.drawLine(
      x,
      36,
      x,
      height - 44,
      1,
      isCenter ? [71, 85, 105, 120] : [30, 41, 59, 130],
      isCenter
    );
  }
  for (let y = 40; y < height - 44; y += scene.pixelsPerMeter) {
    const isCenter = y === Math.floor(height / 2);
    canvas.drawLine(
      0,
      y,
      width,
      y,
      1,
      isCenter ? [71, 85, 105, 120] : [30, 41, 59, 130],
      isCenter
    );
  }

  // Subtle warehouse floor border
  canvas.strokeRect(20, 38, width - 40, height - 86, 2, [51, 65, 85, 200]);

  // Subtle quadrant labels in corners for crisp spatial grounding
  const quadColor: RgbaColor = [100, 116, 139, 170];
  canvas.drawText('TOP-LEFT', 28, 44, 1, quadColor);
  canvas.drawText('TOP-RIGHT', width - 86, 44, 1, quadColor);
  canvas.drawText('BOTTOM-LEFT', 28, height - 60, 1, quadColor);
  canvas.drawText('BOTTOM-RIGHT', width - 104, height - 60, 1, quadColor);

  // 2. Top Header Strip inside PNG (includes explicit 1m grid scale for visual distance estimation)
  canvas.fillRect(0, 0, width, 34, [9, 12, 18, 255]);
  canvas.fillRect(0, 34, width, 1, [51, 65, 85, 220]);
  canvas.drawText(
    `GOD-X VISIONBENCH PRO  ${scene.sceneId.toUpperCase()}  SEED:${scene.seed}  ${scene.difficulty.toUpperCase()}  GRID:1M/${scene.pixelsPerMeter}PX`,
    16,
    13,
    1,
    [203, 213, 225, 255]
  );

  // Visual 2-meter scale bar in top-right header for direct metric calibration
  const scaleBarW = scene.pixelsPerMeter * 2;
  const scaleBarX = width - scaleBarW - 18;
  canvas.fillRect(scaleBarX, 19, scaleBarW, 4, [56, 189, 248, 255]);
  canvas.fillRect(scaleBarX, 15, 2, 10, [186, 230, 253, 255]);
  canvas.fillRect(scaleBarX + scene.pixelsPerMeter, 17, 2, 6, [186, 230, 253, 220]);
  canvas.fillRect(scaleBarX + scaleBarW - 2, 15, 2, 10, [186, 230, 253, 255]);
  canvas.drawText('2M SCALE', scaleBarX + Math.floor(scaleBarW / 2), 6, 1, [125, 211, 252, 255], 'center');

  // 3. Draw Safety Zones (floor layer first)
  for (const obj of scene.objects) {
    if (obj.type === 'safety_zone') drawSafetyZone(canvas, obj);
  }

  // 4. Draw Solid Warehouse Objects in deterministic layer order
  const layerOrder: Array<WarehouseObject['type']> = [
    'shelf',
    'box',
    'barrier',
    'obstacle',
    'target_object',
    'mobile_robot',
  ];
  for (const type of layerOrder) {
    for (const obj of scene.objects) {
      if (obj.type !== type) continue;
      if (type === 'shelf') drawShelf(canvas, obj);
      else if (type === 'box') drawBox(canvas, obj);
      else if (type === 'barrier') drawBarrier(canvas, obj);
      else if (type === 'obstacle') drawObstacle(canvas, obj);
      else if (type === 'target_object') drawTargetObject(canvas, obj);
      else if (type === 'mobile_robot') drawMobileRobot(canvas, obj);
    }
  }

  // 5. Bottom Legend Bar (clean visual key so both humans and vision models identify classes accurately)
  const legendY = height - 42;
  canvas.fillRect(0, legendY, width, 42, [9, 12, 18, 255]);
  canvas.fillRect(0, legendY, width, 1, [51, 65, 85, 220]);

  const legendItems: Array<{ label: string; color: RgbaColor }> = [
    { label: 'R:ROBOT', color: [14, 165, 233, 255] },
    { label: 'T:TARGET', color: [192, 38, 211, 255] },
    { label: 'B:BOX', color: [245, 158, 11, 255] },
    { label: 'S:SHELF', color: [100, 116, 139, 255] },
    { label: 'BR:BARRIER', color: [250, 204, 21, 255] },
    { label: 'OB:OBSTACLE', color: [220, 38, 38, 255] },
    { label: 'SZ:SAFEZONE', color: [16, 185, 129, 255] },
  ];

  let lx = 16;
  for (const item of legendItems) {
    canvas.fillRect(lx, legendY + 15, 10, 10, item.color);
    canvas.drawText(item.label, lx + 14, legendY + 17, 1, [203, 213, 225, 255]);
    lx += item.label.length * 6 + 30;
  }

  return encodeRgbaToPng(width, height, canvas.data);
}
