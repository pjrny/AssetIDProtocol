import qrcode from "qrcode-generator";
import { coverResize, decodeImage, type RgbaImage } from "../../../src/shared/image";
import { drawText, measureText } from "../../../src/shared/font";
import { DEFAULT_STRENGTH, embed, H, W } from "../../../src/shared/watermark/codec";
import { encodePng } from "../../../src/shared/png";

export const POSTER_W = W;
export const POSTER_H = H;

export type QrMode = "mylinks" | "claim" | "directory";

function fillRect(img: RgbaImage, x: number, y: number, w: number, h: number, rgb: [number, number, number], a = 255) {
  const x0 = Math.max(0, x), y0 = Math.max(0, y);
  const x1 = Math.min(img.width, x + w), y1 = Math.min(img.height, y + h);
  for (let yy = y0; yy < y1; yy++) for (let xx = x0; xx < x1; xx++) {
    const p = (yy * img.width + xx) * 4;
    if (a === 255) {
      img.data[p] = rgb[0]; img.data[p + 1] = rgb[1]; img.data[p + 2] = rgb[2]; img.data[p + 3] = 255;
    } else {
      const ia = a / 255;
      img.data[p] = Math.round(img.data[p]! * (1 - ia) + rgb[0] * ia);
      img.data[p + 1] = Math.round(img.data[p + 1]! * (1 - ia) + rgb[1] * ia);
      img.data[p + 2] = Math.round(img.data[p + 2]! * (1 - ia) + rgb[2] * ia);
    }
  }
}

function strokeRect(img: RgbaImage, x: number, y: number, w: number, h: number, rgb: [number, number, number], t: number) {
  fillRect(img, x, y, w, t, rgb);
  fillRect(img, x, y + h - t, w, t, rgb);
  fillRect(img, x, y, t, h, rgb);
  fillRect(img, x + w - t, y, t, h, rgb);
}

function drawQr(img: RgbaImage, url: string, x: number, y: number, size: number) {
  const qr = qrcode(0, "M");
  qr.addData(url);
  qr.make();
  const n = qr.getModuleCount();
  const cell = size / n;
  fillRect(img, x - 8, y - 8, size + 16, size + 36, [244, 239, 230]);
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
    if (!qr.isDark(r, c)) continue;
    fillRect(img, Math.round(x + c * cell), Math.round(y + r * cell), Math.ceil(cell), Math.ceil(cell), [12, 11, 10]);
  }
}

export async function renderPoster(opts: {
  photoBytes: Uint8Array;
  name: string;
  qrUrl: string;
  qrMode: QrMode;
  watermarkId: string;
}): Promise<{ png: Uint8Array; rgba: RgbaImage; clean: RgbaImage }> {
  const photo = await decodeImage(opts.photoBytes);
  const img = coverResize(photo, POSTER_W, POSTER_H);

  for (let y = POSTER_H - 520; y < POSTER_H; y++) {
    const t = (y - (POSTER_H - 520)) / 520;
    const a = t < 0.35 ? (t / 0.35) * 0.55 : 0.55 + ((t - 0.35) / 0.65) * 0.37;
    fillRect(img, 0, y, POSTER_W, 1, [12, 11, 10], Math.round(a * 255));
  }

  const inset = 36;
  // Thicker than the browser original so the double frame survives a print photo and can be rectified.
  strokeRect(img, inset, inset, POSTER_W - inset * 2, POSTER_H - inset * 2, [244, 239, 230], 4);
  strokeRect(img, inset + 8, inset + 8, POSTER_W - (inset + 8) * 2, POSTER_H - (inset + 8) * 2, [158, 42, 47], 3);

  drawText(img.data, POSTER_W, POSTER_H, "PATRONJOURNEY", inset + 16, inset + 18, 2, [244, 239, 230]);

  const left = inset + 16;
  drawText(img.data, POSTER_W, POSTER_H, "CONNECT", left, POSTER_H - 348, 10, [244, 239, 230]);
  drawText(img.data, POSTER_W, POSTER_H, "WITH ME", left, POSTER_H - 256, 10, [244, 239, 230]);
  const name = opts.name.slice(0, 40);
  let nameScale = 3;
  while (nameScale > 1 && measureText(name, nameScale) > 620) nameScale--;
  drawText(img.data, POSTER_W, POSTER_H, name, left, POSTER_H - 154, nameScale, [244, 239, 230]);

  const claimed = opts.qrMode === "mylinks";
  const qrSize = claimed ? 148 : 96;
  const qrX = POSTER_W - inset - 18 - qrSize;
  const qrY = POSTER_H - inset - 40 - qrSize;
  drawQr(img, opts.qrUrl, qrX, qrY, qrSize);
  const label = claimed ? "CONNECT" : "Claim this page";
  drawText(img.data, POSTER_W, POSTER_H, label, qrX + qrSize / 2, qrY + qrSize + 10, claimed ? 2 : 1, [12, 11, 10], "center");

  const clean: RgbaImage = { width: img.width, height: img.height, data: new Uint8Array(img.data) };
  const marked = embed(img, opts.watermarkId, { strength: DEFAULT_STRENGTH });
  const png = await encodePng(marked);
  return { png, rgba: marked, clean };
}
