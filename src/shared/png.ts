/** Minimal PNG codec for Workers: 8-bit RGB/RGBA, non-interlaced. Uses CompressionStream. */

export type RgbaImage = { width: number; height: number; data: Uint8Array };

const SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]!;
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
  }
  return (c ^ 0xffffffff) >>> 0;
}

function u32(n: number): Uint8Array {
  return new Uint8Array([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const t = new TextEncoder().encode(type);
  const body = new Uint8Array(4 + data.length);
  body.set(t, 0);
  body.set(data, 4);
  const out = new Uint8Array(12 + data.length);
  out.set(u32(data.length), 0);
  out.set(body, 4);
  out.set(u32(crc32(body)), 8 + data.length);
  return out;
}

async function deflate(data: Uint8Array): Promise<Uint8Array> {
  const cs = new CompressionStream("deflate");
  const writer = cs.writable.getWriter();
  void writer.write(data);
  void writer.close();
  const buf = await new Response(cs.readable).arrayBuffer();
  return new Uint8Array(buf);
}

async function inflate(data: Uint8Array): Promise<Uint8Array> {
  const ds = new DecompressionStream("deflate");
  const writer = ds.writable.getWriter();
  void writer.write(data);
  void writer.close();
  const buf = await new Response(ds.readable).arrayBuffer();
  return new Uint8Array(buf);
}

export async function encodePng(img: RgbaImage): Promise<Uint8Array> {
  const { width: w, height: h, data } = img;
  const raw = new Uint8Array((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 4 + 1)] = 0;
    raw.set(data.subarray(y * w * 4, (y + 1) * w * 4), y * (w * 4 + 1) + 1);
  }
  const ihdr = new Uint8Array(13);
  ihdr.set(u32(w), 0);
  ihdr.set(u32(h), 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const idat = await deflate(raw);
  const parts = [new Uint8Array(SIG), chunk("IHDR", ihdr), chunk("IDAT", idat), chunk("IEND", new Uint8Array())];
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

export async function decodePng(bytes: Uint8Array): Promise<RgbaImage> {
  if (bytes.length < 24 || !SIG.every((v, i) => bytes[i] === v)) throw new Error("not a PNG");
  let off = 8;
  let w = 0, h = 0, depth = 0, color = 0, interlace = 0;
  const idats: Uint8Array[] = [];
  while (off + 12 <= bytes.length) {
    const len = (bytes[off]! << 24) | (bytes[off + 1]! << 16) | (bytes[off + 2]! << 8) | bytes[off + 3]!;
    const type = String.fromCharCode(bytes[off + 4]!, bytes[off + 5]!, bytes[off + 6]!, bytes[off + 7]!);
    const data = bytes.subarray(off + 8, off + 8 + len);
    if (type === "IHDR") {
      w = (data[0]! << 24) | (data[1]! << 16) | (data[2]! << 8) | data[3]!;
      h = (data[4]! << 24) | (data[5]! << 16) | (data[6]! << 8) | data[7]!;
      depth = data[8]!;
      color = data[9]!;
      interlace = data[12]!;
    } else if (type === "IDAT") idats.push(data);
    else if (type === "IEND") break;
    off += 12 + len;
  }
  if (depth !== 8 || interlace !== 0 || (color !== 2 && color !== 6 && color !== 0 && color !== 4)) {
    throw new Error("unsupported PNG format");
  }
  let zlen = 0;
  for (const d of idats) zlen += d.length;
  const z = new Uint8Array(zlen);
  let zo = 0;
  for (const d of idats) {
    z.set(d, zo);
    zo += d.length;
  }
  const raw = await inflate(z);
  const bpp = color === 6 ? 4 : color === 2 ? 3 : color === 4 ? 2 : 1;
  const stride = w * bpp;
  const recon = new Uint8Array(stride * h);
  for (let y = 0; y < h; y++) {
    const filter = raw[y * (stride + 1)]!;
    const src = raw.subarray(y * (stride + 1) + 1, y * (stride + 1) + 1 + stride);
    const dst = recon.subarray(y * stride, (y + 1) * stride);
    const prev = y ? recon.subarray((y - 1) * stride, y * stride) : null;
    for (let i = 0; i < stride; i++) {
      const x = src[i]!;
      const a = i >= bpp ? dst[i - bpp]! : 0;
      const b = prev ? prev[i]! : 0;
      const c = prev && i >= bpp ? prev[i - bpp]! : 0;
      let v = x;
      if (filter === 1) v = (x + a) & 255;
      else if (filter === 2) v = (x + b) & 255;
      else if (filter === 3) v = (x + ((a + b) >> 1)) & 255;
      else if (filter === 4) v = (x + paeth(a, b, c)) & 255;
      else if (filter !== 0) throw new Error("bad PNG filter");
      dst[i] = v;
    }
  }
  const out = new Uint8Array(w * h * 4);
  for (let i = 0, p = 0; i < w * h; i++) {
    if (color === 6) {
      out[p++] = recon[i * 4]!;
      out[p++] = recon[i * 4 + 1]!;
      out[p++] = recon[i * 4 + 2]!;
      out[p++] = recon[i * 4 + 3]!;
    } else if (color === 2) {
      out[p++] = recon[i * 3]!;
      out[p++] = recon[i * 3 + 1]!;
      out[p++] = recon[i * 3 + 2]!;
      out[p++] = 255;
    } else if (color === 4) {
      const g = recon[i * 2]!;
      out[p++] = g; out[p++] = g; out[p++] = g; out[p++] = recon[i * 2 + 1]!;
    } else {
      const g = recon[i]!;
      out[p++] = g; out[p++] = g; out[p++] = g; out[p++] = 255;
    }
  }
  return { width: w, height: h, data: out };
}

export function isPng(b: Uint8Array): boolean {
  return b.length >= 8 && SIG.every((v, i) => b[i] === v);
}

export function isJpeg(b: Uint8Array): boolean {
  return b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
}

export function looksLikeSvg(b: Uint8Array): boolean {
  const n = Math.min(b.length, 256);
  let s = "";
  for (let i = 0; i < n; i++) s += String.fromCharCode(b[i]!);
  const t = s.trimStart().toLowerCase();
  return t.startsWith("<svg") || t.startsWith("<?xml") || t.includes("<svg");
}
