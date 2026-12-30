/**
 * Frame-based perspective rectification.
 * The poster draws a cream outer frame at inset 36 and a red inner frame at inset 44.
 * Detect those edges, recover the quad, and warp back to 1080x1440.
 */

import { H, W, type Img } from "./codec";

type Pt = { x: number; y: number };

function lumAt(img: Img, x: number, y: number): number {
  const xi = Math.max(0, Math.min(img.width - 1, x | 0));
  const yi = Math.max(0, Math.min(img.height - 1, y | 0));
  const p = (yi * img.width + xi) * 4;
  return 0.299 * img.data[p]! + 0.587 * img.data[p + 1]! + 0.114 * img.data[p + 2]!;
}

function rgbAt(img: Img, x: number, y: number): [number, number, number] {
  const xi = Math.max(0, Math.min(img.width - 1, x | 0));
  const yi = Math.max(0, Math.min(img.height - 1, y | 0));
  const p = (yi * img.width + xi) * 4;
  return [img.data[p]!, img.data[p + 1]!, img.data[p + 2]!];
}

function isCream(r: number, g: number, b: number): boolean {
  return Math.min(r, g, b) > 165 && Math.max(r, g, b) - Math.min(r, g, b) < 45;
}
function isRed(r: number, g: number, b: number): boolean {
  return r > 120 && g < 70 && b < 75 && r > g + 70 && r > b + 70;
}

function isFramePixel(img: Img, x: number, y: number): boolean {
  const [r, g, b] = rgbAt(img, x, y);
  return isCream(r, g, b) || isRed(r, g, b);
}

function hasNearbyRed(img: Img, x: number, y: number, dx: number, dy: number): boolean {
  for (let i = 1; i <= 16; i++) {
    const [r, g, b] = rgbAt(img, x + dx * i, y + dy * i);
    if (isRed(r, g, b)) return true;
  }
  return false;
}

/** Scan from each side for the first strong frame response; fit a line per side. */
function findSide(img: Img, side: "top" | "bottom" | "left" | "right"): Pt[] {
  const pts: Pt[] = [];
  const steps = 48;
  if (side === "top" || side === "bottom") {
    for (let i = 1; i < steps; i++) {
      const x = Math.round((i / steps) * (img.width - 1));
      if (side === "top") {
        for (let y = 0; y < img.height * 0.35; y++) {
          if (isFramePixel(img, x, y) && lumAt(img, x, y) > 80 && hasNearbyRed(img, x, y, 0, 1)) { pts.push({ x, y }); break; }
        }
      } else {
        for (let y = img.height - 1; y > img.height * 0.65; y--) {
          if (isFramePixel(img, x, y) && lumAt(img, x, y) > 80 && hasNearbyRed(img, x, y, 0, -1)) { pts.push({ x, y }); break; }
        }
      }
    }
  } else {
    for (let i = 1; i < steps; i++) {
      const y = Math.round((i / steps) * (img.height - 1));
      if (side === "left") {
        for (let x = 0; x < img.width * 0.35; x++) {
          if (isFramePixel(img, x, y) && lumAt(img, x, y) > 80 && hasNearbyRed(img, x, y, 1, 0)) { pts.push({ x, y }); break; }
        }
      } else {
        for (let x = img.width - 1; x > img.width * 0.65; x--) {
          if (isFramePixel(img, x, y) && lumAt(img, x, y) > 80 && hasNearbyRed(img, x, y, -1, 0)) { pts.push({ x, y }); break; }
        }
      }
    }
  }
  return pts;
}

function fitLine(pts: Pt[], vertical: boolean): { a: number; b: number } | null {
  if (pts.length < 6) return null;
  const fit = (use: Pt[]) => {
    let sx = 0, sy = 0, sxx = 0, sxy = 0;
    const n = use.length;
    for (const p of use) {
      const x = vertical ? p.y : p.x;
      const y = vertical ? p.x : p.y;
      sx += x; sy += y; sxx += x * x; sxy += x * y;
    }
    const den = n * sxx - sx * sx;
    if (Math.abs(den) < 1e-6) return { a: sy / n, b: 0 };
    const b = (n * sxy - sx * sy) / den;
    const a = (sy - b * sx) / n;
    return { a, b };
  };
  let line = fit(pts);
  const kept = pts.filter((p) => {
    const pred = vertical ? line.a + line.b * p.y : line.a + line.b * p.x;
    const got = vertical ? p.x : p.y;
    return Math.abs(pred - got) < 8;
  });
  if (kept.length >= 6) line = fit(kept);
  return line;
}

function intersect(h: { a: number; b: number }, v: { a: number; b: number }): Pt {
  // y = h.a + h.b x ; x = v.a + v.b y
  const y = (h.a + h.b * v.a) / (1 - h.b * v.b);
  const x = v.a + v.b * y;
  return { x, y };
}

function solveHomography(src: Pt[], dst: Pt[]): number[] | null {
  // 8x8 DLT
  const A: number[][] = [];
  for (let i = 0; i < 4; i++) {
    const { x, y } = src[i]!, u = dst[i]!.x, v = dst[i]!.y;
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y, u]);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y, v]);
  }
  const n = 8;
  for (let col = 0; col < n; col++) {
    let piv = col;
    for (let r = col + 1; r < n; r++) if (Math.abs(A[r]![col]!) > Math.abs(A[piv]![col]!)) piv = r;
    if (Math.abs(A[piv]![col]!) < 1e-9) return null;
    if (piv !== col) { const t = A[col]!; A[col] = A[piv]!; A[piv] = t; }
    const div = A[col]![col]!;
    for (let j = col; j <= n; j++) A[col]![j]! /= div;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const f = A[r]![col]!;
      for (let j = col; j <= n; j++) A[r]![j]! -= f * A[col]![j]!;
    }
  }
  const h = A.map((row) => row[n]!);
  h.push(1);
  return h;
}

function applyH(h: number[], x: number, y: number): Pt {
  const w = h[6]! * x + h[7]! * y + h[8]!;
  return { x: (h[0]! * x + h[1]! * y + h[2]!) / w, y: (h[3]! * x + h[4]! * y + h[5]!) / w };
}

function sample(img: Img, x: number, y: number): [number, number, number, number] {
  const x0 = Math.floor(x), y0 = Math.floor(y);
  const x1 = x0 + 1, y1 = y0 + 1;
  const fx = x - x0, fy = y - y0;
  const get = (xx: number, yy: number, c: number) => {
    const xi = Math.max(0, Math.min(img.width - 1, xx));
    const yi = Math.max(0, Math.min(img.height - 1, yy));
    return img.data[(yi * img.width + xi) * 4 + c]!;
  };
  const out: [number, number, number, number] = [0, 0, 0, 255];
  for (let c = 0; c < 4; c++) {
    out[c] = Math.round(
      get(x0, y0, c) * (1 - fx) * (1 - fy) + get(x1, y0, c) * fx * (1 - fy) +
      get(x0, y1, c) * (1 - fx) * fy + get(x1, y1, c) * fx * fy,
    );
  }
  return out;
}

export function detectPosterQuad(img: Img): Pt[] | null {
  const top = fitLine(findSide(img, "top"), false);
  const bottom = fitLine(findSide(img, "bottom"), false);
  const left = fitLine(findSide(img, "left"), true);
  const right = fitLine(findSide(img, "right"), true);
  if (!top || !bottom || !left || !right) return null;
  const tl = intersect(top, left), tr = intersect(top, right), br = intersect(bottom, right), bl = intersect(bottom, left);
  const quad = [tl, tr, br, bl];
  for (const p of quad) {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) return null;
    if (p.x < -img.width * 0.1 || p.y < -img.height * 0.1 || p.x > img.width * 1.1 || p.y > img.height * 1.1) return null;
  }
  return quad;
}

/** Warp the detected poster frame to a canonical 1080x1440 image. Returns null if the frame is not found. */
export function rectifyPoster(img: Img): Img | null {
  const quad = detectPosterQuad(img);
  if (!quad) return null;
  const inset = 36;
  const dst: Pt[] = [
    { x: inset, y: inset },
    { x: W - inset, y: inset },
    { x: W - inset, y: H - inset },
    { x: inset, y: H - inset },
  ];
  const h = solveHomography(dst, quad); // dest -> source
  if (!h) return null;
  const out = new Uint8Array(W * H * 4);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const s = applyH(h, x, y);
    const rgba = sample(img, s.x, s.y);
    const p = (y * W + x) * 4;
    out[p] = rgba[0]; out[p + 1] = rgba[1]; out[p + 2] = rgba[2]; out[p + 3] = 255;
  }
  return { width: W, height: H, data: out };
}

/** Apply a synthetic perspective so harness print-photo tests have a known warp. */
export function warpPerspective(img: Img, corners: Pt[], outW: number, outH: number): Img {
  const src: Pt[] = [
    { x: 0, y: 0 }, { x: img.width - 1, y: 0 }, { x: img.width - 1, y: img.height - 1 }, { x: 0, y: img.height - 1 },
  ];
  const h = solveHomography(corners, src);
  const out = new Uint8Array(outW * outH * 4);
  out.fill(30);
  if (!h) return { width: outW, height: outH, data: out };
  // Inverse: for each dest pixel, if inside quad, sample source. Easier: iterate dest via forward? Use dest->src homography.
  const inv = solveHomography(
    [{ x: 0, y: 0 }, { x: outW - 1, y: 0 }, { x: outW - 1, y: outH - 1 }, { x: 0, y: outH - 1 }],
    src,
  );
  void inv;
  const destToSrc = solveHomography(corners, src);
  if (!destToSrc) return { width: outW, height: outH, data: out };
  // Rasterize by inverse mapping from output canvas: we need output pixel -> source.
  // Build homography from output corners (the warped quad placed on the canvas) to source.
  const Hmap = solveHomography(corners, src);
  if (!Hmap) return { width: outW, height: outH, data: out };
  for (let y = 0; y < outH; y++) for (let x = 0; x < outW; x++) {
    const s = applyH(Hmap, x, y);
    if (s.x < 0 || s.y < 0 || s.x >= img.width - 1 || s.y >= img.height - 1) continue;
    const rgba = sample(img, s.x, s.y);
    const p = (y * outW + x) * 4;
    out[p] = rgba[0]; out[p + 1] = rgba[1]; out[p + 2] = rgba[2]; out[p + 3] = 255;
  }
  return { width: outW, height: outH, data: out };
}
