/** Reed-Solomon over GF(256) for the 10-byte watermark id. */

const PRIM = 0x11d;
const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= PRIM;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255]!;
}

const gfMul = (a: number, b: number) => (a && b ? EXP[LOG[a]! + LOG[b]!]! : 0);
const gfDiv = (a: number, b: number) => (a ? EXP[(LOG[a]! + 255 - LOG[b]!) % 255]! : 0);

function gfPolyMul(p: Uint8Array, q: Uint8Array): Uint8Array {
  const r = new Uint8Array(p.length + q.length - 1);
  for (let i = 0; i < p.length; i++) for (let j = 0; j < q.length; j++) r[i + j]! ^= gfMul(p[i]!, q[j]!);
  return r;
}

function rsGenerator(nsym: number): Uint8Array {
  let g: Uint8Array = new Uint8Array([1]);
  for (let i = 0; i < nsym; i++) g = gfPolyMul(g, new Uint8Array([1, EXP[i]!]));
  return g;
}

export const RS_NSYM = 8; // corrects up to 4 byte errors
const GEN = rsGenerator(RS_NSYM);

export function rsEncode(data: Uint8Array): Uint8Array {
  const out = new Uint8Array(data.length + RS_NSYM);
  out.set(data);
  for (let i = 0; i < data.length; i++) {
    const coef = out[i]!;
    if (!coef) continue;
    for (let j = 1; j < GEN.length; j++) out[i + j]! ^= gfMul(GEN[j]!, coef);
  }
  out.set(data);
  return out;
}

function polyEval(p: Uint8Array, x: number): number {
  let y = p[0]!;
  for (let i = 1; i < p.length; i++) y = gfMul(y, x) ^ p[i]!;
  return y;
}

function rsSyndromes(msg: Uint8Array): Uint8Array {
  const s = new Uint8Array(RS_NSYM);
  for (let i = 0; i < RS_NSYM; i++) s[i] = polyEval(msg, EXP[i]!);
  return s;
}

function berlekampMassey(s: Uint8Array): Uint8Array {
  let C = new Uint8Array([1]);
  let B = new Uint8Array([1]);
  let L = 0, m = 1, b = 1;
  for (let n = 0; n < s.length; n++) {
    let d = s[n]!;
    for (let i = 1; i <= L; i++) d ^= gfMul(C[i] ?? 0, s[n - i]!);
    if (d === 0) {
      m++;
      continue;
    }
    const T = C.slice();
    const coef = gfDiv(d, b);
    const shifted = new Uint8Array(B.length + m);
    for (let i = 0; i < B.length; i++) shifted[i + m] = gfMul(B[i]!, coef);
    const next = new Uint8Array(Math.max(C.length, shifted.length));
    next.set(C);
    for (let i = 0; i < shifted.length; i++) next[i]! ^= shifted[i]!;
    C = next;
    if (2 * L <= n) {
      L = n + 1 - L;
      B = T;
      b = d;
      m = 1;
    } else m++;
  }
  return C;
}

function chien(locator: Uint8Array, n: number): number[] {
  const pos: number[] = [];
  for (let i = 0; i < n; i++) {
    if (polyEval(locator, EXP[(255 - i) % 255]!) === 0) pos.push(n - 1 - i);
  }
  return pos;
}

/** Returns corrected data bytes, or null if uncorrectable. */
export function rsDecode(codeword: Uint8Array, dataLen: number): Uint8Array | null {
  const msg = codeword.slice();
  const synd = rsSyndromes(msg);
  if (synd.every((v) => v === 0)) return msg.subarray(0, dataLen);
  const locator = berlekampMassey(synd);
  const nerr = locator.length - 1;
  if (nerr <= 0 || nerr > RS_NSYM / 2) return null;
  const positions = chien(locator, msg.length);
  if (positions.length !== nerr) return null;
  // Forney via Gaussian elimination on the error locator roots is overkill for n<=4:
  // brute the error magnitudes with the first syndromes after locating positions.
  const errPos = positions;
  const mag = new Uint8Array(errPos.length);
  // Solve Vandermonde: S_i = sum mag_j * X_j^i
  const X = errPos.map((p) => EXP[(msg.length - 1 - p) % 255]!);
  const A: number[][] = [];
  for (let i = 0; i < errPos.length; i++) {
    const row: number[] = [];
    for (let j = 0; j < errPos.length; j++) row.push(i === 0 ? 1 : EXP[(LOG[X[j]!]! * i) % 255]!);
    row.push(synd[i]!);
    A.push(row);
  }
  const n = errPos.length;
  for (let col = 0; col < n; col++) {
    let piv = col;
    while (piv < n && A[piv]![col] === 0) piv++;
    if (piv === n) return null;
    if (piv !== col) {
      const tmp = A[col]!;
      A[col] = A[piv]!;
      A[piv] = tmp;
    }
    const inv = gfDiv(1, A[col]![col]!);
    for (let j = col; j <= n; j++) A[col]![j] = gfMul(A[col]![j]!, inv);
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const f = A[r]![col]!;
      if (!f) continue;
      for (let j = col; j <= n; j++) A[r]![j]! ^= gfMul(f, A[col]![j]!);
    }
  }
  for (let i = 0; i < n; i++) mag[i] = A[i]![n]!;
  for (let i = 0; i < n; i++) msg[errPos[i]!]! ^= mag[i]!;
  const check = rsSyndromes(msg);
  if (!check.every((v) => v === 0)) return null;
  return msg.subarray(0, dataLen);
}

export function crc32Bytes(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    c ^= data[i]!;
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
  }
  return (c ^ 0xffffffff) >>> 0;
}
