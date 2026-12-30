/**
 * Blind DCT watermark for 1080x1440 posters.
 * Payload: 80-bit watermarkId + RS(18,10) + CRC32 of the id.
 * Decode requires ECC success, CRC32, tile majority, and a confidence floor.
 * A random unmarked image must not produce a positive id.
 */

import { crc32Bytes, rsDecode, rsEncode, RS_NSYM } from "./ecc";

export const W = 1080, H = 1440;
const BS = 8;
const BW = W / BS, BH = H / BS; // 135 x 180
const TW = 15, TH = 18; // 270 slots; 9 x 10 = 90 tiles
const SLOTS = TW * TH;
const TILES_X = BW / TW, TILES_Y = BH / TH;

export type Img = { width: number; height: number; data: Uint8Array };

export function hexToBytes(hex: string): Uint8Array {
  if (!/^[0-9a-f]{20}$/.test(hex)) throw new Error("watermarkId must be 20 lowercase hex");
  const out = new Uint8Array(10);
  for (let i = 0; i < 10; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}
export function bytesToHex(b: Uint8Array): string {
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

const ID_BYTES = 10;
const RS_BYTES = ID_BYTES + RS_NSYM; // 18
const CRC_BYTES = 4;
const PAYLOAD_BYTES = RS_BYTES + CRC_BYTES; // 22
export const PAYLOAD_BITS = PAYLOAD_BYTES * 8; // 176

function bytesToBits(b: Uint8Array): number[] {
  const bits: number[] = [];
  for (const v of b) for (let i = 7; i >= 0; i--) bits.push((v >> i) & 1);
  return bits;
}
function bitsToBytes(bits: number[]): Uint8Array {
  const out = new Uint8Array(Math.ceil(bits.length / 8));
  for (let i = 0; i < bits.length; i++) out[i >> 3]! |= bits[i]! << (7 - (i & 7));
  return out;
}

export function payloadBits(hex: string): number[] {
  const id = hexToBytes(hex);
  const rs = rsEncode(id);
  const crc = crc32Bytes(id);
  const all = new Uint8Array(PAYLOAD_BYTES);
  all.set(rs, 0);
  all[18] = (crc >>> 24) & 255;
  all[19] = (crc >>> 16) & 255;
  all[20] = (crc >>> 8) & 255;
  all[21] = crc & 255;
  return bytesToBits(all);
}

function slotMap(): number[] {
  const idx = Array.from({ length: SLOTS }, (_, i) => i);
  let s = 0x9e3779b9;
  const rnd = () => {
    s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0;
    return s / 4294967296;
  };
  for (let i = SLOTS - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [idx[i], idx[j]] = [idx[j]!, idx[i]!];
  }
  return idx.map((_, slot) => idx[slot]! % PAYLOAD_BITS);
}
const SLOT_BIT = slotMap();

const COS = new Float64Array(64);
for (let u = 0; u < 8; u++) for (let x = 0; x < 8; x++) COS[u * 8 + x] = Math.cos(((2 * x + 1) * u * Math.PI) / 16);
const CU = (u: number) => (u === 0 ? Math.SQRT1_2 : 1);

export function fdct(b: Float64Array, out: Float64Array) {
  const tmp = new Float64Array(64);
  for (let y = 0; y < 8; y++) for (let u = 0; u < 8; u++) {
    let s = 0;
    for (let x = 0; x < 8; x++) s += b[y * 8 + x]! * COS[u * 8 + x]!;
    tmp[y * 8 + u] = 0.5 * CU(u) * s;
  }
  for (let u = 0; u < 8; u++) for (let v = 0; v < 8; v++) {
    let s = 0;
    for (let y = 0; y < 8; y++) s += tmp[y * 8 + u]! * COS[v * 8 + y]!;
    out[v * 8 + u] = 0.5 * CU(v) * s;
  }
}
export function idct(c: Float64Array, out: Float64Array) {
  const tmp = new Float64Array(64);
  for (let y = 0; y < 8; y++) for (let u = 0; u < 8; u++) {
    let s = 0;
    for (let v = 0; v < 8; v++) s += CU(v) * c[v * 8 + u]! * COS[v * 8 + y]!;
    tmp[y * 8 + u] = 0.5 * s;
  }
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) {
    let s = 0;
    for (let u = 0; u < 8; u++) s += CU(u) * tmp[y * 8 + u]! * COS[u * 8 + x]!;
    out[y * 8 + x] = 0.5 * s;
  }
}

const PAIRS: [number, number, number, number][] = [
  [1, 2, 2, 1],
  [2, 2, 1, 3],
  [3, 1, 0, 3],
];

function luminance(img: Img): Float64Array {
  const y = new Float64Array(img.width * img.height);
  for (let i = 0, p = 0; i < y.length; i++, p += 4) {
    y[i] = 0.299 * img.data[p]! + 0.587 * img.data[p + 1]! + 0.114 * img.data[p + 2]!;
  }
  return y;
}

export type EmbedOpts = { strength: number };

export function embed(img: Img, hex: string, opts: EmbedOpts): Img {
  if (img.width !== W || img.height !== H) throw new Error("expected 1080x1440");
  const bits = payloadBits(hex);
  const Y = luminance(img);
  const out: Img = { width: W, height: H, data: new Uint8Array(img.data) };
  const blk = new Float64Array(64), co = new Float64Array(64), sp = new Float64Array(64);
  const k = opts.strength;
  for (let by = 0; by < BH; by++) for (let bx = 0; bx < BW; bx++) {
    const slot = (by % TH) * TW + (bx % TW);
    const bit = bits[SLOT_BIT[slot]!]!;
    for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) blk[y * 8 + x] = Y[(by * 8 + y) * W + bx * 8 + x]!;
    fdct(blk, co);
    for (const [u1, v1, u2, v2] of PAIRS) {
      const i1 = v1 * 8 + u1, i2 = v2 * 8 + u2;
      let a = co[i1]!, b = co[i2]!;
      const d = bit ? a - b : b - a;
      if (d < k) {
        const m = (a + b) / 2;
        const half = k / 2;
        if (bit) { a = m + half; b = m - half; } else { a = m - half; b = m + half; }
        co[i1] = a; co[i2] = b;
      }
    }
    idct(co, sp);
    for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) {
      const diff = sp[y * 8 + x]! - blk[y * 8 + x]!;
      const p = ((by * 8 + y) * W + bx * 8 + x) * 4;
      for (let c = 0; c < 3; c++) {
        const v = Math.round(img.data[p + c]! + diff);
        out.data[p + c] = v < 0 ? 0 : v > 255 ? 255 : v;
      }
    }
  }
  return out;
}

export type ExtractResult = {
  ok: boolean;
  hex: string | null;
  confidence: number;
  tileAgreement: number;
  offset: [number, number];
  phase: [number, number];
};

/** Minimum confidence to return a positive id. Marked posters score ~800-2000; unmarked stay well below. */
export const MIN_CONFIDENCE = 220;
export const MIN_TILE_AGREEMENT = 0.78;

function decodePayload(bits: number[]): { hex: string; ok: boolean } {
  const bytes = bitsToBytes(bits);
  const rs = bytes.subarray(0, RS_BYTES);
  const data = rsDecode(rs, ID_BYTES);
  if (!data) return { hex: "", ok: false };
  const crc = ((bytes[18]! << 24) | (bytes[19]! << 16) | (bytes[20]! << 8) | bytes[21]!) >>> 0;
  if (crc32Bytes(data) !== crc) return { hex: "", ok: false };
  return { hex: bytesToHex(data), ok: true };
}

const ACC = new Float64Array(PAYLOAD_BITS);
const TILE_VOTES = new Float64Array(TILES_X * TILES_Y * PAYLOAD_BITS);
const TILE_BITS = new Uint8Array(TILES_X * TILES_Y * PAYLOAD_BITS);
const VOTED = new Uint8Array(PAYLOAD_BITS);

function globalConfidence(soft: Float64Array, nbx: number, nby: number, px: number, py: number): number {
  ACC.fill(0);
  for (let by = 0; by < nby; by++) {
    const rowSlot = ((((by - py) % TH) + TH) % TH) * TW;
    for (let bx = 0; bx < nbx; bx++) {
      const slot = rowSlot + ((((bx - px) % TW) + TW) % TW);
      ACC[SLOT_BIT[slot]!]! += soft[by * nbx + bx]!;
    }
  }
  let mag = 0;
  for (let i = 0; i < PAYLOAD_BITS; i++) mag += Math.abs(ACC[i]!);
  return mag / PAYLOAD_BITS;
}

function scoreAlignment(soft: Float64Array, nbx: number, nby: number, px: number, py: number): { conf: number; agree: number } {
  ACC.fill(0);
  TILE_VOTES.fill(0);
  TILE_BITS.fill(0);
  const seen = new Uint8Array(TILES_X * TILES_Y * PAYLOAD_BITS);
  const nTiles = TILES_X * TILES_Y;
  for (let by = 0; by < nby; by++) {
    const rowSlot = ((((by - py) % TH) + TH) % TH) * TW;
    const tyi = Math.min(TILES_Y - 1, Math.floor(((((by - py) % BH) + BH) % BH) / TH));
    for (let bx = 0; bx < nbx; bx++) {
      const slot = rowSlot + ((((bx - px) % TW) + TW) % TW);
      const bit = SLOT_BIT[slot]!;
      const v = soft[by * nbx + bx]!;
      ACC[bit]! += v;
      const txi = Math.min(TILES_X - 1, Math.floor(((((bx - px) % BW) + BW) % BW) / TW));
      const idx = (tyi * TILES_X + txi) * PAYLOAD_BITS + bit;
      TILE_VOTES[idx]! += v;
      seen[idx] = 1;
    }
  }
  let mag = 0;
  for (let i = 0; i < PAYLOAD_BITS; i++) mag += Math.abs(ACC[i]!);
  const conf = mag / PAYLOAD_BITS;
  let agreeN = 0, agreeD = 0;
  for (let t = 0; t < nTiles; t++) {
    const base = t * PAYLOAD_BITS;
    for (let i = 0; i < PAYLOAD_BITS; i++) {
      if (!seen[base + i]) continue;
      agreeD++;
      const bit = TILE_VOTES[base + i]! > 0 ? 1 : 0;
      TILE_BITS[base + i] = bit;
      if ((ACC[i]! > 0 ? 1 : 0) === bit) agreeN++;
    }
  }
  for (let i = 0; i < PAYLOAD_BITS; i++) {
    let ones = 0, n = 0;
    for (let t = 0; t < nTiles; t++) {
      if (!seen[t * PAYLOAD_BITS + i]) continue;
      ones += TILE_BITS[t * PAYLOAD_BITS + i]!;
      n++;
    }
    VOTED[i] = n && ones * 2 >= n ? 1 : 0;
  }
  return { conf, agree: agreeD ? agreeN / agreeD : 0 };
}

function softGrid(Y: Float64Array, width: number, height: number, ox: number, oy: number): { soft: Float64Array; nbx: number; nby: number } | null {
  const nbx = Math.floor((width - ox) / 8), nby = Math.floor((height - oy) / 8);
  if (nbx < TW || nby < TH) return null;
  const blk = new Float64Array(64), co = new Float64Array(64);
  const soft = new Float64Array(nbx * nby);
  for (let by = 0; by < nby; by++) for (let bx = 0; bx < nbx; bx++) {
    for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) {
      blk[y * 8 + x] = Y[(oy + by * 8 + y) * width + ox + bx * 8 + x]!;
    }
    fdct(blk, co);
    let s = 0;
    for (const [u1, v1, u2, v2] of PAIRS) s += co[v1 * 8 + u1]! - co[v2 * 8 + u2]!;
    soft[by * nbx + bx] = s / PAIRS.length;
  }
  return { soft, nbx, nby };
}

function considerPhase(soft: Float64Array, nbx: number, nby: number, ox: number, oy: number, px: number, py: number): ExtractResult | null {
  if (globalConfidence(soft, nbx, nby, px, py) < MIN_CONFIDENCE) return null;
  const scored = scoreAlignment(soft, nbx, nby, px, py);
  if (scored.conf < MIN_CONFIDENCE || scored.agree < MIN_TILE_AGREEMENT) return null;
  const payload = decodePayload(Array.from(VOTED));
  if (!payload.ok) return null;
  return {
    ok: true, hex: payload.hex, confidence: scored.conf, tileAgreement: scored.agree,
    offset: [ox, oy], phase: [px, py],
  };
}

/** Same payload is tiled, so neighboring tiles share bit signs. Unmarked images sit near 0.5. */
function tilePeriodScore(soft: Float64Array, nbx: number, nby: number): number {
  let same = 0, n = 0;
  for (let by = 0; by < nby; by++) for (let bx = 0; bx < nbx; bx++) {
    const v = soft[by * nbx + bx]!;
    if (bx + TW < nbx) {
      n++;
      if ((v > 0) === (soft[by * nbx + bx + TW]! > 0)) same++;
    }
    if (by + TH < nby) {
      n++;
      if ((v > 0) === (soft[(by + TH) * nbx + bx]! > 0)) same++;
    }
  }
  return n ? same / n : 0;
}

function prepareForExtract(img: Img): Img {
  if (img.width === W && img.height === H) return img;
  const aspect = img.width / img.height;
  const target = W / H;
  // Crops keep the poster aspect and a still-aligned 8px grid after a small edge loss.
  // Downscales change the grid, so restore the canonical size first.
  if (Math.abs(aspect - target) < 0.03 && img.width >= W * 0.85 && img.height >= H * 0.85) return img;
  return resizeToPoster(img);
}

/** Decode a poster image. Fast path first, then a bounded alignment search. */
export function extract(img: Img): ExtractResult {
  const none: ExtractResult = { ok: false, hex: null, confidence: 0, tileAgreement: 0, offset: [0, 0], phase: [0, 0] };
  const src = prepareForExtract(img);
  const Y = luminance(src);
  const first = softGrid(Y, src.width, src.height, 0, 0);
  if (first) {
    const fast = considerPhase(first.soft, first.nbx, first.nby, 0, 0, 0, 0);
    if (fast) return fast;
  }
  let bestPeriod = first ? tilePeriodScore(first.soft, first.nbx, first.nby) : 0;
  if (src.width === W && src.height === H && bestPeriod < 0.72) return none;
  let best = none;
  for (let oy = 0; oy < 8; oy++) for (let ox = 0; ox < 8; ox++) {
    const grid = ox === 0 && oy === 0 ? first : softGrid(Y, src.width, src.height, ox, oy);
    if (!grid) continue;
    const period = tilePeriodScore(grid.soft, grid.nbx, grid.nby);
    if (period > bestPeriod) bestPeriod = period;
    if (period < 0.72) continue;
    for (let py = 0; py < TH; py++) for (let px = 0; px < TW; px++) {
      const hit = considerPhase(grid.soft, grid.nbx, grid.nby, ox, oy, px, py);
      if (hit && hit.confidence > best.confidence) best = hit;
    }
  }
  if (!best.ok && bestPeriod < 0.72) return none;
  return best.ok ? best : none;
}

export function resizeToPoster(img: Img): Img {
  if (img.width === W && img.height === H) return img;
  const out = new Uint8Array(W * H * 4);
  for (let y = 0; y < H; y++) {
    const sy = ((y + 0.5) * img.height) / H - 0.5;
    const y0 = Math.max(0, Math.min(img.height - 1, Math.floor(sy)));
    const y1 = Math.max(0, Math.min(img.height - 1, y0 + 1));
    const fy = sy - y0;
    for (let x = 0; x < W; x++) {
      const sx = ((x + 0.5) * img.width) / W - 0.5;
      const x0 = Math.max(0, Math.min(img.width - 1, Math.floor(sx)));
      const x1 = Math.max(0, Math.min(img.width - 1, x0 + 1));
      const fx = sx - x0;
      const p = (y * W + x) * 4;
      for (let c = 0; c < 4; c++) {
        const v00 = img.data[(y0 * img.width + x0) * 4 + c]!;
        const v10 = img.data[(y0 * img.width + x1) * 4 + c]!;
        const v01 = img.data[(y1 * img.width + x0) * 4 + c]!;
        const v11 = img.data[(y1 * img.width + x1) * 4 + c]!;
        out[p + c] = Math.round(v00 * (1 - fx) * (1 - fy) + v10 * fx * (1 - fy) + v01 * (1 - fx) * fy + v11 * fx * fy);
      }
    }
  }
  return { width: W, height: H, data: out };
}

export function psnr(a: Img, b: Img): number {
  let se = 0, n = 0;
  for (let p = 0; p < a.data.length; p += 4) for (let c = 0; c < 3; c++) {
    const d = a.data[p + c]! - b.data[p + c]!;
    se += d * d;
    n++;
  }
  return se === 0 ? Infinity : 10 * Math.log10((255 * 255) / (se / n));
}

export const DEFAULT_STRENGTH = 14;
