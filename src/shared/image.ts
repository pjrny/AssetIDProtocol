import jpeg from "jpeg-js";
import { decodePng, encodePng, isJpeg, isPng, looksLikeSvg, type RgbaImage } from "./png";

export type { RgbaImage };

export async function decodeImage(bytes: Uint8Array): Promise<RgbaImage> {
  if (looksLikeSvg(bytes)) throw new Error("svg");
  if (isPng(bytes)) return decodePng(bytes);
  if (isJpeg(bytes)) {
    const decoded = jpeg.decode(bytes, { useTArray: true, formatAsRGBA: true });
    return { width: decoded.width, height: decoded.height, data: decoded.data instanceof Uint8Array ? decoded.data : new Uint8Array(decoded.data) };
  }
  throw new Error("unsupported image");
}

export async function encodePngBytes(img: RgbaImage): Promise<Uint8Array> {
  return encodePng(img);
}

export function encodeJpeg(img: RgbaImage, quality: number): Uint8Array {
  const encoded = jpeg.encode({ data: img.data, width: img.width, height: img.height }, quality);
  return encoded.data instanceof Uint8Array ? encoded.data : new Uint8Array(encoded.data);
}

export function coverResize(src: RgbaImage, dw: number, dh: number): RgbaImage {
  const scale = Math.max(dw / src.width, dh / src.height);
  const sw = src.width * scale, sh = src.height * scale;
  const ox = (dw - sw) / 2, oy = (dh - sh) / 2;
  const out = new Uint8Array(dw * dh * 4);
  for (let y = 0; y < dh; y++) {
    const sy = (y - oy) / scale;
    const y0 = Math.max(0, Math.min(src.height - 1, Math.floor(sy)));
    const y1 = Math.max(0, Math.min(src.height - 1, y0 + 1));
    const fy = sy - Math.floor(sy);
    for (let x = 0; x < dw; x++) {
      const sx = (x - ox) / scale;
      const x0 = Math.max(0, Math.min(src.width - 1, Math.floor(sx)));
      const x1 = Math.max(0, Math.min(src.width - 1, x0 + 1));
      const fx = sx - Math.floor(sx);
      const p = (y * dw + x) * 4;
      for (let c = 0; c < 4; c++) {
        const v00 = src.data[(y0 * src.width + x0) * 4 + c]!;
        const v10 = src.data[(y0 * src.width + x1) * 4 + c]!;
        const v01 = src.data[(y1 * src.width + x0) * 4 + c]!;
        const v11 = src.data[(y1 * src.width + x1) * 4 + c]!;
        out[p + c] = Math.round(v00 * (1 - fx) * (1 - fy) + v10 * fx * (1 - fy) + v01 * (1 - fx) * fy + v11 * fx * fy);
      }
    }
  }
  return { width: dw, height: dh, data: out };
}

export function scaleImage(src: RgbaImage, dw: number, dh: number): RgbaImage {
  const out = new Uint8Array(dw * dh * 4);
  for (let y = 0; y < dh; y++) {
    const sy = ((y + 0.5) * src.height) / dh - 0.5;
    const y0 = Math.max(0, Math.min(src.height - 1, Math.floor(sy)));
    const y1 = Math.max(0, Math.min(src.height - 1, y0 + 1));
    const fy = sy - y0;
    for (let x = 0; x < dw; x++) {
      const sx = ((x + 0.5) * src.width) / dw - 0.5;
      const x0 = Math.max(0, Math.min(src.width - 1, Math.floor(sx)));
      const x1 = Math.max(0, Math.min(src.width - 1, x0 + 1));
      const fx = sx - x0;
      const p = (y * dw + x) * 4;
      for (let c = 0; c < 4; c++) {
        const v00 = src.data[(y0 * src.width + x0) * 4 + c]!;
        const v10 = src.data[(y0 * src.width + x1) * 4 + c]!;
        const v01 = src.data[(y1 * src.width + x0) * 4 + c]!;
        const v11 = src.data[(y1 * src.width + x1) * 4 + c]!;
        out[p + c] = Math.round(v00 * (1 - fx) * (1 - fy) + v10 * fx * (1 - fy) + v01 * (1 - fx) * fy + v11 * fx * fy);
      }
    }
  }
  return { width: dw, height: dh, data: out };
}

export function cropPercent(src: RgbaImage, pct: number): RgbaImage {
  const dx = Math.round(src.width * pct), dy = Math.round(src.height * pct);
  const w = src.width - dx, h = src.height - dy;
  const out = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    const srcOff = ((y + Math.floor(dy / 2)) * src.width + Math.floor(dx / 2)) * 4;
    out.set(src.data.subarray(srcOff, srcOff + w * 4), y * w * 4);
  }
  return { width: w, height: h, data: out };
}
